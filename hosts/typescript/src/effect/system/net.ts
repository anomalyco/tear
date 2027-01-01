/**
 * A node's in-band HTTP (plan §7.4, §8): the switch `fetch` behind `tear.httpClient` and the
 * inbound side behind `tear.httpServer`. Nothing binds a port or opens a socket: every request,
 * response, streamed chunk and reset is a message the platform hands to tear, and tear's
 * deliveries come back through {@link NodeNet.deliver}.
 *
 * Streams: a response whose `content-type` is `text/event-stream` (SSE), or whose body is still
 * open when the turn ends, is sent as `response { stream: true }`; the platform keeps one
 * persistent `reader.read()` per open stream, outside the node's pending work, collects every
 * chunk the app enqueued during the turn and flushes them as **one** `chunk` message per
 * connection when the turn ends ({@link flush}). An open stream with nothing enqueued never
 * blocks quiet.
 */
import { types } from "node:util";
import { SystemFailure } from "../../system/contract.ts";
import { headerMapOf, webHeaders } from "../../system/headers.ts";
import { trackLocalIo } from "../../system/hooks.ts";
import { raw } from "../../system/raw.ts";
import type { Body, HeaderMap, Message, WireMessage } from "../../system/protocol.ts";

/** A web handler: what `HttpEffect.toWebHandlerWith` returns for the app. */
export type WebHandler = (request: Request) => Promise<Response>;

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** A message body: text when the bytes are UTF-8, else base64. */
export function bodyOf(bytes: Uint8Array): Body {
  try {
    return { text: decoder.decode(bytes) };
  } catch {
    return { bytes: Buffer.from(bytes).toString("base64") };
  }
}

/** A message body's bytes. */
export function bytesOf(body: Body): Uint8Array {
  return "text" in body ? new TextEncoder().encode(body.text) : new Uint8Array(Buffer.from(body.bytes, "base64"));
}

/** One chunk of an app's body: a stream may also hold strings and buffers, as `arrayBuffer()` allows. */
function chunkBytes(chunk: unknown): Uint8Array {
  if (typeof chunk === "string") return new TextEncoder().encode(chunk);
  if (chunk instanceof Uint8Array) return chunk;
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (types.isAnyArrayBuffer(chunk)) return new Uint8Array(chunk);
  throw new TypeError(`a response body's chunk is neither bytes nor text: ${String(chunk)}`);
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  let size = 0;
  for (const p of parts) size += p.length;
  const out = new Uint8Array(size);
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

function syncBody(body: RequestInit["body"]): Uint8Array | null | undefined {
  if (body === null || body === undefined) return null;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
  return undefined;
}

const NO_BODY_STATUS = new Set([101, 204, 205, 304]);

function isStreamResponse(res: Response): boolean {
  return (res.headers.get("content-type") ?? "").toLowerCase().startsWith("text/event-stream");
}

interface Outbound {
  readonly conn: string;
  readonly to: string;
  state: "waiting" | "streaming" | "closed";
  resolve: (res: Response) => void;
  reject: (err: unknown) => void;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  detach: () => void;
}

interface StreamReader {
  read(): Promise<{ done: boolean; value?: Uint8Array | undefined }>;
  cancel(): Promise<void>;
}

interface Inbound {
  readonly conn: string;
  readonly from: string;
  readonly abort: AbortController;
  /** `reading`: the app answered, and its body is read until it ends or the turn does. */
  state: "handling" | "reading" | "streaming" | "closed";
  head: { readonly status: number; readonly headers: HeaderMap } | null;
  reader: StreamReader | null;
  buffered: Uint8Array[];
  ended: boolean;
  error: string | null;
}

export interface NodeNetOptions {
  readonly node: string;
  /** Every peer's and fake service's address, as the switch knows it (`open.urls`). */
  readonly urls: Readonly<Record<string, string>>;
  /** Where sent messages go, in send order. */
  readonly send: (message: Message) => void;
}

/** One node's in-band HTTP: outbound connections (its `fetch`) and inbound ones (its server). */
export class NodeNet {
  readonly node: string;
  private readonly origins: ReadonlyArray<readonly [string, string]>;
  private readonly send: (message: Message) => void;
  private readonly outbound = new Map<string, Outbound>();
  private readonly inbound = new Map<string, Inbound>();
  private readonly local = new Set<Promise<unknown>>();
  private handler: WebHandler | null = null;
  private nextConn = 1;
  /** Connections this node closed (answered, aborted, ended): crossing messages on them are dropped. */
  private readonly closed = new Set<string>();
  /** Closed for good (`evict`, `close`): late callbacks send nothing. */
  private dead = false;
  /** Failures to report when the request ends (traffic outside the system). */
  readonly failures: SystemFailure[] = [];

  constructor(opts: NodeNetOptions) {
    this.node = opts.node;
    this.send = opts.send;
    this.origins = Object.entries(opts.urls).map(([name, url]) => [new URL(url).origin, name] as const);
  }

  /** Sends `message`, unless the net is closed. */
  private emit(message: Message): void {
    if (!this.dead) this.send(message);
  }

  /**
   * Closes the net for good (the node was evicted, or the trial ended): abort listeners detach,
   * streams stop being read, and anything that settles later (a body read, a garbage-collected
   * response's abort) sends nothing.
   */
  close(): void {
    if (this.dead) return;
    this.dead = true;
    for (const out of this.outbound.values()) {
      out.state = "closed";
      out.detach();
    }
    for (const inb of this.inbound.values()) {
      inb.state = "closed";
      void inb.reader?.cancel().catch(() => {});
    }
    this.outbound.clear();
    this.inbound.clear();
    this.local.clear();
    this.handler = null;
  }

  /** Whether the net was closed. */
  get isClosed(): boolean {
    return this.dead;
  }

  /** The switch `fetch`: a request to a `urls` address becomes a `request` message. */
  readonly fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (this.dead) return Promise.reject(new Error(`${this.node}'s connections are closed (the node was evicted or the trial ended)`));
    const request = input instanceof Request ? input : null;
    const url = request !== null ? request.url : input instanceof URL ? input.href : String(input);
    if (url.startsWith("data:") || url.startsWith("blob:")) {
      return trackLocalIo(raw.fetch(input, init));
    }
    const origin = (() => {
      try {
        return new URL(url).origin;
      } catch {
        return null;
      }
    })();
    const to = this.origins.find(([o]) => o === origin)?.[1];
    if (to === undefined) {
      const failure = new SystemFailure(
        "unhooked-traffic",
        `${this.node} sent a request to ${url}, which isn't a node or fake service of the system (open.urls)`,
      );
      this.failures.push(failure);
      return Promise.reject(failure);
    }
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = headerMapOf(new Headers(init?.headers ?? request?.headers));
    const signal = init?.signal ?? request?.signal ?? null;
    const conn = `${this.node}/${this.nextConn++}`;
    return new Promise<Response>((resolve, reject) => {
      const entry: Outbound = { conn, to, state: "waiting", resolve, reject, controller: null, detach: () => {} };
      const open = (body: Uint8Array | null) => {
        if (entry.state === "closed") return;
        this.outbound.set(conn, entry);
        this.emit({ conn, from: this.node, to, kind: "request", method, url, headers, body: body === null ? null : bodyOf(body) });
      };
      if (signal !== null) {
        if (signal.aborted) {
          reject(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
          return;
        }
        const onAbort = () => this.abortOutbound(entry, signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        entry.detach = () => signal.removeEventListener("abort", onAbort);
      }
      const direct = syncBody(init?.body ?? (request === null ? null : undefined));
      if (direct !== undefined && (request === null || init?.body !== undefined)) {
        open(direct);
        return;
      }
      // A streamed or Request body: read it first (local work the turn waits for).
      const source = init?.body ?? request?.body ?? null;
      if (source === null) {
        open(null);
        return;
      }
      this.track(
        new Response(source).arrayBuffer().then(
          (buf) => open(new Uint8Array(buf)),
          (err: unknown) => {
            entry.state = "closed";
            reject(err);
          },
        ),
      );
    });
  }) as typeof globalThis.fetch;

  /** Registers the app's inbound handler (`tear.httpServer`'s `serve`). */
  register(handler: WebHandler): void {
    this.handler = handler;
  }

  unregister(handler: WebHandler): void {
    if (this.handler === handler) this.handler = null;
  }

  get serving(): boolean {
    return this.handler !== null;
  }

  /**
   * Delivers a message tear routed to this node. A message crossing a close this node already made
   * (a response to a request it aborted, a `cut` reset after it answered) is dropped, and so is a
   * reset on a connection it never had; anything else on an unknown connection is a protocol error.
   */
  deliver(msg: WireMessage): void {
    if (this.dead) return;
    // A request first: on a self-link (a node calling itself) its connection is also outbound.
    if (msg.kind === "request") {
      this.deliverRequest(msg);
      return;
    }
    const out = this.outbound.get(msg.conn);
    if (out !== undefined && msg.from === out.to) {
      this.deliverOutbound(out, msg);
      return;
    }
    const inb = this.inbound.get(msg.conn);
    if (inb !== undefined && msg.kind === "reset") {
      this.closeInbound(inb);
      inb.abort.abort(new Error(`connection reset by ${msg.from}: ${msg.reason}`));
      void inb.reader?.cancel().catch(() => {});
      return;
    }
    if (msg.kind === "reset" || this.closed.has(msg.conn)) return;
    throw new SystemFailure("protocol", `${this.node} got a ${msg.kind} on ${msg.conn}, which it has no connection for`);
  }

  private closeOutbound(entry: Outbound): void {
    entry.state = "closed";
    entry.detach();
    this.outbound.delete(entry.conn);
    this.closed.add(entry.conn);
  }

  private closeInbound(inb: Inbound): void {
    inb.state = "closed";
    this.inbound.delete(inb.conn);
    this.closed.add(inb.conn);
  }

  /**
   * Requests this node sent that have no response yet (a streamed response stops counting at its
   * head), like `js()`'s `ctx.inFlight`.
   */
  inFlight(): number {
    let count = 0;
    for (const o of this.outbound.values()) if (o.state === "waiting") count++;
    return count;
  }

  /** Local work in flight (body reads): the node isn't quiet until it settles. */
  get busy(): boolean {
    return this.local.size > 0;
  }

  /** Waits for the local work in flight. */
  async settleLocal(): Promise<void> {
    while (this.local.size > 0) await Promise.allSettled([...this.local]);
  }

  /**
   * Ends the turn's streaming: a response whose body is still open goes out as a stream, as under
   * `js()`; every chunk the app enqueued on an open stream since the last flush goes out as one
   * `chunk` message per connection, then `end` for streams that finished.
   */
  flush(): void {
    for (const [conn, inb] of this.inbound) {
      if (inb.state === "reading") this.startStream(inb);
      if (inb.state !== "streaming") continue;
      if (inb.buffered.length > 0) {
        const body = bodyOf(concat(inb.buffered));
        inb.buffered = [];
        this.emit({ conn, from: this.node, to: inb.from, kind: "chunk", body });
      }
      if (inb.ended) {
        this.closeInbound(inb);
        this.emit(
          inb.error === null
            ? { conn, from: this.node, to: inb.from, kind: "end" }
            : { conn, from: this.node, to: inb.from, kind: "reset", reason: inb.error },
        );
      }
    }
  }

  /** Open connections, for tests and messages. */
  openConnections(): { outbound: string[]; inbound: string[] } {
    return { outbound: [...this.outbound.keys()], inbound: [...this.inbound.keys()] };
  }

  private track(p: Promise<unknown>): void {
    this.local.add(p);
    void p.finally(() => this.local.delete(p));
  }

  private abortOutbound(entry: Outbound, reason: unknown): void {
    if (entry.state === "closed") return;
    const was = entry.state;
    const opened = this.outbound.has(entry.conn);
    this.closeOutbound(entry);
    if (opened) this.emit({ conn: entry.conn, from: this.node, to: entry.to, kind: "reset", reason: "aborted" });
    const err = reason ?? new DOMException("The operation was aborted.", "AbortError");
    if (was === "waiting") entry.reject(err);
    else {
      try {
        entry.controller?.error(err);
      } catch {
        // Already closed by the reader.
      }
    }
  }

  private deliverOutbound(entry: Outbound, msg: WireMessage): void {
    switch (msg.kind) {
      case "response": {
        if (entry.state !== "waiting") break;
        const headers = webHeaders(msg.headers);
        if ("stream" in msg) {
          entry.state = "streaming";
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              entry.controller = controller;
            },
            cancel: () => {
              if (entry.state === "closed") return;
              this.closeOutbound(entry);
              this.emit({ conn: entry.conn, from: this.node, to: entry.to, kind: "reset", reason: "cancelled" });
            },
          });
          entry.resolve(new Response(stream, { status: msg.status, headers }));
        } else {
          this.closeOutbound(entry);
          const body = NO_BODY_STATUS.has(msg.status) ? null : bytesOf(msg.body);
          entry.resolve(new Response(body, { status: msg.status, headers }));
        }
        return;
      }
      case "chunk":
        if (entry.state === "streaming") entry.controller?.enqueue(bytesOf(msg.body));
        return;
      case "end":
        if (entry.state === "streaming") {
          this.closeOutbound(entry);
          entry.controller?.close();
        }
        return;
      case "reset": {
        const was = entry.state;
        this.closeOutbound(entry);
        const err = new TypeError(`connection reset by ${msg.from}: ${msg.reason}`);
        if (was === "waiting") entry.reject(err);
        else if (was === "streaming") entry.controller?.error(err);
        return;
      }
      default:
        break;
    }
    throw new SystemFailure("protocol", `${this.node} got an unexpected ${msg.kind} on ${msg.conn}`);
  }

  private deliverRequest(msg: Extract<WireMessage, { kind: "request" }>): void {
    const inb: Inbound = {
      conn: msg.conn,
      from: msg.from,
      abort: new AbortController(),
      state: "handling",
      head: null,
      reader: null,
      buffered: [],
      ended: false,
      error: null,
    };
    this.inbound.set(msg.conn, inb);
    const handler = this.handler;
    if (handler === null) {
      this.respondPlain(inb, 503, `no server on ${this.node}`);
      return;
    }
    const hasBody = msg.body !== null && msg.method !== "GET" && msg.method !== "HEAD";
    const request = new Request(msg.url, {
      method: msg.method,
      headers: webHeaders(msg.headers),
      body: hasBody && msg.body !== null ? bytesOf(msg.body) : undefined,
      signal: inb.abort.signal,
    });
    handler(request)
      .then((res) => this.respond(inb, res))
      .catch((err: unknown) => this.respondPlain(inb, 500, err instanceof Error ? err.message : String(err)));
  }

  private respondPlain(inb: Inbound, status: number, text: string): void {
    if (inb.state === "closed") return;
    this.closeInbound(inb);
    this.emit({ conn: inb.conn, from: this.node, to: inb.from, kind: "response", status, headers: { "content-type": "text/plain" }, body: { text } });
  }

  private startStream(inb: Inbound): void {
    inb.state = "streaming";
    this.emit({ conn: inb.conn, from: this.node, to: inb.from, kind: "response", ...inb.head!, stream: true });
  }

  private respondWhole(inb: Inbound): void {
    this.closeInbound(inb);
    this.emit({ conn: inb.conn, from: this.node, to: inb.from, kind: "response", ...inb.head!, body: bodyOf(concat(inb.buffered)) });
  }

  private respond(inb: Inbound, res: Response): void {
    if (inb.state === "closed") return;
    inb.head = { status: res.status, headers: headerMapOf(res.headers) };
    if (res.body === null) {
      this.respondWhole(inb);
      return;
    }
    // A body read in part and unlocked still gives a reader, of what is left.
    if (res.bodyUsed) throw new TypeError("the response's body was already used");
    const reader: StreamReader = res.body.getReader();
    inb.reader = reader;
    inb.state = "reading";
    if (isStreamResponse(res)) this.startStream(inb);
    const next = (): void => {
      reader
        .read()
        .then(({ done, value }) => {
          if (inb.state === "closed") return;
          if (done) {
            if (inb.state === "reading") this.respondWhole(inb);
            else inb.ended = true;
            return;
          }
          const bytes = chunkBytes(value);
          if (bytes.length > 0) inb.buffered.push(bytes);
          next();
        })
        .catch((err: unknown) => {
          if (inb.state === "closed") return;
          reader.cancel().catch(() => {});
          const reason = err instanceof Error ? err.message : String(err);
          if (inb.state === "reading") {
            this.respondPlain(inb, 500, reason);
            return;
          }
          inb.ended = true;
          inb.error = reason;
        });
    };
    next();
  }
}

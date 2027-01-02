/**
 * One node's in-band HTTP on the Cloudflare platform: its outbound `fetch` (to fake services and
 * the system's nodes, by `open.urls`), its Durable Object stub requests (to a node by name), and
 * the responses it sends on inbound connections. Nothing opens a socket: every request and
 * response is a message the platform hands to tear, and responses come back through
 * {@link Wire.deliver}. A whole body is one `response` message; a streamed one is a
 * `response` with `stream: true` followed by `chunk`s and `end` or `reset`. A turn's stream heads,
 * chunks and ends go out when {@link Wire.flush} runs.
 */
import { harmlessRejections, isHarmlessRejection } from "@tear/host/builtins";
import { SystemFailure, handshakeHeaders, headerMapOf, headerOf, protocolsOf, raw, webHeaders } from "@tear/host/system";
import type { Body, Message, WireMessage } from "@tear/host/system";
import { PlatformResponse, type TearWebSocket, webSocketOf } from "./websocket.ts";

const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const encoder = new TextEncoder();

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

function chunkBytes(chunk: unknown): Uint8Array {
  if (typeof chunk === "string") return encoder.encode(chunk);
  if (chunk instanceof Uint8Array) return chunk;
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) return new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  throw new TypeError("Expected an ArrayBuffer, ArrayBufferView, or string chunk");
}

export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Per-turn limits for pumping a response body, so a synchronous pull source yields back. */
const MAX_PUMP_READS_PER_TURN = 32;
const MAX_PUMP_CHUNKS_PER_TURN = 32;
const MAX_PUMP_BYTES_PER_TURN = 32 * 1024;

export function bodyOf(bytes: Uint8Array): Body {
  try {
    return { text: decoder.decode(bytes) };
  } catch {
    return { bytes: Buffer.from(bytes).toString("base64") };
  }
}

export function bytesOf(body: Body): Uint8Array {
  return "text" in body ? new TextEncoder().encode(body.text) : new Uint8Array(Buffer.from(body.bytes, "base64"));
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

interface Outbound {
  readonly conn: string;
  readonly to: string;
  state: "reading" | "waiting" | "streaming" | "closed";
  resolve(res: Response): void;
  reject(err: unknown): void;
  controller: ReadableStreamDefaultController<Uint8Array> | null;
  /** Removes the request's abort listener. */
  detach(): void;
}

interface BodyReader {
  read(): Promise<{ done: boolean; value?: unknown }>;
  cancel(reason?: unknown): Promise<void>;
}

interface Inbound {
  readonly conn: string;
  readonly from: string;
  readonly abort: AbortController;
  state: "handling" | "responding" | "streaming" | "closed";
  status: number;
  headers: ReturnType<typeof headerMapOf>;
  parts: Uint8Array[];
  ended: boolean;
  failed: boolean;
  error: unknown;
  reader: BodyReader | null;
  /** A reader.read() promise is in flight. */
  reading: boolean;
  /** Yielded after the turn's pump budget; resumed on the next beginTurn. */
  paused: boolean;
  /** Remainder of a chunk split at the byte budget. */
  pending: Uint8Array | null;
  pumpReads: number;
  pumpChunks: number;
  pumpBytes: number;
}

/**
 * Keeps a refused `fetch` that the app leaves unhandled from ending the process, as on workerd. Any
 * other rejection gets what it would without this listener: rejected again, it ends the process.
 */
const onUnhandled = (reason: unknown): void => {
  if (isHarmlessRejection(reason) || process.listenerCount("unhandledRejection") > 1) return;
  process.off("unhandledRejection", onUnhandled);
  void Promise.reject(reason);
};

/** Stops listening for refused `fetch`es, once no trial is open. */
export function forgetRefusals(): void {
  process.off("unhandledRejection", onUnhandled);
}

/** What I/O at the top of a Worker's file gets, in workerd's words. The Worker runs if it doesn't wait for it. */
function refusedAtTop(): Promise<never> {
  const err = new Error(
    "Disallowed operation called within global scope. Asynchronous I/O (ex: fetch() or connect()), setting a timeout, and generating random values are not allowed within global scope. To fix this error, perform this operation within a handler. https://developers.cloudflare.com/workers/runtime-apis/handlers/",
  );
  harmlessRejections.add(err);
  if (!process.listeners("unhandledRejection").includes(onUnhandled)) process.on("unhandledRejection", onUnhandled);
  const refused = Promise.reject(err);
  refused.catch(() => {});
  return refused;
}

export interface WireOptions {
  readonly node: string;
  /** Whether the Worker's file is loading: code at its top level can't `fetch`. */
  readonly loading?: () => boolean;
  /** Every peer's and fake service's address (`open.urls`). */
  readonly urls: Readonly<Record<string, string>>;
  /** `failed`: it's the error a handler threw. */
  readonly send: (message: Message, failed?: boolean) => void;
  /**
   * An inbound connection is answered with `101` (a WebSocket upgrade): the platform sends the
   * `ws-accept` and takes the connection over. Returns false to answer it as an error instead.
   */
  readonly upgrade?: (conn: string, to: string, res: Response) => boolean;
  /** An outbound `ws-open` was accepted: the WebSocket end the caller's response carries. */
  readonly accepted?: (conn: string, to: string, protocol: string | null) => TearWebSocket;
  /** Ends the object's turn and lets out the requests it sent, or null if there's nothing to do. */
  readonly endTurn?: () => Promise<void> | null;
  /** The node's closed wire this one replaces: its numbers go on, and its connections stay closed. */
  readonly replaces?: Wire;
}

export class Wire {
  readonly node: string;
  private readonly origins: ReadonlyArray<readonly [string, string]>;
  private readonly send: (message: Message, failed?: boolean) => void;
  private readonly opts: Omit<WireOptions, "replaces">;
  private readonly outbound = new Map<string, Outbound>();
  /**
   * Outbound WebSockets the peer accepted: the end the caller holds, by connection. One stays until
   * both sides closed it, or it's reset; `closedBy` is who did first.
   */
  readonly sockets = new Map<string, { to: string; end: TearWebSocket; closedBy?: "app" | "peer" }>();
  /** Inbound connections not closed yet (awaiting a response, or streaming one), and who opened them. */
  private readonly inbound = new Map<string, Inbound>();
  /** Local work in flight (reading a body): the node isn't quiet until it settles. */
  private readonly local = new Set<Promise<unknown>>();
  /** Body reads that wait for the turn to end, and what tells `settleLocal` about a new one. */
  private reads = 0;
  private onRead: () => void = () => {};
  /** Requests received on this node's inbound connections; forwarding one carries `cf`. */
  private readonly inboundRequests = new WeakSet<Request>();
  private nextConn: number;
  private dead = false;
  /** Connections this node closed (answered, aborted, its own WebSockets): crossing messages on them are dropped. */
  private readonly closed: Set<string>;
  /** Traffic outside the system, and what a stub's WebSocket listeners threw, reported when the request ends. */
  readonly failures: unknown[] = [];

  constructor(opts: WireOptions) {
    this.node = opts.node;
    this.send = opts.send;
    // Not kept: each wire would hold on to all those before it.
    const { replaces, ...rest } = opts;
    this.opts = rest;
    // Late messages on the replaced wire's connections may still come: a number used again would name
    // one of them, here or at a peer still closing it.
    this.nextConn = replaces?.nextConn ?? 1;
    this.closed = replaces?.closed ?? new Set();
    this.origins = Object.entries(opts.urls).flatMap(([name, url]) => {
      try {
        return [[new URL(url).origin, name] as const];
      } catch {
        return [];
      }
    });
  }

  get busy(): boolean {
    return this.local.size > 0;
  }

  /** Requests out and not answered yet (work the node still waits on; an open stream doesn't count). */
  get waiting(): number {
    let n = 0;
    for (const out of this.outbound.values()) if (out.state === "waiting") n += 1;
    return n;
  }

  /** Outbound responses whose stream head arrived and that haven't ended or reset. */
  get streaming(): number {
    let n = 0;
    for (const out of this.outbound.values()) if (out.state === "streaming") n += 1;
    return n;
  }

  /** Whether the node holds a WebSocket it opened to a peer. */
  get holdsSockets(): boolean {
    return this.sockets.size > 0;
  }

  /** Inbound connections not closed yet (awaiting a response or streaming one). */
  get serving(): number {
    return this.inbound.size;
  }

  /** Response body pumps that yielded at the turn's budget and are waiting for a later turn. */
  get hasPausedPumps(): boolean {
    for (const inb of this.inbound.values()) {
      if (inb.paused && inb.state !== "closed") return true;
    }
    return false;
  }

  /**
   * Starts a platform turn: resets every stream's per-turn pump budget and resumes any pump that
   * yielded after reaching the previous turn's budget.
   */
  beginTurn(): void {
    if (this.dead) return;
    for (const inb of [...this.inbound.values()]) {
      inb.pumpReads = 0;
      inb.pumpChunks = 0;
      inb.pumpBytes = 0;
      if (inb.paused && inb.state !== "closed") {
        inb.paused = false;
        this.pump(inb);
      }
    }
  }

  /** Records a request the node received on an inbound connection, so forwarding it carries `cf`. */
  markInbound(request: Request): void {
    this.inboundRequests.add(request);
  }

  /** Waits for local work, unless that waits for the turn to end. */
  async settleLocal(): Promise<void> {
    while (this.local.size > 0 && this.reads === 0) await Promise.race([Promise.allSettled([...this.local]), new Promise<void>((resolve) => (this.onRead = resolve))]);
  }

  /** The body of a request or response the node got. In an object, its first read ends the turn, as in workerd. */
  body(bytes: Uint8Array | null): Uint8Array | ReadableStream<Uint8Array> | null {
    if (this.opts.endTurn === undefined || bytes === null) return bytes;
    const pull = async (c: ReadableStreamDefaultController<Uint8Array>) => {
      // What's written right after the call is part of the turn.
      await null;
      const ended = this.dead ? null : this.opts.endTurn!();
      if (ended !== null) {
        this.reads += 1;
        this.onRead();
        // If the object fails, this never comes, and the body doesn't either.
        await ended;
        this.reads -= 1;
      }
      if (bytes.length > 0) c.enqueue(bytes.slice());
      c.close();
    };
    return new ReadableStream({ pull }, { highWaterMark: 0 });
  }

  private track(p: Promise<unknown>): void {
    this.local.add(p);
    const done = () => this.local.delete(p);
    void p.then(done, done);
  }

  private emit(m: Message, failed = false): void {
    if (!this.dead) this.send(m, failed);
  }

  /** The node's outbound `fetch`: a request to a `urls` address becomes a `request` message. */
  readonly fetch = ((input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = input instanceof Request ? input.url : input instanceof URL ? input.href : String(input);
    let origin: string | null = null;
    let protocol: string | null = null;
    try {
      const parsed = new URL(url);
      origin = parsed.origin;
      protocol = parsed.protocol;
    } catch {
      origin = null;
    }
    const loading = this.opts.loading?.() === true;
    if (loading && (protocol === "data:" || protocol === "blob:")) return refusedAtTop();
    if (protocol === "data:") {
      // Pure in-memory decoding with no network traffic, as the js() host treats it (its T34
      // case): pass it to the raw fetch, tracked as local work so the node is not quiet until it
      // settles, and record no failure. Whether workerd itself accepts data: fetches was not
      // verified against a deployed Worker; parity with js() is the claim here.
      const local = raw.fetch(input, init);
      this.track(local);
      return local;
    }
    if (protocol === "blob:") {
      // workerd has no blob: fetch: the rejection is local work, and a caught TypeError leaves
      // no failure or network traffic behind.
      const rejected = Promise.reject(new TypeError(`Fetch API cannot load: ${url}`));
      this.track(rejected);
      return rejected;
    }
    const to = this.origins.find(([o]) => o === origin)?.[1];
    if (to === undefined) {
      const failure = new SystemFailure(
        "unhooked-traffic",
        `${this.node} sent a request to ${url}, which isn't a node or fake service of the system (open.urls)`,
      );
      this.failures.push(failure);
      return Promise.reject(failure);
    }
    if (loading) return refusedAtTop();
    return this.request(to, input, init);
  }) as typeof globalThis.fetch;

  /** A request to node `to` (a Durable Object stub's `fetch`, or `fetch` to a known address). */
  request(to: string, input: string | URL | Request, init?: RequestInit): Promise<Response> {
    if (this.dead) return Promise.reject(new Error(`${this.node}'s connections are closed (it was evicted or the trial ended)`));
    const request = input instanceof Request ? input : null;
    const cf = request !== null && this.inboundRequests.has(request);
    const url = request !== null ? request.url : input instanceof URL ? input.href : String(input);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = headerMapOf(new Headers(init?.headers ?? request?.headers));
    const signal = init?.signal ?? request?.signal ?? null;
    const conn = `${this.node}/${this.nextConn++}`;
    const upgrade = (headerOf(headers, "upgrade") ?? "").toLowerCase() === "websocket";
    const aborted = () => signal?.reason ?? new DOMException("The operation was aborted.", "AbortError");
    return new Promise<Response>((resolve, reject) => {
      if (signal?.aborted === true) {
        reject(aborted());
        return;
      }
      // Attached before any body is read, so an abort at any point is seen; detached when the
      // connection closes (a whole response arrived, a stream ended or reset, or it was aborted).
      const entry: Outbound = {
        conn,
        to,
        state: "reading",
        resolve,
        reject,
        controller: null,
        detach: () => {},
      };
      const onAbort = () => {
        if (entry.state === "closed") return;
        const was = entry.state;
        if (was === "reading") {
          entry.state = "closed";
          entry.detach();
          reject(aborted());
          return;
        }
        if (was === "waiting") {
          this.closeOutbound(entry);
          this.emit({ conn, from: this.node, to, kind: "reset", reason: "aborted" });
          reject(aborted());
          return;
        }
        const reason = aborted();
        this.closeOutbound(entry);
        this.emit({ conn, from: this.node, to, kind: "reset", reason: "aborted" });
        try {
          entry.controller?.error(reason);
        } catch {
          // Already closed by the reader.
        }
      };
      entry.detach = () => signal?.removeEventListener("abort", onAbort);
      signal?.addEventListener("abort", onAbort, { once: true });
      const open = (body: Uint8Array | null) => {
        if (entry.state !== "reading" || this.dead) return;
        entry.state = "waiting";
        this.outbound.set(conn, entry);
        if (upgrade) {
          const protocols = protocolsOf(headerOf(headers, "sec-websocket-protocol"));
          this.emit({ conn, from: this.node, to, kind: "ws-open", url, protocols, ...handshakeHeaders(new Headers(init?.headers ?? request?.headers)), ...(cf ? { cf: true } : {}) });
        } else this.emit({ conn, from: this.node, to, kind: "request", method, url, headers, body: body === null ? null : bodyOf(body), ...(cf ? { cf: true } : {}) });
      };
      const fail = (err: unknown) => {
        if (entry.state !== "reading") return;
        entry.state = "closed";
        entry.detach();
        reject(err);
      };
      if (upgrade) return open(null);
      const direct = syncBody(init?.body ?? null);
      if (init?.body !== undefined && direct !== undefined) return open(direct);
      const source = init?.body ?? request?.body ?? null;
      if (source === null) return open(null);
      this.track(new Response(source).arrayBuffer().then((b) => open(new Uint8Array(b)), fail));
    });
  }

  private closeOutbound(out: Outbound): void {
    if (out.state === "closed") return;
    out.state = "closed";
    out.detach();
    this.outbound.delete(out.conn);
    this.closed.add(out.conn);
  }

  /**
   * Delivers a response, chunk, end or reset on one of this node's outbound connections. A
   * message crossing a close this node already made (a response to a request it aborted) is
   * dropped, and so is a reset on a connection it no longer has; anything else on an unknown
   * connection is a protocol error.
   */
  deliver(msg: WireMessage): void {
    if (this.dead) return;
    const sock = this.sockets.get(msg.conn);
    if (sock !== undefined && msg.from === sock.to) {
      if (msg.kind === "ws-message") sock.end.receive(msg.body);
      else if (msg.kind === "ws-ping") {
        if (sock.closedBy === undefined) this.emit({
          conn: msg.conn,
          from: this.node,
          to: sock.to,
          kind: "ws-pong",
          ...(msg.body === undefined ? {} : { body: msg.body }),
        });
      } else if (msg.kind === "ws-pong") {
        // Cloudflare's WebSocket API exposes no pong event.
      } else if (msg.kind === "ws-close" && msg.code !== 1006) {
        if (sock.closedBy === "app") this.sockets.delete(msg.conn);
        else {
          sock.closedBy = "peer";
          if (!sock.end.halfOpen) this.closeSocket(msg.conn, msg.code, msg.reason);
        }
        sock.end.closed(msg.code, msg.reason, true, this.sockets.has(msg.conn));
      } else if (msg.kind === "ws-close" || msg.kind === "reset") {
        // The connection is gone: there is nobody to answer.
        this.sockets.delete(msg.conn);
        // Once the peer closed it, a lost connection gives no second event.
        if (sock.closedBy === "peer") sock.end.readyState = 3;
        else sock.end.closed(1006, msg.reason, msg.kind === "ws-close");
      }
      return;
    }
    const out = this.outbound.get(msg.conn);
    if (out !== undefined && msg.from === out.to) {
      this.deliverOutbound(out, msg);
      return;
    }
    if (msg.kind === "reset") {
      const inb = this.inbound.get(msg.conn);
      if (inb !== undefined && inb.state !== "closed") {
        const reader = inb.reader;
        inb.reader = null;
        this.closeInbound(inb);
        inb.abort.abort(new DOMException(msg.reason || "connection reset", "AbortError"));
        if (reader !== null) {
          try {
            void reader.cancel(msg.reason).catch(() => {});
          } catch {
            // Already failed.
          }
        }
      }
      return;
    }
    if (this.closed.has(msg.conn)) return;
    throw new SystemFailure("protocol", `${this.node} got a ${msg.kind} on ${msg.conn}, which it has no connection for`);
  }

  private deliverOutbound(out: Outbound, msg: WireMessage): void {
    if (msg.kind === "ws-accept") {
      if (out.state !== "waiting") throw new SystemFailure("protocol", `${this.node} got a ws-accept on ${out.conn}, which isn't waiting for one`);
      this.closeOutbound(out);
      const end = this.opts.accepted?.(msg.conn, out.to, msg.protocol);
      if (end === undefined) throw new SystemFailure("protocol", `${this.node} got a ws-accept on ${msg.conn} but takes no WebSockets`);
      this.sockets.set(msg.conn, { to: out.to, end });
      out.resolve(new PlatformResponse(null, { status: 101, headers: msg.protocol === null ? {} : { "sec-websocket-protocol": msg.protocol }, webSocket: end }));
      return;
    }
    if (msg.kind === "response") {
      if (out.state !== "waiting") throw new SystemFailure("protocol", `${this.node} got a response on ${out.conn}, which isn't waiting for one`);
      const headers = webHeaders(msg.headers);
      if ("stream" in msg) {
        let controller: ReadableStreamDefaultController<Uint8Array> | null = null;
        const stream = new ReadableStream<Uint8Array>({
          start: (c) => {
            controller = c;
          },
          cancel: () => {
            if (out.state !== "streaming") return;
            this.closeOutbound(out);
            this.emit({ conn: out.conn, from: this.node, to: out.to, kind: "reset", reason: "cancelled" });
          },
        });
        let res: Response;
        try {
          res = new Response(stream, { status: msg.status, headers });
        } catch (err) {
          this.closeOutbound(out);
          try {
            (controller as ReadableStreamDefaultController<Uint8Array> | null)?.close();
          } catch {
            // The controller already errored with the Response.
          }
          out.reject(err);
          return;
        }
        out.state = "streaming";
        out.controller = controller;
        out.resolve(res);
        return;
      }
      const body = NO_BODY_STATUS.has(msg.status) ? null : this.body(bytesOf(msg.body));
      let res: Response;
      try {
        res = new Response(body, { status: msg.status, headers });
      } catch (err) {
        this.closeOutbound(out);
        out.reject(err);
        return;
      }
      this.closeOutbound(out);
      out.resolve(res);
      return;
    }
    if (msg.kind === "chunk") {
      if (out.state !== "streaming") throw new SystemFailure("protocol", `${this.node} got a chunk on ${out.conn}, which isn't streaming`);
      out.controller?.enqueue(bytesOf(msg.body));
      return;
    }
    if (msg.kind === "end") {
      if (out.state !== "streaming") throw new SystemFailure("protocol", `${this.node} got an end on ${out.conn}, which isn't streaming`);
      this.closeOutbound(out);
      out.controller?.close();
      return;
    }
    if (msg.kind === "reset") {
      // The reason is the error's message, as workerd reports a reset (`ctx.abort("...")`) to the
      // caller.
      const was = out.state;
      this.closeOutbound(out);
      const err = new Error(msg.reason || `connection reset by ${msg.from}`);
      if (was === "waiting") out.reject(err);
      else if (was === "streaming") {
        try {
          out.controller?.error(err);
        } catch {
          // Already closed by the reader.
        }
      }
      return;
    }
    this.closeOutbound(out);
    throw new SystemFailure("protocol", `${this.node} got an unexpected ${msg.kind} on ${out.conn}`);
  }

  /** Whether `msg` answers one of this node's outbound connections (or is a frame on one of its WebSockets). */
  answers(msg: WireMessage): boolean {
    return msg.kind !== "request" && msg.kind !== "ws-open" && (this.outbound.has(msg.conn) || this.sockets.has(msg.conn));
  }

  /** Sends a frame on an outbound WebSocket this node holds. */
  sendFrame(conn: string, body: Body): void {
    const sock = this.sockets.get(conn);
    if (sock !== undefined) this.emit({ conn, from: this.node, to: sock.to, kind: "ws-message", body });
  }

  /** Closes an outbound WebSocket this node holds: it goes now if the peer closed first, else with the peer's close. */
  closeSocket(conn: string, code: number, reason: string): void {
    const sock = this.sockets.get(conn);
    if (sock === undefined) return;
    if (sock.closedBy === "peer") this.sockets.delete(conn);
    else sock.closedBy = "app";
    this.emit({ conn, from: this.node, to: sock.to, kind: "ws-close", code, reason });
  }

  /** Marks a connection as closed so late crossing ws-close/reset frames on it are ignored. */
  markClosed(conn: string): void {
    this.closed.add(conn);
  }

  /** Hands an outbound WebSocket over to the platform (a Worker proxying it): the wire no longer reads it. */
  release(conn: string): { to: string; end: TearWebSocket } | null {
    const sock = this.sockets.get(conn);
    if (sock === undefined || sock.closedBy !== undefined) return null;
    this.sockets.delete(conn);
    return sock;
  }

  /** An inbound connection opened (a request arrived); returns its abort signal (T73). */
  accept(conn: string, from: string): AbortSignal {
    const inb: Inbound = {
      conn,
      from,
      abort: new AbortController(),
      state: "handling",
      status: 0,
      headers: {},
      parts: [],
      ended: false,
      failed: false,
      error: undefined,
      reader: null,
      reading: false,
      paused: false,
      pending: null,
      pumpReads: 0,
      pumpChunks: 0,
      pumpBytes: 0,
    };
    this.inbound.set(conn, inb);
    return inb.abort.signal;
  }

  private closeInbound(inb: Inbound): void {
    if (inb.state === "closed") return;
    inb.state = "closed";
    inb.paused = false;
    inb.pending = null;
    inb.reading = false;
    this.inbound.delete(inb.conn);
  }

  /** Answers an inbound connection with `res`: whole once its body ends, or streaming turn by turn. */
  respond(conn: string, res: Response): void {
    const inb = this.inbound.get(conn);
    if (inb === undefined || inb.state !== "handling") return;
    if (!(res instanceof Response)) {
      this.respondError(conn, new Error("the fetch handler didn't return a Response"));
      return;
    }
    let headers: ReturnType<typeof headerMapOf>;
    try {
      if (res.status === 101) {
        if (this.opts.upgrade?.(conn, inb.from, res) === true) {
          this.closeInbound(inb);
          return;
        }
        const err = new Error("a 101 response needs a WebSocket the platform accepted (accept(), ctx.acceptWebSocket, or a stub's)");
        // A client sees a refused upgrade only as a 1006, so the trial fails with the reason. A 101
        // with no WebSocket is the app's own error, a 500 on workerd too.
        if (webSocketOf(res) !== null) this.failures.push(new SystemFailure("defect", err.message));
        this.respondError(conn, err);
        return;
      }
      headers = headerMapOf(res.headers);
      if (res.bodyUsed) throw new TypeError("Body already used");
    } catch (err) {
      this.respondError(conn, err);
      return;
    }
    inb.state = "responding";
    inb.status = res.status;
    inb.headers = headers;
    let body: ReadableStream<Uint8Array> | null;
    try {
      body = res.body;
    } catch (err) {
      this.respondError(conn, err);
      return;
    }
    if (body === null) {
      inb.ended = true;
      this.track(Promise.resolve().then(() => this.finishBuffered(inb)));
      return;
    }
    let reader: BodyReader;
    try {
      reader = body.getReader() as unknown as BodyReader;
    } catch (err) {
      this.respondError(conn, err);
      return;
    }
    inb.reader = reader;
    this.pump(inb);
  }

  private budgetLeft(inb: Inbound): boolean {
    return inb.pumpReads < MAX_PUMP_READS_PER_TURN && inb.pumpChunks < MAX_PUMP_CHUNKS_PER_TURN && inb.pumpBytes < MAX_PUMP_BYTES_PER_TURN;
  }

  /** Appends as much of `bytes` as this turn's budget allows, holding any remainder for next turn. */
  private appendChunk(inb: Inbound, bytes: Uint8Array): void {
    if (bytes.length === 0) return;
    const remaining = MAX_PUMP_BYTES_PER_TURN - inb.pumpBytes;
    const take = Math.max(0, Math.min(bytes.length, remaining));
    if (take === 0 || inb.pumpChunks >= MAX_PUMP_CHUNKS_PER_TURN) {
      inb.pending = bytes;
      return;
    }
    inb.parts.push(take === bytes.length ? bytes : bytes.subarray(0, take));
    inb.pumpBytes += take;
    inb.pumpChunks += 1;
    if (take < bytes.length) inb.pending = bytes.subarray(take);
  }

  private failInbound(inb: Inbound, err: unknown): void {
    if (inb.state === "closed") return;
    inb.failed = true;
    inb.error = err;
    inb.paused = false;
    inb.pending = null;
    inb.reading = false;
    const reader = inb.reader;
    inb.reader = null;
    if (reader !== null) {
      const reason = errorMessage(err);
      try {
        void reader.cancel(reason).catch(() => {});
      } catch {
        // The reader already failed.
      }
    }
  }

  /** Reads the next piece of a response body within the current turn's budget. */
  private pump(inb: Inbound): void {
    if (this.dead || inb.state === "closed" || inb.state === "handling") return;
    if (inb.reading || inb.paused) return;
    const reader = inb.reader;
    if (reader === null) return;
    if (inb.pending !== null) {
      if (!this.budgetLeft(inb)) {
        inb.paused = true;
        return;
      }
      const pending = inb.pending;
      inb.pending = null;
      this.appendChunk(inb, pending);
      if (inb.pending !== null || !this.budgetLeft(inb)) {
        inb.paused = true;
        return;
      }
    }
    if (!this.budgetLeft(inb)) {
      inb.paused = true;
      return;
    }
    inb.reading = true;
    let read: Promise<{ done: boolean; value?: unknown }>;
    try {
      read = reader.read();
    } catch (err) {
      inb.reading = false;
      this.failInbound(inb, err);
      return;
    }
    Promise.resolve(read).then(
      (res) => {
        inb.reading = false;
        if (this.dead || inb.state === "closed" || inb.reader !== reader) return;
        try {
          this.acceptRead(inb, res);
        } catch (err) {
          this.failInbound(inb, err);
        }
      },
      (err: unknown) => {
        inb.reading = false;
        if (this.dead || inb.state === "closed" || inb.reader !== reader) return;
        this.failInbound(inb, err);
      },
    );
  }

  private acceptRead(inb: Inbound, res: { done: boolean; value?: unknown }): void {
    inb.pumpReads += 1;
    if (res.done) {
      inb.ended = true;
      inb.reader = null;
      inb.paused = false;
      inb.pending = null;
      if (inb.state === "responding") this.finishBuffered(inb);
      return;
    }
    if (res.value !== undefined) {
      const bytes = chunkBytes(res.value);
      if (bytes.length > 0) this.appendChunk(inb, bytes);
    }
    if (inb.pending !== null || !this.budgetLeft(inb)) {
      inb.paused = true;
      return;
    }
    this.pump(inb);
  }

  /** Emits a whole response when its body ended before the turn's first stream flush. */
  private finishBuffered(inb: Inbound): void {
    if (inb.state !== "responding" || !inb.ended || inb.failed) return;
    inb.state = "closed";
    inb.paused = false;
    inb.pending = null;
    this.inbound.delete(inb.conn);
    this.emit({
      conn: inb.conn,
      from: this.node,
      to: inb.from,
      kind: "response",
      status: inb.status,
      headers: inb.headers,
      body: bodyOf(concat(inb.parts)),
    });
  }

  /**
   * Ends the turn's streaming: a response still open goes out as a stream head (and any chunk
   * gathered so far), and every open stream's chunks go out as one `chunk` per connection, then
   * `end` or `reset` for streams that finished or failed.
   */
  flush(): void {
    if (this.dead) return;
    const entries = [...this.inbound.values()];
    // All whole responses, resets before a head, and stream heads first, in send order.
    for (const inb of entries) {
      if (inb.state === "closed") continue;
      if (inb.state !== "responding") continue;
      if (inb.ended) {
        this.finishBuffered(inb);
        continue;
      }
      if (inb.failed && inb.parts.length === 0) {
        const reason = errorMessage(inb.error);
        this.closeInbound(inb);
        this.emit({ conn: inb.conn, from: this.node, to: inb.from, kind: "reset", reason });
        continue;
      }
      inb.state = "streaming";
      this.emit({ conn: inb.conn, from: this.node, to: inb.from, kind: "response", status: inb.status, headers: inb.headers, stream: true });
    }
    // Then every streaming connection's chunks and closing frame, in send order.
    for (const inb of entries) {
      if (inb.state !== "streaming") continue;
      if (inb.parts.length > 0) {
        const body = bodyOf(concat(inb.parts));
        inb.parts = [];
        this.emit({ conn: inb.conn, from: this.node, to: inb.from, kind: "chunk", body });
      }
      if (inb.failed) {
        const reason = errorMessage(inb.error);
        const reader = inb.reader;
        inb.reader = null;
        this.closeInbound(inb);
        if (reader !== null) {
          try {
            void reader.cancel(reason).catch(() => {});
          } catch {
            // Already failed.
          }
        }
        this.emit({ conn: inb.conn, from: this.node, to: inb.from, kind: "reset", reason });
      } else if (inb.ended) {
        this.closeInbound(inb);
        this.emit({ conn: inb.conn, from: this.node, to: inb.from, kind: "end" });
      }
    }
  }

  /** Answers an inbound connection with a 500 (the handler threw, as workerd reports it). */
  respondError(conn: string, err: unknown): void {
    const inb = this.inbound.get(conn);
    if (inb === undefined) return;
    const reader = inb.reader;
    inb.reader = null;
    this.closeInbound(inb);
    if (reader !== null) {
      try {
        void reader.cancel(errorMessage(err)).catch(() => {});
      } catch {
        // Already failed.
      }
    }
    const text = errorMessage(err);
    this.emit({ conn, from: this.node, to: inb.from, kind: "response", status: 500, headers: { "content-type": "text/plain" }, body: { text } }, true);
  }

  /**
   * Closes the node's connections for good (eviction, the trial's end): open inbound connections
   * and outbound requests are reset (when `reset`), response body readers are cancelled, and late
   * completions send nothing.
   */
  close(reset: boolean, reason = "evicted"): void {
    if (this.dead) return;
    if (reset) {
      for (const inb of this.inbound.values()) this.send({ conn: inb.conn, from: this.node, to: inb.from, kind: "reset", reason });
      for (const out of this.outbound.values()) this.send({ conn: out.conn, from: this.node, to: out.to, kind: "reset", reason });
    }
    this.dead = true;
    for (const out of this.outbound.values()) {
      out.state = "closed";
      out.detach();
    }
    for (const inb of this.inbound.values()) {
      const reader = inb.reader;
      inb.reader = null;
      inb.state = "closed";
      inb.paused = false;
      inb.pending = null;
      inb.reading = false;
      if (reset) inb.abort.abort(new DOMException(reason, "AbortError"));
      if (reader !== null) {
        try {
          void reader.cancel(reason).catch(() => {});
        } catch {
          // Already failed.
        }
      }
    }
    // A close the app already sent is on its way.
    if (reset) for (const [conn, sock] of this.sockets) if (sock.closedBy !== "app") this.send({ conn, from: this.node, to: sock.to, kind: "ws-close", code: 1006, reason });
    for (const conn of [...this.sockets.keys(), ...this.outbound.keys()]) this.closed.add(conn);
    this.sockets.clear();
    this.inbound.clear();
    this.outbound.clear();
    this.local.clear();
    // A closed wire reports nothing more: failures it collected belong to the gone instance.
    this.failures.length = 0;
  }

  /**
   * Forgets connections whose opening message never left (the output gate dropped it): closing the
   * wire sends nothing on them, and a late completion is dropped.
   */
  forget(conns: Iterable<string>): void {
    for (const conn of conns) {
      const out = this.outbound.get(conn);
      if (out !== undefined) {
        out.state = "closed";
        out.detach();
      }
      this.outbound.delete(conn);
      this.closed.add(conn);
    }
  }

  /** Open connections, for tests. */
  openConnections(): { inbound: string[]; outbound: string[] } {
    return { inbound: [...this.inbound.keys()], outbound: [...this.outbound.keys()] };
  }
}

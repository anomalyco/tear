/**
 * `node:http` and `node:https` in-band (plan §8, steps 4 and 5). A client request
 * (`http.request`, `http.get`) is a `ClientRequest` whose body goes out through the platform's
 * switch `fetch` when it ends, and whose `IncomingMessage` streams the response. A server
 * (`http.createServer(handler).listen(…)`) binds no port: `listen` registers it as the node's
 * inbound side, and each request tear delivers reaches its `request` listeners as a synthetic
 * `IncomingMessage` and `ServerResponse` (as `light-my-request` does), buffered or streamed (SSE).
 */
import { EventEmitter } from "node:events";
import { Readable } from "node:stream";
import { httpDestination } from "../system/hooks.ts";
import { NULL_BODY } from "./body.ts";

type Module = "node:http" | "node:https";

/** What the shims need from the platform. */
export interface HttpPort {
  /** The switch `fetch`; it rejects with an escape for a destination outside the system. */
  fetch(input: string, init: RequestInit): Promise<Response>;
  /** Whether `url` is a peer or fake service of the system. */
  routes(url: string): boolean;
  escape(api: string, destination: string): Error;
  /** Registers a listening server as the node's inbound side. */
  listen(server: TearHttpServer): void;
  unlisten(server: TearHttpServer): void;
  /** An adapter check failed (a response sent twice, …): the request fails with it. */
  check(id: string, detail: string): void;
  /** Fails the node's current request with what a `request` listener threw, instead of an uncaught exception. */
  fail(err: unknown): void;
}

type HeaderInput = string | readonly string[] | number;
/** Headers as `node:http` takes them: an object, a flat `[name, value, …]` list, or `[name, value]` pairs. */
type Headers_ = Record<string, HeaderInput | undefined> | readonly (string | number)[] | readonly (readonly [string, HeaderInput])[];

/** Headers as `node:http` keeps them: a header set to an array goes out as one line per value. */
type HeaderLines = Record<string, string | string[]>;

function headerLine(v: HeaderInput): string | string[] {
  return Array.isArray(v) ? v.map(String) : String(v);
}

function lowerHeaders(h: Headers_ | undefined): HeaderLines {
  const out: HeaderLines = {};
  if (Array.isArray(h)) {
    // A name given more than once keeps every value, as node:http sends one line per entry.
    const list = h as readonly unknown[];
    if (list.every((e): boolean => Array.isArray(e))) {
      for (const [k, v] of list as readonly (readonly [string, HeaderInput])[]) appendLine(out, k, headerLine(v));
      return out;
    }
    const flat = list as readonly (string | number)[];
    if (flat.length % 2 !== 0) throw Object.assign(new TypeError("The argument 'headers' must be an even-length array of names and values"), { code: "ERR_INVALID_ARG_VALUE" });
    for (let i = 0; i < flat.length; i += 2) appendLine(out, String(flat[i]), String(flat[i + 1]));
    return out;
  }
  for (const [k, v] of Object.entries((h ?? {}) as Record<string, HeaderInput | undefined>)) {
    if (v === undefined) continue;
    out[k.toLowerCase()] = headerLine(v);
  }
  return out;
}

function webOf(h: HeaderLines): Headers {
  const out = new Headers();
  for (const [k, v] of Object.entries(h)) for (const one of typeof v === "string" ? [v] : v) out.append(k, one);
  return out;
}

/** Appends to a header as `appendHeader` does: a header set more than once becomes an array. */
function appendLine(h: HeaderLines, name: string, value: string | readonly string[]): void {
  const k = name.toLowerCase();
  const prev = h[k];
  const add = typeof value === "string" ? [value] : value.map(String);
  if (prev === undefined) h[k] = add.length === 1 ? add[0]! : add;
  else h[k] = [...(typeof prev === "string" ? [prev] : prev), ...add];
}

function toBuffer(chunk: unknown, encoding?: unknown): Buffer {
  if (typeof chunk === "string") return Buffer.from(chunk, (typeof encoding === "string" ? encoding : "utf8") as BufferEncoding);
  if (chunk instanceof Uint8Array) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk);
  return Buffer.from(String(chunk));
}

const STATUS_TEXT: Record<number, string> = { 200: "OK", 201: "Created", 204: "No Content", 400: "Bad Request", 404: "Not Found", 500: "Internal Server Error" };

// ---------------------------------------------------------------------------------------------
// Client

interface RequestOptions {
  protocol?: string;
  host?: string;
  hostname?: string;
  port?: number | string;
  path?: string;
  method?: string;
  headers?: Headers_;
  signal?: AbortSignal;
}

/** The URL and options a `request(url?, options?, cb?)` call names. */
function parseArgs(module: Module, args: unknown[]): { url: string; opts: RequestOptions; cb: ((res: Readable) => void) | undefined } {
  let url: URL | null = null;
  let opts: RequestOptions = {};
  let cb: ((res: Readable) => void) | undefined;
  for (const a of args) {
    if (typeof a === "function") cb = a as (res: Readable) => void;
    else if (typeof a === "string") url = new URL(a);
    else if (a instanceof URL) url = a;
    else if (typeof a === "object" && a !== null) opts = { ...opts, ...(a as RequestOptions) };
  }
  if (url === null) url = new URL(httpDestination([opts], module === "node:https" ? "https:" : "http:"));
  else if (opts.path !== undefined) url = new URL(opts.path, url);
  return { url: url.href, opts, cb };
}

/** An `IncomingMessage`: a readable body with the head as properties. */
function incoming(head: { statusCode?: number; statusMessage?: string; method?: string; url?: string; headers: Headers }): Readable & Record<string, unknown> {
  const msg = new Readable({ read() {} }) as Readable & Record<string, unknown>;
  // As node:http reads them: `set-cookie` always an array, one raw line per cookie.
  const headers: HeaderLines = {};
  const headersDistinct: Record<string, string[]> = {};
  const rawHeaders: string[] = [];
  head.headers.forEach((v, k) => {
    if (k !== "set-cookie") {
      headers[k] = v;
      headersDistinct[k] = [v];
      rawHeaders.push(k, v);
    } else if (!(k in headers)) {
      const cookies = head.headers.getSetCookie();
      headers[k] = cookies;
      headersDistinct[k] = [...cookies];
      for (const c of cookies) rawHeaders.push(k, c);
    }
  });
  Object.assign(msg, {
    ...head,
    headers,
    headersDistinct,
    rawHeaders,
    httpVersion: "1.1",
    httpVersionMajor: 1,
    httpVersionMinor: 1,
    trailers: {},
    trailersDistinct: {},
    rawTrailers: [],
    complete: false,
    aborted: false,
    socket: { remoteAddress: "127.0.0.1", remotePort: 0, encrypted: false, destroy() {}, setTimeout() {}, setNoDelay() {}, setKeepAlive() {} },
    setTimeout() {
      return msg;
    },
  });
  msg.connection = msg.socket;
  return msg;
}

/** Streams a web body into a readable, then ends it (or destroys it with the error). */
function pump(body: ReadableStream<Uint8Array> | null, into: Readable & Record<string, unknown>): void {
  if (body === null) {
    into.complete = true;
    into.push(null);
    return;
  }
  const reader = body.getReader();
  const next = (): void => {
    reader.read().then(
      ({ done, value }) => {
        if (done) {
          into.complete = true;
          into.push(null);
          return;
        }
        into.push(Buffer.from(value));
        next();
      },
      (err: unknown) => {
        into.aborted = true;
        into.destroy(err instanceof Error ? err : new Error(String(err)));
      },
    );
  };
  next();
}

/** `http.ClientRequest`, in-band: the request goes out through the switch when it ends. */
export class TearClientRequest extends EventEmitter {
  readonly method: string;
  readonly path: string;
  readonly host: string;
  readonly protocol: string;
  readonly reusedSocket = false;
  aborted = false;
  destroyed = false;
  writableEnded = false;
  finished = false;
  headersSent = false;
  readonly socket = { remoteAddress: "127.0.0.1", destroy() {}, setTimeout() {}, setNoDelay() {}, setKeepAlive() {} };
  private readonly headers: HeaderLines;
  private readonly parts: Buffer[] = [];
  private readonly controller = new AbortController();

  private readonly port: HttpPort;
  private readonly url: string;

  constructor(
    port: HttpPort,
    url: string,
    opts: RequestOptions,
    cb: ((res: Readable) => void) | undefined,
  ) {
    super();
    this.port = port;
    this.url = url;
    const u = new URL(url);
    this.method = (opts.method ?? "GET").toUpperCase();
    this.path = u.pathname + u.search;
    this.host = u.hostname;
    this.protocol = u.protocol;
    this.headers = lowerHeaders(opts.headers);
    if (cb !== undefined) this.once("response", cb);
    opts.signal?.addEventListener("abort", () => this.destroy(new DOMException("The operation was aborted.", "AbortError")), { once: true });
  }

  setHeader(name: string, value: string | number | string[]): this {
    this.headers[name.toLowerCase()] = headerLine(value);
    return this;
  }

  appendHeader(name: string, value: string | readonly string[]): this {
    appendLine(this.headers, name, value);
    return this;
  }

  getHeader(name: string): string | string[] | undefined {
    return this.headers[name.toLowerCase()];
  }

  getHeaders(): HeaderLines {
    return { ...this.headers };
  }

  getHeaderNames(): string[] {
    return Object.keys(this.headers);
  }

  hasHeader(name: string): boolean {
    return name.toLowerCase() in this.headers;
  }

  removeHeader(name: string): void {
    delete this.headers[name.toLowerCase()];
  }

  flushHeaders(): void {}
  setTimeout(_ms: number, cb?: () => void): this {
    if (cb !== undefined) this.once("timeout", cb);
    return this;
  }
  setNoDelay(): void {}
  setSocketKeepAlive(): void {}

  write(chunk: unknown, encoding?: unknown, cb?: () => void): boolean {
    if (this.writableEnded) {
      this.emit("error", Object.assign(new Error("write after end"), { code: "ERR_STREAM_WRITE_AFTER_END" }));
      return false;
    }
    this.parts.push(toBuffer(chunk, encoding));
    const done = typeof encoding === "function" ? (encoding as () => void) : cb;
    if (done !== undefined) queueMicrotask(done);
    return true;
  }

  end(chunk?: unknown, encoding?: unknown, cb?: () => void): this {
    if (this.writableEnded) return this;
    if (typeof chunk === "function") cb = chunk as () => void;
    else if (chunk !== undefined && chunk !== null) this.parts.push(toBuffer(chunk, encoding));
    if (typeof encoding === "function") cb = encoding as () => void;
    this.writableEnded = true;
    this.headersSent = true;
    const body = this.parts.length === 0 ? undefined : Buffer.concat(this.parts);
    const init: RequestInit = { method: this.method, headers: webOf(this.headers), signal: this.controller.signal };
    if (body !== undefined && this.method !== "GET" && this.method !== "HEAD") init.body = body;
    this.port.fetch(this.url, init).then(
      (res) => {
        if (this.destroyed) return;
        this.finished = true;
        const msg = incoming({ statusCode: res.status, statusMessage: res.statusText || STATUS_TEXT[res.status] || "", headers: res.headers });
        this.emit("response", msg);
        pump(res.body, msg);
      },
      (err: unknown) => {
        if (this.destroyed && this.aborted) return;
        this.emit("error", err instanceof Error ? err : new Error(String(err)));
        this.emit("close");
      },
    );
    this.emit("finish");
    if (cb !== undefined) queueMicrotask(cb);
    return this;
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    this.destroy();
    this.emit("abort");
  }

  destroy(err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.aborted = true;
    this.controller.abort(err ?? new DOMException("The operation was aborted.", "AbortError"));
    if (err !== undefined) queueMicrotask(() => this.emit("error", err));
    queueMicrotask(() => this.emit("close"));
    return this;
  }
}

/** `http.request` / `http.get` in-band, or an escape for a destination outside the system. */
export function clientRequest(port: HttpPort, module: Module, get: boolean, args: unknown[]): TearClientRequest {
  const { url, opts, cb } = parseArgs(module, args);
  if (!port.routes(url)) throw port.escape(`${module} ${get ? "get" : "request"}`, url);
  const req = new TearClientRequest(port, url, get ? { ...opts, method: "GET" } : opts, cb);
  if (get) req.end();
  return req;
}

// ---------------------------------------------------------------------------------------------
// Server

/** `http.ServerResponse`, in-band: its writes become the web `Response` the platform sends. */
export class TearServerResponse extends EventEmitter {
  statusCode = 200;
  statusMessage = "";
  headersSent = false;
  writableEnded = false;
  finished = false;
  destroyed = false;
  sendDate = false;
  readonly req: unknown;
  private readonly headers: HeaderLines = {};
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private readonly pending: Uint8Array[] = [];
  private ended = false;

  private readonly port: HttpPort;
  private readonly conn: string;
  private readonly commit: (res: Response) => void;

  constructor(
    port: HttpPort,
    conn: string,
    req: unknown,
    commit: (res: Response) => void,
  ) {
    super();
    this.port = port;
    this.conn = conn;
    this.commit = commit;
    this.req = req;
  }

  setHeader(name: string, value: string | number | readonly string[]): this {
    if (this.headersSent) throw Object.assign(new Error("Cannot set headers after they are sent to the client"), { code: "ERR_HTTP_HEADERS_SENT" });
    this.headers[name.toLowerCase()] = headerLine(value);
    return this;
  }

  appendHeader(name: string, value: string | readonly string[]): this {
    if (this.headersSent) throw Object.assign(new Error("Cannot set headers after they are sent to the client"), { code: "ERR_HTTP_HEADERS_SENT" });
    appendLine(this.headers, name, value);
    return this;
  }

  getHeader(name: string): string | string[] | undefined {
    return this.headers[name.toLowerCase()];
  }

  getHeaders(): HeaderLines {
    return { ...this.headers };
  }

  getHeaderNames(): string[] {
    return Object.keys(this.headers);
  }

  hasHeader(name: string): boolean {
    return name.toLowerCase() in this.headers;
  }

  removeHeader(name: string): void {
    delete this.headers[name.toLowerCase()];
  }

  writeHead(status: number, message?: string | Headers_, headers?: Headers_): this {
    if (this.headersSent) {
      this.port.check("response-twice", `${this.conn}: writeHead(${status}) after the response head was sent`);
      return this;
    }
    this.statusCode = status;
    if (typeof message === "string") this.statusMessage = message;
    else headers = message;
    for (const [k, v] of Object.entries(lowerHeaders(headers))) this.headers[k] = v;
    this.send();
    return this;
  }

  flushHeaders(): void {
    this.send();
  }

  setTimeout(_ms: number, _cb?: () => void): this {
    return this;
  }

  write(chunk: unknown, encoding?: unknown, cb?: () => void): boolean {
    if (this.writableEnded) {
      this.port.check("response-twice", `${this.conn}: write after the response ended`);
      return false;
    }
    // The connection is gone (the client reset it, or the app destroyed it): like Node, drop it.
    if (this.destroyed) return false;
    this.send();
    const bytes = toBuffer(chunk, encoding);
    if (this.controller !== null) this.controller.enqueue(new Uint8Array(bytes));
    else this.pending.push(new Uint8Array(bytes));
    const done = typeof encoding === "function" ? (encoding as () => void) : cb;
    if (done !== undefined) queueMicrotask(done);
    return true;
  }

  end(chunk?: unknown, encoding?: unknown, cb?: () => void): this {
    if (this.writableEnded) {
      this.port.check("response-twice", `${this.conn}: end() called on a response that already ended`);
      return this;
    }
    if (this.destroyed) {
      this.writableEnded = true;
      this.finished = true;
      return this;
    }
    if (typeof chunk === "function") cb = chunk as () => void;
    else {
      if (typeof encoding === "function") {
        cb = encoding as () => void;
        encoding = undefined;
      }
      if (chunk !== undefined && chunk !== null) this.write(chunk, encoding);
    }
    this.send();
    this.writableEnded = true;
    this.finished = true;
    this.ended = true;
    this.controller?.close();
    queueMicrotask(() => {
      this.emit("finish");
      this.emit("close");
      cb?.();
    });
    return this;
  }

  /** Closes the connection without ending the response: the client sees a reset. */
  destroy(err?: Error): this {
    if (this.destroyed) return this;
    this.destroyed = true;
    this.send();
    if (!this.ended) this.controller?.error(err ?? new Error("the server destroyed the response before ending it"));
    this.controller = null;
    queueMicrotask(() => this.emit("close"));
    return this;
  }

  /** The client reset the connection. */
  reset(): void {
    this.destroyed = true;
    this.controller = null;
    queueMicrotask(() => this.emit("close"));
  }

  private send(): void {
    if (this.headersSent) return;
    this.headersSent = true;
    const pending = this.pending;
    const ended = () => this.ended;
    const body = new ReadableStream<Uint8Array>({
      start: (c) => {
        this.controller = c;
        for (const p of pending.splice(0)) c.enqueue(p);
        if (ended()) c.close();
      },
    });
    const noBody = NULL_BODY.has(this.statusCode);
    this.commit(new Response(noBody ? null : body, { status: this.statusCode, statusText: this.statusMessage, headers: webOf(this.headers) }));
  }
}

/** `http.Server`, in-band: `listen` registers it, binding nothing. */
export class TearHttpServer extends EventEmitter {
  listening = false;
  keepAliveTimeout = 5000;
  headersTimeout = 60000;
  requestTimeout = 300000;
  timeout = 0;
  maxHeadersCount: number | null = null;
  private port_ = 80;

  private readonly port: HttpPort;
  readonly module: Module;

  constructor(
    port: HttpPort,
    module: Module,
    args: unknown[],
  ) {
    super();
    this.port = port;
    this.module = module;
    const handler = args.find((a) => typeof a === "function") as ((req: unknown, res: unknown) => void) | undefined;
    if (handler !== undefined) this.on("request", handler);
  }

  listen(...args: unknown[]): this {
    const cb = args.find((a) => typeof a === "function") as (() => void) | undefined;
    const first = args[0];
    if (typeof first === "number") this.port_ = first;
    else if (typeof first === "object" && first !== null && typeof (first as { port?: unknown }).port === "number") this.port_ = (first as { port: number }).port;
    this.port.listen(this);
    this.listening = true;
    queueMicrotask(() => {
      this.emit("listening");
      cb?.();
    });
    return this;
  }

  address(): { address: string; family: string; port: number } | null {
    return this.listening ? { address: "127.0.0.1", family: "IPv4", port: this.port_ } : null;
  }

  close(cb?: (err?: Error) => void): this {
    this.port.unlisten(this);
    this.listening = false;
    queueMicrotask(() => {
      this.emit("close");
      cb?.();
    });
    return this;
  }

  closeAllConnections(): void {}
  closeIdleConnections(): void {}
  setTimeout(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }

  /**
   * One delivered request, as a web handler: the `request` listeners get a synthetic
   * `IncomingMessage` and `ServerResponse`; the promise resolves when the response head is sent.
   * What a listener throws is the node's uncaught exception, not an answer.
   */
  handle(conn: string, req: Request): Promise<Response> {
    return new Promise<Response>((resolve) => {
      const u = new URL(req.url);
      const msg = incoming({ method: req.method, url: u.pathname + u.search, headers: req.headers });
      (msg.socket as { encrypted: boolean }).encrypted = this.module === "node:https";
      const res = new TearServerResponse(this.port, conn, msg, resolve);
      req.signal.addEventListener(
        "abort",
        () => {
          // Destroyed first, so a request `close` listener already sees it.
          res.reset();
          msg.aborted = true;
          msg.emit("aborted");
          msg.emit("close");
        },
        { once: true },
      );
      pump(req.body, msg);
      try {
        if (this.listenerCount("request") === 0) {
          res.writeHead(404).end();
          return;
        }
        this.emit("request", msg, res);
      } catch (err) {
        this.port.fail(err);
      }
    });
  }
}

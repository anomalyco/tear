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
import { inspect, types } from "node:util";
import { type HttpOptions, httpAddress, httpOptions } from "../system/hooks.ts";
import { NULL_BODY } from "./body.ts";
import { isFetchReset, refusalOf } from "./http-reset.ts";
import { basic, viewParts } from "./ws.ts";

type Module = "node:http" | "node:https";

const onBun = process.versions["bun"] !== undefined;
const onOldBun = onBun && Bun.semver.satisfies(Bun.version, "<1.5.0");
const arrayBufferDetached = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")?.get;
const [nodeMajor = 0, nodeMinor = 0] = (process.versions?.node ?? "").split(".").map(Number);
/**
 * Whether destroying a request after its whole response arrived drops the error, as Node does since
 * 24.22 and 26.10 (nodejs/node#65952). Bun and earlier Node emit it.
 */
const dropsLateErrors = !onBun && (nodeMajor > 26 || (nodeMajor === 26 && nodeMinor >= 10) || (nodeMajor === 24 && nodeMinor >= 22));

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
  /** Fails the node's current request with what would be an uncaught exception, as what a `request` listener threw. */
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

/** A refused argument, as the runtime's own errors describe it. */
function received(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "function") return `function ${value.name}`;
  if (typeof value !== "object") return `type ${typeof value} (${inspect(value)})`;
  const name = value.constructor?.name;
  return name ? `an instance of ${name}` : onBun ? Bun.inspect(value, { compact: true }) : inspect(value, { depth: -1 });
}

/**
 * Throws for a body chunk the runtime refuses: all but strings and `Uint8Array`s, of any realm. But Bun's
 * client before 1.5.0 takes only its own realm's. And Bun's server takes every buffer and view, `String`
 * objects, and `null` and `undefined`, for which it sends nothing.
 */
function checkChunk(side: "client" | "server", chunk: unknown): void {
  if (typeof chunk === "string") return;
  if (onBun && side === "server") {
    if (chunk === null || chunk === undefined || ArrayBuffer.isView(chunk) || types.isAnyArrayBuffer(chunk) || types.isStringObject(chunk)) return;
  } else if (types.isUint8Array(chunk) && (!onOldBun || chunk instanceof Uint8Array)) return;
  if (chunk === null) throw Object.assign(new TypeError("May not write null values to stream"), { code: "ERR_STREAM_NULL_VALUES" });
  const message = `The "chunk" argument must be of type string or an instance of Buffer or Uint8Array. Received ${received(chunk)}`;
  throw Object.assign(new TypeError(message), { code: "ERR_INVALID_ARG_TYPE" });
}

/** The bytes of a body chunk that passed {@link checkChunk}. */
function toBuffer(side: "client" | "server", chunk: unknown, encoding?: unknown): Buffer {
  if (chunk === null || chunk === undefined) return Buffer.alloc(0);
  if (typeof chunk === "string" || types.isStringObject(chunk)) return Buffer.from(String(chunk), (typeof encoding === "string" ? encoding : "utf8") as BufferEncoding);
  if (onBun && side === "server") {
    try {
      return ArrayBuffer.isView(chunk) ? Buffer.from(...viewParts(chunk)) : Buffer.from(chunk as ArrayBuffer);
    } catch {
      // Its buffer is detached, or shrunk past the view. Bun's server sends nothing for it.
      return Buffer.alloc(0);
    }
  }
  if (ArrayBuffer.isView(chunk)) {
    const buf = chunk.buffer;
    const off = chunk.byteOffset;
    const len = chunk.byteLength;
    try {
      return Buffer.from(buf, off, len);
    } catch (err) {
      // Node sends nothing for a detached `Buffer`, while propagating getter or range errors.
      if (!onBun && Buffer.isBuffer(chunk) && types.isArrayBuffer(buf) && arrayBufferDetached?.call(buf) === true) {
        return Buffer.alloc(0);
      }
      throw err;
    }
  }
  return Buffer.from(chunk as ArrayBuffer);
}

const STATUS_TEXT: Record<number, string> = { 200: "OK", 201: "Created", 204: "No Content", 400: "Bad Request", 404: "Not Found", 500: "Internal Server Error" };

/** Node's AbortError: an `Error` named `AbortError` with `code: "ABORT_ERR"`. */
function abortError(cause: unknown): Error {
  const err = new Error("The operation was aborted", { cause });
  err.name = "AbortError";
  Object.assign(err, { code: "ABORT_ERR" });
  return err;
}

/** Node's ECONNRESET error for a request whose connection is gone. */
function resetError(message: string): Error {
  return Object.assign(new Error(message), { code: "ECONNRESET" });
}

/** A `Connection` header that closes the connection once the response is whole, as node:http reads it. */
const CLOSES = /(?:^|\W)close(?:$|\W)/i;

/** The longest timer Node takes (about 24.8 days). */
const MAX_TIMEOUT = 2 ** 31 - 1;

/** Node's validation of a timeout value (`msecs` for setTimeout, `timeout` for the option). */
function validateTimeout(value: unknown, name: "msecs" | "timeout"): number {
  if (typeof value !== "number") {
    throw Object.assign(new TypeError(`The "${name}" argument must be of type number. Received ${received(value)}`), { code: "ERR_INVALID_ARG_TYPE" });
  }
  if (!Number.isFinite(value) || value < 0) {
    throw Object.assign(new RangeError(`The value of "${name}" is out of range. It must be a non-negative finite number. Received ${value}`), {
      code: "ERR_OUT_OF_RANGE",
    });
  }
  if (value > MAX_TIMEOUT) {
    process.emitWarning(`${value} does not fit into a 32-bit signed integer.\nTimer duration was truncated to ${MAX_TIMEOUT}.`, "TimeoutOverflowWarning");
    return MAX_TIMEOUT;
  }
  return value;
}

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
  timeout?: number;
  auth?: string;
  agent?: { keepAlive?: boolean; maxSockets?: number } | false | null;
}

/** The URL and options a `request(url?, options?, cb?)` call names, as the engine reads them. */
function parseArgs(module: Module, args: unknown[]): { url: string; opts: RequestOptions; cb: ((res: Readable) => void) | undefined } {
  const opts = httpOptions(args) as HttpOptions & RequestOptions;
  const headers = lowerHeaders(opts.headers);
  // A list of headers goes out as it is.
  if (opts.auth && !headers["authorization"] && !Array.isArray(opts.headers)) headers["authorization"] = basic(Buffer.from(opts.auth));
  const cb = args.find((a) => typeof a === "function") as ((res: Readable) => void) | undefined;
  return { url: httpAddress(opts, module === "node:https" ? "https:" : "http:"), opts: { ...opts, method: opts.method || "GET", signal: opts.signal || undefined, headers }, cb };
}

/** An `IncomingMessage`: a readable body with the head as properties. */
export function incoming(
  head: { statusCode?: number; statusMessage?: string; method?: string; url?: string; headers: Headers },
  onDestroy?: (err: Error | null) => void,
): Readable & Record<string, unknown> {
  const msg = new Readable({
    read() {},
    // As Node's `_destroy`: `destroyed` is already true, and an error needs a listener to be emitted.
    destroy(err, done) {
      if (onDestroy === undefined) return done(err);
      onDestroy(err);
      process.nextTick(() => done(this.listenerCount("error") === 0 ? null : err));
    },
  }) as Readable & Record<string, unknown>;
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
function pump(
  body: ReadableStream<Uint8Array> | null,
  into: Readable & Record<string, unknown>,
  hooks?: {
    /** Whether the destination was destroyed from outside, so incoming chunks are dropped. */
    stopped(): boolean;
    chunk(): void;
    done(): void;
    fail(err: Error): void;
  },
): void {
  if (body === null) {
    into.complete = true;
    into.push(null);
    hooks?.done();
    return;
  }
  const reader = body.getReader();
  const next = (): void => {
    reader.read().then(
      ({ done, value }) => {
        if (into.destroyed || hooks?.stopped()) return;
        if (done) {
          into.complete = true;
          into.push(null);
          hooks?.done();
          return;
        }
        into.push(Buffer.from(value));
        hooks?.chunk();
        next();
      },
      (err: unknown) => {
        if (into.destroyed || hooks?.stopped()) return;
        const error = err instanceof Error ? err : new Error(String(err));
        if (hooks !== undefined) {
          hooks.fail(error);
          return;
        }
        into.aborted = true;
        into.destroy(error);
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
  /** Stays `true` after the end or a destroy, as in node:http. `Stream.prototype.pipe` skips chunks without it. */
  writable = true;
  writableEnded = false;
  finished = false;
  headersSent = false;
  /** Whether the connection stays open once the response is whole. Otherwise the request closes then, even unread. */
  shouldKeepAlive: boolean;
  readonly socket = { remoteAddress: "127.0.0.1", destroy() {}, setTimeout() {}, setNoDelay() {}, setKeepAlive() {} };
  private readonly headers: HeaderLines;
  private readonly parts: Buffer[] = [];
  private readonly controller = new AbortController();
  private timeoutTimer: ReturnType<typeof setTimeout> | null = null;
  private timeoutMs: number | null = null;
  private timeoutFired = false;
  private response: (Readable & Record<string, unknown>) | null = null;
  /** Whether the connection is gone or going, whoever ended it. */
  private disconnected = false;
  private closed = false;
  private detachSignal: (() => void) | null = null;

  private readonly port: HttpPort;
  private readonly url: string;

  constructor(
    port: HttpPort,
    url: string,
    opts: RequestOptions,
    cb: ((res: Readable) => void) | undefined,
    defaultAgent: unknown,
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
    let agent: unknown = opts.agent;
    if (agent === undefined || agent === null) {
      if (typeof defaultAgent !== "object" || defaultAgent === null) {
        throw new TypeError(`Cannot read properties of ${String(defaultAgent)} (reading 'protocol')`);
      }
      agent = defaultAgent;
    }
    const a = agent as false | { keepAlive?: boolean; maxSockets?: number };
    this.shouldKeepAlive = typeof a === "object" && a !== null && (a.keepAlive === true || Number.isFinite(a.maxSockets));
    if (cb !== undefined) this.once("response", cb);
    const timeout = opts.timeout === undefined ? 0 : validateTimeout(opts.timeout, "timeout");
    const signal = opts.signal;
    if (signal !== undefined) {
      if (signal.aborted) {
        this.destroy(abortError(signal.reason));
      } else {
        const onAbort = () => this.destroy(abortError(signal.reason));
        signal.addEventListener("abort", onAbort, { once: true });
        this.detachSignal = () => signal.removeEventListener("abort", onAbort);
        // Node listens for the errors of a request with a signal, so one the caller doesn't hear isn't thrown.
        this.on("error", () => {});
      }
    }
    if (timeout > 0) this.applyTimeout(timeout);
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
  setTimeout(ms: number, cb?: () => void): this {
    const value = validateTimeout(ms, "msecs");
    if (cb !== undefined) this.once("timeout", cb);
    this.applyTimeout(value);
    return this;
  }

  private applyTimeout(ms: number): void {
    this.timeoutMs = ms;
    if (!this.timeoutFired && ms > 0 && !this.destroyed) this.touch();
    else this.clearTimer();
  }

  /** Clears the inactivity timer. */
  private clearTimer(): void {
    if (this.timeoutTimer !== null) {
      clearTimeout(this.timeoutTimer);
      this.timeoutTimer = null;
    }
  }

  /** Socket activity: restarts the inactivity timer from now, as Node resets the socket timeout. */
  private touch(): void {
    if (this.timeoutFired || this.timeoutMs === null || this.timeoutMs <= 0 || this.destroyed) return;
    this.clearTimer();
    this.timeoutTimer = setTimeout(() => {
      this.timeoutTimer = null;
      this.timeoutFired = true;
      if (!this.destroyed) this.emit("timeout");
    }, this.timeoutMs);
  }

  /** Marks the request destroyed and releases its timer and signal listener. */
  private detach(): void {
    this.destroyed = true;
    this.clearTimer();
    this.detachSignal?.();
    this.detachSignal = null;
  }

  /** Emits the request's `close` once. */
  private closeRequest(): void {
    if (this.closed) return;
    this.closed = true;
    this.detach();
    this.emit("close");
  }

  /** `IncomingMessage._destroy`: the response was destroyed, by the caller or with its connection. */
  private responseDestroyed(msg: Readable & Record<string, unknown>, err: Error | null): void {
    if (msg.complete && msg.readableEnded) return;
    msg.aborted = true;
    msg.emit("aborted");
    if (this.disconnected) return;
    this.disconnect(err);
    if (err) process.nextTick(() => this.emit("error", err));
    setImmediate(() => this.connectionClosed());
  }

  /** Drops the connection: the server sees a reset. */
  private disconnect(err?: Error | null): void {
    this.disconnected = true;
    this.clearTimer();
    this.controller.abort(err ?? abortError(undefined));
  }

  /**
   * Node's `socketCloseListener`: a response cut short fails, then the request closes. A socket emits
   * `close` after the ticks and microtasks already queued, hence the `setImmediate` around the calls.
   */
  private connectionClosed(error = resetError("aborted")): void {
    this.disconnected = true;
    if (!this.response?.complete) this.response?.destroy(error);
    this.closeRequest();
  }
  setNoDelay(): void {}
  setSocketKeepAlive(): void {}

  write(chunk: unknown, encoding?: unknown, cb?: () => void): boolean {
    checkChunk("client", chunk);
    if (this.writableEnded) {
      this.emit("error", Object.assign(new Error("write after end"), { code: "ERR_STREAM_WRITE_AFTER_END" }));
      return false;
    }
    this.parts.push(toBuffer("client", chunk, encoding));
    this.touch();
    const done = typeof encoding === "function" ? (encoding as () => void) : cb;
    if (done !== undefined) queueMicrotask(done);
    return true;
  }

  end(chunk?: unknown, encoding?: unknown, cb?: () => void): this {
    if (this.writableEnded) return this;
    if (typeof chunk === "function") {
      cb = chunk as () => void;
      chunk = encoding = undefined;
    }
    // Anything falsy, such as `0`, is no chunk.
    if (chunk) checkChunk("client", chunk);
    if (this.destroyed) {
      this.writableEnded = true;
      return this;
    }
    if (chunk) this.parts.push(toBuffer("client", chunk, encoding));
    if (typeof encoding === "function") cb = encoding as () => void;
    this.writableEnded = true;
    this.headersSent = true;
    const connection = this.headers["connection"];
    if (connection !== undefined) this.shouldKeepAlive = !CLOSES.test(String(connection));
    this.touch();
    const body = this.parts.length === 0 ? undefined : Buffer.concat(this.parts);
    const init: RequestInit = { method: this.method, headers: webOf(this.headers), signal: this.controller.signal };
    if (body !== undefined && this.method !== "GET" && this.method !== "HEAD") init.body = body;
    this.port.fetch(this.url, init).then(
      (res) => {
        if (this.destroyed) {
          res.body?.cancel().catch(() => {});
          return;
        }
        this.finished = true;
        this.touch();
        const msg = incoming(
          { statusCode: res.status, statusMessage: res.statusText || STATUS_TEXT[res.status] || "", headers: res.headers },
          (err) => this.responseDestroyed(msg, err),
        );
        this.response = msg;
        if (CLOSES.test(res.headers.get("connection") ?? "")) this.shouldKeepAlive = false;
        // Before the caller's own listeners, so that the request closes before what they queue.
        msg.once("end", () => {
          if (!this.shouldKeepAlive) return;
          this.detach();
          process.nextTick(() => this.closeRequest());
        });
        const hasResponseListener = this.listenerCount("response") > 0;
        this.emit("response", msg);
        if (this.destroyed || msg.destroyed) return;
        pump(res.body, msg, {
          stopped: () => this.destroyed,
          chunk: () => this.touch(),
          done: () => {
            this.clearTimer();
            if (!this.shouldKeepAlive) setImmediate(() => this.connectionClosed());
          },
          fail: (err) => this.connectionClosed(isFetchReset(err) ? resetError("aborted") : err),
        });
        if (!hasResponseListener) msg.resume();
      },
      (err: unknown) => {
        if (this.destroyed) return;
        this.detach();
        const out = refusalOf(err) ?? (isFetchReset(err) ? resetError("socket hang up") : err instanceof Error ? err : new Error(String(err)));
        this.emit("error", out);
        this.closeRequest();
      },
    );
    this.emit("finish");
    if (cb !== undefined) queueMicrotask(cb);
    return this;
  }

  abort(): void {
    if (this.aborted) return;
    this.aborted = true;
    if (!this.writableEnded && this.response === null) {
      // Not sent yet: Node closes the request, then emits `abort`, with no error.
      this.detach();
      this.controller.abort(abortError(undefined));
      this.closeRequest();
      this.emit("abort");
      return;
    }
    this.destroy();
    this.emit("abort");
  }

  destroy(err?: Error | null): this {
    if (this.destroyed) return this;
    this.detach();
    const msg = this.response;
    // Node dumps the response: a finished one ends unread, and the request closes with it.
    msg?.removeAllListeners("data").resume();
    if (this.disconnected || (msg?.complete && dropsLateErrors)) return this;
    this.disconnect(err);
    const error = err ?? (msg === null ? resetError("socket hang up") : null);
    if (error)
      process.nextTick(() => {
        // The response ended first and gave its connection back: nobody hears the socket's error.
        if (msg?.readableEnded && this.shouldKeepAlive) this.port.fail(error);
        else this.emit("error", error);
      });
    if (msg === null) process.nextTick(() => process.nextTick(() => this.connectionClosed()));
    else setImmediate(() => this.connectionClosed());
    return this;
  }
}

/** `http.request` / `http.get` in-band, or an escape for a destination outside the system. */
export function clientRequest(
  port: HttpPort,
  module: Module,
  get: boolean,
  args: unknown[],
  defaultAgent: unknown,
): TearClientRequest {
  const { url, opts, cb } = parseArgs(module, args);
  if (!port.routes(url)) throw port.escape(`${module} ${get ? "get" : "request"}`, url);
  const req = new TearClientRequest(port, url, opts, cb, defaultAgent);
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
  /** Always `true`, as {@link TearClientRequest.writable}. */
  writable = true;
  writableEnded = false;
  finished = false;
  destroyed = false;
  sendDate = false;
  readonly req: unknown;
  private readonly headers: HeaderLines = {};
  private controller: ReadableStreamDefaultController<Uint8Array> | null = null;
  private readonly pending: Uint8Array[] = [];
  private ended = false;
  /** The status committed when the head went out, so later `statusCode` assignments don't flip bodyless mode. */
  private sentStatus: number | null = null;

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

  /** Whether Bun's server ignores written chunks because the response carries no body (HEAD, 204, 304). */
  private hasNoBody(): boolean {
    const status = this.sentStatus ?? this.statusCode;
    return onBun && ((this.req as { method?: string } | null)?.method === "HEAD" || status === 204 || status === 304);
  }

  write(chunk: unknown, encoding?: unknown, cb?: () => void): boolean {
    // Bun's server takes a function for the callback, as `end` does.
    if (onBun && typeof chunk === "function") {
      cb = chunk as () => void;
      chunk = encoding = undefined;
    }
    const noBody = this.hasNoBody();
    // Before the head goes out: the app can still answer 500 to a chunk the runtime refuses.
    // Bun <1.5.0 still checks falsy chunks (0, NaN, false, 0n) in `write` even on bodyless responses.
    if (!noBody || (onOldBun && !chunk)) {
      checkChunk("server", chunk);
      if (onBun && types.isStringObject(chunk)) chunk = String(chunk);
    }
    if (this.writableEnded) {
      this.port.check("response-twice", `${this.conn}: write after the response ended`);
      return false;
    }
    // The connection is gone (the client reset it, or the app destroyed it): like Node, drop it.
    if (this.destroyed) return false;
    this.send();
    if (!noBody) {
      const bytes = toBuffer("server", chunk, encoding);
      if (bytes.length > 0) {
        if (this.controller !== null) this.controller.enqueue(new Uint8Array(bytes));
        else this.pending.push(new Uint8Array(bytes));
      }
    }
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
      // Node still checks the chunk.
      if (!onBun && chunk && typeof chunk !== "function") checkChunk("server", chunk);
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
      // Bun checks falsy chunks (0, NaN, false, 0n) in `end()` even on bodyless responses.
      if (onBun && !chunk && chunk !== undefined && chunk !== null) checkChunk("server", chunk);
      // To Node anything falsy, such as `0`, is no chunk.
      if (onBun ? chunk !== undefined && chunk !== null : chunk) this.write(chunk, encoding);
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
    this.sentStatus = this.statusCode;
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
      const headers = req.headers.has("host") ? req.headers : new Headers(req.headers);
      if (!headers.has("host")) headers.set("host", u.host);
      const msg = incoming({ method: req.method, url: u.pathname + u.search, headers });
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

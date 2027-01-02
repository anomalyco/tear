/**
 * WebSockets & platform globals on the Cloudflare platform: `WebSocketPair`,
 * `WebSocketRequestResponsePair`, `new Response(null, { status: 101, webSocket })`, `caches`,
 * `crypto.subtle.timingSafeEqual`, and the socket objects a Durable Object accepts with the
 * hibernation API (`ctx.acceptWebSocket`).
 */
import type { Body } from "@tear/host/system";
import { bufferBytes } from "./buffers.ts";
import { installTimingSafeEqual } from "./timing-safe-equal.ts";
import { bytesOf, forgetRefusals } from "./wire.ts";

export const READY_CONNECTING = 0;
export const READY_OPEN = 1;
export const READY_CLOSING = 2;
export const READY_CLOSED = 3;
/** workerd's second names for them, which Bun's `WebSocket` lacks. */
const READY_STATES = {
  READY_STATE_CONNECTING: READY_CONNECTING,
  READY_STATE_OPEN: READY_OPEN,
  READY_STATE_CLOSING: READY_CLOSING,
  READY_STATE_CLOSED: READY_CLOSED,
};

/** Where a bound socket's frames go. */
export interface SocketSink {
  send(body: Body): void;
  close(code: number, reason: string): void;
  /** The socket's attachment, kept by the platform (in the object's file for a hibernatable one). */
  attachment?: { get(): unknown; set(value: unknown): void };
}

function frame(data: string | ArrayBuffer | ArrayBufferView): Body {
  if (typeof data === "string") return { text: data };
  // A value the types refuse sends what it always has here, usually an empty frame.
  const bytes = bufferBytes(data) ?? new Uint8Array((data as ArrayBufferView).buffer, (data as ArrayBufferView).byteOffset, (data as ArrayBufferView).byteLength);
  return { bytes: Buffer.from(bytes).toString("base64") };
}

export type BinaryType = "arraybuffer" | "blob";

/** What a new socket starts with: the open trial's Worker decides (`installPlatformGlobals`). */
const NEWEST = { binaryType: "blob" as BinaryType, halfOpen: false, throwStops: false };
let defaults = NEWEST;

/** An incoming frame: text, or an `ArrayBuffer`. */
export function frameData(body: Body): string | ArrayBuffer {
  if ("text" in body) return body.text;
  return bytesOf(body).slice().buffer;
}

export function validateCloseCode(code: number): void {
  // workerd's default: the whole 1000-4999 range except the reserved 1004-1006 and 1015.
  // That deliberately includes 1016-2999, which RFC 6455 leaves for future protocol versions.
  const reserved = code === 1004 || code === 1005 || code === 1006 || code === 1015;
  if (!Number.isInteger(code) || code < 1000 || code > 4999 || reserved) {
    throw new RangeError(`Invalid WebSocket close code: ${code} (must be 1000-4999, except 1004-1006 and 1015)`);
  }
}

/** A close without a code: what its `close` event says, and its `ws-close` message, as in tear's clients. */
const NO_CLOSE_CODE = 1005;

/** `new WebSocketRequestResponsePair(request, response)` for Durable Object auto-response (T74). */
export class WebSocketRequestResponsePair {
  readonly request: string;
  readonly response: string;

  constructor(request: string, response: string) {
    if (typeof request !== "string" || typeof response !== "string") {
      throw new TypeError("WebSocketRequestResponsePair requires string request and response");
    }
    if (request.length > 2048 || response.length > 2048) {
      throw new RangeError("WebSocketRequestResponsePair request and response must be at most 2048 characters");
    }
    this.request = request;
    this.response = response;
  }
}

/** The native methods, whatever the app's socket says. */
const native = EventTarget.prototype;

/** A listener as `addEventListener` takes it (there is no DOM lib here, so the pair is spelled out). */
type SocketListener = EventListener | EventListenerObject;

/** A listener as it was registered, with the wrapper that catches what it throws. */
interface RegisteredListener {
  readonly listener: SocketListener;
  readonly type: string;
  readonly capture: boolean;
  readonly wrapped: EventListener;
  /** The signal the registration was made with, if any: the target removes it when that aborts. */
  readonly signal: AbortSignal | null;
  /** False once the target no longer has the wrapper: its `once` fired, or its signal aborted. */
  live: boolean;
}

function defineConstants(target: object, constants: Record<string, number>): void {
  for (const [name, value] of Object.entries(constants)) Object.defineProperty(target, name, { value, enumerable: true, configurable: true });
}

/**
 * One end of a WebSocket as the platform holds it. The app gets `app`, which keeps this in a private
 * field, so a property the app puts on its socket is only its own, whatever the name.
 */
export class SocketEnd {
  readonly app = new TearWebSocket(this);
  readyState = READY_CONNECTING;
  url: string | null = null;
  protocol: string | null = null;
  /** The other end of its `WebSocketPair`, if it came from one. */
  partner: SocketEnd | null = null;
  /** Set by `ctx.acceptWebSocket`: the tags, and that the platform owns it (hibernation). */
  hibernatable: { readonly tags: readonly string[]; readonly owner: unknown } | null = null;
  /** The connection the platform bound it to. */
  conn: string | null = null;
  private sink: SocketSink | null = null;
  /** What the app sent that waits, in order: for the connection, or for a `Blob` before it to be read. */
  private readonly pending: (Body | { close: [number, string] } | { reading: Blob })[] = [];
  private binary = defaults.binaryType;
  /** The peer's close is left to the app to answer: the Worker's date says, or `accept({ allowHalfOpen })`. */
  halfOpen = defaults.halfOpen;
  /** A listener that throws keeps the event from those after it, and its error goes to whoever dispatched the event. */
  readonly throwStops = defaults.throwStops;
  /** The peer closed it and the platform left the answer to the app, which can still send and close. Also a hibernatable one that's lost. */
  private unanswered = false;
  /** Its connection ended without a close by the app or the platform: `send()` and `close()` do nothing. */
  private gone = false;
  /** The last event a listener's throw stopped (`throwStops`). */
  private stopped: Event | null = null;
  private localAttachment: unknown = null;
  /** For the end a Worker holds: `accept()` was called, so incoming frames go to its listeners. */
  accepted = false;
  /**
   * The listeners the target still has, with their catching wrappers: a registration leaves when
   * its `once` fires, its signal aborts, or it is removed, so a long-lived socket doesn't keep a
   * callback (and its closures) per one-shot registration.
   */
  private readonly registered = new Map<SocketListener, RegisteredListener[]>();
  /** The values of `onopen`, `onmessage`, `onclose` and `onerror`, by event type; none is `null`. */
  private readonly handlers = new Map<string, object>();
  /**
   * The one listener behind those properties: it's registered like any other, so a handler keeps its
   * place among the listeners when it's replaced, and what it throws goes where theirs does.
   * Its `this` is `globalThis`, as on workerd.
   */
  private readonly runHandler = (ev: Event): unknown => {
    const handler = this.handlers.get(ev.type);
    return typeof handler === "function" ? Reflect.apply(handler, globalThis, [ev]) : undefined;
  };
  /** What the listeners threw since `captureListenerErrors`; `null` reports it as Bun would. */
  private listenerErrors: unknown[] | null = null;
  /**
   * Where an async listener's rejection goes even after its dispatch ended (and its errors were
   * taken): the owner keeps reporting for the socket, so a late rejection is still its failure.
   */
  reportListenerError: ((err: unknown) => void) | null = null;

  readonly role: "pair" | "proxy" | "hibernated";

  constructor(role: "pair" | "proxy" | "hibernated") {
    this.role = role;
  }

  get binaryType(): BinaryType {
    return this.binary;
  }

  /** Any other value is ignored, as on workerd. */
  set binaryType(type: BinaryType) {
    if (type === "arraybuffer" || type === "blob") this.binary = type;
  }

  handler(type: string): object | null {
    return this.handlers.get(type) ?? null;
  }

  /** As workerd's: an object that isn't a function is kept but never called, and a primitive is `null`. */
  setHandler(type: string, value: unknown): void {
    if (typeof value === "function" || (typeof value === "object" && value !== null)) {
      this.handlers.set(type, value);
      this.addEventListener(type, this.runHandler);
    } else {
      this.handlers.delete(type);
      this.removeEventListener(type, this.runHandler);
    }
  }

  /**
   * Registers a listener behind a wrapper: Bun reports an exception thrown by an EventTarget
   * listener outside `dispatchEvent`, where the object's runtime can't catch it. A live socket's
   * owner asks for what its listeners threw (`captureListenerErrors`); otherwise it throws on, as
   * before. A promise an async listener returns gets the same treatment when it rejects.
   *
   * `signal`, `once` and `capture` go to the target as they are, so it drops the wrapper when it
   * says: an earlier abort listener that dispatches or stops the abort event sees native timing,
   * since no removal is replayed on this side.
   */
  addEventListener(type: string, listener: SocketListener | null, options?: boolean | AddEventListenerOptions): void {
    if (listener === null) return;
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const optionsObject = typeof options === "object" ? options : undefined;
    const signal = optionsObject?.signal ?? null;
    if (signal?.aborted === true) return;
    const once = optionsObject?.once === true;
    const entries = this.registered.get(listener) ?? [];
    const found = entries.findIndex((e) => e.type === type && e.capture === capture);
    if (found !== -1) {
      // The same listener, type and capture is registered: native's no-op, unless the target has
      // already dropped that wrapper (its `once` fired or its signal aborted). Then the stale entry
      // gives way, and only it: a registration made since is a different entry and stays.
      const old = entries[found]!;
      if (old.live && old.signal?.aborted !== true) return;
      this.drop(old);
      native.removeEventListener.call(this.app, old.type, old.wrapped, old.capture);
    }
    let entry: RegisteredListener | null = null;
    const wrapped: EventListener = (ev) => {
      // The target dropped this wrapper before invoking it: forget the registration now, by identity,
      // so a re-registration made inside the listener stays.
      if (once && entry !== null) this.drop(entry);
      // Where this invocation's async rejection goes, captured now: by the time it rejects, a
      // later event's dispatch may have replaced the socket's reporter, and the failure must keep
      // the name of the event that invoked the listener.
      const rejected = this.listenerRejecter();
      try {
        const result: unknown = typeof listener === "function" ? listener.call(this.app, ev) : listener.handleEvent(ev);
        if (result !== null && (typeof result === "object" || typeof result === "function") && typeof (result as PromiseLike<unknown>).then === "function") {
          // An async listener: its rejection is Bun's uncaught one unless it goes where a throw does.
          void Promise.resolve(result).then(undefined, rejected);
        }
      } catch (err) {
        if (this.throwStops) {
          ev.stopImmediatePropagation();
          this.stopped = ev;
        }
        this.listenerFailed(err);
      }
    };
    entry = { listener, type, capture, wrapped, signal, live: true };
    entries.push(entry);
    this.registered.set(listener, entries);
    // Forgetting only: the target removes the wrapper on abort itself, so nothing is removed here.
    // This hitches a ride on the signal so the map lets go of the registration too, and only that
    // one: an entry the map holds for a later registration stays.
    // The hook can't listen on `signal` itself: an earlier abort listener the app registered may
    // call `stopImmediatePropagation`, which skips every listener after it, and then the entry
    // would outlive the wrapper for the socket's life. A dependent signal aborts in `signal`'s own
    // abort steps, before its abort event is dispatched, so nothing a listener does stops this one;
    // `signal` still goes to the target, so native removal timing is unchanged.
    if (signal !== null) {
      const watch = AbortSignal.any([signal]);
      watch.addEventListener("abort", () => {
        if (entry !== null) this.drop(entry);
      }, { once: true });
    }
    native.addEventListener.call(this.app, type, wrapped, optionsObject === undefined ? capture : optionsObject);
  }

  removeEventListener(type: string, listener: SocketListener | null, options?: boolean | Bun.EventListenerOptions): void {
    if (listener === null) return;
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const entries = this.registered.get(listener);
    const entry = entries?.find((e) => e.type === type && e.capture === capture);
    if (entry === undefined) return;
    this.drop(entry);
    native.removeEventListener.call(this.app, type, entry.wrapped, capture);
  }

  /**
   * Forgets a registration the target already dropped. It goes by identity: the map may hold a
   * different entry for the same listener, made since, and that one stays.
   */
  private drop(entry: RegisteredListener): void {
    entry.live = false;
    const entries = this.registered.get(entry.listener);
    if (entries === undefined) return;
    const at = entries.indexOf(entry);
    if (at === -1) return;
    entries.splice(at, 1);
    if (entries.length === 0) this.registered.delete(entry.listener);
  }

  /** The app's own dispatch: what a listener throws is thrown here (`throwStops`), or only reported. */
  dispatchEvent(ev: Event): boolean {
    const outer = this.listenerErrors;
    const threw: unknown[] = [];
    this.listenerErrors = this.throwStops ? threw : null;
    try {
      const result = native.dispatchEvent.call(this.app, ev);
      if (threw.length > 0) throw threw[0];
      return result;
    } finally {
      this.listenerErrors = outer;
    }
  }

  /** How many registrations the socket keeps, for tests: one the target dropped must not linger. */
  listenerCount(): number {
    let n = 0;
    for (const entries of this.registered.values()) n += entries.length;
    return n;
  }

  /** Where an async listener's rejection goes: the reporter its dispatch was run with. */
  private listenerRejecter(): (err: unknown) => void {
    const report = this.reportListenerError;
    return report ?? ((err) => { throw err; });
  }

  /** A listener's throw: kept for its dispatch, reported to its owner, or thrown on as Bun's. */
  private listenerFailed(err: unknown): void {
    if (this.listenerErrors !== null) this.listenerErrors.push(err);
    else if (this.reportListenerError !== null) this.reportListenerError(err);
    else throw err;
  }

  /**
   * Keeps what the socket's listeners throw, until `takeListenerErrors`, and reports an async
   * listener's rejection to `report`: it can land long after its own dispatch has ended, so each
   * listener invocation keeps the reporter of the dispatch that ran it.
   */
  captureListenerErrors(report?: (err: unknown) => void): void {
    this.listenerErrors = [];
    if (report !== undefined) this.reportListenerError = report;
  }

  /** The exceptions the listeners threw since `captureListenerErrors`, and stops keeping them. */
  takeListenerErrors(): unknown[] {
    const errors = this.listenerErrors ?? [];
    this.listenerErrors = null;
    return errors;
  }

  /** Binds the socket to its connection; frames sent before are sent now, in order. */
  bind(conn: string, sink: SocketSink): void {
    this.conn = conn;
    this.sink = sink;
    if (this.localAttachment !== null) sink.attachment?.set(this.localAttachment);
    this.readyState = READY_OPEN;
    this.flush();
  }

  /** Sends what waits, up to a `Blob` that's still being read. */
  private flush(): void {
    while (this.sink !== null && this.pending.length > 0 && !("reading" in this.pending[0]!)) {
      const p = this.pending.shift() as Body | { close: [number, string] };
      if ("close" in p) this.sink.close(...p.close);
      else this.sink.send(p);
    }
  }

  get bound(): boolean {
    return this.sink !== null;
  }

  /**
   * A non-hibernating `accept()`: a Durable Object's pair end, or the end a Worker gets from a
   * stub. Its frames go to its listeners, and it never hibernates. As on workerd, `allowHalfOpen`
   * counts as a boolean unless it's `undefined`.
   */
  accept(options?: { allowHalfOpen?: boolean } | null): void {
    if (this.role !== "proxy" && this.role !== "pair") {
      throw new Error("accept() takes a WebSocketPair end or a stub's WebSocket");
    }
    // workerd: an end accepted for hibernation (ctx.acceptWebSocket) can't also be accepted here.
    if (this.hibernatable !== null) throw new TypeError("this WebSocket was already accepted");
    if (options?.allowHalfOpen !== undefined) this.halfOpen = Boolean(options.allowHalfOpen);
    this.accepted = true;
    this.readyState = READY_OPEN;
  }

  /** Whether the app closed it, or the peer did and the platform answered. */
  private get done(): boolean {
    return this.readyState === READY_CLOSED || (this.readyState === READY_CLOSING && !this.unanswered);
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    if (this.gone) return;
    if (this.done) throw new TypeError("Can't call WebSocket send() after close().");
    if (data instanceof Blob) {
      const waiting = { reading: data };
      this.pending.push(waiting);
      void data.arrayBuffer().then((bytes) => {
        this.pending[this.pending.indexOf(waiting)] = frame(bytes);
        this.flush();
      });
      return;
    }
    this.pending.push(frame(data));
    this.flush();
  }

  close(code?: number, reason?: string): void {
    if (code !== undefined) validateCloseCode(code);
    else if (reason !== undefined) throw new DOMException("If you specify a WebSocket close reason, you must also specify a code.", "InvalidAccessError");
    if (this.done || this.gone) return;
    this.readyState = this.unanswered ? READY_CLOSED : READY_CLOSING;
    this.pending.push({ close: [code ?? NO_CLOSE_CODE, reason ?? ""] });
    this.flush();
  }

  serializeAttachment(value: unknown): void {
    const text = JSON.stringify(value ?? null);
    if (text.length > 2048) throw new Error(`A WebSocket 'attachment' cannot be larger than 2048 bytes. 'attachment' was ${text.length} bytes.`);
    if (this.sink?.attachment !== undefined) this.sink.attachment.set(JSON.parse(text));
    else this.localAttachment = JSON.parse(text);
  }

  deserializeAttachment(): unknown {
    return this.sink?.attachment !== undefined ? this.sink.attachment.get() : structuredClone(this.localAttachment);
  }

  /**
   * The peer closed it, a hibernatable one, or its connection was lost. It can't survive an eviction
   * now, so the platform forgets it and it keeps its attachment itself. `unanswered`: the app can still send, and close it.
   */
  closedByPeer(unanswered: boolean): void {
    this.localAttachment = this.sink?.attachment?.get() ?? null;
    if (this.sink !== null) this.sink = { send: this.sink.send, close: this.sink.close };
    this.readyState = unanswered ? READY_CLOSING : READY_CLOSED;
    this.unanswered = unanswered;
  }

  /** An incoming frame: its `message` listeners run, each behind a wrapper that can keep a throw. */
  receive(body: Body): void {
    const data = frameData(body);
    const ev = new MessageEvent("message", { data: typeof data !== "string" && this.binary === "blob" ? new Blob([data]) : data });
    native.dispatchEvent.call(this.app, ev);
  }

  /**
   * The peer closed: `close` listeners run, each behind a wrapper that can keep a throw.
   * `unanswered`: the platform sends no close back, so the app can still send, and close it.
   * A lost connection (1006) changes `readyState` only after them, as on workerd, where the app's
   * `close()` in the event still counts, except on a stub's socket (`stub`). A throw that stops the
   * event (`throwStops`) leaves `readyState` alone, unless the app closed it there.
   */
  closed(code: number, reason: string, wasClean: boolean, unanswered = false, stub = false): void {
    const lost = code === 1006;
    const { done } = this;
    if (lost && stub) this.lost();
    if (!lost) this.readyState = unanswered ? READY_CLOSING : READY_CLOSED;
    this.unanswered = unanswered;
    const ev = new Event("close") as Event & { code: number; reason: string; wasClean: boolean };
    Object.assign(ev, { code, reason, wasClean });
    native.dispatchEvent.call(this.app, ev);
    if (!lost) return;
    this.lost();
    if (this.stopped !== ev || this.done !== done) this.readyState = this.gone ? READY_CLOSING : READY_CLOSED;
  }

  /** Its connection is gone: from now on `send()` and `close()` do nothing, unless it was closed already. */
  lost(): void {
    if (!this.done) this.gone = true;
  }

  /** A listener threw `err`, which ends the connection: `error` listeners run, as workerd's. */
  errored(err: unknown): void {
    this.lost();
    this.readyState = READY_CLOSED;
    native.dispatchEvent.call(this.app, new ErrorEvent("error", { message: `Uncaught ${String(err)}`, error: err }));
  }
}

/** The WebSocket an app has. */
export class TearWebSocket extends EventTarget {
  static readonly CONNECTING = READY_CONNECTING;
  static readonly OPEN = READY_OPEN;
  static readonly CLOSING = READY_CLOSING;
  static readonly CLOSED = READY_CLOSED;

  // Types only: the accessors are on the prototype (the static block below), and a field would hide them.
  declare onopen: ((event: Event) => unknown) | null;
  declare onmessage: ((event: MessageEvent) => unknown) | null;
  declare onclose: ((event: Event & { code: number; reason: string; wasClean: boolean }) => unknown) | null;
  declare onerror: ((event: ErrorEvent) => unknown) | null;

  readonly #end: SocketEnd;

  static {
    const { CONNECTING, OPEN, CLOSING, CLOSED } = this;
    defineConstants(this.prototype, { CONNECTING, OPEN, CLOSING, CLOSED, ...READY_STATES });
    for (const name of ["readyState", "url", "protocol"]) Object.defineProperty(this.prototype, name, { enumerable: true });
    for (const type of ["open", "message", "close", "error"]) {
      Object.defineProperty(this.prototype, `on${type}`, {
        configurable: true,
        enumerable: true,
        get(this: TearWebSocket): object | null {
          return this.#end.handler(type);
        },
        set(this: TearWebSocket, value: unknown) {
          this.#end.setHandler(type, value);
        },
      });
    }
  }

  constructor(end: SocketEnd) {
    super();
    this.#end = end;
  }

  /** The platform's side of `ws`, or `null` if it isn't a socket (nor is a `Proxy` of one, as on workerd). */
  static end(ws: unknown): SocketEnd | null {
    return typeof ws === "object" && ws !== null && #end in ws ? ws.#end : null;
  }

  get readyState(): number {
    return this.#end.readyState;
  }

  get url(): string | null {
    return this.#end.url;
  }

  get protocol(): string | null {
    return this.#end.protocol;
  }

  get binaryType(): BinaryType {
    return this.#end.binaryType;
  }

  set binaryType(type: BinaryType) {
    this.#end.binaryType = type;
  }

  get tags(): string[] {
    return [...(this.#end.hibernatable?.tags ?? [])];
  }

  /** workerd's socket has no `tags`, so one the app assigns is its own (`Object.assign(server, { tags })` in the agents SDK). */
  set tags(value: string[]) {
    Object.defineProperty(this, "tags", { value, writable: true, enumerable: true, configurable: true });
  }

  override addEventListener(...args: Parameters<SocketEnd["addEventListener"]>): void {
    this.#end.addEventListener(...args);
  }

  override removeEventListener(...args: Parameters<SocketEnd["removeEventListener"]>): void {
    this.#end.removeEventListener(...args);
  }

  override dispatchEvent(ev: Event): boolean {
    return this.#end.dispatchEvent(ev);
  }

  accept(options?: { allowHalfOpen?: boolean } | null): void {
    this.#end.accept(options);
  }

  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void {
    this.#end.send(data);
  }

  close(code?: number, reason?: string): void {
    this.#end.close(code, reason);
  }

  serializeAttachment(value: unknown): void {
    this.#end.serializeAttachment(value);
  }

  deserializeAttachment(): unknown {
    return this.#end.deserializeAttachment();
  }
}

/** `new WebSocketPair()`: `[client, server]`, as workerd's. */
export class WebSocketPair {
  readonly 0: TearWebSocket;
  readonly 1: TearWebSocket;
  constructor() {
    const client = new SocketEnd("pair");
    const server = new SocketEnd("pair");
    client.partner = server;
    server.partner = client;
    this[0] = client.app;
    this[1] = server.app;
  }
  *[Symbol.iterator](): IterableIterator<TearWebSocket> {
    yield this[0];
    yield this[1];
  }
}

const BaseResponse = globalThis.Response;

/** workerd's `Response`: keeps `webSocket` from its init. */
export class PlatformResponse extends BaseResponse {
  readonly webSocket: TearWebSocket | null;
  constructor(body?: ConstructorParameters<typeof Response>[0], init?: ResponseInit & { webSocket?: unknown }) {
    super(body, init);
    this.webSocket = init?.webSocket instanceof TearWebSocket ? init.webSocket : null;
  }
  static override [Symbol.hasInstance](v: unknown): boolean {
    return v instanceof BaseResponse;
  }
}

/** The WebSocket a response carries (`webSocket` in its init), if any. */
export function webSocketOf(res: Response): SocketEnd | null {
  return TearWebSocket.end((res as { webSocket?: unknown }).webSocket);
}

/** Deterministic in-memory Cloudflare Cache API (`caches.default` / `caches.open(name)`, T72). */
interface CacheEntry {
  readonly status: number;
  readonly statusText: string;
  readonly headers: [string, string][];
  readonly body: Uint8Array;
  readonly expiresNs: bigint | null;
}

/** Parsed `Cache-Control` directives, keeping every `private` token so bare `private` isn't masked by `private=Set-Cookie`. */
interface CacheDirectives {
  /** A directive's value without its quotes, or `true` if it has no `=`. */
  readonly values: Map<string, string | true>;
  readonly privateValues: string[];
}

function cacheDirectives(header: string): CacheDirectives {
  const values = new Map<string, string | true>();
  const privateValues: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    const name = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
    if (name.length === 0) continue;
    const value = eq === -1 ? "" : part.slice(eq + 1).trim();
    if (name === "private") privateValues.push(value.toLowerCase());
    values.set(name, eq === -1 ? true : value.replace(/^"|"$/g, ""));
  }
  return { values, privateValues };
}

function parseCacheSeconds(value: string | true | undefined | null): number {
  if (value === undefined || value === null || value === true) return 0;
  const seconds = Number.parseInt(value, 10);
  return Number.isFinite(seconds) ? seconds : 0;
}

export class TearCache {
  private readonly entries = new Map<string, CacheEntry>();
  private readonly nowNs: () => bigint;

  constructor(nowNs: () => bigint) {
    this.nowNs = nowNs;
  }

  /** The URL an entry is stored under: absolute, without the fragment. Null for a method the cache doesn't serve. */
  private keyOf(req: Request | string | URL, ignoreMethod = false): string | null {
    const method = req instanceof Request ? req.method.toUpperCase() : "GET";
    if (!ignoreMethod && method !== "GET") return null;
    const input = req instanceof Request ? req.url : String(req);
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      throw new TypeError(`Invalid URL: ${input}`);
    }
    url.hash = "";
    return url.href;
  }

  /** The entry under `key`, unless it has expired: then it's dropped. */
  private fresh(key: string): CacheEntry | undefined {
    const entry = this.entries.get(key);
    if (entry === undefined || entry.expiresNs === null || this.nowNs() < entry.expiresNs) return entry;
    this.entries.delete(key);
    return undefined;
  }

  async match(request: Request | string | URL, options?: { ignoreMethod?: boolean }): Promise<Response | undefined> {
    const key = this.keyOf(request, options?.ignoreMethod === true);
    if (key === null) return undefined;
    const entry = this.fresh(key);
    if (entry === undefined) return undefined;
    return new PlatformResponse(entry.body.slice(), { status: entry.status, statusText: entry.statusText, headers: entry.headers });
  }

  async put(request: Request | string | URL, response: Response): Promise<void> {
    const key = this.keyOf(request, false);
    if (key === null) throw new TypeError("Cannot cache response to non-GET request.");
    if (response.status === 206) throw new TypeError("Cannot cache response to a range request (206 Partial Content).");
    if (response.headers.get("vary")?.includes("*")) throw new TypeError("Cannot cache response with 'Vary: *' header.");
    const cc = cacheDirectives(response.headers.get("cache-control") ?? "");
    // A single `private=Set-Cookie` directive stores the response without its cookies. Repeated, or quoted as in
    // Cloudflare's CDN docs (`private="Set-Cookie"`), it's a miss, as on Miniflare; production likely caches both.
    const hasPrivate = cc.privateValues.length > 0;
    const dropCookies = cc.privateValues.length === 1 && cc.privateValues[0] === "set-cookie";
    const cacheable = !cc.values.has("no-store") && (dropCookies || !(hasPrivate || response.headers.has("set-cookie")));
    const now = this.nowNs();
    const nowMs = Number(now / 1_000_000n);
    const parsedDate = Date.parse(response.headers.get("date") ?? "");
    const serverDateMs = Number.isFinite(parsedDate) ? parsedDate : nowMs;
    const rawExpires = response.headers.get("expires");
    const hasExpires = rawExpires !== null && rawExpires.length > 0;
    const expMs = hasExpires ? Date.parse(rawExpires) : Number.NaN;
    const noCache = Boolean(cc.values.get("no-cache"));
    const proxyRevalidate = Boolean(cc.values.get("proxy-revalidate"));
    const lastModMs = Date.parse(response.headers.get("last-modified") ?? "");
    const hasLifetime =
      noCache ||
      proxyRevalidate ||
      cc.values.has("s-maxage") ||
      cc.values.has("max-age") ||
      cc.values.has("immutable") ||
      cc.values.has("stale-while-revalidate") ||
      cc.values.has("stale-if-error") ||
      hasExpires ||
      (Number.isFinite(lastModMs) && serverDateMs > lastModMs);
    let expiresNs: bigint | null = null;
    if (hasLifetime) {
      // As on Miniflare (`http-cache-semantics` with `shared: true`): a lifetime with no `=` or no number is 0,
      // truthy `no-cache` and `proxy-revalidate` zero `maxAge`, an empty `s-maxage=`/`max-age=` falls through to
      // the next lifetime (`max-age`, `Expires`, `Last-Modified`, `immutable`), an unparseable `Expires` expires
      // immediately (RFC 9111 section 5.3), and `stale-if-error`/`stale-while-revalidate` extend TTL past `maxAge - Age`.
      let maxAgeSec: number;
      if (noCache || proxyRevalidate) {
        maxAgeSec = 0;
      } else if (cc.values.get("s-maxage")) {
        maxAgeSec = parseCacheSeconds(cc.values.get("s-maxage"));
      } else if (cc.values.get("max-age")) {
        maxAgeSec = parseCacheSeconds(cc.values.get("max-age"));
      } else {
        // Keep `immutable` at one day (24 * 3600 s) rather than copying Miniflare's 1,000-day (ms-as-s) unit bug.
        const defaultMinTtl = cc.values.has("immutable") ? 24 * 3600 : 0;
        if (hasExpires) {
          maxAgeSec = !Number.isFinite(expMs) || expMs < serverDateMs ? 0 : Math.max(defaultMinTtl, (expMs - serverDateMs) / 1000);
        } else if (Number.isFinite(lastModMs) && serverDateMs > lastModMs) {
          maxAgeSec = Math.max(defaultMinTtl, ((serverDateMs - lastModMs) / 1000) * 0.1);
        } else {
          maxAgeSec = defaultMinTtl;
        }
      }
      const ageSec = Math.max(0, parseCacheSeconds(response.headers.get("age")));
      const baseTtl = maxAgeSec - ageSec;
      const ttlSec = Math.max(
        0,
        baseTtl,
        baseTtl + parseCacheSeconds(cc.values.get("stale-if-error")),
        baseTtl + parseCacheSeconds(cc.values.get("stale-while-revalidate")),
      );
      if (ttlSec > 0) {
        const clampedSec = Math.min(ttlSec, 1e15);
        const wholeSec = Math.floor(clampedSec);
        const fracNs = Math.round((clampedSec - wholeSec) * 1_000_000_000);
        expiresNs = now + BigInt(wholeSec) * 1_000_000_000n + BigInt(fracNs);
      } else {
        expiresNs = now;
      }
    }
    const expired = expiresNs !== null && expiresNs <= now;
    const status = response.status;
    const statusText = response.statusText;
    const headers: [string, string][] = [];
    if (cacheable && !expired) {
      response.headers.forEach((v, k) => {
        if (!(dropCookies && k === "set-cookie")) headers.push([k, v]);
      });
    }
    const body = new Uint8Array(await response.arrayBuffer()); // used up even if the response isn't stored
    if (!cacheable) return;
    if (expired) {
      this.entries.delete(key);
      return;
    }
    this.entries.set(key, { status, statusText, headers, body, expiresNs });
  }

  async delete(request: Request | string | URL, options?: { ignoreMethod?: boolean }): Promise<boolean> {
    const key = this.keyOf(request, options?.ignoreMethod === true);
    if (key === null || this.fresh(key) === undefined) return false;
    return this.entries.delete(key);
  }
}

export class TearCacheStorage {
  readonly default: TearCache;
  private readonly named = new Map<string, TearCache>();
  private readonly nowNs: () => bigint;

  constructor(nowNs: () => bigint) {
    this.nowNs = nowNs;
    this.default = new TearCache(nowNs);
  }

  async open(name: string): Promise<TearCache> {
    let c = this.named.get(name);
    if (c === undefined) {
      c = new TearCache(this.nowNs);
      this.named.set(name, c);
    }
    return c;
  }
}

let installed = 0;
/** What puts back everything the install changed, in the order it was changed. */
let undo: (() => void)[] = [];
/** Active per-trial globals stack, keyed by token so out-of-order closes keep the newest remaining trial active. */
let trialStack: { readonly token: symbol; readonly caches: TearCacheStorage; readonly defaults: typeof NEWEST }[] = [];

/** Keeps `target`'s own `key` as it is for `rollBack`. Called before a change, so that one that fails is undone too. */
function remember(steps: (() => void)[], target: object, key: string): void {
  const before = Object.getOwnPropertyDescriptor(target, key);
  steps.push(() => {
    if (before === undefined) Reflect.deleteProperty(target, key);
    else Reflect.defineProperty(target, key, before);
  });
}

function findDescriptor(target: object, key: string): { readonly own: boolean; readonly desc: PropertyDescriptor } | undefined {
  const own = Object.getOwnPropertyDescriptor(target, key);
  if (own !== undefined) return { own: true, desc: own };
  for (let proto = Object.getPrototypeOf(target); proto !== null; proto = Object.getPrototypeOf(proto)) {
    const desc = Object.getOwnPropertyDescriptor(proto, key);
    if (desc !== undefined) return { own: false, desc };
  }
  return undefined;
}

/**
 * Replaces `target[key]` with `value` and records rollback. Own or inherited accessor properties are
 * shadowed via `Object.defineProperty` so an existing setter is never invoked with internal Tear
 * objects, while read-only data properties still fail with `TypeError` as assignment does.
 */
function setProperty(steps: (() => void)[], target: object, key: string, value: unknown): void {
  const found = findDescriptor(target, key);
  if (found !== undefined && ("get" in found.desc || "set" in found.desc)) {
    if (found.own && !found.desc.configurable) throw new TypeError(`Cannot redefine property: ${key}`);
    remember(steps, target, key);
    Object.defineProperty(target, key, { value, writable: true, enumerable: found.own ? found.desc.enumerable : true, configurable: true });
    return;
  }
  remember(steps, target, key);
  (target as Record<string, unknown>)[key] = value;
}

function assignCaches(g: Record<string, unknown>, value: TearCacheStorage): void {
  const found = findDescriptor(g, "caches");
  if (found !== undefined && ("get" in found.desc || "set" in found.desc)) {
    if (found.own && !found.desc.configurable) throw new TypeError("Cannot redefine property: caches");
    Object.defineProperty(g, "caches", { value, writable: true, enumerable: found.own ? found.desc.enumerable : true, configurable: true });
    return;
  }
  g["caches"] = value;
}

function rollBack(steps: (() => void)[]): void {
  for (const step of steps.reverse()) step();
}

/**
 * WebSocket methods the Workers API exposes on `WebSocket.prototype`, which a host like the agents
 * SDK reaches through `WebSocket.prototype.serializeAttachment.call(socket)`. Bun's native socket
 * has none of them, while `TearWebSocket` implements them on its own prototype: these delegating
 * wrappers make the static pattern work for a Tear socket without changing a native one.
 */
function installSocketPrototype(steps: (() => void)[]): void {
  const proto = WebSocket.prototype as unknown as Record<string, unknown>;
  for (const target of [WebSocket, proto]) for (const name of Object.keys(READY_STATES)) remember(steps, target, name);
  for (const target of [WebSocket, proto]) defineConstants(target, READY_STATES);
  const nativeClose = proto["close"];
  if (typeof proto["serializeAttachment"] !== "function") {
    setProperty(steps, proto, "serializeAttachment", function serializeAttachment(this: unknown, value: unknown): void {
      if (this instanceof TearWebSocket) {
        Reflect.apply(TearWebSocket.prototype.serializeAttachment, this, [value]);
        return;
      }
      throw new TypeError("serializeAttachment is not available on this WebSocket");
    });
  } else {
    remember(steps, proto, "serializeAttachment");
  }
  if (typeof proto["deserializeAttachment"] !== "function") {
    setProperty(steps, proto, "deserializeAttachment", function deserializeAttachment(this: unknown): unknown {
      if (this instanceof TearWebSocket) {
        return Reflect.apply(TearWebSocket.prototype.deserializeAttachment, this, []);
      }
      throw new TypeError("deserializeAttachment is not available on this WebSocket");
    });
  } else {
    remember(steps, proto, "deserializeAttachment");
  }
  if (typeof nativeClose === "function") {
    setProperty(steps, proto, "close", function close(this: unknown, code?: number, reason?: string): void {
      // `agents` puts its own `close` on the socket, which calls this method. Calling `this.close`
      // here would find that override and recurse; dispatch to the base implementation instead.
      if (this instanceof TearWebSocket) {
        Reflect.apply(TearWebSocket.prototype.close, this, [code, reason]);
        return;
      }
      Reflect.apply(nativeClose, this, [code, reason]);
    });
  }
}

/**
 * Installs `WebSocketPair`, `WebSocketRequestResponsePair`, `caches`, `crypto.subtle.timingSafeEqual`,
 * and the platform's `Response`. Returns an ownership token for `uninstallPlatformGlobals`.
 * If it throws, it has changed nothing and there's nothing to uninstall.
 */
export function installPlatformGlobals(nowNs: () => bigint = () => 0n, socketDefaults = NEWEST): symbol {
  const g = globalThis as unknown as Record<string, unknown>;
  // Each trial gets a fresh per-trial CacheStorage bound to its virtual clock.
  const caches = new TearCacheStorage(nowNs);
  const token = Symbol("tear-platform-globals");
  if (installed === 0) {
    const steps: (() => void)[] = [];
    try {
      steps.push(installTimingSafeEqual());
      for (const [name, value] of Object.entries({ Response: PlatformResponse, WebSocketPair, WebSocketRequestResponsePair, caches })) {
        setProperty(steps, g, name, value);
      }
      installSocketPrototype(steps);
    } catch (err) {
      rollBack(steps);
      throw err;
    }
    undo = steps;
  } else {
    assignCaches(g, caches);
  }
  trialStack.push({ token, caches, defaults: socketDefaults });
  installed++;
  defaults = socketDefaults;
  return token;
}

export function uninstallPlatformGlobals(token?: symbol): void {
  if (installed === 0) return;
  let removedTop = true;
  if (token !== undefined) {
    const idx = trialStack.findIndex((entry) => entry.token === token);
    if (idx === -1) return;
    removedTop = idx === trialStack.length - 1;
    trialStack.splice(idx, 1);
  } else {
    trialStack.pop();
  }
  if (--installed > 0) {
    if (removedTop) {
      const active = trialStack[trialStack.length - 1];
      if (active !== undefined) {
        const g = globalThis as unknown as Record<string, unknown>;
        const found = findDescriptor(g, "caches");
        if (found !== undefined && found.own && !found.desc.configurable) {
          Reflect.defineProperty(g, "caches", { value: active.caches });
        } else {
          Reflect.defineProperty(g, "caches", {
            value: active.caches,
            writable: true,
            enumerable: found !== undefined && found.own ? found.desc.enumerable : true,
            configurable: true,
          });
        }
        defaults = active.defaults;
      }
    }
    return;
  }
  forgetRefusals();
  rollBack(undo);
  undo = [];
  trialStack = [];
  defaults = NEWEST;
}

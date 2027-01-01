/**
 * WebSockets in-band (plan §7.4, §14.2): the client `WebSocket` a `js()` node constructs, and
 * the server side of `Bun.serve`'s `websocket` handlers (a stand-in `ServerWebSocket`) and of the
 * `ws` package's `WebSocketServer`. Every frame is one message through tear's switch:
 * `ws-open` opens the connection, `ws-accept` answers it, `ws-message` carries one whole frame
 * (text as `text`, binary as base64 `bytes`), `ws-ping`/`ws-pong` carry control pings (optional
 * payload at most 125 bytes, echoed in the pong), `ws-close` closes it, and a `reset` (a `cut`, an
 * abort) is an abnormal close the app sees as code 1006.
 * `bufferedAmount` is always 0.
 */
import { EventEmitter } from "node:events";
import { unescape } from "node:querystring";
import { inspect, types } from "node:util";
import { SystemFailure } from "../system/contract.ts";
import { handshakeHeaders, protocolsOf } from "../system/headers.ts";
import type { Body, Message, WireMessage } from "../system/protocol.ts";
import { connectRefused } from "./http-reset.ts";

/** What the sockets need from the platform. */
export interface WsPort {
  node(): string;
  /** The open trial's generation, which advances on teardown. */
  trial?(): number;
  /** Sends `m`. One still being read keeps its place, and isn't sent if it comes to null. */
  send(m: Message | Promise<Message | null>): void;
  /** Reports a socket handler that threw (the request fails with it). */
  fail(err: unknown): void;
}

const onBun = process.versions["bun"] !== undefined;
const bunInspect = onBun
  ? (globalThis as unknown as { Bun: { inspect(value: unknown, options: { compact: boolean }): string } }).Bun.inspect
  : undefined;

export const CONNECTING = 0;
export const OPEN = 1;
export const CLOSING = 2;
export const CLOSED = 3;

const FAILURE: unique symbol = Symbol("tear.ws.failure");
const OUTGOING: unique symbol = Symbol("tear.ws.outgoing");
const TERMINATE: unique symbol = Symbol("tear.ws.terminate");
const CLOSE: unique symbol = Symbol("tear.ws.close");
const ABORTED: unique symbol = Symbol("tear.ws.aborted");
const INCOMING: unique symbol = Symbol("tear.ws.incoming");
export const INSTANCE: unique symbol = Symbol("tear.ws.instance");
const WS_LISTENER: unique symbol = Symbol("tear.ws.listener");
const WS_FOR_ATTR: unique symbol = Symbol("tear.ws.forAttr");
const kCode: unique symbol = Symbol("kCode");
const kData: unique symbol = Symbol("kData");
const kError: unique symbol = Symbol("kError");
const kMessage: unique symbol = Symbol("kMessage");
const kReason: unique symbol = Symbol("kReason");
const kTarget: unique symbol = Symbol("kTarget");
const kType: unique symbol = Symbol("kType");
const kWasClean: unique symbol = Symbol("kWasClean");

/** The bytes a part of a URL stands for, which may not be UTF-8. */
const urlBytes = (part: string): Buffer =>
  Buffer.from(part.replace(/%([\da-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16))), "latin1");

/** The `authorization` header for the login in `url`, as the bytes it stands for unless `decode` says otherwise, or null without one. */
function basicAuth(url: string, decode: (part: string) => Buffer = urlBytes): string | null {
  if (!URL.canParse(url)) return null;
  const { username, password } = new URL(url);
  return username || password ? basic(Buffer.concat([decode(username), Buffer.from(":"), decode(password)])) : null;
}

/** `url` as the server sees it: without a login. */
function withoutLogin(url: string): string {
  if (basicAuth(url) === null) return url;
  return Object.assign(new URL(url), { username: "", password: "" }).href;
}

/** `address` parsed, with `http:` as the `ws:` it stands for, or null if it isn't a URL. */
function parsed(address: string): URL | null {
  if (!URL.canParse(address)) return null;
  const url = new URL(address);
  if (/^https?:$/.test(url.protocol)) url.protocol = url.protocol.replace("http", "ws");
  return url;
}

/** The URL the `WebSocket` global connects to for `address`. Throws the engine's error for one it refuses. */
function globalUrl(engine: "bun" | "node", address: string): string {
  const refuse = (node: string, bun: string) => (engine === "node" ? new DOMException(node, "SyntaxError") : new SyntaxError(bun));
  const url = parsed(address);
  if (url === null) throw refuse("TypeError: Invalid URL", `Invalid url for WebSocket ${address}`);
  const { protocol, pathname, href } = url;
  const shown = withoutLogin(href);
  const unix = engine === "bun" && /^wss?\+unix:$/.test(protocol);
  if (!unix && !/^wss?:$/.test(protocol)) throw refuse("expected a ws: or wss: url", `Wrong url scheme for WebSocket ${shown}`);
  if (href.includes("#")) throw refuse("hash", `URL has fragment component ${shown}`); // an empty one too
  if (unix && /^(:|$)/.test(pathname)) throw new SyntaxError(`Invalid url for WebSocket ${shown} (missing unix socket path)`);
  return href;
}

/** The URL `ws` connects to for `address`. Throws its error for one it refuses; an empty fragment is fine. */
function wsUrl(engine: "bun" | "node" | undefined, address: string | URL): string {
  const given = address instanceof URL ? address.href : `${address}`;
  const url = parsed(given);
  if (url === null) throw new SyntaxError(`Invalid URL: ${given}`);
  const unix = url.protocol === "ws+unix:" || (engine === "bun" && url.protocol === "wss+unix:");
  if (!unix && !/^wss?:$/.test(url.protocol)) throw new SyntaxError('The URL\'s protocol must be one of "ws:", "wss:", "http:", "https:", or "ws+unix:"');
  if (unix && !url.pathname) throw new SyntaxError("The URL's pathname is empty");
  if (url.hash) throw new SyntaxError("The URL contains a fragment identifier");
  return url.href;
}

/** The `authorization` header for `login`. */
export const basic = (login: Buffer): string => `Basic ${login.toString("base64")}`;

const isObject = (value: unknown): value is object => Object(value) === value;

/** The spaces HTTP allows around a header's value. */
const SPACES = /^[ \t]+|[ \t]+$/g;

/** What a socket asks its server for. */
export class SocketArguments {
  readonly url: string;
  readonly headers: Headers;
  readonly protocols: readonly string[];
  /** The subprotocols the server may choose from. */
  readonly offered: readonly string[];
  /** Whether the server has to choose one. */
  readonly mustChoose: boolean;
  /** What the client drops from the server's choice before it looks at it. */
  readonly dropped: RegExp;

  constructor(url: string, headers: Headers, protocols: readonly string[], offered = protocols, mustChoose = offered.length > 0, dropped = SPACES) {
    this.url = url;
    this.headers = headers;
    this.protocols = protocols;
    this.offered = offered;
    this.mustChoose = mustChoose;
    this.dropped = dropped;
  }
}

/** The arguments of the `WebSocket` global, read and refused as the engine does it. The order shows, since reading one can run the app's code. */
export function socketArguments(engine: "bun" | "node", address: unknown, second: unknown): SocketArguments {
  if (second instanceof SocketArguments) return second; // the `ws` shim has read its own
  const bun = engine === "bun";
  let url = bun ? `${address as string}` : "";
  // Node takes an object for a sequence even if its iterator is null, and then throws.
  const isOptions = isObject(second) && (bun ? iteratorOf(second) == null : !(Symbol.iterator in second));
  const options = (isOptions ? second : {}) as { headers?: unknown; protocols?: unknown; protocol?: unknown };
  const pairs = headerPairs(engine, options.headers);
  let asked = isOptions ? options.protocols : second;
  // Among the options, Bun takes a null for nothing, and then reads `protocol`.
  if (isOptions && bun) asked = asked ?? options.protocol ?? undefined;
  const own = asked === undefined ? [] : domStrings(engine, asked);
  if (!bun) url = `${address as string}`;
  url = globalUrl(engine, url);
  checkProtocols(engine, own);
  const headers = new Headers(pairs);
  if (bun) {
    const login = basicAuth(url);
    if (login !== null && !headers.has("authorization")) headers.set("authorization", login);
  } else headers.delete("host"); // it writes its own
  const header = headers.get("sec-websocket-protocol");
  // Asked for in the header too, and unchecked there: Bun sends the header's alone, and Node both.
  if (bun) return new SocketArguments(url, headers, header === null ? own : protocolsOf(header));
  const all = [...protocolsOf(header), ...own];
  return new SocketArguments(url, headers, all, all, own.length > 0, /^[ \t]+/);
}

const iteratorOf = (value: object): unknown => (value as Partial<Iterable<unknown>>)[Symbol.iterator];

/** `value` as WebIDL's `DOMString or sequence<DOMString>`. */
function domStrings(engine: "bun" | "node", value: unknown): string[] {
  return isObject(value) && (engine === "bun" || Symbol.iterator in value) ? sequence(engine, value, domString) : [domString(value)];
}

const domString = (value: unknown): string => `${value as string}`; // unlike String(), throws for a symbol

/** `value` as a WebIDL `sequence`: each item is converted before the next is asked for. */
function sequence<T>(engine: "bun" | "node", value: unknown, convert: (one: unknown) => T, iterator = isObject(value) ? iteratorOf(value) : undefined): T[] {
  if (typeof iterator !== "function") throw new TypeError("Type error");
  const all = iterator.call(value) as Iterator<unknown>;
  const out: T[] = [];
  // Node never calls `return()` on it.
  for (const one of { [Symbol.iterator]: () => (engine === "bun" ? all : { next: () => all.next() }) }) out.push(convert(one));
  return out;
}

/** `value` as WebIDL's `HeadersInit`. Whether these are good names and values is for `new Headers()` to say. */
function headerPairs(engine: "bun" | "node", value: unknown): [string, string][] {
  if (value === undefined || value === null) return [];
  if (!isObject(value)) throw new TypeError("Type error");
  const iterator = iteratorOf(value);
  if (iterator !== undefined && iterator !== null) return sequence(engine, value, (pair) => sequence(engine, pair, byteString) as [string, string], iterator);
  const out: [string, string][] = [];
  for (const key of Reflect.ownKeys(value)) {
    const desc = Object.getOwnPropertyDescriptor(value, key);
    if (desc === undefined || (engine === "bun" && !desc.enumerable)) continue;
    out.push([byteString(key), byteString((value as Record<PropertyKey, unknown>)[key])]);
  }
  return out;
}

function byteString(value: unknown): string {
  const text = domString(value);
  if (/[^\0-\xff]/.test(text)) throw new TypeError("Type error");
  return text;
}

const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;

/** Throws the engine's error for a subprotocol that isn't a token, or else for the first that's there twice, in any case. */
function checkProtocols(engine: "bun" | "node", protocols: readonly string[]): void {
  const invalid = protocols.find((p) => !TOKEN.test(p));
  const seen = new Set<string>();
  const twice = protocols.find((p) => seen.size === seen.add(p.toLowerCase()).size);
  if (invalid === undefined && twice === undefined) return;
  if (engine === "node") throw new DOMException("Invalid Sec-WebSocket-Protocol value", "SyntaxError");
  if (invalid === undefined) throw new SyntaxError(`WebSocket protocols contain duplicates: '${twice}'`);
  const shown = invalid.replace(/[^ -~]|\\/g, (c) => (c === "\\" ? "\\\\" : `\\u${c.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`));
  throw new SyntaxError(`Wrong protocol for WebSocket '${shown}'`);
}

/** What `ws` says of a subprotocol its client refuses. */
const REFUSED_PROTOCOL = {
  "no protocol": "Server sent no subprotocol",
  "wrong protocol": "Server sent an invalid subprotocol",
  "unasked protocol": "Server sent a subprotocol but none was requested",
} as const;

/** The error `ws` gives for a handshake that failed. */
function handshakeErrorOf(client: TearClientWebSocket): Error {
  if (client[ABORTED]) return new Error("WebSocket was closed before the connection was established");
  const failure = client[FAILURE];
  if (failure === "refused") return connectRefused(client.url);
  if (failure === "cut") return Object.assign(new Error("socket hang up"), { code: "ECONNRESET" });
  if (failure in REFUSED_PROTOCOL) return new Error(REFUSED_PROTOCOL[failure as keyof typeof REFUSED_PROTOCOL]);
  return new Error(`Unexpected server response: ${failure}`);
}

/** Why a handshake failed: the status that answered it, nothing serving, a cut connection, the app's own `close()`, or the server's subprotocol. */
type HandshakeFailure = number | "refused" | "cut" | "closed" | keyof typeof REFUSED_PROTOCOL;

type Frame = string | ArrayBufferLike | ArrayBufferView | Blob;
type FrameKind = "ws-message" | "ws-ping" | "ws-pong";
type WsDomEventType = "open" | "message" | "error" | "close";
type WsDomListener = ((ev: Event) => unknown) | { handleEvent(ev: Event): unknown };
interface WsEventWrapper {
  (...args: unknown[]): void;
  readonly [WS_LISTENER]: WsDomListener;
  readonly [WS_FOR_ATTR]: boolean;
}

function bodyBuffer(body: Body | undefined) {
  if (body === undefined) return Buffer.alloc(0);
  return "text" in body ? Buffer.from(body.text, "utf-8") : Buffer.from(body.bytes, "base64");
}

function isBufferSource(data: unknown): data is ArrayBufferLike | ArrayBufferView {
  return types.isAnyArrayBuffer(data) || ArrayBuffer.isView(data);
}

const EMPTY_BUFFER = Buffer.alloc(0);
const origCall = Function.prototype.call;
const uncurry = <T, R>(fn: (this: T) => R): ((target: T) => R) => {
  const bound = origCall.bind(fn) as (target: T) => R;
  return (target: T) => (Function.prototype.call === origCall ? fn.call(target) : bound(target));
};
const blobArrayBuffer = uncurry(Blob.prototype.arrayBuffer);
const TypedArrayProto = Object.getPrototypeOf(Uint8Array.prototype) as {
  readonly buffer: ArrayBufferLike;
  readonly byteOffset: number;
  readonly byteLength: number;
};
const typedArrayBuffer = uncurry(Object.getOwnPropertyDescriptor(TypedArrayProto, "buffer")!.get!);
const typedArrayByteOffset = uncurry(Object.getOwnPropertyDescriptor(TypedArrayProto, "byteOffset")!.get!);
const typedArrayByteLength = uncurry(Object.getOwnPropertyDescriptor(TypedArrayProto, "byteLength")!.get!);
const dataViewBuffer = uncurry(Object.getOwnPropertyDescriptor(DataView.prototype, "buffer")!.get!);
const dataViewByteOffset = uncurry(Object.getOwnPropertyDescriptor(DataView.prototype, "byteOffset")!.get!);
const dataViewByteLength = uncurry(Object.getOwnPropertyDescriptor(DataView.prototype, "byteLength")!.get!);
const arrayBufferResizableGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "resizable")?.get;
const arrayBufferDetachedGet = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, "detached")?.get;
const arrayBufferResizable = arrayBufferResizableGet ? uncurry(arrayBufferResizableGet) : undefined;
const arrayBufferDetached = arrayBufferDetachedGet ? uncurry(arrayBufferDetachedGet) : undefined;

/** Reads a view's backing buffer without touching byteOffset/byteLength (which throw on out-of-bounds views). */
function viewBuffer(view: ArrayBufferView): ArrayBufferLike {
  return (types.isDataView(view) ? dataViewBuffer(view) : typedArrayBuffer(view)) as ArrayBufferLike;
}

/** Reads a view's internal buffer slots, ignoring overridden properties on the instance or prototype. */
export function viewParts(view: ArrayBufferView): [ArrayBufferLike, number, number] {
  if (types.isDataView(view)) {
    return [dataViewBuffer(view) as ArrayBufferLike, dataViewByteOffset(view) as number, dataViewByteLength(view) as number];
  }
  return [typedArrayBuffer(view) as ArrayBufferLike, typedArrayByteOffset(view) as number, typedArrayByteLength(view) as number];
}

const isDetached = (buffer: unknown): boolean =>
  types.isArrayBuffer(buffer) && arrayBufferDetached !== undefined && Boolean(arrayBufferDetached(buffer));

/** A zero-copy `Buffer` view over `view`'s real backing slots; when `allowLost` is set, detached or out-of-bounds views yield an empty buffer. */
function viewToBuffer(view: ArrayBufferView, allowLost = false): Buffer {
  if (types.isDataView(view)) {
    const buffer = dataViewBuffer(view) as ArrayBufferLike;
    if (allowLost && isDetached(buffer)) return EMPTY_BUFFER;
    let byteOffset: number;
    let byteLength: number;
    try {
      byteOffset = dataViewByteOffset(view) as number;
      byteLength = dataViewByteLength(view) as number;
    } catch (err) {
      if (allowLost && err instanceof TypeError) return EMPTY_BUFFER;
      throw err;
    }
    return Buffer.from(buffer, byteOffset, byteLength);
  }
  const buffer = typedArrayBuffer(view) as ArrayBufferLike;
  if (allowLost && isDetached(buffer)) return EMPTY_BUFFER;
  return Buffer.from(buffer, typedArrayByteOffset(view) as number, typedArrayByteLength(view) as number);
}

/** A refused argument, as the runtime's own errors describe it. */
export function received(value: unknown): string {
  if (value === null || value === undefined) return String(value);
  if (typeof value === "function") return `function ${value.name}`;
  if (typeof value !== "object") return `type ${typeof value} (${inspect(value)})`;
  const name = value.constructor?.name;
  if (name) return `an instance of ${name}`;
  return bunInspect ? bunInspect(value, { compact: true }) : inspect(value, { depth: -1 });
}

/**
 * The bytes `ws` sends for `data`: `Buffer.from` throws a TypeError for an object, where the WebSocket API stringifies it.
 * It sends a `Buffer` as it is, so one that's detached goes out empty, where another view on that memory throws.
 */
function wsBytes(data: unknown, allowLost = false): Buffer {
  if (typeof data === "number") data = String(data);
  if (!data) return EMPTY_BUFFER;
  if (typeof data === "string") return Buffer.from(data, "utf8");
  if (ArrayBuffer.isView(data)) return viewToBuffer(data, allowLost || Buffer.isBuffer(data));
  if (types.isAnyArrayBuffer(data)) return allowLost && isDetached(data) ? EMPTY_BUFFER : Buffer.from(data);
  return Buffer.from(data as number[]);
}

/** The body of a ping or pong with `data`: at most 125 bytes, which its caller checks. */
function controlBody(data: unknown, allowLost = false): Body | undefined {
  return data === undefined || data === null ? undefined : { bytes: wsBytes(data, allowLost).toString("base64") };
}

/** A `TypeError` for an argument of the wrong type. */
const invalidArg = (message: string): TypeError => Object.assign(new TypeError(message), { code: "ERR_INVALID_ARG_TYPE" });

/** Throws as Bun's global `WebSocket` does for a shared or resizable buffer, or a view on one. */
function refuseShared(data: unknown, call: string): void {
  const view = ArrayBuffer.isView(data);
  const backing = view ? viewBuffer(data) : data;
  const resizable = types.isArrayBuffer(backing) && arrayBufferResizable !== undefined && Boolean(arrayBufferResizable(backing));
  if (types.isSharedArrayBuffer(backing) || resizable) {
    throw invalidArg(`Argument 1 ('data') to WebSocket.${call} must be an instance of ArrayBuffer${view ? "View" : ""}`);
  }
}

/** `body`, unless it's more than Bun lets a ping or pong carry. */
function bunControl(body: Body | undefined): Body | undefined {
  const size = body === undefined ? 0 : frameSize(body);
  if (size > 125) throw new RangeError(`The data size must not be greater than 125 bytes. Received ${size} bytes.`);
  return body;
}

/** `value` as the text a frame carries: UTF-8 can't hold half a character (a lone surrogate), so each goes out as U+FFFD. */
const frameText = (value: unknown): string => (String(value) as string & { toWellFormed(): string }).toWellFormed();

function toFrameBody(data: unknown, allowLost: boolean): Body {
  if (typeof data === "string") return { text: frameText(data) };
  if (ArrayBuffer.isView(data)) return { bytes: viewToBuffer(data, allowLost).toString("base64") };
  if (types.isAnyArrayBuffer(data)) {
    return allowLost && isDetached(data) ? { bytes: "" } : { bytes: Buffer.from(data).toString("base64") };
  }
  return { text: frameText(domString(data)) };
}

/** A frame as a message body: text stays text, everything else is bytes. */
export const frameBody = (data: unknown): Body => toFrameBody(data, false);
const lostFrameBody = (data: unknown): Body => toFrameBody(data, true);

/** The body of the frame `ws` sends for `send(data, opts)`. */
function wsBody(data: unknown, opts: object | null): Body {
  const isText = typeof data === "string" || typeof data === "number";
  // As in ws, a `binary` that is there counts by its truthiness, `undefined` included.
  const { binary } = { binary: !isText as unknown, ...opts };
  if (isText && !binary) return { text: frameText(data) };
  const bytes = wsBytes(data);
  return binary ? { bytes: bytes.toString("base64") } : { text: bytes.toString("utf8") };
}

/** `data` as Bun sends it: a Blob as its bytes, which Bun has at once unless they're in a file. */
function bunData(data: unknown, call: string): unknown {
  if (!(data instanceof Blob)) return data;
  const { Bun } = globalThis as unknown as { Bun: { peek<T>(promise: Promise<T>): T | Promise<T> } };
  // Not the hooked read of a `Bun.file`: nothing waits for one that's refused.
  const bytes = Bun.peek(blobArrayBuffer(data));
  if (!(bytes instanceof Promise)) return bytes;
  bytes.catch(() => {}); // the file may not exist
  throw new Error(`${call} cannot send a file- or S3-backed Blob synchronously; await blob.bytes() first`);
}

/** The body of the frame `call` on `Bun.serve`'s server, or one of its sockets, sends for `data`. */
const serverBody = (data: unknown, call: string): Body => toFrameBody(bunData(data, call), true);

/** The topic that `call` on one of `Bun.serve`'s sockets is given. Throws for one that isn't a string, or is empty. */
function socketTopic(topic: unknown, call: string): string {
  if (typeof topic !== "string" && !types.isStringObject(topic)) {
    throw invalidArg(`The "topic" argument must be of type string. Received ${received(topic)}`);
  }
  const name = frameText(topic);
  // `publishText` alone sends to nobody instead.
  if (name === "" && call !== "publishText") throw new Error(`${call} requires a non-empty topic name`);
  return name;
}

/** The topic that `Bun.serve`'s server is given: any value but null and undefined, as text. */
function serverTopic(topic: unknown, refusal: string): string {
  if (topic === undefined || topic === null) throw invalidArg(refusal);
  return frameText(domString(topic));
}

/** Throws for `data` that `call` on one of `Bun.serve`'s sockets doesn't take. */
function checkData(data: unknown, call: string): void {
  if (call.endsWith("Text") && typeof data !== "string" && !types.isStringObject(data)) throw new Error(`${call} expects a string`);
  if (call.endsWith("Binary") && !(data instanceof Blob) && !isBufferSource(data)) throw new Error(`${call} expects a Blob or BufferSource`);
  if (data === undefined || data === null) throw new Error(`${call} requires a non-empty message`);
}

/** `make` of `data`, or of a Blob's bytes: at once on Bun, and once they're read on Node. */
function withBytes<T>(
  data: unknown,
  call: string,
  make: (data: unknown) => T,
  active?: () => boolean,
): T | undefined | Promise<T | undefined> {
  return data instanceof Blob && !onBun
    ? data.arrayBuffer().then((bytes) => (active !== undefined && !active() ? undefined : make(bytes)))
    : make(bunData(data, call));
}

/**
 * What a socket sends, in the order of the calls. On Node a Blob's bytes take a read, and what
 * follows waits for it, as in `ws` and Node's `WebSocket`. On Bun nothing waits.
 */
class Outgoing {
  /** The `ws` shim's callbacks for the frames that wait. */
  readonly callbacks: ((err?: Error) => void)[] = [];
  /** Whether the `ws` shim saw a read fail. */
  failed = false;
  private readonly port: WsPort;
  private readonly trial: number;
  private readonly conn: string;
  private readonly to: string;
  private last: Promise<Message | null> | null = null; // the last message, while it waits
  private draining: Promise<Message | null> | null = null; // dropped chain still delivering callbacks
  private cancel: (() => void) | null = null;
  private dropped: Promise<null> | null = null;
  private drops = 0;

  constructor(port: WsPort, conn: string, to: string) {
    this.port = port;
    this.trial = port.trial?.() ?? 0;
    this.conn = conn;
    this.to = to;
  }

  /** Whether the trial that opened this socket is still open. */
  active(): boolean {
    return (this.port.trial?.() ?? 0) === this.trial;
  }

  /** Sends a frame. If it has to wait, gives a promise of the message sent, or of null if it was dropped. */
  frame(kind: FrameKind, body: () => Body | undefined | Promise<Body | undefined>): Promise<Message | null> | null {
    const head = { conn: this.conn, from: this.port.node(), to: this.to, kind };
    const message = (body: Body | undefined) => (body === undefined ? head : { ...head, body }) as Message;
    return this.send(() => {
      const made = body();
      return made instanceof Promise ? made.then(message) : message(made);
    });
  }

  close(code: number, reason: string): void {
    const message: Message = { conn: this.conn, from: this.port.node(), to: this.to, kind: "ws-close", code, reason: frameText(reason) };
    this.send(() => message);
  }

  /** Drops the messages that still wait without waiting for their reads to settle. */
  drop(): void {
    this.drops++;
    const prev = this.last;
    this.last = null;
    if (prev !== null) {
      this.draining = prev;
      const clear = () => {
        if (this.draining === prev) this.draining = null;
      };
      prev.then(clear, clear);
    }
    this.cancel?.();
    this.cancel = null;
    this.dropped = null;
  }

  /** Calls `then` after the caller returns, once nothing waits. */
  idle(then: () => void): void {
    const next = () => queueMicrotask(then);
    const pending = this.last ?? this.draining;
    if (pending === null) next();
    else pending.then(next, next);
  }

  private send(make: () => Message | Promise<Message>): Promise<Message | null> | null {
    const { drops } = this;
    const made: Message | null | Promise<Message | null> =
      this.last === null ? make() : this.last.then(() => (this.drops === drops && this.active() ? make() : null));
    if (!(made instanceof Promise)) {
      if (made !== null) this.port.send(made);
      return null;
    }
    if (this.dropped === null) {
      this.dropped = new Promise<null>((resolve) => {
        this.cancel = () => resolve(null);
      });
    }
    const resolved = made.then((m) => (this.drops === drops && this.active() ? m : null));
    resolved.catch(() => {}); // handled through `sent` before drop, ignored if read rejects after drop
    const sent = Promise.race([resolved, this.dropped]);
    const done = () => {
      if (this.last === sent) {
        this.last = null;
        this.cancel = null;
        this.dropped = null;
      }
    };
    sent.then(done, () => {}); // a failed read stays the last, so what follows it fails too
    this.last = sent;
    this.port.send(sent);
    return sent;
  }
}

/** What a socket gets, which waits while the app has it paused. A real one leaves it with the system, so a ping isn't answered either. */
class Incoming {
  paused = false;
  private held: [m: WireMessage, arrived: number][] = [];
  private scheduled = false;
  private readonly take: (m: WireMessage, arrived: number) => unknown;
  private readonly port: WsPort;

  constructor(port: WsPort, take: (m: WireMessage, arrived: number) => unknown) {
    this.port = port;
    this.take = take;
  }

  /** Gives the socket a message, or keeps it behind those that wait. `arrived` is the socket's state now. */
  deliver(m: WireMessage, arrived: number): unknown {
    if (!this.paused && this.held.length === 0) return this.take(m, arrived);
    this.held.push([m, arrived]);
    return undefined;
  }

  /** What waits arrives after the caller returns, each message in an event of its own. */
  resume(): void {
    if (!this.paused) return;
    this.paused = false;
    this.schedule();
  }

  private schedule(): void {
    if (this.scheduled || this.held.length === 0) return;
    this.scheduled = true;
    setImmediate(this.next);
  }

  /** Drops the frames that wait, not the end behind them. */
  dropFrames(): void {
    this.held = this.held.filter(([m]) => m.kind === "ws-close" || m.kind === "reset");
  }

  /** The trial ended: nothing that waits matters. */
  drop(): void {
    this.held = [];
  }

  private readonly next = (): void => {
    this.scheduled = false;
    if (this.paused) return;
    const next = this.held.shift();
    if (next === undefined) return;
    this.schedule();
    try {
      const ran = this.take(...next);
      if (ran instanceof Promise) ran.catch((err: unknown) => this.port.fail(err));
    } catch (err) {
      this.port.fail(err);
    }
  };
}

function frameSize(body: Body): number {
  return "text" in body ? Buffer.byteLength(body.text) : Buffer.from(body.bytes, "base64").length;
}

function binaryOf(body: Body | undefined, type: string): unknown {
  const buf = bodyBuffer(body);
  if (type === "arraybuffer") return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  if (type === "blob") return new Blob([buf]);
  return buf;
}

/** Marks each own prototype getter on `Cls` enumerable, as `ws` and WebIDL event classes define theirs. */
function makeGettersEnumerable(Cls: { prototype: object }, ...names: string[]): void {
  for (const name of names) Object.defineProperty(Cls.prototype, name, { enumerable: true });
}

/** The classes of `ws`'s events, on Node and on Bun. They're its own, so no event is an instance of the runtime's. */
class WsEvent {
  [kTarget]: unknown;
  readonly [kType]: string;
  constructor(type: string) {
    this[kTarget] = null;
    this[kType] = type;
  }
  get target(): unknown {
    return this[kTarget];
  }
  get type(): string {
    return this[kType];
  }
}
Object.defineProperty(WsEvent, "name", { value: "Event" });
makeGettersEnumerable(WsEvent, "target", "type");

class WsMessageEvent extends WsEvent {
  readonly [kData]: unknown;
  constructor(type: string, options: { data?: unknown } = {}) {
    super(type);
    this[kData] = options.data === undefined ? null : options.data;
  }
  get data(): unknown {
    return this[kData];
  }
}
Object.defineProperty(WsMessageEvent, "name", { value: "MessageEvent" });
makeGettersEnumerable(WsMessageEvent, "data");

class WsErrorEvent extends WsEvent {
  readonly [kError]: unknown;
  readonly [kMessage]: string;
  constructor(type: string, options: { error?: unknown; message?: string } = {}) {
    super(type);
    this[kError] = options.error === undefined ? null : options.error;
    this[kMessage] = options.message === undefined ? "" : options.message;
  }
  get error(): unknown {
    return this[kError];
  }
  get message(): string {
    return this[kMessage];
  }
}
Object.defineProperty(WsErrorEvent, "name", { value: "ErrorEvent" });
makeGettersEnumerable(WsErrorEvent, "error", "message");

class WsCloseEvent extends WsEvent {
  readonly [kCode]: number;
  readonly [kReason]: string;
  readonly [kWasClean]: boolean;
  constructor(type: string, options: { code?: number; reason?: string; wasClean?: boolean } = {}) {
    super(type);
    this[kCode] = options.code === undefined ? 0 : options.code;
    this[kReason] = options.reason === undefined ? "" : options.reason;
    this[kWasClean] = options.wasClean === undefined ? false : options.wasClean;
  }
  get code(): number {
    return this[kCode];
  }
  get reason(): string {
    return this[kReason];
  }
  get wasClean(): boolean {
    return this[kWasClean];
  }
}
Object.defineProperty(WsCloseEvent, "name", { value: "CloseEvent" });
makeGettersEnumerable(WsCloseEvent, "code", "reason", "wasClean");

/** undici's `unsigned long`: unlike WebIDL's, it keeps a negative number's sign. */
const undiciLong = (value: unknown): number => Math.trunc(Number(value)) % 2 ** 32 || 0;

/** Stand-in for Node 24, where undici's `ErrorEvent` exists on `ev.constructor` but not as a global. */
class FallbackErrorEvent extends Event {
  readonly #message: string;
  readonly #filename: string;
  readonly #lineno: number;
  readonly #colno: number;
  readonly #error: unknown;
  constructor(
    type: string,
    init?: {
      bubbles?: boolean;
      cancelable?: boolean;
      composed?: boolean;
      message?: string;
      filename?: string;
      lineno?: number;
      colno?: number;
      error?: unknown;
    } | null,
  ) {
    if (arguments.length < 1) {
      throw new TypeError("ErrorEvent constructor: 1 argument required, but 0 found.");
    }
    super(type, init as never);
    const opts = init ?? {};
    this.#message = opts.message === undefined ? "" : String(opts.message);
    this.#filename = opts.filename === undefined ? "" : String(opts.filename);
    this.#lineno = undiciLong(opts.lineno);
    this.#colno = undiciLong(opts.colno);
    this.#error = opts.error;
  }
  get message(): string {
    return this.#message;
  }
  get filename(): string {
    return this.#filename;
  }
  get lineno(): number {
    return this.#lineno;
  }
  get colno(): number {
    return this.#colno;
  }
  get error(): unknown {
    return this.#error;
  }
}
Object.defineProperty(FallbackErrorEvent, "name", { value: "ErrorEvent" });
Object.defineProperty(FallbackErrorEvent.prototype, Symbol.toStringTag, { value: "ErrorEvent", configurable: true });
makeGettersEnumerable(FallbackErrorEvent, "message", "filename", "lineno", "colno", "error");

/** The class of the `error` events of Node's `WebSocket`, which is a global from Node 26 on. */
const NodeErrorEvent = (globalThis as { ErrorEvent?: typeof ErrorEvent }).ErrorEvent ?? (FallbackErrorEvent as unknown as typeof ErrorEvent);

function closeEvent(code: number, reason: string, wasClean: boolean): Event {
  const C = (globalThis as { CloseEvent?: typeof CloseEvent }).CloseEvent;
  if (C !== undefined) return new C("close", { code, reason, wasClean });
  return Object.assign(new Event("close"), { code, reason, wasClean });
}

function callDomListener(listener: WsDomListener, target: EventEmitter, ev: Event): void {
  if (typeof listener === "function") listener.call(target, ev);
  else if (typeof listener.handleEvent === "function") listener.handleEvent(ev);
}

/** Builds a `ws` DOM event for `type` from what the socket emits. */
function wsDomEvent(type: WsDomEventType, target: EventEmitter, args: unknown[]): WsEvent {
  let ev: WsEvent;
  switch (type) {
    case "open":
      ev = new WsEvent("open");
      break;
    case "message": {
      const [data, isBinary] = args;
      const value =
        isBinary || typeof data === "string"
          ? data
          : Buffer.isBuffer(data)
            ? data.toString("utf8")
            : data instanceof ArrayBuffer || data instanceof SharedArrayBuffer
              ? Buffer.from(data).toString("utf8")
              : ArrayBuffer.isView(data)
                ? Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString("utf8")
                : String(data);
      ev = new WsMessageEvent("message", { data: value });
      break;
    }
    case "error":
      ev = new WsErrorEvent("error", { error: args[0], message: (args[0] as Partial<Error> | undefined)?.message ?? "" });
      break;
    case "close": {
      const [code, reason] = args;
      const c = typeof code === "number" ? code : 1005;
      const r =
        reason === undefined || reason === null
          ? ""
          : Buffer.isBuffer(reason)
            ? reason.toString("utf8")
            : String(reason);
      ev = new WsCloseEvent("close", { code: c, reason: r, wasClean: c !== 1006 });
      break;
    }
  }
  ev[kTarget] = target;
  return ev;
}

function isWsDomEventType(type: string): type is WsDomEventType {
  return type === "open" || type === "message" || type === "error" || type === "close";
}

/** Whether a close frame may carry `code`: what Bun's client and the `ws` package accept. */
function wireCloseCode(code: number): boolean {
  return (code >= 1000 && code <= 1014 && code !== 1004 && code !== 1005 && code !== 1006) || (code >= 3000 && code <= 4999);
}

/** WebIDL's `[Clamp] unsigned short`, which `WebSocket.close()` applies to its code: a half rounds to even. */
function clampU16(value: unknown): number {
  const n = Math.min(Math.max(+(value as number), 0), 65535);
  if (Number.isNaN(n)) return 0;
  const low = Math.floor(n);
  const up = n - low > 0.5 || (n - low === 0.5 && low % 2 === 1);
  return up ? low + 1 : low;
}

/** Whether a frame sent on `socket` goes out: a connecting socket throws, and a closing or closed one drops it. */
function canSend(socket: TearClientWebSocket): boolean {
  if (socket.readyState === CONNECTING) {
    throw new DOMException(socket instanceof TearBunClientWebSocket ? "The object is in an invalid state." : "Sent before connected.", "InvalidStateError");
  }
  return socket.readyState === OPEN;
}

/** The WebSocket API's client side, in-band: a `ws-open` on construction. */
export class TearClientWebSocket extends EventTarget {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;
  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;
  readyState = CONNECTING;
  protocol = "";
  readonly extensions = "";
  readonly bufferedAmount = 0;
  binaryType: "nodebuffer" | "arraybuffer" | "blob";
  declare onopen: ((ev: Event) => unknown) | null;
  declare onmessage: ((ev: MessageEvent) => unknown) | null;
  declare onerror: ((ev: Event) => unknown) | null;
  declare onclose: ((ev: Event) => unknown) | null;
  readonly #handlers = new Map<string, unknown>(); // what the app set `on...` to, by event type
  [ABORTED] = false; // aborted by this side
  #lost = false; // it closed with 1006
  [FAILURE]: HandshakeFailure = "cut"; // read once the handshake failed
  [INSTANCE]: EventTarget = this; // the socket the app has, which its events fire on
  readonly [OUTGOING]: Outgoing;
  readonly [INCOMING]: Incoming;

  private readonly port: WsPort;
  readonly #asked: SocketArguments;
  readonly conn: string;
  readonly to: string;
  readonly url: string;

  static {
    for (const type of ["open", "message", "error", "close"]) {
      Object.defineProperty(this.prototype, `on${type}`, {
        configurable: true,
        enumerable: true,
        get(this: TearClientWebSocket) {
          return this.#handlers.get(type) ?? null;
        },
        set(this: TearClientWebSocket, value: unknown) {
          this.#setHandler(type, value);
        },
      });
    }
  }

  constructor(
    port: WsPort,
    conn: string,
    to: string,
    asked: SocketArguments,
    binaryType: TearClientWebSocket["binaryType"],
  ) {
    super();
    this.port = port;
    this.conn = conn;
    this.to = to;
    this.url = new URL(asked.url).href;
    this.#asked = asked;
    this[OUTGOING] = new Outgoing(port, conn, to);
    this[INCOMING] = new Incoming(port, (m, arrived) => this.#take(m, arrived));
    this.binaryType = binaryType;
    port.send({ conn, from: port.node(), to, kind: "ws-open", url: withoutLogin(asked.url).replace(/#$/, ""), protocols: [...asked.protocols], ...handshakeHeaders(asked.headers) });
  }

  send(data: Frame): void {
    // Bun looks at the data before the state: it refuses a file's Blob on a closing socket too.
    // Node converts non-binary arguments before checking readyState, per WebIDL: shared memory and views on it too.
    if (onBun) data = bunData(data, "send") as Frame;
    else if (typeof data !== "string" && !(data instanceof Blob) && !types.isArrayBuffer(ArrayBuffer.isView(data) ? viewBuffer(data) : data)) data = domString(data);
    if (!canSend(this)) return;
    // Node reads a Blob right away and reports a failed read once, even if the socket has closed since. What's
    // sent after it is dropped without an error.
    const outgoing = this[OUTGOING];
    const body = withBytes(data, "send", this.makeBody, () => outgoing.active());
    if (body instanceof Promise) {
      body.catch((err: unknown) => {
        if (outgoing.active()) this.port.fail(err);
      });
    }
    if (this.readyState === OPEN) outgoing.frame("ws-message", () => body);
  }

  close(code?: number, reason?: string): void {
    // The app may pass any value: the WebSocket API converts both.
    const text = reason === undefined ? undefined : String(reason);
    // A reason needs a code: without one, it goes out with 1000.
    const wire = code !== undefined ? clampU16(code) : text ? 1000 : undefined;
    if (wire !== undefined) this.checkCloseCode(wire);
    const size = text === undefined ? 0 : Buffer.byteLength(text);
    if (size > 123) throw this.longReason(size);
    // Node writes the close frame ahead of a Blob it's still reading, so the peer never takes what waited.
    this[OUTGOING].drop();
    this[CLOSE](wire, text, this.failsInClose);
  }

  protected longReason(size: number): Error {
    return new DOMException(`The close reason must not be greater than 123 UTF-8 bytes, got ${size}`, "SyntaxError");
  }

  protected checkCloseCode(code: number): void {
    if (code !== 1000 && (code < 3000 || code > 4999)) {
      throw new DOMException(`The close code must be 1000 or in 3000-4999, got ${code}`, "InvalidAccessError");
    }
  }

  /** `close()` without the WebSocket API's checks: the `ws` package has its own, and gives its events after the call. */
  [CLOSE](code?: number, reason?: string, failNow = false): void {
    if (this.readyState === CLOSING || this.readyState === CLOSED) return;
    if (this.readyState === CONNECTING) {
      this.abort("aborted", failNow);
      return;
    }
    this.readyState = CLOSING;
    this[OUTGOING].close(code ?? 1005, reason ?? "");
  }

  /** The `ws` package's `terminate()`. A symbol, because Node's global `WebSocket` has no such method. */
  [TERMINATE](): void {
    if (this.readyState !== CLOSED) this.abort("terminated");
  }

  /** Whether a delivery on this connection still matters (crossing messages are dropped). */
  get closed(): boolean {
    return this.readyState === CLOSED || this.#lost;
  }

  /** A message from the server on this connection. Only an open one can be paused: until then the handshake is read. */
  deliver(m: WireMessage): void {
    if (this.readyState === CONNECTING) this.#take(m, CONNECTING);
    else this[INCOMING].deliver(m, this.readyState);
  }

  /** `arrived` is the state the socket had then: a frame that waited still counts if the app closed the socket since. */
  #take(m: WireMessage, arrived: number): void {
    if (this.readyState === CLOSED || this[ABORTED]) return;
    switch (m.kind) {
      case "ws-accept":
        if (this.readyState !== CONNECTING) return;
        const chosen = m.protocol?.replace(this.#asked.dropped, "") ?? null;
        const failure = this.protocolFailure(chosen);
        if (failure !== null) {
          this[FAILURE] = failure;
          this.port.send({ conn: this.conn, from: this.port.node(), to: this.to, kind: "reset", reason: "subprotocol" });
          this.failed();
          return;
        }
        this.readyState = OPEN;
        this.protocol = chosen ?? "";
        this[INSTANCE].dispatchEvent(new Event("open"));
        return;
      case "ws-message": {
        if (arrived !== OPEN) return;
        const data = "text" in m.body ? m.body.text : binaryOf(m.body, this.binaryType);
        this[INSTANCE].dispatchEvent(this.frameEvent("message", data));
        return;
      }
      case "ws-ping":
        if (arrived !== OPEN) return;
        if (this.readyState === OPEN) this.port.send({
          conn: this.conn,
          from: this.port.node(),
          to: this.to,
          kind: "ws-pong",
          ...(m.body === undefined ? {} : { body: m.body }),
        });
        this[INSTANCE].dispatchEvent(this.frameEvent("ping", this.controlData(m.body)));
        return;
      case "ws-pong":
        if (arrived !== OPEN) return;
        this[INSTANCE].dispatchEvent(this.frameEvent("pong", this.controlData(m.body)));
        return;
      case "ws-close": {
        const initiated = this.readyState === CLOSING;
        this.readyState = CLOSED;
        this[OUTGOING].drop();
        // The closing handshake: echo the server's close.
        if (!initiated) this.port.send({ conn: this.conn, from: this.port.node(), to: this.to, kind: "ws-close", code: m.code, reason: m.reason });
        this[INSTANCE].dispatchEvent(closeEvent(m.code, m.reason, true));
        return;
      }
      case "response":
        if (this.readyState !== CONNECTING) break;
        this[FAILURE] = m.status;
        // Nothing reads the body: a streamed one is cut.
        if ("stream" in m) this.port.send({ conn: this.conn, from: this.port.node(), to: this.to, kind: "reset", reason: "refused" });
        this.failed();
        return;
      case "reset":
        if (m.refused) this[FAILURE] = "refused";
        this.failed();
        return;
    }
    throw new SystemFailure("protocol", `a ${m.kind} on WebSocket connection ${m.conn}`);
  }

  /** What's wrong with the subprotocol the server chose, or null if nothing is. */
  private protocolFailure(chosen: string | null): HandshakeFailure | null {
    const { offered, mustChoose } = this.#asked;
    if (chosen === null) return mustChoose ? "no protocol" : null;
    if (offered.includes(chosen)) return null;
    return offered.length > 0 ? "wrong protocol" : "unasked protocol";
  }

  /** The connection failed, or never opened. */
  private failed(): void {
    const failure = this.readyState === CONNECTING ? this[FAILURE] : undefined;
    this[OUTGOING].drop();
    this.lost(this.errorEvent(failure));
  }

  private lost(error: Event | null): void {
    this.#lost = true;
    this.readyState = CLOSED;
    if (error !== null) this[INSTANCE].dispatchEvent(error);
    this[INSTANCE].dispatchEvent(closeEvent(1006, "", false));
  }

  /** The `error` event, or null for none. `failure` is why the handshake failed, if that's what happened: Node's event never says. */
  protected errorEvent(_failure?: HandshakeFailure): Event | null {
    return new NodeErrorEvent("error", { message: "", filename: "", lineno: 0, colno: 0, error: new TypeError("") });
  }

  /** Payload shape for a `ping` or `pong` event: Bun follows `binaryType`; Node and `ws` keep a `Buffer`. */
  protected controlData(body: Body | undefined): unknown {
    return bodyBuffer(body);
  }

  /** Whether returning `false` from an `on...` handler cancels a cancelable event (Bun does, Node doesn't). */
  protected readonly cancelOnFalse: boolean = false;

  /** Whether `close()` while connecting gives its events before it returns (Node does, Bun doesn't). */
  protected readonly failsInClose: boolean = true;

  /** Turns a `send()` payload into a frame body (Bun sends empty for detached/out-of-bounds buffers; Node throws). */
  protected readonly makeBody: (data: unknown) => Body = frameBody;

  /** The trial ended: no more events. */
  drop(): void {
    this.readyState = CLOSED;
    this[OUTGOING].drop();
    this[INCOMING].drop();
  }

  /** Closes abnormally: the peer gets a reset, and the app sees 1006 once the caller returns, or at once with `now`. */
  private abort(reason: string, now = false): void {
    if (this[ABORTED]) return;
    const node = this.port.node();
    const connecting = this.readyState === CONNECTING;
    this[ABORTED] = true;
    this.readyState = CLOSING;
    this.port.send({ conn: this.conn, from: node, to: this.to, kind: "reset", reason });
    this[OUTGOING].drop();
    if (now) {
      this.lost(this.errorEvent("closed"));
      this.readyState = CLOSING; // Node sets it last, and it stays
      return;
    }
    this[OUTGOING].idle(() => {
      if (this.readyState === CLOSED) return; // dropped: the trial ended
      this.lost(connecting ? this.errorEvent("closed") : null);
    });
  }

  private frameEvent(type: "message" | "ping" | "pong", data: unknown): MessageEvent {
    return new MessageEvent(type, { data, origin: new URL(this.url).origin });
  }

  /** Sets an `on...` handler. It's a listener only while there is one: Node shows `currentTarget` to an event's first listener alone. */
  #setHandler(type: string, value: unknown): void {
    const handler = Object(value) === value ? value : null;
    this.#handlers.set(type, handler);
    // One that replaces another goes behind the other listeners on Node, and keeps its place on Bun.
    if (!onBun || handler === null) super.removeEventListener.call(this[INSTANCE], type, this.#callHandler);
    if (handler !== null) super.addEventListener.call(this[INSTANCE], type, this.#callHandler);
  }

  readonly #callHandler = (ev: Event): void => {
    const handler = this.#handlers.get(ev.type);
    try {
      if (typeof handler === "function" && handler.call(this[INSTANCE], ev) === false && this.cancelOnFalse) {
        ev.preventDefault();
      }
    } catch (err) {
      this.port.fail(err);
    }
  };
}

/** Adds Bun's `ping()`, `pong()`, `terminate()`, `pause()` and `resume()`, and the close codes Bun takes besides the WebSocket API's. */
export class TearBunClientWebSocket extends TearClientWebSocket {
  protected override readonly cancelOnFalse = true;
  protected override readonly failsInClose = false;

  protected override controlData(body: Body | undefined): unknown {
    return binaryOf(body, this.binaryType);
  }

  protected override checkCloseCode(code: number): void {
    if (!wireCloseCode(code)) {
      throw new DOMException(`The close code must be in 1000-1014, except 1004-1006, or in 3000-4999, got ${code}`, "InvalidAccessError");
    }
  }

  /** Bun throws a plain `SyntaxError`, not a `DOMException`. */
  protected override longReason(size: number): Error {
    return new SyntaxError(`The close reason must not be greater than 123 UTF-8 bytes. Received ${size} bytes.`);
  }

  /** Bun says why in the event's message, and puts the code of a lost connection on its error. */
  protected override errorEvent(failure?: HandshakeFailure): Event | null {
    if (failure === undefined) return null; // an open connection that's lost only closes
    const [reason, code] =
      failure === "closed" ? ["WebSocket is closed before the connection is established"]
      : failure === "refused" ? ["Failed to connect", "ECONNREFUSED"]
      : failure === "cut" ? ["Connection ended", "ECONNRESET"]
      : failure === "no protocol" ? ["Missing client protocol"]
      : failure === "wrong protocol" || failure === "unasked protocol" ? ["Mismatch client protocol"]
      : [`Expected 101 status code: ${failure}`];
    const message = `WebSocket connection to '${withoutLogin(this.url)}' failed: ${reason}`;
    const error = Object.assign(new Error(message), code !== undefined && { code });
    return new ErrorEvent("error", { message, error });
  }

  protected override readonly makeBody = lostFrameBody;

  override send(data: Frame): void {
    refuseShared(data, "send");
    super.send(data);
  }

  ping(data?: unknown): void {
    this.#sendControl("ping", data);
  }

  pong(data?: unknown): void {
    this.#sendControl("pong", data);
  }

  terminate(): void {
    this[TERMINATE]();
  }

  /** Stops reading, from the moment it's open. False if it's too late. */
  pause(): boolean {
    if (this.readyState > OPEN) return false;
    this[INCOMING].paused = true;
    return true;
  }

  resume(): boolean {
    if (this.readyState > OPEN) return false;
    this[INCOMING].resume();
    return true;
  }

  get isPaused(): boolean {
    return this.readyState <= OPEN && this[INCOMING].paused;
  }

  /** The old name of `url`. */
  get URL(): string {
    return this.url;
  }

  /** Bun's own socket reads on once it closes, and drops the frames that waited. That of `ws` stays paused and keeps them. */
  override close(code?: number, reason?: string): void {
    super.close(code, reason);
    this[INCOMING].dropFrames();
    this[INCOMING].resume();
  }

  /** Bun converts the data before it looks at the socket's state, and checks its size after that. */
  #sendControl(name: "ping" | "pong", data: unknown): void {
    refuseShared(data, name);
    const payload = bunData(data, name) ?? undefined;
    const body = controlBody(payload === undefined || isBufferSource(payload) ? payload : domString(payload), true);
    if (!canSend(this)) return;
    bunControl(body);
    this[OUTGOING].frame(`ws-${name}`, () => body);
  }
}

/** A server's pub/sub topics, shared by its sockets. */
export class Topics {
  private readonly subs = new Map<string, Set<TearServerWebSocket>>();

  subscribe(topic: string, ws: TearServerWebSocket): void {
    let s = this.subs.get(topic);
    if (s === undefined) this.subs.set(topic, (s = new Set()));
    s.add(ws);
  }

  unsubscribe(topic: string, ws: TearServerWebSocket): boolean {
    return this.subs.get(topic)?.delete(ws) ?? false;
  }

  isSubscribed(topic: string, ws: TearServerWebSocket): boolean {
    return this.subs.get(topic)?.has(ws) ?? false;
  }

  topicsOf(ws: TearServerWebSocket): string[] {
    return [...this.subs].filter(([, s]) => s.has(ws)).map(([t]) => t);
  }

  drop(ws: TearServerWebSocket): void {
    for (const s of this.subs.values()) s.delete(ws);
  }

  /** `server.subscriberCount()`. */
  count(topic: unknown): number {
    return this.subs.get(serverTopic(topic, "subscriberCount requires a topic name as a string"))?.size ?? 0;
  }

  /** Sends `body` to every open subscriber of `topic` except `except`, in subscription order. Its size, or 0 if nobody got it. */
  publish(topic: string, body: Body, except: TearServerWebSocket | null): number {
    let sent = 0;
    for (const ws of this.subs.get(topic) ?? []) {
      if (ws === except || ws.readyState !== OPEN) continue;
      ws[OUTGOING].frame("ws-message", () => body);
      sent = frameSize(body);
    }
    return sent;
  }

  /** `server.publish(...args)`, on a server with these `handlers`. It sends any message it's given as text, null and undefined included. */
  publishAll(args: readonly unknown[], handlers: BunWebSocketHandlers | undefined): number {
    const topic = serverTopic(args[0], "server.publish() expects a topic string as its first argument");
    if (args.length < 2) throw invalidArg("server.publish() expects a message as its second argument");
    const body = serverBody(args[1], "publish");
    if (handlers === undefined) return 0;
    if (topic === "") throw new Error("publish requires a topic string");
    return this.publish(topic, body, null);
  }
}

/** `Bun.serve`'s `websocket` handlers. */
export interface BunWebSocketHandlers {
  open?(ws: TearServerWebSocket): unknown;
  message?(ws: TearServerWebSocket, message: string | Buffer): unknown;
  ping?(ws: TearServerWebSocket, data: Buffer): unknown;
  pong?(ws: TearServerWebSocket, data: Buffer): unknown;
  close?(ws: TearServerWebSocket, code: number, reason: string): unknown;
  drain?(ws: TearServerWebSocket): unknown;
}

/** Bun's `ServerWebSocket`, in-band: what an upgraded connection's handlers get. */
export class TearServerWebSocket<Data = unknown> {
  readyState = OPEN;
  readonly remoteAddress = "127.0.0.1";
  binaryType: "nodebuffer" | "arraybuffer" | "uint8array" = "nodebuffer";
  [ABORTED] = false; // terminated by the `ws` package's shim
  readonly [OUTGOING]: Outgoing;
  readonly [INCOMING]: Incoming;

  private readonly port: WsPort;
  readonly conn: string;
  readonly peer: string;
  public data: Data;
  private readonly handlers: BunWebSocketHandlers;
  private readonly topics: Topics;
  readonly protocol: string | null;

  constructor(
    port: WsPort,
    conn: string,
    peer: string,
    data: Data,
    handlers: BunWebSocketHandlers,
    topics: Topics,
    protocol: string | null,
  ) {
    this.port = port;
    this.conn = conn;
    this.peer = peer;
    this.data = data;
    this.handlers = handlers;
    this.topics = topics;
    this.protocol = protocol;
    this[OUTGOING] = new Outgoing(port, conn, peer);
    this[INCOMING] = new Incoming(port, (m, arrived) => this.take(m, arrived));
  }

  get closed(): boolean {
    return this.readyState === CLOSED;
  }

  /** Sends one frame; the bytes sent, or 0 once the socket is closing. */
  send(data: Frame, _compress?: boolean): number {
    return this.sendData("send", data);
  }

  private sendData(call: string, data: Frame): number {
    if (this.readyState !== OPEN) return 0;
    checkData(data, call);
    const body = serverBody(data, call);
    if (this.readyState !== OPEN) return 0;
    this[OUTGOING].frame("ws-message", () => body);
    return frameSize(body);
  }

  sendText(data: string, _compress?: boolean): number {
    return this.sendData("sendText", data);
  }

  sendBinary(data: ArrayBufferLike | ArrayBufferView | Blob, _compress?: boolean): number {
    return this.sendData("sendBinary", data);
  }

  close(code?: number, reason?: string): void {
    if (this.readyState !== OPEN) return;
    this.readyState = CLOSING;
    this.topics.drop(this); // as in Bun, a closing socket hears no more and counts no more
    this[OUTGOING].close(code ?? 1000, reason ?? "");
  }

  /** The `ws` package's `close()`: without a code the frame is empty, which the peer reads as 1005. */
  [CLOSE](code?: number, reason?: string): void {
    this.close(code ?? 1005, reason);
  }

  /** Closes abnormally: the client sees 1006. */
  terminate(): void {
    if (this.readyState === CLOSED) return;
    this.readyState = CLOSED;
    this[OUTGOING].drop();
    this.port.send({ conn: this.conn, from: this.port.node(), to: this.peer, kind: "reset", reason: "terminated" });
    this.finish(1006, "");
  }

  /** The `ws` package's `terminate()`: CLOSING until `close` fires, once the caller returns. */
  [TERMINATE](): void {
    if (this.readyState === CLOSED || this[ABORTED]) return;
    this[ABORTED] = true;
    this.readyState = CLOSING;
    this.port.send({ conn: this.conn, from: this.port.node(), to: this.peer, kind: "reset", reason: "terminated" });
    this[OUTGOING].drop();
    this[OUTGOING].idle(() => {
      if (this.readyState === CLOSED) return; // dropped: the trial ended
      this.readyState = CLOSED;
      try {
        this.finish(1006, "");
      } catch (err) {
        this.port.fail(err);
      }
    });
  }

  /** Whether the socket is open, and so subscribed now. */
  subscribe(topic: string): boolean {
    if (this.readyState !== OPEN) return false;
    const name = socketTopic(topic, "subscribe");
    if (this.readyState !== OPEN) return false;
    this.topics.subscribe(name, this);
    return true;
  }

  /** Whether it was subscribed. */
  unsubscribe(topic: string): boolean {
    if (this.readyState !== OPEN) return false;
    const name = socketTopic(topic, "unsubscribe");
    return this.readyState === OPEN && this.topics.unsubscribe(name, this);
  }

  isSubscribed(topic: string): boolean {
    if (this.readyState !== OPEN) return false;
    const name = socketTopic(topic, "isSubscribed");
    return this.readyState === OPEN && this.topics.isSubscribed(name, this);
  }

  get subscriptions(): string[] {
    return this.topics.topicsOf(this);
  }

  /** Sends to every other subscriber of `topic` (Bun's `ws.publish` skips the sender). */
  publish(topic: string, data: Frame, _compress?: boolean): number {
    return this.publishData("publish", topic, data);
  }

  private publishData(call: string, topic: string, data: Frame): number {
    const name = socketTopic(topic, call);
    checkData(data, call);
    return this.topics.publish(name, serverBody(data, call), this);
  }

  publishText(topic: string, data: string): number {
    return this.publishData("publishText", topic, data);
  }

  publishBinary(topic: string, data: ArrayBufferLike | ArrayBufferView | Blob): number {
    return this.publishData("publishBinary", topic, data);
  }

  cork<T>(fn: (ws: this) => T): T {
    return fn(this);
  }

  /** Sends a ping; the payload bytes sent, or 0 once the socket is closing. */
  ping(data?: Frame): number {
    return this.sendControl("ping", data);
  }

  pong(data?: Frame): number {
    return this.sendControl("pong", data);
  }

  private sendControl(name: "ping" | "pong", data: unknown): number {
    if (this.readyState !== OPEN) return 0;
    if (types.isStringObject(data)) data = String(data);
    if (data !== undefined && data !== null && typeof data !== "string" && !(data instanceof Blob) && !isBufferSource(data)) {
      throw new Error(`${name} expects a string, Blob, or BufferSource`);
    }
    const body = bunControl(controlBody(bunData(data, name), true));
    if (this.readyState !== OPEN) return 0;
    this[OUTGOING].frame(`ws-${name}`, () => body);
    return body === undefined ? 0 : frameSize(body);
  }

  getBufferedAmount(): number {
    return 0;
  }

  /** The connection is accepted: the app's `open` handler runs. */
  opened(): unknown {
    return this.handlers.open?.(this);
  }

  /** A message from the client on this connection: runs the app's handler. */
  deliver(m: WireMessage): unknown {
    return this[INCOMING].deliver(m, this.readyState);
  }

  private take(m: WireMessage, arrived: number): unknown {
    if (this.readyState === CLOSED || this[ABORTED]) return undefined;
    switch (m.kind) {
      case "ws-message":
        if (arrived !== OPEN) return undefined;
        return this.handlers.message?.(this, "text" in m.body ? m.body.text : Buffer.from(m.body.bytes, "base64"));
      case "ws-ping":
        if (arrived !== OPEN) return undefined;
        if (this.readyState === OPEN) this.port.send({
          conn: this.conn,
          from: this.port.node(),
          to: this.peer,
          kind: "ws-pong",
          ...(m.body === undefined ? {} : { body: m.body }),
        });
        return this.handlers.ping?.(this, bodyBuffer(m.body));
      case "ws-pong":
        if (arrived !== OPEN) return undefined;
        return this.handlers.pong?.(this, bodyBuffer(m.body));
      case "ws-close": {
        const initiated = this.readyState === CLOSING;
        this.readyState = CLOSED;
        this[OUTGOING].drop();
        if (!initiated) this.port.send({ conn: this.conn, from: this.port.node(), to: this.peer, kind: "ws-close", code: m.code, reason: m.reason });
        return this.finish(m.code, m.reason);
      }
      case "reset":
        this.readyState = CLOSED;
        this[OUTGOING].drop();
        return this.finish(1006, "");
      default:
        throw new SystemFailure("protocol", `a ${m.kind} from the client on WebSocket connection ${m.conn}`);
    }
  }

  drop(): void {
    this.readyState = CLOSED;
    this[OUTGOING].drop();
    this[INCOMING].drop();
    this.topics.drop(this);
  }

  private finish(code: number, reason: string): unknown {
    this.topics.drop(this);
    return this.handlers.close?.(this, code, reason);
  }
}

// ---------------------------------------------------------------------------------------------
// The `ws` package, shimmed

/** What the shim reads of `ws`'s client options. */
interface WsClientOptions {
  headers?: Record<string, string | number | readonly string[] | undefined>;
  origin?: string;
  auth?: string;
  protocols?: string | string[];
}

/** The subprotocols `ws` asks for, given `wanted`. It throws for one that isn't a token, or is there twice. */
function wsProtocols(wanted: string | string[] | undefined): string[] {
  const list = wanted === undefined ? [] : Array.isArray(wanted) ? wanted : [wanted];
  const seen = new Set<string>();
  for (const p of list) {
    if (typeof p !== "string" || !TOKEN.test(p) || seen.has(p)) {
      throw new SyntaxError("An invalid or duplicated subprotocol was specified");
    }
    seen.add(p);
  }
  return [...seen];
}

/** A `ws`-style socket over an in-band connection (server side, or wrapping a client). */
export class WsSocket extends EventEmitter {
  static readonly CONNECTING = CONNECTING;
  static readonly OPEN = OPEN;
  static readonly CLOSING = CLOSING;
  static readonly CLOSED = CLOSED;
  readonly CONNECTING = CONNECTING;
  readonly OPEN = OPEN;
  readonly CLOSING = CLOSING;
  readonly CLOSED = CLOSED;
  readonly bufferedAmount = 0;
  binaryType = "nodebuffer";
  [INSTANCE]: EventEmitter = this; // the socket the app has, which its events fire on
  private readonly inner: {
    readonly url?: string;
    readyState: number;
    readonly protocol: string | null;
    readonly [ABORTED]: boolean;
    readonly [OUTGOING]: Outgoing;
    readonly [INCOMING]: Incoming;
    close(code?: number, reason?: string): void;
    [CLOSE]?(code?: number, reason?: string): void;
    [TERMINATE]?(): void;
  };
  private closePending = false; // ws stays CLOSING until close fires

  constructor(address: string | URL | { server: TearServerWebSocket }, protocols?: string | string[] | WsClientOptions, options?: WsClientOptions, engine?: "bun" | "node") {
    super();
    if (typeof address === "object" && address !== null && "server" in address) {
      this.inner = address.server;
      return;
    }
    const WS = globalThis.WebSocket as unknown as new (url: string, asked: SocketArguments) => TearClientWebSocket;
    // As ws reads its arguments: the options may come second, and their protocols count if the argument isn't there.
    const second = typeof protocols === "object" && protocols !== null && !Array.isArray(protocols);
    const opts = (second ? (protocols as WsClientOptions) : options) ?? {};
    const wanted = second || protocols === undefined ? opts.protocols : (protocols as string | string[]);
    const given = opts.headers ?? {};
    const auth = opts.auth;
    const origin = opts.origin;
    const url = wsUrl(engine, address);
    const own = Object.entries(given);
    const asked = wsProtocols(wanted);
    const headers = new Headers();
    let authorization: unknown;
    for (const [k, v] of own) {
      const lower = k.toLowerCase();
      if ((engine === "node" ? k === "Sec-WebSocket-Protocol" : lower === "sec-websocket-protocol") && asked.length > 0) continue;
      if ((engine === "node" ? k === "Origin" : lower === "origin") && origin) continue;
      if (v === undefined) {
        if (engine === "node") throw Object.assign(new TypeError(`Invalid value "undefined" for header "${k}"`), { code: "ERR_HTTP_INVALID_HEADER_VALUE" });
        continue;
      }
      if (lower === "authorization") authorization = v;
      headers.delete(k);
      // Bun's ws joins an array, which makes a null in it empty.
      const values = !Array.isArray(v) ? [v] : engine === "bun" && v.length > 0 ? [v.join(", ")] : v;
      for (const one of values) headers.append(k, `${one as string}`);
    }
    // Its protocols and its options win over the headers, and a login loses to one.
    const inHeader = protocolsOf(headers.get("sec-websocket-protocol"));
    headers.delete("sec-websocket-protocol");
    if (origin) headers.set("origin", origin);
    // Bun's ws sends the URL's login as the URL has it, still percent-encoded.
    const login = basicAuth(url, (part) => Buffer.from(engine === "bun" ? part : unescape(part))) ?? (auth ? basic(Buffer.from(auth)) : null);
    // On Node, an empty header loses to it.
    if (login !== null && (engine === "bun" ? authorization === undefined : !authorization)) headers.set("authorization", login);
    // ws looks for an answer to its own protocols, whatever a header asked for.
    const client = new WS(url, new SocketArguments(url, headers, asked.length > 0 ? asked : inHeader, asked));
    this.inner = client;
    client.binaryType = "nodebuffer";
    this.closePending = true;
    let opened = false;
    client.addEventListener("open", () => {
      opened = true;
      this[INSTANCE].emit("open");
    });
    client.addEventListener("message", (ev) => {
      const data = (ev as MessageEvent).data as unknown;
      this[INSTANCE].emit("message", typeof data === "string" ? Buffer.from(data) : data, typeof data !== "string");
    });
    // Like ws: a failed handshake is an error; a dropped connection is only a close (1006).
    client.addEventListener("error", () => {
      if (opened) return;
      this[INSTANCE].emit("error", handshakeErrorOf(client));
    });
    client.addEventListener("close", (ev) => {
      const e = ev as unknown as { code: number; reason: string };
      const close = () => {
        this.closePending = false;
        this[INSTANCE].emit("close", e.code, Buffer.from(e.reason));
      };
      // Over a subprotocol, ws on Node destroys the TCP socket, whose own `close` comes after the event loop's immediates.
      if (engine === "node" && client[FAILURE] in REFUSED_PROTOCOL) setImmediate(close);
      else close();
    });
    client.addEventListener("ping", (ev) => this[INSTANCE].emit("ping", (ev as MessageEvent).data));
    client.addEventListener("pong", (ev) => this[INSTANCE].emit("pong", (ev as MessageEvent).data));
  }

  get readyState(): number {
    const state = this.inner.readyState;
    return state === CLOSED && this.closePending ? CLOSING : state;
  }

  /** The subprotocol the server chose, or "" without one. */
  get protocol(): string {
    return this.inner.protocol ?? "";
  }

  /** The address a client connects to. A server's socket has none. */
  get url(): string | undefined {
    return this.inner?.url;
  }

  get onopen(): ((ev: Event) => unknown) | null {
    return this.getOn("open") as ((ev: Event) => unknown) | null;
  }

  set onopen(fn: ((ev: Event) => unknown) | null) {
    this.setOn("open", fn);
  }

  get onmessage(): ((ev: MessageEvent) => unknown) | null {
    return this.getOn("message") as ((ev: MessageEvent) => unknown) | null;
  }

  set onmessage(fn: ((ev: MessageEvent) => unknown) | null) {
    this.setOn("message", fn);
  }

  get onerror(): ((ev: Event) => unknown) | null {
    return this.getOn("error") as ((ev: Event) => unknown) | null;
  }

  set onerror(fn: ((ev: Event) => unknown) | null) {
    this.setOn("error", fn);
  }

  get onclose(): ((ev: Event) => unknown) | null {
    return this.getOn("close") as ((ev: Event) => unknown) | null;
  }

  set onclose(fn: ((ev: Event) => unknown) | null) {
    this.setOn("close", fn);
  }

  addEventListener(
    type: string,
    listener: WsDomListener | null | undefined,
    options?: boolean | { once?: boolean },
  ): void {
    if (!isWsDomEventType(type)) return;
    if (listener === null || listener === undefined) return;
    if (typeof listener !== "function" && typeof listener !== "object") return;
    const once = typeof options === "object" && Boolean(options?.once);
    this.addDomListener(type, listener, once, false);
  }

  removeEventListener(type: string, listener: WsDomListener | null | undefined): void {
    for (const w of this[INSTANCE].listeners(type)) {
      const wrapped = w as Partial<WsEventWrapper>;
      if (wrapped[WS_LISTENER] === listener && !wrapped[WS_FOR_ATTR]) {
        this[INSTANCE].removeListener(type, w as (...args: unknown[]) => void);
        return;
      }
    }
  }

  send(data: Frame, opts?: unknown, cb?: (err?: Error) => void): void {
    const done = typeof opts === "function" ? (opts as (err?: Error) => void) : cb;
    this.refuseConnecting();
    const options = typeof opts === "object" ? opts : null;
    // ws converts the data before it looks whether the socket is still open, so bad data always throws.
    const body = data instanceof Blob ? null : wsBody(data, options);
    if (!this.checkSendState(done)) return;
    this.transmit(
      "ws-message",
      () => body ?? withBytes(data, "send", (bytes) => wsBody(bytes, options), () => this.inner[OUTGOING].active()),
      done,
    );
  }

  close(code?: number, reason?: string | Buffer): void {
    let text = "";
    if (this.readyState === OPEN && code !== undefined) {
      if (typeof code !== "number" || !wireCloseCode(code)) throw new TypeError("First argument must be a valid error code number");
      if (reason !== undefined) text = String(reason);
      if (Buffer.byteLength(text) > 123) throw new RangeError("The message must not be greater than 123 bytes");
      code = Math.trunc(code); // ws writes it as a 16-bit integer
    }
    if (this.inner[CLOSE] !== undefined) this.inner[CLOSE](code, text);
    else this.inner.close(code, text);
  }

  terminate(): void {
    if (this.inner[TERMINATE] !== undefined) this.inner[TERMINATE]();
    else this.inner.close();
  }

  /** Stops reading. Like ws, it does nothing while the socket connects or once it's closed. */
  pause(): void {
    if (this.readyState === CONNECTING || this.readyState === CLOSED) return;
    this.inner[INCOMING].paused = true;
  }

  resume(): void {
    if (this.readyState === CONNECTING || this.readyState === CLOSED) return;
    this.inner[INCOMING].resume();
  }

  get isPaused(): boolean {
    return this.inner[INCOMING].paused;
  }

  ping(data?: unknown, mask?: unknown, cb?: (err?: Error) => void): void {
    this.sendControl("ws-ping", data, mask, cb);
  }

  pong(data?: unknown, mask?: unknown, cb?: (err?: Error) => void): void {
    this.sendControl("ws-pong", data, mask, cb);
  }

  private getOn(type: WsDomEventType): WsDomListener | null {
    for (const w of this[INSTANCE].listeners(type)) {
      const wrapped = w as Partial<WsEventWrapper>;
      if (wrapped[WS_FOR_ATTR] && wrapped[WS_LISTENER] !== undefined) return wrapped[WS_LISTENER];
    }
    return null;
  }

  private setOn(type: WsDomEventType, fn: unknown): void {
    for (const w of this[INSTANCE].listeners(type)) {
      if ((w as Partial<WsEventWrapper>)[WS_FOR_ATTR]) this[INSTANCE].removeListener(type, w as (...args: unknown[]) => void);
    }
    if (typeof fn === "function") this.addDomListener(type, fn as WsDomListener, false, true);
  }

  private addDomListener(type: WsDomEventType, listener: WsDomListener, once: boolean, forAttr: boolean): void {
    if (!forAttr) {
      for (const w of this[INSTANCE].listeners(type)) {
        const wrapped = w as Partial<WsEventWrapper>;
        if (wrapped[WS_LISTENER] === listener && !wrapped[WS_FOR_ATTR]) return;
      }
    }
    const wrapper = Object.assign(
      (...args: unknown[]) => {
        callDomListener(listener, this[INSTANCE], wsDomEvent(type, this[INSTANCE], args) as unknown as Event);
      },
      { [WS_LISTENER]: listener, [WS_FOR_ATTR]: forAttr },
    ) as WsEventWrapper;
    if (once) this[INSTANCE].once(type, wrapper);
    else this[INSTANCE].on(type, wrapper);
  }

  private refuseConnecting(): void {
    if (this.readyState === CONNECTING) throw new Error("WebSocket is not open: readyState 0 (CONNECTING)");
  }

  private checkSendState(done?: (err?: Error) => void): boolean {
    if (this.readyState !== OPEN) {
      if (done !== undefined) {
        const state = this.readyState === CLOSING ? "readyState 2 (CLOSING)" : "readyState 3 (CLOSED)";
        queueMicrotask(() => done(new Error(`WebSocket is not open: ${state}`)));
      }
      return false;
    }
    return true;
  }

  private sendControl(
    kind: "ws-ping" | "ws-pong",
    data?: unknown,
    mask?: unknown,
    cb?: (err?: Error) => void,
  ): void {
    const done =
      typeof data === "function"
        ? (data as (err?: Error) => void)
        : typeof mask === "function"
          ? (mask as (err?: Error) => void)
          : cb;
    if (typeof data === "function") data = undefined;
    this.refuseConnecting();
    const size = data instanceof Blob ? data.size : wsBytes(data).length; // throws for bad data on a closing socket too, as in send()
    if (!this.checkSendState(done)) return;
    if (size > 125) throw new RangeError("The data size must not be greater than 125 bytes");
    this.transmit(
      kind,
      () =>
        withBytes(
          data,
          kind === "ws-ping" ? "ping" : "pong",
          (bytes) => {
            const body = controlBody(bytes);
            if (body !== undefined && frameSize(body) > 125) {
              throw new RangeError("The data size must not be greater than 125 bytes");
            }
            return body;
          },
          () => this.inner[OUTGOING].active(),
        ),
      done,
    );
  }

  /** Sends a frame, then calls `done`. */
  private transmit(kind: FrameKind, body: () => Body | undefined | Promise<Body | undefined>, done?: (err?: Error) => void): void {
    const out = this.inner[OUTGOING];
    const waits = out.frame(kind, body);
    if (waits === null) {
      if (done !== undefined) queueMicrotask(() => done());
      return;
    }
    out.callbacks.push(done ?? (() => {}));
    // Nothing is called once the trial has ended.
    const soon = (call: () => void) =>
      queueMicrotask(() => {
        if (out.active()) call();
      });
    waits.then(
      (m) => {
        if (out.failed) return;
        const cb = out.callbacks.shift()!;
        soon(() => (m === null ? cb(new Error("The socket was closed while the blob was being read")) : cb()));
      },
      (err: Error) => {
        if (out.failed) return;
        out.failed = true;
        // As in ws, a Blob that can't be read fails every callback that waits, then those of what the
        // callbacks send. The socket ends (1006) before `error` fires, since a listener may throw.
        soon(() => {
          for (const cb of out.callbacks) cb(err);
          this.inner[TERMINATE]?.();
          this[INSTANCE].emit("error", err);
        });
      },
    );
  }
}

// An app's own subclass inherits these: its instances don't have the socket's fields.
Object.assign(WsSocket.prototype, { CONNECTING, OPEN, CLOSING, CLOSED, bufferedAmount: 0, binaryType: "nodebuffer" });
// ws 8 defines these enumerable; class accessors aren't.
makeGettersEnumerable(WsSocket, "isPaused", "protocol", "readyState", "url", "onopen", "onmessage", "onerror", "onclose");

/** What a `ws` `WebSocketServer` needs from the platform. */
export interface WsServerHost {
  captureWsServer(server: WsServer): void;
  releaseWsServer(server: WsServer): void;
  /** The failure of a node whose app decides who connects in `check`, which never runs here. */
  refuseCheck(check: string): Error;
}

/** The `ws` package's `WebSocketServer`, in-band: `connection` fires for each accepted `ws-open`. */
export class WsServer extends EventEmitter {
  readonly clients = new Set<WsSocket>();
  readonly path: string | undefined;
  private readonly host: WsServerHost | null;

  readonly options: { port?: number; server?: unknown; noServer?: boolean; verifyClient?: unknown; path?: string; handleProtocols?: (protocols: Set<string>, req: unknown) => string | false };

  constructor(
    options: { port?: number; server?: unknown; noServer?: boolean; verifyClient?: unknown; path?: string; handleProtocols?: (protocols: Set<string>, req: unknown) => string | false } = {},
    callback?: () => void,
  ) {
    super();
    this.options = options;
    this.path = options.path;
    const target = currentWsServerHost();
    if (target === null) throw new Error("tear's ws shim: a WebSocketServer needs a js() node running (a trial open)");
    this.host = target;
    target.captureWsServer(this);
    if (callback !== undefined) queueMicrotask(callback);
    queueMicrotask(() => this.emit("listening"));
  }

  /** Whether this server takes a connection to `url`. */
  accepts(url: URL): boolean {
    return this.path === undefined || url.pathname === this.path;
  }

  /** The app's own say in who connects, if it has one. The server would accept without asking it. */
  ownCheck(): string | null {
    if (this.options.verifyClient) return "verifyClient";
    for (const name of ["shouldHandle", "handleUpgrade"]) if (Object.hasOwn(this, name)) return `own ${name}()`;
    const server = this.options.server;
    return this.options.noServer || (server instanceof EventEmitter && server.listenerCount("upgrade") > 0) ? "upgrade listener" : null;
  }

  /** The protocol the server picks from the client's offer. */
  pick(protocols: readonly string[], req: unknown): string | null {
    if (protocols.length === 0) return null;
    const chosen: unknown = this.options.handleProtocols ? this.options.handleProtocols(new Set(protocols), req) : protocols[0];
    return chosen ? String(chosen) : null;
  }

  /** An accepted connection: wraps it and emits `connection`. */
  connected(ws: TearServerWebSocket, req: unknown): WsSocket {
    const socket = new WsSocket({ server: ws });
    this.clients.add(socket);
    socket.on("close", () => this.clients.delete(socket));
    this.emit("connection", socket, req);
    return socket;
  }

  address(): { port: number; family: string; address: string } {
    return { port: this.options.port ?? 80, family: "IPv4", address: "127.0.0.1" };
  }

  close(cb?: (err?: Error) => void): void {
    this.host?.releaseWsServer(this);
    queueMicrotask(() => {
      this.emit("close");
      cb?.();
    });
  }

  handleUpgrade(): void {
    throw this.host!.refuseCheck("handleUpgrade()");
  }
}

/** The handlers a `WsServer` gives an accepted connection, forwarding to its `ws`-style socket. */
export function wsServerHandlers(): { handlers: BunWebSocketHandlers; bind(ws: TearServerWebSocket, socket: WsSocket): void } {
  const sockets = new WeakMap<TearServerWebSocket, WsSocket>();
  return {
    bind: (ws, socket) => void sockets.set(ws, socket),
    handlers: {
      message: (ws, message) => {
        const s = sockets.get(ws);
        s?.emit("message", typeof message === "string" ? Buffer.from(message) : message, typeof message !== "string");
      },
      ping: (ws, data) => {
        sockets.get(ws)?.emit("ping", data);
      },
      pong: (ws, data) => {
        sockets.get(ws)?.emit("pong", data);
      },
      close: (ws, code, reason) => {
        sockets.get(ws)?.emit("close", code, Buffer.from(reason));
      },
    },
  };
}

let wsServerHost: () => WsServerHost | null = () => null;

/** Where `WsServer` finds the running platform (set by the platform module). */
export function setWsServerHostLookup(lookup: () => WsServerHost | null): void {
  wsServerHost = lookup;
}

function currentWsServerHost(): WsServerHost | null {
  return wsServerHost();
}

/** The `ws` module's shape, for a loader that maps `ws` to the shim. */
export function wsModule(): Record<string, unknown> {
  const WebSocket = WsSocket as unknown as Record<string, unknown>;
  WebSocket["WebSocketServer"] = WsServer;
  WebSocket["Server"] = WsServer;
  WebSocket["WebSocket"] = WsSocket;
  return { default: WebSocket, WebSocket: WsSocket, WebSocketServer: WsServer, Server: WsServer };
}


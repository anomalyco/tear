/**
 * The host protocol (v4): tear drives one host process, a single-node host or one made of a
 * platform adapter and a runtime adapter, holding one or more nodes. JSON lines, one frame per line.
 *
 * Wire conventions:
 *
 * - Every request and reply carries `v: 4` ({@link SYSTEM_PROTOCOL_VERSION}). It's the one host
 *   protocol: a test host (`serveTests` in `@tear/host`) holds the test's local hosts.
 * - A test host serves one or more tests: `describe` lists them, `open` names one with `test`
 *   (the sole one when omitted), and `choices`, `act`, `reply` and `check` run the open trial.
 *   `choices`, `reply` and `check` carry the open calls the app made to its stand-in services.
 * - An `act` reply may carry `commands`: what the test's `act` recorded for tear to perform
 *   after it returned, in call order (service replies, an environment advance).
 * - Clock and sequence fields (`nowNs`, `tNs`, `nextTimerNs`, `seq`, `seed`) are u64 values sent
 *   as decimal strings and read as `bigint`. Nothing is coerced: a number where a decimal string
 *   belongs, an unknown key, or a missing field is a {@link ProtocolError}, and so is a value that
 *   can't be sent (a bigint inside an app value, a NaN status).
 * - Messages a node sends (a reply's `out`) have no `seq`: tear numbers every message in the
 *   order its switch absorbs it, across hosts. Messages tear delivers (`turn.deliver`) carry it.
 * - Every reply carries `timers`: each live node of the host and its earliest timer (or null),
 *   besides `nextTimerNs` for the addressed node; `open` and multi-node hosts need them all.
 * - Every reply may carry `state` (after an `act` or a passing `check`): the test's optional user
 *   state, as it stood after the request.
 * - Bodies are `{ text }` or `{ bytes }` (base64), for HTTP and WebSocket frames alike: a
 *   `ws-message` carries its frame as `body`.
 * - An HTTP `status` is an integer in 100..599; a `ws-close` `code` an integer in 0..65535.
 */
import { MAX_PCT_DEPTH, ProtocolError, type ReplayDecision, type Schedule, type ScheduleDecision, type ScheduleLog } from "../protocol.ts";

export { MAX_PCT_DEPTH, ProtocolError, type Schedule, type ScheduleDecision, type ScheduleLog };

export const SYSTEM_PROTOCOL_VERSION = 4;

/** `T` at the first `open`: 2026-01-01T00:00:00Z as Unix-epoch nanoseconds. */
export const TEAR_EPOCH_NS = 1_767_225_600_000_000_000n;

const U64_MAX = (1n << 64n) - 1n;

// ---------------------------------------------------------------------------------------------
// Messages (§7.4)

/** A message body: UTF-8 text, or bytes in base64. */
export type Body = { readonly text: string } | { readonly bytes: string };

/**
 * One header's values, in the order they were sent: a string when sent once, an array of two or
 * more strings when sent several times (`set-cookie`).
 */
export type HeaderValue = string | readonly string[];

/** A message's headers by name. */
export type HeaderMap = Readonly<Record<string, HeaderValue>>;

/** The kind-specific part of a message. */
export type MessagePayload =
  | { readonly kind: "request"; readonly method: string; readonly url: string; readonly headers: HeaderMap; readonly body: Body | null; readonly cf?: true }
  | { readonly kind: "response"; readonly status: number; readonly headers: HeaderMap; readonly body: Body }
  | { readonly kind: "response"; readonly status: number; readonly headers: HeaderMap; readonly stream: true }
  | { readonly kind: "chunk"; readonly body: Body }
  | { readonly kind: "end" }
  | { readonly kind: "reset"; readonly reason: string }
  | { readonly kind: "ws-open"; readonly url: string; readonly protocols: readonly string[]; readonly cf?: true }
  | { readonly kind: "ws-accept"; readonly protocol: string | null }
  | { readonly kind: "ws-message"; readonly body: Body }
  | { readonly kind: "ws-close"; readonly code: number; readonly reason: string }
  | { readonly kind: "call"; readonly target: string; readonly method: string; readonly args: readonly unknown[] }
  | { readonly kind: "call-return"; readonly result: unknown }
  | { readonly kind: "call-return"; readonly error: string }
  | { readonly kind: "enqueue"; readonly queue: string; readonly body: Body };

export type MessageKind = MessagePayload["kind"];

export const MESSAGE_KINDS: readonly MessageKind[] = [
  "request",
  "response",
  "chunk",
  "end",
  "reset",
  "ws-open",
  "ws-accept",
  "ws-message",
  "ws-close",
  "call",
  "call-return",
  "enqueue",
];

/**
 * A message a node sent (a reply's `out`): its connection, sender and destination. It has no
 * `seq` yet: tear numbers messages in the order its switch absorbs them, across every host.
 */
export type Message = { readonly conn: string; readonly from: string; readonly to: string } & MessagePayload;

/** A message as the switch delivers it (`turn.deliver`): numbered with its global `seq`. */
export type WireMessage = Message & { readonly seq: bigint };

/**
 * One message the switch delivered during a step, in delivery order: who sent it to whom, its
 * stable switch label, its connection, when it arrived, and its kind-specific payload.
 */
export type Delivery = {
  [K in MessageKind]: {
    readonly from: string;
    readonly to: string;
    /** `<from>><to>:<kind> <METHOD> <path pattern>`, stable across runs. */
    readonly label: string;
    readonly conn: string;
    readonly kind: K;
    readonly tNs: bigint;
    /** The message's payload, exactly as a message on the host protocol carries it. */
    readonly payload: Extract<MessagePayload, { kind: K }>;
  };
}[MessageKind];

// ---------------------------------------------------------------------------------------------
// Tests and the calls they open

/** A test a host serves, as `describe` lists it. */
export interface TestInfo {
  readonly id: string;
  readonly description?: string;
  readonly maxSteps?: number;
  /** The planted bug's name, when the test has one. */
  readonly bug?: string;
  /** The service routes the test declares. */
  readonly services?: readonly string[];
  /** Every host the test composes, in declaration order. */
  readonly hosts: readonly string[];
  /** Actions drawn per step when at least two (`undefined` when one). */
  readonly concurrency?: number;
  /** Sends still pending at the trial's end pass. */
  readonly allowPending?: boolean;
  /** Processes a run holds: this host process plus any it declares beside itself (an owned server). */
  readonly processes?: number;
  /** Coverage requirements in declaration order. */
  readonly cover?: readonly CoverRequirement[];
}

/** One label a passing check collected. `category` is omitted when "events". */
export interface CollectLabel {
  readonly tag: string;
  readonly category?: string;
}

/** One coverage requirement declared on a test. */
export interface CoverRequirement {
  readonly label: string;
  readonly minPercent: number;
}

/** At most 64 distinct labels may be collected in one check. */
export const MAX_COLLECT_LABELS = 64;
export const MAX_COLLECT_TAG_BYTES = 1024;
export const MAX_COLLECT_CATEGORY_BYTES = 256;

/** One choice the open test offers: an exact action, or a named generator. */
export type ChoiceWire =
  | { readonly weight?: number; readonly action: unknown }
  | { readonly weight?: number; readonly name: string; readonly gen: unknown };

/** A test failure as the host reports it. */
export interface FailureWire {
  /** The assertion's name; the engine defaults it from the step when absent. */
  readonly name?: string;
  readonly message: string;
  readonly expected?: unknown;
  readonly observed?: unknown;
  /** The deep partial the observed value had to match. */
  readonly pattern?: unknown;
  /** Set when the test raised a known bug. */
  readonly knownBug?: true;
  /** The issue that tracks a known bug, when the test gave one. */
  readonly issue?: string;
}

/**
 * One call an app made to a stand-in service. `id` is the engine's, in arrival order
 * (`llm#1`, `llm#2`, …); `started` says the app sent its first byte.
 */
export interface OpenCall {
  readonly id: string;
  readonly service: string;
  readonly method: string;
  readonly path: string;
  readonly headers: HeaderMap;
  /** Null when empty; parsed JSON or a string when the host could decode it; else `{ bytes }`. */
  readonly body: unknown;
  readonly started: boolean;
}

/**
 * An environment change a test's `act` recorded: hold or release a link, advance the clock, cut
 * a link, restart a host, or evict a node. Its `kind` names the change; the fields that change
 * takes travel beside it.
 */
export interface EnvAction {
  readonly kind: string;
  readonly [field: string]: unknown;
}

/**
 * One command a test's `act` recorded: a send to a host, a reply to a service call, or an
 * environment change. tear performs them after `act` returns, in call order. On the wire a
 * command is exactly one of `send`, `serviceReply` and `env`.
 */
export type Command =
  | { readonly send: { readonly host: string; readonly action: unknown; readonly id: string } }
  | { readonly serviceReply: { readonly service: string; readonly call: string; readonly part: unknown } }
  | { readonly env: EnvAction };

/** A `describe` reply's result. */
export interface DescribeResult {
  readonly tests: readonly TestInfo[];
}

/** A `choices` reply's result. */
export interface ChoicesResult {
  readonly choices: readonly ChoiceWire[];
}

/** An `act` reply's result: the commands the test recorded, for tear to perform in call order. */
export interface ActResult {
  readonly commands: readonly Command[];
}

// ---------------------------------------------------------------------------------------------
// Requests (§7.2)

/** One request's schedules, by stream. A missing stream runs its default order. */
export interface StepSchedules {
  readonly platform?: Schedule;
  readonly runtime?: Schedule;
  /** The database gates' stream: the order the app's gated statements reach the server. */
  readonly db?: Schedule;
}

/** Lists the tests this host serves. Allowed before `open`, and needs no node or clock. */
export interface SystemDescribeRequest {
  readonly op: "describe";
}

export interface SystemOpenRequest {
  readonly op: "open";
  /** Which test to open; omit it when the host serves only one. System hosts ignore it. */
  readonly test?: string;
  readonly seed: bigint;
  readonly nowNs: bigint;
  /** This host's static nodes. */
  readonly nodes: readonly string[];
  /** Every peer's and fake service's address, as the switch knows it. */
  readonly urls: Readonly<Record<string, string>>;
  readonly dataDir: string;
  /**
   * The directory every host of a system trial shares (`<trial>/shared`): empty at the trial's
   * start, kept across `env.restart`. tear sends it on every system trial's `open`; a host
   * driven without one (a single-node host, a unit test) gets none.
   */
  readonly sharedDir?: string;
  /**
   * Where the host may write a recording of the trial (`tear test --record <DIR>`: `<DIR>/<host>`),
   * fresh for each recorded trial and kept across `env.restart`. Out of band: nothing in it is
   * part of the trial. Absent when tear isn't recording.
   */
  readonly recordDir?: string;
  readonly bug: string | null;
  /** Keep `dataDir` (and `sharedDir`), reset connections (`env.restart`). */
  readonly restart: boolean;
}

export interface SystemActRequest {
  readonly op: "act";
  readonly node: string;
  readonly nowNs: bigint;
  readonly action: unknown;
  readonly schedules: StepSchedules;
}

/** Delivers one item to a node and runs it until it's quiet. */
export type SystemTurnRequest =
  | { readonly op: "turn"; readonly node: string; readonly nowNs: bigint; readonly deliver: WireMessage; readonly schedules: StepSchedules }
  | { readonly op: "turn"; readonly node: string; readonly nowNs: bigint; readonly timers: true; readonly schedules: StepSchedules };

/**
 * Lists the choices the open test offers for the next step, reading the app and the calls it has
 * made. Synchronous, in the same read-only observation guard as `observe`.
 */
export interface SystemChoicesRequest {
  readonly op: "choices";
  readonly nowNs: bigint;
  readonly calls: readonly OpenCall[];
}

/** Runs the open test's read-only `check` against the world. */
export interface SystemCheckRequest {
  readonly op: "check";
  readonly nowNs: bigint;
  readonly calls: readonly OpenCall[];
}

/** Delivers the replies the last act's sends received, running the test's `reply` hook. */
export interface SystemReplyRequest {
  readonly op: "reply";
  readonly node: string;
  readonly nowNs: bigint;
  readonly calls: readonly OpenCall[];
}

export interface SystemSettleRequest {
  readonly op: "settle";
  readonly node: string;
  readonly nowNs: bigint;
}

export interface SystemEvictRequest {
  readonly op: "evict";
  readonly node: string;
  readonly nowNs: bigint;
}

export interface SystemCloseRequest {
  readonly op: "close";
}

export type SystemRequest =
  | SystemDescribeRequest
  | SystemOpenRequest
  | SystemActRequest
  | SystemChoicesRequest
  | SystemTurnRequest
  | SystemSettleRequest
  | SystemCheckRequest
  | SystemReplyRequest
  | SystemEvictRequest
  | SystemCloseRequest;

export type SystemOp = SystemRequest["op"];

// ---------------------------------------------------------------------------------------------
// Replies (§7.1)

/** A history entry, stamped in virtual time. */
export interface SystemEvent {
  readonly node: string;
  readonly name: string;
  readonly tNs: bigint;
  readonly data?: unknown;
}

/** A pending `act` that finished: `id` is that act's request id. */
export type DoneEntry =
  | { readonly id: number; readonly result: unknown }
  | { readonly id: number; readonly error: string; readonly stack?: string };

/** A node a host created during a request (a dynamic node). */
export interface NodeInfo {
  readonly name: string;
}

/**
 * The decisions this request made, by stream: each a `ScheduleLog` exactly as the stream's
 * `StepScheduler` keeps it (`runnable` task ids in default order, `pick` the index that ran,
 * `labels` by id, `forced` single-candidate points), the same shape as tear's Rust `ScheduleLog`.
 */
export interface StreamDecisions {
  readonly platform: ScheduleLog;
  readonly runtime: ScheduleLog;
  /**
   * The database gates' decisions. A reply omits it when it has none, so a host with no db
   * gates sends the same bytes it always did; decoding one without it yields an empty log.
   */
  readonly db?: ScheduleLog;
}

/** A log with no decisions. */
export function emptyLog(): ScheduleLog {
  return { decisions: [], forced: 0 };
}

/** Whether a log carries nothing: no decisions, no forced points and no labels. */
function emptyDecisions(log: ScheduleLog): boolean {
  return log.decisions.length === 0 && (log.forced ?? 0) === 0 && (log.labels === undefined || Object.keys(log.labels).length === 0);
}

export type SystemErrorKind =
  | "defect"
  | "settle-did-work"
  | "no-quiet"
  | "unknown-node"
  | "not-open"
  | "unhooked-traffic"
  | "unhooked-time"
  | "webgpu-refused"
  | "protocol"
  | "assert";

export const SYSTEM_ERROR_KINDS: readonly SystemErrorKind[] = [
  "defect",
  "settle-did-work",
  "no-quiet",
  "unknown-node",
  "not-open",
  "unhooked-traffic",
  "unhooked-time",
  "webgpu-refused",
  "protocol",
  "assert",
];

export interface SystemError {
  readonly kind: SystemErrorKind;
  readonly message: string;
  /** Where the app threw: a few stack frames, one per line. */
  readonly stack?: string;
  /** The hook that failed, when it isn't the op that reports it: state, or check inside boot. */
  readonly phase?: string;
  /** The assertion that failed: with kind `assert`, and only then. */
  readonly failure?: FailureWire;
}

/** Sent with every reply, failures included, as far as the request got. */
export interface ReplyFields {
  /** Always true: a host replies once the node is quiet, or the request failed. */
  readonly idle: true;
  readonly out: readonly Message[];
  /** The addressed node's earliest timer; for `open` and `close`, the earliest of the host's. */
  readonly nextTimerNs: bigint | null;
  /** Every live node of this host and its earliest timer. */
  readonly timers: Readonly<Record<string, bigint | null>>;
  readonly events: readonly SystemEvent[];
  readonly done: readonly DoneEntry[];
  readonly decisions: StreamDecisions;
  readonly nodes: readonly NodeInfo[];
  /**
   * What the test's `act` recorded for tear to perform after it returned, in call order. Sent
   * when non-empty.
   */
  readonly commands?: readonly Command[];
  /**
   * The node's own clock, when it runs ahead of the request's `nowNs` (a single-node host on a
   * virtual clock it moves itself); tear's history catches up to it. Optional.
   */
  readonly nowNs?: bigint;
  /** The test's optional user state after this request. */
  readonly state?: unknown;
}

/** How an `ok` reply ended: plain (a passing `check`), with a `result` (`describe`, `choices`, `act`, `settle`), or `pending` (`act`). An `act` may also carry `commands`. */
export type ReplyOutcome = { readonly result: unknown } | { readonly pending: true } | Record<never, never>;

export type SystemReply =
  | ({ readonly id: number; readonly ok: true; readonly labels?: readonly CollectLabel[] } & ReplyOutcome & ReplyFields)
  | ({ readonly id: number; readonly ok: false; readonly error: SystemError } & ReplyFields);

// ---------------------------------------------------------------------------------------------
// Encoding

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

const BIGINT = "a bigint inside an app value can't be sent as JSON; convert it first";

function rejectBigint(_key: string, value: unknown): unknown {
  if (typeof value === "bigint") throw new ProtocolError(BIGINT);
  return value;
}

/** The `TypeError` JavaScriptCore's `JSON.stringify` throws at a bigint. */
const JSC_BIGINT_MESSAGE = "JSON.stringify cannot serialize BigInt.";

// Taken at load, so app code running inside `JSON.stringify` can't swap them before an error is read.
const { getOwnPropertyDescriptor, getPrototypeOf, hasOwn } = Object;
const TYPE_ERROR = TypeError.prototype;

/** `o`'s own data property `key`, never a getter's result or an inherited `value`. */
function ownData(o: object, key: PropertyKey): unknown {
  const d = getOwnPropertyDescriptor(o, key);
  return d !== undefined && hasOwn(d, "value") ? d.value : undefined;
}

/**
 * `Error.isError` under Bun, else `undefined`. Only Bun's own global counts (a non-writable,
 * non-configurable data property), and nothing here runs a getter. Elsewhere (Node, browsers,
 * workerd) frames keep the replacer: V8 recurses to a different depth without one, and an engine
 * without `Error.isError` can't tell its own errors from a proxy without running traps.
 */
const bunIsError = ((): ((e: unknown) => boolean) | undefined => {
  const bun = getOwnPropertyDescriptor(globalThis, "Bun");
  if (bun === undefined || !hasOwn(bun, "value") || bun.writable || bun.configurable || typeof bun.value !== "object") return undefined;
  const isError = ownData(Error, "isError");
  return typeof isError === "function" ? (isError as (e: unknown) => boolean) : undefined;
})();

/**
 * `value` as JSON text, in one walk, with a bigint refused as a `ProtocolError`. Under Bun a
 * replacer function takes JavaScriptCore off its fast stringify path, so the plain call runs and
 * the engine's own bigint error is turned into that `ProtocolError` (a boxed bigint too). It is
 * recognized by `Error.isError`, its prototype and its own `message` data property, so no app code
 * runs; any other thrown value comes out as the same object. Exported for its equivalence test.
 */
export function appJson(value: unknown): string {
  if (bunIsError === undefined) return JSON.stringify(value, rejectBigint);
  try {
    return JSON.stringify(value);
  } catch (e) {
    if (bunIsError(e) && getPrototypeOf(e) === TYPE_ERROR && ownData(e as object, "message") === JSC_BIGINT_MESSAGE) {
      throw new ProtocolError(BIGINT);
    }
    throw e;
  }
}

type Unicode = string & { isWellFormed(): boolean; toWellFormed(): string };

/** A `\uD800`–`\uDFFF` escape: how `JSON.stringify` writes a lone surrogate (a pair is written as is). */
const SURROGATE_ESCAPE = /\\u[dD][89a-fA-F]/;

/**
 * `line`, one encoded frame, refused when a string or key in it holds half a character (a lone
 * surrogate, as `"hello👋".slice(0, 6)` leaves): tear takes only Unicode text. It is refused,
 * never changed. Only a line that escapes a surrogate (or holds a raw one, from `JSON.rawJSON`) is
 * parsed again to find out.
 */
function unicodeOnly(line: string): string {
  if (!SURROGATE_ESCAPE.test(line) && (line as Unicode).isWellFormed()) return line;
  JSON.parse(line, function (key, value) {
    if (!(key as Unicode).isWellFormed()) throw new ProtocolError(halfCharacter("an app key", key));
    if (typeof value === "string" && !(value as Unicode).isWellFormed()) {
      throw new ProtocolError(halfCharacter(key === "" ? "an app string" : `the app string at key ${preview(key)}`, value));
    }
    return value;
  });
  return line;
}

function halfCharacter(what: string, text: string): string {
  return `${what} holds half a character (a lone surrogate) and can't be sent as JSON: ${preview(text)}`;
}

/** `text` as a JSON string literal, at most about 60 characters, with a lone surrogate written as its escape. */
function preview(text: string): string {
  let head = text.slice(0, 60);
  const last = head.charCodeAt(head.length - 1);
  if (head.length < text.length && last >= 0xd800 && last <= 0xdbff) head = head.slice(0, -1);
  return JSON.stringify(head) + (head.length < text.length ? "…" : "");
}

/** What a reply that couldn't be encoded says, well-formed: the error may quote the app's own text. */
export function unencodable(message: string): string {
  return `the reply couldn't be encoded: ${(message as Unicode).toWellFormed()}`;
}

function checkInt(n: number, field: string, min: number, max: number): number {
  if (!Number.isInteger(n) || n < min || n > max) {
    throw new ProtocolError(`field '${field}' must be an integer in ${min}..${max}, got ${n}`);
  }
  return n;
}

const HEADER_VALUE = "must be a string or an array of two or more strings";

function isHeaderValue(v: unknown): v is HeaderValue {
  if (typeof v === "string") return true;
  if (!Array.isArray(v) || v.length < 2) return false;
  // An index loop, not `every`: `every` skips the holes of a sparse array.
  for (let i = 0; i < v.length; i++) if (typeof v[i] !== "string") return false;
  return true;
}

function checkHeaders(h: HeaderMap): Record<string, HeaderValue> {
  const out: Record<string, HeaderValue> = {};
  for (const [k, v] of Object.entries(h)) {
    if (!isHeaderValue(v)) throw new ProtocolError(`field 'headers.${k}' ${HEADER_VALUE}`);
    out[k] = typeof v === "string" ? v : [...v];
  }
  return out;
}

function u64(n: bigint, field: string): string {
  if (n < 0n || n > U64_MAX) throw new ProtocolError(`field '${field}' is out of u64 range: ${n}`);
  return n.toString();
}

function encodeSchedule(s: Schedule): Json {
  if ("replay" in s) {
    const out: Record<string, Json> = {
      replay: s.replay.map((d) => {
        const r: Record<string, Json> = { at: d.at, pick: d.pick };
        if (d.among !== undefined) r["among"] = [...d.among];
        if (d.nth !== undefined) r["nth"] = d.nth;
        return r;
      }),
    };
    if (s.calls !== undefined) out["calls"] = s.calls;
    return out;
  }
  const out: Record<string, Json> = { strategy: s.strategy, seed: u64(s.seed, "seed") };
  if (s.depth !== undefined) out["depth"] = checkInt(s.depth, "depth", 1, MAX_PCT_DEPTH);
  if (s.points !== undefined) out["points"] = s.points;
  if (s.calls !== undefined) out["calls"] = s.calls;
  return out;
}

function encodeSchedules(s: StepSchedules): Json {
  // Key order platform, runtime, db, as Rust serde writes it.
  const out: Record<string, Json> = {};
  if (s.platform !== undefined) out["platform"] = encodeSchedule(s.platform);
  if (s.runtime !== undefined) out["runtime"] = encodeSchedule(s.runtime);
  if (s.db !== undefined) out["db"] = encodeSchedule(s.db);
  return out;
}

const MAX_U32 = 0xffff_ffff;
const MAX_WEIGHT = MAX_U32;

function checkString(v: unknown, field: string): string {
  if (typeof v !== "string") throw new ProtocolError(`field '${field}' must be a string`);
  return v;
}

function checkNonEmpty(v: unknown, field: string): string {
  const s = checkString(v, field);
  if (s.length === 0) throw new ProtocolError(`field '${field}' must not be empty`);
  return s;
}

/** Validates one `collect(tag, category)` call's arguments and returns its wire label. */
export function collectLabel(tag: unknown, category: unknown, fail: (message: string) => never): CollectLabel {
  if (typeof tag !== "string" || tag.length === 0 || Buffer.byteLength(tag, "utf8") > MAX_COLLECT_TAG_BYTES) {
    fail("collect: tag must be a non-empty string up to 1024 bytes");
  }
  const cat = category === undefined ? "events" : category;
  if (typeof cat !== "string" || cat.length === 0 || Buffer.byteLength(cat, "utf8") > MAX_COLLECT_CATEGORY_BYTES) {
    fail("collect: category must be a non-empty string up to 256 bytes");
  }
  return cat === "events" ? { tag } : { tag, category: cat };
}

/** Validates a cover requirement array, in declaration order. */
export function validateCover(cover: unknown, fail: (message: string) => never, field = "cover"): CoverRequirement[] {
  if (!Array.isArray(cover)) fail(`'${field}' must be an array`);
  const out: CoverRequirement[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < cover.length; i++) {
    const at = `${field}[${i}]`;
    const item = cover[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) fail(`'${at}' must be an object`);
    const o = item as Record<string, unknown>;
    for (const k of Object.keys(o)) if (k !== "label" && k !== "minPercent") fail(`'${at}' unknown field '${k}'`);
    if (!("label" in o)) fail(`'${at}' missing field 'label'`);
    if (!("minPercent" in o)) fail(`'${at}' missing field 'minPercent'`);
    const label = o["label"];
    if (typeof label !== "string" || label.length === 0 || Buffer.byteLength(label, "utf8") > MAX_COLLECT_TAG_BYTES) {
      fail(`'${at}.label' must be a non-empty string up to 1024 bytes`);
    }
    const minPercent = o["minPercent"];
    if (typeof minPercent !== "number" || !Number.isFinite(minPercent) || minPercent < 0 || minPercent > 100) {
      fail(`'${at}.minPercent' must be a finite number in 0..100`);
    }
    if (seen.has(label)) fail(`'${field}' label '${label}' is given twice`);
    seen.add(label);
    out.push({ label, minPercent });
  }
  return out;
}

/** Validates a `{ label: minPercent }` test declaration map. */
export function coverRequirementsFromRecord(cover: unknown, fail: (message: string) => never, field = "cover"): CoverRequirement[] {
  if (typeof cover !== "object" || cover === null || Array.isArray(cover)) {
    fail(`'${field}' must be an object mapping labels to minimum percentages`);
  }
  return validateCover(
    Object.entries(cover as Record<string, unknown>).map(([label, minPercent]) => ({ label, minPercent })),
    fail,
    field,
  );
}

function labelsFromValue(value: unknown, fail: (message: string) => never, field: string, fromWire: boolean): CollectLabel[] {
  if (!Array.isArray(value)) fail(`'${field}' must be an array`);
  if (value.length > MAX_COLLECT_LABELS) fail(`'${field}' must have at most 64 labels`);
  const out: CollectLabel[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i++) {
    const at = `${field}[${i}]`;
    const item = value[i];
    if (typeof item !== "object" || item === null || Array.isArray(item)) fail(`'${at}' must be an object`);
    const o = item as Record<string, unknown>;
    for (const k of Object.keys(o)) if (k !== "tag" && k !== "category") fail(`'${at}' unknown field '${k}'`);
    if (!("tag" in o)) fail(`'${at}' missing field 'tag'`);
    const tag = o["tag"];
    if (typeof tag !== "string" || tag.length === 0 || Buffer.byteLength(tag, "utf8") > MAX_COLLECT_TAG_BYTES) {
      fail(`'${at}.tag' must be a non-empty string up to 1024 bytes`);
    }
    let category: string | undefined;
    if ("category" in o) {
      const cat = o["category"];
      if (typeof cat !== "string" || cat.length === 0 || Buffer.byteLength(cat, "utf8") > MAX_COLLECT_CATEGORY_BYTES) {
        fail(`'${at}.category' must be a non-empty string up to 256 bytes`);
      }
      if (fromWire && cat === "events") fail(`'${at}.category' must omit "events"`);
      if (cat !== "events") category = cat;
    }
    const key = JSON.stringify([category ?? "events", tag]);
    if (seen.has(key)) fail(`'${at}' is given twice`);
    seen.add(key);
    out.push(category === undefined ? { tag } : { tag, category });
  }
  return out;
}

function labelsToJson(labels: readonly CollectLabel[]): Record<string, unknown>[] {
  return labelsFromValue(
    labels,
    (message) => {
      throw new ProtocolError(message);
    },
    "labels",
    false,
  ).map((label) => (label.category === undefined ? { tag: label.tag } : { tag: label.tag, category: label.category }));
}

/** A test's metadata as `describe` sends it. */
export function testInfoToJson(info: TestInfo): Record<string, unknown> {
  const out: Record<string, unknown> = { id: checkNonEmpty(info.id, "id") };
  if (info.description !== undefined) out["description"] = checkString(info.description, "description");
  if (info.maxSteps !== undefined) out["maxSteps"] = checkInt(info.maxSteps, "maxSteps", 1, MAX_U32);
  if (info.bug !== undefined) out["bug"] = checkNonEmpty(info.bug, "bug");
  if (info.services !== undefined) {
    for (const name of info.services) checkNonEmpty(name, "services");
    out["services"] = [...info.services];
  }
  out["hosts"] = checkHosts(info.hosts);
  if (info.concurrency !== undefined) out["concurrency"] = checkInt(info.concurrency, "concurrency", 2, MAX_U32);
  if (info.allowPending !== undefined) out["allowPending"] = checkBoolean(info.allowPending, "allowPending");
  if (info.processes !== undefined) out["processes"] = checkInt(info.processes, "processes", 1, MAX_U32);
  if (info.cover !== undefined) {
    const cover = validateCover(info.cover, (message) => {
      throw new ProtocolError(message);
    });
    if (cover.length > 0) out["cover"] = cover.map(({ label, minPercent }) => ({ label, minPercent }));
  }
  return out;
}

function checkHosts(hosts: readonly string[]): string[] {
  if (hosts.length === 0) throw new ProtocolError("field 'hosts' must not be empty");
  const seen = new Set<string>();
  for (const host of hosts) {
    checkNonEmpty(host, "hosts");
    if (seen.has(host)) throw new ProtocolError(`field 'hosts' names '${host}' twice`);
    seen.add(host);
  }
  return [...hosts];
}

/** One command as a reply or a driver's act result carries it. */
function commandToJson(command: Command): Record<string, unknown> {
  const keys = Object.keys(command);
  if (keys.length !== 1) throw new ProtocolError("a command is one of 'send', 'serviceReply' or 'env'");
  if ("send" in command) {
    const send = command.send;
    return {
      send: {
        host: checkNonEmpty(send.host, "send.host"),
        action: send.action === undefined ? null : send.action,
        id: checkNonEmpty(send.id, "send.id"),
      },
    };
  }
  if ("serviceReply" in command) {
    const reply = command.serviceReply;
    return {
      serviceReply: {
        service: checkNonEmpty(reply.service, "serviceReply.service"),
        call: checkNonEmpty(reply.call, "serviceReply.call"),
        part: reply.part === undefined ? null : reply.part,
      },
    };
  }
  const env = command.env;
  if (typeof env !== "object" || env === null || Array.isArray(env)) {
    throw new ProtocolError("field 'env' must be an object");
  }
  if (typeof env.kind !== "string" || env.kind.length === 0) throw new ProtocolError("field 'env.kind' must not be empty");
  return { env: { ...env } };
}

function commandsToJson(commands: readonly Command[], field: string): Record<string, unknown>[] {
  const ids = new Set<string>();
  return commands.map((command, i) => {
    const json = commandToJson(command);
    if ("send" in command) {
      if (ids.has(command.send.id)) throw new ProtocolError(`field '${field}[${i}].send.id' is given twice: ${command.send.id}`);
      ids.add(command.send.id);
    }
    return json;
  });
}

/** One choice as `choices` sends it. */
export function choiceToJson(choice: ChoiceWire): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (choice.weight !== undefined) out["weight"] = checkInt(choice.weight, "weight", 1, MAX_WEIGHT);
  if ("action" in choice) {
    out["action"] = choice.action === undefined ? null : choice.action;
    return out;
  }
  out["name"] = checkNonEmpty(choice.name, "name");
  if (typeof choice.gen !== "object" || choice.gen === null || Array.isArray(choice.gen)) {
    throw new ProtocolError("field 'gen' must be an object");
  }
  out["gen"] = choice.gen;
  return out;
}

/** A failure as an `assert` error carries it. */
export function failureToJson(failure: FailureWire): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (failure.name !== undefined) out["name"] = checkNonEmpty(failure.name, "name");
  out["message"] = checkString(failure.message, "message");
  if (failure.expected !== undefined) out["expected"] = failure.expected;
  if (failure.observed !== undefined) out["observed"] = failure.observed;
  if (failure.pattern !== undefined) out["pattern"] = failure.pattern;
  if (failure.knownBug !== undefined) {
    if (failure.knownBug !== true) throw new ProtocolError("field 'knownBug' must be true when present");
    out["knownBug"] = true;
  }
  if (failure.issue !== undefined) out["issue"] = checkNonEmpty(failure.issue, "issue");
  return out;
}

/** One open call as `choices` and `check` send them. */
export function openCallToJson(call: OpenCall): Record<string, unknown> {
  if (call.body === undefined) throw new ProtocolError("field 'body' must be present (null when empty)");
  const headers = checkHeaders(call.headers);
  checkHeaderNames(headers, "headers");
  return {
    id: checkNonEmpty(call.id, "id"),
    service: checkNonEmpty(call.service, "service"),
    method: checkNonEmpty(call.method, "method"),
    path: checkNonEmpty(call.path, "path"),
    headers,
    body: call.body,
    started: checkBoolean(call.started, "started"),
  };
}

function checkHeaderNames(headers: Record<string, HeaderValue>, field: string): void {
  for (const name of Object.keys(headers)) {
    if (name.length === 0) throw new ProtocolError(`field '${field}' has an empty header name`);
  }
}

function encodeCalls(calls: readonly OpenCall[], field: string): Record<string, unknown>[] {
  const seen = new Set<string>();
  return calls.map((call, i) => {
    if (seen.has(call.id)) throw new ProtocolError(`field '${field}[${i}].id' is given twice: ${call.id}`);
    seen.add(call.id);
    return openCallToJson(call);
  });
}

function checkBoolean(v: unknown, field: string): boolean {
  if (typeof v !== "boolean") throw new ProtocolError(`field '${field}' must be a boolean`);
  return v;
}

/** A history entry as a reply or a driver world sends it. */
export function eventToJson(event: SystemEvent): Record<string, unknown> {
  const out: Record<string, unknown> = { node: event.node, name: event.name, tNs: u64(event.tNs, "tNs") };
  if (event.data !== undefined) out["data"] = event.data;
  return out;
}

/** A reply error as the wire carries it. */
export function errorToJson(error: SystemError): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: error.kind, message: checkString(error.message, "message") };
  if (error.stack !== undefined) out["stack"] = checkString(error.stack, "stack");
  if (error.phase !== undefined) out["phase"] = checkString(error.phase, "phase");
  if (error.kind === "assert" && error.failure === undefined) {
    throw new ProtocolError("an 'assert' error needs 'failure'");
  }
  if (error.kind !== "assert" && error.failure !== undefined) {
    throw new ProtocolError("'failure' comes only with an 'assert' error");
  }
  if (error.failure !== undefined) out["failure"] = failureToJson(error.failure);
  return out;
}

/** A message's kind-specific payload as a JSON object (app values pass through untouched). */
function payloadToJson(m: MessagePayload): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: m.kind };
  switch (m.kind) {
    case "request":
      Object.assign(out, { method: m.method, url: m.url, headers: checkHeaders(m.headers), body: m.body });
      if (m.cf !== undefined) {
        if (m.cf !== true) throw new ProtocolError("field 'cf' must be true when present");
        out["cf"] = true;
      }
      break;
    case "response":
      Object.assign(out, { status: checkInt(m.status, "status", 100, 599), headers: checkHeaders(m.headers) });
      if ("stream" in m) out["stream"] = true;
      else out["body"] = m.body;
      break;
    case "chunk":
    case "ws-message":
      out["body"] = m.body;
      break;
    case "end":
      break;
    case "reset":
      out["reason"] = m.reason;
      break;
    case "ws-open":
      Object.assign(out, { url: m.url, protocols: [...m.protocols] });
      if (m.cf !== undefined) {
        if (m.cf !== true) throw new ProtocolError("field 'cf' must be true when present");
        out["cf"] = true;
      }
      break;
    case "ws-accept":
      out["protocol"] = m.protocol;
      break;
    case "ws-close":
      Object.assign(out, { code: checkInt(m.code, "code", 0, 65535), reason: m.reason });
      break;
    case "call":
      Object.assign(out, { target: m.target, method: m.method, args: [...m.args] });
      break;
    case "call-return":
      if ("error" in m) out["error"] = m.error;
      else out["result"] = m.result === undefined ? null : m.result;
      break;
    case "enqueue":
      Object.assign(out, { queue: m.queue, body: m.body });
      break;
  }
  return out;
}

/** A message as a JSON object (app values such as `call` args pass through untouched). */
export function messageToJson(m: Message | WireMessage): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if ("seq" in m) out["seq"] = u64(m.seq, "seq");
  out["conn"] = m.conn;
  out["from"] = m.from;
  out["to"] = m.to;
  Object.assign(out, payloadToJson(m));
  return out;
}

/** One delivery as a driver world carries it. */
function deliveryToJson(d: Delivery): Record<string, unknown> {
  if (d.payload.kind !== d.kind) {
    throw new ProtocolError(`a delivery's payload kind '${d.payload.kind}' does not match its kind '${d.kind}'`);
  }
  return {
    from: checkNonEmpty(d.from, "from"),
    to: checkNonEmpty(d.to, "to"),
    label: checkNonEmpty(d.label, "label"),
    conn: checkNonEmpty(d.conn, "conn"),
    kind: d.kind,
    tNs: u64(d.tNs, "tNs"),
    payload: payloadToJson(d.payload),
  };
}

function requestToJson(id: number, r: SystemRequest): Record<string, unknown> {
  const head = { v: SYSTEM_PROTOCOL_VERSION, id, op: r.op };
  switch (r.op) {
    case "describe":
      return head;
    case "open":
      return {
        ...head,
        seed: u64(r.seed, "seed"),
        nowNs: u64(r.nowNs, "nowNs"),
        nodes: [...r.nodes],
        urls: { ...r.urls },
        dataDir: r.dataDir,
        ...(r.sharedDir === undefined ? {} : { sharedDir: r.sharedDir }),
        ...(r.recordDir === undefined ? {} : { recordDir: r.recordDir }),
        ...(r.test === undefined ? {} : { test: checkNonEmpty(r.test, "test") }),
        bug: r.bug,
        restart: r.restart,
      };
    case "act":
      return { ...head, node: r.node, nowNs: u64(r.nowNs, "nowNs"), action: r.action === undefined ? null : r.action, schedules: encodeSchedules(r.schedules) };
    case "choices":
      return { ...head, nowNs: u64(r.nowNs, "nowNs"), calls: encodeCalls(r.calls, "calls") };
    case "turn":
      return {
        ...head,
        node: r.node,
        nowNs: u64(r.nowNs, "nowNs"),
        ...("deliver" in r ? { deliver: messageToJson(r.deliver) } : { timers: true }),
        schedules: encodeSchedules(r.schedules),
      };
    case "settle":
    case "evict":
      return { ...head, node: r.node, nowNs: u64(r.nowNs, "nowNs") };
    case "check":
      return { ...head, nowNs: u64(r.nowNs, "nowNs"), calls: encodeCalls(r.calls, "calls") };
    case "reply":
      return { ...head, node: r.node, nowNs: u64(r.nowNs, "nowNs"), calls: encodeCalls(r.calls, "calls") };
    case "close":
      return head;
  }
}

/** Encodes a request as one line. */
export function encodeSystemRequest(id: number, request: SystemRequest): string {
  return unicodeOnly(appJson(requestToJson(id, request))) + "\n";
}

function timer(n: bigint | null, field: string): string | null {
  return n === null ? null : u64(n, field);
}

/** A schedule log as Rust's `ScheduleLog` serializes it: `decisions`, `labels` when any, `forced`. */
function logToJson(log: ScheduleLog): Record<string, unknown> {
  const out: Record<string, unknown> = {
    decisions: log.decisions.map((d) => {
      if (!Number.isInteger(d.pick) || d.pick < 0 || d.pick >= d.runnable.length) {
        throw new ProtocolError(`a decision's pick ${d.pick} is outside its ${d.runnable.length} candidates`);
      }
      return { pick: d.pick, runnable: [...d.runnable] };
    }),
  };
  if (log.labels !== undefined && Object.keys(log.labels).length > 0) out["labels"] = { ...log.labels };
  out["forced"] = checkInt(log.forced ?? 0, "forced", 0, Number.MAX_SAFE_INTEGER);
  return out;
}

/** Encodes a reply as one line. */
export function encodeSystemReply(reply: SystemReply): string {
  const out: Record<string, unknown> = { v: SYSTEM_PROTOCOL_VERSION, id: reply.id, ok: reply.ok };
  let encodedLabels: Record<string, unknown>[] | undefined;
  if (reply.ok) {
    if (reply.labels !== undefined) {
      const labels = labelsToJson(reply.labels);
      if (labels.length > 0) encodedLabels = labels;
    }
    if ("result" in reply) out["result"] = reply.result === undefined ? null : reply.result;
    if ("pending" in reply) out["pending"] = true;
  } else {
    if ((reply as { readonly labels?: unknown }).labels !== undefined) {
      throw new ProtocolError("'labels' comes only on a successful reply");
    }
    out["error"] = errorToJson(reply.error);
  }
  out["idle"] = true;
  out["out"] = reply.out.map(messageToJson);
  out["nextTimerNs"] = timer(reply.nextTimerNs, "nextTimerNs");
  out["timers"] = Object.fromEntries(Object.entries(reply.timers).map(([k, v]) => [k, timer(v, "timers." + k)]));
  out["events"] = reply.events.map(eventToJson);
  out["done"] = reply.done.map((d) =>
    "error" in d
      ? { id: d.id, error: d.error, ...(d.stack === undefined ? {} : { stack: d.stack }) }
      : { id: d.id, result: d.result === undefined ? null : d.result },
  );
  const decisions: Record<string, unknown> = {
    platform: logToJson(reply.decisions.platform),
    runtime: logToJson(reply.decisions.runtime),
  };
  // After runtime, and only when it made one: an empty db log stays off the wire.
  if (reply.decisions.db !== undefined && !emptyDecisions(reply.decisions.db)) decisions["db"] = logToJson(reply.decisions.db);
  out["decisions"] = decisions;
  out["nodes"] = reply.nodes.map((n) => ({ name: n.name }));
  if (reply.commands !== undefined && reply.commands.length > 0) out["commands"] = commandsToJson(reply.commands, "commands");
  if (reply.nowNs !== undefined) out["nowNs"] = u64(reply.nowNs, "nowNs");
  if (reply.state !== undefined) out["state"] = reply.state;
  if (encodedLabels !== undefined) out["labels"] = encodedLabels;
  return unicodeOnly(appJson(out)) + "\n";
}

// ---------------------------------------------------------------------------------------------
// Decoding

type Obj = Record<string, unknown>;

class Reader {
  readonly id: number | undefined;
  readonly where: string;

  constructor(
    id: number | undefined,
    where: string,
  ) {
    this.id = id;
    this.where = where;
  }

  fail(message: string): never {
    throw new ProtocolError(this.where + ": " + message, this.id);
  }

  obj(value: unknown, field: string): Obj {
    if (typeof value !== "object" || value === null || Array.isArray(value)) this.fail("'" + field + "' must be an object");
    return value as Obj;
  }

  keys(o: Obj, allowed: readonly string[]): void {
    for (const k of Object.keys(o)) if (!allowed.includes(k)) this.fail("unknown field '" + k + "'");
  }

  has(o: Obj, field: string): unknown {
    if (!(field in o)) this.fail("missing field '" + field + "'");
    return o[field];
  }

  str(o: Obj, field: string): string {
    const v = this.has(o, field);
    if (typeof v !== "string") this.fail("'" + field + "' must be a string");
    return v;
  }

  nonEmpty(o: Obj, field: string): string {
    const v = this.str(o, field);
    if (v.length === 0) this.fail("'" + field + "' must not be empty");
    return v;
  }

  strOrNull(o: Obj, field: string): string | null {
    const v = this.has(o, field);
    if (v !== null && typeof v !== "string") this.fail("'" + field + "' must be a string or null");
    return v;
  }

  bool(o: Obj, field: string): boolean {
    const v = this.has(o, field);
    if (typeof v !== "boolean") this.fail("'" + field + "' must be a boolean");
    return v;
  }

  int(o: Obj, field: string, min: number, max = Number.MAX_SAFE_INTEGER): number {
    const v = this.has(o, field);
    if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
      this.fail("'" + field + "' must be an integer in " + min + ".." + max);
    }
    return v;
  }

  u64Value(v: unknown, field: string): bigint {
    if (typeof v !== "string" || !/^(0|[1-9][0-9]*)$/.test(v)) this.fail("'" + field + "' must be a decimal u64 string");
    const n = BigInt(v);
    if (n > U64_MAX) this.fail("'" + field + "' must fit in 64 bits");
    return n;
  }

  u64(o: Obj, field: string): bigint {
    return this.u64Value(this.has(o, field), field);
  }

  u64OrNull(o: Obj, field: string): bigint | null {
    const v = this.has(o, field);
    return v === null ? null : this.u64Value(v, field);
  }

  strings(o: Obj, field: string): string[] {
    const v = this.has(o, field);
    if (!Array.isArray(v) || !v.every((s) => typeof s === "string")) this.fail("'" + field + "' must be an array of strings");
    return [...(v as string[])];
  }

  stringMap(o: Obj, field: string): Record<string, string> {
    const m = this.obj(this.has(o, field), field);
    for (const [k, v] of Object.entries(m)) if (typeof v !== "string") this.fail("'" + field + "." + k + "' must be a string");
    return { ...(m as Record<string, string>) };
  }

  headers(o: Obj, field: string): Record<string, HeaderValue> {
    const m = this.obj(this.has(o, field), field);
    const out: Record<string, HeaderValue> = {};
    for (const [k, v] of Object.entries(m)) {
      if (!isHeaderValue(v)) this.fail("'" + field + "." + k + "' " + HEADER_VALUE);
      out[k] = typeof v === "string" ? v : [...v];
    }
    return out;
  }

  array(o: Obj, field: string): unknown[] {
    const v = this.has(o, field);
    if (!Array.isArray(v)) this.fail("'" + field + "' must be an array");
    return v;
  }

  body(value: unknown, field: string): Body {
    const b = this.obj(value, field);
    const keys = Object.keys(b);
    if (keys.length !== 1 || (keys[0] !== "text" && keys[0] !== "bytes")) {
      this.fail("'" + field + "' must be { text } or { bytes }");
    }
    if ("text" in b) return { text: this.str(b, "text") };
    const bytes = this.str(b, "bytes");
    if (bytes.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(bytes)) this.fail("'" + field + ".bytes' must be base64");
    return { bytes };
  }
}

const MESSAGE_COMMON = ["seq", "conn", "from", "to", "kind"] as const;
const MESSAGE_FIELDS: Record<MessageKind, readonly string[]> = {
  request: ["method", "url", "headers", "body", "cf"],
  response: ["status", "headers", "body", "stream"],
  chunk: ["body"],
  end: [],
  reset: ["reason"],
  "ws-open": ["url", "protocols", "cf"],
  "ws-accept": ["protocol"],
  "ws-message": ["body"],
  "ws-close": ["code", "reason"],
  call: ["target", "method", "args"],
  "call-return": ["result", "error"],
  enqueue: ["queue", "body"],
};

function readPayload(r: Reader, o: Obj, kind: MessageKind): MessagePayload {
  switch (kind) {
    case "request": {
      const raw = r.has(o, "body");
      const cf = "cf" in o ? o["cf"] : undefined;
      if (cf !== undefined && cf !== true) r.fail("'cf' must be true when present");
      return {
        kind,
        method: r.nonEmpty(o, "method"),
        url: r.nonEmpty(o, "url"),
        headers: r.headers(o, "headers"),
        body: raw === null ? null : r.body(raw, "body"),
        ...(cf === true ? { cf: true as const } : {}),
      };
    }
    case "response": {
      const status = r.int(o, "status", 100, 599);
      const headers = r.headers(o, "headers");
      if ("stream" in o) {
        if (o["stream"] !== true) r.fail("'stream' must be true when present");
        if ("body" in o) r.fail("a response has 'body' or 'stream', not both");
        return { kind, status, headers, stream: true };
      }
      return { kind, status, headers, body: r.body(r.has(o, "body"), "body") };
    }
    case "chunk":
    case "ws-message":
      return { kind, body: r.body(r.has(o, "body"), "body") };
    case "end":
      return { kind };
    case "reset":
      return { kind, reason: r.str(o, "reason") };
    case "ws-open": {
      const cf = "cf" in o ? o["cf"] : undefined;
      if (cf !== undefined && cf !== true) r.fail("'cf' must be true when present");
      return { kind, url: r.nonEmpty(o, "url"), protocols: r.strings(o, "protocols"), ...(cf === true ? { cf: true as const } : {}) };
    }
    case "ws-accept":
      return { kind, protocol: r.strOrNull(o, "protocol") };
    case "ws-close":
      return { kind, code: r.int(o, "code", 0, 65535), reason: r.str(o, "reason") };
    case "call":
      return { kind, target: r.nonEmpty(o, "target"), method: r.nonEmpty(o, "method"), args: r.array(o, "args") };
    case "call-return": {
      const hasResult = "result" in o;
      const hasError = "error" in o;
      if (hasResult === hasError) r.fail("a call-return has exactly one of 'result' or 'error'");
      return hasError ? { kind, error: r.str(o, "error") } : { kind, result: o["result"] };
    }
    case "enqueue":
      return { kind, queue: r.nonEmpty(o, "queue"), body: r.body(r.has(o, "body"), "body") };
  }
}

function readMessage(r: Reader, value: unknown, withSeq: boolean): Message | WireMessage {
  const o = r.obj(value, "message");
  const kind = r.str(o, "kind");
  if (!(MESSAGE_KINDS as readonly string[]).includes(kind)) r.fail("unknown message kind '" + kind + "'");
  const k = kind as MessageKind;
  r.keys(o, [...MESSAGE_COMMON, ...MESSAGE_FIELDS[k]]);
  const common = { conn: r.nonEmpty(o, "conn"), from: r.nonEmpty(o, "from"), to: r.nonEmpty(o, "to") };
  const payload = readPayload(r, o, k);
  if (withSeq) return { seq: r.u64(o, "seq"), ...common, ...payload } as WireMessage;
  if ("seq" in o) r.fail("a sent message has no 'seq': tear numbers it");
  return { ...common, ...payload } as Message;
}

/** Decodes a message a node sent (no `seq`). */
export function decodeMessage(value: unknown): Message {
  return readMessage(new Reader(undefined, "message"), value, false) as Message;
}

/** Decodes a message the switch delivers (with its `seq`). */
export function decodeWireMessage(value: unknown): WireMessage {
  return readMessage(new Reader(undefined, "message"), value, true) as WireMessage;
}

/** Decodes one test's metadata, strictly. */
export function decodeTestInfo(value: unknown): TestInfo {
  const r = new Reader(undefined, "test");
  return readTestInfo(r, value, "test");
}

function readTestInfo(r: Reader, value: unknown, field: string): TestInfo {
  const o = r.obj(value, field);
  r.keys(o, ["id", "description", "maxSteps", "bug", "services", "hosts", "concurrency", "allowPending", "processes", "cover"]);
  const info: {
    id: string;
    description?: string;
    maxSteps?: number;
    bug?: string;
    services?: string[];
    hosts: string[];
    concurrency?: number;
    allowPending?: boolean;
    processes?: number;
    cover?: CoverRequirement[];
  } = { id: r.nonEmpty(o, "id"), hosts: r.strings(o, "hosts") };
  if ("description" in o) info.description = r.str(o, "description");
  if ("maxSteps" in o) info.maxSteps = r.int(o, "maxSteps", 1, MAX_U32);
  if ("bug" in o) info.bug = r.nonEmpty(o, "bug");
  if ("services" in o) {
    const services = r.strings(o, "services");
    for (const name of services) if (name.length === 0) r.fail("'services' names an empty service");
    info.services = services;
  }
  if (info.hosts.length === 0) r.fail("'hosts' must not be empty");
  const seen = new Set<string>();
  for (const host of info.hosts) {
    if (host.length === 0) r.fail("'hosts' names an empty host");
    if (seen.has(host)) r.fail("'hosts' names '" + host + "' twice");
    seen.add(host);
  }
  if ("concurrency" in o) info.concurrency = r.int(o, "concurrency", 2, MAX_U32);
  if ("allowPending" in o) info.allowPending = r.bool(o, "allowPending");
  if ("processes" in o) info.processes = r.int(o, "processes", 1, MAX_U32);
  if ("cover" in o) info.cover = validateCover(o["cover"], (message) => r.fail(message));
  return info;
}

/** Decodes one choice, strictly. */
export function decodeChoice(value: unknown): ChoiceWire {
  const r = new Reader(undefined, "choice");
  return readChoice(r, value, "choice");
}

function readChoice(r: Reader, value: unknown, field: string): ChoiceWire {
  const o = r.obj(value, field);
  const weight = "weight" in o ? r.int(o, "weight", 1, MAX_WEIGHT) : undefined;
  const hasGen = "name" in o || "gen" in o;
  const hasAction = "action" in o;
  if (hasGen && hasAction) r.fail("a choice has 'action' or 'name' and 'gen', not both");
  if (hasGen) {
    r.keys(o, ["weight", "name", "gen"]);
    const name = r.nonEmpty(o, "name");
    const gen = r.has(o, "gen");
    if (typeof gen !== "object" || gen === null || Array.isArray(gen)) r.fail("'gen' must be an object");
    return weight === undefined ? { name, gen } : { weight, name, gen };
  }
  if (!hasAction) r.fail("a choice needs 'action', or 'name' and 'gen'");
  r.keys(o, ["weight", "action"]);
  return weight === undefined ? { action: o["action"] } : { weight, action: o["action"] };
}

function readFailure(r: Reader, value: unknown, field: string): FailureWire {
  const o = r.obj(value, field);
  r.keys(o, ["name", "message", "expected", "observed", "pattern", "knownBug", "issue"]);
  const out: {
    name?: string;
    message: string;
    expected?: unknown;
    observed?: unknown;
    pattern?: unknown;
    knownBug?: true;
    issue?: string;
  } = { message: r.str(o, "message") };
  if ("name" in o) out.name = r.nonEmpty(o, "name");
  if ("expected" in o) out.expected = o["expected"];
  if ("observed" in o) out.observed = o["observed"];
  if ("pattern" in o) out.pattern = o["pattern"];
  if ("knownBug" in o) {
    if (o["knownBug"] !== true) r.fail("'knownBug' must be true when present");
    out.knownBug = true;
  }
  if ("issue" in o) out.issue = r.nonEmpty(o, "issue");
  return out;
}

function readError(r: Reader, value: unknown, field: string): SystemError {
  const o = r.obj(value, field);
  r.keys(o, ["kind", "message", "stack", "phase", "failure"]);
  const kind = r.str(o, "kind");
  if (!(SYSTEM_ERROR_KINDS as readonly string[]).includes(kind)) r.fail("unknown error kind '" + kind + "'");
  const failure = "failure" in o ? readFailure(r, o["failure"], field + ".failure") : undefined;
  if (kind === "assert" && failure === undefined) r.fail("an 'assert' error needs 'failure'");
  if (kind !== "assert" && failure !== undefined) r.fail("'failure' comes only with an 'assert' error");
  return {
    kind: kind as SystemErrorKind,
    message: r.str(o, "message"),
    ...("stack" in o ? { stack: r.str(o, "stack") } : {}),
    ...("phase" in o ? { phase: r.nonEmpty(o, "phase") } : {}),
    ...(failure === undefined ? {} : { failure }),
  };
}

function readOpenCall(r: Reader, value: unknown, field: string): OpenCall {
  const o = r.obj(value, field);
  r.keys(o, ["id", "service", "method", "path", "headers", "body", "started"]);
  const headers = r.headers(o, "headers");
  for (const name of Object.keys(headers)) if (name.length === 0) r.fail("an open call's header name must not be empty");
  return {
    id: r.nonEmpty(o, "id"),
    service: r.nonEmpty(o, "service"),
    method: r.nonEmpty(o, "method"),
    path: r.nonEmpty(o, "path"),
    headers,
    body: r.has(o, "body"),
    started: r.bool(o, "started"),
  };
}

function readCalls(r: Reader, o: Obj, at: string): OpenCall[] {
  const calls = r.array(o, "calls").map((c, i) => readOpenCall(r, c, at + "[" + i + "]"));
  const seen = new Set<string>();
  for (const call of calls) {
    if (seen.has(call.id)) r.fail("'" + at + "' has open call id '" + call.id + "' twice");
    seen.add(call.id);
  }
  return calls;
}

function readCommand(r: Reader, value: unknown, field: string): Command {
  const o = r.obj(value, field);
  const keys = Object.keys(o);
  if (keys.length !== 1) r.fail("a command is exactly one of 'send', 'serviceReply' or 'env'");
  const key = keys[0]!;
  switch (key) {
    case "send": {
      const send = r.obj(r.has(o, "send"), field + ".send");
      r.keys(send, ["host", "action", "id"]);
      return { send: { host: r.nonEmpty(send, "host"), action: r.has(send, "action"), id: r.nonEmpty(send, "id") } };
    }
    case "serviceReply": {
      const reply = r.obj(r.has(o, "serviceReply"), field + ".serviceReply");
      r.keys(reply, ["service", "call", "part"]);
      return {
        serviceReply: {
          service: r.nonEmpty(reply, "service"),
          call: r.nonEmpty(reply, "call"),
          part: r.has(reply, "part"),
        },
      };
    }
    case "env": {
      const env = r.obj(r.has(o, "env"), field + ".env");
      if (!("kind" in env)) r.fail("missing field '" + field + ".env.kind'");
      if (typeof env["kind"] !== "string") r.fail("'" + field + ".env.kind' must be a string");
      if (env["kind"].length === 0) r.fail("'" + field + ".env.kind' must not be empty");
      return { env: env as unknown as EnvAction };
    }
    default:
      return r.fail("unknown command '" + key + "'");
  }
}

function readCommands(r: Reader, o: Obj, field: string): Command[] {
  const commands = r.array(o, field).map((c, i) => readCommand(r, c, field + "[" + i + "]"));
  const ids = new Set<string>();
  for (const command of commands) {
    if ("send" in command) {
      if (ids.has(command.send.id)) r.fail("'" + field + "' has send id '" + command.send.id + "' twice");
      ids.add(command.send.id);
    }
  }
  return commands;
}

function readEvent(r: Reader, value: unknown, field: string): SystemEvent {
  const o = r.obj(value, field);
  r.keys(o, ["node", "name", "tNs", "data"]);
  const base = { node: r.nonEmpty(o, "node"), name: r.nonEmpty(o, "name"), tNs: r.u64(o, "tNs") };
  return "data" in o ? { ...base, data: o["data"] } : base;
}

function readSchedules(r: Reader, o: Obj): StepSchedules {
  const s = r.obj(r.has(o, "schedules"), "schedules");
  r.keys(s, ["platform", "runtime", "db"]);
  const out: { platform?: Schedule; runtime?: Schedule; db?: Schedule } = {};
  for (const stream of ["platform", "runtime", "db"] as const) {
    if (stream in s) out[stream] = readSchedule(r, s[stream], "schedules." + stream);
  }
  return out;
}

/**
 * One stream's schedule, strictly: `{ strategy: "random" | "pct", seed, depth?, points?, calls? }`
 * with `seed` a decimal u64 string, or `{ replay: [{ at, pick, among?, nth? }], calls? }`.
 */
function readSchedule(r: Reader, value: unknown, field: string): Schedule {
  if (value === null) r.fail("'" + field + "' must be a schedule object");
  const s = r.obj(value, field);
  const count = (key: string, min: number, max = Number.MAX_SAFE_INTEGER): number | undefined =>
    key in s ? r.int(s, key, min, max) : undefined;
  if ("replay" in s) {
    r.keys(s, ["replay", "calls"]);
    const replay = r.array(s, "replay").map((d, i): ReplayDecision => {
      const e = r.obj(d, field + ".replay[" + i + "]");
      r.keys(e, ["at", "pick", "among", "nth"]);
      const out: ReplayDecision = { at: r.int(e, "at", 0), pick: r.int(e, "pick", 0) };
      if ("among" in e) out.among = r.strings(e, "among");
      if ("nth" in e) out.nth = r.int(e, "nth", 1);
      return out;
    });
    const calls = count("calls", 1);
    return calls === undefined ? { replay } : { replay, calls };
  }
  r.keys(s, ["strategy", "seed", "depth", "points", "calls"]);
  const strategy = r.str(s, "strategy");
  if (strategy !== "random" && strategy !== "pct") r.fail("'" + field + ".strategy' must be \"random\" or \"pct\"");
  const out: Schedule = { strategy, seed: r.u64(s, "seed") };
  const depth = count("depth", 1, MAX_PCT_DEPTH);
  if (depth !== undefined) out["depth"] = depth;
  for (const key of ["points", "calls"] as const) {
    const v = count(key, 1);
    if (v !== undefined) out[key] = v;
  }
  return out;
}

const MAX_JSON_DEPTH = 64;
const STRICT_U32_PATHS = new Set(["$.v", "$.chunk.seq", "$.chunk.total"]);

class JsonSyntaxError extends Error {}

function jsonDepth(text: string): number {
  let inString = false;
  let escaped = false;
  let depth = 0;
  let maxDepth = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
    } else if (c === 0x22) {
      inString = true;
    } else if (c === 0x7b || c === 0x5b) {
      depth += 1;
      if (depth > maxDepth) maxDepth = depth;
    } else if (c === 0x7d || c === 0x5d) {
      depth = depth > 0 ? depth - 1 : 0;
    }
  }
  return maxDepth;
}

function checkFrameDepth(text: string): void {
  if (jsonDepth(text) > MAX_JSON_DEPTH) {
    throw new ProtocolError(`frame too deep: nesting exceeds limit ${MAX_JSON_DEPTH}`);
  }
}

class StrictJsonScanner {
  private readonly text: string;
  private pos = 0;

  constructor(text: string) {
    this.text = text;
  }

  private syntax(message: string): never {
    throw new JsonSyntaxError(message);
  }

  private strict(message: string): never {
    throw new ProtocolError(message);
  }

  private skipWhitespace(): void {
    while (this.pos < this.text.length) {
      const c = this.text.charCodeAt(this.pos);
      if (c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) break;
      this.pos += 1;
    }
  }

  private scanStringToken(): string {
    const start = this.pos;
    if (this.pos >= this.text.length || this.text.charCodeAt(this.pos) !== 0x22) {
      this.syntax("expected JSON string");
    }
    this.pos += 1;
    while (this.pos < this.text.length) {
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x22) {
        this.pos += 1;
        return this.text.slice(start, this.pos);
      }
      if (c === 0x5c) {
        this.pos += 1;
        if (this.pos >= this.text.length) this.syntax("unterminated JSON string escape");
        const esc = this.text.charCodeAt(this.pos);
        this.pos += 1;
        if (esc === 0x22 || esc === 0x5c || esc === 0x2f || esc === 0x62 || esc === 0x66 || esc === 0x6e || esc === 0x72 || esc === 0x74) {
          continue;
        }
        if (esc !== 0x75) this.syntax("invalid JSON string escape");
        for (let i = 0; i < 4; i++) {
          const h = this.pos < this.text.length ? this.text.charCodeAt(this.pos) : -1;
          const hex = (h >= 0x30 && h <= 0x39) || (h >= 0x61 && h <= 0x66) || (h >= 0x41 && h <= 0x46);
          if (!hex) this.syntax("invalid JSON unicode escape");
          this.pos += 1;
        }
        continue;
      }
      if (c < 0x20) this.syntax("unescaped control character in JSON string");
      this.pos += 1;
    }
    return this.syntax("unterminated JSON string");
  }

  private scanNumber(path: string): void {
    const start = this.pos;
    const text = this.text;
    const len = text.length;
    let negative = false;
    let allZero = true;
    if (text.charCodeAt(this.pos) === 0x2d) {
      negative = true;
      this.pos += 1;
    }
    const first = this.pos < len ? text.charCodeAt(this.pos) : -1;
    if (first === 0x30) {
      this.pos += 1;
      const next = this.pos < len ? text.charCodeAt(this.pos) : -1;
      if (next >= 0x30 && next <= 0x39) this.syntax("leading zero in JSON number");
    } else if (first >= 0x31 && first <= 0x39) {
      allZero = false;
      this.pos += 1;
      while (this.pos < len) {
        const c = text.charCodeAt(this.pos);
        if (c < 0x30 || c > 0x39) break;
        this.pos += 1;
      }
    } else {
      this.syntax("expected digit in JSON number");
    }
    if (this.pos < len && text.charCodeAt(this.pos) === 0x2e) {
      this.pos += 1;
      const fracStart = this.pos;
      while (this.pos < len) {
        const c = text.charCodeAt(this.pos);
        if (c < 0x30 || c > 0x39) break;
        if (c !== 0x30) allZero = false;
        this.pos += 1;
      }
      if (this.pos === fracStart) this.syntax("expected digit after decimal point");
    }
    if (this.pos < len) {
      const exp = text.charCodeAt(this.pos);
      if (exp === 0x65 || exp === 0x45) {
        this.pos += 1;
        if (this.pos < len) {
          const sign = text.charCodeAt(this.pos);
          if (sign === 0x2b || sign === 0x2d) this.pos += 1;
        }
        const expStart = this.pos;
        while (this.pos < len) {
          const c = text.charCodeAt(this.pos);
          if (c < 0x30 || c > 0x39) break;
          this.pos += 1;
        }
        if (this.pos === expStart) this.syntax("expected digit in exponent");
      }
    }
    const raw = text.slice(start, this.pos);
    if (negative && allZero) this.strict(`${path}: negative zero (-0) is not preserved across JSON`);
    const value = Number(raw);
    if (!Number.isFinite(value)) this.strict(`${path}: non-finite number is not valid protocol JSON`);
    if (Object.is(value, -0)) this.strict(`${path}: negative zero (-0) is not preserved across JSON`);
    if (STRICT_U32_PATHS.has(path)) {
      if (!/^(?:0|[1-9][0-9]*)$/.test(raw) || value > 0xffff_ffff) {
        this.strict(`${path}: expected a nonnegative integer number`);
      }
    }
  }

  private scanObject(path: string): void {
    this.pos += 1;
    this.skipWhitespace();
    if (this.pos < this.text.length && this.text.charCodeAt(this.pos) === 0x7d) {
      this.pos += 1;
      return;
    }
    const seen = new Set<string>();
    for (;;) {
      this.skipWhitespace();
      const rawKey = this.scanStringToken();
      let key: string;
      try {
        key = JSON.parse(rawKey) as string;
      } catch {
        return this.syntax("invalid JSON string");
      }
      const keyPath = path + "." + key;
      if (seen.has(key)) this.strict(`${keyPath}: duplicate JSON object key`);
      if (key === "__proto__") this.strict(`${keyPath}: '__proto__' key is forbidden in protocol values`);
      seen.add(key);
      this.skipWhitespace();
      if (this.pos >= this.text.length || this.text.charCodeAt(this.pos) !== 0x3a) {
        this.syntax("expected ':' in JSON object");
      }
      this.pos += 1;
      this.scanValue(keyPath);
      this.skipWhitespace();
      if (this.pos >= this.text.length) this.syntax("unterminated JSON object");
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x2c) {
        this.pos += 1;
        continue;
      }
      if (c === 0x7d) {
        this.pos += 1;
        return;
      }
      this.syntax("expected ',' or '}' in JSON object");
    }
  }

  private scanArray(path: string): void {
    this.pos += 1;
    this.skipWhitespace();
    if (this.pos < this.text.length && this.text.charCodeAt(this.pos) === 0x5d) {
      this.pos += 1;
      return;
    }
    let index = 0;
    for (;;) {
      this.scanValue(path + "[" + index + "]");
      index += 1;
      this.skipWhitespace();
      if (this.pos >= this.text.length) this.syntax("unterminated JSON array");
      const c = this.text.charCodeAt(this.pos);
      if (c === 0x2c) {
        this.pos += 1;
        continue;
      }
      if (c === 0x5d) {
        this.pos += 1;
        return;
      }
      this.syntax("expected ',' or ']' in JSON array");
    }
  }

  private scanValue(path: string): void {
    this.skipWhitespace();
    if (this.pos >= this.text.length) this.syntax("unexpected end of JSON value");
    const c = this.text.charCodeAt(this.pos);
    if (c === 0x7b) {
      this.scanObject(path);
      return;
    }
    if (c === 0x5b) {
      this.scanArray(path);
      return;
    }
    if (c === 0x22) {
      this.scanStringToken();
      return;
    }
    if (c === 0x2d || (c >= 0x30 && c <= 0x39)) {
      this.scanNumber(path);
      return;
    }
    if (c === 0x74 && this.text.startsWith("true", this.pos)) {
      this.pos += 4;
      return;
    }
    if (c === 0x66 && this.text.startsWith("false", this.pos)) {
      this.pos += 5;
      return;
    }
    if (c === 0x6e && this.text.startsWith("null", this.pos)) {
      this.pos += 4;
      return;
    }
    this.syntax("invalid JSON value");
  }

  scan(): void {
    this.skipWhitespace();
    this.scanValue("$");
    this.skipWhitespace();
    if (this.pos !== this.text.length) this.syntax("trailing characters after JSON value");
  }
}

function validateStrictJson(text: string): void {
  new StrictJsonScanner(text).scan();
}

function parseLine(line: string): Obj {
  checkFrameDepth(line);
  let parsed: unknown;
  try {
    validateStrictJson(line);
    parsed = JSON.parse(line);
  } catch (err) {
    if (err instanceof ProtocolError) throw err;
    throw new ProtocolError("invalid JSON: " + (err instanceof Error ? err.message : String(err)));
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ProtocolError("frame must be a JSON object");
  }
  return parsed as Obj;
}

function readId(o: Obj): number {
  const id = o["id"];
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0) throw new ProtocolError("missing or invalid id");
  return id;
}

function readVersion(o: Obj, id: number): void {
  if (o["v"] !== SYSTEM_PROTOCOL_VERSION) {
    throw new ProtocolError("unsupported protocol version: " + String(o["v"]) + " (expected " + SYSTEM_PROTOCOL_VERSION + ")", id);
  }
}

/** Decodes one request line. */
export function decodeSystemRequest(line: string): { id: number; request: SystemRequest } {
  const o = parseLine(line);
  const id = readId(o);
  readVersion(o, id);
  const op = o["op"];
  const r = new Reader(id, String(op) + " request");
  const head = ["v", "id", "op"];
  switch (op) {
    case "describe":
      r.keys(o, head);
      return { id, request: { op } };
    case "open": {
      r.keys(o, [...head, "test", "seed", "nowNs", "nodes", "urls", "dataDir", "sharedDir", "recordDir", "bug", "restart"]);
      const nodes = r.strings(o, "nodes");
      if (new Set(nodes).size !== nodes.length) r.fail("'nodes' has duplicates");
      return {
        id,
        request: {
          op,
          ...("test" in o ? { test: r.nonEmpty(o, "test") } : {}),
          seed: r.u64(o, "seed"),
          nowNs: r.u64(o, "nowNs"),
          nodes,
          urls: r.stringMap(o, "urls"),
          dataDir: r.str(o, "dataDir"),
          ...("sharedDir" in o ? { sharedDir: r.str(o, "sharedDir") } : {}),
          ...("recordDir" in o ? { recordDir: r.str(o, "recordDir") } : {}),
          bug: r.strOrNull(o, "bug"),
          restart: r.bool(o, "restart"),
        },
      };
    }
    case "act": {
      r.keys(o, [...head, "node", "nowNs", "action", "schedules"]);
      const action = r.has(o, "action");
      return { id, request: { op, node: r.nonEmpty(o, "node"), nowNs: r.u64(o, "nowNs"), action, schedules: readSchedules(r, o) } };
    }
    case "choices": {
      r.keys(o, [...head, "nowNs", "calls"]);
      return { id, request: { op, nowNs: r.u64(o, "nowNs"), calls: readCalls(r, o, "calls") } };
    }
    case "turn": {
      r.keys(o, [...head, "node", "nowNs", "deliver", "timers", "schedules"]);
      const node = r.nonEmpty(o, "node");
      const nowNs = r.u64(o, "nowNs");
      const schedules = readSchedules(r, o);
      if ("deliver" in o === "timers" in o) r.fail("a turn has exactly one of 'deliver' or 'timers'");
      if ("timers" in o) {
        if (o["timers"] !== true) r.fail("'timers' must be true");
        return { id, request: { op, node, nowNs, timers: true, schedules } };
      }
      const deliver = readMessage(r, o["deliver"], true) as WireMessage;
      if (deliver.to !== node) r.fail("delivered message is addressed to '" + deliver.to + "', not '" + node + "'");
      return { id, request: { op, node, nowNs, deliver, schedules } };
    }
    case "settle":
    case "evict":
      r.keys(o, [...head, "node", "nowNs"]);
      return { id, request: { op, node: r.nonEmpty(o, "node"), nowNs: r.u64(o, "nowNs") } };
    case "check":
      r.keys(o, [...head, "nowNs", "calls"]);
      return { id, request: { op, nowNs: r.u64(o, "nowNs"), calls: readCalls(r, o, "calls") } };
    case "reply":
      r.keys(o, [...head, "node", "nowNs", "calls"]);
      return { id, request: { op, node: r.nonEmpty(o, "node"), nowNs: r.u64(o, "nowNs"), calls: readCalls(r, o, "calls") } };
    case "close":
      r.keys(o, head);
      return { id, request: { op } };
    default:
      throw new ProtocolError("unknown op: " + String(op), id);
  }
}

function readLog(r: Reader, value: unknown, field: string): ScheduleLog {
  const o = r.obj(value, field);
  r.keys(o, ["decisions", "labels", "forced"]);
  const log: ScheduleLog = { decisions: readDecisions(r, r.has(o, "decisions"), field + ".decisions"), forced: r.int(o, "forced", 0) };
  if ("labels" in o) log.labels = r.stringMap(o, "labels");
  return log;
}

function readDecisions(r: Reader, value: unknown, field: string): ScheduleDecision[] {
  if (!Array.isArray(value)) r.fail("'" + field + "' must be an array");
  return value.map((d) => {
    const o = r.obj(d, field);
    r.keys(o, ["pick", "runnable"]);
    const runnable = r.strings(o, "runnable");
    const pick = r.int(o, "pick", 0);
    if (pick >= runnable.length) r.fail("'" + field + "' pick " + pick + " is outside its " + runnable.length + " candidates");
    return { pick, runnable };
  });
}

/** Decodes one reply line (what tear reads; used by tests and TypeScript drivers). */
export function decodeSystemReply(line: string): SystemReply {
  const o = parseLine(line);
  const id = readId(o);
  readVersion(o, id);
  const r = new Reader(id, "reply");
  const common = ["v", "id", "ok", "idle", "out", "nextTimerNs", "timers", "events", "done", "decisions", "nodes", "commands", "nowNs", "state"];
  const ok = r.bool(o, "ok");
  r.keys(o, ok ? [...common, "labels", "result", "pending"] : [...common, "error"]);
  if (r.has(o, "idle") !== true) r.fail("'idle' must be true");
  const timersObj = r.obj(r.has(o, "timers"), "timers");
  const timers: Record<string, bigint | null> = {};
  for (const [k, v] of Object.entries(timersObj)) timers[k] = v === null ? null : r.u64Value(v, "timers." + k);
  const decisionsObj = r.obj(r.has(o, "decisions"), "decisions");
  r.keys(decisionsObj, ["platform", "runtime", "db"]);
  const fields: ReplyFields = {
    idle: true,
    out: r.array(o, "out").map((m) => readMessage(r, m, false) as Message),
    nextTimerNs: r.u64OrNull(o, "nextTimerNs"),
    timers,
    events: r.array(o, "events").map((e, i) => readEvent(r, e, "events[" + i + "]")),
    done: r.array(o, "done").map((d) => {
      const de = r.obj(d, "done");
      r.keys(de, ["id", "result", "error", "stack"]);
      const did = r.int(de, "id", 0);
      if ("result" in de === "error" in de) r.fail("a done entry has exactly one of 'result' or 'error'");
      if ("stack" in de && !("error" in de)) r.fail("a done entry's 'stack' comes only with its 'error'");
      if (!("error" in de)) return { id: did, result: de["result"] };
      return "stack" in de ? { id: did, error: r.str(de, "error"), stack: r.str(de, "stack") } : { id: did, error: r.str(de, "error") };
    }),
    decisions: {
      platform: readLog(r, r.has(decisionsObj, "platform"), "decisions.platform"),
      runtime: readLog(r, r.has(decisionsObj, "runtime"), "decisions.runtime"),
      // A frame without it made no db decisions; read it as an empty log.
      db: "db" in decisionsObj ? readLog(r, decisionsObj["db"], "decisions.db") : emptyLog(),
    },
    nodes: r.array(o, "nodes").map((n) => {
      const no = r.obj(n, "nodes");
      r.keys(no, ["name"]);
      return { name: r.nonEmpty(no, "name") };
    }),
    ...("commands" in o ? { commands: readCommands(r, o, "commands") } : {}),
    ...("nowNs" in o ? { nowNs: r.u64(o, "nowNs") } : {}),
    ...("state" in o ? { state: o["state"] } : {}),
  };
  if (!ok) return { id, ok: false, error: readError(r, r.has(o, "error"), "error"), ...fields };
  const labelsField =
    "labels" in o
      ? { labels: labelsFromValue(o["labels"], (message) => r.fail(message), "labels", true) }
      : {};
  if ("result" in o && "pending" in o) r.fail("a reply has 'result' or 'pending', not both");
  if ("pending" in o) {
    if (o["pending"] !== true) r.fail("'pending' must be true");
    return { id, ok: true, pending: true, ...fields, ...labelsField };
  }
  if ("result" in o) return { id, ok: true, result: o["result"], ...fields, ...labelsField };
  return { id, ok: true, ...fields, ...labelsField };
}

// ---------------------------------------------------------------------------------------------
// The driver protocol (systems and components)

/** A world the engine hands the driver: what the step saw, at global quiet. */
export interface DriverWorld {
  readonly step: number;
  /** Each node's `observe` result, by node. */
  readonly snapshots: Readonly<Record<string, unknown>>;
  /** The calls the system's hosts opened, in arrival order. */
  readonly calls: readonly OpenCall[];
  /** The events the step emitted. */
  readonly events: readonly SystemEvent[];
  /** The messages the switch delivered during the step (during boot, for the boot check). */
  readonly deliveries: readonly Delivery[];
  readonly nowNs: bigint;
}

/** One send a test made, as its `reply` hook receives it. */
export interface Sent {
  /** The send's name, unique in the trial (`client#1`). */
  readonly id: string;
  /** The step the send was made in. */
  readonly step: number;
  readonly host: string;
  readonly action: unknown;
}

/** Lists the tests a driver file serves. */
export interface DriverDescribeRequest {
  readonly op: "describe";
}

/** Starts a trial with the planted bug named, or null when the test has none. */
export interface DriverOpenRequest {
  readonly op: "open";
  readonly seed: bigint;
  readonly bug: string | null;
}

/** Asks for the choices the next step offers, given the world. */
export interface DriverChoicesRequest {
  readonly op: "choices";
  readonly world: DriverWorld;
}

/** Runs the test's `act` hook for the step's actions (up to `concurrency`), all in one tick. */
export interface DriverActRequest {
  readonly op: "act";
  readonly world: DriverWorld;
  readonly actions: readonly unknown[];
}

/** Delivers one host reply to a send the test made, so its `reply` hook can run. */
export interface DriverReplyRequest {
  readonly op: "reply";
  readonly world: DriverWorld;
  readonly sent: Sent;
  readonly reply: unknown;
}

/** Runs the test's `check` hook against the world. */
export interface DriverCheckRequest {
  readonly op: "check";
  readonly world: DriverWorld;
}

export interface DriverCloseRequest {
  readonly op: "close";
}

export type DriverRequest =
  | DriverDescribeRequest
  | DriverOpenRequest
  | DriverChoicesRequest
  | DriverActRequest
  | DriverReplyRequest
  | DriverCheckRequest
  | DriverCloseRequest;

export type DriverOp = DriverRequest["op"];

/**
 * A driver reply: a result for `describe`/`choices`/`act`, and the test's state after any op.
 * An `act` result is `{ commands: [...] }`.
 */
export type DriverReply =
  | { readonly id: number; readonly ok: true; readonly result?: unknown; readonly labels?: readonly CollectLabel[]; readonly state?: unknown }
  | { readonly id: number; readonly ok: false; readonly error: SystemError; readonly state?: unknown };

function checkObject(v: unknown, field: string): Record<string, unknown> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new ProtocolError(`field '${field}' must be an object`);
  }
  return { ...(v as Record<string, unknown>) };
}

function sortedSnapshots(snapshots: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const node of Object.keys(snapshots).sort()) out[node] = snapshots[node];
  return out;
}

function worldToJson(world: DriverWorld): Record<string, unknown> {
  const snapshots = checkObject(world.snapshots, "snapshots");
  for (const node of Object.keys(snapshots)) {
    if (node.length === 0) throw new ProtocolError("field 'snapshots' has an empty node name");
  }
  world.events.forEach((event, i) => {
    if (event.node.length === 0 || event.name.length === 0) {
      throw new ProtocolError(`field 'events[${i}]' needs a node and an event name`);
    }
  });
  return {
    step: checkInt(world.step, "step", 0, Number.MAX_SAFE_INTEGER),
    snapshots: sortedSnapshots(snapshots),
    calls: encodeCalls(world.calls, "calls"),
    events: world.events.map(eventToJson),
    deliveries: world.deliveries.map(deliveryToJson),
    nowNs: u64(world.nowNs, "nowNs"),
  };
}

function sentToJson(sent: Sent): Record<string, unknown> {
  return {
    id: checkNonEmpty(sent.id, "sent.id"),
    step: checkInt(sent.step, "sent.step", 0, Number.MAX_SAFE_INTEGER),
    host: checkNonEmpty(sent.host, "sent.host"),
    action: sent.action === undefined ? null : sent.action,
  };
}

function driverRequestToJson(id: number, r: DriverRequest): Record<string, unknown> {
  const head = { v: SYSTEM_PROTOCOL_VERSION, id, op: r.op };
  switch (r.op) {
    case "describe":
    case "close":
      return head;
    case "open": {
      if (r.bug !== null && typeof r.bug !== "string") throw new ProtocolError("field 'bug' must be a string or null");
      if (r.bug === "") throw new ProtocolError("field 'bug' must not be empty");
      return { ...head, seed: u64(r.seed, "seed"), bug: r.bug };
    }
    case "choices":
    case "check":
      return { ...head, world: worldToJson(r.world) };
    case "act": {
      if (r.actions.length === 0) throw new ProtocolError("field 'actions' must not be empty");
      return { ...head, world: worldToJson(r.world), actions: r.actions.map((action) => (action === undefined ? null : action)) };
    }
    case "reply":
      return {
        ...head,
        world: worldToJson(r.world),
        sent: sentToJson(r.sent),
        reply: r.reply === undefined ? null : r.reply,
      };
  }
}

/** Encodes a driver request as one line. */
export function encodeDriverRequest(id: number, request: DriverRequest): string {
  return unicodeOnly(appJson(driverRequestToJson(id, request))) + "\n";
}

/** Encodes a driver reply as one line. */
export function encodeDriverReply(reply: DriverReply): string {
  const out: Record<string, unknown> = { v: SYSTEM_PROTOCOL_VERSION, id: reply.id, ok: reply.ok };
  let encodedLabels: Record<string, unknown>[] | undefined;
  if (reply.ok) {
    if (reply.labels !== undefined) {
      const labels = labelsToJson(reply.labels);
      if (labels.length > 0) encodedLabels = labels;
    }
    if ("result" in reply) out["result"] = reply.result === undefined ? null : reply.result;
  } else {
    if ((reply as { readonly labels?: unknown }).labels !== undefined) {
      throw new ProtocolError("'labels' comes only on a successful reply");
    }
    out["error"] = errorToJson(reply.error);
  }
  if (reply.state !== undefined) out["state"] = reply.state;
  if (encodedLabels !== undefined) out["labels"] = encodedLabels;
  return unicodeOnly(appJson(out)) + "\n";
}

function readDelivery(r: Reader, value: unknown, field: string): Delivery {
  const o = r.obj(value, field);
  r.keys(o, ["from", "to", "label", "conn", "kind", "tNs", "payload"]);
  const kind = r.str(o, "kind");
  if (!(MESSAGE_KINDS as readonly string[]).includes(kind)) r.fail("unknown message kind '" + kind + "'");
  const k = kind as MessageKind;
  const payload = r.obj(r.has(o, "payload"), field + ".payload");
  const payloadKind = r.str(payload, "kind");
  if (payloadKind !== k) r.fail("'" + field + ".payload.kind' must be '" + k + "', not '" + payloadKind + "'");
  r.keys(payload, ["kind", ...MESSAGE_FIELDS[k]]);
  return {
    from: r.nonEmpty(o, "from"),
    to: r.nonEmpty(o, "to"),
    label: r.nonEmpty(o, "label"),
    conn: r.nonEmpty(o, "conn"),
    kind: k,
    tNs: r.u64(o, "tNs"),
    payload: readPayload(r, payload, k),
  } as Delivery;
}

function readWorld(r: Reader, value: unknown, field: string): DriverWorld {
  const o = r.obj(value, field);
  r.keys(o, ["step", "snapshots", "calls", "events", "deliveries", "nowNs"]);
  const snapshots = r.obj(r.has(o, "snapshots"), field + ".snapshots");
  for (const node of Object.keys(snapshots)) {
    if (node.length === 0) r.fail("'" + field + ".snapshots' has an empty node name");
  }
  return {
    step: r.int(o, "step", 0),
    snapshots: sortedSnapshots({ ...snapshots }),
    calls: readCalls(r, o, field + ".calls"),
    events: r.array(o, "events").map((e, i) => readEvent(r, e, field + ".events[" + i + "]")),
    deliveries: r.array(o, "deliveries").map((d, i) => readDelivery(r, d, field + ".deliveries[" + i + "]")),
    nowNs: r.u64(o, "nowNs"),
  };
}

function readSent(r: Reader, value: unknown, field: string): Sent {
  const o = r.obj(value, field);
  r.keys(o, ["id", "step", "host", "action"]);
  return {
    id: r.nonEmpty(o, "id"),
    step: r.int(o, "step", 0),
    host: r.nonEmpty(o, "host"),
    action: r.has(o, "action"),
  };
}

/** Decodes one driver request line. */
export function decodeDriverRequest(line: string): { id: number; request: DriverRequest } {
  const o = parseLine(line);
  const id = readId(o);
  readVersion(o, id);
  const op = o["op"];
  const r = new Reader(id, String(op) + " request");
  const head = ["v", "id", "op"];
  switch (op) {
    case "describe":
      r.keys(o, head);
      return { id, request: { op } };
    case "open": {
      r.keys(o, [...head, "seed", "bug"]);
      const bug = r.strOrNull(o, "bug");
      if (bug === "") r.fail("'bug' must not be empty");
      return { id, request: { op, seed: r.u64(o, "seed"), bug } };
    }
    case "choices":
      r.keys(o, [...head, "world"]);
      return { id, request: { op, world: readWorld(r, r.has(o, "world"), "world") } };
    case "act": {
      r.keys(o, [...head, "world", "actions"]);
      const world = readWorld(r, r.has(o, "world"), "world");
      const actions = r.array(o, "actions");
      if (actions.length === 0) r.fail("'actions' must not be empty");
      return { id, request: { op, world, actions: [...actions] } };
    }
    case "reply":
      r.keys(o, [...head, "world", "sent", "reply"]);
      return {
        id,
        request: {
          op,
          world: readWorld(r, r.has(o, "world"), "world"),
          sent: readSent(r, r.has(o, "sent"), "sent"),
          reply: r.has(o, "reply"),
        },
      };
    case "check":
      r.keys(o, [...head, "world"]);
      return { id, request: { op, world: readWorld(r, r.has(o, "world"), "world") } };
    case "close":
      r.keys(o, head);
      return { id, request: { op } };
    default:
      throw new ProtocolError("unknown op: " + String(op), id);
  }
}

/** Decodes one driver reply line. */
export function decodeDriverReply(line: string): DriverReply {
  const o = parseLine(line);
  const id = readId(o);
  readVersion(o, id);
  const r = new Reader(id, "reply");
  const ok = r.bool(o, "ok");
  r.keys(o, ok ? ["v", "id", "ok", "result", "labels", "state"] : ["v", "id", "ok", "error", "state"]);
  const state = "state" in o ? { state: o["state"] } : {};
  if (!ok) return { id, ok: false, error: readError(r, r.has(o, "error"), "error"), ...state };
  const labelsField =
    "labels" in o
      ? { labels: labelsFromValue(o["labels"], (message) => r.fail(message), "labels", true) }
      : {};
  if ("result" in o) return { id, ok: true, result: o["result"], ...labelsField, ...state };
  return { id, ok: true, ...labelsField, ...state };
}

// ---------------------------------------------------------------------------------------------
// Frame chunking (T28): >1 MiB frames split into {"v":4,"chunk":{...}} lines

/** Default single-line frame cap (1 MiB), matching `tear-protocol::Limits::default()`. */
export const MAX_FRAME_BYTES = 1_048_576;

/** Default cap on total bytes buffered/reassembled across in-flight chunked frames (64 MiB). */
export const DEFAULT_MAX_REASSEMBLED_BYTES = 64 * 1024 * 1024;

/** Maximum chunks allowed for a single reassembled frame (matches `tear-protocol`). */
export const MAX_CHUNKS_PER_FRAME = 4096;

/** Maximum concurrent in-flight chunked streams (matches `tear-protocol`). */
export const MAX_IN_FLIGHT_STREAMS = 16;

const CHUNK_ENVELOPE_OVERHEAD = 128;
const STRICT_BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * Splits an encoded JSON-line `frame` into one or more wire lines, each `<= maxFrameBytes`.
 *
 * Frames that already fit in `maxFrameBytes` are returned unchanged as a single element.
 * Larger frames are split into base64-encoded `{"v":4,"chunk":{...}}\n` lines.
 */
export function encodeChunkedFrame(
  frame: string,
  streamId: number | bigint,
  maxFrameBytes: number = MAX_FRAME_BYTES,
): string[] {
  const idStr = typeof streamId === "bigint" ? streamId.toString() : String(streamId);
  if (!/^(0|[1-9][0-9]*)$/.test(idStr) || (typeof streamId === "number" && Object.is(streamId, -0))) {
    throw new ProtocolError(`chunk: invalid stream id '${idStr}'`);
  }
  const idBig = BigInt(idStr);
  if (idBig > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new ProtocolError(`chunk: id ${idStr} exceeds MAX_ID`);
  }
  const bytes = Buffer.from(frame, "utf8");
  if (bytes.length <= maxFrameBytes) {
    return [frame];
  }
  if (maxFrameBytes <= CHUNK_ENVELOPE_OVERHEAD + 4) {
    throw new ProtocolError(`frame too large: ${bytes.length} bytes exceeds limit ${maxFrameBytes}`);
  }
  const maxB64 = maxFrameBytes - CHUNK_ENVELOPE_OVERHEAD;
  const rawPerChunk = Math.floor(maxB64 / 4) * 3;
  if (rawPerChunk <= 0) {
    throw new ProtocolError(`frame too large: ${bytes.length} bytes exceeds limit ${maxFrameBytes}`);
  }
  const total = Math.ceil(bytes.length / rawPerChunk);
  if (total > 0xffff_ffff) {
    throw new ProtocolError("frame requires too many chunks");
  }
  const lines: string[] = [];
  for (let seq = 0; seq < total; seq++) {
    const start = seq * rawPerChunk;
    const end = Math.min(start + rawPerChunk, bytes.length);
    const data = bytes.subarray(start, end).toString("base64");
    const line = JSON.stringify({
      v: SYSTEM_PROTOCOL_VERSION,
      chunk: { id: idStr, seq, total, data },
    }) + "\n";
    const lineBytes = Buffer.byteLength(line, "utf8");
    if (lineBytes > maxFrameBytes) {
      throw new ProtocolError(`frame too large: ${lineBytes} bytes exceeds limit ${maxFrameBytes}`);
    }
    lines.push(line);
  }
  return lines;
}

interface PartialFrame {
  total: number;
  received: number;
  bytes: number;
  parts: (Buffer | undefined)[];
}

/**
 * Pure, I/O-free reassembler for chunked host-protocol frames (T28).
 *
 * Ordinary non-chunk lines pass straight through. Chunk lines are validated and reassembled
 * deterministically up to `maxReassembledBytes`.
 */
export class FrameReassembler {
  private readonly maxFrameBytes: number;
  private readonly maxReassembledBytes: number;
  private totalInFlightBytes = 0;
  private readonly inFlight = new Map<string, PartialFrame>();

  constructor(
    maxFrameBytes: number = MAX_FRAME_BYTES,
    maxReassembledBytes: number = DEFAULT_MAX_REASSEMBLED_BYTES,
  ) {
    this.maxFrameBytes = maxFrameBytes;
    this.maxReassembledBytes = maxReassembledBytes;
  }

  private removeStream(id: string): PartialFrame | undefined {
    const removed = this.inFlight.get(id);
    if (!removed) return undefined;
    this.inFlight.delete(id);
    this.totalInFlightBytes = Math.max(0, this.totalInFlightBytes - removed.bytes);
    return removed;
  }

  /**
   * Feeds one raw line (with or without trailing newline).
   * Returns the complete frame string when ready, or `null` when more chunks are needed.
   * Throws `ProtocolError` if the chunk envelope is invalid or the reassembled payload is not valid UTF-8.
   */
  pushLine(line: string): string | null {
    const byteLen = Buffer.byteLength(line, "utf8");
    if (byteLen > this.maxFrameBytes) {
      throw new ProtocolError(`frame too large: ${byteLen} bytes exceeds limit ${this.maxFrameBytes}`);
    }
    checkFrameDepth(line);
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      return line;
    }
    let parsed: unknown;
    try {
      validateStrictJson(trimmed);
      parsed = JSON.parse(trimmed);
    } catch (err) {
      if (err instanceof ProtocolError) throw err;
      // Not valid JSON; let the downstream decoder report the exact parse error.
      return line;
    }
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed) || !("chunk" in parsed)) {
      return line;
    }
    const env = parsed as Obj;
    for (const k of Object.keys(env)) {
      if (k !== "v" && k !== "chunk") {
        throw new ProtocolError(`chunk: unknown envelope field '${k}'`);
      }
    }
    if (env["v"] !== SYSTEM_PROTOCOL_VERSION) {
      throw new ProtocolError(
        `unsupported protocol version: ${String(env["v"])} (expected ${SYSTEM_PROTOCOL_VERSION})`,
      );
    }
    const cRaw = env["chunk"];
    if (typeof cRaw !== "object" || cRaw === null || Array.isArray(cRaw)) {
      throw new ProtocolError("chunk: 'chunk' must be an object");
    }
    const c = cRaw as Obj;
    for (const k of Object.keys(c)) {
      if (k !== "id" && k !== "seq" && k !== "total" && k !== "data") {
        throw new ProtocolError(`chunk: unknown field '${k}'`);
      }
    }
    const idStr = c["id"];
    if (typeof idStr !== "string" || !/^(0|[1-9][0-9]*)$/.test(idStr)) {
      throw new ProtocolError("chunk: 'id' must be a decimal u64 string");
    }
    const idBig = BigInt(idStr);
    if (idBig > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw new ProtocolError(`chunk: id ${idStr} exceeds MAX_ID`);
    }
    const total = c["total"];
    if (typeof total !== "number" || !Number.isInteger(total) || total < 1) {
      throw new ProtocolError("chunk: 'total' must be at least 1");
    }
    const maxChunks = Math.min(MAX_CHUNKS_PER_FRAME, Math.max(1, this.maxReassembledBytes));
    if (total > maxChunks) {
      throw new ProtocolError(`chunk: 'total' ${total} exceeds limit ${maxChunks}`);
    }
    const seq = c["seq"];
    if (typeof seq !== "number" || !Number.isInteger(seq) || seq < 0 || seq >= total) {
      throw new ProtocolError(`chunk: seq ${String(seq)} is out of range for total ${total}`);
    }
    const dataStr = c["data"];
    if (typeof dataStr !== "string" || !STRICT_BASE64_RE.test(dataStr)) {
      throw new ProtocolError("chunk: invalid base64 payload");
    }
    const decoded = Buffer.from(dataStr, "base64");
    if (total > 1 && decoded.length === 0) {
      throw new ProtocolError("chunk: empty payload in multi-chunk frame");
    }
    if (!this.inFlight.has(idStr) && this.inFlight.size >= MAX_IN_FLIGHT_STREAMS) {
      throw new ProtocolError(`chunk: too many concurrent in-flight streams (limit ${MAX_IN_FLIGHT_STREAMS})`);
    }
    const existing = this.inFlight.get(idStr);
    if (existing !== undefined) {
      if (existing.total !== total) {
        const prevTotal = existing.total;
        this.removeStream(idStr);
        throw new ProtocolError(`chunk: stream ${idStr} changed total from ${prevTotal} to ${total}`);
      }
      if (existing.parts[seq] !== undefined) {
        this.removeStream(idStr);
        throw new ProtocolError(`chunk: duplicate seq ${seq} for stream ${idStr}`);
      }
    }
    const nextTotalBytes = this.totalInFlightBytes + decoded.length;
    if (nextTotalBytes > this.maxReassembledBytes) {
      this.removeStream(idStr);
      throw new ProtocolError(`frame too large: ${nextTotalBytes} bytes exceeds limit ${this.maxReassembledBytes}`);
    }
    let entry = existing;
    if (entry === undefined) {
      entry = { total, received: 0, bytes: 0, parts: new Array<Buffer | undefined>(total) };
      this.inFlight.set(idStr, entry);
    }
    entry.bytes += decoded.length;
    this.totalInFlightBytes = nextTotalBytes;
    entry.parts[seq] = decoded;
    entry.received += 1;
    if (entry.received < entry.total) {
      return null;
    }
    const finished = this.removeStream(idStr)!;
    const combined = Buffer.concat(finished.parts as Buffer[], finished.bytes);
    try {
      return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(combined);
    } catch {
      throw new ProtocolError("chunk: reassembled payload is not valid UTF-8");
    }
  }

  inFlightCount(): number {
    return this.inFlight.size;
  }

  /** Verifies no chunked frames were truncated at EOF. */
  finish(): void {
    if (this.inFlight.size > 0) {
      throw new ProtocolError(`truncated chunked frame at EOF (${this.inFlight.size} incomplete stream(s))`);
    }
  }
}

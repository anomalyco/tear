/**
 * Pure-TypeScript deterministic `ReplaySwitch` for `openSystem()` and `openComponent()`.
 *
 * Mirrors Tear's Rust switch (`crates/tear-mbt-core/src/system/{fabric.rs,label.rs,trial.rs}`):
 * - Per-connection FIFO queues with generation / `known` / `gone` tracking
 * - `StepScheduler` reuse for PCT demotion parity on switch choice points
 * - Multi-turn `platform:<node>` / `runtime:<node>` `mergeLog` + `rebaseDecisions`
 * - `globMatch` (`*` + `|`) on `hold` / `release` and link checks
 * - `deriveHostSeed` with `TAG_HOST_SEED ^ fnv1a64(host)`
 * - Open fake-service request tracking with `occurrence` targeting and `assertNoOpenRequests()`
 * - Per-step delivery recording for the driver's `World.deliveries`
 */
import { deriveSubseed } from "../effect/prng.ts";
import type { ReplayDecision, ScheduleLog } from "../protocol.ts";
import { StepScheduler, type TaskRef } from "../schedule.ts";
import { headerValues } from "../system/headers.ts";
import {
  type Body,
  type Delivery,
  type HeaderMap,
  type HeaderValue,
  type Message,
  type MessagePayload,
  type OpenCall,
  type StepSchedules,
  type SystemReply,
  type WireMessage,
  emptyLog,
} from "../system/protocol.ts";
import { decodeOpenCallBody } from "./body.ts";
import { fnv1a64 } from "./launcher.ts";

/** Stream tag matching `crates/tear-mbt-core/src/system/trial.rs::TAG_HOST_SEED` ("SYSHOSTS"). */
export const TAG_HOST_SEED = 0x535953484f535453n;

/**
 * Derives a host's deterministic 64-bit seed:
 * - boot `open`: `index = 0n`
 * - `env.restart` at 0-based `stepIdx`: `index = 1n + BigInt(stepIdx)`
 */
export function deriveHostSeed(trialSeed: bigint, host: string, restartStepIndex?: number): bigint {
  const index = restartStepIndex === undefined ? 0n : 1n + BigInt(restartStepIndex);
  return deriveSubseed(trialSeed, index, TAG_HOST_SEED ^ fnv1a64(host));
}

/**
 * Pipe-separated wildcard glob matcher (`*` matches any substring, `|` separates alternatives).
 * Superset of `crates/tear-mbt-core/src/temporal/selector.rs::glob_match`.
 */
export function globMatch(pattern: string, text: string): boolean {
  for (const branch of pattern.split("|")) {
    if (matchBranch(branch, text)) return true;
  }
  return false;
}

function matchBranch(pattern: string, text: string): boolean {
  if (!pattern.includes("*")) return pattern === text;
  const parts = pattern.split("*");
  let pos = 0;
  const first = parts[0]!;
  if (first.length > 0) {
    if (!text.startsWith(first)) return false;
    pos = first.length;
  }
  const last = parts[parts.length - 1]!;
  const end = last.length > 0 ? text.length - last.length : text.length;
  if (end < pos) return false;
  if (last.length > 0 && !text.endsWith(last)) return false;
  for (let i = 1; i < parts.length - 1; i++) {
    const part = parts[i]!;
    if (part.length === 0) continue;
    const found = text.indexOf(part, pos);
    if (found === -1 || found + part.length > end) return false;
    pos = found + part.length;
  }
  return true;
}

// ---------------------------------------------------------------------------------------------
// Stable switch labels (1-to-1 port of crates/tear-mbt-core/src/system/label.rs)

function isAsciiDigit(ch: number): boolean {
  return ch >= 48 && ch <= 57;
}

function isAsciiAlpha(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

function isAsciiHex(ch: number): boolean {
  return isAsciiDigit(ch) || (ch >= 65 && ch <= 70) || (ch >= 97 && ch <= 102);
}

function isVersion(seg: string): boolean {
  if (seg.length < 2) return false;
  const first = seg.charCodeAt(0);
  if (first !== 118 && first !== 86) return false;
  for (let i = 1; i < seg.length; i++) {
    if (!isAsciiDigit(seg.charCodeAt(i))) return false;
  }
  return true;
}

function isUuid(seg: string): boolean {
  const parts = seg.split("-");
  if (parts.length !== 5) return false;
  const lens = [8, 4, 4, 4, 12];
  for (let p = 0; p < 5; p++) {
    const part = parts[p]!;
    if (part.length !== lens[p]) return false;
    for (let i = 0; i < part.length; i++) {
      if (!isAsciiHex(part.charCodeAt(i))) return false;
    }
  }
  return true;
}

function isUlid(seg: string): boolean {
  if (seg.length !== 26 || seg.charCodeAt(0) > 55) return false;
  for (let i = 0; i < seg.length; i++) {
    const c = seg.charCodeAt(i);
    const upper = c >= 97 && c <= 122 ? c - 32 : c;
    const ok =
      isAsciiDigit(upper) ||
      (upper >= 65 && upper <= 90 && upper !== 73 && upper !== 76 && upper !== 79 && upper !== 85);
    if (!ok) return false;
  }
  return true;
}

function hasDigit(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (isAsciiDigit(s.charCodeAt(i))) return true;
  }
  return false;
}

function isPrefixedId(seg: string): boolean {
  const under = seg.indexOf("_");
  if (under <= 0 || under === seg.length - 1) return false;
  for (let i = 0; i < under; i++) {
    if (!isAsciiAlpha(seg.charCodeAt(i))) return false;
  }
  const id = seg.slice(under + 1);
  for (let i = 0; i < id.length; i++) {
    const c = id.charCodeAt(i);
    if (!isAsciiAlpha(c) && !isAsciiDigit(c)) return false;
  }
  return hasDigit(id) || id.length >= 16;
}

function isLetteredNumber(seg: string): boolean {
  let letters = 0;
  while (letters < seg.length && isAsciiAlpha(seg.charCodeAt(letters))) letters++;
  if (letters < 1 || letters > 3 || seg.length <= letters) return false;
  for (let i = letters; i < seg.length; i++) {
    if (!isAsciiDigit(seg.charCodeAt(i))) return false;
  }
  return true;
}

function isLongHex(seg: string): boolean {
  if (seg.length < 16 || !hasDigit(seg)) return false;
  for (let i = 0; i < seg.length; i++) {
    if (!isAsciiHex(seg.charCodeAt(i))) return false;
  }
  return true;
}

function isIdSegment(seg: string): boolean {
  if (seg.length === 0 || isVersion(seg)) return false;
  let allDigits = true;
  for (let i = 0; i < seg.length; i++) {
    if (!isAsciiDigit(seg.charCodeAt(i))) {
      allDigits = false;
      break;
    }
  }
  return (
    allDigits ||
    isUuid(seg) ||
    isUlid(seg) ||
    isPrefixedId(seg) ||
    isLetteredNumber(seg) ||
    isLongHex(seg)
  );
}

/** Exact port of `crates/tear-mbt-core/src/system/label.rs::path_pattern`. */
export function pathPattern(url: string): string {
  let rest = url;
  const schemeIdx = url.indexOf("://");
  if (schemeIdx !== -1) {
    const after = url.slice(schemeIdx + 3);
    const slash = after.indexOf("/");
    const qmark = after.indexOf("?");
    let cut = -1;
    if (slash !== -1 && qmark !== -1) cut = Math.min(slash, qmark);
    else if (slash !== -1) cut = slash;
    else if (qmark !== -1) cut = qmark;
    rest = cut === -1 ? "/" : after.slice(cut);
  }
  const hashIdx = rest.indexOf("#");
  if (hashIdx !== -1) rest = rest.slice(0, hashIdx);
  const qIdx = rest.indexOf("?");
  const pathPart = qIdx === -1 ? rest : rest.slice(0, qIdx);
  const queryPart = qIdx === -1 ? null : rest.slice(qIdx + 1);

  let out = pathPart
    .split("/")
    .map((seg) => (isIdSegment(seg) ? "*" : seg))
    .join("/");
  if (out.length === 0) out = "/";
  if (queryPart !== null) {
    const keys = queryPart
      .split("&")
      .filter((kv) => kv.length > 0)
      .map((kv) => {
        const eq = kv.indexOf("=");
        return eq === -1 ? kv : kv.slice(0, eq);
      });
    if (keys.length > 0) {
      out += "?" + keys.join("&");
    }
  }
  return out;
}

/** Exact port of `crates/tear-mbt-core/src/system/label.rs::message_label`. */
export function messageLabel(from: string, to: string, kind: string, method: string, url: string): string {
  return `${from}>${to}:${kind} ${method.toUpperCase()} ${pathPattern(url)}`;
}

/** Exact port of `crates/tear-mbt-core/src/system/label.rs::timers_label`. */
export function timersLabel(node: string): string {
  return `timers@${node}`;
}

// ---------------------------------------------------------------------------------------------
// Multi-turn schedule log merging & rebasing (crates/tear-mbt-core/src/system/trial.rs)

/** Appends one request's `ScheduleLog` to a step's merged log so task ids stay unique. */
export function mergeLog(into: ScheduleLog, log: ScheduleLog, ordinal: number): void {
  const id = (t: string): string => `${ordinal}.${t}`;
  if (log.decisions.length > 0 && into.labels === undefined) {
    into.labels = {};
  }
  for (const d of log.decisions) {
    for (const t of d.runnable) {
      into.labels![id(t)] = log.labels?.[t] ?? t;
    }
    into.decisions.push({
      pick: d.pick,
      runnable: d.runnable.map(id),
    });
  }
  into.forced = (into.forced ?? 0) + (log.forced ?? 0);
}

/**
 * Rebases a stream's recorded `ReplayDecision[]` for the next request in the same step,
 * subtracting choice points and label-set occurrences already consumed by earlier requests.
 */
export function rebaseDecisions(
  recorded: readonly ReplayDecision[],
  soFar: ScheduleLog,
): ReplayDecision[] {
  const offset = soFar.decisions.length;
  const seen = new Map<string, number>();
  for (const d of soFar.decisions) {
    const names = d.runnable.map((t) => soFar.labels?.[t] ?? t);
    const key = [...names].sort().join("\u0000");
    seen.set(key, (seen.get(key) ?? 0) + 1);
  }
  const out: ReplayDecision[] = [];
  for (const d of recorded) {
    if (d.among !== undefined && d.nth !== undefined) {
      const key = [...d.among].sort().join("\u0000");
      const before = seen.get(key) ?? 0;
      if (d.nth > before) {
        out.push({
          ...d,
          at: d.at >= offset ? d.at - offset : 0xffffffff,
          nth: d.nth - before,
        });
      }
    } else if (d.at >= offset) {
      out.push({
        ...d,
        at: d.at - offset,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Public Step / Service Types (Carbon High Amendment 2)

export interface StepScheduleOptions {
  /** Recorded switch choice deviations (`{ at, pick, among?, nth? }[]`). */
  readonly switch?: readonly ReplayDecision[];
  /** Recorded per-node platform stream deviations (rebased across turns within the step). */
  readonly platform?: Readonly<Record<string, readonly ReplayDecision[]>>;
  /** Recorded per-node runtime stream deviations (rebased across turns within the step). */
  readonly runtime?: Readonly<Record<string, readonly ReplayDecision[]>>;
}

export interface ServiceStepOptions extends StepScheduleOptions {
  /** 0-based index among currently open requests matching (method, path); defaults to 0. */
  readonly occurrence?: number;
}

export interface ServiceReplySpec {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, HeaderValue>>;
  /** Sent with `content-type: application/json` and its `content-length`, unless `headers` has its own. */
  readonly json?: unknown;
  readonly body?: string | Uint8Array;
}

export type ServiceWireFrame =
  | { readonly kind: "head"; readonly status?: number; readonly headers?: HeaderMap }
  | { readonly kind: "chunk"; readonly body: string | Uint8Array }
  /**
   * HTTP/1.1 bytes of a head or chunk still to be finished: kept for the call's next raw `send`,
   * after the ones kept before, and not delivered. Any other frame has used them up.
   */
  | { readonly kind: "partial"; readonly body: string | Uint8Array }
  | { readonly kind: "end" }
  | { readonly kind: "cut" };

// ---------------------------------------------------------------------------------------------
// ReplaySwitch

export interface SwitchHostConfig {
  readonly name: string;
  readonly nodes: readonly string[];
  readonly dynamic?: readonly string[];
}

export interface ReplaySwitchConfig {
  readonly hosts: readonly SwitchHostConfig[];
  readonly services: readonly string[];
  readonly links: Readonly<Record<string, readonly string[]>>;
  readonly epochNs: bigint;
  readonly horizonNs: bigint;
}

interface NodeEntry {
  readonly name: string;
  readonly host: string;
  readonly dynamic: boolean;
}

interface ConnRecord {
  readonly name: string;
  readonly client: string;
  readonly server: string;
  readonly method: string;
  readonly url: string;
  open: boolean;
  readonly serviceConn: number | null;
  readonly generation: number;
  readonly gone: Set<string>;
  readonly wsClosed: Set<string>;
  /** Ended by `cut()`: what either end sends on it from then on reaches nobody. */
  cut: boolean;
}

interface QueuedMessage {
  readonly msg: WireMessage;
  readonly label: string;
  readonly generation: number;
}

export type ReadyItem =
  | { readonly kind: "message"; readonly seq: bigint; readonly label: string; readonly queueKey: string }
  | { readonly kind: "timers"; readonly seq: bigint; readonly label: string; readonly node: string };

export interface OpenServiceRequest {
  readonly id: string;
  readonly serviceConn: number;
  readonly generation: number;
  readonly service: string;
  readonly method: string;
  readonly path: string;
  readonly headers: HeaderMap;
  readonly body: Body | null;
  open: boolean;
  streaming: boolean;
}

interface NodeStreamState {
  requests: number;
  log: ScheduleLog;
}

/** A message body as an `OpenCall.body`: the shared rule in {@link decodeOpenCallBody}. */
function callBody(headers: Readonly<Record<string, HeaderValue>>, body: Body | null): unknown {
  if (body === null) return null;
  const bytes = "text" in body ? Buffer.from(body.text, "utf8") : Buffer.from(body.bytes, "base64");
  let raw: HeaderValue | undefined;
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === "content-type") {
      raw = v;
      break;
    }
  }
  const contentType = (Array.isArray(raw) ? raw[0] : raw) ?? "";
  return decodeOpenCallBody(contentType, bytes);
}

function messageOpens(kind: MessagePayload["kind"]): boolean {
  return kind === "request" || kind === "ws-open" || kind === "call" || kind === "enqueue";
}

function extractUrlPath(url: string): string {
  const schemeIdx = url.indexOf("://");
  if (schemeIdx === -1) return url;
  const after = url.slice(schemeIdx + 3);
  const slash = after.indexOf("/");
  const qmark = after.indexOf("?");
  let cut = -1;
  if (slash !== -1 && qmark !== -1) cut = Math.min(slash, qmark);
  else if (slash !== -1) cut = slash;
  else if (qmark !== -1) cut = qmark;
  return cut === -1 ? "/" : after.slice(cut);
}

// Header names come from outside, and `constructor` and `__proto__` are on every object: headers are
// collected in a `Map`, and `Object.fromEntries` gives each name a property of its own.

function normalizeHeaders(headers?: Readonly<Record<string, HeaderValue>>): Record<string, HeaderValue> {
  const entries = Object.entries(headers ?? {});
  return Object.fromEntries(entries.map(([k, v]): [string, HeaderValue] => [k.toLowerCase(), Array.isArray(v) ? [...v] : v]));
}

function normalizeRequestHeaders(headers: HeaderMap): Record<string, string | string[]> {
  const out = new Map<string, string | string[]>();
  for (const k of Object.keys(headers).sort()) {
    const v = headers[k];
    if (v === undefined) continue;
    const key = k.toLowerCase();
    const values = typeof v === "string" ? [v] : v;
    for (const item of values) {
      const existing = out.get(key);
      if (existing === undefined) {
        out.set(key, item);
      } else if (typeof existing === "string") {
        out.set(key, [existing, item]);
      } else {
        existing.push(item);
      }
    }
  }
  return Object.fromEntries(out);
}

export function encodeBody(body: string | Uint8Array): Body {
  if (typeof body === "string") return { text: body };
  return { bytes: Buffer.from(body).toString("base64") };
}

/** The body of a `json` reply; gives `headers` its content type and length unless they have their own. */
function jsonBody(value: unknown, headers: Record<string, HeaderValue>): Body {
  const text = JSON.stringify(value);
  if (!("content-type" in headers)) headers["content-type"] = "application/json";
  if (!("content-length" in headers)) headers["content-length"] = String(Buffer.byteLength(text));
  return { text };
}

/** Reads a response head, without the empty line that ends it. Mirrors `parse_head` in the Rust fabric. */
function parseHead(head: Buffer): { status: number; headers: Record<string, HeaderValue> } {
  const text = utf8(head);
  if (text === undefined) throw new Error("response head isn't UTF-8");
  const lines = text.split("\r\n");
  const first = lines.shift() ?? "";
  // The second of the line's space-separated words, read as Rust parses a `u16`.
  const word = first.split(" ")[1] ?? "";
  const status = /^\+?\d+$/.test(word) ? Number(word) : 0;
  if (status < 100 || status > 599) throw new Error(`bad status line ${JSON.stringify(first)}`);
  const headers = new Map<string, HeaderValue>();
  for (const line of lines) {
    const at = line.indexOf(":");
    if (at === -1) throw new Error(`header line ${JSON.stringify(line)} has no colon`);
    const given = line.slice(0, at);
    if (!/^[\w!#$%&'*+.^`|~-]+$/.test(given)) throw new Error(`bad header name ${JSON.stringify(given)}`);
    const name = given.toLowerCase();
    // What Rust's `str::trim` takes off. `String.trim` differs: it takes U+FEFF and leaves U+0085.
    const value = line.slice(at + 1).replace(/^\p{White_Space}+|\p{White_Space}+$/gu, "");
    const before = headers.get(name);
    headers.set(name, before === undefined ? value : typeof before === "string" ? [before, value] : [...before, value]);
  }
  return { status, headers: Object.fromEntries(headers) };
}

/** Reads a whole response, its body de-chunked. Mirrors `parse_response` in the Rust fabric. */
function parseResponse(bytes: Buffer): { status: number; headers: Record<string, HeaderValue>; body: Buffer } {
  const split = bytes.indexOf("\r\n\r\n");
  if (split === -1) throw new Error("response has no head");
  const head = parseHead(bytes.subarray(0, split));
  const body = bytes.subarray(split + 4);
  if (!isChunked(head.headers)) return { ...head, body };
  const { data, rest, ended, left } = dechunk(body);
  // Nothing follows a whole reply, so what's left is a cut-off chunk or bytes after the last.
  if (ended && rest.length > 0) {
    throw new Error(`${rest.length} bytes after the last chunk`);
  }
  if (!ended && left > 0) {
    throw new Error(`response ends inside a chunk (${left} bytes left)`);
  }
  return { ...head, body: data };
}

function isChunked(headers: Readonly<Record<string, HeaderValue>>): boolean {
  const te = headers["transfer-encoding"];
  const values = te === undefined ? [] : Array.isArray(te) ? te : [te];
  let last: string | undefined;
  for (const v of values) {
    for (const part of v.split(",")) {
      const token = part.replace(/^[ \t]+|[ \t]+$/g, "");
      if (token.length > 0) last = token;
    }
  }
  return last !== undefined && /^[Cc][Hh][Uu][Nn][Kk][Ee][Dd]$/.test(last);
}

/** `bytes` as text, a byte order mark included, or `undefined` when they aren't UTF-8. */
function utf8(bytes: Buffer): string | undefined {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}

/** Body bytes as the fabric sends them: text when they are UTF-8, bytes otherwise. */
function bodyOf(bytes: Buffer): string | Uint8Array {
  return utf8(bytes) ?? bytes;
}

const RAW_PART_KEYS = new Set(["kind", "text", "bytes"]);
const RESPOND_SPEC_KEYS = new Set(["kind", "status", "headers", "json", "body", "text"]);

function assertReplyKeys(
  call: string,
  part: Readonly<Record<string, unknown>>,
  allowed: ReadonlySet<string>,
  allowNullHeaders = false,
): void {
  for (const key of Object.keys(part)) {
    if (part[key] === undefined) continue;
    if (allowNullHeaders && key === "headers" && part[key] === null) continue;
    if (!allowed.has(key)) throw new Error(`service call ${call}: unknown field ${JSON.stringify(key)} in reply part`);
  }
}

/**
 * The bytes of a `respond` or `send` part for `call`: its `text`, or its `bytes` in base64 or as
 * byte values. `undefined` if it has neither. Mirrors `ReplyPart`'s `Deserialize` in Rust.
 */
function partBytes(call: string, part: Readonly<Record<string, unknown>>): Buffer | undefined {
  const text = part["text"] ?? undefined;
  const bytes = part["bytes"] ?? undefined;
  if (text !== undefined && bytes !== undefined) {
    throw new Error(`service call ${call}: a reply part has either 'text' or 'bytes', not both`);
  }
  if (typeof text === "string") return Buffer.from(text, "utf8");
  if (typeof bytes === "string") {
    const digits = bytes.replace(/[\t\n\f\r =]/g, "");
    if (!/^[A-Za-z0-9+/]*$/.test(digits)) throw new Error(`service call ${call}: a reply part's 'bytes' is not base64`);
    return Buffer.from(digits, "base64");
  }
  if (Array.isArray(bytes)) {
    if (!bytes.every((b) => Number.isInteger(b) && b >= 0 && b <= 255)) {
      throw new Error(`service call ${call}: a reply part's 'bytes' must be whole numbers in 0..255`);
    }
    return Buffer.from(bytes);
  }
  return undefined;
}

/**
 * Validates the raw bytes after the first `;` in a chunk-size line, matching RFC 9112 and Node:
 * control bytes (other than HTAB) and DEL are refused everywhere; obs-text (0x80..=0xff) is
 * allowed only inside a quoted string, tracking `\` escapes.
 */
function validChunkExt(ext: Buffer): boolean {
  let inQuotes = false;
  let escaped = false;
  for (let i = 0; i < ext.length; i++) {
    const b = ext[i]!;
    if (b !== 0x09 && (b < 0x20 || b === 0x7f)) return false;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (inQuotes) {
      if (b === 0x5c) escaped = true;
      else if (b === 0x22) inQuotes = false;
    } else {
      if (b >= 0x80) return false;
      if (b === 0x22) inQuotes = true;
    }
  }
  return !inQuotes && !escaped;
}

const HEAD_END = Buffer.from("\r\n\r\n");
const CRLF = Buffer.from("\r\n");

interface ServiceFraming {
  chunked?: boolean;
  /** Buffered partial pieces not yet concatenated into one Buffer. */
  parts: Buffer[];
  /** Total byte length across `parts`. */
  len: number;
  /** Byte prefix of `parts` already known to contain no head terminator (or CRLF when chunked). */
  checkedLen: number;
  /** True once `0\r\n` has been parsed and we are reading trailer lines until `\r\n`. */
  inTrailers: boolean;
  /** Minimum total bytes needed before a buffered chunk can finish (`undefined` when unknown). */
  need?: number;
}

function emptyFraming(chunked?: boolean): ServiceFraming {
  return { chunked, parts: [], len: 0, checkedLen: 0, inTrailers: false };
}

function clearFramingParts(framing: ServiceFraming): void {
  framing.parts = [];
  framing.len = 0;
  framing.checkedLen = 0;
  framing.inTrailers = false;
  framing.need = undefined;
}

function appendFramingPart(framing: ServiceFraming, part: Buffer): void {
  if (part.length === 0) return;
  framing.parts.push(part);
  framing.len += part.length;
}

function tailBytes(parts: readonly Buffer[], n: number): Buffer {
  const out = Buffer.allocUnsafe(n);
  let need = n;
  for (let i = parts.length - 1; i >= 0 && need > 0; i--) {
    const p = parts[i]!;
    const take = Math.min(need, p.length);
    p.copy(out, need - take, p.length - take, p.length);
    need -= take;
  }
  return need === 0 ? out : out.subarray(need);
}

/**
 * Reports whether `sep` appears anywhere in `[parts..., raw]` ending at or after `checkedLen`.
 * Walks backward from the end of `parts`, so work is proportional only to unchecked bytes + `raw`.
 */
function hasBoundarySince(
  parts: readonly Buffer[],
  totalLen: number,
  checkedLen: number,
  raw: Buffer,
  sep: Buffer,
): boolean {
  const overlap = sep.length - 1;
  if (checkedLen === totalLen) {
    if (raw.indexOf(sep) !== -1) return true;
    if (totalLen === 0 || raw.length === 0) return false;
    const prev = tailBytes(parts, overlap);
    const head = raw.subarray(0, overlap);
    return Buffer.concat([prev, head], prev.length + head.length).indexOf(sep) !== -1;
  }
  const from = Math.max(0, checkedLen - overlap);
  let startIdx = parts.length;
  let offset = totalLen;
  while (startIdx > 0 && offset > from) {
    startIdx--;
    offset -= parts[startIdx]!.length;
  }
  let tail: Buffer = Buffer.alloc(0);
  const scan = (chunk: Buffer): boolean => {
    if (chunk.length === 0) return false;
    if (tail.length > 0) {
      const head = chunk.subarray(0, overlap);
      if (Buffer.concat([tail, head], tail.length + head.length).indexOf(sep) !== -1) return true;
    }
    if (chunk.indexOf(sep) !== -1) return true;
    if (chunk.length >= overlap) {
      tail = chunk.subarray(chunk.length - overlap);
    } else if (tail.length > 0) {
      const merged = Buffer.concat([tail, chunk], tail.length + chunk.length);
      tail = merged.length > overlap ? merged.subarray(merged.length - overlap) : merged;
    } else {
      tail = chunk;
    }
    return false;
  };
  for (let i = startIdx; i < parts.length; i++) {
    const p = parts[i]!;
    const slice = offset < from ? p.subarray(from - offset) : p;
    offset += p.length;
    if (scan(slice)) return true;
  }
  return scan(raw);
}

/**
 * Takes every complete HTTP/1.1 chunk off the front of `buf`: their data, what is left, whether
 * the last chunk (and its trailer) came, whether we are mid-trailers, and the minimum length
 * `rest` needs to finish its leading chunk when known. Mirrors `dechunk` in the Rust fabric.
 */
function dechunk(
  buf: Buffer,
  inTrailers = false,
): { data: Buffer; rest: Buffer; ended: boolean; inTrailers: boolean; left: number; need?: number } {
  const data: Buffer[] = [];
  let pos = 0;
  let leftFrom = 0;
  let ended = false;
  let trailers = inTrailers;
  let need: number | undefined;
  if (trailers) {
    for (let end = buf.indexOf("\r\n", pos); end !== -1; end = buf.indexOf("\r\n", pos)) {
      if (end === pos) {
        ended = true;
        pos = end + 2;
        break;
      }
      const line = buf.toString("utf8", pos, end);
      if (!/^[\w!#$%&'*+.^`|~-]+:[^\r\n]*$/.test(line)) throw new Error(`bad chunk trailer ${JSON.stringify(line)}`);
      pos = end + 2;
    }
    return {
      data: Buffer.alloc(0),
      rest: buf.subarray(pos),
      ended,
      inTrailers: !ended,
      left: ended ? buf.length - pos : buf.length,
      need: undefined,
    };
  }
  for (let eol = buf.indexOf("\r\n", pos); eol !== -1; eol = buf.indexOf("\r\n", pos)) {
    const rawLine = buf.subarray(pos, eol);
    const semi = rawLine.indexOf(0x3b);
    const hexBuf = semi === -1 ? rawLine : rawLine.subarray(0, semi);
    const extBuf = semi === -1 ? undefined : rawLine.subarray(semi + 1);
    const hexText = hexBuf.toString("latin1");
    const size =
      /^[0-9a-fA-F]+$/.test(hexText) && (extBuf === undefined || validChunkExt(extBuf))
        ? Number.parseInt(hexText, 16)
        : Number.NaN;
    if (!Number.isSafeInteger(size)) {
      throw new Error(`bad chunk size ${JSON.stringify(rawLine.toString("utf8"))}`);
    }
    const start = eol + 2;
    if (size === 0) {
      // The last chunk: optional trailer lines, then an empty line. Validated trailer lines
      // advance `pos` so long trailer blocks stay O(N), while `leftFrom` keeps the whole
      // unterminated final chunk for `parseResponse`.
      trailers = true;
      leftFrom = pos;
      pos = start;
      for (let end = buf.indexOf("\r\n", pos); end !== -1; end = buf.indexOf("\r\n", pos)) {
        if (end === pos) {
          ended = true;
          trailers = false;
          pos = end + 2;
          leftFrom = pos;
          break;
        }
        const line = buf.toString("utf8", pos, end);
        if (!/^[\w!#$%&'*+.^`|~-]+:[^\r\n]*$/.test(line)) throw new Error(`bad chunk trailer ${JSON.stringify(line)}`);
        pos = end + 2;
      }
      break;
    }
    if (buf.length < start + size + 2) {
      need = start - pos + size + 2;
      break;
    }
    if (buf[start + size] !== 0x0d || buf[start + size + 1] !== 0x0a) {
      throw new Error(`chunk of size ${JSON.stringify(rawLine.toString("utf8"))} isn't followed by CRLF`);
    }
    data.push(buf.subarray(start, start + size));
    pos = start + size + 2;
    leftFrom = pos;
  }
  return { data: Buffer.concat(data), rest: buf.subarray(pos), ended, inTrailers: trailers, left: buf.length - leftFrom, need };
}

export class ReplaySwitch {
  readonly horizonNs: bigint;
  nowNs: bigint;

  private readonly serviceSet: Set<string>;
  private readonly links: Readonly<Record<string, readonly string[]>>;
  private readonly hostDynamicPatterns = new Map<string, readonly string[]>();
  private readonly nodes: NodeEntry[] = [];
  private readonly held: Array<{ readonly from: string; readonly to: string }> = [];
  private readonly queues = new Map<string, QueuedMessage[]>();
  private readonly nextTimerMap = new Map<string, bigint | null>();
  private readonly timerSeq = new Map<string, bigint>();
  private nextSeq = 1n;

  private generations = 0;
  private readonly conns = new Map<number, ConnRecord>();
  private readonly names = new Map<string, number[]>();
  private readonly known = new Map<string, number>();
  private readonly serviceConns = new Map<number, number>();
  private nextServiceConnId = 1;
  private readonly openServiceReqs: OpenServiceRequest[] = [];
  private readonly serviceCallCounts = new Map<string, number>();
  /** Per streamed call: whether it is chunked, once its head is sent, and bytes not yet a whole head or chunk. */
  private readonly framing = new Map<string, ServiceFraming>();

  private readonly scheduler = new StepScheduler();
  /** What the switch delivered this step, in delivery order. */
  private readonly deliveries: Delivery[] = [];
  private recordedPlatform: Readonly<Record<string, readonly ReplayDecision[]>> = {};
  private recordedRuntime: Readonly<Record<string, readonly ReplayDecision[]>> = {};
  private readonly nodeStreams = new Map<string, NodeStreamState>();

  constructor(cfg: ReplaySwitchConfig) {
    this.nowNs = cfg.epochNs;
    this.horizonNs = cfg.horizonNs;
    this.serviceSet = new Set(cfg.services);
    this.links = cfg.links;
    for (const h of cfg.hosts) {
      this.hostDynamicPatterns.set(h.name, h.dynamic ?? []);
      for (const n of h.nodes) {
        this.nodes.push({ name: n, host: h.name, dynamic: false });
      }
    }
  }

  /** Resets per-step `StepScheduler`, deliveries and per-node multi-turn stream rebasing state. */
  beginStep(opts?: StepScheduleOptions): void {
    this.deliveries.length = 0;
    this.nodeStreams.clear();
    this.recordedPlatform = opts?.platform ?? {};
    this.recordedRuntime = opts?.runtime ?? {};
    const switchReplay = opts?.switch;
    this.scheduler.begin(
      switchReplay && switchReplay.length > 0 ? { replay: [...switchReplay] } : undefined,
    );
  }

  /** Builds the rebased `StepSchedules` for the next `act` or `turn` sent to `node`. */
  schedulesFor(node: string): StepSchedules {
    const platKey = `platform:${node}`;
    const rtKey = `runtime:${node}`;
    const platRec = this.recordedPlatform[node];
    const rtRec = this.recordedRuntime[node];
    const platState = this.nodeStreams.get(platKey);
    const rtState = this.nodeStreams.get(rtKey);
    const rebasedPlat =
      platRec && platRec.length > 0
        ? platState
          ? rebaseDecisions(platRec, platState.log)
          : [...platRec]
        : [];
    const rebasedRt =
      rtRec && rtRec.length > 0
        ? rtState
          ? rebaseDecisions(rtRec, rtState.log)
          : [...rtRec]
        : [];
    return {
      platform: { replay: rebasedPlat },
      runtime: { replay: rebasedRt },
    };
  }

  /** Merges a reply's `decisions.{platform,runtime}` into the current step's per-node logs. */
  recordDecisions(node: string, reply: SystemReply): void {
    const mergeStream = (key: string, log: ScheduleLog): void => {
      let st = this.nodeStreams.get(key);
      if (!st) {
        st = { requests: 0, log: emptyLog() };
        this.nodeStreams.set(key, st);
      }
      mergeLog(st.log, log, st.requests);
      st.requests += 1;
    };
    mergeStream(`platform:${node}`, reply.decisions.platform);
    mergeStream(`runtime:${node}`, reply.decisions.runtime);
  }

  /** Picks the next ready item using `StepScheduler` (preserving PCT demotion semantics). */
  pickReady(items: readonly ReadyItem[]): ReadyItem {
    const tasks: Array<TaskRef & { readonly item: ReadyItem }> = items.map((item) => ({
      id: item.seq.toString(),
      label: item.label,
      item,
    }));
    return this.scheduler.pick(tasks).item;
  }

  isService(name: string): boolean {
    return this.serviceSet.has(name);
  }

  /** The fake services this switch routes, by name. */
  services(): readonly string[] {
    return [...this.serviceSet];
  }

  isNode(name: string): boolean {
    return this.nodes.some((n) => n.name === name);
  }

  hostOf(node: string): string | undefined {
    return this.nodes.find((n) => n.name === node)?.host;
  }

  allNodes(): readonly string[] {
    return this.nodes.map((n) => n.name);
  }

  /** The calls the system's hosts have open at its fake services, in arrival order per service. */
  openCalls(): OpenCall[] {
    const out: OpenCall[] = [];
    for (const req of this.openServiceReqs) {
      if (!req.open) continue;
      const headers = normalizeHeaders(req.headers);
      out.push({
        id: req.id,
        service: req.service,
        method: req.method,
        path: req.path,
        headers,
        body: callBody(headers, req.body),
        started: true,
      });
    }
    return out;
  }

  addDynamic(host: string, name: string): void {
    const existing = this.nodes.find((n) => n.name === name);
    if (existing) {
      if (existing.host !== host) {
        throw new Error(`node "${name}" belongs to host "${existing.host}", not "${host}"`);
      }
      return;
    }
    const patterns = this.hostDynamicPatterns.get(host) ?? [];
    if (!patterns.some((p) => globMatch(p, name)) || this.serviceSet.has(name) || name === "env") {
      throw new Error(`host "${host}" created undeclared dynamic node "${name}"`);
    }
    const entry: NodeEntry = { name, host, dynamic: true };
    const at = this.nodes.findIndex((n) => n.dynamic && n.name > name);
    if (at === -1) this.nodes.push(entry);
    else this.nodes.splice(at, 0, entry);
  }

  purgeDynamic(host: string): string[] {
    const gone = this.nodes.filter((n) => n.dynamic && n.host === host).map((n) => n.name);
    for (const g of gone) {
      this.cut(g, undefined, true);
    }
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      if (this.nodes[i]!.dynamic && this.nodes[i]!.host === host) {
        this.nodes.splice(i, 1);
      }
    }
    return gone;
  }

  setTimer(node: string, next: bigint | null): void {
    if (next === null || next > this.nowNs) {
      this.timerSeq.delete(node);
    }
    this.nextTimerMap.set(node, next);
  }

  earliestTimer(): bigint | null {
    let min: bigint | null = null;
    for (const t of this.nextTimerMap.values()) {
      if (t !== null && (min === null || t < min)) min = t;
    }
    return min;
  }

  private allocSeq(): bigint {
    return this.nextSeq++;
  }

  private isHeld(from: string, to: string): boolean {
    return this.held.some((h) => globMatch(h.from, from) && globMatch(h.to, to));
  }

  /** Whether a held link keeps a message waiting. */
  holdsMessages(): boolean {
    return [...this.queues.values()].some((q) => q.length > 0 && this.isHeld(q[0]!.msg.from, q[0]!.msg.to));
  }

  hold(from: string, to: string): void {
    if (!this.held.some((h) => h.from === from && h.to === to)) {
      this.held.push({ from, to });
    }
  }

  release(from: string, to: string): void {
    for (let i = this.held.length - 1; i >= 0; i--) {
      const h = this.held[i]!;
      if (h.from === from && h.to === to) {
        this.held.splice(i, 1);
      }
    }
  }

  private linkAllows(from: string, to: string): boolean {
    for (const [fPat, targets] of Object.entries(this.links)) {
      if (globMatch(fPat, from) && targets.some((tPat) => globMatch(tPat, to))) {
        return true;
      }
    }
    return false;
  }

  private nameKey(opener: string, conn: string): string {
    return `${opener}\0${conn}`;
  }

  private knownKey(node: string, opener: string, conn: string): string {
    return `${node}\0${opener}\0${conn}`;
  }

  private queueKey(opener: string, conn: string, from: string, to: string): string {
    return `${opener}\0${conn}\0${from}\0${to}`;
  }

  private latest(opener: string, conn: string): number | undefined {
    const gens = this.names.get(this.nameKey(opener, conn));
    return gens && gens.length > 0 ? gens[gens.length - 1] : undefined;
  }

  private knownBy(node: string, opener: string, conn: string): number | undefined {
    return this.known.get(this.knownKey(node, opener, conn));
  }

  private dropQueued(keep: (q: QueuedMessage) => boolean): void {
    for (const [k, q] of this.queues.entries()) {
      const filtered = q.filter(keep);
      if (filtered.length === 0) this.queues.delete(k);
      else this.queues.set(k, filtered);
    }
  }

  private dropStaleHeads(): void {
    for (const [k, q] of this.queues.entries()) {
      while (q.length > 0) {
        const h = q[0]!;
        const opener = this.conns.get(h.generation)?.client ?? "";
        const knows = this.knownBy(h.msg.to, opener, h.msg.conn);
        if (messageOpens(h.msg.kind) || knows === h.generation) break;
        q.shift();
      }
      if (q.length === 0) this.queues.delete(k);
    }
  }

  private labelFor(m: Message, generation: number): string {
    const c = this.conns.get(generation);
    let method = c?.method ?? "";
    let url = c?.url ?? "";
    if (m.kind === "request") {
      method = m.method;
      url = m.url;
    } else if (m.kind === "ws-open") {
      method = "WS";
      url = m.url;
    } else if (m.kind === "call") {
      method = m.method;
      url = m.target;
    } else if (m.kind === "enqueue") {
      method = "QUEUE";
      url = m.queue;
    }
    return messageLabel(m.from, m.to, m.kind, method, url);
  }

  private enqueue(m: Message, generation: number): void {
    const wire: WireMessage = { ...m, seq: this.allocSeq() };
    const label = this.labelFor(m, generation);
    const opener = this.conns.get(generation)?.client ?? "";
    const k = this.queueKey(opener, m.conn, m.from, m.to);
    let q = this.queues.get(k);
    if (!q) {
      q = [];
      this.queues.set(k, q);
    }
    q.push({ msg: wire, label, generation });
  }

  /** Returns the ready set at `nowNs`, ordered ascending by `seq`. */
  ready(): ReadyItem[] {
    this.dropStaleHeads();
    const out: ReadyItem[] = [];
    for (const [key, q] of this.queues.entries()) {
      if (q.length === 0) continue;
      const head = q[0]!;
      if (!this.isService(head.msg.to) && !this.isHeld(head.msg.from, head.msg.to)) {
        out.push({ kind: "message", seq: head.msg.seq, label: head.label, queueKey: key });
      }
    }
    const due: Array<{ dueNs: bigint; idx: number; node: string }> = [];
    for (let i = 0; i < this.nodes.length; i++) {
      const node = this.nodes[i]!.name;
      const t = this.nextTimerMap.get(node) ?? null;
      if (t !== null && t <= this.nowNs) {
        due.push({ dueNs: t, idx: i, node });
      }
    }
    due.sort((a, b) => (a.dueNs < b.dueNs ? -1 : a.dueNs > b.dueNs ? 1 : a.idx - b.idx));
    for (const d of due) {
      let seq = this.timerSeq.get(d.node);
      if (seq === undefined) {
        seq = this.allocSeq();
        this.timerSeq.set(d.node, seq);
      }
      out.push({ kind: "timers", seq, label: timersLabel(d.node), node: d.node });
    }
    out.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
    return out;
  }

  /** Takes `item` out of the switch for delivery. */
  take(item: ReadyItem): { readonly node: string; readonly msg: WireMessage | null } {
    if (item.kind === "timers") {
      this.timerSeq.delete(item.node);
      return { node: item.node, msg: null };
    }
    const q = this.queues.get(item.queueKey);
    if (!q || q.length === 0) {
      throw new Error(`ReplaySwitch: ready queue "${item.queueKey}" is empty`);
    }
    const head = q.shift()!;
    if (q.length === 0) this.queues.delete(item.queueKey);
    if (messageOpens(head.msg.kind)) {
      this.known.set(this.knownKey(head.msg.to, head.msg.from, head.msg.conn), head.generation);
    }
    this.recordDelivery(head.msg, head.label);
    this.onDelivered(head.msg, head.generation);
    return { node: head.msg.to, msg: head.msg };
  }

  /** Every message delivered this step, in delivery order. */
  currentDeliveries(): readonly Delivery[] {
    return [...this.deliveries];
  }

  /** Notes that the switch delivered `m` with its stable `label`. */
  private recordDelivery(m: Message | WireMessage, label: string): void {
    // The protocol forbids this key, so `tear test` fails a step that delivers it.
    if ("headers" in m && m.headers !== undefined && Object.hasOwn(m.headers, "__proto__")) {
      throw new Error("$.headers.__proto__: '__proto__' key is forbidden in protocol values");
    }
    const payload = { ...m } as Record<string, unknown>;
    delete payload["seq"];
    delete payload["conn"];
    delete payload["from"];
    delete payload["to"];
    this.deliveries.push({
      from: m.from,
      to: m.to,
      label,
      conn: m.conn,
      kind: m.kind,
      tNs: this.nowNs,
      payload: payload as unknown as MessagePayload,
    } as Delivery);
  }

  private onDelivered(m: Message, generation: number): void {
    const c = this.conns.get(generation);
    if (!c) return;
    let closes = false;
    if (m.kind === "response") {
      closes = !("stream" in m && m.stream === true);
    } else if (m.kind === "end") {
      closes = m.from === c.server;
    } else if (m.kind === "ws-close") {
      c.wsClosed.add(m.to);
      closes = c.wsClosed.has(c.client) && c.wsClosed.has(c.server);
    } else if (m.kind === "reset" || m.kind === "call-return" || m.kind === "enqueue") {
      closes = true;
    }
    if (closes) c.open = false;
  }

  /** Delivers any queued messages addressed to fake services whose link is no longer held. */
  drainUnheldServiceMessages(): void {
    this.dropStaleHeads();
    let ready: Array<{ seq: bigint; key: string }> = [];
    for (const [key, q] of this.queues.entries()) {
      if (q.length === 0) continue;
      const head = q[0]!;
      if (this.isService(head.msg.to) && !this.isHeld(head.msg.from, head.msg.to)) {
        ready.push({ seq: head.msg.seq, key });
      }
    }
    ready.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
    while (ready.length > 0) {
      const next: Array<{ seq: bigint; key: string }> = [];
      for (const { key } of ready) {
        const q = this.queues.get(key);
        const popped = q?.shift();
        if (!q || q.length === 0) {
          this.queues.delete(key);
        } else {
          next.push({ seq: q[0]!.msg.seq, key });
        }
        if (popped) {
          this.deliverToService(popped.msg, popped.generation);
        }
      }
      next.sort((a, b) => (a.seq < b.seq ? -1 : a.seq > b.seq ? 1 : 0));
      ready = next;
    }
  }

  private sentOn(
    node: string,
    name: string,
    to: string,
    kind: MessagePayload["kind"],
  ): number | undefined {
    const peerOf = (c: ConnRecord): string => (c.client === node ? c.server : c.client);
    const prefix = `${node}\0`;
    let candidates: number[] = [];
    for (const [k, gen] of this.known.entries()) {
      if (!k.startsWith(prefix)) continue;
      const parts = k.split("\0");
      if (parts[2] !== name) continue;
      const c = this.conns.get(gen);
      if (to.length > 0 && (!c || peerOf(c) !== to)) continue;
      candidates.push(gen);
    }
    candidates.sort((a, b) => a - b);
    const replies = kind === "response" || kind === "ws-accept" || kind === "call-return";
    if (candidates.length > 1 && replies) {
      candidates = candidates.filter((g) => this.conns.get(g)?.server === node);
    }
    const isLive = (g: number): boolean => {
      const c = this.conns.get(g);
      if (!c) return false;
      if (c.open) return true;
      for (const q of this.queues.values()) {
        if (q.some((item) => item.generation === g && item.msg.to === node)) return true;
      }
      return c.method === "WS" && c.gone.size > 0 && c.wsClosed.has(node) && c.wsClosed.size < 2;
    };
    const open = candidates.filter(isLive);
    if (open.length === 1) return open[0];
    if (open.length === 0) {
      if (to.length === 0 && candidates.length > 1) {
        const peers = Array.from(
          new Set(
            candidates
              .map((g) => this.conns.get(g))
              .filter((c): c is ConnRecord => c !== undefined)
              .map(peerOf),
          ),
        ).sort();
        if (peers.length > 1) {
          throw new Error(
            `ReplaySwitch: "${node}" had connections "${name}" with ${peers.join(" and ")}; say which it sends to (to)`,
          );
        }
      }
      return candidates.length > 0 ? candidates[candidates.length - 1] : undefined;
    }
    throw new Error(`ReplaySwitch: ambiguous open connection "${name}" on node "${node}"`);
  }

  private latestAny(node: string, name: string): number | undefined {
    let bestForNode: number | undefined;
    let bestOverall: number | undefined;
    for (const [k, gens] of this.names.entries()) {
      const sep = k.indexOf("\0");
      if (k.slice(sep + 1) !== name) continue;
      for (const g of gens) {
        if (bestOverall === undefined || g > bestOverall) bestOverall = g;
        const c = this.conns.get(g);
        if (c && (c.client === node || c.server === node)) {
          if (bestForNode === undefined || g > bestForNode) bestForNode = g;
        }
      }
    }
    return bestForNode ?? bestOverall;
  }

  private wasEndOf(node: string, name: string): boolean {
    for (const c of this.conns.values()) {
      if (c.name === name && c.gone.has(node)) return true;
    }
    return false;
  }

  /** Absorbs a host reply's dynamic nodes, timers, outgoing messages, and decision logs. */
  absorb(from: string, host: string, reply: SystemReply): void {
    for (const n of reply.nodes) {
      this.addDynamic(host, n.name);
    }
    if (from.length > 0) {
      this.setTimer(from, reply.nextTimerNs);
    }
    for (const [node, t] of Object.entries(reply.timers)) {
      this.setTimer(node, t);
    }
    for (const rawMsg of reply.out) {
      const m: Message = rawMsg.from.length === 0 ? { ...rawMsg, from } : rawMsg;
      this.absorbMessage(m);
    }
  }

  private absorbMessage(m: Message): void {
    let generation: number;
    let msg: Message = m;
    if (messageOpens(m.kind)) {
      if (m.to.length === 0) {
        throw new Error(`ReplaySwitch: message on "${m.conn}" from "${m.from}" has no destination`);
      }
      const toService = this.isService(m.to);
      if (!toService && !this.isNode(m.to)) {
        throw new Error(`ReplaySwitch: "${m.to}" is not a declared node or service`);
      }
      if (!this.linkAllows(m.from, m.to)) {
        throw new Error(`ReplaySwitch: system links do not allow "${m.from}" -> "${m.to}"`);
      }
      let method = "";
      let url = "";
      if (m.kind === "request") {
        method = m.method;
        url = m.url;
      } else if (m.kind === "ws-open") {
        method = "WS";
        url = m.url;
      } else if (m.kind === "call") {
        method = m.method;
        url = m.target;
      } else if (m.kind === "enqueue") {
        method = "QUEUE";
        url = m.queue;
      }
      generation = ++this.generations;
      let serviceConn: number | null = null;
      if (toService) {
        serviceConn = this.nextServiceConnId++;
        this.serviceConns.set(serviceConn, generation);
      }
      const nk = this.nameKey(m.from, m.conn);
      this.known.set(this.knownKey(m.from, m.from, m.conn), generation);
      const older = new Set(this.names.get(nk) ?? []);
      if (older.size > 0) {
        this.dropQueued(
          (q) => !(q.msg.to === m.from && q.msg.conn === m.conn && older.has(q.generation)),
        );
      }
      const list = this.names.get(nk) ?? [];
      list.push(generation);
      this.names.set(nk, list);
      this.conns.set(generation, {
        name: m.conn,
        client: m.from,
        server: m.to,
        method,
        url,
        open: true,
        serviceConn,
        generation,
        gone: new Set(),
        wsClosed: new Set(),
        cut: false,
      });
    } else {
      const knows = this.sentOn(m.from, m.conn, m.to, m.kind);
      const gen = knows ?? this.latestAny(m.from, m.conn);
      if (gen === undefined) {
        throw new Error(`ReplaySwitch: connection "${m.conn}" was never opened`);
      }
      if (knows === undefined && this.wasEndOf(m.from, m.conn)) {
        return;
      }
      const c = this.conns.get(gen)!;
      const other = c.client === m.from ? c.server : c.server === m.from ? c.client : null;
      if (other === null) {
        throw new Error(`ReplaySwitch: "${m.from}" is not an end of connection "${m.conn}"`);
      }
      if (m.to.length === 0) {
        msg = { ...m, to: other };
      } else if (m.to !== other) {
        throw new Error(`ReplaySwitch: connection "${m.conn}" does not reach "${m.to}"`);
      }
      const stale =
        knows === undefined ||
        c.cut ||
        this.latest(c.client, m.conn) !== gen ||
        c.gone.has(msg.from) ||
        c.gone.has(msg.to);
      if (stale) return;
      generation = gen;
    }

    if (this.isService(msg.to)) {
      if (this.isHeld(msg.from, msg.to)) {
        this.enqueue(msg, generation);
      } else {
        this.deliverToService(msg, generation);
      }
    } else {
      this.enqueue(msg, generation);
    }
  }

  private deliverToService(m: Message, generation: number): void {
    this.recordDelivery(m, this.labelFor(m, generation));
    if (messageOpens(m.kind)) {
      this.known.set(this.knownKey(m.to, m.from, m.conn), generation);
    }
    const c = this.conns.get(generation);
    const serviceConn = c?.serviceConn ?? null;
    if (m.kind === "request" && serviceConn !== null) {
      const count = (this.serviceCallCounts.get(m.to) ?? 0) + 1;
      this.serviceCallCounts.set(m.to, count);
      this.openServiceReqs.push({
        id: `${m.to}#${count}`,
        serviceConn,
        generation,
        service: m.to,
        method: m.method.toUpperCase(),
        path: extractUrlPath(m.url),
        headers: normalizeRequestHeaders(m.headers),
        body: m.body,
        open: true,
        streaming: false,
      });
    } else if (m.kind === "reset") {
      if (c) c.open = false;
      if (serviceConn !== null) {
        for (const req of this.openServiceReqs) {
          if (req.serviceConn === serviceConn) {
            req.open = false;
            this.framing.delete(req.id);
          }
        }
      }
    }
  }

  isServiceConnOpen(serviceConn: number): boolean {
    const gen = this.serviceConns.get(serviceConn);
    if (gen === undefined) return false;
    const c = this.conns.get(gen);
    return c !== undefined && c.open && this.knownBy(c.client, c.client, c.name) === c.generation;
  }

  /** Cuts open connections between `a` and `b` (or all connections of `a` when `b` is omitted). */
  cut(a: string, b?: string, aGone = false): void {
    this.cutExcept(a, b, aGone, new Set());
  }

  /** Evicts `node`: its connections are cut, except those it knows by a name in `kept`. */
  evict(node: string, kept: readonly string[]): void {
    const gens = [...this.known].filter(([k]) => k.startsWith(`${node}\0`) && kept.includes(k.split("\0")[2]!)).map(([, gen]) => gen);
    this.cutExcept(node, undefined, true, new Set(gens));
  }

  private cutExcept(a: string, b: string | undefined, aGone: boolean, kept: ReadonlySet<number>): void {
    const between = (c: ConnRecord): boolean => {
      const hasA = c.client === a || c.server === a;
      if (!hasA) return false;
      if (b === undefined) return true;
      return c.client === b || c.server === b;
    };
    const openGens: number[] = [];
    for (const [gen, c] of this.conns.entries()) {
      if (c.open && between(c) && !kept.has(gen)) openGens.push(gen);
    }
    for (const gen of openGens) {
      const c = this.conns.get(gen)!;
      c.open = false;
      c.cut = true;
      if (c.serviceConn !== null) {
        for (const req of this.openServiceReqs) {
          if (req.serviceConn === c.serviceConn) {
            req.open = false;
            this.framing.delete(req.id);
          }
        }
      }
      this.dropQueued((q) => !(q.msg.conn === c.name && q.generation === gen));
      const pairs: ReadonlyArray<[string, string]> = [
        [c.client, c.server],
        [c.server, c.client],
      ];
      for (const [to, from] of pairs) {
        if (aGone && to === a) continue;
        if (
          this.isService(to) ||
          this.knownBy(to, c.client, c.name) !== gen ||
          c.wsClosed.has(to)
        ) {
          continue;
        }
        this.enqueue(
          { conn: c.name, from, to, kind: "reset", reason: "cut" },
          gen,
        );
      }
    }
    if (aGone) {
      for (const [gen, c] of this.conns) {
        if ((c.client === a || c.server === a) && !kept.has(gen)) c.gone.add(a);
      }
      for (const [k, gen] of [...this.known]) {
        if (k.startsWith(`${a}\0`) && !kept.has(gen)) this.known.delete(k);
      }
      this.dropQueued(
        (q) => kept.has(q.generation) || (q.msg.to !== a && (q.msg.from !== a || q.msg.kind === "reset")),
      );
      this.timerSeq.delete(a);
      this.nextTimerMap.delete(a);
    }
  }

  // -------------------------------------------------------------------------------------------
  // Fake-service delivery helpers

  private findOpenServiceRequest(
    service: string,
    method: string,
    reqPath: string,
    occurrence = 0,
  ): OpenServiceRequest {
    const wantMethod = method.toUpperCase();
    const matches = this.openServiceReqs.filter(
      (r) =>
        r.open &&
        r.service === service &&
        r.method === wantMethod &&
        r.path === reqPath &&
        this.isServiceConnOpen(r.serviceConn),
    );
    const chosen = matches[occurrence];
    if (!chosen) {
      const openSummary = this.openServiceReqs
        .filter((r) => r.open && r.service === service && this.isServiceConnOpen(r.serviceConn))
        .map((r) => `${r.method} ${r.path}`)
        .join(", ");
      throw new Error(
        `service("${service}"): no open request matching ${wantMethod} ${reqPath} (occurrence ${occurrence}); open: [${openSummary}]`,
      );
    }
    return chosen;
  }

  /** The open service request with this call id. */
  private requestById(call: string): OpenServiceRequest {
    const req = this.openServiceReqs.find(
      (r) => r.id === call && r.open && this.isServiceConnOpen(r.serviceConn),
    );
    if (!req) throw new Error(`no open service call ${call}`);
    return req;
  }

  /** Enqueues a full non-streaming HTTP response for an open service request. */
  private enqueueResponseFor(
    req: OpenServiceRequest,
    status: number,
    headers: Readonly<Record<string, HeaderValue>>,
    body: Body,
    stream = false,
  ): void {
    const c = this.conns.get(req.generation)!;
    this.enqueue(
      {
        conn: c.name,
        from: c.server,
        to: c.client,
        kind: "response",
        status,
        headers: normalizeHeaders(headers),
        ...(stream ? { stream: true as const } : { body }),
      },
      req.generation,
    );
    if (!stream) {
      req.open = false;
      this.framing.delete(req.id);
    }
  }

  /**
   * Enqueues frames for an open service request. A `partial` adds to the call's buffered bytes, and
   * any other frame is made of them, so it empties the buffer.
   */
  private enqueueFramesFor(req: OpenServiceRequest, frames: readonly ServiceWireFrame[]): void {
    const c = this.conns.get(req.generation)!;
    let closed = false;
    for (const frame of frames) {
      const framing = this.framing.get(req.id);
      if (frame.kind === "partial") {
        const body = Buffer.from(frame.body);
        if (framing === undefined) {
          const next = emptyFraming();
          appendFramingPart(next, body);
          this.framing.set(req.id, next);
        } else {
          appendFramingPart(framing, body);
        }
        continue;
      }
      if (framing !== undefined) clearFramingParts(framing);
      if (frame.kind === "head") {
        req.streaming = true;
        this.framing.set(req.id, emptyFraming(isChunked(normalizeHeaders(frame.headers))));
        this.enqueue(
          {
            conn: c.name,
            from: c.server,
            to: c.client,
            kind: "response",
            status: frame.status ?? 200,
            headers: normalizeHeaders(frame.headers),
            stream: true,
          },
          req.generation,
        );
      } else if (frame.kind === "chunk") {
        req.streaming = true;
        this.enqueue({ conn: c.name, from: c.server, to: c.client, kind: "chunk", body: encodeBody(frame.body) }, req.generation);
      } else if (frame.kind === "end") {
        this.enqueue({ conn: c.name, from: c.server, to: c.client, kind: "end" }, req.generation);
        closed = true;
      } else {
        this.enqueue({ conn: c.name, from: c.server, to: c.client, kind: "reset", reason: "cut" }, req.generation);
        closed = true;
      }
    }
    if (closed) {
      req.open = false;
      this.framing.delete(req.id);
    }
  }

  /**
   * Streams one `send` part's HTTP/1.1 bytes to the caller as the Rust fabric does: a head first,
   * once it is whole (it says whether the body is chunked), then the body, de-chunked when it is,
   * ending the call at the terminating chunk. What isn't a whole head or chunk yet waits for more.
   */
  private replySend(req: OpenServiceRequest, raw: Buffer): void {
    const framing = this.framing.get(req.id);
    if (framing === undefined && raw.length === 0) return;
    let chunked = framing?.chunked;
    let inTrailers = framing?.inTrailers ?? false;
    if (chunked === undefined) {
      if (!hasBoundarySince(framing?.parts ?? [], framing?.len ?? 0, framing?.checkedLen ?? 0, raw, HEAD_END)) {
        const next = framing ?? emptyFraming();
        appendFramingPart(next, raw);
        next.checkedLen = next.len;
        if (framing === undefined) this.framing.set(req.id, next);
        return;
      }
    } else if (chunked && framing !== undefined) {
      if (framing.need !== undefined && framing.len + raw.length < framing.need) {
        appendFramingPart(framing, raw);
        return;
      }
      if (framing.need === undefined && !hasBoundarySince(framing.parts, framing.len, framing.checkedLen, raw, CRLF)) {
        appendFramingPart(framing, raw);
        framing.checkedLen = framing.len;
        return;
      }
    }

    const prevChecked = framing?.checkedLen ?? 0;
    const joined =
      framing === undefined || framing.len === 0
        ? raw
        : raw.length === 0
          ? framing.parts.length === 1
            ? framing.parts[0]!
            : Buffer.concat(framing.parts, framing.len)
          : Buffer.concat([...framing.parts, raw], framing.len + raw.length);
    let buf = joined;
    const frames: ServiceWireFrame[] = [];
    let ended = false;
    let need: number | undefined;
    try {
      const searchFrom = Math.max(0, prevChecked - 3);
      const split = chunked === undefined ? buf.indexOf("\r\n\r\n", searchFrom) : -1;
      if (split !== -1) {
        const head = parseHead(buf.subarray(0, split));
        frames.push({ kind: "head", ...head });
        chunked = isChunked(head.headers);
        inTrailers = false;
        buf = buf.subarray(split + 4);
      }
      if (chunked !== undefined) {
        const out = chunked
          ? dechunk(buf, inTrailers)
          : { data: buf, rest: Buffer.alloc(0), ended: false, inTrailers: false, left: 0, need: undefined };
        if (out.ended && out.rest.length > 0) throw new Error(`${out.rest.length} bytes after the last chunk`);
        if (out.data.length > 0) frames.push({ kind: "chunk", body: bodyOf(out.data) });
        if (out.ended) {
          frames.push({ kind: "end" });
          ended = true;
        }
        buf = out.rest;
        inTrailers = out.inTrailers;
        need = out.need;
      }
    } catch (err) {
      throw new Error(`service call ${req.id}: ${(err as Error).message}`);
    }
    if (frames.length > 0) this.enqueueFramesFor(req, frames);
    if (!ended) {
      const cur = this.framing.get(req.id) ?? emptyFraming(chunked);
      const rest = buf.length > 0 && buf.length < joined.length ? Buffer.from(buf) : buf;
      cur.chunked = chunked;
      cur.parts = rest.length > 0 ? [rest] : [];
      cur.len = rest.length;
      cur.checkedLen = chunked === undefined || (chunked === true && need === undefined) ? rest.length : 0;
      cur.inTrailers = inTrailers;
      cur.need = need;
      this.framing.set(req.id, cur);
    }
  }

  /**
   * The part a test's own `act` gets for `frames`: the one `send` that streams them, since `act`
   * knows only the parts `tear test` gives it. Frames that no one send can stream, which only a
   * handwritten test has, stay as they are.
   */
  sendPart(call: string, frames: readonly ServiceWireFrame[]): unknown {
    const asFrames = { kind: "frames", frames };
    if (!/^(head )?(chunk )?(end |partial )?$/.test(frames.map((f) => f.kind + " ").join(""))) return asFrames;
    const framing = this.framing.get(call);
    let chunked = framing?.chunked;
    const out: Buffer[] = [];
    for (const frame of frames) {
      if (frame.kind === "head") {
        if (chunked !== undefined) return asFrames;
        const headers = normalizeHeaders(frame.headers);
        chunked = isChunked(headers);
        const lines = Object.entries(headers).flatMap(([k, v]) => headerValues(v).map((one) => `${k}: ${one}\r\n`));
        out.push(Buffer.from(`HTTP/1.1 ${frame.status ?? 200} \r\n${lines.join("")}\r\n`));
      } else if (frame.kind === "chunk") {
        const body = Buffer.from(frame.body);
        if (chunked === undefined || body.length === 0) return asFrames;
        out.push(chunked ? Buffer.concat([Buffer.from(body.length.toString(16) + "\r\n"), body, Buffer.from("\r\n")]) : body);
      } else if (frame.kind === "partial") {
        if (chunked === false) return asFrames;
        out.push(Buffer.from(frame.body));
      } else {
        if (!chunked) return asFrames;
        out.push(Buffer.from("0\r\n\r\n"));
      }
    }
    // The bytes of a decoded frame are all in the part, so the ones buffered for it must not come first.
    if (framing !== undefined && frames.length > 0 && frames[0]!.kind !== "partial") clearFramingParts(framing);
    const body = bodyOf(Buffer.concat(out));
    return typeof body === "string" ? { kind: "send", text: body } : { kind: "send", bytes: [...body] };
  }

  /** Answers the open service call `call` with one reply part, through the service that owns it. */
  replyService(service: string, call: string, part: unknown): void {
    const req = this.requestById(call);
    // A reply may only be delivered through the service the call was opened on.
    if (req.service !== service) {
      throw new Error(`call ${call} belongs to service ${req.service}, not ${service}`);
    }
    if (typeof part !== "object" || part === null || Array.isArray(part)) {
      throw new Error(`service call ${call}: a reply part must be an object`);
    }
    const p = part as Record<string, unknown>;
    const kind = p["kind"];
    if (kind === "respond") {
      if (
        p["bytes"] === undefined &&
        (typeof p["json"] !== "undefined" ||
          typeof p["status"] === "number" ||
          (typeof p["headers"] === "object" && p["headers"] !== null) ||
          typeof p["body"] === "string" ||
          p["body"] instanceof Uint8Array)
      ) {
        assertReplyKeys(call, p, RESPOND_SPEC_KEYS);
        const headers = normalizeHeaders(
          typeof p["headers"] === "object" && p["headers"] !== null
            ? (p["headers"] as Readonly<Record<string, HeaderValue>>)
            : undefined,
        );
        let body: Body = { text: typeof p["text"] === "string" ? p["text"] : "" };
        if (typeof p["json"] !== "undefined") {
          body = jsonBody(p["json"], headers);
        } else if (typeof p["body"] === "string") {
          body = { text: p["body"] };
        } else if (p["body"] instanceof Uint8Array) {
          body = { bytes: Buffer.from(p["body"]).toString("base64") };
        }
        this.enqueueResponseFor(req, typeof p["status"] === "number" ? p["status"] : 200, headers, body);
        return;
      }
      assertReplyKeys(call, p, RAW_PART_KEYS, p["bytes"] === undefined);
      const raw = partBytes(call, p);
      if (raw !== undefined) {
        let parsed: ReturnType<typeof parseResponse>;
        try {
          parsed = parseResponse(raw);
        } catch (err) {
          throw new Error(`service call ${call}: ${(err as Error).message}`);
        }
        this.enqueueResponseFor(req, parsed.status, parsed.headers, encodeBody(bodyOf(parsed.body)));
        return;
      }
      throw new Error(`service call ${call}: a respond part needs text, json or bytes`);
    }
    if (kind === "send") {
      assertReplyKeys(call, p, RAW_PART_KEYS);
      const raw = partBytes(call, p);
      if (raw === undefined) throw new Error(`service call ${call}: a send part needs text or bytes`);
      this.replySend(req, raw);
      return;
    }
    if (kind === "end" || kind === "cut") {
      assertReplyKeys(call, p, RAW_PART_KEYS);
      if (p["text"] != null || p["bytes"] != null) {
        throw new Error(`service call ${call}: a reply part's 'text' or 'bytes' comes only with respond or send`);
      }
      this.enqueueFramesFor(req, [{ kind }]);
      return;
    }
    if (kind === "head") {
      this.enqueueFramesFor(req, [
        {
          kind: "head",
          ...(typeof p["status"] === "number" ? { status: p["status"] } : {}),
          ...(typeof p["headers"] === "object" && p["headers"] !== null ? { headers: p["headers"] as Record<string, HeaderValue> } : {}),
        },
      ]);
      return;
    }
    if (kind === "frames") {
      if (!Array.isArray(p["frames"])) throw new Error(`service call ${call}: frames must be an array`);
      this.enqueueFramesFor(req, p["frames"] as ServiceWireFrame[]);
      return;
    }
    if (typeof p["status"] === "number" || typeof p["json"] !== "undefined" || typeof p["text"] === "string" || typeof p["body"] === "string") {
      const own = p["headers"];
      const headers = normalizeHeaders(
        typeof own === "object" && own !== null && !Array.isArray(own)
          ? (own as Readonly<Record<string, HeaderValue>>)
          : undefined,
      );
      // Match servicePart/responsePart: plain responses don't carry Transfer-Encoding or caller framing headers.
      delete headers["content-length"];
      delete headers["transfer-encoding"];
      delete headers["connection"];
      let body: Body;
      if (typeof p["json"] !== "undefined") {
        body = jsonBody(p["json"], headers);
      } else if (typeof p["body"] === "string") body = { text: p["body"] };
      else body = { text: typeof p["text"] === "string" ? p["text"] : "" };
      this.enqueueResponseFor(req, typeof p["status"] === "number" ? p["status"] : 200, headers, body);
      return;
    }
    throw new Error(`service call ${call}: unknown reply part ${String(kind)}`);
  }

  /** Enqueues a full non-streaming HTTP response from `service` back to the caller. */
  enqueueServiceResponse(
    service: string,
    method: string,
    reqPath: string,
    reply: ServiceReplySpec,
    occurrence = 0,
  ): void {
    const req = this.findOpenServiceRequest(service, method, reqPath, occurrence);
    const headers = normalizeHeaders(reply.headers);
    let body: Body;
    if (reply.json !== undefined) {
      body = jsonBody(reply.json, headers);
    } else if (reply.body !== undefined) {
      body = encodeBody(reply.body);
    } else {
      body = { text: "" };
    }
    this.enqueueResponseFor(req, reply.status ?? 200, headers, body);
  }

  /** Enqueues one or more streaming wire frames from `service` in a single model step. */
  enqueueServiceFrames(
    service: string,
    method: string,
    reqPath: string,
    frames: readonly ServiceWireFrame[],
    occurrence = 0,
  ): void {
    this.enqueueFramesFor(this.findOpenServiceRequest(service, method, reqPath, occurrence), frames);
  }

  /** Asserts that no un-aborted open requests remain on `service` (for `CallNotAborted` checks). */
  assertNoOpenRequests(service: string): void {
    const open = this.openServiceReqs.filter(
      (r) => r.open && r.service === service && this.isServiceConnOpen(r.serviceConn),
    );
    if (open.length > 0) {
      const desc = open.map((r) => `${r.method} ${r.path}`).join(", ");
      throw new Error(`service("${service}"): expected no open requests, but found ${open.length}: ${desc}`);
    }
  }
}

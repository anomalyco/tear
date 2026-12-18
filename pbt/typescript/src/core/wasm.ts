import { readFileSync } from "node:fs";
import { Reader } from "./codec.ts";

/** The ABI version this wrapper speaks (`ABI_VERSION` in `crates/tear-pbt-ffi`). */
export const ABI_VERSION = 2;

/** The status a call returns when it fails; the output's message says why. */
const ERROR = 0xFFFFFFFF;

/** The module's exports (`crates/tear-pbt-ffi`), every name prefixed `tear_pbt_`. */
interface RawExports {
  readonly memory: WebAssembly.Memory;
  tear_pbt_abi_version(): number;
  tear_pbt_scratch(bytes: number): number;
  tear_pbt_out_ptr(): number;
  tear_pbt_prng_fill(state: bigint, n: number): bigint;
  tear_pbt_prng_skip(state: bigint, n: bigint): bigint;
  tear_pbt_derive_subseed(seed: bigint, index: bigint, tag: bigint): bigint;
  tear_pbt_mix(x: bigint): bigint;
  tear_pbt_rank_of(value: bigint, width: bigint, toward: bigint): bigint;
  tear_pbt_value_of_rank(rank: bigint, width: bigint, toward: bigint): bigint;
  tear_pbt_replay_clamp(value: bigint, width: bigint, toward: bigint, newWidth: bigint, newToward: bigint): bigint;
  tear_pbt_token_encode(words: number, len: number): number;
  tear_pbt_token_decode(len: number): number;
  tear_pbt_sanitize_test_id(len: number): number;
  tear_pbt_run_new(len: number): number;
  tear_pbt_run_next(handle: number): number;
  tear_pbt_run_report(handle: number, words: number, len: number): number;
  tear_pbt_run_free(handle: number): void;
  tear_pbt_shrink_new(words: number, len: number): number;
  tear_pbt_shrink_next(handle: number): number;
  tear_pbt_shrink_report(handle: number, words: number, len: number): number;
  tear_pbt_shrink_free(handle: number): void;
  tear_pbt_archive_new(): number;
  tear_pbt_archive_free(handle: number): void;
  tear_pbt_archive_merge(handle: number, words: number, len: number): number;
  tear_pbt_archive_propose(handle: number, masterSeed: bigint, step: number): number;
  tear_pbt_archive_best(handle: number): number;
}

export const WASM_URL = new URL("./tear_pbt.wasm", import.meta.url);

const raw = new WebAssembly.Instance(new WebAssembly.Module(readFileSync(WASM_URL)), {})
  .exports as unknown as RawExports;

if (raw.tear_pbt_abi_version() !== ABI_VERSION) {
  throw new Error(
    "@anomaly/tear/pbt: src/core/tear_pbt.wasm speaks ABI " + String(raw.tear_pbt_abi_version()) +
      ", this wrapper speaks " + String(ABI_VERSION) + ": rebuild it with bun run build:wasm",
  );
}

/** Throws the call's error if `status` (a `u32` the module returned) says it failed. */
function check(status: number): number {
  const s = status >>> 0;
  if (s === ERROR) throw new RangeError(receive().msg.str());
  return s;
}

/** Throws the call's error if `handle` is 0. */
function handle(h: number): number {
  if (h >>> 0 === 0) throw new RangeError(lastMessage());
  return h >>> 0;
}

/**
 * The last call's message, or "" when no call has written one on this thread: a 0 handle from a
 * core that wrote no reason must not read bytes it never wrote.
 */
function lastMessage(): string {
  const ptr = core.out_ptr();
  if (ptr === 0) return "";
  const header = new Uint32Array(core.memory.buffer, ptr, 2);
  return header[0] === 0 && header[1] === 0 ? "" : receive().msg.str();
}

/**
 * The module, with each call's failure (bad input) thrown as a `RangeError` carrying its reason.
 * It is compiled and instantiated synchronously when `@tear/pbt` loads, so `check()` stays
 * synchronous for synchronous properties. See `docs/architecture/pbt-bindings.md` for the ABI.
 */
export const core = {
  get memory(): WebAssembly.Memory {
    return raw.memory;
  },
  scratch: (bytes: number): number => {
    const ptr = raw.tear_pbt_scratch(bytes);
    if (ptr === 0) throw new RangeError(receive().msg.str());
    return ptr;
  },
  out_ptr: (): number => raw.tear_pbt_out_ptr(),
  prng_fill: (state: bigint, n: number): bigint => raw.tear_pbt_prng_fill(state, n),
  prng_skip: (state: bigint, n: bigint): bigint => raw.tear_pbt_prng_skip(state, n),
  derive_subseed: (seed: bigint, index: bigint, tag: bigint): bigint => raw.tear_pbt_derive_subseed(seed, index, tag),
  mix: (x: bigint): bigint => raw.tear_pbt_mix(x),
  rank_of: (v: bigint, w: bigint, t: bigint): bigint => raw.tear_pbt_rank_of(v, w, t),
  value_of_rank: (r: bigint, w: bigint, t: bigint): bigint => raw.tear_pbt_value_of_rank(r, w, t),
  replay_clamp: (v: bigint, w: bigint, t: bigint, nw: bigint, nt: bigint): bigint =>
    raw.tear_pbt_replay_clamp(v, w, t, nw, nt),
  token_encode: (words: number, len: number): number => check(raw.tear_pbt_token_encode(words, len)),
  token_decode: (len: number): number => check(raw.tear_pbt_token_decode(len)),
  sanitize_test_id: (len: number): number => check(raw.tear_pbt_sanitize_test_id(len)),
  run_new: (len: number): number => handle(raw.tear_pbt_run_new(len)),
  run_next: (h: number): number => check(raw.tear_pbt_run_next(h)),
  run_report: (h: number, words: number, len: number): number => check(raw.tear_pbt_run_report(h, words, len)),
  run_free: (h: number): void => raw.tear_pbt_run_free(h),
  shrink_new: (words: number, len: number): number => handle(raw.tear_pbt_shrink_new(words, len)),
  shrink_next: (h: number): number => check(raw.tear_pbt_shrink_next(h)),
  shrink_report: (h: number, words: number, len: number): number => check(raw.tear_pbt_shrink_report(h, words, len)),
  shrink_free: (h: number): void => raw.tear_pbt_shrink_free(h),
  archive_new: (): number => handle(raw.tear_pbt_archive_new()),
  archive_free: (h: number): void => raw.tear_pbt_archive_free(h),
  archive_merge: (h: number, words: number, len: number): number => check(raw.tear_pbt_archive_merge(h, words, len)),
  archive_propose: (h: number, master: bigint, step: number): number => check(raw.tear_pbt_archive_propose(h, master, step)),
  archive_best: (h: number): number => check(raw.tear_pbt_archive_best(h)),
};

const EMPTY_WORDS = new BigUint64Array(0);
const EMPTY_BYTES = new Uint8Array(0);

/** Views over the module's memory. Growing the memory replaces its buffer, so they follow it. */
let memBuffer: ArrayBufferLike | null = null;
let mem8 = EMPTY_BYTES;
let mem32 = new Uint32Array(0);
let mem64 = EMPTY_WORDS;
function views(): void {
  const buffer = core.memory.buffer;
  if (buffer === memBuffer) return;
  memBuffer = buffer;
  mem8 = new Uint8Array(buffer);
  mem32 = new Uint32Array(buffer);
  mem64 = new BigUint64Array(buffer);
}

/**
 * Puts a call's input in the scratch area: `count` words of `words` (atoms as value, width,
 * shrink-toward triples), then `msg`. Returns the word count, for the call.
 */
export function send(msg: Uint8Array = EMPTY_BYTES, words: BigUint64Array = EMPTY_WORDS, count = words.length): number {
  const ptr = core.scratch(count * 8 + msg.length);
  views();
  if (count > 0) mem64.set(count === words.length ? words : words.subarray(0, count), ptr / 8);
  if (msg.length > 0) mem8.set(msg, ptr + count * 8);
  return count;
}

/**
 * The last call's output: its words (copied) and a reader over its message. With `borrow`, the
 * reader reads the output area in place, so it is valid only until the next call into the module.
 */
export function receive(borrow = false): { readonly words: BigUint64Array; readonly msg: Reader } {
  const ptr = core.out_ptr();
  views();
  const count = mem32[ptr / 4]!;
  const len = mem32[ptr / 4 + 1]!;
  const words = count === 0 ? EMPTY_WORDS : mem64.slice(ptr / 8 + 1, ptr / 8 + 1 + count);
  const start = ptr + 8 + count * 8;
  const msg = borrow ? mem8.subarray(start, start + len) : mem8.slice(start, start + len);
  return { words, msg: new Reader(msg) };
}

/** A `u64` returned by the module (WebAssembly `i64` arrives signed). */
export function u64(v: bigint): bigint {
  return BigInt.asUintN(64, v);
}

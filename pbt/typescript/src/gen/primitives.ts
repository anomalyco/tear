import { MASK64 } from "../core/prng.ts";
import { drawShared } from "../engine/copy.ts";
import { ChoiceSource } from "../engine/source.ts";
import { Gen } from "./gen-core.ts";

export const I64_MIN = -(1n << 63n);
export const I64_MAX = (1n << 63n) - 1n;
export const U64_MIN = 0n;
export const U64_MAX = MASK64;

export const DEFAULT_INT_EDGES: readonly bigint[] = [
  1n,
  -1n,
  127n,
  -128n,
  255n,
  32767n,
  -32768n,
  65535n,
  2147483647n,
  -2147483648n,
  4294967295n,
];

export function drawBigIntRange(
  src: ChoiceSource,
  minVal: bigint,
  maxVal: bigint,
  origin?: bigint,
  edgeConstants: readonly bigint[] = DEFAULT_INT_EDGES,
): bigint {
  if (minVal > maxVal) {
    throw new RangeError("min (" + minVal.toString() + ") > max (" + maxVal.toString() + ")");
  }
  const span = maxVal - minVal;
  if (span > MASK64) {
    throw new RangeError("Integer span exceeds 2^64 - 1: " + span.toString());
  }
  const orig =
    origin !== undefined
      ? origin
      : minVal > 0n
        ? minVal
        : maxVal < 0n
          ? maxVal
          : 0n;
  if (orig < minVal || orig > maxVal) {
    throw new RangeError(
      "origin (" + orig.toString() + ") outside [" + minVal.toString() + ", " + maxVal.toString() + "]",
    );
  }
  const width = span === MASK64 ? 0n : span + 1n;
  const shrinkToward = orig - minVal;
  if (width === 1n) {
    src.drawAtom(1n, 0n);
    return minVal;
  }

  if (src.isExploring && src.biasEnabled) {
    const rng = src.rng!;
    if (rng.below(8n) === 0n) {
      const rawCandidates: bigint[] = [orig, minVal, maxVal, orig + 1n, orig - 1n, ...edgeConstants];
      const edges: bigint[] = [];
      const seen = new Set<bigint>();
      for (let i = 0; i < rawCandidates.length; i++) {
        const c = rawCandidates[i]!;
        if (c >= minVal && c <= maxVal && !seen.has(c)) {
          seen.add(c);
          edges.push(c);
        }
      }
      const chosen = edges[Number(rng.below(BigInt(edges.length)))]!;
      src.recordExploredAtom(chosen - minVal, width, shrinkToward);
      return chosen;
    }
  }

  const offset = src.drawAtom(width, shrinkToward);
  return minVal + offset;
}

export function drawBool(src: ChoiceSource, p = 0.5): boolean {
  if (Number.isNaN(p) || p < 0 || p > 1) {
    throw new RangeError("bool probability p must be in [0, 1], got " + String(p));
  }
  if (p <= 0.0) {
    src.drawAtom(1n, 0n);
    return false;
  }
  if (p >= 1.0) {
    src.drawAtom(1n, 0n);
    return true;
  }
  if (p === 0.5 || !src.isExploring) {
    return src.drawAtom(2n, 0n) === 1n;
  }
  const b = src.rng!.chance(p) ? 1n : 0n;
  src.recordExploredAtom(b, 2n, 0n);
  return b === 1n;
}

/**
 * Always `value`, drawing nothing (§4.7). Plain objects, arrays, `Map`, `Set`, `Date` and binary
 * data are copied for each draw, unless frozen, so a property can change its argument. Literal types are kept, so `constant("small")` is
 * `Gen<"small">` and can discriminate a union inside `gen.record`.
 */
export function constant<const T>(value: T): Gen<T> {
  return new Gen<T>((src) => drawShared(value, src.snapshots));
}

export interface BoolOptions {
  p?: number;
}

export function bool(pOrOpts?: number | BoolOptions): Gen<boolean> {
  const p = typeof pOrOpts === "number" ? pOrOpts : (pOrOpts?.p ?? 0.5);
  if (Number.isNaN(p) || p < 0 || p > 1) {
    throw new RangeError("bool probability p must be in [0, 1], got " + String(p));
  }
  return new Gen<boolean>((src) => drawBool(src, p));
}

export interface IntOptions {
  min?: number;
  max?: number;
  origin?: number;
}

export function int(opts?: IntOptions): Gen<number>;
export function int(min: number, max: number, origin?: number): Gen<number>;
export function int(minOrOpts?: number | IntOptions, maxArg?: number, originArg?: number): Gen<number> {
  let minVal: number;
  let maxVal: number;
  let originVal: number | undefined;
  if (typeof minOrOpts === "number") {
    if (maxArg === undefined) {
      throw new TypeError(
        "gen.int(min) is ambiguous: pass gen.int(min, max) or gen.int({ min, max })",
      );
    }
    minVal = minOrOpts;
    maxVal = maxArg;
    originVal = originArg;
  } else {
    if (maxArg !== undefined || originArg !== undefined) {
      throw new TypeError(
        "gen.int cannot mix an options object with min/max arguments: pass gen.int(min, max, origin) or gen.int({ min, max, origin })",
      );
    }
    minVal = minOrOpts?.min ?? Number.MIN_SAFE_INTEGER;
    maxVal = minOrOpts?.max ?? Number.MAX_SAFE_INTEGER;
    originVal = minOrOpts?.origin;
  }
  if (!Number.isSafeInteger(minVal) || !Number.isSafeInteger(maxVal)) {
    throw new RangeError(
      "gen.int bounds must be safe JS integers in [MIN_SAFE_INTEGER, MAX_SAFE_INTEGER]; use gen.int64 / gen.uint64 for 64-bit bigint ranges",
    );
  }
  if (originVal !== undefined && !Number.isSafeInteger(originVal)) {
    throw new RangeError("gen.int origin must be a safe JS integer");
  }
  if (minVal > maxVal) {
    throw new RangeError("gen.int min (" + String(minVal) + ") > max (" + String(maxVal) + ")");
  }
  const minBig = BigInt(minVal);
  const maxBig = BigInt(maxVal);
  const origBig = originVal !== undefined ? BigInt(originVal) : undefined;
  if (origBig !== undefined && (origBig < minBig || origBig > maxBig)) {
    throw new RangeError("gen.int origin outside [min, max]");
  }
  return new Gen<number>((src) => Number(drawBigIntRange(src, minBig, maxBig, origBig)));
}

export interface BigIntRangeOptions {
  min?: bigint;
  max?: bigint;
  origin?: bigint;
}

export function int64(opts?: BigIntRangeOptions): Gen<bigint> {
  const minVal = opts?.min ?? I64_MIN;
  const maxVal = opts?.max ?? I64_MAX;
  const origVal = opts?.origin;
  if (minVal < I64_MIN || maxVal > I64_MAX || minVal > maxVal) {
    throw new RangeError("gen.int64 bounds must satisfy -2^63 <= min <= max <= 2^63 - 1");
  }
  if (origVal !== undefined && (origVal < minVal || origVal > maxVal)) {
    throw new RangeError("gen.int64 origin outside [min, max]");
  }
  return new Gen<bigint>((src) => drawBigIntRange(src, minVal, maxVal, origVal));
}

export function uint64(opts?: BigIntRangeOptions): Gen<bigint> {
  const minVal = opts?.min ?? U64_MIN;
  const maxVal = opts?.max ?? U64_MAX;
  const origVal = opts?.origin;
  if (minVal < U64_MIN || maxVal > U64_MAX || minVal > maxVal) {
    throw new RangeError("gen.uint64 bounds must satisfy 0 <= min <= max <= 2^64 - 1");
  }
  if (origVal !== undefined && (origVal < minVal || origVal > maxVal)) {
    throw new RangeError("gen.uint64 origin outside [min, max]");
  }
  return new Gen<bigint>((src) => drawBigIntRange(src, minVal, maxVal, origVal));
}

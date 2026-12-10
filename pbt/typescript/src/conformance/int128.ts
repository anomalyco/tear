import { MASK64 } from "../core/prng.ts";
import { SpanKind } from "../engine/atom.ts";
import { type ChoiceSource } from "../engine/source.ts";
import { DEFAULT_INT_EDGES, drawBigIntRange } from "../gen/primitives.ts";

/** 128-bit integer ranges (§4.3.1): one atom when the span fits 64 bits, else a high/low atom pair. */

export const I128_MIN = -(1n << 127n);
export const I128_MAX = (1n << 127n) - 1n;
export const U128_MAX = (1n << 128n) - 1n;
const MASK128 = U128_MAX;

/** Extra signed candidates of a wide range, after §4.3's narrow edge list. */
const WIDE_I128_EDGES: readonly bigint[] = [
  (1n << 63n) - 1n,
  -(1n << 63n),
  MASK64,
  1n << 96n,
  -(1n << 96n),
  I128_MAX,
  I128_MIN,
];

/** Extra unsigned candidates of a range, after the origin, bounds and origin ± 1. */
const WIDE_U128_EDGES: readonly bigint[] = [
  1n,
  127n,
  255n,
  32767n,
  65535n,
  MASK64,
  1n << 127n,
  MASK128,
];

function clampOrigin(minVal: bigint, maxVal: bigint): bigint {
  return minVal > 0n ? minVal : maxVal < 0n ? maxVal : 0n;
}

function hiWidth(hiMax: bigint): bigint {
  return hiMax === MASK64 ? 0n : hiMax + 1n;
}

function loWidth(hiMax: bigint, loMax: bigint, hi: bigint): bigint {
  return hi < hiMax ? 0n : (loMax + 1n) & MASK64;
}

function loShrinkToward(hi: bigint, hiZ: bigint, loZ: bigint): bigint {
  if (hi < hiZ) return MASK64;
  if (hi === hiZ) return loZ;
  return 0n;
}

function recordWide(
  src: ChoiceSource,
  hiMax: bigint,
  loMax: bigint,
  offset: bigint,
  hiZ: bigint,
  loZ: bigint,
): void {
  const hi = offset >> 64n;
  const lo = offset & MASK64;
  src.recordExploredAtom(hi, hiWidth(hiMax), hiZ);
  src.recordExploredAtom(lo, loWidth(hiMax, loMax, hi), loShrinkToward(hi, hiZ, loZ));
}

/**
 * Draws an offset in `[0, span]` for a span wider than `2^64 - 1` (§4.3.1): one `Custom` span,
 * a high atom, and a low atom whose width and shrink target depend on the high bucket.
 * Exploration rejection-samples so the partial top bucket keeps its true weight.
 */
function drawWideOffset(src: ChoiceSource, span: bigint, z: bigint, edges: readonly bigint[]): bigint {
  const sp = src.beginSpan(SpanKind.Custom);
  try {
    const hiMax = span >> 64n;
    const loMax = span & MASK64;
    const hiZ = z >> 64n;
    const loZ = z & MASK64;
    if (edges.length > 0 && src.isExploring && src.biasEnabled) {
      const rng = src.rng!;
      if (rng.below(8n) === 0n) {
        const chosen = edges[Number(rng.below(BigInt(edges.length)))]!;
        recordWide(src, hiMax, loMax, chosen, hiZ, loZ);
        return chosen;
      }
    }
    if (src.isExploring) {
      const rng = src.rng!;
      const hw = hiWidth(hiMax);
      let hi: bigint;
      let lo: bigint;
      do {
        hi = rng.below(hw);
        lo = rng.nextU64();
      } while (!(hi < hiMax || lo <= loMax));
      src.recordExploredAtom(hi, hw, hiZ);
      src.recordExploredAtom(lo, loWidth(hiMax, loMax, hi), loShrinkToward(hi, hiZ, loZ));
      return (hi << 64n) | lo;
    }
    const hi = src.drawAtom(hiWidth(hiMax), hiZ);
    const lo = src.drawAtom(loWidth(hiMax, loMax, hi), loShrinkToward(hi, hiZ, loZ));
    return (hi << 64n) | lo;
  } finally {
    src.endSpan(sp);
  }
}

function signedEdges(minVal: bigint, maxVal: bigint, orig: bigint): bigint[] {
  const out: bigint[] = [];
  const push = (c: bigint): void => {
    if (c >= minVal && c <= maxVal && !out.includes(c)) out.push(c);
  };
  push(orig);
  push(minVal);
  push(maxVal);
  if (orig < I128_MAX) push(orig + 1n);
  if (orig > I128_MIN) push(orig - 1n);
  for (const c of DEFAULT_INT_EDGES) push(c);
  for (const c of WIDE_I128_EDGES) push(c);
  return out;
}

function unsignedEdges(minVal: bigint, maxVal: bigint, orig: bigint): bigint[] {
  const out: bigint[] = [];
  const push = (c: bigint): void => {
    if (c >= minVal && c <= maxVal && !out.includes(c)) out.push(c);
  };
  push(orig);
  push(minVal);
  push(maxVal);
  if (orig < MASK128) push(orig + 1n);
  if (orig > 0n) push(orig - 1n);
  for (const c of WIDE_U128_EDGES) push(c);
  return out;
}

/** Signed 128-bit range (§4.3.1). */
export function drawInt128Range(
  src: ChoiceSource,
  minVal: bigint,
  maxVal: bigint,
  origin?: bigint,
): bigint {
  if (minVal > maxVal || minVal < I128_MIN || maxVal > I128_MAX) {
    throw new RangeError(
      "invalid int128 range [" + minVal.toString() + ", " + maxVal.toString() + "]",
    );
  }
  const span = maxVal - minVal;
  if (span <= MASK64) {
    return drawBigIntRange(src, minVal, maxVal, origin);
  }
  const orig = origin ?? clampOrigin(minVal, maxVal);
  if (orig < minVal || orig > maxVal) {
    throw new RangeError(
      "origin (" + orig.toString() + ") outside [" + minVal.toString() + ", " + maxVal.toString() + "]",
    );
  }
  const edges = signedEdges(minVal, maxVal, orig).map((c) => (c - minVal) & MASK128);
  const z = (orig - minVal) & MASK128;
  const offset = drawWideOffset(src, span, z, edges);
  const raw = (minVal + offset) & MASK128;
  return raw <= I128_MAX ? raw : raw - (1n << 128n);
}

/** Unsigned 128-bit range (§4.3.1). */
export function drawUint128Range(
  src: ChoiceSource,
  minVal: bigint,
  maxVal: bigint,
  origin?: bigint,
): bigint {
  if (minVal < 0n || maxVal > MASK128 || minVal > maxVal) {
    throw new RangeError(
      "invalid uint128 range [" + minVal.toString() + ", " + maxVal.toString() + "]",
    );
  }
  const span = maxVal - minVal;
  const orig = origin ?? clampOrigin(minVal, maxVal);
  if (orig < minVal || orig > maxVal) {
    throw new RangeError(
      "origin (" + orig.toString() + ") outside [" + minVal.toString() + ", " + maxVal.toString() + "]",
    );
  }
  const edges = unsignedEdges(minVal, maxVal, orig).map((c) => c - minVal);
  if (span <= MASK64) {
    return drawBigIntRange(src, minVal, maxVal, orig, WIDE_U128_EDGES);
  }
  return minVal + drawWideOffset(src, span, orig - minVal, edges);
}

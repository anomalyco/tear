import { SpanKind } from "../engine/atom.ts";
import { type ChoiceSource } from "../engine/source.ts";

/**
 * Binary32 float generator (§4.4.1): §4.4's class, sign, exponent-bucket and mantissa
 * decomposition with binary32 constants. Every value is computed in binary32, never narrowed
 * from a binary64 draw, and returned as its exact widening to binary64.
 */

export const CANONICAL_NAN32_BITS = 0x7FC00000n;
const F32_MANT_BITS = 23n;
const F32_EXP_BIAS = 127;
const F32_SIGN_SHIFT = 31n;
const F32_MANT_MASK = (1n << F32_MANT_BITS) - 1n;
const ABS_F32_MASK = 0x7FFFFFFFn;

const F32_BUF = new ArrayBuffer(4);
const F32_VIEW = new DataView(F32_BUF);

export function float32ToBits(x: number): bigint {
  if (Number.isNaN(x)) return CANONICAL_NAN32_BITS;
  F32_VIEW.setFloat32(0, x, false);
  return BigInt(F32_VIEW.getUint32(0, false));
}

export function bitsToFloat32(bits: bigint): number {
  F32_VIEW.setUint32(0, Number(bits & 0xFFFFFFFFn), false);
  return F32_VIEW.getFloat32(0, false);
}

/** Rounds a finite double to the nearest binary32 (§4.4.1). */
export function roundFloat32(x: number): number {
  return Math.fround(x);
}

export const F32_MAX = bitsToFloat32(0x7F7FFFFFn);
export const F32_MIN_NORMAL = bitsToFloat32(0x00800000n);
export const F32_MIN_SUBNORMAL = bitsToFloat32(0x00000001n);

interface ExpBucket32 {
  readonly isZero: boolean;
  readonly e: bigint;
  readonly mantLo: bigint;
  readonly mantHi: bigint;
}

function buildExpBuckets32(magLo: number, magHi: number): ExpBucket32[] {
  const bitsLo = float32ToBits(magLo === 0 ? 0 : magLo);
  const bitsHi = float32ToBits(magHi === 0 ? 0 : magHi);
  const buckets: ExpBucket32[] = [];
  if (bitsLo === 0n) {
    buckets.push({ isZero: true, e: 0n, mantLo: 0n, mantHi: 0n });
  }
  if (bitsHi > 0n) {
    const posLo = bitsLo > 1n ? bitsLo : 1n;
    const eMin = Number(posLo >> F32_MANT_BITS);
    const eMax = Number(bitsHi >> F32_MANT_BITS);
    const exps: number[] = [];
    const startE = eMin > 1 ? eMin : 1;
    for (let e = startE; e <= eMax; e++) exps.push(e);
    exps.sort((a, b) => {
      const da = Math.abs(a - F32_EXP_BIAS);
      const db = Math.abs(b - F32_EXP_BIAS);
      if (da !== db) return da - db;
      const sa = a >= F32_EXP_BIAS ? 0 : 1;
      const sb = b >= F32_EXP_BIAS ? 0 : 1;
      return sa - sb;
    });
    if (eMin === 0) exps.push(0);
    const posLoExp = Number(posLo >> F32_MANT_BITS);
    const bitsHiExp = Number(bitsHi >> F32_MANT_BITS);
    for (let i = 0; i < exps.length; i++) {
      const eNum = exps[i]!;
      let mLo = eNum === 0 ? 1n : 0n;
      let mHi = F32_MANT_MASK;
      if (eNum === posLoExp) {
        const loM = posLo & F32_MANT_MASK;
        if (loM > mLo) mLo = loM;
      }
      if (eNum === bitsHiExp) {
        const hiM = bitsHi & F32_MANT_MASK;
        if (hiM < mHi) mHi = hiM;
      }
      buckets.push({ isZero: false, e: BigInt(eNum), mantLo: mLo, mantHi: mHi });
    }
  }
  return buckets;
}

function encodeFiniteFloatAtoms32(
  val: number,
  minVal: number,
  maxVal: number,
  classesLen: bigint,
): [bigint, bigint, bigint][] {
  const atoms: [bigint, bigint, bigint][] = [[0n, classesLen, 0n]];
  const bits = float32ToBits(val);
  const sign = (bits >> F32_SIGN_SHIFT) & 1n;
  if (minVal < 0.0 && maxVal >= 0.0) {
    atoms.push([sign, 2n, 0n]);
  } else {
    atoms.push([0n, 1n, 0n]);
  }
  const magLo = sign === 0n ? Math.max(0.0, minVal) : Math.max(F32_MIN_SUBNORMAL, -maxVal);
  const magHi = sign === 0n ? maxVal : -minVal;
  const buckets = buildExpBuckets32(magLo, magHi);
  const absBits = bits & ABS_F32_MASK;
  if (absBits === 0n) {
    atoms.push([0n, BigInt(buckets.length), 0n]);
    atoms.push([0n, 1n, 0n]);
    return atoms;
  }
  const e = absBits >> F32_MANT_BITS;
  const mant = absBits & F32_MANT_MASK;
  let bIdx = -1;
  for (let i = 0; i < buckets.length; i++) {
    const b = buckets[i]!;
    if (!b.isZero && b.e === e) {
      bIdx = i;
      break;
    }
  }
  if (bIdx < 0) {
    throw new RangeError("float32 edge candidate is outside the generator's buckets: " + String(val));
  }
  const b = buckets[bIdx]!;
  atoms.push([BigInt(bIdx), BigInt(buckets.length), 0n]);
  atoms.push([mant - b.mantLo, b.mantHi - b.mantLo + 1n, 0n]);
  return atoms;
}

type FloatClass = "finite" | "neg_zero" | "+inf" | "-inf" | "nan";

export interface Float32Options {
  min?: number;
  max?: number;
  allowNan?: boolean;
  allowInfinity?: boolean;
  allowNegZero?: boolean;
}

export function drawFloat32(src: ChoiceSource, opts?: Float32Options): number {
  const minVal = opts?.min ?? -F32_MAX;
  const maxVal = opts?.max ?? F32_MAX;
  const allowNan = opts?.allowNan ?? false;
  const allowInfinity = opts?.allowInfinity ?? false;
  const allowNegZero = opts?.allowNegZero ?? true;

  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal > maxVal) {
    throw new RangeError("float32 finite bounds must satisfy -MAX <= min <= max <= MAX");
  }

  const sp = src.beginSpan(SpanKind.Custom);
  try {
    const classes: FloatClass[] = ["finite"];
    if (allowNegZero && minVal <= 0.0 && 0.0 <= maxVal) {
      classes.push("neg_zero");
    }
    if (allowInfinity) {
      classes.push("+inf", "-inf");
    }
    if (allowNan) {
      classes.push("nan");
    }
    const classesLen = BigInt(classes.length);

    if (src.isExploring && src.biasEnabled) {
      const rng = src.rng!;
      if (rng.below(8n) === 0n) {
        const candidates: [FloatClass, number][] = [];
        const seenBits = new Set<bigint>();
        const finiteRaw = [
          0.0,
          1.0,
          -1.0,
          0.5,
          -0.5,
          minVal,
          maxVal,
          F32_MIN_SUBNORMAL,
          -F32_MIN_SUBNORMAL,
          F32_MIN_NORMAL,
          -F32_MIN_NORMAL,
          F32_MAX,
          -F32_MAX,
        ];
        for (let i = 0; i < finiteRaw.length; i++) {
          const fv = finiteRaw[i]!;
          if (fv >= minVal && fv <= maxVal) {
            const norm = fv === 0 ? 0 : fv;
            const fb = float32ToBits(norm);
            if (!seenBits.has(fb)) {
              seenBits.add(fb);
              candidates.push(["finite", norm]);
            }
          }
        }
        if (classes.includes("neg_zero")) candidates.push(["neg_zero", -0.0]);
        if (classes.includes("+inf")) candidates.push(["+inf", Number.POSITIVE_INFINITY]);
        if (classes.includes("-inf")) candidates.push(["-inf", Number.NEGATIVE_INFINITY]);
        if (classes.includes("nan")) candidates.push(["nan", Number.NaN]);

        const [ckind, cval] = candidates[Number(rng.below(BigInt(candidates.length)))]!;
        if (ckind !== "finite") {
          src.recordExploredAtom(BigInt(classes.indexOf(ckind)), classesLen, 0n);
          return cval;
        }
        const atoms = encodeFiniteFloatAtoms32(cval, minVal, maxVal, classesLen);
        for (let i = 0; i < atoms.length; i++) {
          const [va, wa, za] = atoms[i]!;
          src.recordExploredAtom(va, wa, za);
        }
        return cval;
      }
    }

    let classIdx: number;
    if (src.isExploring) {
      const rng = src.rng!;
      if (classes.length > 1 && rng.below(16n) === 0n) {
        classIdx = 1 + Number(rng.below(BigInt(classes.length - 1)));
      } else {
        classIdx = 0;
      }
      src.recordExploredAtom(BigInt(classIdx), classesLen, 0n);
    } else {
      classIdx = Number(src.drawAtom(classesLen, 0n));
    }

    const ck = classes[classIdx]!;
    if (ck === "neg_zero") return -0.0;
    if (ck === "+inf") return Number.POSITIVE_INFINITY;
    if (ck === "-inf") return Number.NEGATIVE_INFINITY;
    if (ck === "nan") return bitsToFloat32(CANONICAL_NAN32_BITS);

    let sign: bigint;
    if (minVal < 0.0 && maxVal >= 0.0) {
      sign = src.drawAtom(2n, 0n);
    } else if (minVal >= 0.0) {
      src.drawAtom(1n, 0n);
      sign = 0n;
    } else {
      src.drawAtom(1n, 0n);
      sign = 1n;
    }

    const magLo = sign === 0n ? Math.max(0.0, minVal) : Math.max(F32_MIN_SUBNORMAL, -maxVal);
    const magHi = sign === 0n ? maxVal : -minVal;
    const buckets = buildExpBuckets32(magLo, magHi);
    const bIdx = Number(src.drawAtom(BigInt(buckets.length), 0n));
    const b = buckets[bIdx]!;
    if (b.isZero) {
      src.drawAtom(1n, 0n);
      return 0.0;
    }
    const mWidth = b.mantHi - b.mantLo + 1n;
    const mc = src.drawAtom(mWidth, 0n);
    const mant = b.mantLo + mc;
    const bits = (sign << F32_SIGN_SHIFT) | (b.e << F32_MANT_BITS) | mant;
    return bitsToFloat32(bits);
  } finally {
    src.endSpan(sp);
  }
}

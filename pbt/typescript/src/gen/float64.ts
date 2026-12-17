import { SpanKind } from "../engine/atom.ts";
import { MASK64 } from "../core/prng.ts";
import { ChoiceSource } from "../engine/source.ts";
import { Gen } from "./gen-core.ts";

export const DBL_MAX = 1.7976931348623157e308;
export const MIN_SUBNORMAL = 5e-324;
export const CANONICAL_NAN_BITS = 0x7FF8000000000000n;
const MANT_MASK = (1n << 52n) - 1n;
const ABS_F64_MASK = 0x7FFFFFFFFFFFFFFFn;

const F64_BUF = new ArrayBuffer(8);
const F64_VIEW = new DataView(F64_BUF);

export function float64ToBits(x: number): bigint {
  if (Number.isNaN(x)) {
    return CANONICAL_NAN_BITS;
  }
  F64_VIEW.setFloat64(0, x, false);
  return F64_VIEW.getBigUint64(0, false);
}

export function bitsToFloat64(bits: bigint): number {
  F64_VIEW.setBigUint64(0, bits & MASK64, false);
  return F64_VIEW.getFloat64(0, false);
}

interface ExpBucket {
  readonly isZero: boolean;
  readonly e: bigint;
  readonly mantLo: bigint;
  readonly mantHi: bigint;
}

const EXP_BIAS = 1023;

/**
 * The exponent buckets of §4.4 step 2 for one magnitude interval, in simplicity order. ZERO comes
 * first when the interval holds +0.0. The normal exponents normalLo..normalHi follow, sorted by
 * (|e - 1023|, 1 if e < 1023 else 0). The subnormal exponent 0 comes last. A draw reads one bucket
 * by index (get) or finds the index of one exponent (indexOf). Neither builds or sorts the list.
 * Exported for tests only; the package does not re-export it.
 */
export class ExpBuckets {
  readonly length: number;
  private readonly posLo: bigint;
  private readonly bitsHi: bigint;
  private readonly zero: boolean;
  private readonly normalLo: number;
  private readonly normalHi: number;
  private readonly normalLen: number;

  constructor(magLo: number, magHi: number) {
    const bitsLo = float64ToBits(magLo === 0 ? 0 : magLo);
    this.bitsHi = float64ToBits(magHi === 0 ? 0 : magHi);
    this.posLo = bitsLo > 1n ? bitsLo : 1n;
    this.zero = bitsLo === 0n;
    const eMin = Number(this.posLo >> 52n);
    this.normalLo = eMin > 1 ? eMin : 1;
    this.normalHi = Number(this.bitsHi >> 52n);
    const hasPositive = this.bitsHi > 0n;
    this.normalLen = hasPositive && this.normalHi >= this.normalLo ? this.normalHi - this.normalLo + 1 : 0;
    const subnormal = hasPositive && eMin === 0;
    this.length = (this.zero ? 1 : 0) + this.normalLen + (subnormal ? 1 : 0);
  }

  private isNormal(e: number): boolean {
    return this.normalLen > 0 && e >= this.normalLo && e <= this.normalHi;
  }

  /** How many normal exponents lie closer than d to the bias. */
  private closerThan(d: number): number {
    if (this.normalLen === 0 || d === 0) return 0;
    const lo = Math.max(this.normalLo, EXP_BIAS - (d - 1));
    const hi = Math.min(this.normalHi, EXP_BIAS + (d - 1));
    return hi >= lo ? hi - lo + 1 : 0;
  }

  /** The normal exponent at position k (k < normalLen) of the sorted order. */
  private normalAt(k: number): number {
    // closerThan never decreases. The search keeps closerThan(d) <= k < closerThan(past) and
    // stops at past === d + 1. Then position k holds an exponent at distance d. At one distance,
    // the exponent above the bias comes first.
    const maxD = Math.max(Math.abs(this.normalLo - EXP_BIAS), Math.abs(this.normalHi - EXP_BIAS));
    let d = 0;
    let past = maxD + 1;
    while (past - d > 1) {
      const mid = d + Math.floor((past - d) / 2);
      if (this.closerThan(mid) <= k) {
        d = mid;
      } else {
        past = mid;
      }
    }
    const above = EXP_BIAS + d;
    return this.isNormal(above) && k === this.closerThan(d) ? above : EXP_BIAS - d;
  }

  get(idx: number): ExpBucket {
    if (!(idx >= 0 && idx < this.length)) {
      throw new RangeError("Bucket " + String(idx) + " out of range [0, " + String(this.length) + ")");
    }
    if (this.zero && idx === 0) {
      return { isZero: true, e: 0n, mantLo: 0n, mantHi: 0n };
    }
    const k = idx - (this.zero ? 1 : 0);
    const eNum = k < this.normalLen ? this.normalAt(k) : 0;
    let mLo = eNum === 0 ? 1n : 0n;
    let mHi = MANT_MASK;
    if (eNum === Number(this.posLo >> 52n)) {
      const loM = this.posLo & MANT_MASK;
      if (loM > mLo) mLo = loM;
    }
    if (eNum === Number(this.bitsHi >> 52n)) {
      const hiM = this.bitsHi & MANT_MASK;
      if (hiM < mHi) mHi = hiM;
    }
    return { isZero: false, e: BigInt(eNum), mantLo: mLo, mantHi: mHi };
  }

  /** The index of the non-zero bucket with exponent e, which must be in the interval. */
  indexOf(e: number): number {
    if (e === 0) return this.length - 1;
    const d = Math.abs(e - EXP_BIAS);
    const mirrorFirst = e < EXP_BIAS && this.isNormal(EXP_BIAS + d);
    return (this.zero ? 1 : 0) + this.closerThan(d) + (mirrorFirst ? 1 : 0);
  }
}

function encodeFiniteFloatAtoms(
  val: number,
  minVal: number,
  maxVal: number,
  classesLen: bigint,
): [bigint, bigint, bigint][] {
  const atoms: [bigint, bigint, bigint][] = [[0n, classesLen, 0n]];
  const bits = float64ToBits(val);
  const sign = (bits >> 63n) & 1n;
  if (minVal < 0.0 && maxVal >= 0.0) {
    atoms.push([sign, 2n, 0n]);
  } else {
    atoms.push([0n, 1n, 0n]);
  }
  const magLo = sign === 0n ? Math.max(0.0, minVal) : Math.max(MIN_SUBNORMAL, -maxVal);
  const magHi = sign === 0n ? maxVal : -minVal;
  const buckets = new ExpBuckets(magLo, magHi);
  const absBits = bits & ABS_F64_MASK;
  if (absBits === 0n) {
    atoms.push([0n, BigInt(buckets.length), 0n]);
    atoms.push([0n, 1n, 0n]);
    return atoms;
  }
  const mant = absBits & MANT_MASK;
  const bIdx = buckets.indexOf(Number(absBits >> 52n));
  const b = buckets.get(bIdx);
  atoms.push([BigInt(bIdx), BigInt(buckets.length), 0n]);
  const mWidth = b.mantHi - b.mantLo + 1n;
  const mc = mant - b.mantLo;
  atoms.push([mc, mWidth, 0n]);
  return atoms;
}

type FloatClass = "finite" | "neg_zero" | "+inf" | "-inf" | "nan";

export interface Float64Options {
  min?: number;
  max?: number;
  allowNan?: boolean;
  /**
   * Draw +Infinity and -Infinity as classes of their own, whatever the finite bounds:
   * infinity has no place in [min, max] to clamp to. Rust's allow_infinity and Swift's
   * allowInfinity behave the same.
   */
  allowInfinity?: boolean;
  allowNegZero?: boolean;
}

export function drawFloat64(src: ChoiceSource, opts?: Float64Options): number {
  const minVal = opts?.min ?? -DBL_MAX;
  const maxVal = opts?.max ?? DBL_MAX;
  const allowNan = opts?.allowNan ?? false;
  const allowInfinity = opts?.allowInfinity ?? false;
  const allowNegZero = opts?.allowNegZero ?? true;

  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal > maxVal) {
    throw new RangeError("float64 finite bounds must satisfy -DBL_MAX <= min <= max <= DBL_MAX");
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
          MIN_SUBNORMAL,
          -MIN_SUBNORMAL,
          2.2250738585072014e-308,
          -2.2250738585072014e-308,
          DBL_MAX,
          -DBL_MAX,
        ];
        for (let i = 0; i < finiteRaw.length; i++) {
          const fv = finiteRaw[i]!;
          if (fv >= minVal && fv <= maxVal) {
            const norm = fv === 0 ? 0 : fv;
            const fb = float64ToBits(norm);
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
          const cIdx = BigInt(classes.indexOf(ckind));
          src.recordExploredAtom(cIdx, classesLen, 0n);
          return cval === 0 && Object.is(cval, -0) ? -0.0 : cval;
        }
        const atoms = encodeFiniteFloatAtoms(cval, minVal, maxVal, classesLen);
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
    if (ck === "nan") return bitsToFloat64(CANONICAL_NAN_BITS);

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

    const magLo = sign === 0n ? Math.max(0.0, minVal) : Math.max(MIN_SUBNORMAL, -maxVal);
    const magHi = sign === 0n ? maxVal : -minVal;
    const buckets = new ExpBuckets(magLo, magHi);
    const b = buckets.get(Number(src.drawAtom(BigInt(buckets.length), 0n)));
    if (b.isZero) {
      src.drawAtom(1n, 0n);
      return 0.0;
    }
    const mWidth = b.mantHi - b.mantLo + 1n;
    const mc = src.drawAtom(mWidth, 0n);
    const mant = b.mantLo + mc;
    const bits = (sign << 63n) | (b.e << 52n) | mant;
    return bitsToFloat64(bits);
  } finally {
    src.endSpan(sp);
  }
}

export function float64(opts?: Float64Options): Gen<number> {
  const minVal = opts?.min ?? -DBL_MAX;
  const maxVal = opts?.max ?? DBL_MAX;
  if (!Number.isFinite(minVal) || !Number.isFinite(maxVal) || minVal > maxVal) {
    throw new RangeError("float64 finite bounds must satisfy -DBL_MAX <= min <= max <= DBL_MAX");
  }
  return new Gen<number>((src) => drawFloat64(src, opts));
}

// SplitMix64 and sub-seed derivation, matching @tear/pbt's PRNG bit for bit.

export const MASK64 = 0xFFFFFFFFFFFFFFFFn;

const GOLDEN_GAMMA = 0x9E3779B97F4A7C15n;
const MIX_C1 = 0xBF58476D1CE4E5B9n;
const MIX_C2 = 0x94D049BB133111EBn;
/** 2^53, written out so the module has no top-level work and bundles drop it when unused. */
const CHANCE_SCALE_BIG = 9007199254740992n;
const CHANCE_SCALE_NUM = 9007199254740992;

export function mix64(x: bigint): bigint {
  let z = (x + GOLDEN_GAMMA) & MASK64;
  z = ((z ^ (z >> 30n)) * MIX_C1) & MASK64;
  z = ((z ^ (z >> 27n)) * MIX_C2) & MASK64;
  return (z ^ (z >> 31n)) & MASK64;
}

export function deriveSubseed(baseSeed: bigint, index: bigint, streamTag: bigint): bigint {
  const h1 = mix64((baseSeed ^ streamTag) & MASK64);
  return mix64((h1 ^ index) & MASK64);
}

export class SplitMix64 {
  public state: bigint;

  constructor(seed: bigint) {
    this.state = seed & MASK64;
  }

  nextU64(): bigint {
    this.state = (this.state + GOLDEN_GAMMA) & MASK64;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * MIX_C1) & MASK64;
    z = ((z ^ (z >> 27n)) * MIX_C2) & MASK64;
    return (z ^ (z >> 31n)) & MASK64;
  }

  /** Unbiased draw in [0, width - 1]; width 1 returns 0 without advancing. */
  below(width: bigint): bigint {
    if (width === 0n) return this.nextU64();
    if (width === 1n) return 0n;
    const threshold = ((~width + 1n) & MASK64) % width;
    while (true) {
      const x = this.nextU64();
      if (x >= threshold) return x % width;
    }
  }

  chance(p: number): boolean {
    if (p <= 0.0) return false;
    if (p >= 1.0) return true;
    return Number(this.below(CHANCE_SCALE_BIG)) < p * CHANCE_SCALE_NUM;
  }
}

import { core, receive, u64 } from "./wasm.ts";

export const MASK64 = 0xFFFFFFFFFFFFFFFFn;
export const TAG_RUN_INDEX = 0x52554E5F53454544n; // ASCII "RUN_SEED"
export const TAG_TARGET = 0x544152474554n; // ASCII "TARGET"

const CHANCE_SCALE_BIG = 1n << 53n;
const CHANCE_SCALE_NUM = 9007199254740992;
const FIRST_CHUNK = 8;
const MAX_CHUNK = 1024;

export function assertU64(value: bigint, label = "u64"): void {
  if (value < 0n || value > MASK64) {
    throw new RangeError(label + " out of u64 range [0, 2^64 - 1]: " + value.toString());
  }
}

/** Derives an isolated 64-bit sub-seed (§2.3). */
export function deriveSubseed(baseSeed: bigint, index: bigint, streamTag: bigint): bigint {
  assertU64(baseSeed, "baseSeed");
  assertU64(index, "index");
  assertU64(streamTag, "streamTag");
  return u64(core.derive_subseed(baseSeed, index, streamTag));
}

/** One SplitMix64 mixing step (§2.3). */
export function mix64(x: bigint): bigint {
  return u64(core.mix(x));
}

/**
 * A SplitMix64 stream (§2.1) whose words the core generates in bulk, and the bounded draws
 * generators make on it (§2.2). Exploring choice sources and Phase 4's fallback read from one.
 */
export class ChoiceRng {
  /** The state the stream started from. */
  readonly start: bigint;
  private next: bigint;
  private buf: BigUint64Array<ArrayBufferLike> = new BigUint64Array(0);
  private pos = 0;
  private chunk = FIRST_CHUNK;
  /** Words read so far. */
  private consumed = 0n;

  /** The stream at `state`; `words` are its first words if the core already sent them, then `next`. */
  constructor(state: bigint, words?: BigUint64Array, next?: bigint) {
    assertU64(state, "seed");
    this.start = state;
    this.next = next ?? state;
    if (words !== undefined) this.buf = words;
  }

  /** The SplitMix64 state after the words read so far. */
  get state(): bigint {
    return u64(core.prng_skip(this.start, this.consumed));
  }

  nextU64(): bigint {
    if (this.pos === this.buf.length) {
      this.next = u64(core.prng_fill(this.next, this.chunk));
      this.buf = receive().words;
      this.pos = 0;
      this.chunk = Math.min(this.chunk * 4, MAX_CHUNK);
    }
    this.consumed += 1n;
    return this.buf[this.pos++]!;
  }

  /**
   * Unbiased draw in [0, width - 1], with `width === 0n` meaning 2^64. A width of 1 returns 0
   * without reading the stream (§2.2).
   */
  below(width: bigint): bigint {
    assertU64(width, "width");
    if (width === 0n) return this.nextU64();
    if (width === 1n) return 0n;
    const threshold = ((~width + 1n) & MASK64) % width;
    for (;;) {
      const x = this.nextU64();
      if (x >= threshold) return x % width;
    }
  }

  chance(p: number): boolean {
    if (Number.isNaN(p)) throw new RangeError("chance probability p must not be NaN");
    if (p <= 0.0) return false;
    if (p >= 1.0) return true;
    return Number(this.below(CHANCE_SCALE_BIG)) < p * CHANCE_SCALE_NUM;
  }

  weightedIndex(weights: readonly (number | bigint)[]): number {
    if (weights.length === 0) throw new RangeError("weightedIndex requires at least one weight");
    const ws = weights.map((raw) => (typeof raw === "bigint" ? raw : BigInt(raw)));
    let total = 0n;
    for (const w of ws) {
      if (w < 0n) throw new RangeError("weightedIndex weight must be non-negative: " + w.toString());
      total += w;
    }
    if (total < 1n || total > MASK64) {
      throw new RangeError("weightedIndex total weight must be in [1, 2^64 - 1], got " + total.toString());
    }
    let ticket = this.below(total);
    for (let i = 0; i < ws.length; i++) {
      if (ticket < ws[i]!) return i;
      ticket -= ws[i]!;
    }
    return ws.length - 1;
  }
}

/**
 * TODO(warm-host-reset): Temporary per-trial warm-host RNG bridge (Option B while warm-host
 * DRBG/V8/JSC re-seeding is deferred). Delete once warm-host reset re-seeds native entropy per
 * trial and Ring 1 owns all ambient randomness.
 *
 * Seeded randomness for the `builtins()` runtime: one SplitMix64 stream per node, seeded from the
 * trial seed and the node's name, so two nodes never share a stream and a trial's draws replay
 * exactly from its seed.
 */

const MASK = (1n << 64n) - 1n;

/** SplitMix64 (Steele, Lea and Flood): small, fast, and every 64-bit seed is a good one. */
export class SplitMix64 {
  private state: bigint;

  constructor(seed: bigint) {
    this.state = seed & MASK;
  }

  next(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
    return z ^ (z >> 31n);
  }

  /** A double in [0, 1) from the top 53 bits, like `Math.random`. */
  float(): number {
    return Number(this.next() >> 11n) / 2 ** 53;
  }

  /** Fills `bytes` eight at a time, little-endian. */
  fill(bytes: Uint8Array): void {
    let i = 0;
    while (i < bytes.length) {
      let word = this.next();
      for (let k = 0; k < 8 && i < bytes.length; k++, i++) {
        bytes[i] = Number(word & 0xffn);
        word >>= 8n;
      }
    }
  }
}

/** FNV-1a over the name's UTF-8 bytes, 64-bit. */
function fnv1a64(name: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (const b of new TextEncoder().encode(name)) {
    h ^= BigInt(b);
    h = (h * 0x100000001b3n) & MASK;
  }
  return h;
}

/** The stream for `node` in a trial seeded with `seed`. */
export function nodeRandom(seed: bigint, node: string): SplitMix64 {
  // One SplitMix64 step over the mix, so seeds that differ in one bit start far apart.
  return new SplitMix64(new SplitMix64(seed ^ fnv1a64(node)).next());
}

const hex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function format(b: Uint8Array): `${string}-${string}-${string}-${string}-${string}` {
  const h = hex(b);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

/** An RFC 9562 version 4 UUID from 16 random bytes. */
export function uuidV4(rng: SplitMix64): `${string}-${string}-${string}-${string}-${string}` {
  const b = new Uint8Array(16);
  rng.fill(b);
  b[6] = (b[6]! & 0x0f) | 0x40;
  b[8] = (b[8]! & 0x3f) | 0x80;
  return format(b);
}

/** Where a node's UUIDv7 sequence is: the last timestamp used and its 12-bit counter. */
export interface V7State {
  ms: number;
  seq: number;
}

export const newV7State = (): V7State => ({ ms: -1, seq: 0 });

/**
 * An RFC 9562 version 7 UUID's 16 bytes: a 48-bit Unix-ms timestamp, `rand_a` as a 12-bit
 * counter (§6.2, method 1) and random bits. Within one millisecond the counter counts up from a
 * random start in its lower half, so ids made at one virtual `T` are strictly ascending, as
 * `Bun.randomUUIDv7()` is; when it runs out, the timestamp moves on by 1 ms. A timestamp earlier
 * than the last one used is treated as the last one, so the sequence never goes backwards.
 */
export function uuidV7Bytes(rng: SplitMix64, unixMs: number, state: V7State): Uint8Array {
  let now = Math.max(0, Math.floor(unixMs), state.ms);
  let seq: number;
  if (now === state.ms && state.seq < 0xfff) {
    seq = state.seq + 1;
  } else {
    if (now === state.ms) now += 1;
    seq = Number(rng.next() & 0x7ffn);
  }
  state.ms = now;
  state.seq = seq;
  const b = new Uint8Array(16);
  rng.fill(b);
  let ms = BigInt(now);
  for (let i = 5; i >= 0; i--) {
    b[i] = Number(ms & 0xffn);
    ms >>= 8n;
  }
  b[6] = 0x70 | (seq >> 8);
  b[7] = seq & 0xff;
  b[8] = (b[8]! & 0x3f) | 0x80;
  return b;
}

export function uuidString(b: Uint8Array): string {
  return format(b);
}

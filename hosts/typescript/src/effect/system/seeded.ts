/**
 * Seeded randomness for one node of one trial: Effect's `Random`, `SecureRandom`, `WebCrypto`
 * and `Tracer`, and the bytes the patched globals hand out in mixed mode. Everything draws from
 * SplitMix64 streams derived from `(trialSeed, node)`, one stream per source, so adding a span
 * never shifts a UUID, and a node's values don't depend on what other nodes drew.
 */
import * as Option from "effect/Option";
import type * as Random from "effect/Random";
import * as Tracer from "effect/Tracer";
import * as SecureRandom from "effect/crypto/SecureRandom";
import { SystemFailure } from "../../system/contract.ts";
import { type Escape, callSite, currentTimeHandler, describeEscape, isBunRuntime, unseededSubtle, unwrapped } from "../../system/hooks.ts";
import { isRing1Active, tearShm } from "../../system/tear-shm.ts";
import { SplitMix64, deriveSubseed } from "../prng.ts";

export { unseededSubtle };

const TAG_NODE = 0x4e4f4445n; // "NODE"
/** Per-source stream tags. */
export const SEED_TAGS = {
  random: 0x52414e44n, // "RAND"
  secure: 0x53454355n, // "SECU"
  webCrypto: 0x57454243n, // "WEBC"
  tracer: 0x54524143n, // "TRAC"
  globals: 0x474c4f42n, // "GLOB"
  hash: 0x48415348n, // "HASH": Effect's Hash.random under pure effect()
} as const;

/** FNV-1a 64 of a node name: a stable index for sub-seeds. */
export function nodeHash(node: string): bigint {
  let h = 0xcbf29ce484222325n;
  for (const ch of new TextEncoder().encode(node)) {
    h ^= BigInt(ch);
    h = (h * 0x100000001b3n) & 0xffffffffffffffffn;
  }
  return h;
}

/** The node's seed in this trial. */
export function nodeSeed(trialSeed: bigint, node: string): bigint {
  return deriveSubseed(trialSeed, nodeHash(node), TAG_NODE);
}

/** A seeded byte stream. */
export class SeededBytes {
  private readonly rng: SplitMix64;
  private buf = 0n;
  private left = 0;

  constructor(seed: bigint, tag: bigint) {
    this.rng = new SplitMix64(deriveSubseed(seed, 0n, tag));
  }

  fill(target: Uint8Array): Uint8Array {
    for (let i = 0; i < target.length; i++) {
      if (this.left === 0) {
        this.buf = this.rng.nextU64();
        this.left = 8;
      }
      target[i] = Number(this.buf & 0xffn);
      this.buf >>= 8n;
      this.left -= 1;
    }
    return target;
  }

  bytes(size: number): Uint8Array {
    return this.fill(new Uint8Array(size));
  }

  /** A double in [0, 1) from 53 random bits. */
  double(): number {
    return Number(this.rng.nextU64() >> 11n) / 9007199254740992;
  }

  hex(chars: number): string {
    let out = "";
    for (const b of this.bytes(Math.ceil(chars / 2))) out += b.toString(16).padStart(2, "0");
    return out.slice(0, chars);
  }

  u64(): bigint {
    return this.rng.nextU64();
  }
}

/** Effect's `Random` service, seeded. */
export function seededRandom(seed: bigint): Random.Random {
  const bytes = new SeededBytes(seed, SEED_TAGS.random);
  return {
    nextDoubleUnsafe: () => bytes.double(),
    nextIntUnsafe: () => Number(BigInt.asIntN(53, bytes.u64() >> 11n)),
  };
}

/**
 * `SecureRandom` built by Effect's own `SecureRandom.make` over seeded bytes: UUIDv4, and UUIDv7 and
 * ULID from the `Clock` (tear's `T`), with this instance's own monotonic counters (a fresh pair
 * every trial, so a clock reset across trials never clamps a timestamp).
 */
export function seededSecureRandom(seed: bigint): SecureRandom.SecureRandom["Service"] {
  const bytes = new SeededBytes(seed, SEED_TAGS.secure);
  return SecureRandom.make((size) => bytes.bytes(size));
}

/**
 * The real `subtle`, refusing the calls that draw unseeded entropy ({@link unseededSubtle}): each
 * records an escape (`unhooked-time`, the request fails even if the app catches it) and rejects.
 */
export function guardedSubtle(
  subtle: SubtleCrypto,
  onEscape: (e: Escape) => void,
  track?: (work: Promise<unknown>) => void,
  onAuthorizedRand?: (delta: bigint) => void,
): SubtleCrypto {
  return new Proxy(subtle, {
    get(target, key) {
      // The original, not the hook table's wrapper: this proxy tracks the work itself.
      const value = unwrapped(Reflect.get(target, key, target) as unknown);
      if (typeof value !== "function") return value;
      return function (...args: unknown[]) {
        if (!isRing1Active() || isBunRuntime || currentTimeHandler()?.mode === "watch") {
          const api = unseededSubtle(String(key), args);
          if (api !== null) {
            const e: Escape = { kind: "unhooked-time", api, site: callSite() };
            onEscape(e);
            return Promise.reject(new SystemFailure("unhooked-time", `${describeEscape(e)} (it draws OS entropy tear can't seed)`));
          }
        }
        const shm = onAuthorizedRand !== undefined ? tearShm() : null;
        const beforeRand = shm?.readWatchCounters().rand ?? null;
        const recordDelta = () => {
          if (shm === null || beforeRand === null || onAuthorizedRand === undefined) return;
          const afterRand = shm.readWatchCounters().rand;
          if (afterRand > beforeRand) onAuthorizedRand(afterRand - beforeRand);
        };
        const out = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (out instanceof Promise) {
          const tracked = out.then(
            (v) => {
              recordDelta();
              return v;
            },
            (e) => {
              recordDelta();
              throw e;
            },
          );
          // Runs on a thread pool, like file I/O: the node drains it before it's quiet.
          if (track !== undefined) track(tracked);
          return tracked;
        }
        recordDelta();
        return out;
      };
    },
  });
}

/**
 * `WebCrypto` (a `Crypto`), seeded: `getRandomValues` and `randomUUID` draw from the node's
 * stream; `subtle` is the real one, deterministic operations only: with `onEscape`, the
 * operations that draw unseeded entropy are refused ({@link guardedSubtle}), and with `track` the
 * rest count as the node's local work until they settle.
 */
export function seededWebCrypto(
  seed: bigint,
  subtle: SubtleCrypto,
  onEscape?: (e: Escape) => void,
  track?: (work: Promise<unknown>) => void,
  onAuthorizedRand?: (delta: bigint) => void,
): Crypto {
  if (onEscape !== undefined) subtle = guardedSubtle(subtle, onEscape, track, onAuthorizedRand);
  const bytes = new SeededBytes(seed, SEED_TAGS.webCrypto);
  const getRandomValues = <T extends ArrayBufferView | null>(array: T): T => {
    if (array !== null) bytes.fill(new Uint8Array(array.buffer, array.byteOffset, array.byteLength));
    return array;
  };
  const randomUUID = (): `${string}-${string}-${string}-${string}-${string}` => {
    const b = bytes.bytes(16);
    b[6] = (b[6]! & 0x0f) | 0x40;
    b[8] = (b[8]! & 0x3f) | 0x80;
    let hex = "";
    for (let i = 0; i < 16; i++) hex += b[i]!.toString(16).padStart(2, "0");
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  };
  return { getRandomValues, randomUUID, subtle } as Crypto;
}

/**
 * A tracer whose spans are Effect's `NativeSpan`s with seeded trace and span IDs. The native
 * tracer draws them from `Math.random` (`Hex.random`), and `HttpClient` reads them for every
 * request (`traceparent`/`b3` headers), so without this the first request escapes.
 */
export function seededTracer(seed: bigint): Tracer.Tracer {
  const bytes = new SeededBytes(seed, SEED_TAGS.tracer);
  return Tracer.make({
    span(options) {
      const span = new Tracer.NativeSpan(options);
      const parent = Option.getOrUndefined(options.parent);
      span._traceId = parent?.traceId ?? bytes.hex(32);
      span._spanId = bytes.hex(16);
      return span;
    },
  });
}

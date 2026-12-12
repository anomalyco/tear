import { TAG_RUN_INDEX, assertU64, deriveSubseed } from "./core/prng.ts";
import { decodeToken, encodeToken } from "./core/token.ts";
import { SpanKind } from "./engine/atom.ts";
import { ChoiceSource, FilterRejectedError, OverrunAbortError } from "./engine/source.ts";
import { type Gen } from "./gen/gen-core.ts";

/** One drawn value, the replay token that regenerates it, and the labels drawn with it (§5.5). */
export interface Sample<T> {
  readonly value: T;
  /** `tpbt1_` token: `regenerate(g, token)` returns this value again. */
  readonly token: string;
  /** Distinct `gen.label` names recorded while drawing the value, in first-seen order. */
  readonly labels: readonly string[];
}

export interface SampleOptions {
  /** Master seed (a non-negative integer `number` or a `bigint` up to 2^64 - 1). */
  readonly seed: number | bigint;
  /** How many values to draw. */
  readonly count: number;
}

/** Raised when `sample` can't draw enough values or a token wasn't made by the generator. */
export class SampleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SampleError";
  }
}

function seedOf(seed: number | bigint): bigint {
  if (typeof seed === "number" && !Number.isSafeInteger(seed)) {
    throw new RangeError("sample seed must be a non-negative safe integer or a bigint, got " + String(seed));
  }
  const s = typeof seed === "bigint" ? seed : BigInt(seed);
  assertU64(s, "sample seed");
  return s;
}

/**
 * Draws `count` values from `g` without a property (§5.5). Value `i` is the argument the `i`-th valid
 * Phase 3 trial of `property(g, ...)` sees with the same seed: edge bias on, filter rejections skipped.
 */
export function sample<T>(g: Gen<T>, opts: SampleOptions): Sample<T>[] {
  const master = seedOf(opts.seed);
  if (!Number.isSafeInteger(opts.count) || opts.count < 0) {
    throw new RangeError("sample count must be a non-negative integer, got " + String(opts.count));
  }
  const out: Sample<T>[] = [];
  const maxAttempts = opts.count * 10;
  for (let attempt = 0; out.length < opts.count; attempt++) {
    if (attempt >= maxAttempts) {
      throw new SampleError(
        "sample drew only " + String(out.length) + " of " + String(opts.count) + " values in " +
          String(maxAttempts) + " attempts (the generator's filters reject too much)",
      );
    }
    const trialSeed = deriveSubseed(master, BigInt(attempt), TAG_RUN_INDEX);
    const src = ChoiceSource.forExploration(trialSeed);
    const sp = src.beginSpan(SpanKind.Arg);
    let value: T;
    try {
      value = g.draw(src);
    } catch (err) {
      if (err instanceof FilterRejectedError) continue;
      if (err instanceof OverrunAbortError) {
        throw new SampleError("a sampled value exceeded the tape atom or span limit");
      }
      throw err;
    }
    src.endSpan(sp);
    out.push({ value, token: encodeToken(trialSeed, src.output), labels: [...new Set(src.labels)] });
  }
  return out;
}

/**
 * Regenerates the value a `sample` (or a one-argument property failure) token stands for (§5.5).
 * Throws `SampleError` if `g` reads different choices than the token holds.
 */
export function regenerate<T>(g: Gen<T>, token: string): T {
  const dec = decodeToken(token);
  const src = ChoiceSource.forReplay(dec.tape);
  const sp = src.beginSpan(SpanKind.Arg);
  let value: T;
  try {
    value = g.draw(src);
  } catch (err) {
    if (err instanceof FilterRejectedError) {
      throw new SampleError("token does not match this generator (a filter rejected the replayed value)");
    }
    if (err instanceof OverrunAbortError) {
      throw new SampleError("a sampled value exceeded the tape atom or span limit");
    }
    throw err;
  }
  src.endSpan(sp);
  const want = dec.tape.words();
  const got = src.words();
  const same = want.length === got.length && want.every((w, i) => w === got[i]);
  if (!same) {
    throw new SampleError("token does not match this generator (it reads different choices)");
  }
  return value;
}

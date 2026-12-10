import { SpanKind } from "../engine/atom.ts";
import { Gen } from "./gen-core.ts";
import { string } from "./collections.ts";
import { drawBigIntRange, drawBool } from "./primitives.ts";

/** The largest valid ECMAScript Date time value, in milliseconds (`8.64e15`). */
const MAX_DATE_MS = 8_640_000_000_000_000;

export interface DateOptions {
  /** Earliest time to draw, inclusive. Defaults to the smallest valid Date. */
  min?: Date | number;
  /** Latest time to draw, inclusive. Defaults to the largest valid Date. */
  max?: Date | number;
  /** Also draw an invalid Date (`new Date(NaN)`), about one draw in eight. */
  allowInvalid?: boolean;
}

function timeOf(value: Date | number, name: "min" | "max"): number {
  const ms = value instanceof Date ? value.getTime() : value;
  if (!Number.isSafeInteger(ms) || Math.abs(ms) > MAX_DATE_MS) {
    throw new RangeError(
      "gen.date " + name + " must be a valid Date or integer milliseconds within ±8.64e15",
    );
  }
  return ms;
}

/**
 * Draws a `Date` from a millisecond timestamp, shrinking toward the epoch (or the bound nearest
 * it). `allowInvalid` occasionally draws `new Date(NaN)` instead.
 */
export function date(opts?: DateOptions): Gen<Date> {
  const min = opts?.min === undefined ? -MAX_DATE_MS : timeOf(opts.min, "min");
  const max = opts?.max === undefined ? MAX_DATE_MS : timeOf(opts.max, "max");
  if (min > max) {
    throw new RangeError("gen.date min (" + String(min) + ") > max (" + String(max) + ")");
  }
  const minBig = BigInt(min);
  const maxBig = BigInt(max);
  const allowInvalid = opts?.allowInvalid ?? false;
  return new Gen<Date>((src) => {
    if (!allowInvalid) return new Date(Number(drawBigIntRange(src, minBig, maxBig)));
    const sp = src.beginSpan(SpanKind.Custom);
    try {
      if (drawBool(src, 1 / 8)) {
        // A second atom makes an Invalid Date a valid Date's width, so shortlex prefers the
        // epoch over it and the argument after it keeps its atoms while shrinking.
        src.drawAtom(1n, 0n);
        return new Date(NaN);
      }
      return new Date(Number(drawBigIntRange(src, minBig, maxBig)));
    } finally {
      src.endSpan(sp);
    }
  });
}

const URL_BASE = "https://example.com/";

/**
 * Draws a valid `URL` on `https://example.com/` with a generated alphanumeric path, shrinking
 * toward the bare origin.
 */
export function url(): Gen<URL> {
  return string({ maxLength: 24, charset: "alphanumeric" }).map((path) => new URL(URL_BASE + path));
}

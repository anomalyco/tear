import { SpanKind } from "../engine/atom.ts";
import { ChoiceSource } from "../engine/source.ts";
import { type CharsetName } from "../gen/char-table.ts";
import {
  canonicalValueKey,
  drawBytes,
  drawCollectionElements,
  drawString,
} from "../gen/collections.ts";
import { constantFrom, drawFrequency, gen } from "../gen/combinators.ts";
import {
  CANONICAL_NAN_BITS,
  DBL_MAX,
  bitsToFloat64,
  drawFloat64,
  float64ToBits,
} from "../gen/float64.ts";
import { Gen } from "../gen/gen-core.ts";
import { drawBigIntRange, drawBool } from "../gen/primitives.ts";
import { F32_MAX, drawFloat32, roundFloat32 } from "./float32.ts";
import { drawInt128Range, drawUint128Range } from "./int128.ts";

export class DslFloatBox {
  public readonly value: number;
  constructor(value: number) {
    this.value = value;
  }
}

export function unwrapDslValue(v: unknown): unknown {
  if (v instanceof DslFloatBox) return v.value;
  if (Array.isArray(v)) return v.map(unwrapDslValue);
  if (v !== null && typeof v === "object" && !(v instanceof Uint8Array)) {
    const rec = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec)) {
      out[k] = unwrapDslValue(rec[k]);
    }
    return out;
  }
  return v;
}

const JS_MIN_SAFE_BIG = BigInt(Number.MIN_SAFE_INTEGER);
const JS_MAX_SAFE_BIG = BigInt(Number.MAX_SAFE_INTEGER);

export function parseDslFloat(raw: unknown): number {
  if (raw !== null && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    if ("$float" in obj) {
      const tag = String(obj.$float);
      if (tag === "-0.0") return -0.0;
      if (tag === "+Inf") return Number.POSITIVE_INFINITY;
      if (tag === "-Inf") return Number.NEGATIVE_INFINITY;
      if (tag === "NaN") return bitsToFloat64(CANONICAL_NAN_BITS);
      throw new Error("Unknown $float tag: " + tag);
    }
    if ("$floatBits" in obj) {
      return bitsToFloat64(BigInt("0x" + String(obj.$floatBits)));
    }
  }
  return Number(raw);
}

export function encodeDslJsonValue(v: unknown, topGenKind?: string): unknown {
  if (v instanceof DslFloatBox) {
    const f = v.value;
    if (Number.isNaN(f)) return { $float: "NaN" };
    if (!Number.isFinite(f)) return { $float: f > 0 ? "+Inf" : "-Inf" };
    if (f === 0 && Object.is(f, -0)) return { $float: "-0.0" };
    return {
      $floatBits: float64ToBits(f).toString(16).padStart(16, "0"),
      approx: f,
    };
  }
  if (v instanceof Uint8Array) {
    let hex = "";
    for (let i = 0; i < v.length; i++) {
      hex += v[i]!.toString(16).padStart(2, "0");
    }
    return { $bytes: hex };
  }
  if (typeof v === "bigint") {
    if (
      topGenKind === "int64" ||
      topGenKind === "uint64" ||
      topGenKind === "int128" ||
      topGenKind === "uint128" ||
      topGenKind === "nonZeroI128" ||
      topGenKind === "nonZeroU128" ||
      v < JS_MIN_SAFE_BIG ||
      v > JS_MAX_SAFE_BIG
    ) {
      return { $int: v.toString() };
    }
    return Number(v);
  }
  if (v === null || typeof v === "boolean" || typeof v === "string") {
    return v;
  }
  if (typeof v === "number") {
    if (!Number.isSafeInteger(v)) {
      return { $int: BigInt(Math.trunc(v)).toString() };
    }
    return v === 0 ? 0 : v;
  }
  if (Array.isArray(v)) {
    return v.map((item) => encodeDslJsonValue(item));
  }
  if (typeof v === "object") {
    const rec = v as Record<string, unknown>;
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(rec)) {
      out[k] = encodeDslJsonValue(rec[k]);
    }
    return out;
  }
  return v;
}

/** §4.3.2's NonZero integers: unsigned 1..=MAX, signed oneOf both signs. */
const NONZERO_WIDTHS: Record<string, { bits: number; signed: boolean }> = {
  nonZeroU8: { bits: 8, signed: false },
  nonZeroU16: { bits: 16, signed: false },
  nonZeroU32: { bits: 32, signed: false },
  nonZeroU64: { bits: 64, signed: false },
  nonZeroU128: { bits: 128, signed: false },
  nonZeroI8: { bits: 8, signed: true },
  nonZeroI16: { bits: 16, signed: true },
  nonZeroI32: { bits: 32, signed: true },
  nonZeroI64: { bits: 64, signed: true },
  nonZeroI128: { bits: 128, signed: true },
};

/**
 * A NonZero generator (§4.3.2). The 64-bit and narrower kinds are the host's own public integer
 * ranges; the 128-bit ones need the conformance runner's §4.3.1 ranges.
 */
function buildNonZeroGen(kind: string): Gen<bigint> {
  const spec = NONZERO_WIDTHS[kind];
  if (spec === undefined) throw new Error("Unknown NonZero kind: " + kind);
  const bits = BigInt(spec.bits);
  if (!spec.signed) {
    const top = (1n << bits) - 1n;
    return spec.bits <= 64
      ? gen.uint64({ min: 1n, max: top })
      : new Gen((src) => drawUint128Range(src, 1n, top));
  }
  const top = (1n << (bits - 1n)) - 1n;
  const bottom = -(1n << (bits - 1n));
  const positive =
    spec.bits <= 64
      ? gen.int64({ min: 1n, max: top })
      : new Gen((src) => drawInt128Range(src, 1n, top));
  const negative =
    spec.bits <= 64
      ? gen.int64({ min: bottom, max: -1n })
      : new Gen((src) => drawInt128Range(src, bottom, -1n));
  return gen.oneOf([positive, negative]);
}

function evalSimpleFilter(rawVal: unknown, pred: Record<string, unknown>): boolean {
  const val = unwrapDslValue(rawVal);
  const op = String(pred.op);
  if (op === "modEq") {
    const v = typeof val === "bigint" ? val : BigInt(val as number);
    const m = BigInt(pred.mod as number | string);
    const rem = BigInt(pred.rem as number | string);
    const r = ((v % m) + m) % m;
    return r === rem;
  }
  if (op === "nonEmpty") {
    if (typeof val === "string") return Array.from(val).length > 0;
    if (val instanceof Uint8Array || Array.isArray(val)) return val.length > 0;
    return false;
  }
  if (op === "ne") {
    return val !== pred.value;
  }
  throw new Error("Unknown filter predicate op: " + op);
}

export function buildDslGen(spec: Record<string, unknown>): Gen<unknown> {
  const kind = String(spec.kind);
  if (kind === "constant") {
    return new Gen(() => spec.value);
  }
  if (kind === "bool") {
    const p = spec.p !== undefined ? Number(spec.p) : 0.5;
    return new Gen((src) => drawBool(src, p));
  }
  if (kind === "int") {
    const lo = BigInt(spec.min as number | string);
    const hi = BigInt(spec.max as number | string);
    const orig =
      spec.origin !== undefined && spec.origin !== null
        ? BigInt(spec.origin as number | string)
        : undefined;
    return new Gen((src) => Number(drawBigIntRange(src, lo, hi, orig)));
  }
  if (kind === "int64" || kind === "uint64") {
    const lo = BigInt(spec.min as number | string);
    const hi = BigInt(spec.max as number | string);
    const orig =
      spec.origin !== undefined && spec.origin !== null
        ? BigInt(spec.origin as number | string)
        : undefined;
    return new Gen((src) => drawBigIntRange(src, lo, hi, orig));
  }
  if (kind === "int128") {
    const lo = BigInt(spec.min as number | string);
    const hi = BigInt(spec.max as number | string);
    const orig =
      spec.origin !== undefined && spec.origin !== null
        ? BigInt(spec.origin as number | string)
        : undefined;
    return new Gen((src) => drawInt128Range(src, lo, hi, orig));
  }
  if (kind === "uint128") {
    const lo = BigInt(spec.min as number | string);
    const hi = BigInt(spec.max as number | string);
    const orig =
      spec.origin !== undefined && spec.origin !== null
        ? BigInt(spec.origin as number | string)
        : undefined;
    return new Gen((src) => drawUint128Range(src, lo, hi, orig));
  }
  if (kind in NONZERO_WIDTHS) {
    return buildNonZeroGen(kind);
  }
  if (kind === "float32") {
    const min =
      spec.min !== undefined ? roundFloat32(parseDslFloat(spec.min)) : -F32_MAX;
    const max =
      spec.max !== undefined ? roundFloat32(parseDslFloat(spec.max)) : F32_MAX;
    const allowNan = Boolean(spec.allowNan ?? false);
    const allowInfinity = Boolean(spec.allowInfinity ?? false);
    const allowNegZero = Boolean(spec.allowNegZero ?? true);
    return new Gen(
      (src) => new DslFloatBox(drawFloat32(src, { min, max, allowNan, allowInfinity, allowNegZero })),
    );
  }
  if (kind === "float64") {
    const min = spec.min !== undefined ? parseDslFloat(spec.min) : -DBL_MAX;
    const max = spec.max !== undefined ? parseDslFloat(spec.max) : DBL_MAX;
    const allowNan = Boolean(spec.allowNan ?? false);
    const allowInfinity = Boolean(spec.allowInfinity ?? false);
    const allowNegZero = Boolean(spec.allowNegZero ?? true);
    return new Gen(
      (src) => new DslFloatBox(drawFloat64(src, { min, max, allowNan, allowInfinity, allowNegZero })),
    );
  }
  if (kind === "bytes") {
    const minLen = spec.minLen !== undefined ? Number(spec.minLen) : 0;
    const maxLen = spec.maxLen !== undefined ? Number(spec.maxLen) : 64;
    return new Gen((src) => drawBytes(src, minLen, maxLen));
  }
  if (kind === "string") {
    const minLen = spec.minLen !== undefined ? Number(spec.minLen) : 0;
    const maxLen = spec.maxLen !== undefined ? Number(spec.maxLen) : 64;
    const charset = (spec.charset !== undefined ? String(spec.charset) : "unicode") as CharsetName;
    return new Gen((src) => drawString(src, minLen, maxLen, charset));
  }
  if (kind === "array") {
    const elemGen = buildDslGen(spec.elem as Record<string, unknown>);
    const minLen = spec.minLen !== undefined ? Number(spec.minLen) : 0;
    const maxLen = spec.maxLen !== undefined ? Number(spec.maxLen) : 32;
    return new Gen((src) => drawCollectionElements(src, minLen, maxLen, (s) => elemGen.draw(s)));
  }
  if (kind === "set") {
    const elemGen = buildDslGen(spec.elem as Record<string, unknown>);
    const minLen = spec.minLen !== undefined ? Number(spec.minLen) : 0;
    const maxLen = spec.maxLen !== undefined ? Number(spec.maxLen) : 32;
    return new Gen((src) =>
      drawCollectionElements(src, minLen, maxLen, (s) => elemGen.draw(s), (v, ids) =>
        canonicalValueKey(unwrapDslValue(v), ids),
      ),
    );
  }
  if (kind === "tuple") {
    const itemGens = (spec.items as Record<string, unknown>[]).map(buildDslGen);
    return new Gen((src) => {
      const sp = src.beginSpan(SpanKind.Custom);
      try {
        return itemGens.map((g) => g.draw(src));
      } finally {
        src.endSpan(sp);
      }
    });
  }
  if (kind === "record") {
    const fields = (spec.fields as { name: string; gen: Record<string, unknown> }[]).map((f) => ({
      name: f.name,
      gen: buildDslGen(f.gen),
    }));
    return new Gen((src) => {
      const sp = src.beginSpan(SpanKind.Custom);
      try {
        const out: Record<string, unknown> = {};
        for (let i = 0; i < fields.length; i++) {
          const f = fields[i]!;
          out[f.name] = f.gen.draw(src);
        }
        return out;
      } finally {
        src.endSpan(sp);
      }
    });
  }
  if (kind === "constantFrom") {
    const values = spec.values as unknown[];
    return constantFrom(...(values as [unknown, ...unknown[]]));
  }
  if (kind === "oneOf") {
    const opts = (spec.options as Record<string, unknown>[]).map(buildDslGen);
    const nBig = BigInt(opts.length);
    return new Gen((src) => {
      const sp = src.beginSpan(SpanKind.Alt);
      try {
        const idx = Number(src.drawAtom(nBig, 0n));
        return opts[idx]!.draw(src);
      } finally {
        src.endSpan(sp);
      }
    });
  }
  if (kind === "frequency") {
    const branches = (spec.options as { weight: number; gen: Record<string, unknown> }[]).map((wb) => ({
      weight: BigInt(wb.weight),
      gen: buildDslGen(wb.gen),
    }));
    return new Gen((src) => drawFrequency(src, branches));
  }
  if (kind === "filter") {
    const inner = buildDslGen(spec.gen as Record<string, unknown>);
    const pred = spec.pred as Record<string, unknown>;
    const maxTries = spec.maxTries !== undefined ? Number(spec.maxTries) : 16;
    return inner.filter((v) => evalSimpleFilter(v, pred), maxTries);
  }
  if (kind === "label") {
    return buildDslGen(spec.gen as Record<string, unknown>).label(String(spec.name));
  }
  if (kind === "withLabels") {
    const inner = buildDslGen(spec.gen as Record<string, unknown>);
    return new Gen((src) => {
      const mark = src.labels.length;
      const value = inner.draw(src);
      return { value, labels: src.labels.slice(mark) };
    });
  }
  if (kind === "edges") {
    return buildDslGen(spec.gen as Record<string, unknown>).edges(Boolean(spec.enabled));
  }
  if (kind === "flatMap") {
    const headGen = buildDslGen(spec.gen as Record<string, unknown>);
    const bindKind = String(spec.bind);
    if (bindKind === "repeatLen") {
      const elemSpec = spec.elem as Record<string, unknown>;
      return headGen.flatMap((headVal) => {
        const n = Number(unwrapDslValue(headVal));
        return buildDslGen({ kind: "array", elem: elemSpec, minLen: n, maxLen: n }).map((items) => ({
          n,
          items,
        }));
      });
    }
    if (bindKind === "rangeFromFirst") {
      return headGen.flatMap((headVal) => {
        const lo = Number(unwrapDslValue(headVal));
        return buildDslGen({ kind: "int", min: lo, max: lo + 100 }).map((hi) => [lo, hi]);
      });
    }
    throw new Error("Unknown flatMap bind kind: " + bindKind);
  }
  if (kind === "recursive") {
    const maxDepth = spec.maxDepth !== undefined ? Number(spec.maxDepth) : 5;
    const baseGen = buildDslGen(spec.base as Record<string, unknown>);
    const runDepth = (depth: number): Gen<unknown> => {
      if (depth >= maxDepth) return baseGen;
      return new Gen((src) => {
        const sub = runDepth(depth + 1);
        const branchGen = new Gen((s2) => ({
          branch: [sub.draw(s2), sub.draw(s2)],
        }));
        return drawFrequency(src, [
          { weight: 3n, gen: baseGen },
          { weight: 1n, gen: branchGen },
        ]);
      });
    };
    return runDepth(0);
  }
  throw new Error("Unknown generator kind: " + kind);
}

export function evalTopLevelDslGen(src: ChoiceSource, spec: Record<string, unknown>): unknown {
  const g = buildDslGen(spec);
  const argSp = src.beginSpan(SpanKind.Arg);
  try {
    return g.draw(src);
  } finally {
    src.endSpan(argSp);
  }
}

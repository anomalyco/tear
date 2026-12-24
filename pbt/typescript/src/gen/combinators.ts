import { SpanKind } from "../engine/atom.ts";
import { drawShared } from "../engine/copy.ts";
import { ChoiceSource } from "../engine/source.ts";
import { array, bytes, char, dictionary, map, set, string, stringOf, uniqueArray } from "./collections.ts";
import { date, url } from "./domain.ts";
import { float64 } from "./float64.ts";
import { Gen } from "./gen-core.ts";
import { bool, constant, int, int64, uint64 } from "./primitives.ts";
import { utf16CodeUnits, wtf16String } from "./wtf16.ts";

export type InferGenTuple<T extends readonly Gen<unknown>[]> = {
  -readonly [K in keyof T]: T[K] extends Gen<infer U> ? U : never;
};

export type InferGenRecord<S extends Record<string, Gen<unknown>>> = {
  [K in keyof S]: S[K] extends Gen<infer U> ? U : never;
};

export function tuple<const T extends readonly Gen<any>[]>(...items: T): Gen<InferGenTuple<T>> {
  return new Gen<InferGenTuple<T>>((src) => {
    const sp = src.beginSpan(SpanKind.Custom);
    try {
      const out: unknown[] = [];
      for (let i = 0; i < items.length; i++) {
        out.push(items[i]!.draw(src));
      }
      return out as InferGenTuple<T>;
    } finally {
      src.endSpan(sp);
    }
  });
}

export function record<S extends Record<string, Gen<any>>>(shape: S): Gen<InferGenRecord<S>> {
  const entries = Object.entries(shape);
  return new Gen<InferGenRecord<S>>((src) => {
    const sp = src.beginSpan(SpanKind.Custom);
    try {
      const out: Record<string, unknown> = {};
      for (let i = 0; i < entries.length; i++) {
        const [key, fieldGen] = entries[i]!;
        // Define rather than assign so a "__proto__" field is an own property, not the prototype setter.
        Object.defineProperty(out, key, {
          value: fieldGen.draw(src),
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
      return out as InferGenRecord<S>;
    } finally {
      src.endSpan(sp);
    }
  });
}

export function oneOf<const T extends readonly [Gen<any>, ...Gen<any>[]]>(
  ...branches: T
): Gen<InferGenTuple<T>[number]>;
export function oneOf<const T extends readonly Gen<any>[]>(branches: T): Gen<InferGenTuple<T>[number]>;
export function oneOf<T>(branches: readonly Gen<T>[]): Gen<T>;
export function oneOf(...args: any[]): Gen<any> {
  const branches: readonly Gen<any>[] =
    args.length === 1 && Array.isArray(args[0]) ? args[0] : args;
  if (branches.length === 0) {
    throw new RangeError("oneOf requires at least one branch");
  }
  const nBig = BigInt(branches.length);
  return new Gen<any>((src) => {
    const sp = src.beginSpan(SpanKind.Alt);
    try {
      const idx = Number(src.drawAtom(nBig, 0n));
      return branches[idx]!.draw(src);
    } finally {
      src.endSpan(sp);
    }
  });
}

/**
 * Picks one of a fixed list of values, shrinking toward the first (§4.7): the same choices as
 * `oneOf(values.map(constant))`, copying the value as `constant` does. Literal types are kept, so `constantFrom("a", "b")` is `Gen<"a" | "b">`.
 */
export function constantFrom<const T extends readonly [unknown, ...unknown[]]>(...values: T): Gen<T[number]>;
/** Spreading an array (`constantFrom(...names)`) gives its element type; the array must not be empty. */
export function constantFrom<T>(...values: readonly T[]): Gen<T>;
export function constantFrom(...values: readonly unknown[]): Gen<unknown> {
  if (values.length === 0) {
    throw new RangeError("constantFrom requires at least one value");
  }
  const items = values.slice();
  const nBig = BigInt(items.length);
  return new Gen<unknown>((src) => {
    const sp = src.beginSpan(SpanKind.Alt);
    try {
      return drawShared(items[Number(src.drawAtom(nBig, 0n))], src.snapshots);
    } finally {
      src.endSpan(sp);
    }
  });
}

export type WeightedBranch<T> = readonly [number, Gen<T>] | { readonly weight: number; readonly gen: Gen<T> };

/** The value type a `frequency` branch draws. */
export type InferWeightedBranch<B> = B extends readonly [number, Gen<infer U>]
  ? U
  : B extends { readonly gen: Gen<infer U> }
    ? U
    : never;

export function drawFrequency<T>(
  src: ChoiceSource,
  normalized: readonly { weight: bigint; gen: Gen<T> }[],
): T {
  const sp = src.beginSpan(SpanKind.Alt);
  try {
    const nBig = BigInt(normalized.length);
    let idx: number;
    if (src.isExploring) {
      idx = src.rng!.weightedIndex(normalized.map((b) => b.weight));
      src.recordExploredAtom(BigInt(idx), nBig, 0n);
    } else {
      idx = Number(src.drawAtom(nBig, 0n));
    }
    return normalized[idx]!.gen.draw(src);
  } finally {
    src.endSpan(sp);
  }
}

/**
 * Picks a branch with probability proportional to its weight, shrinking toward the first (§4.7).
 * The result is the union of the branches' types: `frequency([[6, constant("small")], [1, constant("huge")]])`
 * is `Gen<"small" | "huge">`.
 */
export function frequency<const B extends readonly WeightedBranch<any>[]>(
  branches: B,
): Gen<InferWeightedBranch<B[number]>>;
export function frequency<T>(branches: readonly WeightedBranch<T>[]): Gen<T>;
export function frequency<T>(branches: readonly WeightedBranch<T>[]): Gen<T> {
  if (branches.length === 0) {
    throw new RangeError("frequency requires at least one weighted branch");
  }
  const normalized = branches.map((entry) => {
    const weightNum = Array.isArray(entry) ? entry[0] : (entry as { weight: number }).weight;
    const branchGen = (Array.isArray(entry) ? entry[1] : (entry as { gen: Gen<T> }).gen) as Gen<T>;
    if (!Number.isInteger(weightNum) || weightNum < 1) {
      throw new RangeError("frequency weight must be an integer >= 1, got " + String(weightNum));
    }
    return { weight: BigInt(weightNum), gen: branchGen };
  });
  return new Gen<T>((src) => drawFrequency(src, normalized));
}

/** The empty value an `option` draws, and shrinks to. Defaults to `null`. */
export interface OptionOptions<N> {
  /** The empty value: `{ nil: undefined }` makes `gen.option(g, { nil: undefined })` a `Gen<T | undefined>`. */
  nil: N;
}

/**
 * Draws the empty value once in five and `g`'s value the other four times, shrinking to the
 * empty value (§4.7 analogue). The empty value is `null`, or `opts.nil` when given, copied as
 * `constant` does.
 */
export function option<T>(g: Gen<T>): Gen<T | null>;
export function option<T, const N>(g: Gen<T>, opts: OptionOptions<N>): Gen<T | N>;
export function option<T, N = null>(g: Gen<T>, opts?: OptionOptions<N>): Gen<T | N> {
  const nil = opts === undefined ? (null as N) : opts.nil;
  return frequency<T | N>([
    { weight: 1, gen: constant(nil) },
    { weight: 4, gen: g },
  ]);
}

export interface RecursiveOptions {
  maxDepth?: number;
}

export function recursive<T>(
  base: Gen<T>,
  extend: (self: Gen<T>) => Gen<T>,
  opts?: RecursiveOptions,
): Gen<T> {
  const maxDepth = opts?.maxDepth ?? 5;
  if (!Number.isInteger(maxDepth) || maxDepth < 0) {
    throw new RangeError("recursive maxDepth must be an integer >= 0, got " + String(maxDepth));
  }
  const atDepth = (depth: number): Gen<T> => {
    if (depth >= maxDepth) {
      return base;
    }
    return new Gen<T>((src) => {
      const nextSelf = new Gen<T>((s2) => atDepth(depth + 1).draw(s2));
      const extended = extend(nextSelf);
      return drawFrequency(src, [
        { weight: 3n, gen: base },
        { weight: 1n, gen: extended },
      ]);
    });
  };
  return atDepth(0);
}

/**
 * Switches edge bias on or off for every draw inside `g` (§4.7 item 9); same as `g.edges(enabled)`.
 */
export function edges<T>(g: Gen<T>, enabled: boolean): Gen<T> {
  return g.edges(enabled);
}

/**
 * Records `name` as a label each time `g` is drawn (§4.7 item 10); same as `g.label(name)`.
 */
export function label<T>(name: string, g: Gen<T>): Gen<T> {
  return g.label(name);
}

export const gen = {
  constant,
  bool,
  int,
  int64,
  uint64,
  float64,
  date,
  bytes,
  char,
  string,
  stringOf,
  url,
  wtf16String,
  utf16CodeUnits,
  array,
  set,
  uniqueArray,
  map,
  dictionary,
  tuple,
  record,
  oneOf,
  constantFrom,
  frequency,
  option,
  recursive,
  edges,
  label,
} as const;

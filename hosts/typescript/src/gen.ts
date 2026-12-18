/**
 * Generators for action arguments, as serialisable descriptions the engine draws from.
 *
 * A generator here is data, not code: the engine turns it into a tear-pbt generator and draws
 * it from its own choice tape, so every draw replays and shrinks exactly as in a Rust test.
 * Tests never see randomness. Each description draws the same choices as the matching Rust
 * generator (`g.alphanumeric()` is `gen::alphanumeric()`).
 */

export type Charset = "alphanumeric" | "ascii_printable" | "ascii" | "unicode";

export type GenDesc =
  | { kind: "const"; value: unknown }
  | { kind: "bool" }
  | { kind: "int"; min: number; max: number }
  | { kind: "string"; charset?: Charset; minLen?: number; maxLen?: number }
  | { kind: "element"; values: unknown[] }
  | { kind: "oneOf"; of: GenDesc[] }
  | { kind: "frequency"; of: { weight: number; gen: GenDesc }[] }
  | { kind: "option"; of: GenDesc }
  | { kind: "array"; of: GenDesc; minLen?: number; maxLen?: number }
  | { kind: "tuple"; of: GenDesc[] }
  | { kind: "object"; fields: Record<string, GenDesc>; order?: string[] };

/** A generator of `T` values: a description plus its value type. */
export interface Gen<T> {
  readonly desc: GenDesc;
  /** Type-level only. */
  readonly __value?: T;
}

/** One choice a test offers for the next step: an exact action, or a named generator. */
export type Choice<A> = { weight?: number; action: A } | { weight?: number; name: string; gen: Gen<A> };

/** Whether `weight` is a whole number >= 1. */
function checkedWeight(what: string, weight: number): number {
  if (!Number.isInteger(weight) || weight < 1) {
    throw new Error(`${what}: weight must be a whole number >= 1, got ${String(weight)}`);
  }
  return weight;
}

/** An exact action, drawn with `weight` (default 1). */
export function choice<const A>(action: A, weight = 1): Choice<A> {
  return { weight: checkedWeight("choice", weight), action };
}

/** An action drawn from `gen`, recorded under `name`, with `weight` (default 1). */
export function generated<A>(name: string, gen: Gen<A>, weight = 1): Choice<A> {
  if (typeof name !== "string" || name.length === 0) throw new Error("generated needs a non-empty name");
  if (!isGen(gen)) throw new Error(`generated("${name}"): gen must be a generator`);
  return { weight: checkedWeight(`generated("${name}")`, weight), name, gen };
}

type ValueOf<G> = G extends Gen<infer T> ? T : never;

/** `items`, or an error at the call that passed none: there's nothing to draw from. */
function nonEmpty<T>(what: string, items: readonly T[]): readonly T[] {
  if (items.length === 0) {
    throw new Error(`${what} needs at least one value to draw from`);
  }
  return items;
}

function gen<T>(desc: GenDesc): Gen<T> {
  return { desc };
}

interface StringOptions {
  minLen?: number;
  maxLen?: number;
}

function str(charset: Charset, opts: StringOptions = {}): Gen<string> {
  return gen({ kind: "string", charset, ...opts });
}

export const g = {
  constant: <const T>(value: T): Gen<T> => gen({ kind: "const", value }),
  bool: (): Gen<boolean> => gen({ kind: "bool" }),
  int: (min: number, max: number): Gen<number> => gen({ kind: "int", min, max }),
  string: (opts: StringOptions & { charset?: Charset } = {}): Gen<string> =>
    str(opts.charset ?? "unicode", opts),
  alphanumeric: (opts?: StringOptions) => str("alphanumeric", opts),
  ascii: (opts?: StringOptions) => str("ascii", opts),
  asciiPrintable: (opts?: StringOptions) => str("ascii_printable", opts),
  element: <const T>(values: readonly T[]): Gen<T> =>
    gen({ kind: "element", values: [...nonEmpty("g.element", values)] }),
  oneOf: <G extends Gen<unknown>[]>(...of: G): Gen<ValueOf<G[number]>> =>
    gen({ kind: "oneOf", of: nonEmpty("g.oneOf", of).map((x) => x.desc) }),
  frequency: <T>(...of: [number, Gen<T>][]): Gen<T> =>
    gen({
      kind: "frequency",
      of: nonEmpty("g.frequency", of).map(([weight, x]) => {
        if (!Number.isInteger(weight) || weight < 1) {
          throw new Error(`g.frequency: each weight must be a whole number >= 1, got ${weight}`);
        }
        return { weight, gen: x.desc };
      }),
    }),
  option: <T>(of: Gen<T>): Gen<T | null> => gen({ kind: "option", of: of.desc }),
  array: <T>(of: Gen<T>, opts: StringOptions = {}): Gen<T[]> =>
    gen({ kind: "array", of: of.desc, ...opts }),
  tuple: <G extends Gen<unknown>[]>(...of: G): Gen<{ [K in keyof G]: ValueOf<G[K]> }> =>
    gen({ kind: "tuple", of: of.map((x) => x.desc) }),
  /** An object drawn field by field, in order (pass `order` to preserve author order for integer-like keys). Plain values are constants. */
  object: <const F extends Record<string, unknown>>(
    fields: F,
    order?: readonly (keyof F & string)[],
  ): Gen<{ [K in keyof F]: F[K] extends Gen<infer T> ? T : F[K] }> => {
    const out: Record<string, GenDesc> = {};
    for (const [k, v] of Object.entries(fields)) {
      out[k] = isGen(v) ? v.desc : { kind: "const", value: v };
    }
    const keys = Object.keys(fields);
    if (order !== undefined) {
      const seen = new Set<string>();
      for (const k of order) {
        if (!Object.prototype.hasOwnProperty.call(fields, k)) {
          throw new Error(`g.object: order contains unknown key "${k}"`);
        }
        if (seen.has(k)) {
          throw new Error(`g.object: order contains duplicate key "${k}"`);
        }
        seen.add(k);
      }
      if (seen.size !== keys.length) {
        const missing = keys.filter((k) => !seen.has(k));
        throw new Error(`g.object: order is missing key(s): ${missing.join(", ")}`);
      }
    }
    const hasIntKey = keys.some((k) => /^(?:0|[1-9]\d*)$/.test(k));
    const resolvedOrder = order !== undefined ? [...order] : hasIntKey ? keys : undefined;
    return gen(resolvedOrder !== undefined ? { kind: "object", fields: out, order: resolvedOrder } : { kind: "object", fields: out });
  },
};

const GEN_KINDS: Readonly<Record<GenDesc["kind"], true>> = {
  const: true,
  bool: true,
  int: true,
  string: true,
  element: true,
  oneOf: true,
  frequency: true,
  option: true,
  array: true,
  tuple: true,
  object: true,
};

export function isGen(v: unknown): v is Gen<unknown> {
  if (typeof v !== "object" || v === null || !("desc" in v)) return false;
  const desc = (v as { desc: unknown }).desc;
  if (typeof desc !== "object" || desc === null || Array.isArray(desc) || !("kind" in desc)) return false;
  const kind = (desc as { kind: unknown }).kind;
  return typeof kind === "string" && Object.prototype.hasOwnProperty.call(GEN_KINDS, kind);
}

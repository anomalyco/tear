import { assertU64 } from "../core/prng.ts";

export const SpanKind = {
  Arg: 0,
  Collection: 1,
  Elem: 2,
  Alt: 3,
  Custom: 4,
} as const;
export type SpanKind = (typeof SpanKind)[keyof typeof SpanKind];

export type SpanKindName = "arg" | "collection" | "elem" | "alt" | "custom";

const SPAN_KIND_TO_NAME: readonly SpanKindName[] = ["arg", "collection", "elem", "alt", "custom"];

const NAME_TO_SPAN_KIND: Readonly<Record<SpanKindName, SpanKind>> = {
  arg: SpanKind.Arg,
  collection: SpanKind.Collection,
  elem: SpanKind.Elem,
  alt: SpanKind.Alt,
  custom: SpanKind.Custom,
};

export function spanKindToString(kind: SpanKind): SpanKindName {
  const name = SPAN_KIND_TO_NAME[kind];
  if (name === undefined) {
    throw new RangeError("Invalid SpanKind value: " + String(kind));
  }
  return name;
}

export function spanKindFromString(name: string): SpanKind {
  if (!Object.prototype.hasOwnProperty.call(NAME_TO_SPAN_KIND, name)) {
    throw new RangeError("Invalid SpanKind name: " + name);
  }
  return NAME_TO_SPAN_KIND[name as SpanKindName];
}

export interface ChoiceAtomJson {
  value: string;
  width: string;
  shrinkToward: string;
}

export interface Span {
  readonly kind: SpanKind;
  readonly start: number;
  readonly end: number;
}

export interface SpanJson {
  kind: SpanKindName;
  start: number;
  end: number;
}

export function spanToJSON(span: Span): SpanJson {
  return {
    kind: spanKindToString(span.kind),
    start: span.start,
    end: span.end,
  };
}

export function spanFromJSON(json: SpanJson): Span {
  if (!Number.isInteger(json.start) || !Number.isInteger(json.end) || json.start < 0 || json.end < json.start) {
    throw new RangeError("Invalid span bounds [" + String(json.start) + ", " + String(json.end) + "]");
  }
  return {
    kind: spanKindFromString(json.kind),
    start: json.start,
    end: json.end,
  };
}

export function parseU64Decimal(text: string, label = "u64"): bigint {
  if (typeof text !== "string" || !/^(0|[1-9][0-9]{0,19})$/.test(text)) {
    throw new RangeError("Invalid " + label + " decimal string: " + String(text));
  }
  const v = BigInt(text);
  assertU64(v, label);
  return v;
}

export class ChoiceAtom {
  public readonly value: bigint;
  public readonly width: bigint;
  public readonly shrinkToward: bigint;

  constructor(value: bigint, width: bigint, shrinkToward = 0n) {
    assertU64(width, "atom.width");
    assertU64(value, "atom.value");
    assertU64(shrinkToward, "atom.shrinkToward");
    if (width >= 1n) {
      if (value >= width) {
        throw new RangeError("atom.value " + value.toString() + " >= width " + width.toString());
      }
      if (shrinkToward >= width) {
        throw new RangeError("atom.shrinkToward " + shrinkToward.toString() + " >= width " + width.toString());
      }
    }
    this.value = value;
    this.width = width;
    this.shrinkToward = shrinkToward;
  }

  toJSON(): ChoiceAtomJson {
    return {
      value: this.value.toString(),
      width: this.width.toString(),
      shrinkToward: this.shrinkToward.toString(),
    };
  }

  static fromJSON(json: ChoiceAtomJson): ChoiceAtom {
    return new ChoiceAtom(
      parseU64Decimal(json.value, "atom.value"),
      parseU64Decimal(json.width, "atom.width"),
      parseU64Decimal(json.shrinkToward, "atom.shrinkToward"),
    );
  }
}

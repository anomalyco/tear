import { ChoiceAtom, type ChoiceAtomJson, type Span, type SpanJson, type SpanKind, spanFromJSON, spanToJSON } from "./atom.ts";
import { type Reader, type Writer } from "../core/codec.ts";

/** Maximum atoms on one tape (§2.6, §7.4). */
export const MAX_TAPE_ATOMS = 65_536;
/** Maximum spans on one tape (§2.6, §7.4). */
export const MAX_TAPE_SPANS = 65_536;

export interface PlainTapeBodyJson {
  atoms: ChoiceAtomJson[];
  spans: SpanJson[];
}

export interface PlainTapeJson extends PlainTapeBodyJson {
  kind: "plain";
}

/** A choice tape: the atoms a draw made and its pre-order spans (§2.5). */
export class PlainTape {
  public atoms: ChoiceAtom[];
  public spans: Span[];

  constructor(atoms: ChoiceAtom[] = [], spans: Span[] = []) {
    this.atoms = atoms;
    this.spans = spans;
  }

  clone(): PlainTape {
    return new PlainTape(this.atoms.slice(), this.spans.slice());
  }

  toBodyJSON(): PlainTapeBodyJson {
    return { atoms: this.atoms.map((a) => a.toJSON()), spans: this.spans.map(spanToJSON) };
  }

  toJSON(): PlainTapeJson {
    return { kind: "plain", ...this.toBodyJSON() };
  }

  /** Validates atom/span caps, span bounds and pre-order span nesting (§2.5, §7.4). */
  validate(): void {
    if (this.atoms.length > MAX_TAPE_ATOMS) {
      throw new RangeError("atom count exceeds MAX_TAPE_ATOMS");
    }
    if (this.spans.length > MAX_TAPE_SPANS) {
      throw new RangeError("span count exceeds MAX_TAPE_SPANS");
    }
    const atomLen = this.atoms.length;
    const stack: Span[] = [];
    let prevTopEnd = 0;
    for (const s of this.spans) {
      if (s.end < s.start || s.end > atomLen) {
        throw new RangeError("span out of atom bounds");
      }
      while (stack.length > 0 && s.start >= stack[stack.length - 1]!.end) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];
      if (parent !== undefined) {
        if (s.start < parent.start || s.end > parent.end) {
          throw new RangeError("overlapping non-nested span");
        }
      } else {
        if (s.start < prevTopEnd) {
          throw new RangeError("spans not in pre-order");
        }
        prevTopEnd = s.end;
      }
      stack.push(s);
    }
  }

  static fromJSON(json: PlainTapeBodyJson | PlainTapeJson): PlainTape {
    if ("kind" in json && json.kind !== "plain") {
      throw new TypeError("Expected PlainTape kind 'plain', got " + String((json as { kind?: unknown }).kind));
    }
    if (json.atoms.length > MAX_TAPE_ATOMS) {
      throw new RangeError("atom count exceeds MAX_TAPE_ATOMS");
    }
    if (json.spans.length > MAX_TAPE_SPANS) {
      throw new RangeError("span count exceeds MAX_TAPE_SPANS");
    }
    const tape = new PlainTape(json.atoms.map((a) => ChoiceAtom.fromJSON(a)), json.spans.map(spanFromJSON));
    tape.validate();
    return tape;
  }

  /** The atoms as value, width, shrink-toward word triples, as the core reads them. */
  words(): BigUint64Array {
    const out = new BigUint64Array(this.atoms.length * 3);
    for (let i = 0; i < this.atoms.length; i++) {
      const a = this.atoms[i]!;
      out[3 * i] = a.value;
      out[3 * i + 1] = a.width;
      out[3 * i + 2] = a.shrinkToward;
    }
    return out;
  }

  static fromWords(words: BigUint64Array, spans: Span[] = []): PlainTape {
    assertWordTriples(words);
    const atoms: ChoiceAtom[] = [];
    for (let i = 0; i < words.length; i += 3) {
      atoms.push(new ChoiceAtom(words[i]!, words[i + 1]!, words[i + 2]!));
    }
    return new PlainTape(atoms, spans);
  }
}

/** Asserts `words` is whole value, width and shrink-toward triples, as the core reads them. */
export function assertWordTriples(words: BigUint64Array): void {
  if (words.length % 3 !== 0) {
    throw new RangeError(
      "A choice tape is whole value, width and shrink-toward word triples; got " + String(words.length) + " words",
    );
  }
}

export function writeSpans(w: Writer, spans: readonly Span[]): void {
  w.u32(spans.length);
  for (const s of spans) w.u8(s.kind).u32(s.start).u32(s.end);
}

export function readSpans(r: Reader): Span[] {
  const n = r.u32();
  const spans: Span[] = [];
  for (let i = 0; i < n; i++) spans.push({ kind: r.u8() as SpanKind, start: r.u32(), end: r.u32() });
  return spans;
}

/** Atoms written inline in a message (`u32` count, then value, width, shrink-toward). */
export function readInlineTape(r: Reader): PlainTape {
  const n = r.u32();
  const atoms: ChoiceAtom[] = [];
  for (let i = 0; i < n; i++) atoms.push(new ChoiceAtom(r.u64(), r.u64(), r.u64()));
  return new PlainTape(atoms, readSpans(r));
}

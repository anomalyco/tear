import { describe, expect, test } from "bun:test";
import { ChoiceAtom, SpanKind } from "../src/engine/atom.ts";
import { ChoiceRng, MASK64, TAG_RUN_INDEX, deriveSubseed, mix64 } from "../src/core/prng.ts";
import { encodeToken } from "../src/core/token.ts";
import { core, receive, u64 } from "../src/core/wasm.ts";
import { ChoiceSource, OverrunAbortError } from "../src/engine/source.ts";
import { MAX_TAPE_ATOMS, MAX_TAPE_SPANS, PlainTape } from "../src/engine/tape.ts";

const SplitMix64 = ChoiceRng;
const atomRank = (v: bigint, w: bigint, z: bigint): bigint => u64(core.rank_of(v, w, z));
const rankToValue = (r: bigint, w: bigint, z: bigint): bigint => u64(core.value_of_rank(r, w, z));

describe("SplitMix64 & PRNG", () => {
  test("matches worked vector for seed = 0", () => {
    const rng = new SplitMix64(0n);
    expect(rng.nextU64()).toBe(16294208416658607535n);
    expect(rng.nextU64()).toBe(7960286522194355700n);
    expect(rng.nextU64()).toBe(487617019471545679n);
  });

  test("the core's bulk words continue the stream across refills", () => {
    const rng = new ChoiceRng(5n);
    const words: bigint[] = [];
    for (let i = 0; i < 300; i++) words.push(rng.nextU64());
    // SplitMix64 by hand: state += gamma, then mix.
    let state = 5n;
    for (let i = 0; i < 300; i++) {
      state = (state + 0x9E3779B97F4A7C15n) & MASK64;
      expect(words[i]).toBe(mix64((state - 0x9E3779B97F4A7C15n) & MASK64));
    }
    expect(rng.state).toBe(state);
  });

  test("below(1n) consumes zero PRNG steps and below(0n) draws full u64", () => {
    const rng = new SplitMix64(42n);
    const s0 = rng.state;
    expect(rng.below(1n)).toBe(0n);
    expect(rng.state).toBe(s0);

    const rngA = new SplitMix64(42n);
    const rngB = new SplitMix64(42n);
    expect(rngA.below(0n)).toBe(rngB.nextU64());
    expect(rngA.state).toBe(rngB.state);
  });

  test("chance(0) and chance(1) consume zero PRNG steps", () => {
    const rng = new SplitMix64(99n);
    const s0 = rng.state;
    expect(rng.chance(0)).toBe(false);
    expect(rng.chance(1)).toBe(true);
    expect(rng.state).toBe(s0);
  });

  test("deriveSubseed is deterministic and isolated across indices", () => {
    const a = deriveSubseed(123n, 0n, TAG_RUN_INDEX);
    const b = deriveSubseed(123n, 1n, TAG_RUN_INDEX);
    expect(a).not.toBe(b);
    expect(deriveSubseed(123n, 0n, TAG_RUN_INDEX)).toBe(a);
  });
});

describe("ChoiceAtom & bijective simplicity rank", () => {
  test("matches worked example width = 6, shrinkToward = 4", () => {
    const expectedRanks: [bigint, bigint][] = [
      [4n, 0n],
      [5n, 1n],
      [3n, 2n],
      [2n, 3n],
      [1n, 4n],
      [0n, 5n],
    ];
    for (const [val, rk] of expectedRanks) {
      expect(atomRank(val, 6n, 4n)).toBe(rk);
      expect(rankToValue(rk, 6n, 4n)).toBe(val);
    }
  });

  test("bijects across full u64 sentinel width = 0", () => {
    const z = 1n << 63n;
    const samples = [0n, 1n, z - 1n, z, z + 1n, MASK64 - 1n, MASK64];
    for (const v of samples) {
      const r = atomRank(v, 0n, z);
      expect(rankToValue(r, 0n, z)).toBe(v);
    }
  });
});

describe("PlainTape & ChoiceSource", () => {
  test("clamps shifted widths by rank, drops under-runs, and zeroes over-runs in replay", () => {
    const recorded = new PlainTape(
      [new ChoiceAtom(5n, 10n, 4n), new ChoiceAtom(9n, 10n, 0n), new ChoiceAtom(3n, 5n, 0n)],
      [],
    );
    const src = ChoiceSource.forReplay(recorded);
    // Atom 0: recorded value 5 (width 10, z 4) -> rank 1. Requested width 3, z 1 -> rank 1 => value 2
    expect(src.drawAtom(3n, 1n)).toBe(2n);
    // Atom 1: recorded rank 9 clamped to width 4 (max rank 3), z 0 -> value 3
    expect(src.drawAtom(4n, 0n)).toBe(3n);
    // Atom 2 is unconsumed (under-run): output only has 2 atoms!
    expect(src.output.atoms.length).toBe(2);

    // Over-run in replay mode yields shrinkToward
    const srcOver = ChoiceSource.forReplay(new PlainTape());
    expect(srcOver.drawAtom(10n, 7n)).toBe(7n);
  });

  test("forReplay rejects raw words whose atom is outside its width", () => {
    expect(() => ChoiceSource.forReplay(new BigUint64Array([999n, 5n, 0n]))).toThrow(RangeError);
    expect(() => ChoiceSource.forReplay(new BigUint64Array([1n, 5n, 5n]))).toThrow(RangeError);
    expect(() => ChoiceSource.forReplay(new BigUint64Array([5n, 5n, 1n]))).toThrow(RangeError);
    // width 0 is the full-u64 sentinel, so every value is in range.
    const whole = ChoiceSource.forReplay(new BigUint64Array([999n, 0n, 0n]));
    expect(whole.drawAtom(0n, 0n)).toBe(999n);
  });

  test("fromWords rejects words that are not whole triples", () => {
    expect(() => PlainTape.fromWords(new BigUint64Array([1n, 2n, 0n, 3n]))).toThrow(RangeError);
    expect(() => PlainTape.fromWords(new BigUint64Array([1n, 2n]))).toThrow(RangeError);
    expect(PlainTape.fromWords(new BigUint64Array([1n, 2n, 0n])).atoms.length).toBe(1);
  });

  test("inserting a span does not invalidate open handles", () => {
    const src = ChoiceSource.forExploration(new SplitMix64(0n), true);
    const parent = src.beginSpan(SpanKind.Arg);
    src.drawAtom(10n, 0n);
    // A pre-order span reserved before the child, as the collection replay path does.
    const reserved = src.spanCount;
    const child = src.beginSpan(SpanKind.Elem);
    src.drawAtom(10n, 0n);

    const inserted = src.insertOpenSpanAt(reserved, SpanKind.Custom, 1);
    src.endSpan(inserted);
    src.endSpan(child);
    src.endSpan(parent);

    const spans = src.output.spans;
    expect(spans.length).toBe(3);
    expect(spans[0]).toEqual({ kind: SpanKind.Arg, start: 0, end: 2 });
    expect(spans[1]).toEqual({ kind: SpanKind.Custom, start: 1, end: 2 });
    expect(spans[2]).toEqual({ kind: SpanKind.Elem, start: 1, end: 2 });
  });

  test("forReplay rejects words that are not value, width, shrink-toward triples", () => {
    expect(() => ChoiceSource.forReplay(new BigUint64Array([1n, 2n]))).toThrow(
      "A choice tape is whole value, width and shrink-toward word triples; got 2 words",
    );
    expect(() => ChoiceSource.forReplay(new BigUint64Array([1n, 2n, 3n, 4n]))).toThrow(RangeError);
    const whole = ChoiceSource.forReplay(new BigUint64Array([5n, 10n, 4n]));
    expect(whole.drawAtom(10n, 4n)).toBe(5n);
  });

  test("aborts with OverrunAbortError when maxAtoms exceeded", () => {
    const src = ChoiceSource.forReplay(new PlainTape(), undefined, 2);
    src.drawAtom(2n, 0n);
    src.drawAtom(2n, 0n);
    expect(() => src.drawAtom(2n, 0n)).toThrow(OverrunAbortError);
  });

  test("round-trips PlainTape JSON cleanly", () => {
    const src = ChoiceSource.forExploration(new SplitMix64(7n), false);
    const sp = src.beginSpan(SpanKind.Arg);
    src.drawAtom(10n, 0n);
    src.endSpan(sp);
    const tape = src.output;
    const roundtripped = PlainTape.fromJSON(tape.toJSON());
    expect(roundtripped.toJSON()).toEqual(tape.toJSON());
    expect(roundtripped.atoms.length).toBe(1);
  });

  test("fromJSON validates span bounds, pre-order nesting and caps eagerly", () => {
    const atom = { value: "0", width: "2", shrinkToward: "0" };
    expect(() =>
      PlainTape.fromJSON({
        kind: "plain",
        atoms: [atom],
        spans: [{ kind: "arg", start: 0, end: 5 }],
      }),
    ).toThrow(/span out of atom bounds/);

    expect(() =>
      PlainTape.fromJSON({
        kind: "plain",
        atoms: [atom, atom, atom],
        spans: [
          { kind: "arg", start: 0, end: 2 },
          { kind: "arg", start: 1, end: 3 },
        ],
      }),
    ).toThrow(/overlapping non-nested span/);

    expect(() =>
      PlainTape.fromJSON({
        kind: "plain",
        atoms: [atom, atom, atom],
        spans: [
          { kind: "arg", start: 2, end: 3 },
          { kind: "arg", start: 0, end: 1 },
        ],
      }),
    ).toThrow(RangeError);

    expect(() =>
      PlainTape.fromJSON({
        kind: "plain",
        atoms: Array.from({ length: MAX_TAPE_ATOMS + 1 }, () => atom),
        spans: [],
      }),
    ).toThrow(/MAX_TAPE_ATOMS/);

    expect(() =>
      PlainTape.fromJSON({
        kind: "plain",
        atoms: [],
        spans: Array.from({ length: MAX_TAPE_SPANS + 1 }, () => ({
          kind: "arg" as const,
          start: 0,
          end: 0,
        })),
      }),
    ).toThrow(/MAX_TAPE_SPANS/);
  });
});

describe("The module's output area", () => {
  test("receive() copies the words and the message; a borrowed message reads the area in place", () => {
    core.prng_fill(1n, 4);
    const words = receive().words;
    const first = [...words];
    core.prng_fill(2n, 4);
    expect([...words]).toEqual(first);
    expect([...receive().words]).not.toEqual(first);

    const token = encodeToken(1n, new PlainTape([], []));
    const at = core.out_ptr() + 12; // No words; the message is a string: its length, then its bytes.
    const copied = receive().msg;
    const borrowed = receive(true).msg;
    new Uint8Array(core.memory.buffer)[at] = 0x58; // "X", with no call into the module in between.
    expect(copied.str()).toBe(token);
    expect(borrowed.str()).toBe("X" + token.slice(1));
  });
});

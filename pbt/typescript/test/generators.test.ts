import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { runInNewContext } from "node:vm";
import { describe, expect, test } from "bun:test";
import { ChoiceRng as SplitMix64, MASK64 } from "../src/core/prng.ts";
import { ChoiceSource, FilterRejectedError } from "../src/engine/source.ts";
import { PlainTape } from "../src/engine/tape.ts";
import {
  type CharsetName,
  EDGE_CODEPOINTS,
  codePointToRank,
  getCharsetDef,
  rankToCodePoint,
} from "../src/gen/char-table.ts";
import { ChoiceAtom, SpanKind } from "../src/engine/atom.ts";
import { PropertyFailureError } from "../src/engine/report.ts";
import { canonicalValueKey as keyInDraw } from "../src/gen/collections.ts";
import { gen } from "../src/gen/combinators.ts";
import { DBL_MAX, ExpBuckets, bitsToFloat64, float64ToBits } from "../src/gen/float64.ts";
import { type Gen } from "../src/gen/gen-core.ts";
import { property } from "../src/property.ts";
import { sample } from "../src/sample.ts";

const refIds = new Map<unknown, number>();
/** Keys every value as if one draw had made them all. */
const canonicalValueKey = (val: unknown) => keyInDraw(val, refIds);

/** Draws two required collection elements, forcing each element's choice index on a replay tape. */
function drawTwoByIndex<T>(g: Gen<T>, first: bigint, second: bigint): T {
  const atoms = [first, second].flatMap((i) => [new ChoiceAtom(0n, 1n, 0n), new ChoiceAtom(i, 2n, 0n)]);
  return g.draw(ChoiceSource.forReplay(new PlainTape(atoms, [])));
}

/** Two of these differ only in a private field, which Object.keys doesn't see. */
class Id {
  readonly kind = "id";
  #n: number;
  constructor(n: number) {
    this.#n = n;
  }
}

describe("Normative char_table equivalence", () => {
  test("matches pbt/spec/data/char_table.json segments and totals", () => {
    const specJsonPath = resolve(import.meta.dir, "../../spec/data/char_table.json");
    const specData = JSON.parse(readFileSync(specJsonPath, "utf8")) as {
      edge_codepoints: number[];
      charsets: Record<
        CharsetName,
        {
          total: number;
          segments: { label: string; start: number; end: number; rank_offset: number; count: number }[];
        }
      >;
    };
    expect(Array.from(EDGE_CODEPOINTS)).toEqual(specData.edge_codepoints);

    const names: CharsetName[] = ["alphanumeric", "ascii_printable", "ascii", "unicode"];
    for (const name of names) {
      const ours = getCharsetDef(name);
      const specCs = specData.charsets[name];
      expect(ours.total).toBe(specCs.total);
      expect(ours.segments.length).toBe(specCs.segments.length);
      for (let i = 0; i < ours.segments.length; i++) {
        const a = ours.segments[i]!;
        const b = specCs.segments[i]!;
        expect(a.label).toBe(b.label);
        expect(a.start).toBe(b.start);
        expect(a.end).toBe(b.end);
        expect(a.rankOffset).toBe(b.rank_offset);
        expect(a.count).toBe(b.count);
      }
      expect(rankToCodePoint(name, 0)).toBe(0x61); // 'a'
    }
  });
});

describe("Core generators & combinators", () => {
  test("replaying empty tape produces canonical minimal values", () => {
    const minimal = <T>(g: { draw: (s: ChoiceSource) => T }): T =>
      g.draw(ChoiceSource.forReplay(new PlainTape()));

    expect(minimal(gen.bool())).toBe(false);
    expect(minimal(gen.int({ min: -50, max: 50 }))).toBe(0);
    expect(minimal(gen.int({ min: 10, max: 500, origin: 100 }))).toBe(100);
    expect(minimal(gen.int64())).toBe(0n);
    expect(minimal(gen.uint64())).toBe(0n);
    expect(Object.is(minimal(gen.float64()), +0.0)).toBe(true);
    expect(minimal(gen.bytes()).length).toBe(0);
    expect(minimal(gen.string({ minLength: 3 }))).toBe("aaa");
    expect(minimal(gen.array(gen.int({ min: 0, max: 10 }), { minLength: 2 }))).toEqual([0, 0]);
  });

  test("gen.string counts Unicode scalar values and never emits lone surrogates", () => {
    const g = gen.string({ minLength: 4, maxLength: 12, charset: "unicode" });
    for (let seed = 0n; seed < 50n; seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const s = g.draw(src);
      const scalars = Array.from(s);
      expect(scalars.length).toBeGreaterThanOrEqual(4);
      expect(scalars.length).toBeLessThanOrEqual(12);
      for (const ch of scalars) {
        const cp = ch.codePointAt(0)!;
        expect(cp < 0xD800 || cp > 0xDFFF).toBe(true);
      }
      // Replay reproduces identical string and identical tape
      const rep = ChoiceSource.forReplay(src.output);
      expect(g.draw(rep)).toBe(s);
      expect(rep.output.toJSON()).toEqual(src.output.toJSON());
    }
  });

  test("gen.char draws one scalar with gen.string's character choices and shrink target", () => {
    const charsets: CharsetName[] = ["alphanumeric", "ascii_printable", "ascii", "unicode"];
    for (const charset of charsets) {
      for (let seed = 0n; seed < 32n; seed++) {
        const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
        const ch = gen.char({ charset }).draw(src);
        expect(Array.from(ch).length).toBe(1);
        expect(codePointToRank(charset, ch.codePointAt(0)!)).toBeLessThan(getCharsetDef(charset).total);
        expect(src.atomCount).toBe(1);

        // The same starting seed draws the same character as a one-character string.
        const stringSrc = ChoiceSource.forExploration(new SplitMix64(seed), true);
        expect(gen.string({ minLength: 1, maxLength: 1, charset }).draw(stringSrc)).toBe(ch);
      }
      // Rank 0 is "a" in every charset, so an empty tape shrinks a char there.
      expect(gen.char({ charset }).draw(ChoiceSource.forReplay(new PlainTape()))).toBe("a");
    }

    const edgeHits = (g: Gen<string>, seeds: number) => {
      let hits = 0;
      for (let seed = 0; seed < seeds; seed++) {
        const ch = g.draw(ChoiceSource.forExploration(new SplitMix64(BigInt(seed)), true));
        if (EDGE_CODEPOINTS.includes(ch.codePointAt(0)!)) hits++;
      }
      return hits;
    };
    expect(edgeHits(gen.char(), 1000)).toBeGreaterThan(0);
    expect(edgeHits(gen.char().edges(false), 1000)).toBe(0);
  });

  test("gen.wtf16String generates lone surrogates under exploration and shrinks cleanly", () => {
    const g = gen.wtf16String({ minLength: 1, maxLength: 16 });
    let sawLoneSurrogate = false;
    for (let seed = 0n; seed < 64n; seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const s = g.draw(src);
      for (let i = 0; i < s.length; i++) {
        const u = s.charCodeAt(i);
        if (u >= 0xD800 && u <= 0xDBFF) {
          const next = i + 1 < s.length ? s.charCodeAt(i + 1) : 0;
          if (next < 0xDC00 || next > 0xDFFF) sawLoneSurrogate = true;
        } else if (u >= 0xDC00 && u <= 0xDFFF) {
          const prev = i > 0 ? s.charCodeAt(i - 1) : 0;
          if (prev < 0xD800 || prev > 0xDBFF) sawLoneSurrogate = true;
        }
      }
    }
    expect(sawLoneSurrogate).toBe(true);
    expect(g.draw(ChoiceSource.forReplay(new PlainTape()))).toBe("a");
  });

  test("gen.float64's allowInfinity draws ±Infinity despite finite bounds", () => {
    const g = gen.float64({ min: 0, max: 1, allowInfinity: true });
    const seen = new Set<number>();
    for (let seed = 0n; seed < 512n; seed++) {
      seen.add(g.draw(ChoiceSource.forExploration(new SplitMix64(seed), true)));
    }
    expect(seen.has(Number.POSITIVE_INFINITY)).toBe(true);
    expect(seen.has(Number.NEGATIVE_INFINITY)).toBe(true);
    for (const v of seen) {
      if (Number.isFinite(v)) expect(v >= 0 && v <= 1).toBe(true);
    }
  });

  test("gen.float64's exponent buckets match §4.4 step 2's sorted list", () => {
    // §4.4 step 2 as written: sort the normal exponents, then build a bucket for each one.
    function bucketList(magLo: number, magHi: number) {
      const bitsLo = float64ToBits(magLo === 0 ? 0 : magLo);
      const bitsHi = float64ToBits(magHi === 0 ? 0 : magHi);
      const mantMask = (1n << 52n) - 1n;
      const buckets: { isZero: boolean; e: bigint; mantLo: bigint; mantHi: bigint }[] = [];
      if (bitsLo === 0n) buckets.push({ isZero: true, e: 0n, mantLo: 0n, mantHi: 0n });
      if (bitsHi > 0n) {
        const posLo = bitsLo > 1n ? bitsLo : 1n;
        const eMin = Number(posLo >> 52n);
        const exps: number[] = [];
        for (let e = Math.max(eMin, 1); e <= Number(bitsHi >> 52n); e++) exps.push(e);
        exps.sort((a, b) => Math.abs(a - 1023) - Math.abs(b - 1023) || (a < 1023 ? 1 : 0) - (b < 1023 ? 1 : 0));
        if (eMin === 0) exps.push(0);
        for (const e of exps) {
          let mantLo = e === 0 ? 1n : 0n;
          let mantHi = mantMask;
          if (BigInt(e) === posLo >> 52n && (posLo & mantMask) > mantLo) mantLo = posLo & mantMask;
          if (BigInt(e) === bitsHi >> 52n && (bitsHi & mantMask) < mantHi) mantHi = bitsHi & mantMask;
          buckets.push({ isZero: false, e: BigInt(e), mantLo, mantHi });
        }
      }
      return buckets;
    }

    function expectSameBuckets(loBits: bigint, hiBits: bigint): void {
      const [magLo, magHi] = [bitsToFloat64(loBits), bitsToFloat64(hiBits)];
      const want = bucketList(magLo, magHi);
      const got = new ExpBuckets(magLo, magHi);
      const where = `${loBits.toString(16)}..=${hiBits.toString(16)}`;
      const gotList = Array.from({ length: got.length }, (_, idx) => got.get(idx));
      const wantIndexes = want.map((bucket, idx) => (bucket.isZero ? -1 : idx));
      const gotIndexes = want.map((bucket) => (bucket.isZero ? -1 : got.indexOf(Number(bucket.e))));
      expect({ where, buckets: gotList, indexes: gotIndexes }).toEqual({ where, buckets: want, indexes: wantIndexes });
    }

    // Bit patterns at every edge the order depends on: zero, the subnormal/normal boundary, the
    // exponents around the bias, partial mantissas and the largest finite value.
    const mantMask = (1n << 52n) - 1n;
    const maxBits = float64ToBits(DBL_MAX);
    const edges = new Set([0n, 1n, 2n, mantMask, maxBits, maxBits - 1n]);
    for (const e of [1n, 2n, 3n, 1021n, 1022n, 1023n, 1024n, 1025n, 2045n, 2046n]) {
      for (const mant of [0n, 1n, mantMask / 2n, mantMask]) edges.add((e << 52n) | mant);
    }
    const sorted = [...edges].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    sorted.forEach((lo, i) => sorted.slice(i).forEach((hi) => expectSameBuckets(lo, hi)));
    // -0.0 endpoints count as +0.0.
    const negZero = 1n << 63n;
    sorted.forEach((hi) => expectSameBuckets(negZero, hi));
    expectSameBuckets(0n, negZero);
    const rng = new SplitMix64(0x7ea2f10an);
    for (let i = 0; i < 500; i++) {
      const a = rng.below(maxBits + 1n);
      const b = rng.below(maxBits + 1n);
      expectSameBuckets(a < b ? a : b, a < b ? b : a);
    }
    // [1.0, 1.0] has one bucket: exponent 1023.
    expect(() => new ExpBuckets(1, 1).get(1)).toThrow(new RangeError("Bucket 1 out of range [0, 1)"));
  });

  describe("WTF-16 edge bias", () => {
    // Rust's wtf16_units draws one 16-bit unit with draw_narrow_offset's 1-in-8 edge
    // coin, then a uniform pick over its edge list (crates/tear-pbt-core/src/gen/numeric.rs).
    const EDGE_UNITS = [0xD800, 0xDBFF, 0xDC00, 0xDFFF, 0x0000, 0x0061, 0xFEFF, 0xFFFD, 0xFFFF];
    const ONE_UNIT = gen.utf16CodeUnits({ minLength: 1, maxLength: 1 });

    function drawUnit(seed: bigint): number {
      return ONE_UNIT.draw(ChoiceSource.forExploration(new SplitMix64(seed), true))[0]!;
    }

    function unitAtRank(rank: bigint): number {
      const tape = new PlainTape([new ChoiceAtom(0n, 1n, 0n), new ChoiceAtom(rank, 65536n, 0n)], []);
      return ONE_UNIT.draw(ChoiceSource.forReplay(tape))[0]!;
    }

    function referenceUnit(seed: bigint): number {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      src.drawAtom(1n, 0n); // the marker drawCollectionElements draws for a required element
      if (src.rng!.below(8n) === 0n) {
        return EDGE_UNITS[Number(src.rng!.below(BigInt(EDGE_UNITS.length)))]!;
      }
      return unitAtRank(src.rng!.below(65536n));
    }

    test("takes Rust's 1-in-8 edge coin and draws the same units from the same tape", () => {
      let draws = 0;
      let edges = 0;
      let surrogates = 0;
      property(gen.uint64(), (base) => {
        // Consecutive seeds, so a trial is 256 independent draws rather than repeats of a few.
        for (let i = 0n; i < 256n; i++) {
          const seed = (base + i) & MASK64;
          const unit = drawUnit(seed);
          expect(unit).toBe(referenceUnit(seed));
          if (EDGE_UNITS.includes(unit)) edges += 1;
          if (unit >= 0xD800 && unit <= 0xDFFF) surrogates += 1;
          draws += 1;
        }
      }).check({ seed: 20261207, maxRuns: 8, failureDir: "none", env: {} });
      // One draw in eight takes the edge pick, so about one unit in eight is an edge unit.
      // Four of the nine edge units are surrogates and the uniform draw adds one in 32,
      // so about 8% of units are lone surrogates. The old 1-in-4 coin put the edge rate
      // near one in four and surrogates near 13%.
      expect(draws).toBe(2048);
      expect(edges / draws).toBeGreaterThan(0.095);
      expect(edges / draws).toBeLessThan(0.185);
      expect(surrogates / draws).toBeGreaterThan(0.06);
      expect(surrogates / draws).toBeLessThan(0.11);
    });
  });

  test("gen.set and gen.map enforce uniqueness and replay deterministically", () => {
    const setGen = gen.set(gen.int({ min: 0, max: 8 }), { minLength: 3, maxLength: 6 });
    const mapGen = gen.map(
      gen.string({ minLength: 1, maxLength: 3, charset: "alphanumeric" }),
      gen.int({ min: 0, max: 100 }),
      { minLength: 2, maxLength: 5 },
    );

    const src1 = ChoiceSource.forExploration(new SplitMix64(19n), true);
    const sVal = setGen.draw(src1);
    expect(sVal.size).toBeGreaterThanOrEqual(3);
    expect(sVal.size).toBeLessThanOrEqual(6);
    expect(setGen.draw(ChoiceSource.forReplay(src1.output))).toEqual(sVal);

    const src2 = ChoiceSource.forExploration(new SplitMix64(23n), true);
    const mVal = mapGen.draw(src2);
    expect(mVal.size).toBeGreaterThanOrEqual(2);
    expect(mVal.size).toBeLessThanOrEqual(5);
    expect(mapGen.draw(ChoiceSource.forReplay(src2.output))).toEqual(mVal);
  });

  test("gen.set and gen.map compare class instances and symbols by reference", () => {
    const a = new Id(1);
    const b = new Id(2);
    const two = { minLength: 2, maxLength: 2 };

    const ids = drawTwoByIndex(gen.set(gen.constantFrom(a, b), two), 0n, 1n);
    expect(ids.size).toBe(2);

    const x = Symbol("x");
    const y = Symbol("x");
    const bySymbol = drawTwoByIndex(gen.map(gen.constantFrom(x, y), gen.constant(0), two), 0n, 1n);
    expect(bySymbol.size).toBe(2);

    const tagged = drawTwoByIndex(gen.set(gen.constantFrom({ [x]: 1 }, { [x]: 2 }), two), 0n, 1n);
    expect(tagged.size).toBe(2);
  });

  test("gen.record defines every field as an own enumerable property, including __proto__", () => {
    const shape = {
      ["__proto__"]: gen.constant("polluted"),
      ["constructor"]: gen.constant(1),
      plain: gen.constant(true),
    };
    const out = gen.record(shape).draw(ChoiceSource.forReplay(new PlainTape()));

    expect(Object.keys(out)).toEqual(["__proto__", "constructor", "plain"]);
    expect(Object.prototype.hasOwnProperty.call(out, "__proto__")).toBe(true);
    expect(out["__proto__"]).toBe("polluted");
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
  });

  test("gen.record leaves the result's prototype alone when a __proto__ field is an object", () => {
    const out = gen
      .record({ ["__proto__"]: gen.constant({ polluted: true }) })
      .draw(ChoiceSource.forReplay(new PlainTape()));

    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(out["__proto__"]).toEqual({ polluted: true });
    expect((out as { polluted?: boolean }).polluted).toBeUndefined();
  });
});

describe("gen.uniqueArray and gen.dictionary", () => {
  test("gen.uniqueArray deduplicates by the item or an explicit key", () => {
    const inline = gen.uniqueArray(gen.int({ min: 0, max: 4 }), { minLength: 2, maxLength: 6 });
    const byKey = gen.uniqueArray(
      gen.record({ id: gen.int({ min: 0, max: 3 }), tag: gen.int({ min: 0, max: 99 }) }),
      { minLength: 2, maxLength: 6, by: (item) => item.id },
    );
    for (let seed = 0n; seed < 64n; seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const xs = inline.draw(src);
      expect(xs.length).toBeGreaterThanOrEqual(2);
      expect(xs.length).toBeLessThanOrEqual(6);
      expect(new Set(xs).size).toBe(xs.length);
      expect(inline.draw(ChoiceSource.forReplay(src.output))).toEqual(xs);

      const src2 = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const objs = byKey.draw(src2);
      expect(objs.length).toBeGreaterThanOrEqual(2);
      expect(objs.length).toBeLessThanOrEqual(6);
      expect(new Set(objs.map((o) => o.id)).size).toBe(objs.length);
      expect(byKey.draw(ChoiceSource.forReplay(src2.output))).toEqual(objs);
    }
  });

  test("gen.uniqueArray compares ArrayBuffers by their bytes", () => {
    const bytes = (xs: number[]) => new Uint8Array(xs).buffer;
    const two = { minLength: 2, maxLength: 2 };
    // Without padding, both would be "123" in hex.
    const a = bytes([1, 35]);
    const b = bytes([18, 3]);
    const same = bytes([1, 35]);

    const kept = drawTwoByIndex(gen.uniqueArray(gen.constantFrom(a, b), two), 0n, 1n);
    expect(kept.map((buffer) => [...new Uint8Array(buffer)])).toEqual([[1, 35], [18, 3]]);

    expect(() => drawTwoByIndex(gen.uniqueArray(gen.constantFrom(a, same), two), 0n, 1n)).toThrow(
      FilterRejectedError,
    );
  });

  test("gen.dictionary builds open-keyed objects and replays deterministically", () => {
    const dict = gen.dictionary(
      gen.string({ minLength: 1, maxLength: 3, charset: "alphanumeric" }),
      gen.int({ min: 0, max: 100 }),
      { minLength: 2, maxLength: 5 },
    );
    for (let seed = 0n; seed < 64n; seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const value = dict.draw(src);
      const keys = Object.keys(value);
      expect(keys.length).toBeGreaterThanOrEqual(2);
      expect(keys.length).toBeLessThanOrEqual(5);
      for (const k of keys) {
        expect(typeof value[k]).toBe("number");
      }
      expect(dict.draw(ChoiceSource.forReplay(src.output))).toEqual(value);
    }
  });

  test("gen.dictionary can use __proto__ as an ordinary own key", () => {
    const dict = gen.dictionary(gen.constant("__proto__"), gen.int({ min: 0, max: 9 }), {
      minLength: 1,
      maxLength: 3,
    });
    const value = dict.draw(ChoiceSource.forExploration(new SplitMix64(7n), true));
    expect(Object.keys(value)).toEqual(["__proto__"]);
    expect(Object.getPrototypeOf(value)).toBe(Object.prototype);
    expect(Object.prototype.hasOwnProperty.call(value, "__proto__")).toBe(true);
    expect(typeof value["__proto__"]).toBe("number");
    expect(JSON.stringify(value)).toMatch(/^\{"__proto__":\d\}$/);
  });
});

describe("gen.char and gen.stringOf", () => {
  test("gen.stringOf joins units with gen.array's continuation, counting length in units", () => {
    const unit = gen.constantFrom("a", "b", "c");
    const opts = { minLength: 2, maxLength: 5 };
    for (let seed = 0n; seed < 32n; seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const s = gen.stringOf(unit, opts).draw(src);
      const units = Array.from(s);
      expect(units.length).toBeGreaterThanOrEqual(2);
      expect(units.length).toBeLessThanOrEqual(5);
      expect(units.every((u) => "abc".includes(u))).toBe(true);
      expect(gen.stringOf(unit, opts).draw(ChoiceSource.forReplay(src.output))).toBe(s);

      const arraySrc = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const array = gen.array(unit, opts).draw(arraySrc);
      expect(array.join("")).toBe(s);
      expect(arraySrc.output.toJSON()).toEqual(src.output.toJSON());
    }
  });

  test("property: gen.char draws exactly one scalar from the charset", () => {
    const charsets: CharsetName[] = ["alphanumeric", "ascii_printable", "ascii", "unicode"];
    property(
      gen.constantFrom(...charsets),
      gen.int64({ min: 0n, max: 100_000n }),
      (charset, seed) => {
        const [drawn] = sample(gen.char({ charset }), { seed, count: 1 });
        const ch = drawn!.value;
        expect(Array.from(ch).length).toBe(1);
        const cp = ch.codePointAt(0)!;
        expect(cp < 0xd800 || cp > 0xdfff).toBe(true);
        expect(rankToCodePoint(charset, codePointToRank(charset, cp))).toBe(cp);
      },
    ).check({ seed: 101n, maxRuns: 60, failureDir: "none" });
  });

  test("property: gen.stringOf's units stay within bounds and shrink to the shortest", () => {
    const unit = gen.constantFrom("a", "b", "c");
    property(
      gen.record({ minLength: gen.int(0, 3), extra: gen.int(0, 3) }),
      gen.int64({ min: 0n, max: 100n }),
      ({ minLength, extra }, seed) => {
        const maxLength = minLength + extra;
        const g = gen.stringOf(unit, { minLength, maxLength });
        const units = Array.from(sample(g, { seed, count: 1 })[0]!.value);
        expect(units.length).toBeGreaterThanOrEqual(minLength);
        expect(units.length).toBeLessThanOrEqual(maxLength);
        for (const u of units) expect(["a", "b", "c"]).toContain(u);

        let minimal: string | undefined;
        try {
          property(g, () => {
            throw new Error("always fails");
          }).check({ seed, maxRuns: 1, failureDir: "none" });
        } catch (err) {
          minimal = (err as PropertyFailureError).minimalArgs![0] as string;
        }
        // The shortest allowed string, with every unit at its simplest.
        expect(minimal).toBe("a".repeat(minLength));
      },
    ).check({ seed: 102n, maxRuns: 40, failureDir: "none" });
  });
});

describe("Collection length defaults and integer helpers", () => {
  test("a minLength above the default cap raises the cap instead of throwing", () => {
    const src = () => ChoiceSource.forExploration(new SplitMix64(7n), true);

    const arrays = gen.array(gen.int(0, 9), { minLength: 40 });
    expect(arrays.draw(src()).length).toBe(40);

    const sets = gen.set(gen.int(0, 100), { minLength: 40 });
    expect(sets.draw(src()).size).toBe(40);

    const maps = gen.map(gen.int(0, 100), gen.int(0, 9), { minLength: 40 });
    expect(maps.draw(src()).size).toBe(40);

    const strings = gen.stringOf(gen.constant("x"), { minLength: 40 });
    expect(Array.from(strings.draw(src())).length).toBe(40);

    // An explicit cap below the minimum is still an error.
    expect(() => gen.array(gen.bool(), { minLength: 40, maxLength: 10 })).toThrow(RangeError);
  });

  test("gen.int takes an options object or both bounds", () => {
    // @ts-expect-error the single-number form is ambiguous
    expect(() => gen.int(5)).toThrow(TypeError);
    expect(() => (gen.int as (opts: unknown, max: number) => unknown)({ min: 0 }, 10)).toThrow(TypeError);

    for (let seed = 0n; seed < 32n; seed++) {
      const n = gen.int(0, 5).draw(ChoiceSource.forExploration(new SplitMix64(seed), true));
      expect(Number.isInteger(n) && n >= 0 && n <= 5).toBe(true);
    }
  });
});

describe("gen.constantFrom", () => {
  test("infers a literal union and shrinks toward the first value", () => {
    const kind = gen.constantFrom("add", "delete", "update");
    const typed: Gen<"add" | "delete" | "update"> = kind;
    // @ts-expect-error: the union is narrower than string literals it does not list
    const _wrong: Gen<"add"> = kind;
    void _wrong;
    const mixed: Gen<1 | "x" | null> = gen.constantFrom(1, "x", null);
    void mixed;

    const replay = (value: bigint) =>
      typed.draw(ChoiceSource.forReplay(new PlainTape([new ChoiceAtom(value, 3n, 0n)], [])));
    expect(replay(0n)).toBe("add");
    expect(replay(2n)).toBe("update");

    let caught: PropertyFailureError | null = null;
    try {
      property(kind, (k) => {
        if (k.includes("e")) throw new Error("has e");
      }).check({ seed: 1n, failureDir: "none" });
    } catch (err) {
      caught = err as PropertyFailureError;
    }
    expect(caught?.minimalArgs).toEqual(["delete"]);
    expect(() => (gen.constantFrom as (...v: unknown[]) => unknown)()).toThrow(RangeError);
  });
});

describe("gen.option", () => {
  test("draws null once in five, then g, on one two-way choice", () => {
    const g = gen.int({ min: 10, max: 20 });
    const opt = gen.option(g);
    expect(opt.draw(ChoiceSource.forReplay(new PlainTape()))).toBeNull();

    const replay = (value: bigint) =>
      opt.draw(ChoiceSource.forReplay(new PlainTape([new ChoiceAtom(value, 2n, 0n)], [])));
    expect(replay(0n)).toBeNull();
    expect(replay(1n)).toBe(10);

    let empties = 0;
    const total = 2000;
    for (let seed = 0n; seed < BigInt(total); seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const value = opt.draw(src);
      expect(value === null || (value >= 10 && value <= 20)).toBe(true);
      if (value === null) empties++;
      const atoms = value === null ? 1 : 2;
      expect(src.atomCount).toBe(atoms);
      // One two-way Alt over the empty constant and g, the same shape as Rust's gen::option.
      expect(src.spanList()).toEqual([{ kind: SpanKind.Alt, start: 0, end: atoms }]);
      expect(opt.draw(ChoiceSource.forReplay(src.output))).toBe(value);
    }
    // 1 empty : 4 values, so about a fifth of the draws are null.
    expect(empties).toBeGreaterThan(total * 0.17);
    expect(empties).toBeLessThan(total * 0.23);
  });

  test("takes an empty value other than null", () => {
    const opt = gen.option(gen.string({ minLength: 1, maxLength: 3 }), { nil: undefined });
    expect(opt.draw(ChoiceSource.forReplay(new PlainTape()))).toBeUndefined();
    const value = opt.draw(
      ChoiceSource.forReplay(new PlainTape([new ChoiceAtom(1n, 2n, 0n)], [])),
    );
    expect(typeof value).toBe("string");
    expect((value as string).length).toBeGreaterThanOrEqual(1);
  });

  test("draws null or g's values and shrinks to null, or to the minimal non-null", () => {
    const intBounds = gen
      .oneOf(
        gen.tuple(gen.int({ min: -50, max: 50 }), gen.int({ min: -50, max: 50 })),
        gen.tuple(gen.int({ min: 1, max: 50 }), gen.int({ min: 1, max: 50 })),
        gen.tuple(gen.int({ min: -50, max: -1 }), gen.int({ min: -50, max: -1 })),
      )
      .map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as [number, number]);

    const minimal = (g: Gen<number | null>, fails: (v: number | null) => boolean): number | null => {
      try {
        property(g, (v) => {
          if (fails(v)) throw new Error("fails");
        }).check({ seed: 5n, maxRuns: 100, failureDir: "none" });
      } catch (err) {
        return (err as PropertyFailureError).minimalArgs![0] as number | null;
      }
      throw new Error("expected the property to fail");
    };

    property(intBounds, ([min, max]) => {
      const g = gen.int({ min, max });
      const opt = gen.option(g);
      for (let seed = 0n; seed < 24n; seed++) {
        const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
        const v = opt.draw(src);
        expect(v === null || (v >= min && v <= max)).toBe(true);
      }

      // The empty branch is the overall minimum: a property that always fails shrinks to null.
      expect(minimal(opt, () => true)).toBeNull();
      // A failure only on a value keeps the value branch, then shrinks it to g's minimal value.
      const origin = min > 0 ? min : max < 0 ? max : 0;
      expect(minimal(opt, (v) => v !== null)).toBe(origin);
    }).check({ seed: 93n, maxRuns: 24, failureDir: "none" });
  });
});

const MAX_DATE_MS = 8_640_000_000_000_000;

/** Arbitrary date bounds, including ranges that do and don't contain the epoch. */
function dateBounds(): Gen<[number, number]> {
  const anyMs = gen.int({ min: -MAX_DATE_MS, max: MAX_DATE_MS });
  const positiveMs = gen.int({ min: 1, max: MAX_DATE_MS });
  const negativeMs = gen.int({ min: -MAX_DATE_MS, max: -1 });
  return gen
    .oneOf(
      gen.tuple(anyMs, anyMs),
      gen.tuple(positiveMs, positiveMs),
      gen.tuple(negativeMs, negativeMs),
    )
    .map(([a, b]) => [Math.min(a, b), Math.max(a, b)] as [number, number]);
}

/** The bound nearest the epoch, which is where gen.date shrinks to. */
function nearestBound(min: number, max: number): number {
  return min > 0 ? min : max < 0 ? max : 0;
}

describe("gen.date and gen.url", () => {
  test("gen.date draws valid Dates in bounds and replays them", () => {
    const g = gen.date({ min: new Date(0), max: 1000 });
    for (let seed = 0n; seed < 64n; seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const d = g.draw(src);
      expect(d).toBeInstanceOf(Date);
      expect(Number.isNaN(d.getTime())).toBe(false);
      expect(d.getTime()).toBeGreaterThanOrEqual(0);
      expect(d.getTime()).toBeLessThanOrEqual(1000);
      expect(g.draw(ChoiceSource.forReplay(src.output)).getTime()).toBe(d.getTime());
    }
    expect(g.draw(ChoiceSource.forReplay(new PlainTape())).getTime()).toBe(0);
  });

  test("gen.date defaults to the valid Date range and accepts millisecond bounds", () => {
    expect(gen.date().draw(ChoiceSource.forReplay(new PlainTape())).getTime()).toBe(0);
    const bounded = gen.date({ min: 1_000, max: 2_000 });
    for (let seed = 0n; seed < 32n; seed++) {
      const d = bounded.draw(ChoiceSource.forExploration(new SplitMix64(seed), true));
      expect(d.getTime()).toBeGreaterThanOrEqual(1_000);
      expect(d.getTime()).toBeLessThanOrEqual(2_000);
    }
    expect(() => gen.date({ min: new Date(NaN) })).toThrow(RangeError);
    expect(() => gen.date({ min: 2, max: 1 })).toThrow(RangeError);
    expect(() => gen.date({ max: 8_640_000_000_000_001 })).toThrow(RangeError);
  });

  test("gen.date only draws invalid Dates when allowInvalid is set", () => {
    let sawValid = false;
    let sawInvalid = false;
    const g = gen.date({ min: new Date(0), max: new Date(10), allowInvalid: true });
    for (let seed = 0n; seed < 64n; seed++) {
      const d = g.draw(ChoiceSource.forExploration(new SplitMix64(seed), true));
      if (Number.isNaN(d.getTime())) sawInvalid = true;
      else sawValid = true;
    }
    expect(sawValid).toBe(true);
    expect(sawInvalid).toBe(true);
    expect(gen.date().draw(ChoiceSource.forExploration(new SplitMix64(0n), true)).getTime()).not.toBeNaN();
  });

  test("gen.url draws valid URLs and replays from the bare origin", () => {
    const g = gen.url();
    expect(g.draw(ChoiceSource.forReplay(new PlainTape())).href).toBe("https://example.com/");
    for (let seed = 0n; seed < 32n; seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const u = g.draw(src);
      expect(u).toBeInstanceOf(URL);
      expect(u.href.startsWith("https://example.com/")).toBe(true);
      expect(g.draw(ChoiceSource.forReplay(src.output)).href).toBe(u.href);
    }
  });

  test("gen.date({ allowInvalid }) gives both branches a valid Date's two atoms", () => {
    const g = gen.date({ allowInvalid: true });
    let sawInvalid = false;
    for (let seed = 0n; seed < 32n; seed++) {
      const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
      const d = g.draw(src);
      if (Number.isNaN(d.getTime())) sawInvalid = true;
      expect(src.atomCount).toBe(2);
      expect(src.spanList()).toEqual([{ kind: SpanKind.Custom, start: 0, end: 2 }]);
    }
    expect(sawInvalid).toBe(true);
  });

  test("gen.date({ allowInvalid }) shrinks a failing draw to the valid bound nearest the epoch", () => {
    // These seeds start exploration on an Invalid Date (1/8 of draws do), the case that used to
    // stay Invalid: with one atom it was strictly simpler than every valid Date's two.
    const invalidFirstSeeds = [3n, 15n, 20n, 21n];
    property(dateBounds(), ([min, max]) => {
      const expected = nearestBound(min, max);
      for (const seed of invalidFirstSeeds) {
        let minimal: Date | undefined;
        try {
          property(gen.date({ min, max, allowInvalid: true }), () => {
            throw new Error("always fails");
          }).check({ seed, maxRuns: 1, failureDir: "none" });
        } catch (err) {
          expect(err).toBeInstanceOf(PropertyFailureError);
          minimal = (err as PropertyFailureError).minimalArgs[0] as Date;
        }
        expect(minimal).toBeInstanceOf(Date);
        expect(Number.isNaN(minimal!.getTime())).toBe(false);
        expect(minimal!.getTime()).toBe(expected);
      }
    }).check({ seed: 91n, maxRuns: 40, failureDir: "none" });
  });

  test("gen.date({ allowInvalid }) records one atom count whichever branch an arbitrary draw takes", () => {
    property(dateBounds(), ([min, max]) => {
      const g = gen.date({ min, max, allowInvalid: true });
      const counts = new Set<number>();
      let sawValid = false;
      let sawInvalid = false;
      for (let seed = 0n; seed < 32n; seed++) {
        const src = ChoiceSource.forExploration(new SplitMix64(seed), true);
        const d = g.draw(src);
        if (Number.isNaN(d.getTime())) sawInvalid = true;
        else sawValid = true;
        counts.add(src.atomCount);
      }
      expect(sawValid).toBe(true);
      expect(sawInvalid).toBe(true);
      expect(counts.size).toBe(1);
    }).check({ seed: 92n, maxRuns: 24, failureDir: "none" });
  });

  test("gen.date and gen.url shrink to the simplest failing value", () => {
    const minimal = (g: Gen<any>, seed: bigint): any => {
      try {
        property(g, () => {
          throw new Error("always fails");
        }).check({ seed, maxRuns: 100, failureDir: "none" });
      } catch (err) {
        return (err as PropertyFailureError).minimalArgs![0];
      }
      throw new Error("expected the property to fail");
    };

    // An Invalid Date is never simpler than the epoch, so the epoch wins.
    expect((minimal(gen.date({ allowInvalid: true }), 3n) as Date).getTime()).toBe(0);
    // Bounded Dates shrink to the bound nearest the epoch.
    expect((minimal(gen.date({ min: 1_000, max: 2_000 }), 3n) as Date).getTime()).toBe(1_000);
    // URLs shrink to the bare origin.
    expect((minimal(gen.url(), 3n) as URL).href).toBe("https://example.com/");
  });

  test("canonicalValueKey distinguishes Dates, URLs, RegExps, Errors and TypedArrays", () => {
    expect(canonicalValueKey(new Date(0))).not.toBe(canonicalValueKey(new Date(1)));
    expect(canonicalValueKey(new Date(1))).toBe(canonicalValueKey(new Date(1)));
    expect(canonicalValueKey(new Date(NaN))).toBe(canonicalValueKey(new Date(NaN)));
    expect(canonicalValueKey(new URL("https://example.com/a"))).not.toBe(
      canonicalValueKey(new URL("https://example.com/b")),
    );
    expect(canonicalValueKey(/a/)).not.toBe(canonicalValueKey(/b/));
    expect(canonicalValueKey(/a/g)).not.toBe(canonicalValueKey(/a/i));
    expect(canonicalValueKey(new Error("a"))).not.toBe(canonicalValueKey(new Error("b")));
    expect(canonicalValueKey(new Int32Array([1]))).not.toBe(canonicalValueKey(new Int32Array([2])));
    expect(canonicalValueKey(new Float64Array([1]))).not.toBe(canonicalValueKey(new Float64Array([2])));
    expect(canonicalValueKey(new BigUint64Array([1n]))).toBe(canonicalValueKey(new BigUint64Array([1n])));
    expect(canonicalValueKey(new DataView(Uint8Array.from([1]).buffer))).not.toBe(
      canonicalValueKey(new DataView(Uint8Array.from([2]).buffer)),
    );
    const foreignView = (byte: number) => runInNewContext(`new DataView(Uint8Array.from([${byte}]).buffer)`);
    expect(canonicalValueKey(foreignView(1))).not.toBe(canonicalValueKey(foreignView(2)));
    expect(canonicalValueKey(foreignView(1))).toBe(canonicalValueKey(new DataView(Uint8Array.from([1]).buffer)));
  });

  test("canonicalValueKey compares a plain object's symbol keys, in any order", () => {
    const x = Symbol("k");
    const y = Symbol("k");
    expect(canonicalValueKey({ [x]: 1 })).toBe(canonicalValueKey({ [x]: 1 }));
    expect(canonicalValueKey({ [x]: 1 })).not.toBe(canonicalValueKey({ [x]: 2 }));
    expect(canonicalValueKey({ [x]: 1 })).not.toBe(canonicalValueKey({ [y]: 1 }));
    expect(canonicalValueKey({ [x]: 1 })).not.toBe(canonicalValueKey({}));
    expect(canonicalValueKey({ a: 1, [x]: 1, [y]: 2 })).toBe(canonicalValueKey({ [y]: 2, [x]: 1, a: 1 }));
    expect(canonicalValueKey(Object.defineProperty({}, x, { value: 1 }))).toBe(canonicalValueKey({}));
  });

  test("canonicalValueKey compares plain objects by value and other values by reference", () => {
    const a = new Id(1);
    const b = new Id(1);
    expect(canonicalValueKey(a)).toBe(canonicalValueKey(a));
    expect(canonicalValueKey(a)).not.toBe(canonicalValueKey(b));

    const f1 = (x: number) => x + 1;
    const f2 = (x: number) => x + 1;
    expect(String(f1)).toBe(String(f2));
    expect(canonicalValueKey(f1)).toBe(canonicalValueKey(f1));
    expect(canonicalValueKey(f1)).not.toBe(canonicalValueKey(f2));

    expect(canonicalValueKey({ a: 1, b: [2, { c: 3 }] })).toBe(
      canonicalValueKey({ b: [2, { c: 3 }], a: 1 }),
    );
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, {
      a: 1,
      b: [2],
    });
    const vmLiteral: unknown = runInNewContext("({ a: 1, b: [2] })");
    const vmBuffer: unknown = runInNewContext("new ArrayBuffer(1)");
    expect(canonicalValueKey(vmBuffer)).toBe(canonicalValueKey(new ArrayBuffer(1)));
    class NoCopy extends ArrayBuffer {
      static override get [Symbol.species](): never {
        throw new Error("compared by copying");
      }
    }
    expect(canonicalValueKey(new NoCopy(1))).toBe(canonicalValueKey(new ArrayBuffer(1)));
    const detached = new ArrayBuffer(1);
    structuredClone(detached, { transfer: [detached] });
    expect(canonicalValueKey(detached)).toBe(canonicalValueKey(detached));
    const tagged = (a: number) => ({ a, [Symbol.toStringTag]: "ArrayBuffer" });
    expect(canonicalValueKey(tagged(1))).toBe(canonicalValueKey(tagged(1)));
    expect(canonicalValueKey(tagged(1))).not.toBe(canonicalValueKey(tagged(2)));
    expect(canonicalValueKey(tagged(1))).not.toBe(canonicalValueKey(new ArrayBuffer(0)));
    expect(canonicalValueKey({ a: 1, b: [2] })).toBe(canonicalValueKey(nullProto));
    expect(canonicalValueKey(nullProto)).toBe(canonicalValueKey(vmLiteral));

    expect(canonicalValueKey({ id: a })).toBe(canonicalValueKey({ id: a }));
    expect(canonicalValueKey({ id: a })).not.toBe(canonicalValueKey({ id: b }));

    expect(canonicalValueKey(Symbol.for("tear-canonical-value-key"))).toBe(
      canonicalValueKey(Symbol.for("tear-canonical-value-key")),
    );
    expect(canonicalValueKey(Symbol("x"))).not.toBe(canonicalValueKey(Symbol("x")));
  });

  test("gen.set and gen.map keep distinct Dates and URLs", () => {
    const dates = gen
      .set(gen.date({ min: new Date(0), max: new Date(1000) }), { minLength: 3, maxLength: 3 })
      .draw(ChoiceSource.forExploration(new SplitMix64(5n), true));
    expect(dates.size).toBe(3);

    const urls = gen
      .set(gen.url(), { minLength: 2, maxLength: 2 })
      .draw(ChoiceSource.forExploration(new SplitMix64(9n), true));
    expect(urls.size).toBe(2);

    const byDate = gen
      .map(
        gen.date({ min: new Date(0), max: new Date(1000) }),
        gen.int({ min: 0, max: 10 }),
        { minLength: 3, maxLength: 3 },
      )
      .draw(ChoiceSource.forExploration(new SplitMix64(7n), true));
    expect(byDate.size).toBe(3);
  });
});

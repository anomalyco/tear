import { ChoiceSource } from "../engine/source.ts";
import { type LengthOptions, drawCollectionElements, resolveBounds } from "./collections.ts";
import { Gen } from "./gen-core.ts";

// Simplicity-ordered 16-bit code unit table (0x0000..0xFFFF, including lone surrogates 0xD800..0xDFFF)
interface UnitSegment {
  readonly start: number;
  readonly end: number;
  readonly rankOffset: number;
}

const WTF16_PRIORITY: readonly [number, number][] = [
  [0x0061, 0x007A], // 'a'..'z' (rank 0 = 'a')
  [0x0041, 0x005A], // 'A'..'Z'
  [0x0030, 0x0039], // '0'..'9'
  [0x0020, 0x0020], // space
  [0xD800, 0xDBFF], // high surrogates (lone if unpaired!)
  [0xDC00, 0xDFFF], // low surrogates (lone if unpaired!)
  [0x0000, 0x0000], // NUL
  [0xFEFF, 0xFEFF], // BOM
  [0xFFFD, 0xFFFF], // replacement + nonchars
];

function buildWtf16Segments(): { segments: UnitSegment[]; offsets: number[] } {
  let free: [number, number][] = [[0x0000, 0xFFFF]];
  for (const [lo, hi] of WTF16_PRIORITY) {
    const next: [number, number][] = [];
    for (const [a, b] of free) {
      if (hi < a || lo > b) {
        next.push([a, b]);
      } else {
        if (a < lo) next.push([a, lo - 1]);
        if (hi < b) next.push([hi + 1, b]);
      }
    }
    free = next;
  }
  const all = [...WTF16_PRIORITY, ...free];
  const segments: UnitSegment[] = [];
  const offsets: number[] = [];
  let rankOffset = 0;
  for (const [start, end] of all) {
    segments.push({ start, end, rankOffset });
    offsets.push(rankOffset);
    rankOffset += end - start + 1;
  }
  return { segments, offsets };
}

const WTF16_TABLE = buildWtf16Segments();

function unitToRank(unit: number): bigint {
  for (let i = 0; i < WTF16_TABLE.segments.length; i++) {
    const s = WTF16_TABLE.segments[i]!;
    if (unit >= s.start && unit <= s.end) {
      return BigInt(s.rankOffset + (unit - s.start));
    }
  }
  return 0n;
}

function rankToUnit(rank: number): number {
  let lo = 0;
  let hi = WTF16_TABLE.offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (WTF16_TABLE.offsets[mid]! <= rank) lo = mid + 1;
    else hi = mid;
  }
  const s = WTF16_TABLE.segments[lo - 1]!;
  return s.start + (rank - s.rankOffset);
}

const WTF16_EDGE_RANKS: readonly bigint[] = [
  0xD800,
  0xDBFF,
  0xDC00,
  0xDFFF,
  0x0000,
  0x0061,
  0xFEFF,
  0xFFFD,
  0xFFFF,
].map(unitToRank);

// The 1-in-8 edge coin and the uniform pick over the edge ranks mirror Rust's
// wtf16_units (draw_narrow_offset in crates/tear-pbt-core/src/gen/numeric.rs).
function drawWtf16Unit(src: ChoiceSource): number {
  if (src.isExploring && src.biasEnabled && src.rng!.below(8n) === 0n) {
    const rng = src.rng!;
    const rk = WTF16_EDGE_RANKS[Number(rng.below(BigInt(WTF16_EDGE_RANKS.length)))]!;
    src.recordExploredAtom(rk, 65536n, 0n);
    return rankToUnit(Number(rk));
  }
  const rk = src.drawAtom(65536n, 0n);
  return rankToUnit(Number(rk));
}

/**
 * TypeScript-specific UTF-16 code unit sequence generator (§4.8), capable of generating
 * lone surrogates (0xD800..0xDFFF) outside cross-language Unicode scalar conformance.
 */
export function utf16CodeUnits(opts?: LengthOptions): Gen<Uint16Array> {
  const [minLen, maxLen] = resolveBounds(opts, 64);
  return new Gen<Uint16Array>((src) => {
    const units = drawCollectionElements(src, minLen, maxLen, drawWtf16Unit);
    return Uint16Array.from(units);
  });
}

/**
 * TypeScript-specific WTF-16 string generator (§4.8, API.md §1), emitting raw UTF-16
 * strings including unpaired high/low surrogates. Each unit shrinks toward 'a' (rank 0)
 * and then the length toward `minLength`, so the empty tape draws "" (or "aaa…" when
 * `minLength` is above 0).
 */
export function wtf16String(opts?: LengthOptions): Gen<string> {
  const [minLen, maxLen] = resolveBounds(opts, 64);
  return new Gen<string>((src) => {
    const units = drawCollectionElements(src, minLen, maxLen, drawWtf16Unit);
    let out = "";
    for (let i = 0; i < units.length; i += 4096) {
      out += String.fromCharCode(...units.slice(i, i + 4096));
    }
    return out;
  });
}

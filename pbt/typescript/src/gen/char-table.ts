export type CharsetName = "alphanumeric" | "ascii_printable" | "ascii" | "unicode";

export interface CharSegment {
  readonly label: string;
  readonly start: number;
  readonly end: number;
  readonly rankOffset: number;
  readonly count: number;
}

export interface CharsetDef {
  readonly total: number;
  readonly segments: readonly CharSegment[];
  readonly offsets: readonly number[];
  readonly edgeRanks: readonly bigint[];
}

export const TOTAL_UNICODE_SCALARS = 0x110000 - 0x800; // 1,112,064

const PRIORITY_RANGES: readonly [number, number, string][] = [
  [0x0061, 0x007A, "ascii_lower"],
  [0x0041, 0x005A, "ascii_upper"],
  [0x0030, 0x0039, "ascii_digit"],
  [0x0020, 0x0020, "space"],
  [0x0021, 0x002F, "ascii_punct_1"],
  [0x003A, 0x0040, "ascii_punct_2"],
  [0x005B, 0x0060, "ascii_punct_3"],
  [0x007B, 0x007E, "ascii_punct_4"],
  [0x000A, 0x000A, "lf"],
  [0x000D, 0x000D, "cr"],
  [0x0009, 0x0009, "tab"],
  [0x0000, 0x0000, "nul"],
  [0x0001, 0x0008, "ascii_ctrl_1"],
  [0x000B, 0x000C, "ascii_ctrl_2"],
  [0x000E, 0x001F, "ascii_ctrl_3"],
  [0x007F, 0x007F, "del"],
  [0x00A0, 0x00FF, "latin1_supplement"],
  [0x0080, 0x009F, "c1_controls"],
  [0x0300, 0x036F, "combining_diacriticals"],
  [0x200B, 0x200F, "zero_width_and_bidi_marks"],
  [0x202A, 0x202E, "bidi_embeddings_overrides"],
  [0xFEFF, 0xFEFF, "bom"],
  [0xD7FB, 0xD7FF, "bmp_pre_surrogate_edge"],
  [0xE000, 0xE004, "private_use_start_edge"],
  [0xFFFD, 0xFFFF, "specials_and_nonchars"],
  [0x10000, 0x10004, "astral_start_edge"],
  [0x1F600, 0x1F64F, "emoticons"],
  [0x10FFFB, 0x10FFFF, "max_scalar_edge"],
];

export const EDGE_CODEPOINTS: readonly number[] = [
  0x0000,
  0x000A,
  0x0020,
  0x0022,
  0x0025,
  0x0027,
  0x005C,
  0x007F,
  0x00E9,
  0x0301,
  0x200B,
  0x202E,
  0xD7FF,
  0xE000,
  0xFEFF,
  0xFFFD,
  0xFFFF,
  0x10000,
  0x1F642,
  0x10FFFF,
];

function buildUnicodeSegments(): CharSegment[] {
  let free: [number, number][] = [
    [0x0000, 0xD7FF],
    [0xE000, 0x10FFFF],
  ];
  for (const [lo, hi] of PRIORITY_RANGES) {
    const nextFree: [number, number][] = [];
    for (const [a, b] of free) {
      if (hi < a || lo > b) {
        nextFree.push([a, b]);
      } else {
        if (a < lo) nextFree.push([a, lo - 1]);
        if (hi < b) nextFree.push([hi + 1, b]);
      }
    }
    free = nextFree;
  }

  const ordered: [number, number, string][] = [...PRIORITY_RANGES];
  for (let i = 0; i < free.length; i++) {
    const [a, b] = free[i]!;
    ordered.push([a, b, "unicode_rest_" + String(i)]);
  }

  const segments: CharSegment[] = [];
  let rankOffset = 0;
  for (const [start, end, label] of ordered) {
    const count = end - start + 1;
    segments.push({ label, start, end, rankOffset, count });
    rankOffset += count;
  }
  return segments;
}

function cpToRankInSegments(segments: readonly CharSegment[], cp: number): number | null {
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    if (cp >= s.start && cp <= s.end) {
      return s.rankOffset + (cp - s.start);
    }
  }
  return null;
}

function makeCharsetDef(segments: readonly CharSegment[]): CharsetDef {
  let total = 0;
  const offsets: number[] = [];
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i]!;
    offsets.push(s.rankOffset);
    total += s.count;
  }
  const edgeRanks: bigint[] = [];
  for (let i = 0; i < EDGE_CODEPOINTS.length; i++) {
    const r = cpToRankInSegments(segments, EDGE_CODEPOINTS[i]!);
    if (r !== null) {
      edgeRanks.push(BigInt(r));
    }
  }
  return { total, segments, offsets, edgeRanks };
}

function subsetSegments(all: readonly CharSegment[], count: number): CharSegment[] {
  const out: CharSegment[] = [];
  let rankOffset = 0;
  for (let i = 0; i < count; i++) {
    const s = all[i]!;
    out.push({
      label: s.label,
      start: s.start,
      end: s.end,
      rankOffset,
      count: s.count,
    });
    rankOffset += s.count;
  }
  return out;
}

const UNICODE_SEGMENTS = buildUnicodeSegments();

const CHARSETS: Readonly<Record<CharsetName, CharsetDef>> = {
  alphanumeric: makeCharsetDef(subsetSegments(UNICODE_SEGMENTS, 3)),
  ascii_printable: makeCharsetDef(subsetSegments(UNICODE_SEGMENTS, 8)),
  ascii: makeCharsetDef(subsetSegments(UNICODE_SEGMENTS, 16)),
  unicode: makeCharsetDef(UNICODE_SEGMENTS),
};

export function getCharsetDef(charset: CharsetName): CharsetDef {
  if (!Object.prototype.hasOwnProperty.call(CHARSETS, charset)) {
    throw new RangeError("Unknown charset: " + String(charset));
  }
  return CHARSETS[charset];
}

export function rankToCodePoint(charset: CharsetName, rank: number): number {
  const def = getCharsetDef(charset);
  if (!Number.isInteger(rank) || rank < 0 || rank >= def.total) {
    throw new RangeError("Rank " + String(rank) + " out of range [0, " + String(def.total - 1) + "] for " + charset);
  }
  // bisect_right(offsets, rank) - 1
  let lo = 0;
  let hi = def.offsets.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (def.offsets[mid]! <= rank) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  const seg = def.segments[lo - 1]!;
  return seg.start + (rank - seg.rankOffset);
}

export function codePointToRank(charset: CharsetName, cp: number): number {
  const def = getCharsetDef(charset);
  const r = cpToRankInSegments(def.segments, cp);
  if (r === null) {
    throw new RangeError("Code point U+" + cp.toString(16).toUpperCase() + " is not in charset " + charset);
  }
  return r;
}

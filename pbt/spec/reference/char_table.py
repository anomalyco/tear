"""Simplicity-ordered Unicode scalar table for tear-pbt (§4.5).

Covers all 1,112,064 Unicode scalar values (U+0000..=U+D7FF, U+E000..=U+10FFFF)
via disjoint [start, end] intervals ordered from simplest (rank 0 = 'a') to
most complex.
"""

from __future__ import annotations
import bisect
import json
from pathlib import Path
from typing import Dict, List, Tuple

TOTAL_UNICODE_SCALARS = 0x110000 - 0x800  # 1,112,064

PRIORITY_RANGES: List[Tuple[int, int, str]] = [
    (0x0061, 0x007A, "ascii_lower"),          # a..z (rank 0 is 'a')
    (0x0041, 0x005A, "ascii_upper"),          # A..Z
    (0x0030, 0x0039, "ascii_digit"),          # 0..9
    (0x0020, 0x0020, "space"),                # SPACE
    (0x0021, 0x002F, "ascii_punct_1"),        # !../
    (0x003A, 0x0040, "ascii_punct_2"),        # :..@
    (0x005B, 0x0060, "ascii_punct_3"),        # [..GRAVE
    (0x007B, 0x007E, "ascii_punct_4"),        # {..~
    (0x000A, 0x000A, "lf"),                   # LF
    (0x000D, 0x000D, "cr"),                   # CR
    (0x0009, 0x0009, "tab"),                  # TAB
    (0x0000, 0x0000, "nul"),                  # NUL
    (0x0001, 0x0008, "ascii_ctrl_1"),
    (0x000B, 0x000C, "ascii_ctrl_2"),
    (0x000E, 0x001F, "ascii_ctrl_3"),
    (0x007F, 0x007F, "del"),
    (0x00A0, 0x00FF, "latin1_supplement"),    # includes 'é' (0xE9)
    (0x0080, 0x009F, "c1_controls"),
    (0x0300, 0x036F, "combining_diacriticals"),
    (0x200B, 0x200F, "zero_width_and_bidi_marks"),
    (0x202A, 0x202E, "bidi_embeddings_overrides"),
    (0xFEFF, 0xFEFF, "bom"),
    (0xD7FB, 0xD7FF, "bmp_pre_surrogate_edge"),
    (0xE000, 0xE004, "private_use_start_edge"),
    (0xFFFD, 0xFFFF, "specials_and_nonchars"),
    (0x10000, 0x10004, "astral_start_edge"),
    (0x1F600, 0x1F64F, "emoticons"),          # includes '🙂' (0x1F642)
    (0x10FFFB, 0x10FFFF, "max_scalar_edge"),
]

EDGE_CODEPOINTS: List[int] = [
    0x0000,   # NUL
    0x000A,   # LF
    0x0020,   # SPACE
    0x0022,   # '"'
    0x0025,   # '%'
    0x0027,   # "'"
    0x005C,   # '\\'
    0x007F,   # DEL
    0x00E9,   # 'é'
    0x0301,   # COMBINING ACUTE ACCENT
    0x200B,   # ZERO WIDTH SPACE
    0x202E,   # RIGHT-TO-LEFT OVERRIDE
    0xD7FF,   # Highest scalar below surrogates
    0xE000,   # Lowest scalar above surrogates
    0xFEFF,   # BOM
    0xFFFD,   # REPLACEMENT CHARACTER
    0xFFFF,   # BMP noncharacter edge
    0x10000,  # Lowest SMP scalar
    0x1F642,  # SLIGHTLY SMILING FACE '🙂'
    0x10FFFF, # Highest Unicode scalar
]


def _build_unicode_segments() -> List[Dict[str, object]]:
    free: List[Tuple[int, int]] = [(0x0000, 0xD7FF), (0xE000, 0x10FFFF)]
    for lo, hi, _ in PRIORITY_RANGES:
        assert not (lo <= 0xDFFF and hi >= 0xD800), f"surrogate overlap: {lo:#x}..{hi:#x}"
        next_free: List[Tuple[int, int]] = []
        for a, b in free:
            if hi < a or lo > b:
                next_free.append((a, b))
            else:
                if a < lo:
                    next_free.append((a, lo - 1))
                if hi < b:
                    next_free.append((hi + 1, b))
        free = next_free

    ordered: List[Tuple[int, int, str]] = list(PRIORITY_RANGES)
    for idx, (a, b) in enumerate(free):
        ordered.append((a, b, f"unicode_rest_{idx}"))

    segments: List[Dict[str, object]] = []
    rank_offset = 0
    for lo, hi, label in ordered:
        count = hi - lo + 1
        segments.append({
            "label": label,
            "start": lo,
            "end": hi,
            "rank_offset": rank_offset,
            "count": count,
        })
        rank_offset += count

    assert rank_offset == TOTAL_UNICODE_SCALARS, f"expected {TOTAL_UNICODE_SCALARS}, got {rank_offset}"
    return segments


def _subset_segments(segments: List[Dict[str, object]], max_segments: int) -> List[Dict[str, object]]:
    out: List[Dict[str, object]] = []
    offset = 0
    for seg in segments[:max_segments]:
        cnt = int(seg["count"])
        out.append({
            "label": seg["label"],
            "start": int(seg["start"]),
            "end": int(seg["end"]),
            "rank_offset": offset,
            "count": cnt,
        })
        offset += cnt
    return out


class CharTable:
    def __init__(self, data: Dict[str, object]) -> None:
        self.data = data
        self._charsets: Dict[str, Tuple[List[int], List[Dict[str, object]], int, List[int]]] = {}
        edge_cps: List[int] = [int(x) for x in data["edge_codepoints"]]  # type: ignore[index]
        for name, cdef in data["charsets"].items():  # type: ignore[union-attr]
            segs = cdef["segments"]
            offsets = [int(s["rank_offset"]) for s in segs]
            total = int(cdef["total"])
            valid_edges: List[int] = []
            for cp in edge_cps:
                r = self._cp_to_rank_in(segs, cp)
                if r is not None:
                    valid_edges.append(r)
            self._charsets[name] = (offsets, segs, total, valid_edges)

    @staticmethod
    def _cp_to_rank_in(segs: List[Dict[str, object]], cp: int) -> int | None:
        for s in segs:
            lo, hi = int(s["start"]), int(s["end"])
            if lo <= cp <= hi:
                return int(s["rank_offset"]) + (cp - lo)
        return None

    def charset_size(self, charset: str) -> int:
        return self._charsets[charset][2]

    def edge_ranks(self, charset: str) -> List[int]:
        return self._charsets[charset][3]

    def rank_to_cp(self, charset: str, rank: int) -> int:
        offsets, segs, total, _ = self._charsets[charset]
        if rank < 0 or rank >= total:
            raise ValueError(f"rank {rank} out of range 0..{total - 1} for {charset}")
        idx = bisect.bisect_right(offsets, rank) - 1
        seg = segs[idx]
        return int(seg["start"]) + (rank - int(seg["rank_offset"]))

    def cp_to_rank(self, charset: str, cp: int) -> int:
        _, segs, _, _ = self._charsets[charset]
        r = self._cp_to_rank_in(segs, cp)
        if r is None:
            raise ValueError(f"codepoint U+{cp:04X} not in charset {charset}")
        return r


def build_char_table_dict() -> Dict[str, object]:
    uni = _build_unicode_segments()
    alnum = _subset_segments(uni, 3)         # a-z, A-Z, 0-9 -> 62
    printable = _subset_segments(uni, 8)     # 0x20..0x7E -> 95
    ascii_all = _subset_segments(uni, 16)    # 0x00..0x7F -> 128
    return {
        "version": 1,
        "smallest_char": "a",
        "smallest_codepoint": 0x0061,
        "edge_codepoints": EDGE_CODEPOINTS,
        "charsets": {
            "alphanumeric": {"total": sum(int(s["count"]) for s in alnum), "segments": alnum},
            "ascii_printable": {"total": sum(int(s["count"]) for s in printable), "segments": printable},
            "ascii": {"total": sum(int(s["count"]) for s in ascii_all), "segments": ascii_all},
            "unicode": {"total": TOTAL_UNICODE_SCALARS, "segments": uni},
        },
    }


DEFAULT_TABLE = CharTable(build_char_table_dict())


def write_char_table_json(out_path: Path) -> None:
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(build_char_table_dict(), indent=2) + "\n", encoding="utf-8")


if __name__ == "__main__":
    target = Path(__file__).resolve().parents[1] / "data" / "char_table.json"
    write_char_table_json(target)
    t = DEFAULT_TABLE
    assert t.charset_size("alphanumeric") == 62
    assert t.charset_size("ascii_printable") == 95
    assert t.charset_size("ascii") == 128
    assert t.charset_size("unicode") == TOTAL_UNICODE_SCALARS
    assert t.rank_to_cp("unicode", 0) == ord("a")
    assert t.rank_to_cp("unicode", TOTAL_UNICODE_SCALARS - 1) == 0x10FFFA
    for cp in EDGE_CODEPOINTS:
        r = t.cp_to_rank("unicode", cp)
        assert t.rank_to_cp("unicode", r) == cp
    print(f"Wrote {target} ({len(t.data['charsets']['unicode']['segments'])} unicode segments)")

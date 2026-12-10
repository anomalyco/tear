"""Core generators mapped deterministically onto ChoiceSource (§4)."""

from __future__ import annotations
from dataclasses import dataclass
import math
import struct
from typing import Any, Callable, Dict, List, Optional, Sequence, Tuple
from .char_table import DEFAULT_TABLE
from .prng import MASK64
from .tape import ChoiceSource, FilterRejected, SpanKind

DBL_MAX = 1.7976931348623157e308
MIN_SUBNORMAL = 5e-324  # 0x0000000000000001
MANT_MASK = (1 << 52) - 1
CANONICAL_NAN_BITS = 0x7FF8000000000000

# IEEE-754 binary32 constants (§4.4).
F32_MANT_BITS = 23
F32_EXP_BIAS = 127
F32_SIGN_SHIFT = 31
F32_MANT_MASK = (1 << F32_MANT_BITS) - 1
CANONICAL_NAN32_BITS = 0x7FC00000
F32_MAX = struct.unpack(">f", struct.pack(">I", 0x7F7FFFFF))[0]
F32_MIN_NORMAL = struct.unpack(">f", struct.pack(">I", 0x00800000))[0]
F32_MIN_SUBNORMAL = struct.unpack(">f", struct.pack(">I", 1))[0]

INT_EDGE_CONSTANTS: List[int] = [
    1, -1, 127, -128, 255, 32767, -32768, 65535,
    2147483647, -2147483648, 4294967295,
]

U64_MAX = MASK64
MASK128 = (1 << 128) - 1
I128_MAX = (1 << 127) - 1
I128_MIN = -(1 << 127)
U128_MAX = MASK128

# Edge candidates for signed 128-bit ranges wider than 2^64 - 1 (§4.3).
WIDE_I128_EDGES: List[int] = [
    (1 << 63) - 1, -(1 << 63), MASK64, 1 << 96, -(1 << 96), I128_MAX, I128_MIN,
]

# Edge candidates for unsigned 128-bit ranges (§4.3).
WIDE_U128_EDGES: List[int] = [
    1, 127, 255, 32767, 65535, MASK64, 1 << 127, MASK128,
]


def f64_to_u64(x: float) -> int:
    if math.isnan(x):
        return CANONICAL_NAN_BITS
    return struct.unpack(">Q", struct.pack(">d", x))[0]


def u64_to_f64(bits: int) -> float:
    return struct.unpack(">d", struct.pack(">Q", bits & MASK64))[0]


def parse_dsl_float(raw: Any) -> float:
    """Parse a JSON number or tagged $float / $floatBits object into an exact IEEE-754 float."""
    if isinstance(raw, dict):
        if "$float" in raw:
            tag = str(raw["$float"])
            if tag == "-0.0":
                return -0.0
            if tag == "+Inf":
                return float("inf")
            if tag == "-Inf":
                return float("-inf")
            if tag == "NaN":
                return u64_to_f64(CANONICAL_NAN_BITS)
            raise ValueError(f"unknown $float tag: {tag}")
        if "$floatBits" in raw:
            return u64_to_f64(int(str(raw["$floatBits"]), 16))
    return float(raw)


def encode_json_value(v: Any, gen_kind: Optional[str] = None) -> Any:
    """Canonical JSON encoding for fixture comparison across TS, Rust, and Swift."""
    if isinstance(v, float):
        if math.isnan(v):
            return {"$float": "NaN"}
        if math.isinf(v):
            return {"$float": "+Inf" if v > 0 else "-Inf"}
        if v == 0.0 and math.copysign(1.0, v) < 0.0:
            return {"$float": "-0.0"}
        return {"$floatBits": f"{f64_to_u64(v):016x}", "approx": v}
    if isinstance(v, bytes):
        return {"$bytes": v.hex()}
    if isinstance(v, bool) or v is None or isinstance(v, str):
        return v
    if isinstance(v, int):
        if (
            gen_kind in ("int64", "uint64", "int128", "uint128", "nonZeroI128", "nonZeroU128")
            or v < -(1 << 53) + 1
            or v > (1 << 53) - 1
        ):
            return {"$int": str(v)}
        return v
    if isinstance(v, list):
        return [encode_json_value(x) for x in v]
    if isinstance(v, tuple):
        return [encode_json_value(x) for x in v]
    if isinstance(v, dict):
        return {k: encode_json_value(val) for k, val in v.items()}
    return v


@dataclass(frozen=True)
class ExpBucket:
    is_zero: bool
    e: int
    mant_lo: int
    mant_hi: int
    unclipped: bool


def build_exp_buckets(mag_lo: float, mag_hi: float) -> List[ExpBucket]:
    norm_lo = 0.0 if mag_lo == 0.0 else mag_lo
    norm_hi = 0.0 if mag_hi == 0.0 else mag_hi
    bits_lo = f64_to_u64(norm_lo)
    bits_hi = f64_to_u64(norm_hi)
    buckets: List[ExpBucket] = []
    if bits_lo == 0:
        buckets.append(ExpBucket(True, 0, 0, 0, False))
    if bits_hi > 0:
        pos_lo = max(bits_lo, 1)
        e_min = pos_lo >> 52
        e_max = bits_hi >> 52
        exps = sorted(
            range(max(1, e_min), e_max + 1),
            key=lambda e: (abs(e - 1023), 0 if e >= 1023 else 1),
        )
        if e_min == 0:
            exps.append(0)
        for e in exps:
            m_lo = 1 if e == 0 else 0
            m_hi = MANT_MASK
            if e == (pos_lo >> 52):
                m_lo = max(m_lo, pos_lo & MANT_MASK)
            if e == (bits_hi >> 52):
                m_hi = min(m_hi, bits_hi & MANT_MASK)
            unclipped = (e >= 1) and (m_lo == 0) and (m_hi == MANT_MASK)
            buckets.append(ExpBucket(False, e, m_lo, m_hi, unclipped))
    return buckets


def gen_bool(src: ChoiceSource, p: float = 0.5) -> bool:
    if p <= 0.0:
        src.draw_atom(1, 0)
        return False
    if p >= 1.0:
        src.draw_atom(1, 0)
        return True
    if p == 0.5 or not src.is_exploring:
        return src.draw_atom(2, 0) == 1
    assert src.rng is not None
    b = 1 if src.rng.chance(p) else 0
    src.record_explored_atom(b, 2, 0)
    return b == 1


def gen_int(
    src: ChoiceSource,
    min_val: int,
    max_val: int,
    origin: Optional[int] = None,
    edge_constants: Optional[Sequence[int]] = None,
) -> int:
    if min_val > max_val:
        raise ValueError(f"min_val {min_val} > max_val {max_val}")
    orig = max(min_val, min(max_val, 0)) if origin is None else origin
    if not (min_val <= orig <= max_val):
        raise ValueError(f"origin {orig} outside [{min_val}, {max_val}]")
    span = max_val - min_val
    width = 0 if span == MASK64 else (span + 1)
    z = orig - min_val
    if width == 1:
        src.draw_atom(1, 0)
        return min_val
    if src.is_exploring and src.bias_enabled:
        assert src.rng is not None
        if src.rng.below(8) == 0:
            raw_cands = [orig, min_val, max_val, orig + 1, orig - 1] + list(
                INT_EDGE_CONSTANTS if edge_constants is None else edge_constants
            )
            edges: List[int] = []
            seen = set()
            for c in raw_cands:
                if min_val <= c <= max_val and c not in seen:
                    seen.add(c)
                    edges.append(c)
            chosen = edges[src.rng.below(len(edges))]
            src.record_explored_atom(chosen - min_val, width, z)
            return chosen
    offset = src.draw_atom(width, z)
    return min_val + offset


def _encode_finite_float_atoms(
    val: float, min_v: float, max_v: float, classes_len: int
) -> List[Tuple[int, int, int]]:
    atoms: List[Tuple[int, int, int]] = [(0, classes_len, 0)]
    bits = f64_to_u64(val)
    sign = (bits >> 63) & 1
    if min_v < 0.0 and max_v >= 0.0:
        atoms.append((sign, 2, 0))
    else:
        atoms.append((0, 1, 0))
    mag_lo, mag_hi = (max(0.0, min_v), max_v) if sign == 0 else (max(MIN_SUBNORMAL, -max_v), -min_v)
    buckets = build_exp_buckets(mag_lo, mag_hi)
    abs_bits = bits & 0x7FFFFFFFFFFFFFFF
    if abs_bits == 0:
        atoms.append((0, len(buckets), 0))
        atoms.append((0, 1, 0))
        return atoms
    e = abs_bits >> 52
    mant = abs_bits & MANT_MASK
    b_idx = next(i for i, b in enumerate(buckets) if (not b.is_zero) and b.e == e)
    b = buckets[b_idx]
    atoms.append((b_idx, len(buckets), 0))
    m_width = b.mant_hi - b.mant_lo + 1
    mc = mant - b.mant_lo
    atoms.append((mc, m_width, 0))
    return atoms


def gen_float64(
    src: ChoiceSource,
    min_val: float = -DBL_MAX,
    max_val: float = DBL_MAX,
    allow_nan: bool = False,
    allow_infinity: bool = False,
    allow_neg_zero: bool = True,
) -> float:
    sp = src.begin_span(SpanKind.CUSTOM)
    classes: List[str] = ["finite"]
    if allow_neg_zero and min_val <= 0.0 <= max_val:
        classes.append("neg_zero")
    if allow_infinity:
        classes.extend(["+inf", "-inf"])
    if allow_nan:
        classes.append("nan")

    if src.is_exploring and src.bias_enabled:
        assert src.rng is not None
        if src.rng.below(8) == 0:
            cands: List[Tuple[str, float]] = []
            seen_bits = set()
            for fv in [
                0.0, 1.0, -1.0, 0.5, -0.5, min_val, max_val,
                MIN_SUBNORMAL, -MIN_SUBNORMAL,
                2.2250738585072014e-308, -2.2250738585072014e-308,
                DBL_MAX, -DBL_MAX,
            ]:
                if min_val <= fv <= max_val:
                    fb = f64_to_u64(0.0 if fv == 0.0 else fv)
                    if fb not in seen_bits:
                        seen_bits.add(fb)
                        cands.append(("finite", 0.0 if fv == 0.0 else fv))
            if "neg_zero" in classes:
                cands.append(("neg_zero", -0.0))
            if "+inf" in classes:
                cands.append(("+inf", float("inf")))
            if "-inf" in classes:
                cands.append(("-inf", float("-inf")))
            if "nan" in classes:
                cands.append(("nan", float("nan")))
            ckind, cval = cands[src.rng.below(len(cands))]
            if ckind != "finite":
                c_idx = classes.index(ckind)
                src.record_explored_atom(c_idx, len(classes), 0)
                src.end_span(sp)
                return cval
            for v_atom, w_atom, z_atom in _encode_finite_float_atoms(cval, min_val, max_val, len(classes)):
                src.record_explored_atom(v_atom, w_atom, z_atom)
            src.end_span(sp)
            return cval

    if src.is_exploring:
        assert src.rng is not None
        if len(classes) > 1 and src.rng.below(16) == 0:
            class_idx = 1 + src.rng.below(len(classes) - 1)
        else:
            class_idx = 0
        src.record_explored_atom(class_idx, len(classes), 0)
    else:
        class_idx = src.draw_atom(len(classes), 0)

    ck = classes[class_idx]
    if ck == "neg_zero":
        src.end_span(sp)
        return -0.0
    if ck == "+inf":
        src.end_span(sp)
        return float("inf")
    if ck == "-inf":
        src.end_span(sp)
        return float("-inf")
    if ck == "nan":
        src.end_span(sp)
        return u64_to_f64(CANONICAL_NAN_BITS)

    if min_val < 0.0 and max_val >= 0.0:
        sign = src.draw_atom(2, 0)
    elif min_val >= 0.0:
        src.draw_atom(1, 0)
        sign = 0
    else:
        src.draw_atom(1, 0)
        sign = 1

    mag_lo, mag_hi = (max(0.0, min_val), max_val) if sign == 0 else (max(MIN_SUBNORMAL, -max_val), -min_val)
    buckets = build_exp_buckets(mag_lo, mag_hi)
    b_idx = src.draw_atom(len(buckets), 0)
    b = buckets[b_idx]
    if b.is_zero:
        src.draw_atom(1, 0)
        src.end_span(sp)
        return 0.0
    m_width = b.mant_hi - b.mant_lo + 1
    mc = src.draw_atom(m_width, 0)
    mant = b.mant_lo + mc
    bits = (sign << 63) | (b.e << 52) | mant
    src.end_span(sp)
    return u64_to_f64(bits)


# --- 128-bit integer ranges (§4.3) -------------------------------------------------


def _narrow_width(span: int) -> int:
    return 0 if span == MASK64 else span + 1


def _i128_edge_candidates(
    min_val: int, max_val: int, orig: int, extra: Sequence[int], wide: Sequence[int]
) -> List[int]:
    out: List[int] = []

    def push(c: int) -> None:
        if min_val <= c <= max_val and c not in out:
            out.append(c)

    push(orig)
    push(min_val)
    push(max_val)
    if orig < I128_MAX:
        push(orig + 1)
    if orig > I128_MIN:
        push(orig - 1)
    for c in extra:
        push(c)
    for c in wide:
        push(c)
    return out


def _u128_edge_candidates(
    min_val: int, max_val: int, orig: int, extra: Sequence[int]
) -> List[int]:
    out: List[int] = []

    def push(c: int) -> None:
        if min_val <= c <= max_val and c not in out:
            out.append(c)

    push(orig)
    push(min_val)
    push(max_val)
    if orig < MASK128:
        push(orig + 1)
    if orig > 0:
        push(orig - 1)
    for c in extra:
        push(c)
    return out


def _draw_narrow_offset(src: ChoiceSource, width: int, z: int, edges: Sequence[int]) -> int:
    if width == 1:
        src.draw_atom(1, 0)
        return 0
    if edges and src.is_exploring and src.bias_enabled:
        assert src.rng is not None
        if src.rng.below(8) == 0:
            chosen = edges[src.rng.below(len(edges))]
            src.record_explored_atom(chosen, width, z)
            return chosen
    return src.draw_atom(width, z)


def _wide_hi_width(hi_max: int) -> int:
    return 0 if hi_max == MASK64 else hi_max + 1


def _wide_lo_width(hi_max: int, lo_max: int, hi: int) -> int:
    return 0 if hi < hi_max else (lo_max + 1) & MASK64


def _wide_lo_shrink_toward(hi: int, hi_z: int, lo_z: int) -> int:
    if hi < hi_z:
        return MASK64
    if hi == hi_z:
        return lo_z
    return 0


def _record_wide_atoms(
    src: ChoiceSource, hi_max: int, lo_max: int, offset: int, hi_z: int, lo_z: int
) -> None:
    hi = offset >> 64
    lo = offset & MASK64
    src.record_explored_atom(hi, _wide_hi_width(hi_max), hi_z)
    src.record_explored_atom(
        lo, _wide_lo_width(hi_max, lo_max, hi), _wide_lo_shrink_toward(hi, hi_z, lo_z)
    )


def _draw_wide_offset(
    src: ChoiceSource, span: int, origin_offset: int, edges: Sequence[int]
) -> int:
    assert span > MASK64, "wide integer span must exceed 2^64 - 1"
    sp = src.begin_span(SpanKind.CUSTOM)
    hi_max = span >> 64
    lo_max = span & MASK64
    hi_z = origin_offset >> 64
    lo_z = origin_offset & MASK64
    if edges and src.is_exploring and src.bias_enabled:
        assert src.rng is not None
        if src.rng.below(8) == 0:
            chosen = edges[src.rng.below(len(edges))]
            _record_wide_atoms(src, hi_max, lo_max, chosen, hi_z, lo_z)
            src.end_span(sp)
            return chosen
    if src.is_exploring:
        assert src.rng is not None
        hi_width = _wide_hi_width(hi_max)
        while True:
            hi = src.rng.below(hi_width)
            lo = src.rng.next_u64()
            if hi < hi_max or lo <= lo_max:
                break
        src.record_explored_atom(hi, hi_width, hi_z)
        src.record_explored_atom(
            lo, _wide_lo_width(hi_max, lo_max, hi), _wide_lo_shrink_toward(hi, hi_z, lo_z)
        )
        src.end_span(sp)
        return (hi << 64) | lo
    hi = src.draw_atom(_wide_hi_width(hi_max), hi_z)
    lo = src.draw_atom(
        _wide_lo_width(hi_max, lo_max, hi), _wide_lo_shrink_toward(hi, hi_z, lo_z)
    )
    src.end_span(sp)
    return (hi << 64) | lo


def gen_int128(
    src: ChoiceSource, min_val: int, max_val: int, origin: Optional[int] = None
) -> int:
    """Signed 128-bit integer range (§4.3): one atom when the span fits 64 bits."""
    if not (I128_MIN <= min_val <= max_val <= I128_MAX):
        raise ValueError(f"invalid i128 range [{min_val}, {max_val}]")
    span = (max_val - min_val) & MASK128
    if span <= MASK64:
        return gen_int(src, min_val, max_val, origin=origin)
    orig = max(min_val, min(max_val, 0)) if origin is None else origin
    if not (min_val <= orig <= max_val):
        raise ValueError(f"origin {orig} outside [{min_val}, {max_val}]")
    cands = _i128_edge_candidates(
        min_val, max_val, orig, INT_EDGE_CONSTANTS, WIDE_I128_EDGES
    )
    edges = [(c - min_val) & MASK128 for c in cands]
    z = (orig - min_val) & MASK128
    offset = _draw_wide_offset(src, span, z, edges)
    raw = (min_val + offset) & MASK128
    return raw if raw <= I128_MAX else raw - (1 << 128)


def gen_uint128(
    src: ChoiceSource, min_val: int, max_val: int, origin: Optional[int] = None
) -> int:
    """Unsigned 128-bit integer range (§4.3): one atom when the span fits 64 bits."""
    if not (0 <= min_val <= max_val <= MASK128):
        raise ValueError(f"invalid u128 range [{min_val}, {max_val}]")
    span = max_val - min_val
    orig = max(min_val, min(max_val, 0)) if origin is None else origin
    if not (min_val <= orig <= max_val):
        raise ValueError(f"origin {orig} outside [{min_val}, {max_val}]")
    cands = _u128_edge_candidates(min_val, max_val, orig, WIDE_U128_EDGES)
    if span <= MASK64:
        edges = [c - min_val for c in cands]
        return min_val + _draw_narrow_offset(
            src, _narrow_width(span), orig - min_val, edges
        )
    edges = [c - min_val for c in cands]
    return min_val + _draw_wide_offset(src, span, orig - min_val, edges)


# --- NonZero integers (§4.3) -------------------------------------------------------

NONZERO_WIDTHS = {
    "nonZeroU8": (8, False),
    "nonZeroU16": (16, False),
    "nonZeroU32": (32, False),
    "nonZeroU64": (64, False),
    "nonZeroU128": (128, False),
    "nonZeroI8": (8, True),
    "nonZeroI16": (16, True),
    "nonZeroI32": (32, True),
    "nonZeroI64": (64, True),
    "nonZeroI128": (128, True),
}


def gen_nonzero(src: ChoiceSource, kind: str) -> int:
    """Arbitrary's NonZero integers (§4.3): unsigned 1..=MAX, signed oneOf both signs."""
    width, signed = NONZERO_WIDTHS[kind]
    if not signed:
        top = (1 << width) - 1
        return gen_int(src, 1, top) if width <= 64 else gen_uint128(src, 1, top)
    top = (1 << (width - 1)) - 1
    bottom = -(1 << (width - 1))
    sp = src.begin_span(SpanKind.ALT)
    try:
        idx = src.draw_atom(2, 0)
        if idx == 0:
            return gen_int(src, 1, top) if width <= 64 else gen_int128(src, 1, top)
        return gen_int(src, bottom, -1) if width <= 64 else gen_int128(src, bottom, -1)
    finally:
        src.end_span(sp)


# --- float32 (§4.4) ----------------------------------------------------------------


def f32_to_u32(x: float) -> int:
    if math.isnan(x):
        return CANONICAL_NAN32_BITS
    return struct.unpack(">I", struct.pack(">f", x))[0]


def u32_to_f32(bits: int) -> float:
    return struct.unpack(">f", struct.pack(">I", bits & 0xFFFFFFFF))[0]


def f32_round(x: float) -> float:
    """Rounds a finite double to the nearest binary32, like Rust's `as f32`."""
    return u32_to_f32(f32_to_u32(x))


def _build_exp_buckets32(mag_lo: float, mag_hi: float) -> List["ExpBucket"]:
    norm_lo = 0.0 if mag_lo == 0.0 else mag_lo
    norm_hi = 0.0 if mag_hi == 0.0 else mag_hi
    bits_lo = f32_to_u32(norm_lo)
    bits_hi = f32_to_u32(norm_hi)
    buckets: List[ExpBucket] = []
    if bits_lo == 0:
        buckets.append(ExpBucket(True, 0, 0, 0, False))
    if bits_hi > 0:
        pos_lo = max(bits_lo, 1)
        e_min = pos_lo >> F32_MANT_BITS
        e_max = bits_hi >> F32_MANT_BITS
        exps = sorted(
            range(max(1, e_min), e_max + 1),
            key=lambda e: (abs(e - F32_EXP_BIAS), 0 if e >= F32_EXP_BIAS else 1),
        )
        if e_min == 0:
            exps.append(0)
        for e in exps:
            m_lo = 1 if e == 0 else 0
            m_hi = F32_MANT_MASK
            if e == (pos_lo >> F32_MANT_BITS):
                m_lo = max(m_lo, pos_lo & F32_MANT_MASK)
            if e == (bits_hi >> F32_MANT_BITS):
                m_hi = min(m_hi, bits_hi & F32_MANT_MASK)
            unclipped = (e >= 1) and (m_lo == 0) and (m_hi == F32_MANT_MASK)
            buckets.append(ExpBucket(False, e, m_lo, m_hi, unclipped))
    return buckets


def _encode_finite_float_atoms32(
    val: float, min_v: float, max_v: float, classes_len: int
) -> List[Tuple[int, int, int]]:
    atoms: List[Tuple[int, int, int]] = [(0, classes_len, 0)]
    bits = f32_to_u32(val)
    sign = (bits >> F32_SIGN_SHIFT) & 1
    if min_v < 0.0 and max_v >= 0.0:
        atoms.append((sign, 2, 0))
    else:
        atoms.append((0, 1, 0))
    mag_lo, mag_hi = (
        (max(0.0, min_v), max_v)
        if sign == 0
        else (max(F32_MIN_SUBNORMAL, -max_v), -min_v)
    )
    buckets = _build_exp_buckets32(mag_lo, mag_hi)
    abs_bits = bits & 0x7FFFFFFF
    if abs_bits == 0:
        atoms.append((0, len(buckets), 0))
        atoms.append((0, 1, 0))
        return atoms
    e = abs_bits >> F32_MANT_BITS
    mant = abs_bits & F32_MANT_MASK
    b_idx = next(i for i, b in enumerate(buckets) if (not b.is_zero) and b.e == e)
    b = buckets[b_idx]
    atoms.append((b_idx, len(buckets), 0))
    atoms.append((mant - b.mant_lo, b.mant_hi - b.mant_lo + 1, 0))
    return atoms


def gen_float32(
    src: ChoiceSource,
    min_val: float = -F32_MAX,
    max_val: float = F32_MAX,
    allow_nan: bool = False,
    allow_infinity: bool = False,
    allow_neg_zero: bool = True,
) -> float:
    """Binary32 float generator (§4.4); returned as the exact widening to binary64."""
    sp = src.begin_span(SpanKind.CUSTOM)
    classes: List[str] = ["finite"]
    if allow_neg_zero and min_val <= 0.0 <= max_val:
        classes.append("neg_zero")
    if allow_infinity:
        classes.extend(["+inf", "-inf"])
    if allow_nan:
        classes.append("nan")

    if src.is_exploring and src.bias_enabled:
        assert src.rng is not None
        if src.rng.below(8) == 0:
            cands: List[Tuple[str, float]] = []
            seen_bits = set()
            for fv in [
                0.0, 1.0, -1.0, 0.5, -0.5, min_val, max_val,
                F32_MIN_SUBNORMAL, -F32_MIN_SUBNORMAL,
                F32_MIN_NORMAL, -F32_MIN_NORMAL,
                F32_MAX, -F32_MAX,
            ]:
                if min_val <= fv <= max_val:
                    fb = f32_to_u32(0.0 if fv == 0.0 else fv)
                    if fb not in seen_bits:
                        seen_bits.add(fb)
                        cands.append(("finite", 0.0 if fv == 0.0 else fv))
            if "neg_zero" in classes:
                cands.append(("neg_zero", -0.0))
            if "+inf" in classes:
                cands.append(("+inf", float("inf")))
            if "-inf" in classes:
                cands.append(("-inf", float("-inf")))
            if "nan" in classes:
                cands.append(("nan", float("nan")))
            ckind, cval = cands[src.rng.below(len(cands))]
            if ckind != "finite":
                c_idx = classes.index(ckind)
                src.record_explored_atom(c_idx, len(classes), 0)
                src.end_span(sp)
                return cval
            for v_atom, w_atom, z_atom in _encode_finite_float_atoms32(
                cval, min_val, max_val, len(classes)
            ):
                src.record_explored_atom(v_atom, w_atom, z_atom)
            src.end_span(sp)
            return cval

    if src.is_exploring:
        assert src.rng is not None
        if len(classes) > 1 and src.rng.below(16) == 0:
            class_idx = 1 + src.rng.below(len(classes) - 1)
        else:
            class_idx = 0
        src.record_explored_atom(class_idx, len(classes), 0)
    else:
        class_idx = src.draw_atom(len(classes), 0)

    ck = classes[class_idx]
    if ck == "neg_zero":
        src.end_span(sp)
        return -0.0
    if ck == "+inf":
        src.end_span(sp)
        return float("inf")
    if ck == "-inf":
        src.end_span(sp)
        return float("-inf")
    if ck == "nan":
        src.end_span(sp)
        return u32_to_f32(CANONICAL_NAN32_BITS)

    if min_val < 0.0 and max_val >= 0.0:
        sign = src.draw_atom(2, 0)
    elif min_val >= 0.0:
        src.draw_atom(1, 0)
        sign = 0
    else:
        src.draw_atom(1, 0)
        sign = 1

    mag_lo, mag_hi = (
        (max(0.0, min_val), max_val)
        if sign == 0
        else (max(F32_MIN_SUBNORMAL, -max_val), -min_val)
    )
    buckets = _build_exp_buckets32(mag_lo, mag_hi)
    b_idx = src.draw_atom(len(buckets), 0)
    b = buckets[b_idx]
    if b.is_zero:
        src.draw_atom(1, 0)
        src.end_span(sp)
        return 0.0
    m_width = b.mant_hi - b.mant_lo + 1
    mc = src.draw_atom(m_width, 0)
    mant = b.mant_lo + mc
    bits = (sign << F32_SIGN_SHIFT) | (b.e << F32_MANT_BITS) | mant
    src.end_span(sp)
    return u32_to_f32(bits)

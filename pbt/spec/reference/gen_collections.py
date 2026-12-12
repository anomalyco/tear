"""Collection generators, strings, bytes, combinators, and JSON spec evaluator (§4.5–§4.7)."""

from __future__ import annotations
import math
from typing import Any, Callable, Dict, List, Tuple
from .char_table import DEFAULT_TABLE
from .gen import (
    DBL_MAX,
    F32_MAX,
    NONZERO_WIDTHS,
    encode_json_value,
    f32_round,
    f64_to_u64,
    gen_bool,
    gen_float32,
    gen_float64,
    gen_int,
    gen_int128,
    gen_nonzero,
    gen_uint128,
    parse_dsl_float,
)
from .tape import ChoiceSource, FilterRejected, SpanKind


def _canonical_key(val: Any) -> Any:
    if isinstance(val, float):
        if math.isnan(val):
            return ("float_nan",)
        if val == 0.0:
            return ("float", 0)
        return ("float", f64_to_u64(val))
    if isinstance(val, list):
        return ("list", tuple(_canonical_key(x) for x in val))
    if isinstance(val, dict):
        return ("dict", tuple((k, _canonical_key(v)) for k, v in val.items()))
    return (type(val).__name__, val)


def draw_collection_elements(
    src: ChoiceSource,
    min_len: int,
    max_len: int,
    draw_elem: Callable[[ChoiceSource], Any],
    unique_key: Callable[[Any], Any] | None = None,
) -> List[Any]:
    if min_len < 0 or min_len > max_len:
        raise ValueError(f"invalid collection bounds [{min_len}, {max_len}]")
    col_span = src.begin_span(SpanKind.COLLECTION)
    p_cont = 0.0
    force_extra_one = False
    cap_len = max_len
    if src.is_exploring and min_len < max_len:
        assert src.rng is not None
        if src.bias_enabled:
            mode = src.rng.below(16)
            if mode == 0:
                p_cont = 0.0
            elif mode == 1:
                force_extra_one = True
            elif mode == 2:
                p_cont = 0.95
                cap_len = min(max_len, min_len + 64)
            else:
                avg = min(8, max_len - min_len)
                p_cont = float(avg) / float(avg + 1)
        else:
            avg = min(8, max_len - min_len)
            p_cont = float(avg) / float(avg + 1)

    items: List[Any] = []
    seen = set()
    dup_streak = 0

    while len(items) < max_len:
        label_mark = len(src.labels)
        if len(items) < min_len:
            elem_span = src.begin_span(SpanKind.ELEM)
            src.draw_atom(1, 0)
            val = draw_elem(src)
            src.end_span(elem_span)
        else:
            if src.is_exploring:
                assert src.rng is not None
                if force_extra_one:
                    cont = 1 if len(items) == min_len else 0
                elif len(items) >= cap_len:
                    cont = 0
                else:
                    cont = 1 if src.rng.chance(p_cont) else 0
                if cont == 0:
                    src.record_explored_atom(0, 2, 0)
                    break
                elem_span = src.begin_span(SpanKind.ELEM)
                src.record_explored_atom(1, 2, 0)
                val = draw_elem(src)
                src.end_span(elem_span)
            else:
                elem_start_atom = len(src.output.atoms)
                elem_span_idx = len(src.output.spans)
                cont = src.draw_atom(2, 0)
                if cont == 0:
                    break
                src.insert_open_span_at(elem_span_idx, SpanKind.ELEM, elem_start_atom)
                val = draw_elem(src)
                src.end_span(elem_span_idx)

        if unique_key is not None:
            k = unique_key(val)
            if k in seen:
                # A rejected duplicate's labels go with it, as a rejected filter attempt's do.
                del src.labels[label_mark:]
                dup_streak += 1
                if dup_streak >= 16:
                    if len(items) < min_len:
                        src.end_span(col_span)
                        raise FilterRejected("set/map uniqueness retries exhausted")
                    break
                continue
            seen.add(k)
            dup_streak = 0
        items.append(val)

    src.end_span(col_span)
    return items


def gen_bytes(src: ChoiceSource, min_len: int = 0, max_len: int = 64) -> bytes:
    byte_edges = [0, 255, 1, 127, 128]
    elems = draw_collection_elements(
        src,
        min_len,
        max_len,
        lambda s: gen_int(s, 0, 255, origin=0, edge_constants=byte_edges),
    )
    return bytes(elems)


def gen_string(
    src: ChoiceSource,
    min_len: int = 0,
    max_len: int = 64,
    charset: str = "unicode",
) -> str:
    size = DEFAULT_TABLE.charset_size(charset)
    edges = DEFAULT_TABLE.edge_ranks(charset)

    def draw_char(s: ChoiceSource) -> str:
        if s.is_exploring and s.bias_enabled and edges:
            assert s.rng is not None
            if s.rng.below(8) == 0:
                rk = edges[s.rng.below(len(edges))]
                s.record_explored_atom(rk, size, 0)
                return chr(DEFAULT_TABLE.rank_to_cp(charset, rk))
        rk = s.draw_atom(size, 0)
        return chr(DEFAULT_TABLE.rank_to_cp(charset, rk))

    chars = draw_collection_elements(src, min_len, max_len, draw_char)
    return "".join(chars)


def gen_array(
    src: ChoiceSource,
    elem_fn: Callable[[ChoiceSource], Any],
    min_len: int = 0,
    max_len: int = 32,
) -> List[Any]:
    return draw_collection_elements(src, min_len, max_len, elem_fn)


def gen_set(
    src: ChoiceSource,
    elem_fn: Callable[[ChoiceSource], Any],
    min_len: int = 0,
    max_len: int = 32,
) -> List[Any]:
    return draw_collection_elements(src, min_len, max_len, elem_fn, unique_key=_canonical_key)


def gen_one_of(src: ChoiceSource, branches: List[Callable[[ChoiceSource], Any]]) -> Any:
    sp = src.begin_span(SpanKind.ALT)
    idx = src.draw_atom(len(branches), 0)
    val = branches[idx](src)
    src.end_span(sp)
    return val


def gen_constant_from(src: ChoiceSource, values: List[Any]) -> Any:
    """constantFrom([v0, ..., v_{n-1}]) (§4.7): identical to oneOf of constants."""
    assert len(values) >= 1, "constantFrom requires at least one value"
    sp = src.begin_span(SpanKind.ALT)
    idx = src.draw_atom(len(values), 0)
    src.end_span(sp)
    return values[idx]


def gen_edges(src: ChoiceSource, enabled: bool, draw: Callable[[ChoiceSource], Any]) -> Any:
    """edges(g, enabled) (§4.7): draw g with edge bias switched on or off; no atoms or spans."""
    prev = src.bias_enabled
    src.bias_enabled = enabled and src.is_exploring
    try:
        return draw(src)
    finally:
        src.bias_enabled = prev


def gen_label(src: ChoiceSource, name: str, draw: Callable[[ChoiceSource], Any]) -> Any:
    """label(name, g) (§4.7): draw g, then record name as a label; no atoms or spans."""
    val = draw(src)
    src.labels.append(name)
    return val


def gen_frequency(
    src: ChoiceSource, weighted_branches: List[Tuple[int, Callable[[ChoiceSource], Any]]]
) -> Any:
    sp = src.begin_span(SpanKind.ALT)
    n = len(weighted_branches)
    if src.is_exploring:
        assert src.rng is not None
        idx = src.rng.weighted_index([w for w, _ in weighted_branches])
        src.record_explored_atom(idx, n, 0)
    else:
        idx = src.draw_atom(n, 0)
    val = weighted_branches[idx][1](src)
    src.end_span(sp)
    return val


def eval_gen_spec(src: ChoiceSource, spec: Dict[str, Any], top_level: bool = True) -> Any:
    """Evaluate a declarative JSON generator description (§13.2)."""
    arg_sp = src.begin_span(SpanKind.ARG) if top_level else -1
    try:
        kind = spec["kind"]
        if kind == "constant":
            return spec["value"]
        if kind == "bool":
            return gen_bool(src, float(spec.get("p", 0.5)))
        if kind in ("int", "int64", "uint64"):
            lo = int(spec["min"])
            hi = int(spec["max"])
            orig = int(spec["origin"]) if "origin" in spec and spec["origin"] is not None else None
            return gen_int(src, lo, hi, origin=orig)
        if kind == "int128":
            lo = int(spec["min"])
            hi = int(spec["max"])
            orig = int(spec["origin"]) if "origin" in spec and spec["origin"] is not None else None
            return gen_int128(src, lo, hi, origin=orig)
        if kind == "uint128":
            lo = int(spec["min"])
            hi = int(spec["max"])
            orig = int(spec["origin"]) if "origin" in spec and spec["origin"] is not None else None
            return gen_uint128(src, lo, hi, origin=orig)
        if kind in NONZERO_WIDTHS:
            return gen_nonzero(src, str(kind))
        if kind == "float64":
            return gen_float64(
                src,
                min_val=parse_dsl_float(spec["min"]) if "min" in spec else -DBL_MAX,
                max_val=parse_dsl_float(spec["max"]) if "max" in spec else DBL_MAX,
                allow_nan=bool(spec.get("allowNan", False)),
                allow_infinity=bool(spec.get("allowInfinity", False)),
                allow_neg_zero=bool(spec.get("allowNegZero", True)),
            )
        if kind == "float32":
            return gen_float32(
                src,
                min_val=f32_round(parse_dsl_float(spec["min"])) if "min" in spec else -F32_MAX,
                max_val=f32_round(parse_dsl_float(spec["max"])) if "max" in spec else F32_MAX,
                allow_nan=bool(spec.get("allowNan", False)),
                allow_infinity=bool(spec.get("allowInfinity", False)),
                allow_neg_zero=bool(spec.get("allowNegZero", True)),
            )
        if kind == "bytes":
            return gen_bytes(src, int(spec.get("minLen", 0)), int(spec.get("maxLen", 64)))
        if kind == "string":
            return gen_string(
                src,
                int(spec.get("minLen", 0)),
                int(spec.get("maxLen", 64)),
                str(spec.get("charset", "unicode")),
            )
        if kind == "array":
            elem_spec = spec["elem"]
            return gen_array(
                src,
                lambda s: eval_gen_spec(s, elem_spec, top_level=False),
                int(spec.get("minLen", 0)),
                int(spec.get("maxLen", 32)),
            )
        if kind == "set":
            elem_spec = spec["elem"]
            return gen_set(
                src,
                lambda s: eval_gen_spec(s, elem_spec, top_level=False),
                int(spec.get("minLen", 0)),
                int(spec.get("maxLen", 32)),
            )
        if kind == "tuple":
            sp = src.begin_span(SpanKind.CUSTOM)
            out = [eval_gen_spec(src, sub, top_level=False) for sub in spec["items"]]
            src.end_span(sp)
            return out
        if kind == "record":
            sp = src.begin_span(SpanKind.CUSTOM)
            rec = {}
            for field_entry in spec["fields"]:
                rec[field_entry["name"]] = eval_gen_spec(src, field_entry["gen"], top_level=False)
            src.end_span(sp)
            return rec
        if kind == "oneOf":
            return gen_one_of(
                src, [lambda s, b=b: eval_gen_spec(s, b, top_level=False) for b in spec["options"]]
            )
        if kind == "constantFrom":
            return gen_constant_from(src, list(spec["values"]))
        if kind == "frequency":
            return gen_frequency(
                src,
                [
                    (int(wb["weight"]), lambda s, b=wb["gen"]: eval_gen_spec(s, b, top_level=False))
                    for wb in spec["options"]
                ],
            )
        if kind == "filter":
            max_tries = int(spec.get("maxTries", 16))
            pred = spec["pred"]
            for _ in range(max_tries):
                mark = len(src.labels)
                sp = src.begin_span(SpanKind.ALT)
                val = eval_gen_spec(src, spec["gen"], top_level=False)
                src.end_span(sp)
                if _eval_simple_filter(val, pred):
                    return val
                del src.labels[mark:]
            raise FilterRejected("filter max_tries exhausted")
        if kind == "edges":
            return gen_edges(src, bool(spec["enabled"]), lambda s: eval_gen_spec(s, spec["gen"], top_level=False))
        if kind == "label":
            return gen_label(src, str(spec["name"]), lambda s: eval_gen_spec(s, spec["gen"], top_level=False))
        if kind == "withLabels":
            mark = len(src.labels)
            inner = eval_gen_spec(src, spec["gen"], top_level=False)
            return {"value": inner, "labels": list(src.labels[mark:])}
        if kind == "flatMap":
            # Built-in parameterized flatMap templates for conformance testing:
            sp = src.begin_span(SpanKind.ALT)
            head = eval_gen_spec(src, spec["gen"], top_level=False)
            bind_kind = spec["bind"]
            if bind_kind == "repeatLen":
                n = int(head)
                tail = eval_gen_spec(
                    src,
                    {"kind": "array", "elem": spec["elem"], "minLen": n, "maxLen": n},
                    top_level=False,
                )
                src.end_span(sp)
                return {"n": n, "items": tail}
            if bind_kind == "rangeFromFirst":
                lo = int(head)
                hi = eval_gen_spec(src, {"kind": "int", "min": lo, "max": lo + 100}, top_level=False)
                src.end_span(sp)
                return [lo, hi]
            raise ValueError(f"unknown flatMap bind: {bind_kind}")
        if kind == "recursive":
            max_depth = int(spec.get("maxDepth", 5))

            def run_depth(s: ChoiceSource, d: int) -> Any:
                if d >= max_depth:
                    return eval_gen_spec(s, spec["base"], top_level=False)
                return gen_frequency(
                    s,
                    [
                        (3, lambda s2: eval_gen_spec(s2, spec["base"], top_level=False)),
                        (
                            1,
                            lambda s2: {
                                "branch": [run_depth(s2, d + 1), run_depth(s2, d + 1)]
                            },
                        ),
                    ],
                )

            return run_depth(src, 0)
        raise ValueError(f"unknown generator kind: {kind}")
    finally:
        if top_level:
            # An aborted draw can leave inner spans open; close them innermost-first so the
            # Arg span stays the one on top when its turn comes.
            while len(src._open_spans) > 1:
                src.end_span(src._open_spans[-1][0])
            src.end_span(arg_sp)


def _eval_simple_filter(val: Any, pred: Dict[str, Any]) -> bool:
    op = pred["op"]
    if op == "modEq":
        return int(val) % int(pred["mod"]) == int(pred["rem"])
    if op == "nonEmpty":
        return len(val) > 0
    if op == "ne":
        return val != pred["value"]
    raise ValueError(f"unknown filter pred op: {op}")

"""Deterministic shrinking-challenge fixture generator (23 cases)."""

from __future__ import annotations
import json
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from .dsl import eval_failure_predicate
from .gen import encode_json_value
from .gen_collections import eval_gen_spec
from .prng import MASK64, SplitMix64, TAG_RUN_INDEX, derive_subseed
from .shrink import shrink_plain
from .tape import ChoiceSource, FilterRejected, OverrunAbort, PlainTape
from .token import encode_token


def run_plain_campaign_and_shrink(
    seed: int,
    gen_spec: Dict[str, Any],
    pred_spec: Dict[str, Any],
    max_runs: int = 200,
    max_shrink_trials: int = 1000,
) -> Tuple[Any, PlainTape, str, List[Any]]:
    def eval_tape(t: PlainTape) -> Tuple[Optional[Tuple[str, str, str]], PlainTape, Any]:
        src = ChoiceSource(replay_tape=t)
        try:
            v = eval_gen_spec(src, gen_spec, top_level=True)
        except (FilterRejected, OverrunAbort):
            return None, src.output, None
        orig = eval_failure_predicate(v, pred_spec)
        return orig, src.output, v

    found_tape: Optional[PlainTape] = None
    found_val: Any = None
    found_origin: Optional[Tuple[str, str, str]] = None
    found_run_seed = seed

    valid_runs = 0
    for attempt in range(max_runs * 10):
        if valid_runs >= max_runs:
            break
        r_seed = derive_subseed(seed, attempt, TAG_RUN_INDEX)
        src = ChoiceSource(rng=SplitMix64(r_seed), bias_enabled=True)
        try:
            val = eval_gen_spec(src, gen_spec, top_level=True)
        except (FilterRejected, OverrunAbort):
            continue
        orig = eval_failure_predicate(val, pred_spec)
        if orig is not None:
            found_tape = src.output
            found_val = val
            found_origin = orig
            found_run_seed = r_seed
            break
        valid_runs += 1

    assert found_tape is not None and found_origin is not None, f"failed to find bug within {max_runs} runs (pred={pred_spec})"

    # Confirmation replay (§6.5)
    c_orig, c_tape, c_val = eval_tape(found_tape)
    assert c_orig == found_origin, "confirmation replay diverged"

    res = shrink_plain(c_tape, c_val, found_origin, eval_tape, max_trials=max_shrink_trials)
    sec_vals: List[Any] = []
    for sec_orig, (sec_t, sec_v) in sorted(res.secondary.items()):
        s_res = shrink_plain(sec_t, sec_v, sec_orig, eval_tape, max_trials=max_shrink_trials // 4)
        sec_vals.append(encode_json_value(s_res.best_value, gen_kind=gen_spec["kind"]))

    tok = encode_token(found_run_seed, res.best_tape)
    return encode_json_value(res.best_value, gen_kind=gen_spec["kind"]), res.best_tape, tok, sec_vals


def build_shrinking_fixtures() -> Dict[str, object]:
    problems: List[Tuple[str, str, int, Dict[str, Any], Dict[str, Any], bool, Any]] = [
        (
            "shrink_01_reverse_list",
            "reverse(xs) == xs on array<int(0..50)> shrinks to [0, 1]",
            42,
            {"kind": "array", "elem": {"kind": "int", "min": 0, "max": 50}, "minLen": 0, "maxLen": 16},
            {"op": "reverseNotEqual"},
            True,
            [0, 1],
        ),
        (
            "shrink_02_pair_sum_1000",
            "a + b < 1000 on tuple(0..1000, 0..1000) redistributes mass to [0, 1000]",
            7,
            {"kind": "tuple", "items": [{"kind": "int", "min": 0, "max": 1000}, {"kind": "int", "min": 0, "max": 1000}]},
            {"op": "pairSumGe", "threshold": 1000},
            True,
            [0, 1000],
        ),
        (
            "shrink_03_coupled_equal_pair",
            "a != b || a < 10 shrinks coupled duplicates simultaneously to [10, 10]",
            19,
            {"kind": "tuple", "items": [{"kind": "int", "min": 0, "max": 30}, {"kind": "int", "min": 0, "max": 30}]},
            {"op": "coupledEqualGe", "threshold": 10},
            True,
            [10, 10],
        ),
        (
            "shrink_04_bounded_array_sum",
            "sum(xs) < 100 on array<int(0..50)> shrinks to [50, 50]",
            101,
            {"kind": "array", "elem": {"kind": "int", "min": 0, "max": 50}, "minLen": 0, "maxLen": 16},
            {"op": "arraySumGe", "threshold": 100},
            True,
            [50, 50],
        ),
        (
            "shrink_05_distinct_elements",
            "all elements unique on array<int(0..20)> shrinks to [0, 0]",
            11,
            {"kind": "array", "elem": {"kind": "int", "min": 0, "max": 20}, "minLen": 0, "maxLen": 12},
            {"op": "hasDuplicate"},
            True,
            [0, 0],
        ),
        (
            "shrink_06_unsorted_array",
            "is_sorted(xs) on array<int(0..50)> shrinks to [1, 0]",
            23,
            {"kind": "array", "elem": {"kind": "int", "min": 0, "max": 50}, "minLen": 0, "maxLen": 12},
            {"op": "notSorted"},
            True,
            [1, 0],
        ),
        (
            "shrink_07_nested_lists_len_3",
            "total elements < 3 in array<array<int(0..20)>> shrinks to [[0, 0, 0]]",
            55,
            {"kind": "array", "elem": {"kind": "array", "elem": {"kind": "int", "min": 0, "max": 20}, "minLen": 0, "maxLen": 8}, "minLen": 0, "maxLen": 8},
            {"op": "nestedTotalLenGe", "threshold": 3},
            True,
            [[0, 0, 0]],
        ),
        (
            "shrink_08_negative_int_threshold",
            "n > -42 on int(-1000..1000) shrinks toward 0 stopping at -42",
            88,
            {"kind": "int", "min": -1000, "max": 1000},
            {"op": "intLe", "threshold": -42},
            True,
            -42,
        ),
        (
            "shrink_09_custom_origin_100",
            "n > 50 on int(0..500, origin=100) shrinks upward toward origin=100 stopping at 50",
            91,
            {"kind": "int", "min": 0, "max": 500, "origin": 100},
            {"op": "intLe", "threshold": 50},
            True,
            50,
        ),
        (
            "shrink_10_unicode_non_ascii",
            "all ASCII on unicode string shrinks to single U+00A0 (simplest non-ASCII scalar)",
            5,
            {"kind": "string", "minLen": 0, "maxLen": 16, "charset": "unicode"},
            {"op": "unicodeNonAscii"},
            True,
            "\u00a0",
        ),
        (
            "shrink_11_unicode_astral",
            "BMP-only check on unicode string shrinks to single U+10000",
            12,
            {"kind": "string", "minLen": 0, "maxLen": 16, "charset": "unicode"},
            {"op": "unicodeAstral"},
            True,
            "\U00010000",
        ),
        (
            "shrink_12_unicode_percent_needle",
            "unicode string containing '%' (found via edge-bias) shrinks surrounding scalars to '%'",
            3,
            {"kind": "string", "minLen": 0, "maxLen": 20, "charset": "unicode"},
            {"op": "containsSubstring", "sub": "%"},
            True,
            "%",
        ),
        (
            "shrink_13_bytes_sum_300",
            "sum(bytes) < 300 shrinks and redistributes byte mass to [45, 255] ('2dff')",
            9,
            {"kind": "bytes", "minLen": 0, "maxLen": 20},
            {"op": "bytesSumGe", "threshold": 300},
            True,
            {"$bytes": "2dff"},
        ),
        (
            "shrink_14_float64_threshold",
            "x < 1.5 on float64(-1000..1000) binary-searches mantissa to exact 1.5",
            17,
            {"kind": "float64", "min": -1000.0, "max": 1000.0},
            {"op": "floatGe", "threshold": 1.5},
            True,
            {"$floatBits": "3ff8000000000000", "approx": 1.5},
        ),
        (
            "shrink_15_float64_nan",
            "non-NaN check on float64(allowNan=true) shrinks to canonical NaN",
            1,
            {"kind": "float64", "min": -100.0, "max": 100.0, "allowNan": True, "allowInfinity": True},
            {"op": "floatIsNan"},
            True,
            {"$float": "NaN"},
        ),
        (
            "shrink_16_record_fields",
            "record constraint shrinks active=True, count=10, tag='aa'",
            31,
            {"kind": "record", "fields": [
                {"name": "active", "gen": {"kind": "bool", "p": 0.5}},
                {"name": "count", "gen": {"kind": "int", "min": 0, "max": 200}},
                {"name": "tag", "gen": {"kind": "string", "minLen": 0, "maxLen": 10, "charset": "alphanumeric"}},
            ]},
            {"op": "recordConstraint", "minCount": 10, "minTagLen": 2},
            True,
            {"active": True, "count": 10, "tag": "aa"},
        ),
        (
            "shrink_17_dependent_flatmap",
            "dependent [lo, hi] with lo >= 5 and hi - lo >= 10 shrinks cleanly to [5, 15]",
            64,
            {"kind": "flatMap", "gen": {"kind": "int", "min": 0, "max": 50}, "bind": "rangeFromFirst"},
            {"op": "flatMapDiffGe", "minLo": 5, "threshold": 10},
            True,
            [5, 15],
        ),
        (
            "shrink_18_recursive_tree_sum",
            "recursive tree leaf sum >= 10 on leaves 0..9 shrinks to binary branch [1, 9]",
            14,
            {"kind": "recursive", "maxDepth": 3, "base": {"kind": "int", "min": 0, "max": 9}},
            {"op": "treeLeavesSumGe", "threshold": 10},
            True,
            {"branch": [1, 9]},
        ),
        (
            "shrink_19_multi_bug_harvesting",
            "shrinking primary bug (n <= -50) tests positive mirror +50, harvesting and shrinking secondary bug (n >= 10 -> 10)",
            4,
            {"kind": "int", "min": -100, "max": 100},
            {"op": "multiBug", "branches": [
                {"op": "intLe", "threshold": -50, "property": "P_NEG", "operator": "neg", "verdict": "assertionFailed"},
                {"op": "intGe", "threshold": 10, "property": "P_POS", "operator": "pos", "verdict": "assertionFailed"},
            ]},
            True,
            -50,
        ),
        (
            "shrink_20_u64_full_width_borrow",
            "Pass 6.3 lexicographic borrow across full-width uint64 (width == 0) shrinks [4, 1] via [0, u64::MAX] to [0, 500]",
            30,
            {
                "kind": "tuple",
                "items": [
                    {"kind": "int", "min": 0, "max": 5},
                    {"kind": "uint64", "min": "0", "max": str(MASK64)},
                ],
            },
            {"op": "firstGeOrSecondGe", "minFirst": 1, "minSecond": 500},
            True,
            [0, 500],
        ),
        (
            "shrink_21_multi_bug_lex_order",
            "Multiple secondary bugs discovered out of order (P_Z=40, P_M=60, P_A=70) emit in lexicographic FailureOrigin order [70, 60, 40]",
            1,
            {"kind": "int", "min": 0, "max": 100},
            {"op": "multiBug", "branches": [
                {"op": "intGe", "threshold": 80, "property": "P_PRI", "operator": "pri", "verdict": "assertionFailed"},
                {"op": "intEq", "value": 40, "property": "P_Z", "operator": "z", "verdict": "assertionFailed"},
                {"op": "intEq", "value": 60, "property": "P_M", "operator": "m", "verdict": "assertionFailed"},
                {"op": "intEq", "value": 70, "property": "P_A", "operator": "a", "verdict": "assertionFailed"},
            ]},
            True,
            80,
        ),
        (
            "shrink_22_full_collection_delete",
            "Pass 3 deletes elements of a full (max_len) array of records followed by another field, appending the terminator coin, shrinking to one item",
            1,
            {"kind": "record", "fields": [
                {"name": "items", "gen": {"kind": "array", "minLen": 0, "maxLen": 3, "elem": {"kind": "record", "fields": [
                    {"name": "kind", "gen": {"kind": "int", "min": 0, "max": 9}},
                    {"name": "xs", "gen": {"kind": "array", "elem": {"kind": "int", "min": 0, "max": 20}, "minLen": 0, "maxLen": 3}},
                ]}}},
                {"name": "n", "gen": {"kind": "int", "min": 0, "max": 20}},
            ]},
            {"op": "deepIntSumGe", "threshold": 30},
            True,
            {"items": [{"kind": 0, "xs": [10]}], "n": 20},
        ),
        (
            "shrink_23_constant_from_toward_first",
            "constantFrom shrinks toward its first value: the first listed value containing 'e' is 'delete'",
            2,
            {"kind": "constantFrom", "values": ["add", "delete", "update", "remove"]},
            {"op": "containsSubstring", "sub": "e"},
            True,
            "delete",
        ),
        (
            "shrink_24_int128_negative_toward_origin",
            "n <= -5 on int128(-2^70..2^70) shrinks a negative value up to -5, not down to -2^64",
            1,
            {"kind": "int128", "min": str(-(1 << 70)), "max": str(1 << 70)},
            {"op": "intLe", "threshold": -5},
            True,
            {"$int": "-5"},
        ),
        (
            "shrink_25_long_fixed_array",
            "A fixed-length array of 100 is still minimized: deleting its mandatory elements waits until after the other passes",
            1,
            {"kind": "array", "minLen": 100, "maxLen": 100, "elem": {"kind": "int", "min": 0, "max": 9}},
            {"op": "arraySumGe", "threshold": 30},
            True,
            [0] * 96 + [3, 9, 9, 9],
        ),
    ]

    cases: List[Dict[str, Any]] = []
    for cid, desc, seed, gspec, pspec, req_tape, exp_min in problems:
        got_min, min_tape, tok, sec_vals = run_plain_campaign_and_shrink(
            seed, gspec, pspec, max_runs=400, max_shrink_trials=1000
        )
        assert got_min == exp_min, f"{cid}: expected minimal value {exp_min}, got {got_min}"
        entry: Dict[str, Any] = {
            "id": cid,
            "description": desc,
            "seed": str(seed),
            "maxRuns": 400,
            "maxShrinkTrials": 1000,
            "generator": gspec,
            "failurePredicate": pspec,
            "requireExactTape": req_tape,
            "expectedMinimalValue": got_min,
            "expectedMinimalTape": min_tape.to_json(),
            "expectedMinimalToken": tok,
        }
        if gspec.get("kind") in ("int128", "uint128"):
            entry["requires"] = ["int128"]
        if sec_vals:
            entry["expectedSecondaryMinimalValues"] = sec_vals
        cases.append(entry)

    return {"family": "shrinking", "version": 1, "cases": cases}


def write_shrink_fixtures(out_dir: Path) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = build_shrinking_fixtures()
    (out_dir / "challenges.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return len(payload["cases"])  # type: ignore[arg-type]


if __name__ == "__main__":
    target = Path(__file__).resolve().parents[1] / "fixtures" / "shrinking"
    n = write_shrink_fixtures(target)
    print(f"Generated {n} shrinking cases in {target}/challenges.json")

"""Deterministic generator fixture builder (>= 350 cases across all core generators)."""

from __future__ import annotations
import json
from pathlib import Path
from typing import Any, Dict, List
from .gen import encode_json_value
from .gen_collections import eval_gen_spec
from .prng import MASK64, SplitMix64
from .tape import ChoiceAtom, ChoiceSource, FilterRejected, PlainTape

SPECS: List[tuple[str, Dict[str, Any]]] = [
    ("const_42", {"kind": "constant", "value": 42}),
    ("bool_half", {"kind": "bool", "p": 0.5}),
    ("bool_zero", {"kind": "bool", "p": 0.0}),
    ("bool_one", {"kind": "bool", "p": 1.0}),
    ("bool_skew", {"kind": "bool", "p": 0.15}),
    ("int_small_sym", {"kind": "int", "min": -50, "max": 50}),
    ("int_pos_origin", {"kind": "int", "min": 10, "max": 500, "origin": 100}),
    ("int_neg_only", {"kind": "int", "min": -1000, "max": -10}),
    ("int_singleton", {"kind": "int", "min": 7, "max": 7}),
    ("int64_full", {"kind": "int64", "min": str(-(1 << 63)), "max": str((1 << 63) - 1)}),
    ("uint64_full", {"kind": "uint64", "min": "0", "max": str(MASK64)}),
    ("uint64_high", {"kind": "uint64", "min": str((1 << 63) - 5), "max": str(MASK64)}),
    ("f64_default", {"kind": "float64", "min": -1000.0, "max": 1000.0}),
    ("f64_unit", {"kind": "float64", "min": 0.0, "max": 1.0, "allowNegZero": False}),
    ("f64_neg_only", {"kind": "float64", "min": -100.5, "max": -0.25}),
    ("f64_specials", {"kind": "float64", "min": -1e10, "max": 1e10, "allowNan": True, "allowInfinity": True, "allowNegZero": True}),
    ("bytes_short", {"kind": "bytes", "minLen": 0, "maxLen": 12}),
    ("bytes_nonempty", {"kind": "bytes", "minLen": 2, "maxLen": 8}),
    ("str_alnum", {"kind": "string", "minLen": 0, "maxLen": 16, "charset": "alphanumeric"}),
    ("str_printable", {"kind": "string", "minLen": 1, "maxLen": 12, "charset": "ascii_printable"}),
    ("str_ascii", {"kind": "string", "minLen": 0, "maxLen": 12, "charset": "ascii"}),
    ("str_unicode", {"kind": "string", "minLen": 0, "maxLen": 16, "charset": "unicode"}),
    ("arr_int", {"kind": "array", "elem": {"kind": "int", "min": -20, "max": 20}, "minLen": 0, "maxLen": 10}),
    ("arr_min2", {"kind": "array", "elem": {"kind": "string", "minLen": 0, "maxLen": 4, "charset": "alphanumeric"}, "minLen": 2, "maxLen": 6}),
    ("set_small", {"kind": "set", "elem": {"kind": "int", "min": 0, "max": 30}, "minLen": 0, "maxLen": 8}),
    ("set_impossible", {"kind": "set", "elem": {"kind": "int", "min": 0, "max": 1}, "minLen": 3, "maxLen": 4}),
    ("tuple_mixed", {"kind": "tuple", "items": [{"kind": "bool", "p": 0.5}, {"kind": "int", "min": -10, "max": 10}, {"kind": "string", "minLen": 0, "maxLen": 6, "charset": "unicode"}]}),
    ("record_user", {"kind": "record", "fields": [{"name": "active", "gen": {"kind": "bool", "p": 0.7}}, {"name": "count", "gen": {"kind": "int", "min": 0, "max": 100}}, {"name": "tag", "gen": {"kind": "string", "minLen": 1, "maxLen": 8, "charset": "alphanumeric"}}]}),
    ("oneof_prim", {"kind": "oneOf", "options": [{"kind": "constant", "value": None}, {"kind": "int", "min": 0, "max": 50}, {"kind": "string", "minLen": 0, "maxLen": 5, "charset": "ascii"}]}),
    ("constant_from_kinds", {"kind": "constantFrom", "values": ["add", "delete", "update", None, 7]}),
    ("freq_weighted", {"kind": "frequency", "options": [{"weight": 5, "gen": {"kind": "int", "min": 0, "max": 10}}, {"weight": 1, "gen": {"kind": "int", "min": 1000, "max": 2000}}]}),
    ("filter_even", {"kind": "filter", "gen": {"kind": "int", "min": -20, "max": 20}, "pred": {"op": "modEq", "mod": 2, "rem": 0}, "maxTries": 16}),
    ("flatmap_len", {"kind": "flatMap", "gen": {"kind": "int", "min": 0, "max": 5}, "bind": "repeatLen", "elem": {"kind": "int", "min": 10, "max": 20}}),
    ("flatmap_range", {"kind": "flatMap", "gen": {"kind": "int", "min": 0, "max": 50}, "bind": "rangeFromFirst"}),
    ("recursive_tree", {"kind": "recursive", "maxDepth": 3, "base": {"kind": "int", "min": 0, "max": 9}}),
]


def build_generator_fixtures() -> Dict[str, object]:
    cases: List[Dict[str, object]] = []
    seeds = [0, 1, 2, 3, 7, 15, 42, 99, 256, 1337]

    # 1. Seeded runs across all 34 generator specs * 10 seeds (alternating bias True / False) = 340 cases
    for name, spec in SPECS:
        for s_idx, seed in enumerate(seeds):
            bias = (s_idx % 2 == 0)  # 5 biased + 5 unbiased per generator!
            src = ChoiceSource(rng=SplitMix64(seed), bias_enabled=bias)
            cid = f"gen_{name}_s{seed}_{'biased' if bias else 'unbiased'}"
            try:
                val = eval_gen_spec(src, spec, top_level=True)
                enc_val = encode_json_value(val, gen_kind=spec["kind"])
                tape_json = src.output.to_json()

                # Self-check: replaying src.output MUST yield bit-identical value and identical output tape!
                replay_src = ChoiceSource(replay_tape=src.output)
                replayed_val = eval_gen_spec(replay_src, spec, top_level=True)
                assert encode_json_value(replayed_val, gen_kind=spec["kind"]) == enc_val, f"replay value mismatch on {cid}"
                assert replay_src.output.to_json() == tape_json, f"replay tape mismatch on {cid}"

                cases.append({
                    "id": cid,
                    "mode": "seed",
                    "seed": str(seed),
                    "bias": bias,
                    "generator": spec,
                    "expectedStatus": "ok",
                    "expectedValue": enc_val,
                    "expectedTape": tape_json,
                })
            except FilterRejected:
                cases.append({
                    "id": cid,
                    "mode": "seed",
                    "seed": str(seed),
                    "bias": bias,
                    "generator": spec,
                    "expectedStatus": "rejected",
                })

    # 2. Explicit tape replay cases: empty-tape over-run defaults (shrinks to minimal value!),
    # under-run truncation, and domain-clamping across dependent flatMap (24 cases)
    for name, spec in SPECS[:20]:
        if name == "set_impossible":
            continue
        empty_tape = PlainTape(atoms=[], spans=[])
        rsrc = ChoiceSource(replay_tape=empty_tape)
        val = eval_gen_spec(rsrc, spec, top_level=True)
        cases.append({
            "id": f"gen_tape_overrun_zero_{name}",
            "mode": "tape",
            "inputTape": empty_tape.to_json(),
            "generator": spec,
            "expectedStatus": "ok",
            "expectedValue": encode_json_value(val, gen_kind=spec["kind"]),
            "expectedTape": rsrc.output.to_json(),
        })

    # Under-run & width-clamping tape case on flatmap_range:
    clamped_input = PlainTape(
        atoms=[
            ChoiceAtom(value=40, width=51, shrink_toward=0),
            ChoiceAtom(value=999, width=2000, shrink_toward=0),  # wider than 101 -> clamped!
            ChoiceAtom(value=5, width=10, shrink_toward=0),      # trailing atom -> discarded!
        ],
        spans=[],
    )
    csrc = ChoiceSource(replay_tape=clamped_input)
    cval = eval_gen_spec(csrc, {"kind": "flatMap", "gen": {"kind": "int", "min": 0, "max": 50}, "bind": "rangeFromFirst"}, top_level=True)
    cases.append({
        "id": "gen_tape_clamp_and_underrun_flatmap",
        "mode": "tape",
        "inputTape": clamped_input.to_json(),
        "generator": {"kind": "flatMap", "gen": {"kind": "int", "min": 0, "max": 50}, "bind": "rangeFromFirst"},
        "expectedStatus": "ok",
        "expectedValue": encode_json_value(cval),
        "expectedTape": csrc.output.to_json(),
    })

    # 3. M1.5 spec-ambiguity regression fixtures (D5 -0.0 bounds, D6 empty-edge charset, D7 omitted recursive maxDepth=5, D8 nested $int scope)
    m15_specs: List[tuple[str, Dict[str, Any]]] = [
        ("recursive_default_depth", {"kind": "recursive", "base": {"kind": "int", "min": 0, "max": 9}}),
        ("f64_neg_zero_min", {"kind": "float64", "min": {"$float": "-0.0"}, "max": 1.0, "allowNegZero": True}),
        ("f64_neg_zero_max", {"kind": "float64", "min": -1.0, "max": {"$float": "-0.0"}, "allowNegZero": True}),
        ("f64_neg_zero_both_no_neg", {"kind": "float64", "min": {"$float": "-0.0"}, "max": {"$float": "-0.0"}, "allowNegZero": False}),
        (
            "tuple_alnum_empty_edges",
            {
                "kind": "tuple",
                "items": [
                    {"kind": "string", "minLen": 4, "maxLen": 4, "charset": "alphanumeric"},
                    {"kind": "int", "min": 0, "max": 1_000_000},
                ],
            },
        ),
        (
            "tuple_nested_int64_safe",
            {
                "kind": "tuple",
                "items": [
                    {"kind": "int64", "min": "-10", "max": "10"},
                    {"kind": "uint64", "min": "0", "max": "10"},
                ],
            },
        ),
        (
            "tuple_nested_int64_wide",
            {
                "kind": "tuple",
                "items": [
                    {"kind": "int64", "min": str(-(1 << 63)), "max": str(-(1 << 53))},
                    {"kind": "uint64", "min": str(1 << 53), "max": str(MASK64)},
                ],
            },
        ),
    ]
    for name, spec in m15_specs:
        for s_idx, seed in enumerate(seeds):
            bias = (s_idx % 2 == 0)
            src = ChoiceSource(rng=SplitMix64(seed), bias_enabled=bias)
            cid = f"gen_{name}_s{seed}_{'biased' if bias else 'unbiased'}"
            val = eval_gen_spec(src, spec, top_level=True)
            enc_val = encode_json_value(val, gen_kind=spec["kind"])
            tape_json = src.output.to_json()

            replay_src = ChoiceSource(replay_tape=src.output)
            replayed_val = eval_gen_spec(replay_src, spec, top_level=True)
            assert encode_json_value(replayed_val, gen_kind=spec["kind"]) == enc_val, f"replay value mismatch on {cid}"
            assert replay_src.output.to_json() == tape_json, f"replay tape mismatch on {cid}"

            cases.append({
                "id": cid,
                "mode": "seed",
                "seed": str(seed),
                "bias": bias,
                "generator": spec,
                "expectedStatus": "ok",
                "expectedValue": enc_val,
                "expectedTape": tape_json,
            })

        empty_tape = PlainTape(atoms=[], spans=[])
        rsrc = ChoiceSource(replay_tape=empty_tape)
        rval = eval_gen_spec(rsrc, spec, top_level=True)
        cases.append({
            "id": f"gen_tape_overrun_zero_{name}",
            "mode": "tape",
            "inputTape": empty_tape.to_json(),
            "generator": spec,
            "expectedStatus": "ok",
            "expectedValue": encode_json_value(rval, gen_kind=spec["kind"]),
            "expectedTape": rsrc.output.to_json(),
        })

    # Per-generator edge bias (§4.7 edges) and labels (§4.7 label, read back through the test-only withLabels node)
    int_50 = {"kind": "int", "min": -50, "max": 50}
    int_1000 = {"kind": "int", "min": 0, "max": 1000}
    uni_str = {"kind": "string", "minLen": 0, "maxLen": 16, "charset": "unicode"}
    edge_label_specs: List[tuple[str, Dict[str, Any]]] = [
        ("edges_off_int", {"kind": "edges", "enabled": False, "gen": int_50}),
        ("edges_on_int", {"kind": "edges", "enabled": True, "gen": int_50}),
        ("edges_off_string", {"kind": "edges", "enabled": False, "gen": uni_str}),
        ("edges_off_array", {"kind": "edges", "enabled": False, "gen": {"kind": "array", "elem": {"kind": "int", "min": -20, "max": 20}, "minLen": 0, "maxLen": 10}}),
        ("edges_off_float_specials", {"kind": "edges", "enabled": False, "gen": {"kind": "float64", "min": -1e10, "max": 1e10, "allowNan": True, "allowInfinity": True, "allowNegZero": True}}),
        ("edges_mixed_tuple", {"kind": "tuple", "items": [
            {"kind": "edges", "enabled": False, "gen": int_1000},
            int_1000,
            {"kind": "edges", "enabled": False, "gen": {"kind": "tuple", "items": [int_1000, {"kind": "edges", "enabled": True, "gen": uni_str}]}},
            int_1000,
        ]}),
        ("label_one_of", {"kind": "withLabels", "gen": {"kind": "oneOf", "options": [
            {"kind": "label", "name": "small", "gen": {"kind": "int", "min": 0, "max": 9}},
            {"kind": "label", "name": "big", "gen": {"kind": "int", "min": 1000, "max": 2000}},
        ]}}),
        ("label_nested_array", {"kind": "withLabels", "gen": {"kind": "label", "name": "list", "gen": {"kind": "array", "minLen": 0, "maxLen": 4, "elem": {"kind": "frequency", "options": [
            {"weight": 3, "gen": {"kind": "label", "name": "read", "gen": {"kind": "constant", "value": "read"}}},
            {"weight": 1, "gen": {"kind": "label", "name": "shell", "gen": {"kind": "string", "minLen": 1, "maxLen": 3, "charset": "alphanumeric"}}},
        ]}}}}),
        ("label_filter_discards_rejected", {"kind": "withLabels", "gen": {"kind": "filter", "maxTries": 16, "pred": {"op": "modEq", "mod": 3, "rem": 0}, "gen": {"kind": "oneOf", "options": [
            {"kind": "label", "name": "low", "gen": {"kind": "int", "min": 0, "max": 9}},
            {"kind": "label", "name": "high", "gen": {"kind": "int", "min": 10, "max": 99}},
        ]}}}),
        ("label_set_discards_duplicates", {"kind": "withLabels", "gen": {"kind": "set", "minLen": 0, "maxLen": 8, "elem": {"kind": "oneOf", "options": [
            {"kind": "label", "name": "a", "gen": {"kind": "int", "min": 0, "max": 2}},
            {"kind": "label", "name": "b", "gen": {"kind": "int", "min": 0, "max": 2}},
        ]}}}),
        ("label_set_min_len_discards_duplicates", {"kind": "withLabels", "gen": {"kind": "set", "minLen": 2, "maxLen": 3, "elem": {"kind": "oneOf", "options": [
            {"kind": "label", "name": "a", "gen": {"kind": "int", "min": 0, "max": 2}},
            {"kind": "label", "name": "b", "gen": {"kind": "int", "min": 0, "max": 2}},
        ]}}}),
    ]
    for name, spec in edge_label_specs:
        for s_idx, seed in enumerate(seeds):
            bias = (s_idx % 2 == 0)
            src = ChoiceSource(rng=SplitMix64(seed), bias_enabled=bias)
            cid = f"gen_{name}_s{seed}_{'biased' if bias else 'unbiased'}"
            try:
                val = eval_gen_spec(src, spec, top_level=True)
            except FilterRejected:
                cases.append({"id": cid, "mode": "seed", "seed": str(seed), "bias": bias, "generator": spec, "expectedStatus": "rejected"})
                continue
            if name.startswith("label_set_"):
                # One label per surviving element: rejected duplicates take theirs with them.
                assert len(val["labels"]) == len(val["value"]), f"duplicate labels leaked on {cid}"
            enc_val = encode_json_value(val, gen_kind=spec["kind"])
            tape_json = src.output.to_json()
            replay_src = ChoiceSource(replay_tape=src.output)
            replayed_val = eval_gen_spec(replay_src, spec, top_level=True)
            assert encode_json_value(replayed_val, gen_kind=spec["kind"]) == enc_val, f"replay value mismatch on {cid}"
            assert replay_src.output.to_json() == tape_json, f"replay tape mismatch on {cid}"
            cases.append({
                "id": cid,
                "mode": "seed",
                "seed": str(seed),
                "bias": bias,
                "generator": spec,
                "expectedStatus": "ok",
                "expectedValue": enc_val,
                "expectedTape": tape_json,
            })
    # edges(false) must draw exactly like an unbiased source, and edges(true) like a biased one
    for seed in seeds:
        for enabled in (False, True):
            a = ChoiceSource(rng=SplitMix64(seed), bias_enabled=not enabled)
            b = ChoiceSource(rng=SplitMix64(seed), bias_enabled=enabled)
            va = eval_gen_spec(a, {"kind": "edges", "enabled": enabled, "gen": uni_str}, top_level=True)
            vb = eval_gen_spec(b, uni_str, top_level=True)
            assert va == vb and a.output.to_json() == b.output.to_json(), f"edges({enabled}) drift on seed {seed}"

    # 128-bit integer ranges (§4.3): wide spans, the partial top bucket, the origin shapes that
    # used to panic (lo_z > lo_max), and the over-drawing top-bucket distribution.
    wide_specs: List[tuple[str, Dict[str, Any]]] = [
        ("int128_wide_symmetric", {"kind": "int128", "min": str(-(1 << 100)), "max": str(1 << 100)}),
        ("int128_wide_negative", {"kind": "int128", "min": str(-(1 << 70)), "max": "0"}),
        ("int128_wide_positive", {"kind": "int128", "min": "0", "max": str(1 << 70)}),
        ("int128_span_2_64", {"kind": "int128", "min": str(-(1 << 63)), "max": str(1 << 63)}),
        ("int128_top_bucket_origin_above_lo_max", {"kind": "int128", "min": str(-(1 << 64)), "max": "0", "origin": "-1"}),
        # A range whose top bucket is reachable: lo_z (2^64 - 1) is above lo_max (2^64 - 100),
        # so a hi = 1 draw picks the bucket that panicked before the per-bucket shrink target.
        ("int128_top_bucket_lo_above_lo_max", {"kind": "int128", "min": "0", "max": str((1 << 65) - 100), "origin": str((1 << 64) - 1)}),
        ("uint128_top_bucket_partial", {"kind": "uint128", "min": "0", "max": str(1 << 64)}),
        ("uint128_top_bucket_origin_above_lo_max", {"kind": "uint128", "min": "0", "max": str(1 << 64), "origin": "1"}),
        ("uint128_top_bucket_lo_above_lo_max", {"kind": "uint128", "min": "0", "max": str((1 << 65) - 100), "origin": str((1 << 64) - 1)}),
        ("uint128_wide_full", {"kind": "uint128", "min": "0", "max": str((1 << 128) - 1)}),
        ("uint128_wide_high_narrow", {"kind": "uint128", "min": str((1 << 127) - 5), "max": str((1 << 127) + 5)}),
    ]
    top_bucket_hits = {
        "int128_top_bucket_lo_above_lo_max": 0,
        "uint128_top_bucket_lo_above_lo_max": 0,
    }
    for name, spec in wide_specs:
        for s_idx, seed in enumerate(seeds):
            bias = s_idx % 2 == 0
            src = ChoiceSource(rng=SplitMix64(seed), bias_enabled=bias)
            cid = f"gen_{name}_s{seed}_{'biased' if bias else 'unbiased'}"
            val = eval_gen_spec(src, spec, top_level=True)
            if name in top_bucket_hits and (int(val) >> 64) == 1:
                top_bucket_hits[name] += 1
            enc_val = encode_json_value(val, gen_kind=spec["kind"])
            tape_json = src.output.to_json()
            replay_src = ChoiceSource(replay_tape=src.output)
            replayed_val = eval_gen_spec(replay_src, spec, top_level=True)
            assert encode_json_value(replayed_val, gen_kind=spec["kind"]) == enc_val, f"replay value mismatch on {cid}"
            assert replay_src.output.to_json() == tape_json, f"replay tape mismatch on {cid}"
            cases.append({
                "id": cid,
                "mode": "seed",
                "seed": str(seed),
                "bias": bias,
                "generator": spec,
                "requires": ["int128"],
                "expectedStatus": "ok",
                "expectedValue": enc_val,
                "expectedTape": tape_json,
            })
    for name, hits in top_bucket_hits.items():
        assert hits >= 3, f"{name} drew the reachable top bucket only {hits} times in {len(seeds)} seeds"

    # 128-bit values from an explicit tape, including the reachable top bucket (hi = hi_max = 1
    # on [0, 2^64]) that the seeded vectors above must also draw.
    for kind in ("int128", "uint128"):
        spec = {"kind": kind, "min": "0", "max": str(1 << 64)}
        tape = PlainTape(atoms=[ChoiceAtom(1, 2, 0), ChoiceAtom(0, 1, 0)], spans=[])
        src = ChoiceSource(replay_tape=tape)
        val = eval_gen_spec(src, spec, top_level=True)
        assert val == 1 << 64, f"{kind} top-bucket tape drew {val}"
        cases.append({
            "id": f"gen_tape_top_bucket_hi_max_{kind}",
            "mode": "tape",
            "inputTape": tape.to_json(),
            "generator": spec,
            "requires": ["int128"],
            "expectedStatus": "ok",
            "expectedValue": encode_json_value(val, gen_kind=kind),
            "expectedTape": src.output.to_json(),
        })

    # NonZero integers (§4.3): unsigned draws 1..=MAX; signed draws both signs.
    nonzero_kinds = [
        "nonZeroU8", "nonZeroU16", "nonZeroU32", "nonZeroU64", "nonZeroU128",
        "nonZeroI8", "nonZeroI16", "nonZeroI32", "nonZeroI64", "nonZeroI128",
    ]
    signed_seen: Dict[str, List[int]] = {}
    for kind in nonzero_kinds:
        spec = {"kind": kind}
        for s_idx, seed in enumerate(seeds[:6]):
            bias = s_idx % 2 == 0
            src = ChoiceSource(rng=SplitMix64(seed), bias_enabled=bias)
            cid = f"gen_{kind.lower()}_s{seed}_{'biased' if bias else 'unbiased'}"
            val = eval_gen_spec(src, spec, top_level=True)
            assert val != 0, f"{cid} drew zero"
            if kind.startswith("nonZeroI"):
                signed_seen.setdefault(kind, []).append(int(val))
            enc_val = encode_json_value(val, gen_kind=kind)
            tape_json = src.output.to_json()
            replay_src = ChoiceSource(replay_tape=src.output)
            replayed_val = eval_gen_spec(replay_src, spec, top_level=True)
            assert encode_json_value(replayed_val, gen_kind=kind) == enc_val, f"replay value mismatch on {cid}"
            assert replay_src.output.to_json() == tape_json, f"replay tape mismatch on {cid}"
            cases.append({
                "id": cid,
                "mode": "seed",
                "seed": str(seed),
                "bias": bias,
                "generator": spec,
                "requires": ["nonzero"],
                "expectedStatus": "ok",
                "expectedValue": enc_val,
                "expectedTape": tape_json,
            })
    for kind, values in signed_seen.items():
        assert any(v < 0 for v in values), f"{kind} never drew a negative value"

    # float32 (§4.4), including ranges of tiny negatives with allowNegZero false: narrowing a
    # binary64 draw to binary32 must not turn them into -0.0.
    f32_specs: List[tuple[str, Dict[str, Any]]] = [
        ("f32_tiny_neg_no_neg_zero", {"kind": "float32", "min": -1e-44, "max": {"$float": "-0.0"}, "allowNegZero": False}),
        ("f32_tiny_neg_symmetric", {"kind": "float32", "min": -1e-44, "max": 1e-44, "allowNegZero": False}),
        ("f32_subnormal_span", {"kind": "float32", "min": -1e-38, "max": 1e-38, "allowNegZero": False}),
        ("f32_unit_no_neg_zero", {"kind": "float32", "min": 0.0, "max": 1.0, "allowNegZero": False}),
        ("f32_specials_no_neg_zero", {"kind": "float32", "min": -1e10, "max": 1e10, "allowNan": True, "allowInfinity": True, "allowNegZero": False}),
    ]
    tiny_negative_seen = 0
    for name, spec in f32_specs:
        for s_idx, seed in enumerate(seeds):
            bias = s_idx % 2 == 0
            src = ChoiceSource(rng=SplitMix64(seed), bias_enabled=bias)
            cid = f"gen_{name}_s{seed}_{'biased' if bias else 'unbiased'}"
            val = eval_gen_spec(src, spec, top_level=True)
            if spec["kind"] == "float32" and isinstance(val, float) and val < 0.0:
                tiny_negative_seen += 1
            enc_val = encode_json_value(val, gen_kind=spec["kind"])
            tape_json = src.output.to_json()
            replay_src = ChoiceSource(replay_tape=src.output)
            replayed_val = eval_gen_spec(replay_src, spec, top_level=True)
            assert encode_json_value(replayed_val, gen_kind=spec["kind"]) == enc_val, f"replay value mismatch on {cid}"
            assert replay_src.output.to_json() == tape_json, f"replay tape mismatch on {cid}"
            cases.append({
                "id": cid,
                "mode": "seed",
                "seed": str(seed),
                "bias": bias,
                "generator": spec,
                "requires": ["float32"],
                "expectedStatus": "ok",
                "expectedValue": enc_val,
                "expectedTape": tape_json,
            })
    assert tiny_negative_seen > 0, "float32 vectors never drew a negative value"

    # Verify empty-edge charset invariant on identical seed (biased vs unbiased 4-char alphanumeric prefix must match)
    alnum_spec = m15_specs[4][1]
    for check_seed in (0, 7):
        s_b = ChoiceSource(rng=SplitMix64(check_seed), bias_enabled=True)
        s_u = ChoiceSource(rng=SplitMix64(check_seed), bias_enabled=False)
        vb = eval_gen_spec(s_b, alnum_spec, top_level=True)
        vu = eval_gen_spec(s_u, alnum_spec, top_level=True)
        assert vb[0] == vu[0], f"alphanumeric drew bias coins on seed {check_seed}: {vb[0]} vs {vu[0]}"

    return {"family": "generators", "version": 1, "cases": cases}


def write_generator_fixtures(out_dir: Path) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = build_generator_fixtures()
    (out_dir / "core.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return len(payload["cases"])  # type: ignore[arg-type]


if __name__ == "__main__":
    target = Path(__file__).resolve().parents[1] / "fixtures" / "generators"
    n = write_generator_fixtures(target)
    print(f"Generated {n} generator cases in {target}/core.json")

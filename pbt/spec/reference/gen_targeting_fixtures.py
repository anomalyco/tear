"""Deterministic guided targeting fixture generator (11 cases covering §5.4 & D1–D4)."""

from __future__ import annotations
import json
from pathlib import Path
from typing import Any, Dict, List

from .prng import TAG_TARGET, derive_subseed
from .targeting import run_targeting_case
from .token import decode_token


def build_targeting_fixtures() -> Dict[str, object]:
    raw_specs: List[Dict[str, Any]] = [
        {
            "id": "target_01_unimodal_climb",
            "description": "Single-label negAbsDiff(777) hill-climbs int(0..1000) deterministically",
            "seed": "25",
            "maxRuns": 15,
            "targetSteps": 20,
            "generator": {"kind": "int", "min": 0, "max": 1000},
            "targets": [{"label": "near-777", "fn": {"op": "negAbsDiff", "target": 777}}],
        },
        {
            "id": "target_02_boundary_clamping",
            "description": "Perturbation deltas [+1,-1,+2,-2,+8,-8] clamp to [0, max_val] without wrapping",
            "seed": "3",
            "maxRuns": 6,
            "targetSteps": 16,
            "generator": {"kind": "int", "min": 0, "max": 10},
            "targets": [{"label": "max-int", "fn": {"op": "intVal"}}],
        },
        {
            "id": "target_03_multi_label_lex_order",
            "description": "Multiple labels registered as ['zeta', 'alpha'] round-robin in UTF-8 lexicographic order",
            "seed": "19",
            "maxRuns": 10,
            "targetSteps": 12,
            "generator": {
                "kind": "tuple",
                "items": [
                    {"kind": "int", "min": 0, "max": 200},
                    {"kind": "int", "min": 0, "max": 200},
                ],
            },
            "targets": [
                {"label": "zeta", "fn": {"op": "tupleElem", "index": 0}},
                {"label": "alpha", "fn": {"op": "tupleElem", "index": 1}},
            ],
        },
        {
            "id": "target_04_same_label_trial_max",
            "description": "Multiple target() calls for the same label in one trial retain the trial maximum",
            "seed": "33",
            "maxRuns": 10,
            "targetSteps": 12,
            "generator": {
                "kind": "tuple",
                "items": [
                    {"kind": "int", "min": 0, "max": 100},
                    {"kind": "int", "min": 0, "max": 100},
                ],
            },
            "targets": [
                {"label": "peak", "fn": {"op": "tupleElem", "index": 0}},
                {"label": "peak", "fn": {"op": "tupleElem", "index": 1}},
            ],
        },
        {
            "id": "target_05_tie_break_shortlex",
            "description": "Equal target scores tie-break in favor of the shortlex-simpler effective PlainTape",
            "seed": "41",
            "maxRuns": 10,
            "targetSteps": 12,
            "generator": {
                "kind": "array",
                "elem": {"kind": "int", "min": 0, "max": 20},
                "minLen": 0,
                "maxLen": 6,
            },
            "targets": [{"label": "flat", "fn": {"op": "constantScore", "value": 1.0}}],
        },
        {
            "id": "target_06_string_overrun_fallback",
            "description": "Flipping string continuation coin 0 -> 1 draws over-run atoms from fallback_rng = mut_rng",
            "seed": "8",
            "maxRuns": 8,
            "targetSteps": 16,
            "generator": {"kind": "string", "minLen": 0, "maxLen": 16, "charset": "alphanumeric"},
            "targets": [{"label": "len", "fn": {"op": "stringScalarLen"}}],
        },
        {
            "id": "target_07_unmutable_singleton_skipped",
            "description": "Base tape with zero width != 1 atoms skips Phase 4 mutation step cleanly",
            "seed": "5",
            "maxRuns": 4,
            "targetSteps": 4,
            "generator": {"kind": "int", "min": 7, "max": 7},
            "targets": [{"label": "singleton", "fn": {"op": "intVal"}}],
        },
        {
            "id": "target_08_phase4_needle_failure_and_shrink",
            "description": "Phase 4 hill-climbs onto needle x == 333, shrinks in Phase 5, and stores mut_seed in tpbt1_",
            "seed": "12",
            "maxRuns": 20,
            "targetSteps": 40,
            "maxShrinkTrials": 1000,
            "generator": {"kind": "int", "min": 0, "max": 1000},
            "targets": [{"label": "near-333", "fn": {"op": "negAbsDiff", "target": 333}}],
            "failurePredicate": {"op": "intEq", "value": 333},
        },
        {
            "id": "target_09_usage_error_nan",
            "description": "target(NaN) raises an immediate usage error",
            "seed": "1",
            "maxRuns": 5,
            "targetSteps": 5,
            "generator": {"kind": "int", "min": 0, "max": 10},
            "targets": [{"label": "bad", "fn": {"op": "constantScore", "value": {"$float": "NaN"}}}],
        },
        {
            "id": "target_10_usage_error_pos_inf",
            "description": "target(+Inf) raises an immediate usage error per isFinite(score)",
            "seed": "1",
            "maxRuns": 5,
            "targetSteps": 5,
            "generator": {"kind": "int", "min": 0, "max": 10},
            "targets": [{"label": "bad", "fn": {"op": "constantScore", "value": {"$float": "+Inf"}}}],
        },
        {
            "id": "target_11_usage_error_neg_inf",
            "description": "target(-Inf) raises an immediate usage error per isFinite(score)",
            "seed": "1",
            "maxRuns": 5,
            "targetSteps": 5,
            "generator": {"kind": "int", "min": 0, "max": 10},
            "targets": [{"label": "bad", "fn": {"op": "constantScore", "value": {"$float": "-Inf"}}}],
        },
    ]

    cases: List[Dict[str, Any]] = []
    for raw in raw_specs:
        res = run_targeting_case(raw)
        entry = dict(raw)
        status = str(res["status"])
        entry["expectedStatus"] = status
        if status == "ok":
            entry["expectedPhase4Steps"] = res["phase4Steps"]
            entry["expectedBestByLabel"] = res["bestByLabel"]
        elif status == "failed":
            entry["expectedFailedPhase"] = res["failedPhase"]
            entry["expectedFailedStep"] = res["failedStep"]
            entry["expectedPhase4Steps"] = res["phase4Steps"]
            entry["expectedMinimalValue"] = res["minimalValue"]
            entry["expectedMinimalTape"] = res["minimalTape"]
            entry["expectedMinimalToken"] = res["minimalToken"]
            if res["failedPhase"] == "phase4":
                dec = decode_token(str(res["minimalToken"]))
                exp_mut_seed = derive_subseed(int(raw["seed"]), int(res["failedStep"]), TAG_TARGET)
                assert dec.seed == exp_mut_seed, f"Phase 4 token seed {dec.seed} != {exp_mut_seed}"
        cases.append(entry)

    # Self-checks on key targeting invariants:
    c3 = next(c for c in cases if c["id"] == "target_03_multi_label_lex_order")
    assert [s["label"] for s in c3["expectedPhase4Steps"][:4]] == ["alpha", "zeta", "alpha", "zeta"]
    c7 = next(c for c in cases if c["id"] == "target_07_unmutable_singleton_skipped")
    assert all(s["status"] == "skipped" for s in c7["expectedPhase4Steps"])
    c8 = next(c for c in cases if c["id"] == "target_08_phase4_needle_failure_and_shrink")
    assert c8["expectedFailedPhase"] == "phase4" and c8["expectedMinimalValue"] == 333

    return {"family": "targeting", "version": 1, "cases": cases}


def write_targeting_fixtures(out_dir: Path) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = build_targeting_fixtures()
    (out_dir / "challenges.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return len(payload["cases"])  # type: ignore[arg-type]

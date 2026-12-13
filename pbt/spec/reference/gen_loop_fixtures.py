"""Run-loop and failure-file fixture generator (the `loop` family, D30)."""

from __future__ import annotations
import json
from pathlib import Path
from typing import Any, Dict, List, Optional
from .loop import run_loop_case
from .tape import ChoiceAtom, PlainTape
from .token import encode_token

INT = {"kind": "int", "min": 0, "max": 1000}
DIGIT_NOT_5 = {"kind": "filter", "gen": {"kind": "int", "min": 0, "max": 9}, "pred": {"op": "ne", "value": 5}}


def tok(values: List[int], width: int = 1001, seed: int = 3) -> str:
    return encode_token(seed, PlainTape([ChoiceAtom(v, width, 0) for v in values], []))


def entry(
    operator: str, token: str, flaky: bool = False, test_id: Optional[str] = None
) -> Dict[str, Any]:
    e: Dict[str, Any] = {
        "origin": {"property": "default", "operator": operator, "verdict": "assertionFailed"},
        "token": token,
        "flaky": flaky,
    }
    if test_id is not None:
        e["testId"] = test_id
    return e


def case(
    cid: str,
    description: str,
    generator: Dict[str, Any],
    seed: int = 1,
    failure: Optional[Dict[str, Any]] = None,
    assume: Optional[Dict[str, Any]] = None,
    saved: Optional[List[Dict[str, Any]]] = None,
    replay: Optional[str] = None,
    max_runs: int = 100,
    max_shrink_trials: int = 1000,
    profile: Optional[str] = None,
    include_seed: bool = False,
    requires: Optional[List[str]] = None,
) -> Dict[str, Any]:
    c: Dict[str, Any] = {
        "id": cid,
        "description": description,
        "testId": cid,
        "seed": str(seed),
        "replay": replay,
        "maxRuns": max_runs,
        "maxShrinkTrials": max_shrink_trials,
        "generator": generator,
        "failurePredicate": failure,
        "assumePredicate": assume,
        "saved": saved or [],
    }
    if profile is not None:
        c["profile"] = profile
    if requires:
        c["requires"] = requires
    c["expected"] = run_loop_case(c)
    if not include_seed:
        del c["expected"]["seed"]
    # Entries this test owns are named by the case's test id; only a shared file's foreign
    # entries need their test id spelled out in the expected store.
    for e in c["expected"]["saved"]:
        if e["testId"] == c["testId"]:
            del e["testId"]
    return c


def _attempts_run_out() -> Dict[str, Any]:
    """5 runs allow 50 attempts; find a seed where a few, but not 5, pass assume(x == 0)."""
    for seed in range(1, 200):
        c = case(
            "loop_06_filter_too_much_when_attempts_run_out",
            "max_runs 5 allows 50 attempts; only a few pass, so FilterTooMuch fires below 100 attempts (§8.2)",
            {"kind": "int", "min": 0, "max": 999},
            seed=seed,
            assume={"op": "intGe", "threshold": 1},
            max_runs=5,
        )
        if c["expected"]["verdict"] == "FilterTooMuch" and 0 < c["expected"]["runs"] < 5:
            return c
    raise AssertionError("no seed gives a partial run")


def build_loop_fixtures() -> Dict[str, object]:
    cases = [
        case(
            "loop_01_passing_run_prunes_saved_entries",
            "entries that pass, no longer decode or no longer fit the generator are pruned once the run passes (§5.1, §8.1.4)",
            DIGIT_NOT_5,
            saved=[entry("a", tok([3], width=10)), entry("b", "tpbt1_not-a-token"), entry("c", tok([5] * 16, width=10))],
        ),
        case(
            "loop_02_failing_saved_entry_is_shrunk_and_replaced",
            "a saved flaky failure that fails again is shrunk and replaces its entry (§8.1.4)",
            INT,
            failure={"op": "intGe", "threshold": 42},
            saved=[entry("assertion", tok([500]), flaky=True)],
        ),
        case(
            "loop_03_narrowed_bug_replaces_the_dead_witness",
            "the saved 42 passes; exploration finds the narrowed bug and its 80 replaces 42 although it isn't simpler (§8.1.4, D30)",
            INT,
            seed=99999,
            failure={"op": "intGe", "threshold": 80},
            saved=[entry("assertion", tok([42]))],
        ),
        case(
            "loop_04_shifted_origin_keeps_the_other_witness",
            "a saved 'a' now fails as 'b'; the unshrunk 500 must not replace b's simpler 10 (§8.1.4, D30)",
            INT,
            failure={"op": "intGe", "threshold": 10, "operator": "b"},
            saved=[entry("a", tok([500])), entry("b", tok([10]))],
            max_shrink_trials=0,
        ),
        case(
            "loop_05_filter_too_much_when_starved",
            "every trial is rejected: FilterTooMuch after 50 attempts with no valid run (§8.2)",
            INT,
            assume={"op": "intGe", "threshold": 0},
        ),
        _attempts_run_out(),
        case(
            "loop_07_rejected_trials_are_counted",
            "assume rejects x >= 900; the run passes with its rejections counted (§5.3)",
            INT,
            assume={"op": "intGe", "threshold": 900},
            max_runs=50,
        ),
        case(
            "loop_08_exploration_statistics_count_labels",
            "gen.label labels count as collect() calls in valid runs (§8.3)",
            {"kind": "label", "name": "small", "gen": {"kind": "int", "min": 0, "max": 3}},
            max_runs=20,
        ),
        case(
            "loop_09_secondary_failure_is_saved",
            "a second origin found while shrinking is shrunk and saved beside the first (§6.4, §8.1.4)",
            INT,
            seed=5,
            failure={
                "op": "multiBug",
                "branches": [
                    {"op": "intGe", "threshold": 500, "operator": "big"},
                    {"op": "intLe", "threshold": 3, "operator": "small"},
                ],
            },
        ),
        case(
            "loop_10_passing_replay_keeps_statistics",
            "a passing PBT_REPLAY run is one valid run, with its labels in the statistics (§8.3, §12.1)",
            {"kind": "label", "name": "drawn", "gen": INT},
            replay=tok([7]),
        ),
        case(
            "loop_11_failing_replay_reports_the_effective_token",
            "a failing replay reports the token of the choices it used, not the input token (§12.1)",
            {"kind": "int", "min": 0, "max": 9},
            failure={"op": "intGe", "threshold": 0},
            replay=tok([7], width=10, seed=12),
        ),
        case(
            "loop_12_aborted_replay_is_replay_rejected",
            "a replay tape the generator no longer accepts fails with ReplayRejected (§12.1)",
            DIGIT_NOT_5,
            replay=tok([5], width=10),
        ),
        case(
            "loop_13_phase2_reports_the_campaign_seed",
            "a saved failure that fails again reports the campaign master seed, not the stored token's seed (§5.1, §12.4)",
            INT,
            seed=424242,
            failure={"op": "intGe", "threshold": 42},
            saved=[entry("assertion", tok([500]), flaky=True)],
            include_seed=True,
            requires=["loop-seed"],
        ),
        case(
            "loop_14_replay_ignores_an_unknown_profile",
            "PBT_REPLAY runs the token under the replay profile even when PBT_PROFILE names an unknown profile (§5.1, §5.2)",
            INT,
            replay=tok([7]),
            profile="no-such-profile",
            include_seed=True,
            requires=["loop-profile", "loop-seed"],
        ),
        case(
            "loop_15_unknown_profile_without_replay_is_invalid",
            "PBT_PROFILE with an unknown name and no replay token is an InvalidProfile usage error (§5.2)",
            INT,
            profile="no-such-profile",
            include_seed=True,
            requires=["loop-profile", "loop-seed"],
        ),
        case(
            "loop_16_shared_file_keeps_another_tests_failing_entry",
            "another test id's entry in the same failure file is neither replayed nor pruned on a passing run (§8.1.3, §8.1.4)",
            {"kind": "int", "min": 0, "max": 1100},
            seed=31337,
            failure={"op": "intGe", "threshold": 1000},
            assume={"op": "intGe", "threshold": 1000},
            saved=[
                entry(
                    "assertion",
                    tok([1050], width=1101),
                    test_id="loop_shared_other",
                )
            ],
            max_runs=50,
            include_seed=True,
            requires=["loop-test-ids", "loop-seed"],
        ),
        case(
            "loop_17_shared_file_stored_order_by_origin_then_test_id",
            "a shared failure file stays sorted by origin then test id, and the other test id's entry is untouched (§8.1.3)",
            INT,
            seed=77777,
            failure={"op": "intGe", "threshold": 100},
            saved=[
                entry("assertion", tok([0]), test_id="loop_shared_sort_b"),
                # §8.1.3 orders by UTF-8 bytes: U+E000 sorts before the astral U+10000 (which
                # UTF-16 puts first), and NFC "é" sorts after its NFD spelling.
                entry("assertion", tok([0]), test_id="\U00010000"),
                entry("assertion", tok([0]), test_id="\ue000"),
                entry("assertion", tok([0]), test_id="\u00e9"),
                entry("assertion", tok([0]), test_id="e\u0301"),
                entry("zzz", tok([0])),
            ],
            include_seed=True,
            requires=["loop-test-ids", "loop-seed"],
        ),
        case(
            "loop_18_data_too_large_when_spans_cross_the_cap",
            "a draw crossing the span cap aborts as DataTooLarge before any trial runs (§2.6, §8.2)",
            {
                "kind": "array",
                "elem": {
                    "kind": "tuple",
                    "items": [
                        {"kind": "constant", "value": 0},
                        {"kind": "constant", "value": 0},
                    ],
                },
                "minLen": 40000,
                "maxLen": 40000,
            },
            max_runs=5,
        ),
        case(
            "loop_19_span_overflow_wins_over_filter_rejection",
            "a zero-atom filter crossing the span cap aborts as DataTooLarge, not FilterRejected (§2.6, §8.2)",
            {
                "kind": "filter",
                "gen": {"kind": "constant", "value": 0},
                "maxTries": 70_000,
                "pred": {"op": "ne", "value": 0},
            },
            max_runs=5,
        ),
    ]
    return {"family": "loop", "version": 1, "cases": cases}


def write_loop_fixtures(out_dir: Path) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = build_loop_fixtures()
    (out_dir / "cases.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return len(payload["cases"])  # type: ignore[arg-type]

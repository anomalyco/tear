"""Coverage requirements: the sequential Wilson-score decision rule (§8.4)."""

from __future__ import annotations
import json
import math
from pathlib import Path
from typing import Dict, List, Tuple

COVERAGE_Z = 6.1094102
COVERAGE_TOLERANCE = 0.9
COVERAGE_BATCH = 100
COVERAGE_CAP_FACTOR = 100


def wilson(k: int, n: int, z: float) -> float:
    """Wilson score bound for k successes in n trials; z < 0 gives the lower bound (§8.4)."""
    nf = float(n)
    p = float(k) / nf
    return (p + z * z / (2.0 * nf) + z * math.sqrt(p * (1.0 - p) / nf + z * z / (4.0 * nf * nf))) / (1.0 + z * z / nf)


def coverage_status(runs: int, hits: int, min_percent: float) -> str:
    """'met', 'insufficient' or 'undecided' for a label seen in `hits` of `runs` valid runs."""
    q = min_percent / 100.0
    if q == 0.0:
        return "met" if hits > 0 else "undecided"
    if wilson(hits, runs, -COVERAGE_Z) >= COVERAGE_TOLERANCE * q:
        return "met"
    if wilson(hits, runs, COVERAGE_Z) < q:
        return "insufficient"
    return "undecided"


CASES: List[Tuple[str, int, int, float]] = [
    ("never_hit_at_least_once_100", 100, 0, 0.0),
    ("hit_once_at_least_once_100", 100, 1, 0.0),
    ("never_hit_5pct_100", 100, 0, 5.0),
    ("never_hit_5pct_709_boundary", 709, 0, 5.0),
    ("never_hit_5pct_710_boundary", 710, 0, 5.0),
    ("never_hit_1pct_3695_boundary", 3695, 0, 1.0),
    ("never_hit_1pct_3696_boundary", 3696, 0, 1.0),
    ("half_hit_5pct_100", 100, 50, 5.0),
    ("ten_pct_5pct_100", 100, 10, 5.0),
    ("ten_pct_5pct_1000", 1000, 100, 5.0),
    ("exact_5pct_5pct_100", 100, 5, 5.0),
    ("exact_5pct_5pct_10000", 10000, 500, 5.0),
    ("two_pct_5pct_1000", 1000, 20, 5.0),
    ("two_pct_5pct_3000", 3000, 60, 5.0),
    ("all_hit_100pct_100", 100, 100, 100.0),
    ("all_hit_100pct_335_boundary", 335, 335, 100.0),
    ("all_hit_100pct_336_boundary", 336, 336, 100.0),
    ("ten_pct_5pct_539_boundary", 539, 53, 5.0),
    ("ten_pct_5pct_540_boundary", 540, 54, 5.0),
    ("all_but_one_100pct_10000", 10000, 9999, 100.0),
    ("ninety_pct_100pct_1000", 1000, 900, 100.0),
    ("half_50pct_100", 100, 50, 50.0),
    ("half_50pct_10000", 10000, 5000, 50.0),
    ("forty_pct_50pct_10000", 10000, 4000, 50.0),
    ("fortyfive_pct_50pct_10000", 10000, 4500, 50.0),
    ("one_run_hit_25pct", 1, 1, 25.0),
    ("one_run_miss_25pct", 1, 0, 25.0),
    ("tiny_requirement_hit", 100, 1, 0.01),
    ("fractional_requirement", 2000, 37, 2.5),
]


def build_coverage_fixtures() -> Dict[str, object]:
    cases = []
    for cid, runs, hits, pct in CASES:
        cases.append({
            "id": cid,
            "runs": runs,
            "hits": hits,
            "minPercent": pct,
            "expectedStatus": coverage_status(runs, hits, pct),
        })
    statuses = {c["expectedStatus"] for c in cases}
    assert statuses == {"met", "insufficient", "undecided"}, statuses
    return {
        "family": "coverage",
        "version": 1,
        "z": COVERAGE_Z,
        "tolerance": COVERAGE_TOLERANCE,
        "cases": cases,
    }


def write_coverage_fixtures(out_dir: Path) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = build_coverage_fixtures()
    (out_dir / "decisions.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return len(payload["cases"])  # type: ignore[arg-type]

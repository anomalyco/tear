"""Deterministic PRNG & ChoiceAtom rank fixture generator (>= 1,050 vectors)."""

from __future__ import annotations
import json
from pathlib import Path
from typing import Dict, List
from .prng import (
    MASK64,
    SplitMix64,
    TAG_RUN_INDEX,
    TAG_TARGET,
    derive_subseed,
)
from .tape import atom_rank, rank_to_value

# Two more arbitrary 64-bit stream tags ("STEP_ARG", "STEP_SCH") that keep the derive_subseed vectors stable.
EXTRA_TAG_A = 0x535445505F415247
EXTRA_TAG_B = 0x535445505F534348

BOUNDARY_SEEDS: List[int] = [
    0,
    1,
    2,
    42,
    0x123456789ABCDEF0,
    (1 << 32) - 1,
    1 << 32,
    (1 << 53) - 1,
    1 << 53,
    (1 << 53) + 1,
    (1 << 63) - 1,
    1 << 63,
    0x9E3779B97F4A7C15,
    MASK64 - 1,
    MASK64,
]

BOUNDARY_WIDTHS: List[int] = [
    0,                  # Full 2^64 sentinel
    1,                  # Singleton (zero PRNG draws)
    2,
    3,
    5,
    7,
    10,
    255,
    256,
    257,
    65535,
    65536,
    (1 << 32) - 1,
    1 << 32,
    (1 << 32) + 1,
    (1 << 53) - 1,
    1 << 53,
    (1 << 53) + 1,
    (1 << 62) + 3,      # High rejection probability (~50%)
    (1 << 63) - 1,
    1 << 63,
    (1 << 63) + 1,      # Worst-case rejection threshold (~50% rejection rate!)
    (3 << 62),          # 3 * 2^62 -> rejection threshold 2^62
    MASK64 - 1,
    MASK64,             # 2^64 - 1
]


def build_prng_fixtures() -> Dict[str, object]:
    cases: List[Dict[str, object]] = []

    # 1. Raw next_u64 sequences across 200 seeds (15 boundary + 185 sequential/hashed)
    seq_seeds = list(BOUNDARY_SEEDS)
    sm_seed_gen = SplitMix64(0xCAFEBABE12345678)
    for _ in range(185):
        seq_seeds.append(sm_seed_gen.next_u64())

    for idx, s in enumerate(seq_seeds):
        rng = SplitMix64(s)
        cnt = 8 if idx < 30 else 4
        outs = [str(rng.next_u64()) for _ in range(cnt)]
        cases.append({
            "id": f"prng_seq_{idx:04d}",
            "op": "sequence",
            "seed": str(s),
            "count": cnt,
            "expectedU64s": outs,
            "expectedEndState": str(rng.state),
        })

    # 2. below(width) across 25 boundary widths * 24 seeds = 600 cases
    below_seeds = BOUNDARY_SEEDS + [SplitMix64(1000 + i).next_u64() for i in range(9)]
    b_idx = 0
    for w in BOUNDARY_WIDTHS:
        for s in below_seeds:
            rng = SplitMix64(s)
            cnt = 6
            outs = [str(rng.below(w)) for _ in range(cnt)]
            cases.append({
                "id": f"prng_below_{b_idx:04d}",
                "op": "below",
                "seed": str(s),
                "width": str(w),
                "count": cnt,
                "expectedU64s": outs,
                "expectedEndState": str(rng.state),
            })
            b_idx += 1

    # 3. chance(p) across boundary and fractional probabilities (80 cases)
    probs = [0.0, 1.0, 0.5, 0.125, 0.2, 0.8, 1e-6, 0.999999]
    c_idx = 0
    for p in probs:
        for s in BOUNDARY_SEEDS[:10]:
            rng = SplitMix64(s)
            outs_b = [rng.chance(p) for _ in range(12)]
            cases.append({
                "id": f"prng_chance_{c_idx:04d}",
                "op": "chance",
                "seed": str(s),
                "p": p,
                "count": 12,
                "expectedBools": outs_b,
                "expectedEndState": str(rng.state),
            })
            c_idx += 1

    # 4. weighted_index (60 cases)
    weight_sets = [
        [1],
        [1, 1],
        [8, 4, 2, 1],
        [0, 5, 0, 10, 1],
        [1000000, 1, 1],
        [6, 6, 5, 3],
    ]
    w_idx = 0
    for ws in weight_sets:
        for s in BOUNDARY_SEEDS[:10]:
            rng = SplitMix64(s)
            idxs = [rng.weighted_index(ws) for _ in range(10)]
            cases.append({
                "id": f"prng_weighted_{w_idx:04d}",
                "op": "weighted_index",
                "seed": str(s),
                "weights": ws,
                "count": 10,
                "expectedIndices": idxs,
                "expectedEndState": str(rng.state),
            })
            w_idx += 1

    # 5. derive_subseed (80 cases: TAG_RUN_INDEX, two extra tags, TAG_TARGET)
    tags = [TAG_RUN_INDEX, EXTRA_TAG_A, EXTRA_TAG_B, TAG_TARGET]
    d_idx = 0
    for tag in tags:
        for s in BOUNDARY_SEEDS[:5]:
            for step_i in [0, 1, 2, 63]:
                sub = derive_subseed(s, step_i, tag)
                cases.append({
                    "id": f"prng_subseed_{d_idx:04d}",
                    "op": "derive_subseed",
                    "seed": str(s),
                    "index": str(step_i),
                    "streamTag": str(tag),
                    "expectedU64": str(sub),
                })
                d_idx += 1

    # 6. atom_rank / rank_to_value bijection vectors (100 cases)
    rank_specs = [
        (6, 4, [0, 1, 2, 3, 4, 5]),
        (1, 0, [0]),
        (2, 0, [0, 1]),
        (2, 1, [0, 1]),
        (10, 0, [0, 1, 5, 9]),
        (10, 9, [0, 1, 5, 9]),
        (10, 5, [0, 4, 5, 6, 9]),
        (0, 0, [0, 1, 2, (1 << 63), MASK64]),
        (0, 1 << 63, [0, 1, (1 << 63) - 1, 1 << 63, (1 << 63) + 1, MASK64]),
        (0, MASK64, [0, 1, (1 << 63), MASK64 - 1, MASK64]),
        (MASK64, 100, [0, 99, 100, 101, 200, MASK64 - 1]),
    ]
    r_idx = 0
    for width, z, vals in rank_specs:
        for v in vals:
            rk = atom_rank(v, width, z)
            roundtrip = rank_to_value(rk, width, z)
            assert roundtrip == v, f"bijection failed: ({v}, {width}, {z}) -> {rk} -> {roundtrip}"
            cases.append({
                "id": f"atom_rank_{r_idx:04d}",
                "op": "atom_rank",
                "width": str(width),
                "shrinkToward": str(z),
                "value": str(v),
                "expectedRank": str(rk),
            })
            r_idx += 1

    return {"family": "prng", "version": 1, "cases": cases}


def write_prng_fixtures(out_dir: Path) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = build_prng_fixtures()
    (out_dir / "vectors.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return len(payload["cases"])  # type: ignore[arg-type]


if __name__ == "__main__":
    # Verify SPEC.md §2.1 worked check vector for seed = 0
    r0 = SplitMix64(0)
    c1, c2, c3 = r0.next_u64(), r0.next_u64(), r0.next_u64()
    assert c1 == 0xE220A8397B1DCDAF, hex(c1)
    assert c2 == 0x6E789E6AA1B965F4, hex(c2)
    assert c3 == 0x06C45D188009454F, hex(c3)
    target = Path(__file__).resolve().parents[1] / "fixtures" / "prng"
    n = write_prng_fixtures(target)
    print(f"Generated {n} PRNG & rank vectors in {target}/vectors.json")

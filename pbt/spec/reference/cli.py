"""JSON-Lines stdio conformance runner for python-reference (§13.1)."""

from __future__ import annotations
import json
import sys
from typing import Any, Dict, Optional, Tuple
from .gen import encode_json_value
from .gen_collections import eval_gen_spec
from .gen_shrink_fixtures import run_plain_campaign_and_shrink
from .loop import run_loop_case
from .prng import SplitMix64, TAG_RUN_INDEX, derive_subseed
from .tape import (
    ChoiceSource,
    FilterRejected,
    PlainTape,
    atom_rank,
    rank_to_value,
)
from .sample import run_sample_token_case
from .targeting import run_campaign_token_case, run_targeting_case
from .token import (
    TokenDecodeError,
    decode_token,
    encode_token,
    encode_token_v1,
    reencode_token,
)
from .tape import PlainTape as _PlainTape


def handle_case(family: str, case: Dict[str, Any]) -> Dict[str, Any]:
    if family == "prng":
        op = case["op"]
        if op == "sequence":
            rng = SplitMix64(int(case["seed"]))
            outs = [str(rng.next_u64()) for _ in range(int(case["count"]))]
            return {"u64s": outs, "endState": str(rng.state)}
        if op == "below":
            rng = SplitMix64(int(case["seed"]))
            w = int(case["width"])
            outs = [str(rng.below(w)) for _ in range(int(case["count"]))]
            return {"u64s": outs, "endState": str(rng.state)}
        if op == "chance":
            rng = SplitMix64(int(case["seed"]))
            p = float(case["p"])
            outs_b = [rng.chance(p) for _ in range(int(case["count"]))]
            return {"bools": outs_b, "endState": str(rng.state)}
        if op == "weighted_index":
            rng = SplitMix64(int(case["seed"]))
            ws = [int(x) for x in case["weights"]]
            outs_i = [rng.weighted_index(ws) for _ in range(int(case["count"]))]
            return {"indices": outs_i, "endState": str(rng.state)}
        if op == "derive_subseed":
            sub = derive_subseed(int(case["seed"]), int(case["index"]), int(case["streamTag"]))
            return {"u64": str(sub)}
        if op == "atom_rank":
            v = int(case["value"])
            w = int(case["width"])
            z = int(case["shrinkToward"])
            rk = atom_rank(v, w, z)
            rt = rank_to_value(rk, w, z)
            return {"rank": str(rk), "roundtripValue": str(rt)}
        raise ValueError(f"unknown prng op: {op}")

    if family == "generators":
        gspec = case["generator"]
        if case["mode"] == "seed":
            src = ChoiceSource(rng=SplitMix64(int(case["seed"])), bias_enabled=bool(case.get("bias", True)))
        else:
            src = ChoiceSource(replay_tape=PlainTape.from_json(case["inputTape"]))
        try:
            val = eval_gen_spec(src, gspec, top_level=True)
            return {
                "status": "ok",
                "value": encode_json_value(val, gen_kind=gspec["kind"]),
                "tape": src.output.to_json(),
            }
        except FilterRejected:
            return {"status": "rejected"}

    if family == "tokens":
        if case.get("mode") == "campaign":
            return run_campaign_token_case(case["campaign"])
        if case.get("mode") == "sample":
            return run_sample_token_case(case["sample"])
        if case.get("mode") == "identity":
            tape = _PlainTape.from_json(case["tape"])
            ident = case["identity"]
            token = encode_token(
                int(case["seed"]),
                tape,
                {"name": str(ident["name"]), "file": ident.get("file")},
            )
            if case.get("version") == 1:
                token = encode_token_v1(int(case["seed"]), tape)
            return {"valid": True, "token": token, "reencoded": token}
        tok = str(case["token"])
        try:
            dec = decode_token(tok)
            return {"valid": True, "decoded": dec.to_json(), "reencoded": reencode_token(dec)}
        except TokenDecodeError:
            return {"valid": False}

    if family == "targeting":
        return run_targeting_case(case)

    if family == "shrinking":
        got_min, min_tape, tok, sec_vals = run_plain_campaign_and_shrink(
            seed=int(case["seed"]),
            gen_spec=case["generator"],
            pred_spec=case["failurePredicate"],
            max_runs=int(case["maxRuns"]),
            max_shrink_trials=int(case["maxShrinkTrials"]),
        )
        return {
            "minimalValue": got_min,
            "minimalTape": min_tape.to_json(),
            "minimalToken": tok,
            "secondaryMinimalValues": sec_vals,
        }

    if family == "loop":
        return run_loop_case(case)

    raise ValueError(f"unknown fixture family: {family}")


def main() -> int:
    for raw_line in sys.stdin:
        line = raw_line.strip()
        if not line:
            continue
        req = json.loads(line)
        op = req.get("op")
        if op == "hello":
            resp = {
                "ok": True,
                "language": "python",
                "capabilities": [
                    "prng",
                    "generators",
                    "tokens",
                    "targeting",
                    "shrinking",
                    "loop",
                    "int128",
                    "nonzero",
                    "float32",
                    "loop-seed",
                    "loop-profile",
                    "loop-test-ids",
                ],
            }
        elif op == "run_case":
            cid = req["case"]["id"]
            try:
                res = handle_case(str(req["family"]), req["case"])
                resp = {"id": cid, "ok": True, "result": res}
            except Exception as exc:  # noqa: BLE001
                resp = {"id": cid, "ok": False, "error": str(exc)}
        else:
            resp = {"ok": False, "error": f"unknown op: {op}"}
        sys.stdout.write(json.dumps(resp) + "\n")
        sys.stdout.flush()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

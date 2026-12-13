"""The property run loop (§5.1) and the failure file (§8.1.4), for the `loop` fixture family.

A case describes a property declaratively: a generator (§13.2), a failure predicate, an optional
assume predicate (the trial is rejected when it holds), saved failures and a seed or replay
token. This runs Phases 2, 3 and 5 (no examples, no targeting, no time limits) the way D30
settled them and reports the verdict, counters, statistics, minimal value and token, and the
failure file afterwards.
"""

from __future__ import annotations
from typing import Any, Dict, List, Optional, Set, Tuple
from .dsl import eval_failure_predicate
from .gen import encode_json_value
from .gen_collections import eval_gen_spec
from .prng import SplitMix64, TAG_RUN_INDEX, derive_subseed
from .shrink import plain_key, shrink_plain
from .tape import ChoiceSource, FilterRejected, OverrunAbort, PlainTape
from .token import TokenDecodeError, decode_token, encode_token, identity_id

Origin = Tuple[str, str, str]


def verdict_label(verdict: str) -> str:
    return {"assertionFailed": "AssertionFailed", "defect": "Defect"}.get(verdict, verdict)


def _origin_json(o: Origin) -> Dict[str, str]:
    return {"property": o[0], "operator": o[1], "verdict": o[2]}


def _simpler(new_token: str, old_token: str) -> bool:
    try:
        new = decode_token(new_token).tape
    except TokenDecodeError:
        return False
    try:
        old = decode_token(old_token).tape
    except TokenDecodeError:
        return True
    return plain_key(new) < plain_key(old)


def saved_key(entry: Dict[str, Any]) -> Tuple[Origin, str]:
    """The order a shared failure file is written in: origin, then test id (§8.1.3)."""
    return (entry["origin"], entry["testId"])


def merge_entries(existing: List[Dict[str, Any]], updates: List[Dict[str, Any]], stale: Set[Origin]) -> List[Dict[str, Any]]:
    """§8.1.4: an update replaces its test id and origin's entry when the origin is stale or its
    tape is simpler. Entries another test id left in a shared file are kept, sorted by origin then
    test id."""
    out = [dict(e) for e in existing]
    for upd in updates:
        slot = next(
            (i for i, e in enumerate(out) if e["testId"] == upd["testId"] and e["origin"] == upd["origin"]),
            None,
        )
        if slot is None:
            out.append(dict(upd))
        elif upd["origin"] in stale or _simpler(upd["token"], out[slot]["token"]):
            out[slot] = dict(upd)
    return sorted(out, key=saved_key)


def _statistics(stats: Dict[Tuple[str, str], List[int]]) -> List[Dict[str, Any]]:
    out = []
    for category in sorted({c for c, _ in stats}):
        tags = [(t, v) for (c, t), v in stats.items() if c == category]
        tags.sort(key=lambda tv: (-tv[1][0], tv[0]))
        for tag, (runs, hits) in tags:
            out.append({"category": category, "tag": tag, "runs": runs, "hits": hits})
    return out


BUILT_IN_PROFILES = {"pr", "nightly", "replay"}


def _usage_result(verdict: str, saved: List[Dict[str, Any]]) -> Dict[str, Any]:
    return {
        "verdict": verdict,
        "seed": "0",
        "runs": 0,
        "rejected": 0,
        "statistics": [],
        "token": None,
        "minimalValue": None,
        "saved": [_saved_json(e) for e in saved],
    }


def _tape_mismatch(token_tape: PlainTape, drawn: PlainTape) -> Optional[str]:
    """The §7.5 strict shape check for a user-supplied replay tape."""
    shared = min(len(token_tape.atoms), len(drawn.atoms))
    for i in range(shared):
        a, b = token_tape.atoms[i], drawn.atoms[i]
        if a.width != b.width or a.shrink_toward != b.shrink_toward:
            return f"choice {i} width/shrink mismatch"
    if len(drawn.atoms) > len(token_tape.atoms):
        return "the token's tape ran out"
    if len(drawn.atoms) < len(token_tape.atoms):
        return "choices were left unread"
    return None


def _saved_json(entry: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "testId": entry["testId"],
        "origin": _origin_json(entry["origin"]),
        "token": entry["token"],
        "flaky": entry["flaky"],
    }


def run_loop_case(case: Dict[str, Any]) -> Dict[str, Any]:
    gen_spec = case["generator"]
    fail_pred = case.get("failurePredicate")
    assume_pred = case.get("assumePredicate")
    max_runs = int(case.get("maxRuns", 100))
    max_shrink_trials = int(case.get("maxShrinkTrials", 1000))
    seed = int(case["seed"])
    test_id = str(case["testId"])
    replay = case.get("replay")
    saved: List[Dict[str, Any]] = [
        {
            "testId": str(e.get("testId", test_id)),
            "origin": (e["origin"]["property"], e["origin"]["operator"], e["origin"]["verdict"]),
            "token": e["token"],
            "flaky": bool(e.get("flaky", False)),
        }
        for e in case.get("saved", [])
    ]

    # Profile resolution (§5.2, §12.1): a replay token always runs under the replay profile,
    # whatever PBT_PROFILE (case.profile) names, including an unknown name.
    profile_name = case.get("profile")
    if replay is not None:
        pass
    elif profile_name is None:
        pass
    elif profile_name not in BUILT_IN_PROFILES:
        return _usage_result("InvalidProfile", saved)
    elif profile_name == "replay":
        return _usage_result("MissingReplayToken", saved)
    report_seed = int(decode_token(replay).seed) if replay is not None else seed

    stats: Dict[Tuple[str, str], List[int]] = {}
    result: Dict[str, Any] = {
        "verdict": "passed",
        "seed": str(report_seed),
        "runs": 0,
        "rejected": 0,
        "token": None,
        "minimalValue": None,
    }

    def trial(src: ChoiceSource) -> Tuple[str, Optional[Origin], Any]:
        """('aborted' | 'rejected' | 'passed' | 'failed', origin, value)."""
        try:
            v = eval_gen_spec(src, gen_spec, top_level=True)
        except OverrunAbort:
            return "tooLarge", None, None
        except FilterRejected:
            return "aborted", None, None
        if assume_pred is not None and eval_failure_predicate(v, assume_pred) is not None:
            return "rejected", None, v
        origin = eval_failure_predicate(v, fail_pred) if fail_pred is not None else None
        return ("failed", origin, v) if origin is not None else ("passed", None, v)

    def finish() -> Dict[str, Any]:
        result["statistics"] = _statistics(stats)
        result["saved"] = [_saved_json(e) for e in saved]
        return result

    # PBT_REPLAY (§12.1)
    if case.get("replay") is not None:
        dec = decode_token(case["replay"])
        if dec.identity is not None and dec.identity["id"] != identity_id(test_id, None).hex():
            result["verdict"] = "ReplayMismatch"
            return finish()
        src = ChoiceSource(replay_tape=dec.tape)
        kind, origin, value = trial(src)
        if _tape_mismatch(dec.tape, src.output) is not None:
            result["verdict"] = "ReplayMismatch"
        elif kind in ("aborted", "tooLarge"):
            result["verdict"] = "ReplayRejected"
        elif kind == "rejected":
            result["rejected"] = 1
        elif kind == "passed":
            result["runs"] = 1
            for label in src.labels:
                s = stats.setdefault(("events", label), [0, 0])
                s[1] += 1
            for (c, t) in {("events", label) for label in src.labels}:
                stats[(c, t)][0] += 1
        else:
            assert origin is not None
            result["verdict"] = verdict_label(origin[2])
            result["token"] = encode_token(
                dec.seed, src.output, {"name": test_id, "file": None}
            )
            result["minimalValue"] = encode_json_value(value, gen_kind=gen_spec["kind"])
        return finish()

    # Phase 2: saved failures (§5.1, §8.1.4)
    resolved: Set[str] = set()
    stale: Set[Origin] = set()
    pending: Optional[Tuple[int, PlainTape, Origin]] = None
    for entry in saved:
        # Distinct test ids can sanitize to one file; a store may hand back the whole file. Only
        # this test's entries are replayed, made stale or pruned (§8.1.3).
        if entry["testId"] != test_id:
            continue
        stale.add(entry["origin"])
        try:
            dec = decode_token(entry["token"])
        except TokenDecodeError:
            resolved.add(entry["token"])
            continue
        src = ChoiceSource(replay_tape=dec.tape)
        kind, origin, _ = trial(src)
        if kind == "failed":
            assert origin is not None
            pending = (dec.seed, src.output, origin)
            break
        resolved.add(entry["token"])

    # Phase 3: exploration (§5.1, §8.2)
    if pending is None:
        attempts = max_runs * 10
        for attempt in range(attempts):
            if result["runs"] >= max_runs:
                break
            trial_seed = derive_subseed(seed, attempt, TAG_RUN_INDEX)
            src = ChoiceSource(rng=SplitMix64(trial_seed), bias_enabled=True)
            kind, origin, _ = trial(src)
            if kind == "failed":
                assert origin is not None
                pending = (trial_seed, src.output, origin)
                break
            if kind == "tooLarge":
                result["verdict"] = "DataTooLarge"
                return finish()
            if kind == "passed":
                result["runs"] += 1
                for label in src.labels:
                    stats.setdefault(("events", label), [0, 0])[1] += 1
                for key in {("events", label) for label in src.labels}:
                    stats[key][0] += 1
            else:
                result["rejected"] += 1
            done = attempt + 1
            if (done >= 50 and result["runs"] == 0) or (done >= 100 and result["rejected"] * 10 > done * 9):
                result["verdict"] = "FilterTooMuch"
                return finish()
        if pending is None and result["runs"] < max_runs:
            result["verdict"] = "FilterTooMuch"
            return finish()

    if pending is None:
        if resolved:
            saved[:] = sorted(
                [e for e in saved if e["testId"] != test_id or e["token"] not in resolved],
                key=saved_key,
            )
        return finish()

    # Phase 5: confirmation, shrinking, saving (§6, §8.1.4)
    trial_seed, tape, origin = pending

    def candidate(t: PlainTape) -> Tuple[Optional[Origin], PlainTape, Any]:
        s = ChoiceSource(replay_tape=t)
        kind, o, v = trial(s)
        return (o if kind == "failed" else None), s.output, v

    c_origin, c_tape, c_val = candidate(tape)
    assert c_origin == origin, "the loop family's properties are deterministic"
    res = shrink_plain(c_tape, c_val, origin, candidate, max_trials=max_shrink_trials)
    ident = {"name": test_id, "file": None}
    token = encode_token(trial_seed, res.best_tape, ident)
    updates = [{"testId": test_id, "origin": origin, "token": token, "flaky": False}]
    for sec_origin, (sec_tape, sec_val) in sorted(res.secondary.items()):
        s_res = shrink_plain(sec_tape, sec_val, sec_origin, candidate, max_trials=max_shrink_trials // 4)
        updates.append({"testId": test_id, "origin": sec_origin, "token": encode_token(trial_seed, s_res.best_tape, ident), "flaky": False})
    saved[:] = merge_entries(saved, updates, stale)
    result["verdict"] = verdict_label(origin[2])
    result["token"] = token
    result["minimalValue"] = encode_json_value(res.best_value, gen_kind=gen_spec["kind"])
    return finish()

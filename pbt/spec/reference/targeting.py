"""Guided hill-climbing archive and Phase 4 mutation harness (§5.4, §13.1)."""

from __future__ import annotations
from dataclasses import dataclass
import math
from typing import Any, Dict, List, Optional, Tuple

from .dsl import eval_failure_predicate, eval_target_score
from .gen import encode_json_value
from .gen_collections import eval_gen_spec
from .prng import MASK64, SplitMix64, TAG_RUN_INDEX, TAG_TARGET, derive_subseed
from .shrink import plain_key, shrink_plain
from .tape import ChoiceAtom, ChoiceSource, FilterRejected, OverrunAbort, PlainTape
from .token import decode_token, encode_token

STEP_DELTAS: Tuple[int, ...] = (1, -1, 2, -2, 8, -8)


class TargetUsageError(ValueError):
    """Raised immediately when target(score, label) receives NaN, +Inf, or -Inf (§5.4)."""


@dataclass
class TargetBestEntry:
    score: float
    tape: PlainTape
    value: Any


class TargetArchive:
    """Normative Phase 4 hill-climbing archive (§5.4)."""

    def __init__(self) -> None:
        self.best: Dict[str, TargetBestEntry] = {}
        self._trial_scores: Dict[str, float] = {}

    @property
    def is_empty(self) -> bool:
        return len(self.best) == 0

    def begin_trial(self) -> None:
        self._trial_scores.clear()

    def record_target(self, score: float, label: str = "default") -> None:
        if not math.isfinite(score):
            raise TargetUsageError(f"target() score must be finite, got {score}")
        norm_score = 0.0 if score == 0.0 else float(score)
        prev = self._trial_scores.get(label)
        if prev is None or norm_score > prev:
            self._trial_scores[label] = norm_score

    def discard_trial(self) -> None:
        self._trial_scores.clear()

    def trial_scores_snapshot(self) -> Dict[str, float]:
        return dict(self._trial_scores)

    def commit_trial(self, tape: PlainTape, value: Any) -> None:
        for label, score in self._trial_scores.items():
            cur = self.best.get(label)
            if (
                cur is None
                or score > cur.score
                or (score == cur.score and plain_key(tape) < plain_key(cur.tape))
            ):
                self.best[label] = TargetBestEntry(score=score, tape=tape.clone(), value=value)
        self._trial_scores.clear()

    def sorted_labels(self) -> List[str]:
        return sorted(self.best.keys())

    def propose_mutation(
        self, master_seed: int, step: int
    ) -> Tuple[str, Optional[Tuple[PlainTape, SplitMix64, int]]]:
        """Return (chosen_label, None) if base tape has no mutable atoms, else (chosen_label, (cand, mut_rng, mut_seed))."""
        labels = self.sorted_labels()
        chosen_label = labels[step % len(labels)]
        base_tape = self.best[chosen_label].tape
        mutable_idxs = [i for i, a in enumerate(base_tape.atoms) if a.width != 1]
        if not mutable_idxs:
            return chosen_label, None

        mut_seed = derive_subseed(master_seed, step, TAG_TARGET)
        mut_rng = SplitMix64(mut_seed)
        pick_pos = mut_rng.below(len(mutable_idxs))
        atom_idx = mutable_idxs[pick_pos]
        atom = base_tape.atoms[atom_idx]
        max_val = MASK64 if atom.width == 0 else (atom.width - 1)
        mode = mut_rng.below(7)
        if mode < 6:
            raw = atom.value + STEP_DELTAS[mode]
            new_val = 0 if raw < 0 else (max_val if raw > max_val else raw)
        else:
            new_val = mut_rng.below(atom.width)

        cand_atoms = list(base_tape.atoms)
        cand_atoms[atom_idx] = ChoiceAtom(new_val, atom.width, atom.shrink_toward)
        return chosen_label, (PlainTape(cand_atoms, []), mut_rng, mut_seed)


def run_targeting_case(case: Dict[str, Any]) -> Dict[str, Any]:
    """Execute Phases 3 & 4 (and Phase 5 if failurePredicate triggers) for a targeting fixture case."""
    seed = int(case["seed"])
    max_runs = int(case["maxRuns"])
    target_steps = int(case["targetSteps"])
    max_shrink = int(case.get("maxShrinkTrials", 1000))
    gen_spec = case["generator"]
    gen_kind = str(gen_spec["kind"])
    targets_spec: List[Dict[str, Any]] = list(case["targets"])
    pred_spec: Optional[Dict[str, Any]] = case.get("failurePredicate")

    def eval_replay_tape(t: PlainTape) -> Tuple[Optional[Tuple[str, str, str]], PlainTape, Any]:
        src = ChoiceSource(replay_tape=t)
        try:
            v = eval_gen_spec(src, gen_spec, top_level=True)
        except (FilterRejected, OverrunAbort):
            return None, src.output, None
        orig = eval_failure_predicate(v, pred_spec) if pred_spec is not None else None
        return orig, src.output, v

    def shrink_and_format(
        failed_phase: str,
        failed_step: int,
        trial_seed: int,
        init_tape: PlainTape,
        init_origin: Tuple[str, str, str],
        phase4_steps: List[Dict[str, Any]],
    ) -> Dict[str, Any]:
        c_orig, c_tape, c_val = eval_replay_tape(init_tape)
        assert c_orig == init_origin, "confirmation replay diverged in targeting case"
        sres = shrink_plain(c_tape, c_val, init_origin, eval_replay_tape, max_trials=max_shrink)
        tok = encode_token(trial_seed, sres.best_tape)
        return {
            "status": "failed",
            "failedPhase": failed_phase,
            "failedStep": failed_step,
            "phase4Steps": phase4_steps,
            "minimalValue": encode_json_value(sres.best_value, gen_kind=gen_kind),
            "minimalTape": sres.best_tape.to_json(),
            "minimalToken": tok,
        }

    archive = TargetArchive()
    valid_runs = 0
    max_attempts = max_runs * 10

    # Phase 3: Seeded Random Exploration
    for attempt in range(max_attempts):
        if valid_runs >= max_runs:
            break
        trial_seed = derive_subseed(seed, attempt, TAG_RUN_INDEX)
        src = ChoiceSource(rng=SplitMix64(trial_seed), bias_enabled=True)
        try:
            val = eval_gen_spec(src, gen_spec, top_level=True)
        except (FilterRejected, OverrunAbort):
            continue

        archive.begin_trial()
        try:
            for t_entry in targets_spec:
                sc = eval_target_score(val, t_entry["fn"])
                archive.record_target(sc, str(t_entry["label"]))
        except TargetUsageError:
            archive.discard_trial()
            return {"status": "usageError"}

        if pred_spec is not None:
            orig = eval_failure_predicate(val, pred_spec)
            if orig is not None:
                archive.discard_trial()
                return shrink_and_format("phase3", attempt, trial_seed, src.output, orig, [])

        valid_runs += 1
        archive.commit_trial(src.output, val)

    # Phase 4: Guided Hill-Climbing
    phase4_steps: List[Dict[str, Any]] = []
    if not archive.is_empty and target_steps > 0:
        for step in range(target_steps):
            chosen_label, prop = archive.propose_mutation(seed, step)
            if prop is None:
                phase4_steps.append({"step": step, "label": chosen_label, "status": "skipped"})
                continue
            cand_tape, fb_rng, mut_seed = prop
            src = ChoiceSource(replay_tape=cand_tape, fallback_rng=fb_rng)
            try:
                val = eval_gen_spec(src, gen_spec, top_level=True)
            except (FilterRejected, OverrunAbort):
                phase4_steps.append({"step": step, "label": chosen_label, "status": "rejected"})
                continue

            archive.begin_trial()
            try:
                for t_entry in targets_spec:
                    sc = eval_target_score(val, t_entry["fn"])
                    archive.record_target(sc, str(t_entry["label"]))
            except TargetUsageError:
                archive.discard_trial()
                return {"status": "usageError"}

            step_scores = archive.trial_scores_snapshot()
            if pred_spec is not None:
                orig = eval_failure_predicate(val, pred_spec)
                if orig is not None:
                    archive.discard_trial()
                    return shrink_and_format("phase4", step, mut_seed, src.output, orig, phase4_steps)

            phase4_steps.append({
                "step": step,
                "label": chosen_label,
                "status": "ok",
                "value": encode_json_value(val, gen_kind=gen_kind),
                "scores": step_scores,
            })
            archive.commit_trial(src.output, val)

    best_by_label: Dict[str, Any] = {}
    for lbl in archive.sorted_labels():
        entry = archive.best[lbl]
        best_by_label[lbl] = {
            "score": entry.score,
            "value": encode_json_value(entry.value, gen_kind=gen_kind),
            "tape": entry.tape.to_json(),
        }
    return {
        "status": "ok",
        "phase4Steps": phase4_steps,
        "bestByLabel": best_by_label,
    }


def run_campaign_token_case(campaign: Dict[str, Any]) -> Dict[str, Any]:
    """Run a failing campaign (Phase 3 or Phase 4) and return its emitted tpbt1_ token & decoded structure."""
    synthetic_case = {
        "seed": campaign["seed"],
        "maxRuns": campaign["maxRuns"],
        "targetSteps": campaign.get("targetSteps", 0),
        "maxShrinkTrials": campaign.get("maxShrinkTrials", 1000),
        "generator": campaign["generator"],
        "targets": campaign.get("targets", []),
        "failurePredicate": campaign["failurePredicate"],
    }
    res = run_targeting_case(synthetic_case)
    assert res["status"] == "failed", f"expected campaign token case to fail, got {res['status']}"
    tok = str(res["minimalToken"])
    # The other hosts run this campaign as a property with this test id, so its token carries
    # that identity (§7.1.1); re-encode the reference's identity-less token the same way.
    dec = decode_token(tok)
    tok = encode_token(dec.seed, dec.tape, {"name": "campaign-token", "file": None})
    dec = decode_token(tok)
    return {
        "valid": True,
        "decoded": dec.to_json(),
        "reencoded": tok,
    }

"""Drawing values outside a property: sample(g, seed, count) and regenerate(g, token) (§5.5)."""

from __future__ import annotations
from typing import Any, Callable, Dict, List
from .prng import SplitMix64, TAG_RUN_INDEX, derive_subseed
from .tape import ChoiceSource, FilterRejected, OverrunAbort, PlainTape, SpanKind
from .token import decode_token, encode_token

DrawFn = Callable[[ChoiceSource], Any]


class SampleError(Exception):
    """sample() could not draw `count` values, or a token does not belong to the generator."""


def sample(draw: DrawFn, seed: int, count: int) -> List[Dict[str, Any]]:
    """Phase 3's exploration loop with no property: attempt i uses derive_subseed(seed, i, TAG_RUN_INDEX)."""
    out: List[Dict[str, Any]] = []
    attempt = 0
    max_attempts = count * 10
    while len(out) < count:
        if attempt >= max_attempts:
            raise SampleError(f"sample drew only {len(out)} of {count} values in {max_attempts} attempts")
        trial_seed = derive_subseed(seed, attempt, TAG_RUN_INDEX)
        attempt += 1
        src = ChoiceSource(rng=SplitMix64(trial_seed), bias_enabled=True)
        sp = src.begin_span(SpanKind.ARG)
        try:
            val = draw(src)
        except OverrunAbort as exc:
            raise SampleError("a sampled value exceeded the tape atom or span limit") from exc
        except FilterRejected:
            continue
        src.end_span(sp)
        labels: List[str] = []
        for name in src.labels:
            if name not in labels:
                labels.append(name)
        out.append({"value": val, "token": encode_token(trial_seed, src.output), "labels": labels})
    return out


def run_sample_token_case(spec: Dict[str, Any]) -> Dict[str, Any]:
    """Tokens family, mode "sample" (§13.1): the token of sample(generator, seed, count)[index]."""
    from .gen import encode_json_value
    from .gen_collections import eval_gen_spec

    gspec = spec["generator"]

    def draw(s: ChoiceSource) -> Any:
        return eval_gen_spec(s, gspec, top_level=False)

    drawn = sample(draw, int(spec["seed"]), int(spec["count"]))
    picked = drawn[int(spec["index"])]
    again = regenerate(draw, picked["token"])
    if encode_json_value(again) != encode_json_value(picked["value"]):
        raise SampleError("regenerate returned a different value than sample")
    dec = decode_token(picked["token"])
    return {"valid": True, "decoded": dec.to_json(), "reencoded": picked["token"]}


def regenerate(draw: DrawFn, token: str) -> Any:
    """Replays a plain token's tape through the generator; the generator must read exactly its atoms."""
    dec = decode_token(token)
    if not isinstance(dec.tape, PlainTape):
        raise SampleError("regenerate needs a plain (non-stateful) token")
    src = ChoiceSource(replay_tape=dec.tape)
    sp = src.begin_span(SpanKind.ARG)
    try:
        val = draw(src)
    except OverrunAbort as exc:
        raise SampleError("a sampled value exceeded the tape atom or span limit") from exc
    except FilterRejected as exc:
        raise SampleError("token does not match this generator (filter rejected on replay)") from exc
    src.end_span(sp)
    if src.output.atoms != dec.tape.atoms:
        raise SampleError("token does not match this generator (it reads different choices)")
    return val

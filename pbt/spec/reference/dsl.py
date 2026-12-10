"""Language-neutral fixture DSL: failure predicates and target scores (§13.2)."""

from __future__ import annotations
from dataclasses import dataclass, field
import math
from typing import Any, Callable, Dict, List, Optional, Tuple
from .gen import encode_json_value, gen_int, parse_dsl_float
from .gen_collections import eval_gen_spec, gen_string
from .prng import MASK64, SplitMix64, TAG_RUN_INDEX, derive_subseed
from .tape import (
    ChoiceAtom,
    ChoiceSource,
    FilterRejected,
    PlainTape,
    SpanKind,
    rank_to_value,
)


def eval_failure_predicate(val: Any, pred: Dict[str, Any]) -> Optional[Tuple[str, str, str]]:
    """Return FailureOrigin (property, operator, verdict) if val triggers the planted failure, else None."""
    op = pred["op"]
    origin = (
        str(pred.get("property", "default")),
        str(pred.get("operator", "assertion")),
        str(pred.get("verdict", "assertionFailed")),
    )
    if op == "intGe":
        return origin if int(val) >= int(pred["threshold"]) else None
    if op == "intLe":
        return origin if int(val) <= int(pred["threshold"]) else None
    if op == "intEq":
        return origin if int(val) == int(pred["value"]) else None
    if op == "firstGeOrSecondGe":
        return (
            origin
            if int(val[0]) >= int(pred["minFirst"]) or int(val[1]) >= int(pred["minSecond"])
            else None
        )
    if op == "reverseNotEqual":
        # Classic shrinking challenge #1: reverse(xs) == xs fails iff xs != list(reversed(xs))
        return origin if list(val) != list(reversed(val)) else None
    if op == "arraySumGe":
        return origin if len(val) >= int(pred.get("minCount", 1)) and sum(int(x) for x in val) >= int(pred["threshold"]) else None
    if op == "pairSumGe":
        return origin if (int(val[0]) + int(val[1])) >= int(pred["threshold"]) else None
    if op == "coupledEqualGe":
        return origin if int(val[0]) == int(val[1]) and int(val[0]) >= int(pred["threshold"]) else None
    if op == "hasDuplicate":
        return origin if len(val) != len(set(val)) else None
    if op == "notSorted":
        return origin if list(val) != sorted(val) else None
    if op == "nestedTotalLenGe":
        tot = sum(len(inner) for inner in val)
        return origin if tot >= int(pred["threshold"]) else None
    if op == "containsSubstring":
        return origin if str(pred["sub"]) in str(val) else None
    if op == "unicodeNonAscii":
        return origin if any(ord(ch) >= 128 for ch in str(val)) else None
    if op == "unicodeAstral":
        return origin if any(ord(ch) >= 0x10000 for ch in str(val)) else None
    if op == "floatGe":
        if math.isnan(val):
            return None
        return origin if float(val) >= float(pred["threshold"]) else None
    if op == "floatIsNan":
        return origin if math.isnan(val) else None
    if op == "recordConstraint":
        # e.g., active == True and count >= threshold and len(tag) >= minTagLen
        ok = (
            bool(val["active"]) is True
            and int(val["count"]) >= int(pred["minCount"])
            and len(str(val["tag"])) >= int(pred["minTagLen"])
        )
        return origin if ok else None
    if op == "flatMapDiffGe":
        # [lo, hi] where hi - lo >= threshold and lo >= minLo
        return origin if int(val[0]) >= int(pred["minLo"]) and (int(val[1]) - int(val[0])) >= int(pred["threshold"]) else None
    if op == "treeLeavesSumGe":
        def leaf_sum(node: Any) -> int:
            if isinstance(node, int):
                return node
            return sum(leaf_sum(c) for c in node["branch"])
        return origin if leaf_sum(val) >= int(pred["threshold"]) else None
    if op == "deepIntSumGe":
        def deep_sum(node: Any) -> int:
            if isinstance(node, bool):
                return 0
            if isinstance(node, int):
                return node
            if isinstance(node, dict):
                return sum(deep_sum(node[k]) for k in node)
            if isinstance(node, list):
                return sum(deep_sum(c) for c in node)
            return 0
        return origin if deep_sum(val) >= int(pred["threshold"]) else None
    if op == "bytesSumGe":
        return origin if sum(bytes(val)) >= int(pred["threshold"]) else None
    if op == "multiBug":
        for branch in pred["branches"]:
            res = eval_failure_predicate(val, branch)
            if res is not None:
                return res
        return None
    raise ValueError(f"unknown failurePredicate op: {op}")


def eval_target_score(val: Any, fn_spec: Dict[str, Any]) -> float:
    """Evaluate a declarative target score function (§13.2)."""
    op = str(fn_spec["op"])
    if op == "intVal":
        return float(int(val))
    if op == "negAbsDiff":
        return -abs(float(int(val)) - float(fn_spec["target"]))
    if op == "tupleElem":
        idx = int(fn_spec["index"])
        return float(int(val[idx]))
    if op == "pairWeightedSum":
        return float(fn_spec["w0"]) * float(int(val[0])) + float(fn_spec["w1"]) * float(int(val[1]))
    if op == "stringScalarLen":
        return float(len(str(val)))
    if op == "constantScore":
        return parse_dsl_float(fn_spec["value"])
    raise ValueError(f"unknown target score op: {op}")

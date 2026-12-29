"""Canonical shortlex ordering and 6-pass shrinker for PlainTape (§6)."""

from __future__ import annotations
from dataclasses import dataclass, field
from typing import Any, Callable, Dict, List, Optional, Set, Tuple
from .prng import MASK64
from .tape import (
    ChoiceAtom,
    PlainTape,
    Span,
    SpanKind,
)


def plain_key(t: PlainTape) -> Tuple[int, List[int]]:
    return (len(t.atoms), [a.rank for a in t.atoms])


def _build_halving_chunks(count: int) -> List[int]:
    chunks: List[int] = []
    ck = count // 2
    while ck >= 1:
        chunks.append(ck)
        ck //= 2
    if 1 not in chunks:
        chunks.append(1)
    return chunks


def _minimize_single_atom(
    get_atom: Callable[[], Optional[ChoiceAtom]],
    try_with_val: Callable[[int], bool],
    budget_ok: Callable[[], bool],
) -> None:
    a = get_atom()
    if a is None or a.value == a.shrink_toward:
        return
    z = a.shrink_toward
    if try_with_val(z):
        return

    def ray_bsearch() -> None:
        cur = get_atom()
        if cur is None or cur.value == cur.shrink_toward:
            return
        zc = cur.shrink_toward
        sign_dir = 1 if cur.value > zc else -1
        lo, hi = 1, abs(cur.value - zc)
        while lo < hi and budget_ok():
            mid = lo + (hi - lo) // 2
            c_now = get_atom()
            if c_now is None or c_now.value == c_now.shrink_toward:
                break
            cand_v = zc + sign_dir * mid
            if try_with_val(cand_v):
                c_after = get_atom()
                if c_after is None:
                    break
                hi = abs(c_after.value - c_after.shrink_toward)
            else:
                lo = mid + 1

    ray_bsearch()
    cur = get_atom()
    if cur is not None and cur.value < cur.shrink_toward and budget_ok():
        zc = cur.shrink_toward
        d = zc - cur.value
        max_v = MASK64 if cur.width == 0 else (cur.width - 1)
        if zc + d <= max_v and try_with_val(zc + d):
            ray_bsearch()


def _direct_collection_elems(spans: List[Span]) -> List[Tuple[Span, List[Span]]]:
    cols = [(idx, s) for idx, s in enumerate(spans) if s.kind == SpanKind.COLLECTION]
    result: List[Tuple[Span, List[Span]]] = []
    for c_pos, (c_idx, col) in enumerate(cols):
        col_len = col.end - col.start
        elems: List[Span] = []
        for s in spans:
            if s.kind != SpanKind.ELEM:
                continue
            if not (col.start <= s.start and s.end <= col.end):
                continue
            inner_cols = [
                other for j, (o_idx, other) in enumerate(cols)
                if j != c_pos
                and col.start <= other.start
                and other.end <= col.end
                and other.start <= s.start
                and s.end <= other.end
                and ((other.end - other.start) < col_len or ((other.end - other.start) == col_len and o_idx > c_idx))
            ]
            if not inner_cols:
                elems.append(s)
        if elems:
            result.append((col, elems))
    return result


def _delete_elems_candidate(
    atoms: List[ChoiceAtom], col: Span, elems: List[Span], i: int, chunk: int
) -> List[ChoiceAtom]:
    """Pass 3 splice of elems[i .. i + chunk - 1] (§6.2).

    A collection whose last element ends where the collection span ends drew no
    terminating continuation coin (it was full at max_len), so the splice also
    inserts the terminator ChoiceAtom(0, 2, 0) at the collection's end; otherwise
    replay would read the atom after the collection as a continuation coin.
    """
    del_start = elems[i].start
    del_end = elems[i + chunk - 1].end
    if elems[-1].end == col.end:
        return atoms[:del_start] + atoms[del_end : col.end] + [ChoiceAtom(0, 2, 0)] + atoms[col.end :]
    return atoms[:del_start] + atoms[del_end:]


def _swap_collection_elems(
    get_tape: Callable[[], Optional[PlainTape]],
    try_atoms: Callable[[List[ChoiceAtom]], bool],
    budget_ok: Callable[[], bool],
) -> None:
    tape0 = get_tape()
    if tape0 is None:
        return
    for _, elems in _direct_collection_elems(tape0.spans):
        for i in range(len(elems) - 1):
            if not budget_ok():
                break
            cur = get_tape()
            if cur is None:
                return
            e1, e2 = elems[i], elems[i + 1]
            if e1.end == e2.start and e2.end <= len(cur.atoms):
                s1 = cur.atoms[e1.start : e1.end]
                s2 = cur.atoms[e2.start : e2.end]
                k1 = (len(s1), [a.rank for a in s1])
                k2 = (len(s2), [a.rank for a in s2])
                if k2 < k1:
                    cand = cur.atoms[: e1.start] + s2 + s1 + cur.atoms[e2.end :]
                    if try_atoms(cand):
                        break


def _redistribute_tape_pairs(
    get_tape: Callable[[], Optional[PlainTape]],
    try_atoms: Callable[[List[ChoiceAtom]], bool],
    budget_ok: Callable[[], bool],
) -> None:
    init_t = get_tape()
    if init_t is None:
        return
    var_idxs = [ix for ix, a in enumerate(init_t.atoms) if a.width != 1]
    for p in range(len(var_idxs)):
        for q in range(p + 1, min(len(var_idxs), p + 5)):
            if not budget_ok():
                break
            i, j = var_idxs[p], var_idxs[q]
            cur = get_tape()
            if cur is None or j >= len(cur.atoms):
                break
            ai, aj = cur.atoms[i], cur.atoms[j]
            if ai.rank > 0 and aj.rank > 0 and ai.width == aj.width:
                c0 = list(cur.atoms)
                c0[i] = ai.with_rank(0)
                c0[j] = aj.with_rank(0)
                if not try_atoms(c0):
                    lo_d, hi_d = 1, min(ai.rank, aj.rank)
                    while lo_d <= hi_d and budget_ok():
                        cur = get_tape()
                        if cur is None or j >= len(cur.atoms):
                            break
                        mid_d = lo_d + (hi_d - lo_d + 1) // 2
                        ai_cur, aj_cur = cur.atoms[i], cur.atoms[j]
                        cap_d = min(ai_cur.rank, aj_cur.rank)
                        if mid_d > cap_d:
                            hi_d = cap_d
                            continue
                        cm = list(cur.atoms)
                        cm[i] = ai_cur.with_rank(ai_cur.rank - mid_d)
                        cm[j] = aj_cur.with_rank(aj_cur.rank - mid_d)
                        if try_atoms(cm):
                            nxt = get_tape()
                            if nxt is None or j >= len(nxt.atoms):
                                break
                            lo_d = 1
                            hi_d = min(nxt.atoms[i].rank, nxt.atoms[j].rank)
                            if hi_d == 0:
                                break
                        else:
                            hi_d = mid_d - 1

            cur = get_tape()
            if cur is not None and j < len(cur.atoms) and budget_ok():
                ai, aj = cur.atoms[i], cur.atoms[j]
                if ai.rank > 0 and ai.value > ai.shrink_toward:
                    avail = ai.value - ai.shrink_toward
                    headroom = (MASK64 - aj.value) if aj.width == 0 else ((aj.width - 1) - aj.value)
                    max_d = min(avail, headroom)
                    if max_d >= 1:
                        ct = list(cur.atoms)
                        ct[i] = ChoiceAtom(ai.value - max_d, ai.width, ai.shrink_toward)
                        ct[j] = ChoiceAtom(aj.value + max_d, aj.width, aj.shrink_toward)
                        if not try_atoms(ct) and max_d > 1:
                            lo_t, hi_t = 1, max_d - 1
                            while lo_t <= hi_t and budget_ok():
                                cur = get_tape()
                                if cur is None or j >= len(cur.atoms):
                                    break
                                mid_t = lo_t + (hi_t - lo_t + 1) // 2
                                ai_c, aj_c = cur.atoms[i], cur.atoms[j]
                                if ai_c.value <= ai_c.shrink_toward:
                                    break
                                av_c = ai_c.value - ai_c.shrink_toward
                                hr_c = (MASK64 - aj_c.value) if aj_c.width == 0 else ((aj_c.width - 1) - aj_c.value)
                                cap_t = min(av_c, hr_c)
                                if mid_t > cap_t:
                                    hi_t = cap_t
                                    continue
                                cm = list(cur.atoms)
                                cm[i] = ChoiceAtom(ai_c.value - mid_t, ai_c.width, ai_c.shrink_toward)
                                cm[j] = ChoiceAtom(aj_c.value + mid_t, aj_c.width, aj_c.shrink_toward)
                                if try_atoms(cm):
                                    nxt = get_tape()
                                    if nxt is None or j >= len(nxt.atoms):
                                        break
                                    lo_t = 1
                                    ai_n, aj_n = nxt.atoms[i], nxt.atoms[j]
                                    av_n = (ai_n.value - ai_n.shrink_toward) if ai_n.value > ai_n.shrink_toward else 0
                                    hr_n = (MASK64 - aj_n.value) if aj_n.width == 0 else ((aj_n.width - 1) - aj_n.value)
                                    hi_t = min(av_n, hr_n)
                                    if hi_t == 0:
                                        break
                                else:
                                    hi_t = mid_t - 1

            cur = get_tape()
            if q == p + 1 and cur is not None and j < len(cur.atoms) and budget_ok():
                ai, aj = cur.atoms[i], cur.atoms[j]
                if ai.rank > 0 and aj.width != 1:
                    j_max = MASK64 if aj.width == 0 else (aj.width - 1)
                    cb0 = list(cur.atoms)
                    cb0[i] = ai.with_rank(0)
                    cb0[j] = ChoiceAtom(j_max, aj.width, aj.shrink_toward)
                    if not try_atoms(cb0) and ai.value > ai.shrink_toward and budget_ok():
                        cur2 = get_tape()
                        if cur2 is not None and j < len(cur2.atoms):
                            ai2, aj2 = cur2.atoms[i], cur2.atoms[j]
                            if ai2.value > ai2.shrink_toward and aj2.width != 1:
                                j_max2 = MASK64 if aj2.width == 0 else (aj2.width - 1)
                                cb1 = list(cur2.atoms)
                                cb1[i] = ChoiceAtom(ai2.value - 1, ai2.width, ai2.shrink_toward)
                                cb1[j] = ChoiceAtom(j_max2, aj2.width, aj2.shrink_toward)
                                try_atoms(cb1)


@dataclass
class ShrinkResult:
    best_tape: Any
    best_value: Any
    trials: int
    secondary: Dict[Tuple[str, str, str], Tuple[Any, Any]] = field(default_factory=dict)
    duplicates: int = 0


def shrink_plain(
    initial_tape: PlainTape,
    initial_value: Any,
    target_origin: Tuple[str, str, str],
    run_candidate: Callable[[PlainTape], Tuple[Optional[Tuple[str, str, str]], PlainTape, Any]],
    max_trials: int = 1000,
    max_stalls: int = 200,
) -> ShrinkResult:
    best_tape = initial_tape.clone()
    best_val = initial_value
    best_k = plain_key(best_tape)
    seen: Set[Tuple[Tuple[int, int, int], ...]] = {
        tuple((a.value, a.width, a.shrink_toward) for a in best_tape.atoms)
    }
    trials = 0
    duplicates = 0
    stalls = 0
    secondary: Dict[Tuple[str, str, str], Tuple[PlainTape, Any]] = {}
    # Duplicate proposals charge neither trials nor stalls (no property
    # run happens for them), but the candidate was still constructed, so
    # they share a separate budget: four per allowed trial and twenty per
    # allowed stall, matching the Rust core. Without it, a pass over a
    # tape with many identical elements constructs a fresh candidate per
    # position per chunk and the work grows with the input size alone.
    duplicate_budget = max(4 * max_trials, 20 * max_stalls)

    def budget_ok() -> bool:
        return trials < max_trials and stalls < max_stalls and duplicates < duplicate_budget

    def try_atoms(cand_atoms: List[ChoiceAtom]) -> bool:
        nonlocal best_tape, best_val, best_k, trials, duplicates, stalls
        if not budget_ok():
            return False
        sig = tuple((a.value, a.width, a.shrink_toward) for a in cand_atoms)
        if sig in seen:
            duplicates += 1
            return False
        seen.add(sig)
        trials += 1
        origin, eff_tape, val = run_candidate(PlainTape(cand_atoms, []))
        eff_sig = tuple((a.value, a.width, a.shrink_toward) for a in eff_tape.atoms)
        seen.add(eff_sig)
        if origin is None:
            stalls += 1
            return False
        if origin != target_origin:
            stalls += 1
            if len(secondary) < 4 or origin in secondary:
                if origin not in secondary or plain_key(eff_tape) < plain_key(secondary[origin][0]):
                    secondary[origin] = (eff_tape.clone(), val)
            return False
        ek = plain_key(eff_tape)
        if ek < best_k:
            best_tape = eff_tape.clone()
            best_val = val
            best_k = ek
            stalls = 0
            return True
        stalls += 1
        return False

    def delete_collection_elems(mandatory: bool) -> None:
        col_changed = True
        while col_changed and budget_ok():
            col_changed = False
            for col, elems in _direct_collection_elems(best_tape.spans):
                # A mandatory element starts with a width-1 slot marker; an empty
                # element has no atom of its own.
                optional = [
                    e
                    for e in elems
                    if e.start >= e.end or e.start >= len(best_tape.atoms) or best_tape.atoms[e.start].width != 1
                ]
                if not mandatory:
                    elems = optional
                elif len(optional) == len(elems):
                    continue
                for chunk in _build_halving_chunks(len(elems)):
                    i = len(elems) - chunk
                    # Deleted atom interval of the previous position in
                    # this scan. When the gap slices match, this splice
                    # equals the previous one (the suffix is shared), so
                    # its candidate is already seen and would be rejected
                    # without running: skip constructing it. The tape
                    # does not change during the scan unless accepted.
                    prev_del = None
                    while i >= 0 and budget_ok():
                        cur_del = (elems[i].start, elems[i + chunk - 1].end)
                        if prev_del is not None and (
                            best_tape.atoms[cur_del[0] : prev_del[0]]
                            == best_tape.atoms[cur_del[1] : prev_del[1]]
                        ):
                            prev_del = cur_del
                            i -= 1
                            continue
                        prev_del = cur_del
                        cand = _delete_elems_candidate(best_tape.atoms, col, elems, i, chunk)
                        if try_atoms(cand):
                            col_changed = True
                            break
                        i -= 1
                    if col_changed:
                        break
                if col_changed:
                    break

    while budget_ok():
        prev_k = best_k

        # Pass 2: ZeroSpans (pre-order)
        idx = 0
        while idx < len(best_tape.spans) and budget_ok():
            s = best_tape.spans[idx]
            if s.kind in (SpanKind.ARG, SpanKind.COLLECTION, SpanKind.ALT, SpanKind.CUSTOM):
                sub = best_tape.atoms[s.start : s.end]
                if any(a.rank > 0 for a in sub):
                    cand = best_tape.atoms[: s.start] + [a.with_rank(0) for a in sub] + best_tape.atoms[s.end :]
                    if try_atoms(cand):
                        idx = 0
                        continue
            idx += 1

        # Pass 3: DeleteCollectionElements, optional elements only
        delete_collection_elems(mandatory=False)

        # Pass 4: MinimizeAtoms
        a_idx = 0
        while a_idx < len(best_tape.atoms) and budget_ok():
            def get_a(ix: int = a_idx) -> Optional[ChoiceAtom]:
                return best_tape.atoms[ix] if ix < len(best_tape.atoms) else None

            def try_v(nv: int, ix: int = a_idx) -> bool:
                if ix >= len(best_tape.atoms):
                    return False
                cur_a = best_tape.atoms[ix]
                cand_l = list(best_tape.atoms)
                cand_l[ix] = ChoiceAtom(nv, cur_a.width, cur_a.shrink_toward)
                return try_atoms(cand_l)

            _minimize_single_atom(get_a, try_v, budget_ok)
            a_idx += 1

        # Pass 5 & Pass 6: SwapAndSortAdjacent & RedistributeIntPairs
        _swap_collection_elems(lambda: best_tape, try_atoms, budget_ok)
        _redistribute_tape_pairs(lambda: best_tape, try_atoms, budget_ok)

        # Pass 3 again, now with the mandatory elements
        delete_collection_elems(mandatory=True)

        if best_k == prev_k:
            break

    return ShrinkResult(
        best_tape=best_tape, best_value=best_val, trials=trials, secondary=secondary, duplicates=duplicates
    )

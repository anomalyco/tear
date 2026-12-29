# §6. Shrinking

## §6.1 Canonical Shortlex Order Over Plain Tapes

Inspired by Hypothesis's Conjecture choice-sequence reducer (MacIver & Donaldson, ECOOP 2020), shrinking edits the recorded tape directly, re-executes the test, and accepts a candidate **if and only if**:
1. the candidate reproduces the target `FailureOrigin` (§6.4), AND
2. the candidate's **re-recorded effective output tape** $A$ is strictly simpler than the current best tape $B$ ($A prec B$) under the canonical shortlex total order on rank projections.

### Plain Tape Key (`plain_key(T)`)
```text
plain_key(T: PlainTape) = (
    T.atoms.len(),
    [atom_rank(a.value, a.width, a.shrink_toward) for a in T.atoms]
)
```
$A prec B iff 	ext{plain_key}(A) < 	ext{plain_key}(B)$ lexicographically.

Because $prec$ is a strict well-founded order (finite tuple of natural numbers bounded by the initial failing tape), shrinking **cannot cycle** and is guaranteed to terminate.

---

## §6.2 Fixed Pass Pipeline and Candidate Enumeration Order

During Phase 5, the shrinker loops over the fixed pass pipeline below until a full sweep makes **zero** accepted improvements (fixpoint) or a budget cap (§6.3) is reached:

*(Changed in [D29](../DECISIONS.md#d29): Passes 0 (`NormalizeStatefulHeader`) and 1 (`DeleteStepChunks`) worked on stateful tapes only. Stateful tapes now belong to model-based testing (`crates/tear-mbt-core`), which keeps those passes; the remaining passes keep their numbers.)*

### Pass 2 — `ZeroSpans`
Iterate `span_idx = 0 .. best_tape.spans.len() - 1` in **pre-order** (largest outer spans first):
- Let `s = best_tape.spans[span_idx]`. If `s.kind` is in `{Arg, Collection, Alt, Custom}` and any atom in `s.start .. s.end` has `rank > 0`:
  - Propose replacing every atom `a` in `s.start .. s.end` with `a.with_rank(0)`.
  - Because an accepted shrink replaces `best_tape` with the re-recorded effective tape (invalidating prior `spans`), immediately reset `span_idx = 0` and restart the pre-order scan over `best_tape.spans`.
  - *(Note: On a `Collection` span, setting the first optional continuation coin to rank `0` immediately truncates the collection to `min_len` minimal elements on replay!)*

### Pass 3 — `DeleteCollectionElements`
Identify every `Collection` span `C` on `best_tape.spans` and its direct child `Elem` spans `[E_0, ..., E_{m-1}]` (an `Elem` span `E` is a direct child of `C` iff `C` is the innermost `Collection` span enclosing `E`). An `Elem` span is *mandatory* if its first atom has `width == 1` (the slot marker of §4.6) and *optional* otherwise; an empty `Elem` span has no atom and is optional. In this pass `[E_0, ..., E_{m-1}]` are the optional ones only; the mandatory ones wait for the late run below. *(changed in [D36](../DECISIONS.md#d36))*
- For `chunk` in `[m // 2, ..., 2, 1]` (halving down to `1`):
  - Scan back-to-front `i = m - chunk` down to `0`: propose splicing out `atoms[E_i.start .. E_{i + chunk - 1}.end]`!
  - **Full collections:** if `E_{m-1}.end == C.end`, the collection drew no terminating continuation coin (it stopped at `max_len`, or `set`/`map` stopped on `dup_streak`), so replaying the bare splice would read the atom after `C` as a continuation coin and shift every later draw. In that case the candidate is `atoms[0 .. E_i.start] + atoms[E_{i + chunk - 1}.end .. C.end] + [ChoiceAtom(0, width = 2, shrink_toward = 0)] + atoms[C.end ..]`: the same splice plus a terminator coin at the collection's end. Otherwise the candidate is the bare splice. *(changed in [D19](../DECISIONS.md#d19): the terminator coin is appended when deleting from a full collection.)*
  - **Skip rule:** In a delete scan the tape does not change unless a candidate is accepted (which ends the scan), so a position whose splice equals the previous position's candidate is skipped before construction. Let `cur` and `prev` be the deleted atom intervals of the current and previous positions (`cur.start <= prev.start` and `cur.end <= prev.end`). The splices are equal exactly when `atoms[cur.start .. prev.start] == atoms[cur.end .. prev.end]`. A skipped position builds no candidate, so it charges neither `trials`, `stalls`, nor the duplicate budget (§6.3). *(changed in [D35](../DECISIONS.md#d35): the skip is stated here so the duplicate budget is not charged for candidates that are never built.)*
  - Whenever a splice is accepted, immediately break out and recompute all `(C, elems)` groups from the updated `best_tape.spans`, repeating until a full pass across all collections accepts no deletion.

### Pass 4 — `MinimizeAtoms` *(all atoms, ray-monotonic binary search + sign mirror)*
Because `atom_rank` interleaves `z + d` (odd ranks) and `z - d` (even ranks), binary-searching interleaved ranks directly would test opposite-sign values at `mid` and miss monotonic thresholds on negative values. Instead, `MinimizeAtoms` MUST search monotonically along the current sign ray toward `z = atom.shrink_toward` and then test the positive mirror:
1. If `atom.value == z`, continue.
2. **Zero fast path:** Propose `value = z` (rank `0`). If accepted, move to next slot.
3. **Ray binary search:** Let `dist = |atom.value - z|` and `dir = +1` if `atom.value > z` else `-1`. Binary search `lo = 1, hi = dist`:
   - `mid = lo + (hi - lo) // 2`; propose `value = z + dir * mid`.
   - If accepted, update `hi = |new_value - z|`; else `lo = mid + 1`.
4. **Positive mirror check:** If the current best `atom.value < z`, let `d = z - atom.value` and `mirror = z + d`. If `mirror` is within `width`, propose `value = mirror` (which has smaller rank `2*d - 1 < 2*d`), and if accepted, repeat Step 3 along `dir = +1`.

### Pass 5 — `SwapAndSortAdjacent`
**Collection elements:** Compute `direct_collection_elems(best_tape.spans)`. For each `Collection` span's direct child `Elem` spans `[E_0, ..., E_{m-1}]`, for `i = 0 .. m - 2`: let `ranks(E) = [a.rank for a in atoms[E.start .. E.end]]`. If `(E_{i+1}.len, ranks(E_{i+1})) < (E_i.len, ranks(E_i))` and `E_i.end == E_{i+1}.start` and `E_{i+1}.end <= best_tape.atoms.len()`, propose swapping the two contiguous atom slices `atoms[E_i.start .. E_i.end]` and `atoms[E_{i+1}.start .. E_{i+1}.end]`; if accepted, break out of that collection's inner `i` loop (since `best_tape` was replaced).

### Pass 6 — `RedistributeIntPairs` *(coupled lowering & sum-preserving mass transfer)*
Within the `PlainTape`, snapshot `var_idxs = [idx for idx, a in enumerate(best_tape.atoms) if a.width != 1]` at the start of Pass 6. For `p = 0 .. var_idxs.len() - 1` and `q = p + 1 .. min(var_idxs.len() - 1, p + 4)`, let `i = var_idxs[p], j = var_idxs[q]` (stopping the inner `q` loop if `j >= best_tape.atoms.len()`):
1. **Coupled lowering (e.g. `x == y && x >= 10`):** Read live `(ai, aj) = (best_tape.atoms[i], best_tape.atoms[j])`. If `ai.rank > 0 && aj.rank > 0 && ai.width == aj.width`:
   - Try setting both `i` and `j` to rank `0`.
   - If rejected, binary search remaining rank reduction `lo = 1, hi = min(ai.rank, aj.rank)` while `lo <= hi`:
     - Use upper midpoint `mid = lo + (hi - lo + 1) // 2`. Re-read live `(ai_c, aj_c) = (best_tape.atoms[i], best_tape.atoms[j])` and `cap = min(ai_c.rank, aj_c.rank)`; if `mid > cap`, set `hi = cap` and continue.
     - Propose `(ai_c.with_rank(ai_c.rank - mid), aj_c.with_rank(aj_c.rank - mid))`. If accepted, rebase `lo = 1, hi = min(best_tape.atoms[i].rank, best_tape.atoms[j].rank)` (breaking if `hi == 0`); if rejected, set `hi = mid - 1`.
2. **Mass transfer `i -> j` (e.g. `a + b >= 1000`):** Read live `(ai, aj) = (best_tape.atoms[i], best_tape.atoms[j])`. If `ai.rank > 0` and `ai.value > ai.shrink_toward`:
   - Let `avail = ai.value - ai.shrink_toward`, and `headroom(a) = (0xFFFFFFFFFFFFFFFF - a.value) if a.width == 0 else ((a.width - 1) - a.value)`.
   - Let `max_d = min(avail, headroom(aj))`. If `max_d >= 1`:
     - Try `d = max_d` first; if rejected and `max_d > 1`, binary search `lo = 1, hi = max_d - 1` while `lo <= hi`:
       - Use upper midpoint `mid = lo + (hi - lo + 1) // 2`. Re-read live `(ai_c, aj_c)`; if `ai_c.value <= ai_c.shrink_toward`, break; let `cap = min(ai_c.value - ai_c.shrink_toward, headroom(aj_c))`; if `mid > cap`, set `hi = cap` and continue.
       - Propose `(ai_c.value - mid, aj_c.value + mid)`. If accepted, rebase `lo = 1, hi = min(best_tape.atoms[i].value - best_tape.atoms[i].shrink_toward, headroom(best_tape.atoms[j]))` (breaking if `hi == 0`); if rejected, set `hi = mid - 1`.
3. **Lexicographic borrow `i -> i + 1` (crosses float exponent, `oneOf` branch, and full-width $2^{64}$ cliffs):** When `q == p + 1` (`j` is the next variable atom after `i`), `atoms[i].rank > 0`, and `atoms[j].width != 1`: let `j_max = 0xFFFFFFFFFFFFFFFF` if `atoms[j].width == 0` else `atoms[j].width - 1` *(changed in M1.5: full-width `width == 0` atoms are included via `width != 1` with `j_max = 0xFFFFFFFFFFFFFFFF`)*. Propose `(atoms[i].with_rank(0), value_j = j_max)`, and if rejected and `atoms[i].value > atoms[i].shrink_toward`, re-read live `(ai2, aj2)` and (if `ai2.value > ai2.shrink_toward && aj2.width != 1`) propose `(value_i = ai2.value - 1, value_j = 0xFFFFFFFFFFFFFFFF if aj2.width == 0 else aj2.width - 1)`. Because `rank_i` strictly decreases, the candidate is strictly shortlex-smaller, allowing subsequent Pass 4 sweeps to binary-search `atoms[j]` (for example shrinking `float64` `2.0` `[exp=1024, mant=0]` across the exponent boundary to `1.9999999999999998` and then to `1.5`, or borrowing across a `(hi, u64)` boundary).

### Pass 3, late run — mandatory elements
After Pass 6, run Pass 3 again with `[E_0, ..., E_{m-1}]` taken to be all direct child `Elem` spans, mandatory and optional, over only those collections that have at least one mandatory element. Replay draws a mandatory element whatever the tape says, so deleting one mostly shifts later values: it shortens the tape only when optional elements follow or a draw was a rejected duplicate. Running these last keeps a long collection from spending the stall budget before Pass 4. *(added in [D36](../DECISIONS.md#d36))*

---

## §6.3 Termination, Memoization, and Trial/Stall Budgets

- **Deduplication cache:** Maintain a hash set of canonical atom sequences already evaluated during the current shrink session; if a proposed candidate matches an already-rejected sequence, skip re-running it without charging `trials` or `stalls`.
- **Budgets:** Stop shrinking when a full sweep (Passes 2–6, then the late Pass 3 run) accepts `0` candidates, OR `trials >= profile.max_shrink_trials` (`1_000` in `pr`), OR `consecutive_stalls >= profile.max_shrink_stalls` (`200` in `pr`). Reset `consecutive_stalls = 0` on every accepted shrink. Duplicates charge neither `trials` nor `stalls` but charge a separate cumulative duplicate budget of `max(4*profile.max_shrink_trials, 20*profile.max_shrink_stalls)` that never resets, and shrinking stops when that budget is exhausted.
- **Usage errors:** a candidate whose property run is a usage error (for example `target(NaN)` reached only by a smaller input) counts as non-failing: the shrinker keeps going rather than stopping the run *([D30](../DECISIONS.md#d30))*.

---

## §6.4 Failure Identity (`FailureOrigin`) and Multi-Bug Harvesting

Every failure has a canonical **`FailureOrigin`**:

```text
struct FailureOrigin {
    property: str,   // "default"
    operator: str,   // "assertion" | "defect"
    verdict: str,    // "assertionFailed" | "defect"
}
```

A failed assertion has `operator: "assertion"` and `verdict: "assertionFailed"`; an unexpected exception or panic has `operator: "defect"` and `verdict: "defect"`. The fields stay strings so the failure database format (§8.1) is unchanged.

### Multi-Bug Harvesting Rule
If a shrink trial for `Origin_1` fails with a **different** `Origin_2 != Origin_1`:
1. The trial is **rejected** for `Origin_1` (so `Origin_1` is never hijacked by an easier shallow bug).
2. `Origin_2`'s `(tape, report)` is recorded in `secondary_bugs[Origin_2]` (admitting the first `MAX_SECONDARY_BUGS = 4` distinct secondary `FailureOrigin`s encountered; once 4 distinct origins are tracked, any new 5th origin is ignored, while already-tracked origins continue to update whenever a shortlex-simpler effective tape is seen).
3. After `Origin_1` finishes shrinking, harvested secondary bugs MUST be iterated in **UTF-8 code-unit lexicographic order of `(property, operator, verdict)`**: each `Origin_2` is shrunk with `max_shrink_trials // 4` budget (and `max_shrink_stalls` stall cap), persisted to `.tear-failures/<test-id>.jsonl`, and emitted in that exact lexicographic order in both `Other failures discovered while shrinking` (§12.2) and `secondaryMinimalValues` (§13.1)!

---

## §6.5 Confirmation Replay and Flaky-Failure Detection

Before running the first pass on an initial failure `(seed, initial_tape, Origin_1)`:
1. Re-run `initial_tape` once from scratch in Replay Mode on a fresh fixture/setup.
2. If the confirmation replay **passes** (or fails with `Origin_2 != Origin_1`):
   - Abort shrinking immediately.
   - Persist `initial_tape` to `.tear-failures/<test-id>.jsonl` with `"flaky": true`.
   - Fail the test with `HealthCheck::FlakyFailure`, printing the native `PBT_REPLAY=tpbt2_...` replay command (§12.2) *(changed in [D31](../DECISIONS.md#d31): no VM replay command)*.

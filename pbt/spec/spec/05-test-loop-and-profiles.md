# §5. Test Execution Loop, Profiles, and Targeting

## §5.1 Five-Phase Execution Order

Every property execution MUST run its phases in the exact order below (unless `PBT_REPLAY` is set or profile is `"replay"`, in which case ONLY the single specified token runs with zero search and zero shrinking):

1. **Phase 1 — Explicit Examples (`.example(...)`):**
   - Executed in registration order, deterministically, with no PRNG draws.
   - If an example is marked `xfail` (`expectedFailure = true`):
     - If it fails, that failure is expected and execution proceeds to the next example.
     - If it passes, the property MUST fail immediately with `UnexpectedPass` (the regression guard is stale or the bug was fixed).
     - If `assume` rejects it, the property MUST fail immediately with a message saying that `assume` rejected the example.
   - If a normal example fails, execution stops immediately and reports the failure (no shrinking is performed on user-pinned literal values).
2. **Phase 2 — Failure Database Replay (`.tear-failures/<test-id>.jsonl`):**
   - Loads persisted `tpbt2_` tokens for `<test-id>` in file order (§8.1).
   - Replays each token in Replay Mode (`bias_enabled = false`).
   - If any entry still fails, the engine transitions **immediately to Phase 5 (Shrinking)** on that entry (in case new shrink passes or code changes allow a smaller witness), updates the entry, and reports the failure.
   - Entries that now pass, are rejected, whose tape no longer fits the generator (the replay draw aborts) or whose token no longer decodes are pruned from `.tear-failures/<test-id>.jsonl` only after the **entire** test run (all phases) passes (§8.1).
   - The origin of every entry replayed here (whatever the outcome) is **stale** for the rest of the run: a new failure with that origin replaces the entry in Phase 5 even when its tape isn't shortlex-simpler (§8.1.4) *([D30](../DECISIONS.md#d30))*.
3. **Phase 3 — Seeded Random Exploration:**
   - Master `seed: u64` comes from `PBT_SEED` (if set), explicit test config `seed` (if set), or 64 bits of OS cryptographic entropy (printed on failure so any run can be reproduced).
   - Runs until `valid_runs == profile.max_runs` (or a failure occurs, or a health check trips):
     - Trial index `attempt` (`0, 1, 2, ...`) uses trial PRNG seed `derive_subseed(master_seed, u64(attempt), TAG_RUN_INDEX)`.
     - If the trial raises `FilterRejected` / `assume(false)`, `rejected_runs += 1` and `valid_runs` is unchanged (§5.3).
     - If the trial passes, `valid_runs += 1`, its coverage and `collect()` statistics are merged, and any `target(score, label)` observations update the archive (§5.4).
     - If the trial fails, execution transitions **immediately to Phase 5 (Shrinking)** with `trial_seed = derive_subseed(master_seed, u64(attempt), TAG_RUN_INDEX)` recorded as the `tpbt2_` token seed (§7.1).
4. **Phase 4 — Guided Targeting (`target(score, label)` Hill-Climbing):**
   - Runs **only** if at least one `target(score, label)` call was recorded during Phase 3 AND `profile.target_steps > 0`.
   - Executes up to `profile.target_steps` hill-climbing mutations (§5.4). If any mutated tape fails the property at step `step`, execution transitions **immediately to Phase 5 (Shrinking)** with `trial_seed = derive_subseed(master_seed, u64(step), TAG_TARGET)` recorded as the `tpbt2_` token seed (§7.1).
5. **Phase 5 — Confirmation Replay & Shrinking (on Failure) OR Coverage Checks (on Pass):**
   - **On Failure:** Runs 1 confirmation replay (§6.5), shrinks via the 6-pass pipeline (§6.2), shrinks any secondary harvested bugs (§6.4), persists failing tokens to `.tear-failures/`, and fails the host test with the canonical report (§12.2).
   - **On Pass (0 failures across Phases 1–4):** Evaluates declared coverage requirements (`cover`, §8.4). If they hold, prunes resolved entries from `.tear-failures/<test-id>.jsonl`.

---

## §5.2 Built-In Profiles (`pr`, `nightly`, `replay`) and Custom Overrides

All three implementations MUST provide these exact built-in profile defaults:

| Parameter | `pr` (Default) | `nightly` | `replay` | Description |
|---|---|---|---|---|
| `max_runs` | `100` | `1_000` | `1` | Valid random trials in Phase 3 |
| `target_steps` | `50` | `250` | `0` | Hill-climbing trials in Phase 4 |
| `max_shrink_trials` | `1_000` | `5_000` | `0` | Total trial cap in Phase 5 |
| `max_shrink_stalls` | `200` | `500` | `0` | Consecutive non-accepting trials before stopping shrink |
| `slow_case_ms` | `2_000` | `10_000` | `disabled` | Per-trial wall-clock threshold for `TooSlow` health check |
| `total_generation_timeout_ms` | `30_000` | `disabled` | `disabled` | Wall-clock budget for all of Phase 3 before `TooSlow` (§8.2) *([D30](../DECISIONS.md#d30))* |

Precedence order (highest wins): `PBT_REPLAY` / `PBT_SEED` / `PBT_PROFILE` env vars (§12.1) > per-test code overrides > built-in `pr` defaults. A `PBT_REPLAY` token runs under the `replay` profile itself, whatever `PBT_PROFILE` names: an unknown or otherwise unregistered name MUST NOT turn a replay into an `InvalidProfile` usage error.

`max_runs` is resolved in this order *(added in [D23](../DECISIONS.md#d23))*:
1. `PBT_REPLAY` set (or profile `replay`): `1`.
2. `PBT_MAX_RUNS=<n>` set: `n`, replacing the profile's value (including a `PBT_PROFILE` profile's) and any per-test `runs` / `maxRuns` in code.
3. `PBT_PROFILE` set: that profile's `max_runs`.
4. Per-test `runs` / `maxRuns` in code, else the configured profile's `max_runs`.

Every other profile parameter keeps the rule above; `PBT_MAX_RUNS` changes only the run count (`max_attempts = max_runs * 10`, §5.3, follows it).

---

## §5.3 `assume` Filtering and Rejection Accounting

Calling `assume(cond)` with `cond == false` (or exhausting `filter` / `set` retries) aborts the current trial immediately as `Invalid` (`FilterRejected`):
- `collect()` labels and coverage hits recorded earlier in the aborted trial MUST be **discarded** (never merged into batch totals).
- During Phase 3, the engine enforces two exact rejection thresholds (§8.2):
  1. **Early starvation guard:** If `attempt >= 50` and `valid_runs == 0`, fail immediately with `HealthCheck::FilterTooMuch`.
  2. **Sustained > 90% rejection guard:** If `attempt >= 100` and `rejected_runs * 10 > attempt * 9` (i.e. rejection rate strictly exceeds `90%`), fail immediately with `HealthCheck::FilterTooMuch`.
  3. **Absolute attempt cap:** `max_attempts = max_runs * 10`.

---

## §5.4 Guided Hill-Climbing (`target(score, label)`)

Inspired by Hypothesis's targeted property-based testing (Löscher & Sagonas, ISSTA 2017):

- A test MAY call `target(score: f64, label: str = "default")` one or more times per trial.
- `score` MUST be finite (`isFinite(score)` — i.e., `NaN`, `+Inf`, and `-Inf` MUST each raise an immediate usage error; changed in M1.5: `+Inf` and `-Inf` also raise an immediate usage error alongside `NaN`). Normalize `-0.0` to `+0.0`. Higher scores are better (maximization). If the same `label` is reported multiple times in one trial, the **maximum** score for that `label` in the trial is kept. Rejected or failing trials discard uncommitted `target()` observations from that trial.
- **Archive:** Maintain per `label` the best `(score, tape)` seen so far (tie-breaking equal `score` in favor of the shortlex-simpler effective `tape`).
- **Phase 4 Mutation Step (`step = 0 .. target_steps - 1`):**
  1. Sort active archive keys in UTF-8 code-unit (ASCII lexicographic) order into `labels`, select `chosen_label = labels[step % labels.len()]`, and clone `cand = archive[chosen_label].tape` *(changed in M1.5: `labels` sorted UTF-8 lexicographically rather than map-insertion or hash order)*.
  2. Collect `mutable_idxs = [i for i in 0 .. cand.atoms.len() - 1 if cand.atoms[i].width != 1]`. If `mutable_idxs` is empty, skip this `step` (`continue` to `step + 1` without running a duplicate trial; *changed in M1.5: unmutable base tapes skip the step rather than re-running unchanged or aborting Phase 4*).
  3. Compute `mut_seed = derive_subseed(master_seed, u64(step), TAG_TARGET)` where `TAG_TARGET = 0x0000544152474554` (§2.3) and initialize `mut_rng = SplitMix64(mut_seed)` *(changed in M1.5: argument order fixed to `(master_seed, u64(step), TAG_TARGET)` matching §2.3's `(base_seed, index, stream_tag)` signature)*.
  4. Pick `atom_idx = mutable_idxs[below(mut_rng, u64(mutable_idxs.len()))]`, let `a = cand.atoms[atom_idx]`, `max_val = 0xFFFFFFFFFFFFFFFF` if `a.width == 0` else `a.width - 1`, and draw `mode = below(mut_rng, 7)`:
     - `mode` in `0..=5`: let `delta = [+1, -1, +2, -2, +8, -8][mode]` and **clamp** (saturate) `new_val = clamp(int(a.value) + delta, 0, max_val)` *(changed in M1.5: signed deltas clamp to `[0, max_val]`, never wrap)*.
     - `mode == 6`: draw `new_val = below(mut_rng, a.width)`.
     Set `cand.atoms[atom_idx] = ChoiceAtom(new_val, a.width, a.shrink_toward)` (with `cand.spans = []`).
  5. Re-run the property against `cand` in Replay Mode with `fallback_rng = mut_rng` (using the **same** `mut_rng` instance after step 4's draws) for any over-run draws (§2.6 Rule 3). `collect()` calls during Phase 4 are not added to Phase 3 statistics. If the trial passes, update the archive using the re-recorded effective output tape `src.output` for every `label` whose score strictly improves (or ties with a shortlex-simpler effective tape). If the trial fails, transition immediately to Phase 5 with `trial_seed = mut_seed` and `initial_tape = src.output`.

---

## §5.5 Drawing Values Without a Property (`sample`, `regenerate`)

*(Added in [D26](../DECISIONS.md#d26).)* Generators are also used to build data (corpora, fixtures, demo inputs) outside any test runner. Two library functions make that a first-class use instead of a property that never fails:

```text
function sample(gen, seed: u64, count: usize) -> [Sample]:
    samples = []
    attempt = 0
    max_attempts = count * 10
    while samples.len() < count:
        if attempt >= max_attempts:
            raise SampleError::FilterTooMuch          // the generator's filters reject too much
        trial_seed = derive_subseed(seed, u64(attempt), TAG_RUN_INDEX)
        attempt += 1
        src = ChoiceSource(rng = SplitMix64(trial_seed), bias_enabled = true)
        arg = src.begin_span(SpanKind::Arg)
        try:
            value = gen(src)
        except FilterRejected:
            continue                                   // DataTooLarge (§8.2) is raised as an error
        src.end_span(arg)
        samples.push({
            value,
            token: encode_token(trial_seed, src.output),   // §7, plain tape
            labels: distinct(src.labels),                   // first-seen order (§4.7 item 10)
        })
    return samples

function regenerate(gen, token) -> value:
    dec = decode_token(token)                          // §7.4 errors propagate
    require dec.tape is a PlainTape
    src = ChoiceSource(replay_tape = dec.tape)          // no fallback rng
    arg = src.begin_span(SpanKind::Arg)
    value = gen(src)                                   // FilterRejected -> "token does not match"
    src.end_span(arg)
    require src.output.atoms == dec.tape.atoms         // else "token does not match this generator"
    return value
```

- **Determinism.** `sample` is Phase 3 (§5.1) with no property body: the same seed gives the same values, tokens and labels in every language, and value `i` is the argument of the `i`-th valid Phase 3 trial of a one-generator property run with master seed `seed` whose body never calls `assume(false)`. Its token is the token that trial would get if it failed before shrinking.
- **Tokens.** Sample tokens are ordinary `tpbt2_` plain tokens (§7): `PBT_REPLAY` replays one through a one-argument property, and `regenerate` returns the value. `regenerate` refuses a token whose atoms the generator does not read back exactly, so a token from another generator, or from a generator that has changed, fails loudly instead of returning a different value.
- **Seeds.** `seed` is any `u64`; TypeScript accepts a non-negative safe-integer `number` or a `bigint`.
- **Fixtures.** `tokens` family, `mode: "sample"` (§13.1): the runner draws `sample(generator, seed, count)`, checks that `regenerate` returns sample `index`'s value, and returns that sample's token.

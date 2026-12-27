# §8. Failure Database, Health Checks, and Statistics

## §8.1 Failure Database Layout (`.tear-failures/<test-id>.jsonl`) and Lifecycle

Inspired by Hypothesis's example database and `proptest-regressions`:

1. **Directory:** Defaults to `.tear-failures/` at the project/workspace root (detected by walking up from `cwd` to the nearest directory containing `.git`, `Cargo.toml`, `package.json`, or `Package.swift`, falling back to `cwd`), overridable via `PBT_FAILURE_DIR` (§12.1). Trim surrounding whitespace on `PBT_FAILURE_DIR`; if empty, treat as unset, and if ASCII case-insensitively equal to `"none"`, persistence is disabled *(changed in M2.5: whitespace trimming and ASCII case-insensitive `"none"` standardized)*.
2. **File naming (`sanitize_test_id`):**
   Replace any character outside `[A-Za-z0-9._-]` with `_`, collapse consecutive `_` to a single `_`, and trim leading/trailing `_.`. If the resulting stem is empty, set the stem to `"test-" + hex_crc32c(utf8(full_test_id))` (8 lowercase hex digits, preventing collisions across non-ASCII test names; *changed in M2.5: standardized empty-stem fallback*). If the stem exceeds 100 ASCII bytes, truncate to 84 bytes + `"-" + hex_crc32c(utf8(full_test_id))`. Append `".jsonl"` for the file name.
3. **JSON Lines Entry Schema (`schemas/failure-db.schema.json`):**
   Each line is one UTF-8 JSON object. Entries are sorted deterministically by `origin`, then by `testId` when distinct test ids share the file (they can: `sanitize_test_id` maps `suite::case` and `suite_case` to the same `suite_case.jsonl`):
   ```json
   {
     "v": 1,
     "testId": "session-run-coordinator",
     "origin": {
       "property": "RC1",
       "operator": "RC1/session/0",
       "verdict": "violated"
     },
     "token": "tpbt2_...",
     "flaky": false,
     "recordedAt": "2026-11-17T20:00:00Z"
   }
   ```
   TypeScript MAY also write `testFile` (a normalized path, or `null` when unknown) and `describePath`. These fields further distinguish entries with the same `testId`; entries without `testFile` are legacy entries and remain readable. TypeScript breaks ties in line order by these scope fields (absent before null before strings, strings in UTF-8 byte order).

4. **Add / Update / Prune Rules:**
   - **Shared files.** A store MAY hand a run every entry in the file, including other test ids'. A run MUST only replay, make stale, replace and prune entries whose `testId` is its own; another test id's entries are kept byte-for-byte, in the same file, even when the run fails or passes. `merge_entries` matches entries by `testId` **and** `origin`; `prune_entries` removes only the run's own passing tokens. After every write the file is re-sorted by `origin`, then `testId`. TypeScript property runners sharing a failure file on the same machine serialize the read-modify-write step and apply the run's changes to the latest file: a stale snapshot cannot discard unseen entries or resurrect entries it left unchanged. This coordination does not cover older or external writers that replace the file directly. If a TypeScript runner cannot report describe paths and multiple registrations may share an identity, ambiguous saved witnesses are retained with a duplicate warning rather than pruned by an indistinguishable passing registration. A runner explicitly lacking describe-path introspection also replays entries with known describe paths for the same file and test id, warns, and preserves them without attributing, pruning or replacing their scopes.
   - **On failure (after Phase 5 shrinking):** Upsert one entry per distinct `FailureOrigin` (§6.4). If an entry for the same `origin` already exists, replace its `token` iff the new shrunk tape is shortlex-simpler, or the origin is **stale**: Phase 2 replayed that entry in this run (it passed, was rejected, no longer fit the generator, no longer decoded, or failed again). An entry Phase 2 replayed that now fails with a *different* origin makes its own origin stale, not the new one, so it never overwrites another origin's simpler witness. A flaky failure (§6.5) always replaces its origin's entry. Write via temp-file + atomic rename *([D30](../DECISIONS.md#d30))*.
   - **On replay failure in Phase 2:** Re-shrink the failing entry, replace it (its origin is stale), and stop. Other entries in the file MUST NOT be deleted when an earlier entry fails.
   - **On full pass (Phases 1–5 all succeed):** Remove every entry that passed, was rejected, no longer fit the generator, or no longer decoded during Phase 2; if zero entries remain, delete the `.jsonl` file so clean repositories accumulate no empty files.

---

## §8.2 Health Checks and Exact Thresholds

Health checks catch broken test setups loudly instead of letting properties pass vacuously or hang CI. Every health check failure MUST fail the host framework test unless explicitly suppressed on that property.

| Code | Trigger Condition | Default | Suppressible? |
|---|---|---|---|
| `FilterTooMuch` | Checked after **every** Phase 3 attempt, passing or not: `attempt >= 50 && valid_runs == 0`, OR `attempt >= 100 && rejected_runs * 10 > attempt * 9` (> 90% rejected). Also when Phase 3 uses up its attempts (`10 * run_target`, where `run_target` is `max_runs` or the coverage-extended target, §8.4) with `valid_runs < run_target`, whatever the attempt count *([D30](../DECISIONS.md#d30))* | **Fail** | Yes |
| `DataTooLarge` | A single trial attempts to record `> 65_536` atoms or spans during Phase 3. The report gives the master seed, which reproduces the run | **Fail** | Yes |
| `TooSlow` | A Phase 3 trial (passing, rejected or aborted, counting its draw) exceeds `profile.slow_case_ms` (`2_000 ms` in `pr`, `10_000 ms` in `nightly`), OR Phase 3 as a whole, measured after each trial, exceeds `profile.total_generation_timeout_ms` (`30_000 ms` in `pr`, §5.2) *([D30](../DECISIONS.md#d30))* | **Warn** on 1st slow trial, **Fail** on the 3rd, or at once on the budget | Yes |
| `FlakyFailure` | A trial fails, then **passes** on its immediate fresh confirmation replay before shrinking (§6.5), OR raises a different `FailureOrigin` on identical tape replay | **Fail** (prints token + `PBT_REPLAY` command) | **No** |
| `UnexpectedPass` | An explicit `.example(...)` marked `xfail` passes | **Fail** | **No** |
| `InsufficientCoverage` | Batch-level: a declared coverage requirement (§8.4) is not `met` after Phase 3 and Phase 4 pass | **Fail** | **No** (remove or lower the requirement) |

---

## §8.3 Statistics (`collect` / `label`) Aggregation and Format

During any valid passing trial (Phase 3), user code MAY call `collect(tag: str, category: str = "events")`:

- Multiple calls to the same `(category, tag)` within a single trial count:
  - `runs_with_tag`: number of valid runs in which `(category, tag)` appeared at least once (`0..=valid_runs`).
  - `total_hits`: total occurrences across all valid runs.
- Labels recorded by `label(name, g)` generators (§4.7 item 10) while drawing a trial's arguments count as `collect(name)` calls of that trial (category `"events"`), in the order recorded, before the property body runs *(added in [D25](../DECISIONS.md#d25))*.
- Aborted (`Invalid`) trials and Phase 5 shrink trials MUST NOT contribute to statistics.
- A passing `PBT_REPLAY` run (§12.1) counts as one valid run: its labels and `collect()` calls are its statistics *([D30](../DECISIONS.md#d30))*.
- When statistics output is requested (`PBT_STATS=1` or `showStats: true`) or included in a batch summary, categories are sorted ASCII-lexicographically, and tags within each category are sorted by `runs_with_tag` **descending**, breaking ties ASCII-lexicographically:

```text
Statistics for "sql-prefix-bound" (100 valid runs, 4 rejected):
  [events]
    extended :  84.0% (84/100 runs, 84 hits)
    exact    :  16.0% (16/100 runs, 16 hits)
```

---

## §8.4 Coverage Requirements (`cover`)

*(Added in [D28](../DECISIONS.md#d28).)* A plain property MAY declare coverage requirements `cover(label, min_percent)` (`0 <= min_percent <= 100`, finite; anything else is a usage error): the tag `label` in category `"events"` (from `label(name, g)` generators or `collect(label)`) must appear in at least `min_percent`% of valid runs, and `min_percent == 0` means "in at least one run". Declaring a label again replaces its requirement; requirements keep their first declaration order.

**Decision rule.** After `n` valid runs of which `k` carried the label, with `q = min_percent / 100.0`:

```text
Z = 6.1094102           // two-sided normal quantile for a 10^-9 error rate
TOLERANCE = 0.9

function wilson(k, n, z):          // evaluated exactly in this order in IEEE-754 binary64
    nf = f64(n)
    p = f64(k) / nf
    return (p + z*z/(2.0*nf) + z*sqrt(p*(1.0-p)/nf + z*z/(4.0*nf*nf))) / (1.0 + z*z/nf)

function coverage_status(n, k, min_percent):
    q = min_percent / 100.0
    if q == 0.0: return "met" if k > 0 else "undecided"
    if wilson(k, n, -Z) >= TOLERANCE * q: return "met"           // confidently at least 90% of the target
    if wilson(k, n, +Z) < q:             return "insufficient"  // confidently below the target
    return "undecided"
```

**Sequential extension.** Coverage is checked when Phase 3 reaches `max_runs` valid runs. While no requirement is `insufficient` and at least one is `undecided`, Phase 3 continues (same attempt numbering, seeds, statistics and health checks) to `min(valid_runs + 100, max_runs * 100)` valid runs, with `max_attempts = target * 10` (§5.3) for the raised target, and checks again. It stops as soon as a requirement is `insufficient`, none is `undecided`, or the cap `max_runs * 100` is reached. Failures found during the extension are ordinary Phase 3 failures. Phase 4 then runs as usual.

**Verdict.** If Phases 1–4 pass, the requirements are evaluated once more on the final counts; unless every one is `met`, the property fails with `InsufficientCoverage` (§8.2; no token, so the report prints the seed line of §12.2) whose message names each unmet label, its observed percentage and requirement, and `never hit` when no valid run carried it. An `undecided` requirement at the cap fails too: unmet coverage never passes silently. Under `PBT_REPLAY` coverage is not evaluated. The property report (§12.4) lists every requirement with `{ label, minPercent, runs, percent, status }` and the labels never hit in `neverHit`.

**Why this rule.** It is QuickCheck's `checkCoverage` test (certainty `10^9`, tolerance `0.9`): a property fails only when the shortfall is statistically certain, never on noise, and a label at its target is accepted once there is enough evidence. Sample sizes it implies: a label never hit fails at 5% after 710 runs and at 1% after 3,696; a label always hit passes a 100% requirement at 336 runs. The decision table is pinned by `fixtures/coverage/decisions.json` (generated by `reference/coverage.py`, checked by each language's tests; `verify.ts` has no coverage family).

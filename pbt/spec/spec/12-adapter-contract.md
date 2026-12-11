# §12. Host Test-Framework Adapter Contract

## §12.1 Environment Variables

All three implementations (`@anomaly/tear/pbt`, `tear-pbt`, `TearPBT`) MUST honor the exact same environment variables *(changed in [D31](../DECISIONS.md#d31): `TEAR_VM_SNAPSHOT_FD` removed)*:

| Variable | Accepted Values | Effect |
|---|---|---|
| `PBT_PROFILE` | `"pr"` | `"nightly"` | `"replay"` | custom registered name | Overrides the profile configured in source code (§5.2). |
| `PBT_REPLAY` | `tpbt2_<base64url>` | Runs **only** the decoded tape once in Replay Mode (`max_runs = 1`, no shrinking, no DB scan). Fails immediately on invalid token (§7.4). If drawing the arguments from the tape aborts (a filter gives up, or the tape no longer fits the generator), the run fails with `ReplayRejected`. A failing replay reports the token re-encoded from the choices it actually used (the effective tape), which equals the input token when the tape fits exactly. A passing replay records its statistics (§8.3); a rejected one counts one rejected run *([D30](../DECISIONS.md#d30))*. |
| `PBT_SEED` | Unsigned decimal `u64` (`"42"`) or `0x`/`0X` hex `u64` (`"0x2a"`) matching `^(?:0[xX][0-9a-fA-F]+\|[0-9]+)$` in `[0, 2^64 - 1]` | Pins the Phase 3 master seed (ignored if `PBT_REPLAY` is set; leading `+`/`-` signs are rejected; *changed in M2.5*). |
| `PBT_FAILURE_DIR` | Directory path or `"none"` *(ASCII case-insensitive after trimming)* | Overrides `.tear-failures/` directory; `"none"` disables reading/writing the failure database *(changed in M2.5: trimmed & case-insensitive `"none"`)*. |
| `PBT_STATS` | `"1"` or `"true"` *(ASCII case-insensitive after trimming)* | Prints the §8.3 `collect()` statistics table to stdout/test output even on passing runs *(changed in M2.5: trimmed & case-insensitive `"true"`)*. |
| `PBT_MAX_RUNS` | Positive decimal integer *(after trimming; blank = unset)* | Sets `max_runs` for every property, over both the profile and per-test code (§5.2 resolution order); ignored when replaying. `0` or anything else is a usage error *(added in [D23](../DECISIONS.md#d23))*. |
| `PBT_MAX_VALUE_CHARS` | Non-negative decimal integer *(after trimming)*; `"0"` means no limit | Caps each printed counterexample value in the §12.2 report at that many Unicode scalar values (default `10000`); longer text is cut and ends with `… (N more characters)` (`character` when `N == 1`). Takes precedence over a per-test setting where a language offers one. Any other value is a usage error *(added in [D20](../DECISIONS.md#d20))*. |

---

## §12.2 Canonical Failure Report Sections

Every adapter (`bun test`, `vitest`, `jest`, `node --test`; `cargo test`; `Swift Testing`, `XCTest`) MUST format property failures with the following six logical sections (plain UTF-8 text; ANSI colors allowed only when stderr/stdout is a TTY and `NO_COLOR` is unset):

1. **Headline:** `✗ <suite-or-test-name> › <property-id> "<property-title>"`
2. **Verdict & Shrink Summary:**
   - Outcome (`AssertionFailed`, `Defect`, `FlakyFailure`, or a health check such as `FilterTooMuch`) and shrink metrics (`shrunk from K atoms to k atoms in T trials (S.Ss)`).
3. **Minimal Counterexample:**
   - Pretty-printed minimal arguments in native language syntax, at full nesting depth (no `[Object]`-style cut-off; cycles MAY print as a marker such as `[Circular]`), each value limited by `PBT_MAX_VALUE_CHARS` (§12.1) *(changed in [D20](../DECISIONS.md#d20))*.
4. **Secondary Harvested Failures *(when `secondary_bugs` is non-empty)*:**
   - One summary line + `tpbt2_` token per additional distinct `FailureOrigin` discovered during shrinking (§6.4).
5. **Persistence Line:** Path written in `.tear-failures/<test-id>.jsonl` (if enabled).
6. **Copy-Paste Replay Commands (REQUIRED):**
   - When a `tpbt2_` token is present (a `tpbt1_` token from an older run also still replays):
     - `Replay natively:  PBT_REPLAY=<token> <framework-cmd>` *(changed in [D31](../DECISIONS.md#d31): the `Replay in VM:` line is gone; changed in [D33](../DECISIONS.md#d33): encoders emit `tpbt2_`)*
     - The command MUST scope the run to the property whose token it is (the runner's name filter), because `PBT_REPLAY` is process-wide and one property replays per process (§7.5).
   - When no `tpbt2_` token exists (e.g., `FilterTooMuch` or `InsufficientCoverage`):
     - `Replay seed:      PBT_SEED=<seed> <framework-cmd>` *(changed in M2.5: seed reproduction line required across all three languages when `token` is absent)*.

---

## §12.3 Check Lifecycle and Exit Semantics in Host Runners

Each property registration (`propTest(...)`, `#[tear_pbt::test]`, `@Test(.tearProperty)`) runs its entire 5-phase loop (§5.1) **inside one host framework test case**:
1. **Batch checks (`cover`, §8.4):** Evaluated within that same host test invocation once Phase 3 + Phase 4 complete with zero per-run failures. Adapters MUST NOT defer batch checks to `process.on("beforeExit")` or global static destructors where failures could be swallowed or misattributed by parallel test runners.
2. **Host failure signaling:**
   - TypeScript (`bun`, `vitest`, `jest`, `node:test`): Throw an `Error` / `AssertionError` whose `.message` is the §12.2 formatted report.
   - Rust (`cargo test`): `panic!("{report}")` (or return `Err` from `#[tear_pbt::test]` wrapper).
   - Swift (`Swift Testing` / `XCTest`): `Issue.record(Comment(rawValue: report))` in Swift Testing; `XCTFail(report, file: file, line: line)` + `XCTAttachment` for the token in XCTest.
3. **Async isolation:** An async property body MUST finish (its returned promise / future settles) before the next trial starts; trials never overlap.

---

## §12.4 Property Report

*(Added in [D27](../DECISIONS.md#d27).)* Running a plain property (`check()` / `run()` in TypeScript, `Property::check` / `Property::run` in Rust, `checkProperty` in Swift) returns a **property report**. Printing is unchanged: a failure still throws, panics or records the §12.2 text exactly as before, and the report is attached to that failure (TypeScript `err.propertyReport` on `PropertyFailureError` / `HealthCheckError`, Rust `FailureReport::property_report`, Swift `PropertyFailureError.propertyReport`). Stateful suites keep their own run summary.

| Field | Type | Meaning |
|---|---|---|
| `status` | `"passed"` \| `"failed"` | Whether the run passed. |
| `seed` | `u64` | The campaign's master seed (§5.1), or the token's seed under `PBT_REPLAY`. A Phase 2 failure (a saved `.tear-failures/` token failing again) reports the campaign seed too; only its `tpbt2_` token keeps the stored trial's seed (§7.1). |
| `runs` | integer | Valid Phase 3 runs (`1` for a passing replay). |
| `rejected` | integer | Phase 3 attempts rejected by `assume`, filters or `DataTooLarge` suppression (§5.3). |
| `statistics` | list of `{ category, tag, runs, hits }` | The §8.3 batch totals of `collect` and `label` (`runs` = `runs_with_tag`, `hits` = `total_hits`), in §8.3 table order: categories ASCII-ascending, tags by `runs` descending then ASCII. |
| `targets` | list of `{ label, score }` | The best `target()` score per label after Phase 4 (§5.4), labels in UTF-8 byte order. |
| `coverage` | list of `{ label, minPercent, runs, percent, status }` | Each `cover` requirement (§8.4) in declaration order: valid runs carrying the label, that as a percentage of valid runs, and `met` / `insufficient` / `undecided`. Empty when none is declared or when replaying. |
| `neverHit` | list of labels | Declared coverage labels with `runs == 0`. |
| `failure` | absent / `null`, or `{ verdict, message, counterexample, token }` | On failure: the §12.2 verdict label (`AssertionFailed`, `FilterTooMuch`, `InsufficientCoverage`, ...), the failure message, the minimal counterexample as printed in §12.2 section 3 (`null` when there is none, e.g. a health check), and its `tpbt2_` token (`null` when none was printed). |

Field names are the same in every language, in each language's case convention (`statistics[i].runs`, Rust `statistics[i].runs`). The token in `failure.token` regenerates a one-argument property's counterexample with `regenerate` (§5.5). Languages MAY add fields (TypeScript adds `failure.args`, the minimal arguments as values).

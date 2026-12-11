# §13. Conformance Runner Protocol & Fixture DSL

## §13.1 JSON-Lines over `stdio` Request/Response Protocol

`pbt/spec/verify.ts` spawns each configured language runner once as a persistent child process and exchanges UTF-8 newline-delimited JSON (`\n`, one JSON object per line) over `stdin` -> `stdout`. Diagnostic logs MAY be written to `stderr` and MUST NOT appear on `stdout`.

### 1. Handshake (`hello`)
- **Request:** `{ "op": "hello", "protocolVersion": 1 }`
- **Response:** `{ "ok": true, "language": "python" | "typescript" | "rust" | "swift", "capabilities": ["prng", "generators", "tokens", "targeting", "shrinking", "loop"] }` *(changed in M1.5: added `"targeting"`; changed in M2.5: added `"vm-handshake"`; changed in [D29](../DECISIONS.md#d29): removed `"temporal"`, `"stateful"` and `"scheduler"`; changed in [D30](../DECISIONS.md#d30): added `"loop"`; changed in [D31](../DECISIONS.md#d31): removed `"vm-handshake"`; changed in D32: added the optional feature names below)*
- **Feature capabilities.** Besides the six families, a runner MAY advertise feature names it implements. A fixture case lists the features it needs in `case.requires`; `verify.ts` MUST skip a case whose `requires` the runner does not advertise, report it as unsupported (naming the feature and an example case id) and not count it as a pass or a failure. The feature names are `"int128"` (§4.3.1), `"nonzero"` (§4.3.2), `"float32"` (§4.4.1), `"loop-seed"` (the loop result's `seed`, §13.1.6), `"loop-profile"` (the loop case's `profile`) and `"loop-test-ids"` (`testId` on saved entries and shared-file ordering). A full-suite run is incomplete, never silently green, while any selected case is skipped.*

### 2. Per-Case Execution Request (`run_case`)
- **Request:** `{ "op": "run_case", "family": "<family>", "case": <FixtureCaseObject> }`
- **Success Response:** `{ "id": "<case.id>", "ok": true, "result": <FamilyResultObject> }`
- **Error Response:** `{ "id": "<case.id>", "ok": false, "error": "<diagnostic>" }`

### 3. `result` Shapes by Family
1. **`prng`:**
   - `op == "sequence" | "below"`: `{ "u64s": [str, ...], "endState": str }`
   - `op == "chance"`: `{ "bools": [bool, ...], "endState": str }`
   - `op == "weighted_index"`: `{ "indices": [int, ...], "endState": str }`
   - `op == "derive_subseed"`: `{ "u64": str }`
   - `op == "atom_rank"`: `{ "rank": str, "roundtripValue": str }` (harness asserts `roundtripValue == case.value`)
2. **`generators`:**
   - If `FilterRejected`: `{ "status": "rejected" }`
   - Otherwise: `{ "status": "ok", "value": <EncodedJsonValue>, "tape": <PlainTapeJson> }`
   - Special JSON value encodings across languages:
     - IEEE-754 floats: `{ "$float": "NaN" | "+Inf" | "-Inf" | "-0.0" }` or `{ "$floatBits": "<16-hex-lowercase>", "approx": <number> }` (compared by `$float` / `$floatBits`, NEVER approximate float equality!).
     - Wide integers: `{ "$int": "<decimal>" }` **if and only if** the integer is outside JS safe range (`< -(2^53 - 1)` or `> 2^53 - 1`) **or** is the root output of a top-level `"int64"`, `"uint64"`, `"int128"`, `"uint128"`, `"nonZeroI128"` or `"nonZeroU128"` generator; integers inside arrays, tuples, records, or combinators whose value lies within `[-(2^53 - 1), 2^53 - 1]` serialize as plain JSON integers.
     - Byte arrays: `{ "$bytes": "<lowercase-hex>" }`.
3. **`tokens`:**
   - `mode == "codec"` (default when omitted): decodes `case.token`. If rejected: `{ "valid": false }`; if accepted: `{ "valid": true, "decoded": <DecodedTokenJson>, "reencoded": "<token>" }`, where the re-encode preserves the decoded frame version (`tpbt1_` stays `tpbt1_`) and identity block byte for byte (§7.1.1) so a compatibility vector round-trips exactly.
   - `mode == "identity"` *(added in [D33](../DECISIONS.md#d33))*: encodes a `tpbt2_` token from `case.identity` (`name`, optional `file`), `case.seed` and `case.tape` (§7.1.1), hashing the identity itself, and returns `{ "valid": true, "token": "tpbt2_...", "reencoded": "<the same>" }`; the expected token is in `case.token`. This is how a token encoded by one host is decoded, re-encoded and compared in every other host.
   - `mode == "campaign"` *(changed in M1.5: verifies which `seed` the engine stores in `tpbt2_` on Phase 3 and Phase 4 failures)*: executes `case.campaign` (`seed`, `maxRuns`, optional `targetSteps` & `targets`, `generator`, `failurePredicate`), captures the emitted `tpbt2_` token `tok`, decodes it, and returns `{ "valid": true, "decoded": <DecodedTokenJson>, "reencoded": tok }`.
   - `mode == "sample"` *(added in [D26](../DECISIONS.md#d26))*: runs `sample(case.sample.generator, case.sample.seed, case.sample.count)` (§5.5), takes sample `case.sample.index`, fails the case unless `regenerate(generator, sample.token)` returns an equal value, and returns `{ "valid": true, "decoded": <DecodedTokenJson>, "reencoded": sample.token }` (the expected token is in `case.token`).
4. **`shrinking`:**
   - `{ "minimalValue": <EncodedJsonValue>, "minimalTape": <PlainTapeJson>, "minimalToken": "tpbt2_...", "secondaryMinimalValues": [<EncodedJsonValue>, ...] }`
5. **`targeting`** *(changed in M1.5: added `targeting` conformance family)*:
   - If any `target(score, label)` call receives a non-finite score (`NaN`, `+Inf`, or `-Inf`): `{ "status": "usageError" }`
   - If `failurePredicate` triggers during Phase 3 or Phase 4:
     `{ "status": "failed", "failedPhase": "phase3" | "phase4", "failedStep": int, "phase4Steps": [<Phase4StepRecord>, ...], "minimalValue": <EncodedJsonValue>, "minimalTape": <PlainTapeJson>, "minimalToken": "tpbt2_..." }`
   - Otherwise (Phases 3 & 4 pass):
     `{ "status": "ok", "phase4Steps": [<Phase4StepRecord>, ...], "bestByLabel": { "<label>": { "score": number, "value": <EncodedJsonValue>, "tape": <PlainTapeJson> }, ... } }`
   - Where each `<Phase4StepRecord>` is `{ "step": int, "label": str, "status": "ok", "value": <EncodedJsonValue>, "scores": { "<label>": number, ... } }`, `{ "step": int, "label": str, "status": "rejected" }`, or `{ "step": int, "label": str, "status": "skipped" }`.
6. **`loop`** *(added in [D30](../DECISIONS.md#d30): the run loop and the failure file; extended in D32)*:
   - Runs a real property through the library's own entry point (`check`, `run_in`, `checkProperty`): the generator `case.generator`; a body that rejects the trial when `case.assumePredicate` holds (a failure-predicate DSL expression) and otherwise fails with the origin `case.failurePredicate` returns; master seed `case.seed`, `max_runs = case.maxRuns`, `target_steps = 0`, `max_shrink_trials = case.maxShrinkTrials`, `max_shrink_stalls = 200`, no time limits; `PBT_PROFILE = case.profile` when the field is present and not `null`; `PBT_REPLAY = case.replay` when it isn't `null`; and a failure store whose file holds `case.saved` (`recordedAt` empty). The store hands the run the whole file, not only `case.testId`'s entries.
   - **Profile (§5.1, §5.2).** `case.profile` is a profile name, including one that is not registered. A replay token MUST run under the replay profile whatever the name (an unknown name MUST NOT turn the replay into a usage error); without a replay token `pr`/`nightly` are the named budgets, an unknown name is the `InvalidProfile` usage error, and `"replay"` without a token is `MissingReplayToken`. Per-case `maxRuns` and `maxShrinkTrials` still override the resolved profile (§5.2).
   - **Saved entries.** Each `saved` entry is `{ "testId"?: str, "origin", "token", "flaky" }`; `testId` defaults to `case.testId`. Entries whose `testId` is not the run's share the file: the run MUST NOT replay them, mark their origins stale, prune them or replace them (§8.1.3, §8.1.4).
   - Returns `{ "verdict": "passed" | <report verdict>, "seed": "<u64>", "runs": int, "rejected": int, "statistics": [{ "category", "tag", "runs", "hits" }], "token": "tpbt2_..." | null, "minimalValue": <EncodedJsonValue of the token's value> | null, "saved": [{ "testId", "origin", "token", "flaky" }] }`.
     - `seed` is the campaign seed the §12.2 failure report prints (its `master_seed`), which §12.4 requires to equal the property report's `seed`: the campaign master seed for an ordinary run, including a Phase 2 failure whose stored token keeps its own trial seed, the replayed token's seed under `PBT_REPLAY`, and `"0"` for a usage error before the run starts. On a passing run it is the property report's `seed`.
     - `saved` is the store afterwards: entries of the run's own test id updated per §8.1.4, every other test id's entries untouched, in the stored order of §8.1.3 (by `origin`, then `testId`).

---

## §13.2 Language-Neutral Generator, Predicate & Score DSL

To test generation, shrinking, and targeting without embedding language-specific closures in JSON fixtures, `fixtures/generators`, `fixtures/shrinking`, and `fixtures/targeting` use a small declarative DSL implemented inside each language's **test-only conformance runner binary** (not shipped in the public library API):

1. **Generator DSL (`generator`):**
   `constant`, `constantFrom` (`values`: JSON literals), `edges` (`enabled`, `gen`; §4.7 item 9), `label` (`name`, `gen`; §4.7 item 10), the test-only `withLabels` (`gen`; returns `{ "value", "labels" }`), `bool`, `int`, `int64`, `uint64`, `float64` (where `min` and `max` accept JSON numbers or `{ "$float": "-0.0" }` so negative-zero bounds survive JSON transport), `bytes`, `string`, `array`, `set`, `tuple`, `record`, `oneOf`, `frequency`, `filter` (`modEq`, `nonEmpty`, `ne`), `flatMap` (`repeatLen`, `rangeFromFirst`), and `recursive` (binary tree `{ "branch": [left, right] }` over `base`, defaulting omitted `maxDepth` to `5` per §4.7; *changed in M1.5: DSL fallback aligned from `4` to `5`*).
   **Added in D32:** `int128` and `uint128` (`min`, `max`, optional `origin`; each a decimal string because it may exceed `2^53`; §4.3.1), `nonZeroU8`, `nonZeroU16`, `nonZeroU32`, `nonZeroU64`, `nonZeroU128`, `nonZeroI8`, `nonZeroI16`, `nonZeroI32`, `nonZeroI64`, `nonZeroI128` (no parameters; §4.3.2), and `float32` (`min`/`max` as JSON numbers or `{ "$float": "-0.0" }`, rounded to binary32, plus `allowNan`, `allowInfinity`, `allowNegZero`; §4.4.1). A runner implements them through its own library generators (the NonZero kinds through the library's `Arbitrary`/`arbitrary` implementations), so the vectors check the shipped generators, not a second copy.
2. **Shrinking Failure Predicate DSL (`failurePredicate`):**
   - Arithmetic / scalar: `intGe`, `intLe`, `intEq`, `floatGe`, `floatIsNan`.
   - Sequence / collection: `reverseNotEqual`, `arraySumGe`, `pairSumGe`, `firstGeOrSecondGe` (`val[0] >= minFirst || val[1] >= minSecond`, exercising lexicographic borrow across full-width atoms), `coupledEqualGe`, `hasDuplicate`, `notSorted`, `nestedTotalLenGe`, `bytesSumGe`, `deepIntSumGe` (sum of every integer found by walking arrays, tuples and record field values; booleans, floats, strings and bytes count as `0`).
   - Strings & composite: `containsSubstring`, `unicodeNonAscii`, `unicodeAstral`, `recordConstraint`, `flatMapDiffGe`, `treeLeavesSumGe`, and `multiBug` (ordered list of tagged predicate branches returning distinct `FailureOrigin`s).
3. **Targeting Score Function DSL (`targets: [{ "label": str, "fn": <ScoreFn> }]`)** *(changed in M1.5: added for `targeting` fixtures)*:
   - `intVal`: `f64(val)`.
   - `negAbsDiff`: `-|f64(val) - f64(target)|`.
   - `tupleElem`: `f64(val[index])`.
   - `pairWeightedSum`: `w0 * f64(val[0]) + w1 * f64(val[1])`.
   - `stringScalarLen`: `f64(unicode_scalar_len(val))`.
   - `constantScore`: literal `value` (JSON number or `{ "$float": "NaN" | "+Inf" | "-Inf" | "-0.0" }`).
---

## §13.3 Tape vs. Value Equality Requirements Across Fixture Families

| Family | Value Match | Exact Tape / Token Match | Rationale |
|---|---|---|---|
| `prng` | **Exact `u64` + end state** | N/A | Bit-for-bit PRNG & rank bijection |
| `generators` | **Exact (incl. IEEE-754 bits)** | **REQUIRED (`expectedTape`)** | Guarantees identical choice atoms & pre-order spans |
| `tokens` | **Exact `decoded`** | **REQUIRED (`reencoded == token`)** | Guarantees unique canonical `tpbt2_` bytes across languages |
| `targeting` | **Exact Phase 4 step trajectory + best `(score, value)`** | **REQUIRED (`expectedBestByLabel[label].tape` & `expectedMinimalToken`)** | Guarantees bit-identical Phase 4 hill-climbing mutations, archive tie-breaking, and Phase 4 `mut_seed` tokens |
| `shrinking` | **REQUIRED (`expectedMinimalValue`)** | **REQUIRED when `requireExactTape == true`** *(all v1 cases set `true`)* | Deterministic 6-pass pipeline reaches the exact same canonical minimal tape & `tpbt2_` token |
| `loop` | **Exact verdict, counters, statistics, minimal value** | **REQUIRED (`token` and every saved token)** | Guarantees one Phase 1–5 loop and one failure-file lifecycle (§5.1, §8.1.4, §8.2, §12.1) |

*(Note: If a future custom shrinking benchmark has multiple distinct tapes mapping to the same minimal value via a non-injective `map()`, `requireExactTape` MAY be set to `false` on that case; for all core injective generators in v1, both the minimal value AND the minimal tape MUST match identically.)*

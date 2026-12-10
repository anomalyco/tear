# Review follow-ups (20 Nov 2026)

What was built on 20 Nov 2026 in response to the [reviews and the bug audit](../reviews/README.md), merged into `dev` in six merges. What wasn't built is in [unplanned/README.md](../unplanned/README.md).

## Trustworthy campaigns and docs (`a7dedf59`)

- Campaign progress is tied to the target (model, configuration, adapter, executable and declared target), and open temporal obligations no longer pass: a campaign that leaves them open is `inconclusive`.
- A full property-testing conformance run fails when a runner is missing.
- Three flaky tests made deterministic.
- The docs stopped overclaiming VM rediscovery, failure identity and evidence; the review directions not built were recorded.

## Pending calls and joint round checking (`f43d9602`)

- Phases 1–3 of the [pending-calls design](../reviews/pending-calls-design.md): `expect_pending_call` and `cancel_call` in transitions, owed-call-aware settling (`due`), and outgoing calls in concurrent rounds checked jointly with the linearization.
- A guided batch whose required temporal property never triggered fails as `vacuous`.
- Guarded idle rules whose precondition never held reported (as inconclusive at the time; see the last merge).
- The `retry-backoff` example.

## Property-based testing: sampling, reports, labels and cover (`60e5f383`)

- `sample` and `regenerate` draw values without a property; `check()` and `run()` return a report.
- Labelled generators, coverage requirements with a sequential Wilson-score check (`cover`), and per-generator edge bias.
- TypeScript literal and union type inference; docs for using the libraries without a test runner.

## Guided search (`03c7511d`)

- Directed traces and seeded starting sequences (`--start`, `StartPrefix`): guided runs extend given prefixes.
- Action weights (`--weight`, `ActionWeight`) so rare actions get tried.
- Model-supplied coverage keys for novelty and coverage reports.
- The `rare-path` example, a bug six steps deep behind a rare action.

## Pain points from the OpenCode session model (`0d51ce71`)

- Failure messages carry the failing check's own message; each failure records its run, step and time; `--keep-going` records every failing run.
- `Masks::Skip` drops a masked choice and keeps going; per-canary `attempts` for races inside the product.
- `Model::waiting_for_caller`, so a wait for the caller doesn't look drained.
- Idle rules can read the requests the stand-ins received; `FieldCheck` for request bodies; answering a stand-in call while the host action is in flight.
- Run seeds derived with `derive_subseed`.

## Never-applicable idle rules fail, and this tidy-up (branch `idle-vacuity`)

- A guarded idle rule whose precondition never held in a guided batch fails it (`idle:<rule>` / `vacuous`), and a campaign fails when no case or seed applied it. `IdleRule::optional()` opts out.
- The reviews and designs copied into [plans/reviews/](../reviews/README.md), this record, and [STATUS.md](../STATUS.md).

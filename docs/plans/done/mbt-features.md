# Done: core model-based testing features (18 Nov 2026)

*Status: **done** (merged 18 Nov 2026 on `revamp`). Follow-ups recorded in [done/follow-ups.md](follow-ups.md).*

## Goal

Restore the five model-based testing capabilities needed to test real multi-language services at their public boundaries without porting pre-revamp code or coupling `pbt/spec` to model-based testing.

## What was delivered

1. **Distinct failures and strict action legality:**
   - Reply mismatches group by action plus differing JSON Pointer or variant (or a model-declared `focus` pointer) via `reply_diff.rs`, so shrinking preserves the exact failure and harvests secondary failures separately.
   - Predicates, model invariants, idle rules, temporal properties and concurrent rounds each emit distinct failure identities.
   - Generated choices validate action legality instead of treating arbitrary actions as legal.
2. **Hosts in any language:**
   - Out-of-process JSON-lines host execution (`ProcessHostAdapter`, later unified on host protocol v2 in `crates/tear-run/src/host_link/`), paired with small host helpers in Rust, TypeScript and Swift and `examples/ledger`.
3. **External services in the model:**
   - Local HTTP/1.1 stand-in servers (`tear-mbt-core/src/services/`, `tear-run/src/services/`) whose outgoing requests are predicted by `Transition::expect_call` and answered by model delivery actions (`examples/llm-chat`), plus a Calls panel in `web/visualizer/hybrid`.
4. **Campaigns:**
   - Human-readable `campaigns/<model>.json` regression suites with controls, canaries, concrete `TraceStep` cases, optional guided seeds, base-report diffing (`new`, `existing`, `changed`), delta-debug step shrinking, and resumable `--progress` checkpoints.
5. **Novelty and coverage:**
   - Novelty-biased exploration and choice/state/transition coverage reporting across both in-memory `sample` runs and live guided runs, surfaced in CLI reports and `web/visualizer/hybrid`.

# Reviews and design records (20 Nov 2026)

Summary of the 20 Nov 2026 independent reviews and bug-recall audit that drove [done/review-followups.md](../done/review-followups.md) and the deferred list in [unplanned/README.md](../unplanned/README.md).

## Key findings from the 20 Nov 2026 reviews

1. **Oracle projection and unexercised checks:**
   - A display-oriented host projection can discard fields that expose a real product bug (for example, a stale `retry` marker left on a completed message). Idle rules and raw-observation checks catch defects a narrow state model erases.
   - Required temporal properties and guarded idle rules whose trigger or precondition never fired across a batch previously passed by vacuity; both now fail explicitly unless marked `.optional()`.
   - Campaign `--progress` files previously hashed only the case list and seeds; checkpoints now bind model, config, adapter, executable digest, and declared target, and never mark open temporal obligations as `pass`.
   - `tear pbt verify` previously exited `0` when native runners were missing; a full run now fails if any language runner is absent.
2. **Outgoing calls in concurrent rounds and retry windows:**
   - Predicting outgoing calls from the pre-round state before linearizing replies rejected valid serial orders and passed silent hosts; round witnesses now check replies, state transitions, and outgoing calls jointly ([pending-calls-design.md](pending-calls-design.md)).
   - Blocking `expect_call` across retry backoffs hid mid-backoff windows from caller actions; `expect_pending_call`, `cancel_call`, `ServiceStep::Await`, and `due`-aware settling keep backoff windows open (`examples/retry-backoff`).
3. **Search reach on deep or rare bugs:**
   - Auditing historical multi-step OpenCode defects showed uniform random walks spent most budget before reaching deep preconditions or after tripping a known unfixed bug.
   - Shipped in response: directed starting prefixes (`--start`, `StartPrefix`), per-action weights (`--weight`), model-supplied coverage keys, `Masks::Skip` to steer around masked defects, and `--keep-going` (`examples/rare-path`).

## Design records in this directory

- **[pending-calls-design.md](pending-calls-design.md):** non-blocking pending external calls (`Due` vs `Open` call table, `expect_pending_call` , `cancel_call` , `ServiceStep::Await` ) and joint round call linearization. Phases 1–3 shipped in `f43d9602` ; remaining extensions live in
  [unplanned/README.md](../unplanned/README.md#pending-outgoing-calls-later-phases-deferred-20-nov-2026) .

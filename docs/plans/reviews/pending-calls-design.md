# Design record: non-blocking pending calls and joint round checking

*Recorded 20 Nov 2026. Phases 1–3 shipped in `f43d9602` ([done/review-followups.md](../done/review-followups.md)); Phase 4+ items are tracked in [unplanned/README.md](../unplanned/README.md#pending-outgoing-calls-later-phases-deferred-20-nov-2026).*

## Problem

1. **Blocking `expect_call` hid retry and debounce windows:** `Transition::expect_call` waited up to `request_wait` inside the triggering step until the outgoing HTTP request arrived, preventing caller actions (such as `Interrupt` or `Inspect`) from landing during a retry backoff.
2. **Leaked pending calls on cancellation:** Aborting an in-flight turn left its call key open, preventing `drained` from becoming `true` at end of trial and turning temporal checks inconclusive.
3. **Split round checking:** Concurrent rounds checked outgoing calls per action from the pre-round state and then linearized replies separately, rejecting valid serial orders (such as "only the 2nd increment emits `POST /second`") and accepting broken silent hosts.

## Shipped design (Phases 1–3, `crates/tear-mbt-core`)

- **Model transitions (`src/model.rs`):**
  - `Transition::expect_call(call)`: immediate outgoing request required before the step settles.
  - `Transition::expect_pending_call(call)`: marks `call` as `Due` without blocking the step; if it arrives during this or a later step, it matches immediately instead of failing as `UnexpectedRequest`.
  - `Transition::cancel_call(key)`: removes `Due` or `Open` `key` (resetting any open stand-in socket); any arrival after cancellation settles fails as `UnexpectedRequest`.
  - `ServiceStep::Await { call }` and `ServiceStep::Deliver(Delivery)`: `Await` waits up to `request_wait` for a `Due` call to promote to `Open` without sending reply bytes; `Deliver` auto-awaits if still `Due` before writing reply bytes.
- **Per-world call bookkeeping (`src/guided/calls.rs`):**
  - Each candidate `World<S>` carries a `CallTable` mapping call keys to `TrackedCall::Due` or `TrackedCall::Open`, keeping `Model::step` pure and choice tapes deterministic regardless of background TCP arrival timing.
  - Single-node `turn` frames pass owed call count as `due` so host settling does not wait out retry timers.
- **Joint round linearization (`src/round.rs`):**
  - `linearize_round` tracks a `SerialCallPlan` (`required`, `due`, `optional_cancelled`, `open_after`) along each reply-valid permutation and filters witnesses against observed stand-in requests jointly, narrowing post-round worlds to serial orders that explain both replies and external side effects.

## Deferred extensions

Mixing `ServiceStep::Deliver` inside concurrent rounds (`HostAdapter::round_mixed`), visualizer badges for `due` calls, and slow-`expect_call` warnings remain deferred in [unplanned/README.md](../unplanned/README.md#pending-outgoing-calls-later-phases-deferred-20-nov-2026).

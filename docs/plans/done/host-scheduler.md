# Host-side task scheduling (22 Nov 2026)

Hosts that run the app's tasks in-process (Effect fibers, an executor or actor system they control) let tear choose how those tasks interleave inside each step: a strategy goes in with the step, a schedule log comes back, and the deviations from the host's default order are stored in the replay token and saved campaign cases, replayed exactly and shrunk to
the ones the failure needs. It started as the spike on `spike/host-scheduler` ; the open points of that spike (stable task identity, I/O-blocked fibers, the VM adapter, campaign step-list shrinking, failures before `settle` , rounds) are all covered.

## What was built

- **Protocol** (`crates/tear-host/src/protocol.rs`): `capabilities.schedule` on `open` ; `schedule` on the request that starts a step's work (`act`, a round's first `call` with `calls` , or `settle` ), either `{"strategy":"random"|"pct","seed":"<u64 as string>","depth"?,"points"?}` or `{"replay":[decisions]}` ; a `ScheduleLog` (`decisions`, `labels` ,
  `forced` ) on every `act` /`call` reply, errors included, and in `settle` . Hosts that don't declare it see nothing new. Book: `reference/host-protocol.mdx` .
- **One ordering rule** shared by strategies and replay: runnable tasks in ascending id order, demoted tasks last; a pick `i > 0` demotes the default task for the rest of the step. `StepScheduler` in Rust (`crates/tear-host/src/sched.rs`, `Host::scheduler`) and TypeScript (`hosts/typescript/src/schedule.ts`) make the same seeded draws.
- **Stable task identity:** a stored deviation names the runnable tasks by label (`labelTask`, span names, `Task::labeled`) and the occurrence of that set, with the choice point's index as a fallback, so a saved schedule survives new code adding tasks earlier in the step.
- **`EffectHostScheduler`** (`@tear/host/effect`): fibers labelled, I/O wrapped in `io()` awaited up to a deadline, virtual time moved to the next timer when nothing can run, a round's calls started together.
- **Engine** (`crates/tear-mbt/src/schedule.rs`, `guided/trial.rs` ): `GuidedConfig::with_schedule` (`random`, `pct` , `pct:<depth>` ; PCT gets the previous step's choice-point count as its estimate); recorded decisions for replays and saved cases; logs kept for steps that fail before `settle` ; `rounds_controlled` for scheduling hosts; `ProcessHostAdapter`
  and `VmHostAdapter` pass schedules through.
- **Token:** `StepFrame::host_schedule`, behind bit `0x80` of the step's phase byte (`crates/tear-mbt/src/tape.rs`); steps without deviations encode exactly as before (the stateful-token fixtures still round-trip byte for byte).
- **Shrinking:** a schedule pass before and after the stateful shrinker: drop all deviations, then per step drop them, try each single deviation and then each pair in their place, halve, drop one at a time (re-addressing the rest by index when needed), move each one earlier, lower picks. Campaign step-list shrinking carries schedules with their steps and
  ends with the same pass.
- **CLI:** `tear mbt guided --schedule`; each failing step's shrunk schedule printed under it ("at the 1st choice point where {cashback, charge} are runnable, ran cashback before charge").
- **Example:** `examples/fiber-race` (TypeScript host on `EffectHostScheduler`, a Rust host on `StepScheduler` for the VM, and a `measure` binary).

## Results (`examples/fiber-race`)

Find rates over 20 seeds × 50 runs of up to 6 steps per strategy (`measure find`). Effect's own scheduler (`none`) and the host's default order (`default`) found neither bug in 1,000 runs each, and the fixed wallet passed 250 runs under each of `random`, `pct` and `pct:3`.

| Bug | Needs | `random` | `pct` (depth 2) | `pct:3` |
|---|---|---|---|---|
| Lost update (Purchase: charge and cashback) | 1 deviation | 61/1000 runs (6.1%), 19/20 seeds, first find at run 14.7 on average | 166/1000 (16.6%), 20/20, run 5.9 | 148/1000 (14.8%), 20/20, run 6.1 |
| Double hold (Withdraw: hold and audit) | 2 deviations at points 6 and 8 of 9 | 3/1000 (0.3%), 3/20 seeds, run 5.3 | 0 | 0 |

**Does PCT beat random?**
- One-deviation lost update: yes—2.7× higher find rate and 2.5× earlier first find.
- Two-deviation double hold: no. Depth 2 has one change point, and depth 3 draws from the previous step's choice-point count (at most 7 here, whereas the second deviation lands at point 8). Raising the fixed estimate to 12 or 16 performed no better than `random` while cutting single-deviation `pct` finds to 4.4%. Guidance in the book: use `pct` for
  single-deviation bugs and add `random` for deeper ones.

**Replay** (`measure replay`, the first failure of seed 1, replayed 10 times): lost update under `random` and `pct`, and the double hold under `random`, each failed 10/10 with identical tokens, observations and logs.

**Shrinking** (`measure shrink`):
- Lost-update failures (5 `random`, 5 `pct`) shrank to 1 deviation (`cashback` before `charge`) in 20–35 trials.
- Double-hold failures shrank to `Deposit(2)` then `Withdraw(2)` with the exact 2 deviations at choice points 7 and 9 in 123–193 trials once the pair-replacement pass was added to collapse deviate-then-undo detours.

**Overhead** (`host/bench.ts`, 3,000 steps alternating purchases and withdrawals): 23 µs per step on Effect's own scheduler, 47.6–48 µs under schedule control (default order, `random` or `pct`). Through the process host the cost disappears in the protocol: 11.2–11.4 ms per step with `none`, 11.5–12.1 ms with schedule control.

## Tests

Each test was verified against a planted mutation:
- token replay (`host_schedule::a_token_replays_the_schedule_exactly`);
- saved-case label replay (`a_saved_case_replays_by_label_even_after_tasks_are_added_earlier`, `sched::tests::label_addressing_survives_an_extra_choice_point_earlier`, TypeScript label suite);
- single-deviation, pair-detour and campaign shrinking (`random_and_pct_find_it_and_shrink_it_to_one_deviation`, `shrinks_a_detour_to_the_pair_of_deviations_the_failure_needs`, `fiber-race`);
- early decisions, bounded I/O waits, virtual time, stateful-token round-trips, and process hosts.

## Not built

- A Swift host scheduler helper ([unplanned](../unplanned/README.md#model-based-testing)).
- A better PCT choice-point estimate (see the results above).

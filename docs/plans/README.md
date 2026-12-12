# Plans

Plans say what we're building next and why. They state goals and "done when" criteria, not API designs: builders design from the plan and the current code.

**Where things stand:** [STATUS.md](STATUS.md) (what's built, what's next, and what's waiting on a decision).

| Where | What it holds |
|---|---|
| `docs/plans/*.md` | **Active plans.** Work in progress or next. |
| [`STATUS.md`](STATUS.md) | Where things stand: what's built, what's next, and decisions waiting on the user. |
| [`done/`](done/) | Finished plans, kept as concise records of what shipped. |
| [`reviews/`](reviews/README.md) | Summarized design reviews and records that shaped the work. |
| [`unplanned/`](unplanned/README.md) | Deferred ideas and parked subsystems, each with its reason. |

## Active

- [python.md](python.md): Python property tests (a binding over `tear-pbt-core`, in pytest) and Python hosts for model tests, including `asyncio` task order under tear's control.

Deferred ideas live in [unplanned/README.md](unplanned/README.md).

## Done

- [done/deterministic-systems.md](done/deterministic-systems.md): multi-node deterministic systems, protocol v2 (now v3), `tear-det` (Rings 0–2), `@tear/host`, `@anomaly/tear-{cloudflare,browser}`, `runners/{vitest,jest,bun}`, `tear view`, `tear pin`, `tear export`, and `npm/` distribution.
- [done/typescript-models.md](done/typescript-models.md): TypeScript models (`@tear/mbt`, `*.tear.ts`) over the model protocol.
- [done/host-scheduler.md](done/host-scheduler.md): host-side task scheduling (`StepScheduler`, `EffectHostScheduler`, schedule shrinking and replay).
- [done/review-followups.md](done/review-followups.md): fixes and search features from the 20 Nov 2026 reviews.
- [done/follow-ups.md](done/follow-ups.md): post-revamp CLI, protocol and MBT fixes.
- [done/mbt-features.md](done/mbt-features.md): the five core MBT features (distinct failures, multi-language hosts, stand-in services, campaigns, novelty/coverage).
- [done/revamp.md](done/revamp.md): the repository revamp separating MBT, three-language PBT, and unit tests.

## Rules for plans

- **One active plan per area.** Fold new decisions into it rather than starting a second plan.
- **Goals, not implementations.** No type signatures or step-by-step designs, and no references to earlier implementations as a source to port from.
- **Move and condense when finished.** When a plan ships, fold it into a short summary in `done/`; move rejected or parked work to `unplanned/` with its reason.
- **No worker task boards or session logs** in git.

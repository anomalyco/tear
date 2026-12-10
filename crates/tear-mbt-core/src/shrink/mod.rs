//! Stateful choice-tape shrinker: the 6-pass pipeline over StepFrames, built on tear-pbt-core's
//! plain-tape shrink passes.
//!
//! The passes are `async`: a candidate's outcome is a trial, which in a driven [`Run`](crate::Run)
//! is itself a sequence of needs, so the search awaits it. With synchronous candidates (an
//! in-memory host, a test) nothing ever waits, and [`tear_pbt_core::shrink::ready`] runs the
//! search with one poll.

pub mod stateful;

use tear_pbt_core::shrink::{ready, CandidateOutcome, HarvestedBug, ShrinkConfig, ShrinkResult};
use tear_pbt_core::FailureOrigin;

use crate::tape::StatefulTape;

/// Runs the 6-pass StatefulTape shrinker, running each candidate with `run_candidate`.
pub fn shrink_stateful<T>(
    initial_tape: StatefulTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    mut run_candidate: impl FnMut(&StatefulTape) -> CandidateOutcome<StatefulTape, T>,
) -> ShrinkResult<StatefulTape, T> {
    ready(stateful::search(
        initial_tape,
        initial_value,
        target_origin,
        cfg,
        async |cand: &StatefulTape| run_candidate(cand),
    ))
}

/// [`shrink_stateful`] for candidates that are trials of a driven run.
pub async fn shrink_stateful_async<T>(
    initial_tape: StatefulTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    run_candidate: impl AsyncFnMut(&StatefulTape) -> CandidateOutcome<StatefulTape, T>,
) -> ShrinkResult<StatefulTape, T> {
    stateful::search(
        initial_tape,
        initial_value,
        target_origin,
        cfg,
        run_candidate,
    )
    .await
}

/// Shrinks the primary failure, then each harvested secondary one with `max_trials / 4`.
pub async fn shrink_stateful_all_async<T: Clone>(
    initial_tape: StatefulTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    mut run_candidate: impl AsyncFnMut(&StatefulTape) -> CandidateOutcome<StatefulTape, T>,
) -> (
    ShrinkResult<StatefulTape, T>,
    Vec<HarvestedBug<StatefulTape, T>>,
) {
    let primary = stateful::search(
        initial_tape,
        initial_value,
        target_origin,
        cfg,
        async |c: &StatefulTape| run_candidate(c).await,
    )
    .await;
    let sec_cfg = ShrinkConfig {
        max_trials: cfg.max_trials / 4,
        max_stalls: cfg.max_stalls,
    };
    let mut shrunk_secondary = Vec::with_capacity(primary.secondary.len());
    for (sec_origin, bug) in &primary.secondary {
        let sres = stateful::search(
            bug.tape.clone(),
            bug.value.clone(),
            sec_origin,
            sec_cfg,
            async |c: &StatefulTape| run_candidate(c).await,
        )
        .await;
        shrunk_secondary.push(HarvestedBug {
            origin: sec_origin.clone(),
            tape: sres.best_tape,
            value: sres.best_value,
        });
    }
    (primary, shrunk_secondary)
}

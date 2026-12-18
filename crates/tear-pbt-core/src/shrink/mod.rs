//! Choice-tape shrinker: shortlex order, 6-pass pipeline, memoization, and multi-bug harvesting (§6).

pub mod common;
pub mod plain;
pub mod plain_pairs;

use std::collections::BTreeMap;
use std::future::Future;
use std::pin::pin;
use std::task::{Context, Poll, Waker};

use crate::failure_db::FailureOrigin;
use crate::tape::PlainTape;

/// Runs a shrink whose candidates are answered synchronously. The passes are `async` so a
/// driven run can answer candidates later; with synchronous candidates they never wait, so one
/// poll completes them.
///
/// # Panics
/// If `fut` waits on something.
pub fn ready<F: Future>(fut: F) -> F::Output {
    match pin!(fut).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(out) => out,
        Poll::Pending => panic!("a synchronous shrink waited on a candidate"),
    }
}

/// Maximum secondary distinct FailureOrigins harvested during one shrink session (§6.4).
pub const MAX_SECONDARY_BUGS: usize = 4;

/// What a shrink runs its candidate tapes with (§6.2).
///
/// A trait rather than an async closure, so rustc can prove a driven shrink's future `Send` (a
/// closure over `&PlainTape` hides it, rust-lang/rust#64552).
#[allow(async_fn_in_trait)]
pub trait RunCandidate<T> {
    async fn run(&mut self, tape: &PlainTape) -> CandidateOutcome<PlainTape, T>;
}

impl<T, R: RunCandidate<T>> RunCandidate<T> for &mut R {
    async fn run(&mut self, tape: &PlainTape) -> CandidateOutcome<PlainTape, T> {
        (**self).run(tape).await
    }
}

/// Candidates a closure answers synchronously.
struct Answered<F>(F);

impl<T, F: FnMut(&PlainTape) -> CandidateOutcome<PlainTape, T>> RunCandidate<T> for Answered<F> {
    async fn run(&mut self, tape: &PlainTape) -> CandidateOutcome<PlainTape, T> {
        (self.0)(tape)
    }
}

/// Trial and stall budgets for Phase 5 shrinking (§5.2, §6.3).
#[derive(Clone, Copy, Debug)]
pub struct ShrinkConfig {
    pub max_trials: usize,
    pub max_stalls: usize,
}

impl Default for ShrinkConfig {
    fn default() -> Self {
        Self {
            max_trials: 1_000,
            max_stalls: 200,
        }
    }
}

impl ShrinkConfig {
    /// Bound on duplicate candidate proposals that reach the seen check in
    /// one shrink session (§6.3).
    ///
    /// A duplicate charges neither `trials` nor `stalls`, because no
    /// property run happens for it, but the candidate was still constructed
    /// (an O(tape) copy) before the seen check. Without a bound here, a
    /// pass over a large tape with many identical elements constructs a
    /// fresh copy per position per chunk and the total work grows with the
    /// input size alone. Duplicates are in-memory work only, so the bound
    /// is a constant multiple of the run budgets: four per allowed trial
    /// and twenty per allowed stall, whichever is larger (4000 at the
    /// default budgets).
    pub fn duplicate_budget(&self) -> usize {
        self.max_trials
            .saturating_mul(4)
            .max(self.max_stalls.saturating_mul(20))
    }
}

/// Result of re-running one candidate tape during shrinking.
pub enum CandidateOutcome<Tap, T> {
    /// Candidate passed or was rejected by assume/filter/overrun.
    NonFailing { effective_tape: Tap },
    /// Candidate triggered a failure with canonical FailureOrigin.
    Failed {
        origin: FailureOrigin,
        effective_tape: Tap,
        value: T,
    },
}

/// Secondary distinct failure harvested during shrinking (§6.4).
#[derive(Clone, Debug)]
pub struct HarvestedBug<Tap, T> {
    pub origin: FailureOrigin,
    pub tape: Tap,
    pub value: T,
}

/// Final output of a shrink session.
#[derive(Clone, Debug)]
pub struct ShrinkResult<Tap, T> {
    pub best_tape: Tap,
    pub best_value: T,
    /// Candidates actually run.
    pub trials: usize,
    /// Constructed candidates rejected as already seen, without a run.
    /// Delete positions skipped before construction because their
    /// candidate repeats the preceding position's are not counted here.
    pub duplicates: usize,
    pub secondary: BTreeMap<FailureOrigin, HarvestedBug<Tap, T>>,
}

/// Runs the 6-pass PlainTape shrinker for target_origin (§6.2).
pub fn shrink_plain<T, F>(
    initial_tape: PlainTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    run_candidate: F,
) -> ShrinkResult<PlainTape, T>
where
    F: FnMut(&PlainTape) -> CandidateOutcome<PlainTape, T>,
{
    plain::run_shrink_plain(
        initial_tape,
        initial_value,
        target_origin,
        cfg,
        run_candidate,
    )
}

/// Shrinks primary PlainTape failure and then shrinks each harvested secondary bug with max_trials / 4 (§6.4).
pub fn shrink_plain_all<T: Clone, F>(
    initial_tape: PlainTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    run_candidate: F,
) -> (ShrinkResult<PlainTape, T>, Vec<HarvestedBug<PlainTape, T>>)
where
    F: FnMut(&PlainTape) -> CandidateOutcome<PlainTape, T>,
{
    ready(shrink_plain_all_async(
        initial_tape,
        initial_value,
        target_origin,
        cfg,
        Answered(run_candidate),
    ))
}

/// [`shrink_plain_all`], awaiting each candidate: a driven run answers them later.
pub async fn shrink_plain_all_async<T: Clone, F>(
    initial_tape: PlainTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    mut run_candidate: F,
) -> (ShrinkResult<PlainTape, T>, Vec<HarvestedBug<PlainTape, T>>)
where
    F: RunCandidate<T>,
{
    let primary = plain::shrink_plain_async(
        initial_tape,
        initial_value,
        target_origin,
        cfg,
        &mut run_candidate,
    )
    .await;
    let sec_cfg = ShrinkConfig {
        max_trials: cfg.max_trials / 4,
        max_stalls: cfg.max_stalls,
    };
    let mut shrunk_secondary = Vec::with_capacity(primary.secondary.len());
    for (sec_origin, bug) in &primary.secondary {
        let sres = plain::shrink_plain_async(
            bug.tape.clone(),
            bug.value.clone(),
            sec_origin,
            sec_cfg,
            &mut run_candidate,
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duplicate_budget_is_four_per_trial_or_twenty_per_stall() {
        for (max_trials, max_stalls, expected) in [
            (1_000, 200, 4_000),
            (4, 1, 20),
            (0, 0, 0),
            (0, 5, 100),
            (3, 1, 20),
        ] {
            assert_eq!(
                ShrinkConfig {
                    max_trials,
                    max_stalls,
                }
                .duplicate_budget(),
                expected,
                "max_trials {max_trials}, max_stalls {max_stalls}"
            );
        }
    }
}

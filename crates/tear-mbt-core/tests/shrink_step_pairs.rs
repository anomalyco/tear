//! Step deletion removes a pair of steps that only make sense together: an open and its
//! matching close. Deleting either one alone changes what the later steps mean, so only a
//! two-step chunk shrinks the run. Halving chunk sizes skip 2 for runs of 6-7, 12-15, 24-31
//! and 48-63 steps, so each of those lengths has a case here.

use tear_mbt_core::shrink::shrink_stateful;
use tear_mbt_core::tape::{StatefulHeader, StatefulTape, StepFrame, StepPhase};
use tear_pbt_core::shrink::{CandidateOutcome, ShrinkConfig};
use tear_pbt_core::{ChoiceAtom, FailureOrigin, PlainTape};

const START: u64 = 1;
const OPEN: u64 = 2;
const CLOSE: u64 = 3;
const FIRE: u64 = 4;

fn step(action: u64) -> StepFrame {
    StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(action, 5, 0),
        PlainTape::new(Vec::new(), Vec::new()),
        Vec::new(),
    )
}

fn tape(actions: &[u64]) -> StatefulTape {
    StatefulTape {
        header: StatefulHeader::default(),
        steps: actions.iter().map(|&a| step(a)).collect(),
    }
}

fn actions(t: &StatefulTape) -> Vec<u64> {
    t.steps.iter().map(|s| s.action_choice.value).collect()
}

/// Fails on `prefix (OPEN CLOSE)+ FIRE`: the shape of query-cache-ts's stale-gc bug
/// (unsubscribe and fetch, then subscribe/unsubscribe pairs, then the gc timer fires). A lone
/// OPEN or CLOSE breaks the pairing, so the run passes. The prefix is one START, or two for
/// odd-length runs, so every step outside the pairs is needed.
fn fails(prefix: &[u64], a: &[u64]) -> bool {
    let Some(rest) = a.strip_prefix(prefix) else {
        return false;
    };
    let Some((&FIRE, mid)) = rest.split_last() else {
        return false;
    };
    !mid.is_empty() && mid.len().is_multiple_of(2) && mid.chunks(2).all(|p| p == [OPEN, CLOSE])
}

fn origin() -> FailureOrigin {
    FailureOrigin {
        property: "pairs".to_owned(),
        operator: "assert".to_owned(),
        verdict: "fail".to_owned(),
    }
}

/// Shrinks `run`, which fails after `prefix`, and returns the shrunk actions and the trials
/// it took.
fn shrink(prefix: &[u64], run: &[u64], cfg: ShrinkConfig) -> (Vec<u64>, usize) {
    assert!(fails(prefix, run), "the starting run must fail: {run:?}");
    let result = shrink_stateful(tape(run), (), &origin(), cfg, |cand| {
        if fails(prefix, &actions(cand)) {
            CandidateOutcome::Failed {
                origin: origin(),
                effective_tape: cand.clone(),
                value: (),
            }
        } else {
            CandidateOutcome::NonFailing {
                effective_tape: cand.clone(),
            }
        }
    });
    (actions(&result.best_tape), result.trials)
}

/// The prefix a `len`-step run starts with: one START for even lengths, two for odd ones.
fn prefix_of(len: usize) -> &'static [u64] {
    if len.is_multiple_of(2) {
        &[START]
    } else {
        &[START, START]
    }
}

/// The prefix, then enough `(OPEN CLOSE)` pairs to make `len` steps, then `FIRE`.
fn run_of(len: usize) -> Vec<u64> {
    let mut run = prefix_of(len).to_vec();
    while run.len() + 1 < len {
        run.extend([OPEN, CLOSE]);
    }
    run.push(FIRE);
    assert_eq!(run.len(), len);
    run
}

/// The shortest failing run of the same parity: the prefix, one pair, then `FIRE`.
fn minimal_of(len: usize) -> Vec<u64> {
    run_of(prefix_of(len).len() + 3)
}

const MINIMAL: [u64; 4] = [START, OPEN, CLOSE, FIRE];

#[test]
fn a_redundant_pair_is_deleted_from_a_six_step_run() {
    let (shrunk, _) = shrink(
        &[START],
        &[START, OPEN, CLOSE, OPEN, CLOSE, FIRE],
        ShrinkConfig::default(),
    );
    assert_eq!(shrunk, MINIMAL);
}

#[test]
fn redundant_pairs_are_deleted_from_runs_whose_halving_chunks_skip_two() {
    let not_minimal: Vec<(usize, usize)> = [
        6, 7, 12, 13, 14, 15, 24, 25, 28, 29, 30, 31, 48, 49, 54, 55, 56, 57, 60, 61,
    ]
    .into_iter()
    .map(|len| {
        let (shrunk, _) = shrink(prefix_of(len), &run_of(len), ShrinkConfig::default());
        (len, shrunk.len(), shrunk == minimal_of(len))
    })
    .filter(|&(_, _, minimal)| !minimal)
    .map(|(len, shrunk, _)| (len, shrunk))
    .collect();
    assert!(
        not_minimal.is_empty(),
        "(run length, shrunk length) for runs that didn't shrink to one pair: {not_minimal:?}"
    );
}

#[test]
fn a_minimal_run_is_left_alone() {
    for len in [4, 5] {
        let (shrunk, trials) = shrink(prefix_of(len), &run_of(len), ShrinkConfig::default());
        assert_eq!(shrunk, run_of(len));
        assert!(trials > 0, "the shrinker tried deleting steps");
    }
}

/// The pair candidate is the 9th trial on the 6-step run: header normalization, then 6
/// size-3 deletions (the suffix one twice, with HealAndDrain), then the first size-2
/// deletion. It counts against `max_trials` like any other candidate.
#[test]
fn pair_deletion_draws_from_the_shared_trial_budget() {
    let run = [START, OPEN, CLOSE, OPEN, CLOSE, FIRE];
    let with_budget = |max_trials| {
        let cfg = ShrinkConfig {
            max_trials,
            ..ShrinkConfig::default()
        };
        shrink(&[START], &run, cfg)
    };
    assert_eq!(
        with_budget(8),
        (run.to_vec(), 8),
        "one trial short of the pair"
    );
    assert_eq!(
        with_budget(9),
        (MINIMAL.to_vec(), 9),
        "the 9th trial deletes it"
    );
}

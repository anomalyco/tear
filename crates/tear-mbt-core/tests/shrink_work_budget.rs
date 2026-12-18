//! Shrink work budget: duplicate-heavy stateful tapes must not cause unbounded candidate work.

use std::time::{Duration, Instant};

use tear_mbt_core::shrink::shrink_stateful;
use tear_mbt_core::tape::{EndingMode, StatefulHeader, StatefulTape, StepFrame, StepPhase};
use tear_pbt_core::shrink::{CandidateOutcome, ShrinkConfig};
use tear_pbt_core::{ChoiceAtom, FailureOrigin, PlainTape};

fn constant_steps(n: usize) -> StatefulTape {
    let step = StepFrame {
        phase: StepPhase::Fuzz,
        action_choice: ChoiceAtom::new(0, 2, 0),
        args_tape: PlainTape::new(vec![ChoiceAtom::new(7, 10, 7)], Vec::new()),
        sched_tape: Vec::new(),
        streams: Vec::new(),
    };
    StatefulTape {
        header: StatefulHeader {
            ending_mode: EndingMode::StopDead,
            fault_budget: 0,
            swarm_mask: u64::MAX,
        },
        steps: vec![step; n],
    }
}

#[test]
fn constant_steps_delete_is_budget_bounded() {
    let n = 1000usize;
    let origin = FailureOrigin::new("prop", "assert", "fail");
    let started = Instant::now();
    let res = shrink_stateful(
        constant_steps(n),
        (),
        &origin,
        ShrinkConfig::default(),
        |cand| {
            if cand.steps.len() == n {
                CandidateOutcome::Failed {
                    origin: origin.clone(),
                    effective_tape: cand.clone(),
                    value: (),
                }
            } else {
                CandidateOutcome::NonFailing {
                    effective_tape: cand.clone(),
                }
            }
        },
    );
    let elapsed = started.elapsed();
    assert_eq!(res.best_tape.steps.len(), n);
    // Counted work stays in the tens: one trial per halving chunk plus
    // the header, args and atom passes over identical steps, whose
    // repeat delete positions are skipped before any tape is cloned.
    assert!(
        res.trials + res.duplicates <= 512,
        "trials {} duplicates {}",
        res.trials,
        res.duplicates
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "constant steps shrink took {elapsed:?} for {n} steps"
    );
}

#[test]
fn distinct_steps_still_shrink_to_minimum() {
    let n = 8usize;
    let mut tape = constant_steps(n);
    for (i, step) in tape.steps.iter_mut().enumerate() {
        step.action_choice = ChoiceAtom::new((i + 1) as u64, 100, (i + 1) as u64);
    }
    let origin = FailureOrigin::new("prop", "assert", "fail");
    let res = shrink_stateful(tape, (), &origin, ShrinkConfig::default(), |cand| {
        if cand.steps.len() >= 2 {
            CandidateOutcome::Failed {
                origin: origin.clone(),
                effective_tape: cand.clone(),
                value: (),
            }
        } else {
            CandidateOutcome::NonFailing {
                effective_tape: cand.clone(),
            }
        }
    });
    assert_eq!(res.best_tape.steps.len(), 2);
}

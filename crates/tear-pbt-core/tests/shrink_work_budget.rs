//! Shrink work budget: duplicate-heavy tapes must not cause unbounded candidate work.

use std::time::{Duration, Instant};

use tear_pbt_core::shrink::{shrink_plain, CandidateOutcome, ShrinkConfig};
use tear_pbt_core::{ChoiceAtom, FailureOrigin, PlainTape, Span, SpanKind};

fn constant_collection(n: usize) -> PlainTape {
    let atom = ChoiceAtom::new(7, 10, 7);
    let mut spans = vec![Span {
        kind: SpanKind::Collection,
        start: 0,
        end: n as u32,
    }];
    for i in 0..n {
        spans.push(Span {
            kind: SpanKind::Elem,
            start: i as u32,
            end: (i + 1) as u32,
        });
    }
    PlainTape::new(vec![atom; n], spans)
}

#[test]
fn constant_collection_delete_is_budget_bounded() {
    let n = 3200usize;
    let origin = FailureOrigin::new("prop", "assert", "fail");
    let started = Instant::now();
    let res = shrink_plain(
        constant_collection(n),
        (),
        &origin,
        ShrinkConfig::default(),
        |cand| {
            if cand.atoms.len() == n {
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
    assert_eq!(res.best_tape.atoms.len(), n);
    // One counted trial per halving chunk (11 for 3200), and every other
    // delete position repeats the previous position's candidate, so it is
    // skipped before construction and never reaches the seen check.
    assert!(res.trials <= 16, "trials {}", res.trials);
    assert_eq!(res.duplicates, 0);
    assert!(
        elapsed < Duration::from_secs(5),
        "constant collection shrink took {elapsed:?} for {n} elements"
    );
}

#[test]
fn distinct_delete_candidates_are_not_deduped_away() {
    // Elements [1, 9, 1, 9]: deleting the second 9 (index 1) is the only
    // one-element deletion whose candidate still fails, even though its
    // deleted atom is the same as the last element's. A dedup keyed only on
    // the deleted slice would skip it and miss the shrink.
    let values = [1u64, 9, 1, 9];
    let atoms: Vec<ChoiceAtom> = values.iter().map(|&v| ChoiceAtom::new(v, 100, 0)).collect();
    let mut spans = vec![Span {
        kind: SpanKind::Collection,
        start: 0,
        end: atoms.len() as u32,
    }];
    for i in 0..atoms.len() {
        spans.push(Span {
            kind: SpanKind::Elem,
            start: i as u32,
            end: (i + 1) as u32,
        });
    }
    let origin = FailureOrigin::new("prop", "assert", "fail");
    let res = shrink_plain(
        PlainTape::new(atoms, spans),
        (),
        &origin,
        ShrinkConfig::default(),
        |cand| {
            let body: Vec<u64> = cand
                .atoms
                .iter()
                .filter(|a| !(a.value == 0 && a.width == 2))
                .map(|a| a.value)
                .collect();
            if body == [1, 1, 9] {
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
    let body: Vec<u64> = res
        .best_tape
        .atoms
        .iter()
        .filter(|a| !(a.value == 0 && a.width == 2))
        .map(|a| a.value)
        .collect();
    assert_eq!(body, [1, 1, 9]);
    assert!(res.trials < 200, "trials {}", res.trials);
}

#[test]
fn duplicate_budget_stops_a_session_before_the_trial_cap() {
    // 256 alternating atoms in 64 non-full collections, each with one
    // two-atom Elem and two continuation atoms. Deleting any collection's
    // Elem removes an even-length slice from the alternating tape, so all
    // 64 collections build the same 254-atom candidate. Each delete scan
    // has one position, so the adjacent-splice skip has no previous
    // position to compare and cannot fire; the duplicates reach the seen
    // check instead.
    let n = 256usize;
    let atoms: Vec<ChoiceAtom> = (0..n)
        .map(|i| {
            if i % 2 == 0 {
                ChoiceAtom::new(7, 10, 7)
            } else {
                ChoiceAtom::new(9, 10, 9)
            }
        })
        .collect();
    let mut spans = Vec::new();
    for k in 0..(n as u32 / 4) {
        let start = k * 4;
        spans.push(Span {
            kind: SpanKind::Collection,
            start,
            end: start + 4,
        });
        spans.push(Span {
            kind: SpanKind::Elem,
            start,
            end: start + 2,
        });
    }
    let tape = PlainTape::new(atoms, spans);
    assert!(tape.validate().is_ok());

    // One non-failing trial uses one stall, leaving the duplicate budget of
    // max(4 * 4, 20 * 2) = 40 as the only stop reached during the scans.
    let cfg = ShrinkConfig {
        max_trials: 4,
        max_stalls: 2,
    };
    let origin = FailureOrigin::new("prop", "assert", "fail");
    let res = shrink_plain(tape, (), &origin, cfg, |cand| {
        if cand.atoms.len() == n {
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
    assert_eq!(res.best_tape.atoms.len(), n);
    assert_eq!(res.duplicates, 40);
    assert_eq!(res.trials, 1);
    assert!(res.trials < 4);
}

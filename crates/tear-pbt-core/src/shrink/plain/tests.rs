use super::*;
use crate::gen::{self, Gen};
use crate::shrink::{ready, Answered};
use crate::{ChoiceSource, DrawAbort};

fn replay<T: 'static>(gen: &Gen<T>, tape: PlainTape) -> (PlainTape, Result<T, DrawAbort>) {
    let mut source = ChoiceSource::replaying(tape);
    let value = gen.draw_arg(&mut source);
    (source.finish(), value)
}

fn atoms(pairs: &[(u64, u64)]) -> Vec<ChoiceAtom> {
    pairs
        .iter()
        .map(|&(value, width)| ChoiceAtom::new(value, width, 0))
        .collect()
}

fn session<'a, T, F>(
    tape: PlainTape,
    value: T,
    origin: &'a FailureOrigin,
    run: F,
) -> PlainSession<'a, T, Answered<F>> {
    PlainSession {
        seen: HashSet::from([tape.atoms.clone()]),
        best_tape: tape,
        best_value: value,
        target_origin: origin,
        cfg: ShrinkConfig {
            max_trials: 3,
            max_stalls: 3,
        },
        run_candidate: Answered(run),
        trials: 0,
        duplicates: 0,
        stalls: 0,
        accepted_in_sweep: false,
        secondary: BTreeMap::new(),
    }
}

#[test]
fn delete_restarts_with_the_replayed_collection_ranges() {
    let list = gen::vec(gen::u8_range(0..=9), 0..=2);
    let gen = Gen::from_fn(move |source| Ok((list.draw(source)?, list.draw(source)?)));
    let first = [(1, 2), (5, 10), (1, 2), (6, 10)];
    let second = [(1, 2), (7, 10), (1, 2), (8, 10)];
    let (initial, value) = replay(
        &gen,
        PlainTape::new(atoms(&[first, second].concat()), vec![]),
    );
    let origin = FailureOrigin::new("property", "assert", "anchors");
    let mut tried = Vec::new();
    let mut session = session(initial, value.unwrap(), &origin, |candidate: &PlainTape| {
        tried.push(candidate.atoms.clone());
        let (effective_tape, value) = replay(&gen, candidate.clone());
        match value {
            Ok((left, right)) if left.contains(&5) && right.contains(&7) => {
                CandidateOutcome::Failed {
                    origin: origin.clone(),
                    effective_tape,
                    value: (left, right),
                }
            }
            _ => CandidateOutcome::NonFailing { effective_tape },
        }
    });
    let left = [(1, 2), (5, 10), (0, 2)];
    let right = [(1, 2), (7, 10), (0, 2)];
    let minimal = atoms(&[left, right].concat());
    ready(session.pass_delete_collection_elems());
    assert_eq!(session.best_value, (vec![5], vec![7]));
    assert_eq!(session.trials, 3);
    drop(session);
    assert_eq!(
        tried,
        [
            atoms(&[left.as_slice(), &second].concat()),
            atoms(&[&[(0, 2)], second.as_slice()].concat()),
            minimal,
        ]
    );
}

#[test]
fn swap_keeps_its_snapshot_for_later_collections() {
    assert_swap_keeps_its_snapshot(false);
}

#[test]
fn shared_swap_keeps_its_snapshot_for_later_collections() {
    assert_swap_keeps_its_snapshot(true);
}

fn assert_swap_keeps_its_snapshot(shared: bool) {
    let byte = gen::u8_range(0..=9);
    let pair = gen::vec(byte.clone(), 2..=2);
    let gen = Gen::from_fn(move |source| {
        let first = pair.draw(source)?;
        let second = if first[0] > first[1] {
            pair.draw(source)?
        } else {
            // Same atoms as the fixed-length pair, but no collection spans.
            source.draw_atom(1, 0)?;
            let left = byte.draw(source)?;
            source.draw_atom(1, 0)?;
            vec![left, byte.draw(source)?]
        };
        Ok((first, second))
    });
    let initial_atoms = atoms(&[
        (0, 1),
        (6, 10),
        (0, 1),
        (5, 10),
        (0, 1),
        (8, 10),
        (0, 1),
        (7, 10),
    ]);
    let (initial, value) = replay(&gen, PlainTape::new(initial_atoms, vec![]));
    let origin = FailureOrigin::new("property", "assert", "pair");
    let mut tried = Vec::new();
    let mut session = session(initial, value.unwrap(), &origin, |candidate: &PlainTape| {
        let (effective_tape, value) = replay(&gen, candidate.clone());
        let value = value.unwrap();
        tried.push(value.clone());
        CandidateOutcome::Failed {
            origin: origin.clone(),
            effective_tape,
            value,
        }
    });
    if shared {
        ready(crate::shrink::plain_pairs::swap_collection_elems_on_tape(
            &mut session,
        ));
    } else {
        ready(session.pass_swap_adjacent_elems());
    }
    assert_eq!(session.trials, 2);
    drop(session);
    assert_eq!(tried, [(vec![5, 6], vec![8, 7]), (vec![5, 6], vec![7, 8])]);
}

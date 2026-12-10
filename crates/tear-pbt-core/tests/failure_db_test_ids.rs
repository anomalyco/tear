//! Failure entries of different test ids stay separate, even with the same origin and file name.

use std::cell::RefCell;
use std::collections::BTreeSet;
use std::rc::Rc;
use tear_pbt_core::failure_db::{merge_entries, prune_entries};
use tear_pbt_core::{
    encode_token, gen, property, ChoiceAtom, FailureDbEntry, FailureOrigin, FailureStore, Gen,
    PlainTape, RunEnv,
};

fn entry(test_id: &str, value: u64) -> FailureDbEntry {
    FailureDbEntry {
        v: 1,
        test_id: test_id.to_owned(),
        origin: FailureOrigin::plain_assertion(),
        token: encode_token(
            3,
            &PlainTape::new(vec![ChoiceAtom::new(value, 1001, 0)], Vec::new()),
        ),
        flaky: false,
        recorded_at: String::new(),
    }
}

#[test]
fn merge_entries_never_merges_across_test_ids() {
    // "a::b" and "a_b" sanitize to the same .jsonl file name.
    let a = entry("a::b", 5);
    let b = entry("a_b", 1);
    let merged = merge_entries(vec![a.clone()], std::slice::from_ref(&b), &BTreeSet::new());
    assert_eq!(
        merged,
        vec![a, b],
        "an update for one test id must not replace another test's entry"
    );
}

#[test]
fn merge_entries_still_replaces_a_simpler_witness_for_the_same_test() {
    let new = entry("a::b", 1);
    let merged = merge_entries(
        vec![entry("a::b", 5)],
        std::slice::from_ref(&new),
        &BTreeSet::new(),
    );
    assert_eq!(merged, vec![new]);
}

#[test]
fn prune_entries_only_drops_the_named_tests_tokens() {
    // The two ids collide on one file name, and the same token stands in for both.
    let a = entry("a::b", 5);
    let b = entry("a_b", 5);
    let mut passed = BTreeSet::new();
    passed.insert(a.token.clone());

    assert_eq!(
        prune_entries(vec![a.clone(), b.clone()], "a::b", &passed),
        vec![b.clone()],
        "a::b's passing token is dropped, a_b's identical token is not"
    );
    assert_eq!(
        prune_entries(vec![a.clone(), b.clone()], "a_b", &passed),
        vec![a],
        "a_b's own passing token is dropped and a::b's is not"
    );
}

#[test]
fn entries_are_sorted_by_origin_then_test_id() {
    let a = entry("b_test", 1);
    let b = entry("a_test", 2);
    assert_eq!(
        merge_entries(vec![a.clone(), b.clone()], &[], &BTreeSet::new()),
        vec![b, a],
        "equal origins sort by test id so a shared file is deterministic"
    );
}

/// A store that hands back the whole shared file, like TypeScript's and Swift's failure files.
#[derive(Default)]
struct SharedStore(Rc<RefCell<Vec<FailureDbEntry>>>);

impl FailureStore for SharedStore {
    fn load(&mut self, _test_id: &str) -> Vec<FailureDbEntry> {
        self.0.borrow().clone()
    }

    fn save(&mut self, _test_id: &str, entries: &[FailureDbEntry]) -> Option<String> {
        *self.0.borrow_mut() = entries.to_vec();
        Some("memory".to_owned())
    }
}

struct SharedEnv {
    store: SharedStore,
}

impl SharedEnv {
    fn new(entries: &Rc<RefCell<Vec<FailureDbEntry>>>) -> Self {
        Self {
            store: SharedStore(Rc::clone(entries)),
        }
    }
}

impl RunEnv for SharedEnv {
    fn store(&mut self, _location: Option<&str>) -> Option<&mut dyn FailureStore> {
        Some(&mut self.store)
    }
}

#[test]
fn colliding_test_ids_share_a_store_without_replaying_or_pruning_each_other() {
    let entries = Rc::new(RefCell::new(Vec::new()));

    let mut first = SharedEnv::new(&entries);
    let err = property(gen::i32_range(0..=1000), |_cx, x| {
        tear_pbt_core::prop_assert!(x < 10);
    })
    .id("suite::case")
    .seed(1)
    .run_in(&mut first)
    .expect_err("the planted failure is saved");
    assert_eq!(err.minimal_counterexample.as_deref(), Some("10"));
    assert_eq!(
        entries.borrow().len(),
        1,
        "the failing test saved its entry"
    );

    // "suite_case" sanitizes to the same file name. It passes, so the stored token is resolved,
    // but that token belongs to "suite::case" and must survive.
    let mut second = SharedEnv::new(&entries);
    let report = property(gen::i32_range(0..=1000), |_cx, _x| {})
        .id("suite_case")
        .seed(1)
        .runs(5)
        .run_in(&mut second)
        .expect("the other test passes");
    assert_eq!(report.runs, 5);
    let kept = entries.borrow();
    assert_eq!(
        kept.len(),
        1,
        "a passing test must not prune another test's saved failure"
    );
    assert_eq!(kept[0].test_id, "suite::case");
}

fn origin_gen() -> Gen<FailureOrigin> {
    gen::tuple((gen::u8_range(0..=2), gen::u8_range(0..=2))).map(|(property, operator)| {
        FailureOrigin::new(
            format!("property{property}"),
            format!("operator{operator}"),
            "assertionFailed",
        )
    })
}

fn token_gen() -> Gen<String> {
    gen::tuple((gen::u64_range(0..=999), gen::u64_range(1..=1000))).map(|(value, width)| {
        encode_token(
            3,
            &PlainTape::new(
                vec![ChoiceAtom::new(value.min(width - 1), width, 0)],
                Vec::new(),
            ),
        )
    })
}

fn entry_with(id: &str, origin: FailureOrigin, token: String, flaky: bool) -> FailureDbEntry {
    FailureDbEntry {
        v: 1,
        test_id: id.to_owned(),
        origin,
        token,
        flaky,
        recorded_at: String::new(),
    }
}

fn entries_for(entries: &[FailureDbEntry], id: &str) -> Vec<FailureDbEntry> {
    let mut out: Vec<_> = entries
        .iter()
        .filter(|e| e.test_id == id)
        .cloned()
        .collect();
    out.sort_by(|a, b| {
        a.origin
            .cmp(&b.origin)
            .then_with(|| a.test_id.cmp(&b.test_id))
    });
    out
}

fn assert_entry_order(entries: &[FailureDbEntry]) {
    for pair in entries.windows(2) {
        let (a, b) = (&pair[0], &pair[1]);
        assert!(
            (&a.origin, &a.test_id) <= (&b.origin, &b.test_id),
            "entries are not sorted by origin then test id: {:?} before {:?}",
            (&a.origin, &a.test_id),
            (&b.origin, &b.test_id)
        );
    }
}

#[test]
fn arbitrary_entries_merge_and_prune_only_their_own_test_id_and_stay_sorted() {
    let raw_entry = gen::tuple((gen::u8_range(0..=3), origin_gen(), token_gen(), gen::bool()));
    let cases = gen::tuple((
        gen::u16_range(0..=999),
        gen::vec(raw_entry, 0..=5),
        gen::tuple((origin_gen(), token_gen())),
    ));
    property(
        cases,
        |_cx, (suffix, raws, (update_origin, update_token))| {
            // "suite::case<n>" and "suite_case<n>" share one .jsonl file; so do the other pair.
            let ids = [
                format!("suite::case{suffix}"),
                format!("suite_case{suffix}"),
                format!("other::case{suffix}"),
                format!("other_case{suffix}"),
            ];
            let target = ids[0].clone();

            // One entry for every id, inserted in reverse id order, all with one origin: an
            // origin-only stable sort leaves this visibly out of test-id order.
            let mut existing = Vec::new();
            for id in ids.iter().rev() {
                existing.push(entry_with(
                    id,
                    FailureOrigin::plain_assertion(),
                    token_gen_value(77),
                    false,
                ));
            }
            for (slot, origin, token, flaky) in raws {
                existing.push(entry_with(
                    &ids[usize::from(slot) % ids.len()],
                    origin,
                    token,
                    flaky,
                ));
            }

            let others_before: Vec<_> = ids
                .iter()
                .filter(|id| **id != target)
                .map(|id| (id.clone(), entries_for(&existing, id)))
                .collect();

            let updates = [
                entry_with(&target, update_origin, update_token, false),
                // Same origin as the other ids' base entries, but a different test id: it may
                // replace this test's entry, never theirs.
                entry_with(
                    &target,
                    FailureOrigin::plain_assertion(),
                    token_gen_value(123),
                    false,
                ),
            ];
            let merged = merge_entries(existing.clone(), &updates, &BTreeSet::new());
            for (id, before) in &others_before {
                assert_eq!(
                    &entries_for(&merged, id),
                    before,
                    "merge_entries changed another test id's entries ({id})"
                );
            }
            assert_entry_order(&merged);

            // Every token passes for this run. Only the run's own test id may be pruned.
            let passed: BTreeSet<_> = merged.iter().map(|e| e.token.clone()).collect();
            let pruned = prune_entries(merged.clone(), &target, &passed);
            for (id, before) in &others_before {
                assert_eq!(
                    &entries_for(&pruned, id),
                    before,
                    "prune_entries dropped or changed another test id's entries ({id})"
                );
            }
            assert!(
                entries_for(&pruned, &target).is_empty(),
                "every one of the run's own passing tokens is pruned"
            );
            assert_entry_order(&pruned);

            let untouched = prune_entries(merged.clone(), &target, &BTreeSet::new());
            assert_eq!(
                entries_for(&untouched, &target),
                entries_for(&merged, &target),
                "nothing passes, so nothing is pruned"
            );
            assert_entry_order(&untouched);
        },
    )
    .seed(1)
    .runs(20)
    .failure_dir("none")
    .check();
}

fn token_gen_value(value: u64) -> String {
    encode_token(
        3,
        &PlainTape::new(vec![ChoiceAtom::new(value, 1001, 0)], Vec::new()),
    )
}

#[test]
fn replaying_one_test_never_touches_another_ids_saved_entries() {
    let cases = gen::tuple((
        gen::u16_range(0..=999),
        gen::vec(gen::u8_range(0..=9), 1..=4),
        gen::u64_range(0..=u64::MAX),
    ));
    property(cases, |_cx, (suffix, values, seed)| {
        let target = format!("suite::case{suffix}");
        let other = format!("suite_case{suffix}");
        let third = format!("third::case{suffix}");

        let mut initial = Vec::new();
        for (i, value) in values.iter().enumerate() {
            initial.push(FailureDbEntry {
                v: 1,
                test_id: other.clone(),
                origin: FailureOrigin::new("default", format!("other{i}"), "assertionFailed"),
                token: encode_token(
                    seed.wrapping_add(i as u64),
                    &PlainTape::new(vec![ChoiceAtom::new(u64::from(*value), 10, 0)], Vec::new()),
                ),
                flaky: false,
                recorded_at: String::new(),
            });
        }
        initial.push(FailureDbEntry {
            v: 1,
            test_id: third.clone(),
            origin: FailureOrigin::new("default", "third", "assertionFailed"),
            token: encode_token(
                seed.wrapping_add(100),
                &PlainTape::new(vec![ChoiceAtom::new(0, 10, 0)], Vec::new()),
            ),
            flaky: false,
            recorded_at: String::new(),
        });

        // The target property always passes on its own: it only draws 0..=9. Another test's
        // saved tokens must not be replayed, made stale, or pruned under it.
        let entries = Rc::new(RefCell::new(initial.clone()));
        let mut env = SharedEnv::new(&entries);
        let report = property(gen::u8_range(0..=9), |_cx, _x| {})
            .id(&target)
            .seed(seed)
            .runs(4)
            .run_in(&mut env)
            .expect("the target property passes on its own");
        assert_eq!(report.runs, 4);
        assert_eq!(
            *entries.borrow(),
            initial,
            "another test id's saved entries changed under {target}"
        );
    })
    .seed(1)
    .runs(8)
    .failure_dir("none")
    .check();
}

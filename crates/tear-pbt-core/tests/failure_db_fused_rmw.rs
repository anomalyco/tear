//! In-place failure DB merge and prune behavior (issue #172).

use std::collections::BTreeSet;
use tear_pbt_core::failure_db::{merge_into, prune_into};
use tear_pbt_core::{encode_token, ChoiceAtom, FailureDbEntry, FailureOrigin, PlainTape};

fn entry(test_id: &str, origin: FailureOrigin, value: u64) -> FailureDbEntry {
    FailureDbEntry {
        v: 1,
        test_id: test_id.to_owned(),
        origin,
        token: encode_token(
            3,
            &PlainTape::new(vec![ChoiceAtom::new(value, 1001, 0)], Vec::new()),
        ),
        flaky: false,
        recorded_at: String::new(),
    }
}

#[test]
fn merge_into_respects_stale_origins_simplicity_new_origins_and_test_ids() {
    let stale_origin = FailureOrigin::new("default", "op_stale", "assertionFailed");
    let kept_origin = FailureOrigin::new("default", "op_kept", "assertionFailed");
    let new_origin = FailureOrigin::new("default", "op_new", "assertionFailed");

    // Existing entries: one stale-origin entry for "a::b", one non-stale entry for "a::b",
    // and one entry for "a_b" sharing stale_origin.
    let existing_stale = entry("a::b", stale_origin.clone(), 5);
    let existing_kept = entry("a::b", kept_origin.clone(), 5);
    let other_test = entry("a_b", stale_origin.clone(), 7);
    let mut entries = vec![
        existing_kept.clone(),
        other_test.clone(),
        existing_stale.clone(),
    ];

    // Updates for "a::b" all use larger (NOT simpler) values than existing entries.
    let upd_stale = entry("a::b", stale_origin.clone(), 50);
    let upd_kept = entry("a::b", kept_origin.clone(), 50);
    let upd_new = entry("a::b", new_origin.clone(), 12);

    let mut stale = BTreeSet::new();
    stale.insert(stale_origin.clone());

    merge_into(
        &mut entries,
        &[upd_stale.clone(), upd_kept.clone(), upd_new.clone()],
        &stale,
    );

    assert_eq!(
        entries,
        vec![existing_kept, upd_new, upd_stale, other_test],
        "stale origin replaces even when not simpler; non-stale keeps simpler existing; new origin is added; other test id is untouched"
    );
}

#[test]
fn prune_into_drops_only_named_test_passed_tokens_and_reports_change() {
    let origin = FailureOrigin::plain_assertion();
    let a = entry("a::b", origin.clone(), 5);
    let b = entry("a_b", origin, 5);
    let mut entries = vec![b.clone(), a.clone()];

    let mut passed = BTreeSet::new();
    passed.insert(a.token.clone());

    assert!(prune_into(&mut entries, "a::b", &passed));
    assert_eq!(entries, vec![b]);

    assert!(!prune_into(&mut entries, "a::b", &passed));
    assert_eq!(entries.len(), 1);
}

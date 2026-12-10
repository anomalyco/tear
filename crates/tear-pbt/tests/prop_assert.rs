//! Tests for `prop_assert!`, `prop_assert_eq!` and `prop_assert_ne!`: quiet failures, the
//! format message, both values on eq/ne, and the recorded `file:line` location.

use tear_pbt::prelude::*;

#[test]
fn prop_assert_reports_the_assertion_site() {
    let at = format!("{}:{}", file!(), line!() + 2);
    let err = property(gen::constant(0u8), |_cx, _v| {
        prop_assert!(false);
    })
    .failure_dir("none")
    .runs(1)
    .run()
    .expect_err("the assertion fails");
    assert_eq!(err.message, format!("assertion failed: false at {at}"));
}

#[test]
fn prop_assert_keeps_the_format_message_and_adds_the_site() {
    let at = format!("{}:{}", file!(), line!() + 3);
    let err = property(gen::constant(3u8), |_cx, v| {
        let bound = 2;
        prop_assert!(v < bound, "v={v} bound={bound}");
    })
    .failure_dir("none")
    .runs(1)
    .run()
    .expect_err("the assertion fails");
    assert_eq!(err.message, format!("v=3 bound=2 at {at}"));
}

#[test]
fn prop_assert_eq_without_a_message_names_the_comparison_and_site() {
    let at = format!("{}:{}", file!(), line!() + 2);
    let err = property(gen::constant(1u8), |_cx, v| {
        prop_assert_eq!(v, 2u8);
    })
    .failure_dir("none")
    .runs(1)
    .run()
    .expect_err("unequal values fail");
    assert_eq!(
        err.message,
        format!("assertion left == right failed at {at}\n      left: 1\n     right: 2")
    );
}

#[test]
fn prop_assert_eq_accepts_format_arguments_and_adds_the_site() {
    let at = format!("{}:{}", file!(), line!() + 3);
    let err = property(gen::constant(1u8), |_cx, v| {
        let expected = 2u8;
        prop_assert_eq!(v, expected, "v={v} expected={expected}");
    })
    .failure_dir("none")
    .runs(1)
    .run()
    .expect_err("unequal values fail");
    assert_eq!(
        err.message,
        format!("v=1 expected=2 at {at}\n      left: 1\n     right: 2")
    );
}

#[test]
fn prop_assert_ne_reports_equal_values_and_the_site() {
    let at = format!("{}:{}", file!(), line!() + 2);
    let err = property(gen::constant(7u8), |_cx, v| {
        prop_assert_ne!(v, 7u8);
    })
    .failure_dir("none")
    .runs(1)
    .run()
    .expect_err("equal values fail");
    assert_eq!(
        err.message,
        format!("assertion left != right failed at {at}\n      left: 7\n     right: 7")
    );
}

#[test]
fn prop_assert_ne_passes_for_distinct_values_and_accepts_format_arguments() {
    property(gen::constant(1u8), |_cx, v| {
        tear_pbt::prop_assert_ne!(v, 2u8, "v={v} must differ from 2");
    })
    .failure_dir("none")
    .runs(1)
    .run()
    .expect("distinct values pass");
}

#[test]
fn prop_assert_ne_with_format_arguments_names_the_comparison_and_site() {
    let at = format!("{}:{}", file!(), line!() + 3);
    let err = property(gen::constant(7u8), |_cx, v| {
        let bound = 7u8;
        prop_assert_ne!(v, bound, "v={v} bound={bound}");
    })
    .failure_dir("none")
    .runs(1)
    .run()
    .expect_err("equal values fail");
    assert_eq!(
        err.message,
        format!("v=7 bound=7 at {at}\n      left: 7\n     right: 7")
    );
}

/// A `PartialEq` whose `ne` is not `!eq`; std's `assert_ne!` asks `!=`, so this value is its
/// own counterexample to asking `==`.
#[derive(Clone, Copy, Debug)]
struct NeIsNotEq;

#[allow(clippy::partialeq_ne_impl)] // not `!eq` on purpose: it tells `==` and `!=` apart
impl PartialEq for NeIsNotEq {
    fn eq(&self, _other: &Self) -> bool {
        true
    }

    fn ne(&self, _other: &Self) -> bool {
        true
    }
}

#[test]
fn prop_assert_ne_asks_the_inequality_operator_like_std() {
    property(gen::constant(NeIsNotEq), |_cx, v| {
        prop_assert_ne!(v, NeIsNotEq);
    })
    .failure_dir("none")
    .runs(1)
    .run()
    .expect("ne is true, so the value is not equal");
}

//! An inner attribute at the top of a `#[tear_pbt::test]` body stays on the test function, as it
//! does under `#[test]`, and applies to the body.
//!
//! The checks are compile-time: `unused_variables` is denied for the whole file, and each body
//! allows it with an inner attribute, so this file builds only if every inner attribute is kept
//! and applied.
#![deny(unused_variables)]

use tear_pbt::prelude::*;

#[tear_pbt::test(runs = 5)]
fn an_inner_attribute_applies_to_the_body(x: u8) {
    #![allow(unused_variables)]
    let unused = x;
}

#[tear_pbt::test(runs = 5)]
fn an_inner_attribute_applies_to_a_body_with_a_context(cx: &mut PropCx, x: u8) {
    #![allow(unused_variables)]
    cx.collect("drawn");
    let unused = x;
}

#[tear_pbt::test(runs = 5)]
async fn an_inner_attribute_applies_to_an_async_body(x: u8) {
    #![allow(unused_variables)]
    let unused = x;
}

#[tear_pbt::test]
fn an_inner_attribute_applies_to_a_body_without_arguments() {
    #![allow(unused_variables)]
    let unused = property(gens::u8_range(0..=9), |_cx, x| assert!(x <= 9))
        .runs(5)
        .check();
}

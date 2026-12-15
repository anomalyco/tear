//! An integration test whose file name has a hyphen: cargo names the target `it-one`, while
//! `CARGO_CRATE_NAME` is `it_one`.

mod common;

use tear_pbt::prelude::*;

#[tear_pbt::test(seed = 1)]
fn round_trip(_cx: &mut PropCx, x: u8) {
    let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
    assert!(!planted || x < 10, "planted bug: {x} >= 10");
}

/// A builder in a plain `#[test]`: it learns only its package when it runs.
#[test]
fn plain_round_trip() {
    let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
    property(gens::u8_range(0..=255), move |_cx, x| {
        assert!(!planted || x < 10, "planted bug: {x} >= 10");
    })
    .seed(1)
    .check();
}

/// A property built in a helper module: its target is unknown, so the command names none.
#[test]
fn helper_round_trip() {
    common::check_helper();
}

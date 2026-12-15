//! `same_name` is also a test in the lib, which runs first and refuses another test's token.

use tear_pbt::prelude::*;

#[tear_pbt::test(seed = 1)]
fn same_name(_cx: &mut PropCx, x: u8) {
    let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
    assert!(!planted || x < 10, "planted bug: {x} >= 10");
}

/// Passes: `custom_dupe`'s failing `dupe_round_trip` must not reach it.
#[tear_pbt::test(seed = 1)]
fn dupe_round_trip(_cx: &mut PropCx, _x: u8) {}

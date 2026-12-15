//! The `custom_dupe` test target: its name has an underscore and its file a hyphen.

use tear_pbt::prelude::*;

#[tear_pbt::test(seed = 1)]
fn dupe_round_trip(_cx: &mut PropCx, x: u8) {
    let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
    assert!(!planted || x < 10, "planted bug: {x} >= 10");
}

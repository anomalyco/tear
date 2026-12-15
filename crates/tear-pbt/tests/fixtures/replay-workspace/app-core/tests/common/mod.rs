//! A helper module, not a target: a property built here can't tell which test binary runs it.

use tear_pbt::prelude::*;

pub fn check_helper() {
    let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
    property(gens::u8_range(0..=255), move |_cx, x| {
        assert!(!planted || x < 10, "planted bug: {x} >= 10");
    })
    .seed(1)
    .check();
}

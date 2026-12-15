//! The `customxdupe` test target, which a `custom?dupe` glob would match.

use tear_pbt::prelude::*;

#[tear_pbt::test(seed = 1)]
fn dupe_round_trip(_cx: &mut PropCx, _x: u8) {}

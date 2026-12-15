//! `cargo test` alone builds no example, so a command without a target runs 0 tests here.

#[cfg(test)]
mod common;

fn main() {}

#[cfg(test)]
mod tests {
    use tear_pbt::prelude::*;

    #[tear_pbt::test(seed = 1)]
    fn example_round_trip(_cx: &mut PropCx, x: u8) {
        let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
        assert!(!planted || x < 10, "planted bug: {x} >= 10");
    }

    /// A plain `#[test]` whose property is built in `examples/common/mod.rs`.
    #[test]
    fn ex_helper_round_trip() {
        super::common::check_helper();
    }
}

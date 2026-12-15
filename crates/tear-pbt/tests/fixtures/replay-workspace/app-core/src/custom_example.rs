//! The `custom-example` example: outside `examples/`, so its path doesn't say bin or example.

fn main() {}

#[cfg(test)]
mod tests {
    use tear_pbt::prelude::*;

    #[tear_pbt::test(seed = 1)]
    fn custom_example_round_trip(_cx: &mut PropCx, x: u8) {
        let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
        assert!(!planted || x < 10, "planted bug: {x} >= 10");
    }
}

//! A bin at a custom path, in a package that sits under the workspace's `examples/`.

fn main() {}

#[cfg(test)]
mod tests {
    use tear_pbt::prelude::*;

    #[tear_pbt::test(seed = 1)]
    fn bin_round_trip(_cx: &mut PropCx, x: u8) {
        let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
        assert!(!planted || x < 10, "planted bug: {x} >= 10");
    }
}

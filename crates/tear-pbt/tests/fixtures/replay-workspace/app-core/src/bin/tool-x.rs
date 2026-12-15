//! A bin target with a hyphen in its name, and a test of the same name as the lib's.

fn main() {}

#[cfg(test)]
mod tests {
    use tear_pbt::prelude::*;

    #[tear_pbt::test(seed = 1)]
    fn round_trip(_cx: &mut PropCx, x: u8) {
        let planted = std::env::var("TEAR_REPLAY_FIXTURE_BUG").is_ok();
        assert!(!planted || x < 10, "planted bug: {x} >= 10");
    }
}

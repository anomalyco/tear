//! Collections with a minimum length past the stall budget still shrink element by element (§6.2).

use tear_pbt::{gen, property, regenerate};

fn minimal(min_len: usize, max_len: usize, seed: u64) -> Vec<u8> {
    let xs = || gen::vec(gen::u8_range(0..=9), min_len..=max_len);
    let failure = property(xs(), |_cx, xs: Vec<u8>| {
        assert!(xs.last() != Some(&9), "last is 9");
    })
    .seed(seed)
    .failure_dir("none")
    .run()
    .expect_err("some vector ends in 9");
    let token = failure.token.expect("a failing property has a token");
    regenerate(&xs(), &token).expect("the token replays")
}

fn zeros_then_nine(len: usize) -> Vec<u8> {
    let mut xs = vec![0; len];
    xs[len - 1] = 9;
    xs
}

#[test]
fn a_long_fixed_length_vector_is_minimized() {
    for len in [54, 300] {
        for seed in 1..=3 {
            assert_eq!(
                minimal(len, len, seed),
                zeros_then_nine(len),
                "length {len}, seed {seed}"
            );
        }
    }
}

#[test]
fn elements_past_a_long_minimum_length_are_still_deleted() {
    for seed in 1..=3 {
        assert_eq!(minimal(100, 120, seed), zeros_then_nine(100), "seed {seed}");
    }
}

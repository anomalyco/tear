//! Compiled and run as an edition-2024 crate by `tests/edition_2024.rs`: `gen` is a reserved
//! keyword there, so every generator path goes through the `gens` alias.

use tear_pbt::prelude::*;

#[derive(Clone, Debug, Arbitrary)]
enum Shape {
    Point,
    #[arbitrary(weight = 2)]
    Segment {
        #[arbitrary(with = gens::u8_range(0..=9))]
        length: u8,
    },
}

#[tear_pbt::test(runs = 20, failure_dir = "none")]
fn gens_alias_with_derive_and_macro(shape: Shape) {
    match shape {
        Shape::Point => {}
        Shape::Segment { length } => assert!(length <= 9),
    }
    property(gens::vec(gens::u8_range(0..=9), 0..=8), |_cx, xs| {
        assert!(xs.len() <= 8);
        assert!(xs.iter().all(|n| *n <= 9));
    })
    .runs(20)
    .failure_dir("none")
    .check();
}

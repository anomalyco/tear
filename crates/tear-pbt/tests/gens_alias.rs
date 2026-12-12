//! `gens` is the generator module's non-keyword name: `gen` is reserved in the Rust 2024
//! edition. Edition 2021 keeps `gen`, and `r#gen` names the same module in every edition.

use tear_pbt::prelude::*;

#[derive(Clone, Debug, Arbitrary)]
struct Level {
    #[arbitrary(with = gens::u8_range(0..=9))]
    step: u8,
}

#[test]
fn gens_is_the_same_module_as_gen() {
    // The prelude, the crate root and the raw identifier all name the same generators.
    let _: tear_pbt::Gen<u8> = gen::u8_range(0..=9);
    let _: tear_pbt::Gen<u8> = gens::u8_range(0..=9);
    let _: tear_pbt::Gen<u8> = tear_pbt::gens::u8_range(0..=9);
    let _: tear_pbt::Gen<u8> = r#gen::u8_range(0..=9);

    let via_gen = tear_pbt::sample(&gen::u8_range(0..=9), 7, 8).unwrap();
    let via_gens = tear_pbt::sample(&gens::u8_range(0..=9), 7, 8).unwrap();
    assert_eq!(
        via_gen.iter().map(|s| s.value).collect::<Vec<_>>(),
        via_gens.iter().map(|s| s.value).collect::<Vec<_>>()
    );

    property(gens::vec(gens::u8_range(0..=9), 0..=6), |_cx, xs| {
        assert!(xs.iter().all(|n| *n <= 9));
    })
    .runs(20)
    .failure_dir("none")
    .check();
}

#[test]
fn gens_works_in_an_arbitrary_attribute_and_a_property() {
    property(Level::arbitrary(), |_cx, level| {
        assert!(level.step <= 9);
    })
    .runs(20)
    .failure_dir("none")
    .check();
}

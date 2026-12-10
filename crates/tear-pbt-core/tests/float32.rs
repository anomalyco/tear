//! IEEE-754 binary32 generators: `gen::f32` / `gen::f32_range` and `Arbitrary for f32`.

use tear_pbt_core::gen::{self, Arbitrary};
use tear_pbt_core::{property, ChoiceSource, Gen, SplitMix64};

fn draw<T: 'static>(g: &Gen<T>, seed: u64) -> T {
    let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
    g.draw(&mut src).unwrap()
}

fn atom_trace(g: &Gen<f32>, seed: u64) -> Vec<(u64, u64)> {
    let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
    g.draw(&mut src).unwrap();
    src.finish()
        .atoms
        .iter()
        .map(|a| (a.value, a.width))
        .collect()
}

#[test]
fn arbitrary_f32_hits_f32_subnormal_edges() {
    let g = <f32 as Arbitrary>::arbitrary();
    let (mut smallest, mut min_normal) = (0, 0);
    for seed in 0..3000 {
        let v = draw(&g, seed);
        assert!(v.is_finite(), "{v}");
        smallest += usize::from(v.abs() == f32::from_bits(1));
        min_normal += usize::from(v.abs() == f32::MIN_POSITIVE);
    }
    assert!(smallest > 0, "never drew a ±f32 subnormal edge");
    assert!(min_normal > 0, "never drew ±f32::MIN_POSITIVE");
}

#[test]
fn f32_range_covers_a_subnormal_range() {
    let lo = f32::from_bits(1);
    let hi = f32::from_bits(0x007F_FFFF);
    let g = gen::f32_range(lo..=hi);
    let (mut hit_lo, mut hit_hi) = (false, false);
    for seed in 0..3000 {
        let v = draw(&g, seed);
        assert!(lo <= v && v <= hi, "{v}");
        assert!(v != 0.0 && v.is_subnormal(), "{v}");
        hit_lo |= v == lo;
        hit_hi |= v == hi;
    }
    assert!(hit_lo && hit_hi);
}

#[test]
fn f32_special_values_follow_their_flags() {
    let nan_g = gen::f32().allow_nan(true);
    let inf_g = gen::f32().allow_infinity(true);
    let default_g = gen::f32();
    let no_neg_zero_g = gen::f32().allow_neg_zero(false);
    let (mut nan, mut inf, mut default_special, mut default_neg_zero, mut forbidden) =
        (0, 0, 0, 0, 0);
    for seed in 0..3000 {
        let v = draw(&nan_g, seed);
        if v.is_nan() {
            assert_eq!(v.to_bits(), 0x7FC0_0000);
            nan += 1;
        }
        if draw(&inf_g, seed).is_infinite() {
            inf += 1;
        }
        let v = draw(&default_g, seed);
        default_special += usize::from(!v.is_finite());
        default_neg_zero += usize::from(v.to_bits() == 0x8000_0000);
        forbidden += usize::from(draw(&no_neg_zero_g, seed).to_bits() == 0x8000_0000);
    }
    assert!(nan > 0, "allow_nan(true) never drew NaN");
    assert!(inf > 0, "allow_infinity(true) never drew an infinity");
    assert_eq!(default_special, 0);
    assert!(default_neg_zero > 0, "default never drew -0.0");
    assert_eq!(forbidden, 0);
}

#[test]
fn f32_builders_keep_edges() {
    let a: Vec<_> = (0..300)
        .map(|seed| atom_trace(&gen::f32().edges(false).allow_nan(false), seed))
        .collect();
    let b: Vec<_> = (0..300)
        .map(|seed| atom_trace(&gen::f32().allow_nan(false).edges(false), seed))
        .collect();
    assert_eq!(a, b);
}

#[test]
fn f32_ranges_draw_negative_zero_only_when_allowed_and_in_range() {
    let cases = gen::tuple((gen::f32(), gen::f32()));
    property(cases, |_cx, (a, b)| {
        let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
        let forbidden = gen::f32_range(lo..=hi).allow_neg_zero(false);
        let allowed = gen::f32_range(lo..=hi).allow_neg_zero(true);
        let mut saw_negative_zero = false;
        for k in 0..300u64 {
            let seed = k.wrapping_mul(0x9E37_79B9_7F4A_7C15).wrapping_add(1);
            assert_ne!(
                draw(&forbidden, seed).to_bits(),
                0x8000_0000,
                "allow_neg_zero(false) drew -0.0 in {lo}..={hi}"
            );
            saw_negative_zero |= draw(&allowed, seed).to_bits() == 0x8000_0000;
        }
        if lo <= 0.0 && 0.0 <= hi {
            assert!(
                saw_negative_zero,
                "allow_neg_zero(true) never drew -0.0 in {lo}..={hi}"
            );
        }
    })
    .seed(1)
    .runs(12)
    .failure_dir("none")
    .check();
}

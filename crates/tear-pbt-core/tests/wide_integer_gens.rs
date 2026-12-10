//! 128-bit integer generators, and `isize`/`usize` origins: a range whose span fits 64 bits
//! uses one atom, wider ones a two-atom `SpanKind::Custom` span, and every range has
//! `.origin(x)` (§4.3).

use std::ops::RangeInclusive;

use tear_pbt_core::gen::{i128_range, isize_range, u128_range, usize_range};
use tear_pbt_core::tape::{PlainTape, Span, SpanKind};
use tear_pbt_core::{gen, property, Arbitrary, ChoiceSource, Gen, SplitMix64};

fn tape<T: 'static>(g: &Gen<T>, seed: u64) -> PlainTape {
    let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
    g.draw(&mut src).unwrap();
    src.finish()
}

fn draw<T: 'static>(g: &Gen<T>, seed: u64) -> T {
    let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
    g.draw(&mut src).unwrap()
}

fn in_range_i128(g: &Gen<i128>, range: RangeInclusive<i128>) {
    for seed in 0..200 {
        let v = draw(g, seed);
        assert!(range.contains(&v), "{v} not in {range:?}");
    }
}

fn in_range_u128(g: &Gen<u128>, range: RangeInclusive<u128>) {
    for seed in 0..200 {
        let v = draw(g, seed);
        assert!(range.contains(&v), "{v} not in {range:?}");
    }
}

#[test]
fn isize_and_usize_ranges_have_origin() {
    for seed in 0..100 {
        let v = draw(&isize_range(-20..=20).origin(7), seed);
        assert!((-20..=20).contains(&v), "{v}");
        let v = draw(&usize_range(10..=1000).origin(11), seed);
        assert!((10..=1000).contains(&v), "{v}");
    }
    // The origin becomes the atoms' shrink target: 7 - (-20) = 27 and 11 - 10 = 1.
    let t = tape(&isize_range(-20..=20).origin(7).edges(false), 1);
    assert_eq!(t.atoms[0].shrink_toward, 27);
    let t = tape(&usize_range(10..=1000).origin(11).edges(false), 1);
    assert_eq!(t.atoms[0].shrink_toward, 1);
}

#[test]
fn wide_ranges_use_two_atoms_in_a_custom_span() {
    let wide = tape(&i128_range(i128::MIN..=i128::MAX), 3);
    assert_eq!(wide.atoms.len(), 2);
    assert_eq!(
        wide.spans,
        vec![Span {
            kind: SpanKind::Custom,
            start: 0,
            end: 2,
        }]
    );

    let wide_u = tape(&u128_range(u128::MIN..=u128::MAX), 3);
    assert_eq!(wide_u.atoms.len(), 2);
    assert_eq!(wide_u.spans[0].kind, SpanKind::Custom);

    let narrow = tape(&i128_range(0..=i64::MAX as i128), 3);
    assert_eq!(narrow.atoms.len(), 1);
    assert!(narrow.spans.is_empty());

    // A span of exactly 2^64 - 1 still fits one atom; one more needs two.
    let fits = tape(&u128_range(0..=u64::MAX as u128), 3);
    assert_eq!(fits.atoms.len(), 1);
    let over = tape(&u128_range(0..=(u64::MAX as u128) + 1), 3);
    assert_eq!(over.atoms.len(), 2);
}

#[test]
fn wide_ranges_stay_in_bounds_across_both_signs() {
    in_range_i128(&i128_range(i128::MIN..=-1), i128::MIN..=-1);
    in_range_i128(
        &i128_range(i128::MIN..=i128::MIN + u64::MAX as i128 + 10),
        i128::MIN..=i128::MIN + u64::MAX as i128 + 10,
    );
    in_range_i128(
        &i128_range(i128::MAX - u64::MAX as i128 - 10..=i128::MAX),
        i128::MAX - u64::MAX as i128 - 10..=i128::MAX,
    );
    in_range_i128(
        &i128_range(1i128 << 100..=(1i128 << 100) + u64::MAX as i128 + 10),
        1i128 << 100..=(1i128 << 100) + u64::MAX as i128 + 10,
    );
    in_range_u128(
        &u128_range(u128::MAX - u64::MAX as u128 - 10..=u128::MAX),
        u128::MAX - u64::MAX as u128 - 10..=u128::MAX,
    );
    in_range_u128(
        &u128_range(1u128 << 100..=(1u128 << 100) + u64::MAX as u128 + 10),
        1u128 << 100..=(1u128 << 100) + u64::MAX as u128 + 10,
    );
}

/// The low atom's target follows the high atom's bucket: below the origin's bucket it is
/// `u64::MAX` (shrink upward), in it `lo_z`, above it `0` (shrink downward).
fn assert_bucket_target(t: &PlainTape, hi_z: u64, lo_z: u64) {
    let hi = t.atoms[0].value;
    assert_eq!(
        t.atoms[0].shrink_toward, hi_z,
        "high atom targets the origin"
    );
    let expected = match hi.cmp(&hi_z) {
        std::cmp::Ordering::Less => u64::MAX,
        std::cmp::Ordering::Equal => lo_z,
        std::cmp::Ordering::Greater => 0,
    };
    assert_eq!(
        t.atoms[1].shrink_toward, expected,
        "low atom target in high bucket {hi} (origin {hi_z})"
    );
}

#[test]
fn wide_origin_shrinks_each_bucket_toward_the_origin() {
    let g = i128_range(i128::MIN..=i128::MAX).origin(-5).edges(false);
    let (hi_z, lo_z) = ((1u64 << 63) - 1, u64::MAX - 4);
    let (mut below, mut above) = (false, false);
    for seed in 0..64 {
        let t = tape(&g, seed);
        assert_bucket_target(&t, hi_z, lo_z);
        below |= t.atoms[0].value < hi_z;
        above |= t.atoms[0].value > hi_z;
    }
    assert!(
        below && above,
        "both sides of the origin's bucket must appear"
    );

    let g = u128_range(u128::MIN..=u128::MAX)
        .origin(u128::MAX - 1)
        .edges(false);
    for seed in 0..64 {
        assert_bucket_target(&tape(&g, seed), u64::MAX, u64::MAX - 1);
    }
}

#[test]
fn wide_edge_bias_draws_the_origin_with_a_pair_shrinking_to_it() {
    let g = i128_range(i128::MIN..=i128::MAX).origin(-5);
    let (hi_z, lo_z) = ((1u64 << 63) - 1, u64::MAX - 4);
    let origin = (0..2048)
        .map(|seed| tape(&g, seed))
        .find(|t| t.atoms[0].value == hi_z && t.atoms[1].value == lo_z)
        .expect("the 1-in-8 edge bias draws the origin");
    let z = (u128::from(origin.atoms[0].shrink_toward) << 64)
        | u128::from(origin.atoms[1].shrink_toward);
    assert_eq!(z, (-5i128 as u128).wrapping_sub(i128::MIN as u128));
}

#[test]
fn wide_ranges_whose_origin_outgrows_the_top_low_bucket_still_draw() {
    // `hi_z < hi_max` with `lo_z > lo_max`: the top bucket's low atom is only `0..=lo_max`
    // wide, so a target taken from the origin alone would be out of range and panic (§4.3).
    for seed in 0..400 {
        let v = draw(&i128_range(-200..=(1i128 << 64) - 50), seed);
        assert!(((-200i128)..=((1i128 << 64) - 50)).contains(&v), "{v}");
        let v = draw(&u128_range(0..=(1u128 << 64) + 100).origin(200), seed);
        assert!(v <= (1u128 << 64) + 100, "{v}");
    }
}

#[test]
fn wide_ranges_do_not_over_weight_the_partial_top_bucket() {
    // `0..=2^64` has a single value above `u64::MAX`: two independent uniform 64-bit draws would
    // reach it on about half of all trials instead of once in `2^64 + 1`.
    let g = u128_range(0..=(1u128 << 64)).edges(false);
    let top = (0..2_000)
        .filter(|&seed| draw(&g, seed) == 1u128 << 64)
        .count();
    assert!(
        top <= 1,
        "the partial top bucket must not be over-weighted ({top} of 2000 draws were 2^64)"
    );
}

#[test]
fn arbitrary_128_bit_integers_use_the_full_range() {
    for seed in 0..50 {
        assert_eq!(
            tape(&i128::arbitrary(), seed),
            tape(&i128_range(i128::MIN..=i128::MAX), seed)
        );
        assert_eq!(
            tape(&u128::arbitrary(), seed),
            tape(&u128_range(u128::MIN..=u128::MAX), seed)
        );
    }
    let (mut neg, mut pos) = (false, false);
    for seed in 0..200 {
        let v = draw(&i128::arbitrary(), seed);
        neg |= v < 0;
        pos |= v > 0;
    }
    assert!(neg && pos, "both signs must be reachable");
}

/// A wide span of `buckets` whole 2^64 buckets plus `low` extra values.
fn wide_span(buckets: u64, low: u64) -> u128 {
    (u128::from(buckets) << 64) | u128::from(low)
}

/// The seed used for the `k`th inner draw of a property case.
fn probe_seed(k: u64) -> u64 {
    k.wrapping_mul(0x9E37_79B9_7F4A_7C15).wrapping_add(1)
}

#[test]
fn arbitrary_i128_ranges_and_origins_draw_in_bounds() {
    // Anchor the range anywhere in i128, give it 0..=6 whole buckets beyond 2^64 (0 is a
    // narrow span) and an arbitrary origin inside it, including below the partial top bucket
    // with a low half wider than that bucket.
    let cases = gen::tuple((
        gen::i128_range(i128::MIN..=i128::MAX),
        gen::u64_range(0..=6),
        gen::u64_range(0..=u64::MAX),
        gen::u128_range(0..=u128::MAX),
    ));
    property(cases, |_cx, (anchor, buckets, low, pick)| {
        let span = wide_span(buckets, low);
        let span = span as i128;
        let min = anchor.clamp(i128::MIN, i128::MAX - span);
        let max = min + span;
        let origin = min + (pick % (span as u128 + 1)) as i128;
        let g = i128_range(min..=max).origin(origin);
        for k in 0..48 {
            let v = draw(&g, probe_seed(k));
            assert!(
                (min..=max).contains(&v),
                "{v} outside {min}..={max} (origin {origin}, span {span})"
            );
        }
    })
    .seed(1)
    .runs(24)
    .failure_dir("none")
    .check();
}

#[test]
fn arbitrary_u128_ranges_and_origins_draw_in_bounds() {
    let cases = gen::tuple((
        gen::u128_range(u128::MIN..=u128::MAX),
        gen::u64_range(0..=6),
        gen::u64_range(0..=u64::MAX),
        gen::u128_range(0..=u128::MAX),
    ));
    property(cases, |_cx, (anchor, buckets, low, pick)| {
        let span = wide_span(buckets, low);
        let min = anchor.min(u128::MAX - span);
        let max = min + span;
        let origin = min + (pick % (span + 1));
        let g = u128_range(min..=max).origin(origin);
        for k in 0..48 {
            let v = draw(&g, probe_seed(k));
            assert!(
                (min..=max).contains(&v),
                "{v} outside {min}..={max} (origin {origin}, span {span})"
            );
        }
    })
    .seed(1)
    .runs(24)
    .failure_dir("none")
    .check();
}

#[test]
fn arbitrary_wide_u128_ranges_keep_the_partial_top_bucket_its_true_weight() {
    // The top bucket only holds `0..=low`, so its true share is `(low + 1) / (span + 1)`.
    let cases = gen::tuple((gen::u64_range(1..=64), gen::u64_range(0..=(1 << 32))));
    property(cases, |_cx, (buckets, low)| {
        let span = wide_span(buckets, low);
        let g = u128_range(0..=span).edges(false);
        let draws = 2_000u64;
        let top = (0..draws)
            .filter(|&k| draw(&g, probe_seed(k)) >> 64 == u128::from(buckets))
            .count();
        let expected = draws as f64 * ((low as f64 + 1.0) / (span as f64 + 1.0));
        let tolerance = 6.0 * (expected + 1.0).sqrt() + 6.0;
        assert!(
            (top as f64 - expected).abs() <= tolerance,
            "top bucket {buckets} of {buckets}+{low}: {top} of {draws} draws, expected {expected:.3}"
        );
    })
    .seed(1)
    .runs(8)
    .failure_dir("none")
    .check();
}

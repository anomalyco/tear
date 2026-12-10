//! `min_len`, `max_len`, `charset` and the float switches change the primitive generator
//! they were called on, panic on a mapped or composed one, and reject inverted length bounds.

use std::ops::Bound;
use std::panic::{catch_unwind, AssertUnwindSafe};

use tear_pbt_core::gen::{self, Charset};
use tear_pbt_core::{property, ChoiceSource, Gen, SplitMix64};

fn draw<T: 'static>(g: &Gen<T>, seed: u64) -> T {
    let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
    g.draw(&mut src).expect("exploring draw cannot reject")
}

/// Runs `build`, which must panic with a message naming `method` and saying it only applies to
/// the primitive generator's constructors.
fn expect_builder_panic<T, F>(method: &str, build: F)
where
    F: FnOnce() -> Gen<T>,
{
    let payload = match catch_unwind(AssertUnwindSafe(build)) {
        Ok(_) => panic!("Gen::{method} returned a generator for a composite generator"),
        Err(payload) => payload,
    };
    let message = payload
        .downcast_ref::<String>()
        .map(String::as_str)
        .or_else(|| payload.downcast_ref::<&str>().copied())
        .unwrap_or_default();
    assert!(
        message.contains(&format!("Gen::{method} only applies to")),
        "Gen::{method} panicked without naming itself: {message:?}"
    );
    assert!(
        message.contains("directly"),
        "Gen::{method} did not say it applies to the generator directly: {message:?}"
    );
}

/// Runs `build`, which must panic with a message containing `expected`.
fn expect_panic<T, F: FnOnce() -> T>(expected: &str, build: F) {
    let payload = match catch_unwind(AssertUnwindSafe(build)) {
        Ok(_) => panic!("expected a panic containing {expected:?}"),
        Err(payload) => payload,
    };
    let message = payload
        .downcast_ref::<String>()
        .map(String::as_str)
        .or_else(|| payload.downcast_ref::<&str>().copied())
        .unwrap_or_default();
    assert!(
        message.contains(expected),
        "panicked without {expected:?}: {message:?}"
    );
}

/// An inverted range, or an origin outside it, fails when the generator is built rather than
/// on the first draw.
#[test]
#[allow(clippy::reversed_empty_ranges)] // inverted ranges are exactly what this test builds
fn inverted_ranges_and_stray_origins_panic_at_construction() {
    expect_panic("integer min_val must be <= max_val", || {
        gen::i32_range(10..=0)
    });
    expect_panic("integer min_val must be <= max_val", || {
        gen::u64_range(5..=1)
    });
    expect_panic("integer min_val must be <= max_val", || {
        gen::i128_range(7..=7i128 - 8)
    });
    expect_panic("integer origin outside [min_val, max_val]", || {
        gen::i32_range(0..=10).origin(999)
    });
    expect_panic("integer origin outside [min_val, max_val]", || {
        gen::u128_range(0..=10).origin(11)
    });
    expect_panic("float bounds must be finite with min <= max", || {
        gen::f64_range(10.0..=0.0)
    });
    expect_panic("float bounds must be finite with min <= max", || {
        gen::f32_range(f32::NAN..=1.0)
    });
}

#[test]
#[should_panic(expected = "Gen::min_len only applies to generators created with gen::string()")]
fn min_len_on_a_mapped_string_generator_panics() {
    let _ = gen::string().map(|s| s).min_len(1);
}

#[test]
#[should_panic(expected = "Gen::charset only applies to generators created with gen::string()")]
fn charset_on_a_string_mapped_from_bytes_panics() {
    let _ = gen::vec(gen::u8_range(0..=255), 0..=4)
        .map(|v| String::from_utf8_lossy(&v).into_owned())
        .charset(Charset::Ascii);
}

#[test]
#[should_panic(expected = "Gen::max_len only applies to generators created with gen::bytes()")]
fn max_len_on_a_vec_of_u8_panics() {
    let _ = gen::vec(gen::u8_range(0..=255), 0..=4).max_len(2);
}

#[test]
#[should_panic(expected = "Gen::allow_nan only applies to generators created with gen::f64()")]
fn allow_nan_on_a_mapped_f64_panics() {
    let _ = gen::f64().map(|x| x).allow_nan(false);
}

#[test]
#[should_panic(expected = "Gen::allow_infinity only applies to generators created with gen::f32()")]
fn allow_infinity_on_a_constant_f32_panics() {
    let _ = gen::constant(0.0f32).allow_infinity(false);
}

#[test]
#[should_panic(expected = "Gen::max_len(4) must be >= min_len (10)")]
fn max_len_below_min_len_panics_at_construction() {
    let _ = gen::string().min_len(10).max_len(4);
}

#[test]
#[should_panic(expected = "Gen::min_len(10) must be <= max_len (4)")]
fn min_len_above_an_explicit_max_len_panics_at_construction() {
    let _ = gen::string().max_len(4).min_len(10);
}

#[test]
#[should_panic(expected = "Gen::max_len(2) must be >= min_len (8)")]
fn bytes_max_len_below_min_len_panics_at_construction() {
    let _ = gen::bytes().min_len(8).max_len(2);
}

#[test]
#[should_panic(expected = "Gen::min_len(10) must be <= max_len (4)")]
fn min_len_above_an_explicit_bytes_len_inclusive_max_panics_at_construction() {
    let _ = gen::bytes_len(0..=4).min_len(10);
}

#[test]
#[should_panic(expected = "Gen::min_len(10) must be <= max_len (5)")]
fn min_len_above_an_explicit_bytes_len_exclusive_max_panics_at_construction() {
    let _ = gen::bytes_len(0..6).min_len(10);
}

/// A `bytes_len` range with no upper bound still lets `min_len` raise the default cap.
#[test]
fn min_len_above_an_open_bytes_len_range_raises_the_cap() {
    assert!(draw(&gen::bytes_len(2..).min_len(80), 1).len() >= 80);
    assert!(
        draw(
            &gen::bytes_len((Bound::<usize>::Unbounded, Bound::<usize>::Unbounded)).min_len(80),
            1
        )
        .len()
            >= 80
    );
}

#[test]
fn min_len_above_the_default_cap_raises_it() {
    let s = draw(&gen::string().min_len(100), 1);
    assert!(s.chars().count() >= 100);
    let b = draw(&gen::bytes().min_len(100), 1);
    assert!(b.len() >= 100);
    let b = draw(&gen::bytes_len(..).min_len(80), 1);
    assert!(b.len() >= 80);
}

#[derive(Clone, Copy, Debug)]
enum Composite {
    VecOfU8,
    Mapped,
    Constant,
    FromFn,
}

fn composite_kind(n: u8) -> Composite {
    match n {
        0 => Composite::VecOfU8,
        1 => Composite::Mapped,
        2 => Composite::Constant,
        _ => Composite::FromFn,
    }
}

fn composite_bytes(kind: Composite) -> Gen<Vec<u8>> {
    match kind {
        Composite::VecOfU8 => gen::vec(gen::u8_range(0..=255), 0..=8),
        Composite::Mapped => gen::vec(gen::u8_range(0..=255), 0..=8).map(|v| v),
        Composite::Constant => gen::constant(Vec::new()),
        Composite::FromFn => Gen::from_fn(|src| src.draw_atom(4, 0).map(|n| vec![n as u8])),
    }
}

fn composite_string(kind: Composite) -> Gen<String> {
    match kind {
        Composite::VecOfU8 => gen::vec(gen::u8_range(0..=255), 0..=8)
            .map(|v| String::from_utf8_lossy(&v).into_owned()),
        Composite::Mapped => gen::string().map(|s| s),
        Composite::Constant => gen::constant(String::new()),
        Composite::FromFn => {
            Gen::from_fn(|src| src.draw_atom(4, 0).map(|n| "x".repeat(n as usize)))
        }
    }
}

fn composite_f64(kind: Composite) -> Gen<f64> {
    match kind {
        Composite::VecOfU8 => gen::vec(gen::u8_range(0..=255), 8).map(|v| {
            let bytes: [u8; 8] = v.try_into().expect("an eight-byte vector");
            f64::from_bits(u64::from_le_bytes(bytes))
        }),
        Composite::Mapped => gen::f64().map(|x| x),
        Composite::Constant => gen::constant(0.0),
        Composite::FromFn => Gen::from_fn(|src| src.draw_atom(4, 0).map(|n| n as f64)),
    }
}

fn composite_f32(kind: Composite) -> Gen<f32> {
    match kind {
        Composite::VecOfU8 => gen::vec(gen::u8_range(0..=255), 4).map(|v| {
            let bytes: [u8; 4] = v.try_into().expect("a four-byte vector");
            f32::from_bits(u32::from_le_bytes(bytes))
        }),
        Composite::Mapped => gen::f32().map(|x| x),
        Composite::Constant => gen::constant(0.0),
        Composite::FromFn => Gen::from_fn(|src| src.draw_atom(4, 0).map(|n| n as f32)),
    }
}

#[derive(Clone, Copy, Debug)]
enum Builder {
    MinLen,
    MaxLen,
    Charset,
    AllowNan,
    AllowInfinity,
    AllowNegZero,
}

fn builder_kind(n: u8) -> Builder {
    match n {
        0 => Builder::MinLen,
        1 => Builder::MaxLen,
        2 => Builder::Charset,
        3 => Builder::AllowNan,
        4 => Builder::AllowInfinity,
        _ => Builder::AllowNegZero,
    }
}

fn charset_kind(n: u8) -> Charset {
    match n {
        0 => Charset::Alphanumeric,
        1 => Charset::AsciiPrintable,
        2 => Charset::Ascii,
        _ => Charset::Unicode,
    }
}

fn in_charset(c: char, charset: Charset) -> bool {
    match charset {
        Charset::Alphanumeric => c.is_ascii_alphanumeric(),
        Charset::AsciiPrintable => (' '..='~').contains(&c),
        Charset::Ascii => c.is_ascii(),
        Charset::Unicode => true,
    }
}

/// Every builder panics on a composite generator of its value type, and changes the primitive
/// one it was made for.
#[test]
fn builders_refuse_composites_and_still_work_on_primitives() {
    property(
        (
            gen::u8_range(0..=3).map(composite_kind),
            gen::u8_range(0..=5).map(builder_kind),
            gen::u8_range(0..=3).map(charset_kind),
            gen::bool(),
            gen::usize_range(0..=100),
        ),
        |_cx, (kind, builder, charset, flag, len)| match builder {
            Builder::MinLen => {
                expect_builder_panic("min_len", || composite_bytes(kind).min_len(len));
                expect_builder_panic("min_len", || composite_string(kind).min_len(len));
                assert!(draw(&gen::bytes().min_len(len), 1).len() >= len);
                assert!(draw(&gen::string().min_len(len), 1).chars().count() >= len);
            }
            Builder::MaxLen => {
                expect_builder_panic("max_len", || composite_bytes(kind).max_len(len));
                expect_builder_panic("max_len", || composite_string(kind).max_len(len));
                assert!(draw(&gen::bytes().max_len(len), 1).len() <= len);
                assert!(draw(&gen::string().max_len(len), 1).chars().count() <= len);
            }
            Builder::Charset => {
                expect_builder_panic("charset", || composite_string(kind).charset(charset));
                let s = draw(&gen::string().charset(charset), 1);
                assert!(s.chars().all(|c| in_charset(c, charset)), "{s:?}");
            }
            Builder::AllowNan => {
                expect_builder_panic("allow_nan", || composite_f64(kind).allow_nan(flag));
                expect_builder_panic("allow_nan", || composite_f32(kind).allow_nan(flag));
                for seed in 0..8 {
                    if !flag {
                        assert!(!draw(&gen::f64().allow_nan(flag), seed).is_nan());
                        assert!(!draw(&gen::f32().allow_nan(flag), seed).is_nan());
                    }
                }
            }
            Builder::AllowInfinity => {
                expect_builder_panic("allow_infinity", || {
                    composite_f64(kind).allow_infinity(flag)
                });
                expect_builder_panic("allow_infinity", || {
                    composite_f32(kind).allow_infinity(flag)
                });
                for seed in 0..8 {
                    if !flag {
                        assert!(draw(&gen::f64().allow_infinity(flag), seed).is_finite());
                        assert!(draw(&gen::f32().allow_infinity(flag), seed).is_finite());
                    }
                }
            }
            Builder::AllowNegZero => {
                expect_builder_panic("allow_neg_zero", || {
                    composite_f64(kind).allow_neg_zero(flag)
                });
                expect_builder_panic("allow_neg_zero", || {
                    composite_f32(kind).allow_neg_zero(flag)
                });
                for seed in 0..8 {
                    if !flag {
                        assert!(!is_neg_zero(draw(&gen::f64().allow_neg_zero(flag), seed)));
                        assert!(!is_neg_zero(draw(&gen::f32().allow_neg_zero(flag), seed)));
                    }
                }
            }
        },
    )
    .seed(1)
    .runs(200)
    .failure_dir("none")
    .check();
}

fn is_neg_zero<F: Copy + PartialEq + Into<f64>>(value: F) -> bool {
    let value: f64 = value.into();
    value == 0.0 && value.is_sign_negative()
}

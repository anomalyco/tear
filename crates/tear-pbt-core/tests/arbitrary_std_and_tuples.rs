//! `Arbitrary` for common standard-library types, and tuple arity 1..=8 for `Arbitrary` and
//! `PropInput`.

use std::borrow::Cow;
use std::cell::RefCell;
use std::collections::{BinaryHeap, VecDeque};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};
use std::num::{
    NonZeroI128, NonZeroI16, NonZeroI32, NonZeroI64, NonZeroI8, NonZeroIsize, NonZeroU128,
    NonZeroU16, NonZeroU32, NonZeroU64, NonZeroU8, NonZeroUsize, Wrapping,
};
use std::path::PathBuf;

use tear_pbt_core::gen::Arbitrary;
use tear_pbt_core::runner::PropInput;
use tear_pbt_core::tape::SpanKind;
use tear_pbt_core::{gen, property, ChoiceSource, Gen, SplitMix64};

fn draw<T: 'static>(g: &Gen<T>, seed: u64) -> T {
    let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
    g.draw(&mut src).expect("exploring draw cannot reject")
}

fn draws<T: 'static>(g: &Gen<T>, n: u64) -> Vec<T> {
    (0..n).map(|seed| draw(g, seed)).collect()
}

#[test]
fn arbitrary_tuples_go_up_to_eight() {
    type Seven = (u8, u16, u32, u64, i8, i16, i32);
    type Eight = (u8, u16, u32, u64, i8, i16, i32, i64);
    let eight = <Eight as Arbitrary>::arbitrary();
    let expected = gen::tuple((
        u8::arbitrary(),
        u16::arbitrary(),
        u32::arbitrary(),
        u64::arbitrary(),
        i8::arbitrary(),
        i16::arbitrary(),
        i32::arbitrary(),
        i64::arbitrary(),
    ));
    for seed in 0..50 {
        assert_eq!(draw(&eight, seed), draw(&expected, seed), "seed {seed}");
    }
    let seven = <Seven as Arbitrary>::arbitrary();
    let _ = draw(&seven, 0);
}

#[test]
fn prop_input_tuples_go_up_to_eight() {
    let input = (
        gen::constant(1u8),
        gen::constant(2u16),
        gen::constant(3u32),
        gen::constant(4u64),
        gen::constant(-5i8),
        gen::constant(-6i16),
        gen::constant(-7i32),
        gen::constant(-8i64),
    );
    let mut src = ChoiceSource::exploring(SplitMix64::new(1), true);
    let got = input.draw_args(&mut src).expect("constant arguments draw");
    assert_eq!(got, (1, 2, 3, 4, -5, -6, -7, -8));
    let tape = src.finish();
    assert_eq!(tape.spans.len(), 8);
    assert!(tape.spans.iter().all(|s| s.kind == SpanKind::Arg));
}

macro_rules! check_non_zero {
    ($ty:ty, $expected:expr) => {{
        let g = <$ty as Arbitrary>::arbitrary();
        let expected = $expected;
        for seed in 0..200 {
            let got = draw(&g, seed);
            assert_ne!(got.get(), 0, "{} drew zero", stringify!($ty));
            assert_eq!(
                got.get(),
                draw(&expected, seed),
                "{} differs from its range generator at seed {seed}",
                stringify!($ty)
            );
        }
    }};
}

#[test]
fn nonzero_unsigned_integers_draw_their_full_positive_range() {
    check_non_zero!(NonZeroU8, gen::u8_range(1..=u8::MAX));
    check_non_zero!(NonZeroU16, gen::u16_range(1..=u16::MAX));
    check_non_zero!(NonZeroU32, gen::u32_range(1..=u32::MAX));
    check_non_zero!(NonZeroU64, gen::u64_range(1..=u64::MAX));
    check_non_zero!(NonZeroU128, gen::u128_range(1..=u128::MAX));
    check_non_zero!(NonZeroUsize, gen::usize_range(1..=usize::MAX));
}

fn assert_both_signs(name: &str, values: impl IntoIterator<Item = i128>) {
    let values: Vec<i128> = values.into_iter().collect();
    assert!(!values.is_empty());
    assert!(values.iter().all(|&v| v != 0), "{name} drew zero");
    assert!(
        values.iter().any(|&v| v > 0),
        "{name} never drew a positive value"
    );
    assert!(
        values.iter().any(|&v| v < 0),
        "{name} never drew a negative value"
    );
    assert!(values.contains(&-1), "{name} never drew -1");
}

#[test]
fn nonzero_signed_integers_draw_both_signs() {
    check_non_zero!(
        NonZeroI8,
        gen::one_of([gen::i8_range(1..=i8::MAX), gen::i8_range(i8::MIN..=-1)])
    );
    check_non_zero!(
        NonZeroI16,
        gen::one_of([gen::i16_range(1..=i16::MAX), gen::i16_range(i16::MIN..=-1)])
    );
    check_non_zero!(
        NonZeroI32,
        gen::one_of([gen::i32_range(1..=i32::MAX), gen::i32_range(i32::MIN..=-1)])
    );
    check_non_zero!(
        NonZeroI64,
        gen::one_of([gen::i64_range(1..=i64::MAX), gen::i64_range(i64::MIN..=-1)])
    );
    check_non_zero!(
        NonZeroIsize,
        gen::one_of([
            gen::isize_range(1..=isize::MAX),
            gen::isize_range(isize::MIN..=-1)
        ])
    );

    assert_both_signs(
        "NonZeroI8",
        draws(&<NonZeroI8 as Arbitrary>::arbitrary(), 200)
            .into_iter()
            .map(|v| i128::from(v.get())),
    );
    assert_both_signs(
        "NonZeroI16",
        draws(&<NonZeroI16 as Arbitrary>::arbitrary(), 200)
            .into_iter()
            .map(|v| i128::from(v.get())),
    );
    assert_both_signs(
        "NonZeroI32",
        draws(&<NonZeroI32 as Arbitrary>::arbitrary(), 200)
            .into_iter()
            .map(|v| i128::from(v.get())),
    );
    assert_both_signs(
        "NonZeroI64",
        draws(&<NonZeroI64 as Arbitrary>::arbitrary(), 200)
            .into_iter()
            .map(|v| i128::from(v.get())),
    );
    assert_both_signs(
        "NonZeroIsize",
        draws(&<NonZeroIsize as Arbitrary>::arbitrary(), 200)
            .into_iter()
            .map(|v| v.get() as i128),
    );
}

#[test]
fn nonzero_128_bit_integers_keep_their_high_bits_and_signs() {
    check_non_zero!(NonZeroU128, gen::u128_range(1..=u128::MAX));
    check_non_zero!(
        NonZeroI128,
        gen::one_of([
            gen::i128_range(1..=i128::MAX),
            gen::i128_range(i128::MIN..=-1)
        ])
    );

    let u = draws(&<NonZeroU128 as Arbitrary>::arbitrary(), 400);
    assert!(u.iter().any(|v| v.get() > u128::from(u64::MAX)));

    let i = draws(&<NonZeroI128 as Arbitrary>::arbitrary(), 400);
    assert!(i.iter().any(|v| v.get() > i128::from(i64::MAX)));
    assert!(i.iter().any(|v| v.get() < i128::from(i64::MIN)));
}

#[test]
fn collection_wrappers_and_paths_generate() {
    let deques = draws(&<VecDeque<u8> as Arbitrary>::arbitrary(), 100);
    assert!(deques.iter().all(|d| d.len() <= 32));
    assert!(deques.iter().any(|d| !d.is_empty()));

    let heaps = draws(&<BinaryHeap<i16> as Arbitrary>::arbitrary(), 100);
    assert!(heaps.iter().all(|h| h.len() <= 32));
    for heap in heaps {
        let sorted = heap.into_sorted_vec();
        assert!(sorted.windows(2).all(|w| w[0] <= w[1]));
    }

    let wrapped = draws(&<Wrapping<u64> as Arbitrary>::arbitrary(), 100);
    assert!(wrapped.iter().any(|w| w.0 != 0));

    let cows = draws(&<Cow<'static, str> as Arbitrary>::arbitrary(), 100);
    assert!(cows.iter().all(|c| matches!(c, Cow::Owned(_))));

    let paths = draws(&<PathBuf as Arbitrary>::arbitrary(), 200);
    assert!(paths.iter().any(|p| !p.as_os_str().is_empty()));
}

#[test]
fn ip_and_socket_addresses_cover_both_families() {
    let v4 = draws(&<Ipv4Addr as Arbitrary>::arbitrary(), 200);
    assert!(v4.iter().any(|a| !a.is_unspecified()));
    let v6 = draws(&<Ipv6Addr as Arbitrary>::arbitrary(), 200);
    assert!(v6.iter().any(|a| !a.is_unspecified()));

    let addrs = draws(&<IpAddr as Arbitrary>::arbitrary(), 200);
    assert!(addrs.iter().any(IpAddr::is_ipv4));
    assert!(addrs.iter().any(IpAddr::is_ipv6));

    let sockets = draws(&<SocketAddr as Arbitrary>::arbitrary(), 400);
    assert!(sockets.iter().any(SocketAddr::is_ipv4));
    assert!(sockets.iter().any(SocketAddr::is_ipv6));
}

macro_rules! signed_nonzero_property {
    ($ty:ty, $min:expr) => {{
        let seen = RefCell::new(Vec::new());
        property(<$ty as Arbitrary>::arbitrary(), |_cx, v: $ty| {
            assert_ne!(v.get(), 0, "{} drew zero", stringify!($ty));
            seen.borrow_mut().push(v.get());
        })
        .seed(1)
        .runs(800)
        .failure_dir("none")
        .check();

        let values = seen.into_inner();
        assert_eq!(values.len(), 800);
        assert!(
            values.iter().any(|&v| v > 0),
            "{} never drew a positive value",
            stringify!($ty)
        );
        assert!(
            values.iter().any(|&v| v < 0),
            "{} never drew a negative value",
            stringify!($ty)
        );
        assert!(values.contains(&-1), "{} never drew -1", stringify!($ty));
        assert!(values.contains(&$min), "{} never drew MIN", stringify!($ty));
    }};
}

#[test]
fn signed_nonzero_draws_are_never_zero_and_reach_both_extremes() {
    signed_nonzero_property!(NonZeroI8, i8::MIN);
    signed_nonzero_property!(NonZeroI16, i16::MIN);
    signed_nonzero_property!(NonZeroI32, i32::MIN);
    signed_nonzero_property!(NonZeroI64, i64::MIN);
    signed_nonzero_property!(NonZeroI128, i128::MIN);
    signed_nonzero_property!(NonZeroIsize, isize::MIN);
}

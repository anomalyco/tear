//! Dogfooding self-tests exercising #[derive(Arbitrary)] and #[tear_pbt::test].

use tear_pbt::prelude::*;
use tear_pbt::{atom_rank, decode_token, encode_token, rank_to_value, ChoiceSource, SplitMix64};

#[derive(Clone, Debug, PartialEq, Eq, Arbitrary)]
struct KeyCase {
    #[arbitrary(with = gen::string().max_len(16))]
    prefix: String,
    #[arbitrary(with = gen::string().max_len(16))]
    suffix: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Arbitrary)]
struct PairWrap<T>(T, #[arbitrary(with = gen::u8_range(0..=10))] u8);

#[derive(Clone, Debug, PartialEq, Eq, Arbitrary)]
enum SampleCmd {
    Ping,
    Put {
        #[arbitrary(with = gen::alphanumeric().min_len(1).max_len(8))]
        key: String,
        val: i32,
    },
    Batch(#[arbitrary(with = gen::vec(gen::i16_range(-20..=20), 0..=4))] Vec<i16>),
}

#[tear_pbt::test(profile = "pr", seed = 101)]
fn prop_atom_rank_is_bijective(width: u64, raw_z: u64, raw_v: u64) {
    let (z, v) = if width == 0 {
        (raw_z, raw_v)
    } else {
        (raw_z % width, raw_v % width)
    };
    let r = atom_rank(v, width, z);
    if width != 0 {
        assert!(r < width);
    }
    assert_eq!(rank_to_value(r, width, z), v);
    assert_eq!(atom_rank(z, width, z), 0);
}

#[tear_pbt::test(profile = "pr", seed = 202)]
fn prop_derived_arbitrary_replays_identically(cx: &mut PropCx, seed: u64, _wrap: PairWrap<bool>) {
    let g = SampleCmd::arbitrary();
    let mut explore_src = ChoiceSource::exploring(SplitMix64::new(seed), true);
    let val1 = g.draw_arg(&mut explore_src).unwrap();
    let tape1 = explore_src.finish();

    cx.collect(match &val1 {
        SampleCmd::Ping => "ping",
        SampleCmd::Put { .. } => "put",
        SampleCmd::Batch(_) => "batch",
    });

    let tok = encode_token(seed, &tape1);
    let dec = decode_token(&tok).expect("encoded token must decode");
    assert_eq!(encode_token(dec.seed, &dec.tape), tok);

    let mut replay_src = ChoiceSource::replaying(dec.tape);
    let val2 = g.draw_arg(&mut replay_src).unwrap();
    let tape2 = replay_src.finish();
    assert_eq!(val1, val2);
    assert_eq!(tape1, tape2);
}

#[tear_pbt::test(profile = "pr", seed = 909)]
fn prop_f32_range_replays_and_stays_inside_bounds(seed: u64, a: f32, b: f32) {
    let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
    let g = gen::f32_range(lo..=hi);
    for i in 0..16 {
        let s = seed.wrapping_add(i);
        let mut first = ChoiceSource::exploring(SplitMix64::new(s), true);
        let v = g.draw(&mut first).unwrap();
        assert!(v.is_finite(), "{v}");
        assert!(lo <= v && v <= hi, "{v} outside {lo}..={hi}");
        let mut second = ChoiceSource::exploring(SplitMix64::new(s), true);
        let again = g.draw(&mut second).unwrap();
        assert_eq!(v.to_bits(), again.to_bits());
        assert_eq!(first.finish(), second.finish());
    }
}

#[tear_pbt::test(profile = "pr", seed = 707)]
fn prop_char_range_draws_stay_in_range_and_never_a_surrogate(
    cx: &mut PropCx,
    seed: u64,
    a: char,
    b: char,
) {
    let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
    cx.collect(if (lo as u32) < 0xD800 && (hi as u32) >= 0xE000 {
        "spans the gap"
    } else {
        "one side"
    });
    let g = gen::char_range(lo..=hi);
    for i in 0..8u64 {
        let mut src = ChoiceSource::exploring(SplitMix64::new(seed.wrapping_add(i)), true);
        let c = g.draw(&mut src).unwrap();
        assert!(lo <= c && c <= hi, "{c:?} outside {lo:?}..={hi:?}");
        assert!(
            !(0xD800..=0xDFFF).contains(&(c as u32)),
            "{c:?} is a surrogate"
        );
        assert_eq!(char::from_u32(c as u32), Some(c));
    }
}

#[tear_pbt::test(profile = "pr", seed = 808, runs = 40)]
fn prop_string_of_length_counts_chars_within_bounds(
    cx: &mut PropCx,
    seed: u64,
    a: char,
    b: char,
    min: u8,
    max: u8,
) {
    let (lo, hi) = if a <= b { (a, b) } else { (b, a) };
    let (min_len, max_len) = if min <= max {
        (usize::from(min), usize::from(max))
    } else {
        (usize::from(max), usize::from(min))
    };
    let g = gen::string_of(gen::char_range(lo..=hi), min_len..=max_len);
    cx.collect(if min_len == max_len {
        "fixed"
    } else {
        "ranged"
    });
    let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
    let s = g.draw(&mut src).unwrap();
    let n = s.chars().count();
    assert!(
        (min_len..=max_len).contains(&n),
        "{n} chars outside {min_len}..={max_len}: {s:?}"
    );
    assert!(
        s.chars().all(|c| lo <= c && c <= hi),
        "{s:?} outside {lo:?}..={hi:?}"
    );
}

fn prefix_upper_bound_correct(prefix: &str) -> Option<String> {
    let mut chars: Vec<char> = prefix.chars().collect();
    while let Some(last) = chars.pop() {
        let mut next_cp = (last as u32) + 1;
        if next_cp == 0xD800 {
            next_cp = 0xE000;
        }
        if let Some(next_ch) = char::from_u32(next_cp) {
            chars.push(next_ch);
            return Some(chars.into_iter().collect());
        }
    }
    None
}

fn in_prefix_range(candidate: &str, prefix: &str, upper: Option<&str>) -> bool {
    candidate >= prefix && upper.is_none_or(|u| candidate < u)
}

#[tear_pbt::test(profile = "pr", seed = 303)]
fn prop_unicode_prefix_range_admits_iff_starts_with(cx: &mut PropCx, case: KeyCase) {
    cx.collect(if case.suffix.is_empty() {
        "exact"
    } else {
        "extended"
    });
    cx.target(case.prefix.chars().count() as f64, "prefix-len");
    let upper = prefix_upper_bound_correct(&case.prefix);
    let combined = format!("{}{}", case.prefix, case.suffix);
    assert_eq!(
        in_prefix_range(&combined, &case.prefix, upper.as_deref()),
        combined.starts_with(&case.prefix)
    );
}

// Buggy prefix upper-bound helper (C-kv-1): increments last scalar codepoint by +1 without
// skipping the UTF-16 surrogate gap (0xD800..=0xDFFF), falling back to prefix itself on U+D7FF!
fn prefix_upper_bound_buggy_surrogate_gap(prefix: &str) -> Option<String> {
    let mut chars: Vec<char> = prefix.chars().collect();
    let last = chars.pop()?;
    match char::from_u32((last as u32) + 1) {
        Some(next_ch) => {
            chars.push(next_ch);
            Some(chars.into_iter().collect())
        }
        None => Some(prefix.to_owned()),
    }
}

#[test]
#[ignore = "intentional failing example used to demonstrate canonical report and PBT_REPLAY"]
fn demo_failing_unicode_prefix_bound() {
    property(KeyCase::arbitrary(), |cx, case| {
        cx.collect(if case.suffix.is_empty() {
            "exact"
        } else {
            "extended"
        });
        let upper = prefix_upper_bound_buggy_surrogate_gap(&case.prefix);
        let candidate = format!("{}{}", case.prefix, case.suffix);
        prop_assert_eq!(
            in_prefix_range(&candidate, &case.prefix, upper.as_deref()),
            candidate.starts_with(&case.prefix)
        );
    })
    .id("demo_failing_unicode_prefix_bound")
    .property_id("KV-1")
    .title("range [prefix, upper) admits candidate iff candidate starts with prefix")
    .seed(42)
    .runs(200)
    .failure_dir("none")
    .check();
}

#[derive(Clone, Debug, Arbitrary)]
struct StdFields {
    id: std::num::NonZeroU32,
    queue: std::collections::VecDeque<u8>,
    heap: std::collections::BinaryHeap<i8>,
    wrapped: std::num::Wrapping<u64>,
    name: std::borrow::Cow<'static, str>,
    path: std::path::PathBuf,
    ip: std::net::IpAddr,
    socket: std::net::SocketAddr,
}

#[tear_pbt::test(profile = "pr", seed = 505, runs = 20)]
fn prop_derived_struct_with_std_fields(cx: &mut PropCx, case: StdFields) {
    cx.collect(if case.queue.is_empty() {
        "empty"
    } else {
        "queued"
    });
    assert!(case.id.get() > 0);
    assert!(case.queue.len() <= 32);
    assert!(case.heap.len() <= 32);
    assert!(matches!(case.name, std::borrow::Cow::Owned(_)));
    assert_eq!(
        case.socket
            .to_string()
            .parse::<std::net::SocketAddr>()
            .unwrap(),
        case.socket
    );
    let _ = (case.wrapped, case.path, case.ip);
}

#[tear_pbt::test(profile = "pr", seed = 606, runs = 20)]
fn prop_eight_generated_arguments(
    cx: &mut PropCx,
    a: u8,
    b: u16,
    c: u32,
    d: u64,
    e: i8,
    f: i16,
    g: i32,
    h: i64,
) {
    cx.collect(if a.is_multiple_of(2) { "even" } else { "odd" });
    assert_eq!(a.to_string().parse::<u8>().unwrap(), a);
    assert_eq!(b.to_string().parse::<u16>().unwrap(), b);
    assert_eq!(c.to_string().parse::<u32>().unwrap(), c);
    assert_eq!(d.to_string().parse::<u64>().unwrap(), d);
    assert_eq!(e.to_string().parse::<i8>().unwrap(), e);
    assert_eq!(f.to_string().parse::<i16>().unwrap(), f);
    assert_eq!(g.to_string().parse::<i32>().unwrap(), g);
    assert_eq!(h.to_string().parse::<i64>().unwrap(), h);
}

#[test]
fn property_takes_eight_generators() {
    property(
        (
            gen::constant(1u8),
            gen::constant(2u16),
            gen::constant(3u32),
            gen::constant(4u64),
            gen::constant(-5i8),
            gen::constant(-6i16),
            gen::constant(-7i32),
            gen::constant(-8i64),
        ),
        |_cx, v: (u8, u16, u32, u64, i8, i16, i32, i64)| {
            assert_eq!(v, (1, 2, 3, 4, -5, -6, -7, -8));
        },
    )
    .seed(11)
    .runs(5)
    .failure_dir("none")
    .check();
}

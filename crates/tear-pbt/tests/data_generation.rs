//! Data generation outside a test runner: edge bias, labels, sampling, reports and coverage.

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};

use serde_json::Value;
use tear_pbt::runner::{coverage_status, CoverageStatus, ReportStatus};
use tear_pbt::{
    gen, property, regenerate, sample, Charset, ChoiceSource, Gen, SampleError, SplitMix64,
};

const EDGES: [i64; 7] = [0, 1, 127, 255, 32_767, 65_535, 1_000_000];

fn edge_hits(g: &Gen<i64>, seeds: u64) -> usize {
    (0..seeds)
        .filter(|s| {
            let mut src = ChoiceSource::exploring(SplitMix64::new(*s), true);
            EDGES.contains(&g.draw(&mut src).unwrap())
        })
        .count()
}

#[test]
fn edges_are_on_by_default_and_edges_false_removes_them() {
    let count = gen::i64_range(0..=1_000_000);
    assert!(edge_hits(&count, 400) > 20);
    assert_eq!(edge_hits(&count.clone().edges(false), 400), 0);
    assert_eq!(edge_hits(&gen::edges(count, false), 400), 0);
}

#[test]
fn innermost_edges_wins_and_outer_setting_is_restored() {
    let count = gen::i64_range(0..=1_000_000);
    let pair = gen::tuple((count.clone().edges(true), count)).edges(false);
    let (mut inner, mut outer) = (0, 0);
    for s in 0..400u64 {
        let mut src = ChoiceSource::exploring(SplitMix64::new(s), true);
        let (a, b) = pair.draw(&mut src).unwrap();
        inner += usize::from(EDGES.contains(&a));
        outer += usize::from(EDGES.contains(&b));
    }
    assert!(inner > 20);
    assert_eq!(outer, 0);
}

fn tool() -> Gen<(String, i64)> {
    gen::one_of(vec![
        gen::tuple((gen::constant("read".to_owned()), gen::i64_range(0..=3))).label("tool:read"),
        gen::tuple((gen::constant("shell".to_owned()), gen::i64_range(10..=99)))
            .label("tool:shell"),
    ])
}

#[test]
fn lazy_defers_building_the_generator_until_the_first_draw() {
    static BUILDS: AtomicUsize = AtomicUsize::new(0);
    let g = gen::lazy(|| {
        BUILDS.fetch_add(1, Ordering::SeqCst);
        gen::i64_range(0..=9)
    });
    assert_eq!(BUILDS.load(Ordering::SeqCst), 0);
    let mut src = ChoiceSource::exploring(SplitMix64::new(1), true);
    assert!((0..=9).contains(&g.draw(&mut src).unwrap()));
    assert_eq!(BUILDS.load(Ordering::SeqCst), 1);
    assert!((0..=9).contains(&g.draw(&mut src).unwrap()));
    assert_eq!(BUILDS.load(Ordering::SeqCst), 1);
}

#[derive(Clone, Debug, PartialEq)]
enum Nest {
    End,
    Next(Box<Nest>),
}

/// A self-referential generator: the recursive branch names the generator being defined.
fn nest() -> Gen<Nest> {
    gen::lazy(|| {
        gen::one_of([
            gen::constant(Nest::End),
            nest().map(|n| Nest::Next(Box::new(n))),
        ])
    })
}

#[test]
fn lazy_builds_self_referential_generators() {
    let values = sample(&nest(), 7, 100).unwrap();
    assert!(values.iter().any(|s| s.value == Nest::End));
    assert!(values.iter().any(|s| s.value != Nest::End));
    for s in &values {
        let mut depth = 0;
        let mut v = &s.value;
        while let Nest::Next(inner) = v {
            depth += 1;
            v = inner;
        }
        assert!(depth < 100, "depth {depth}");
    }
}

#[test]
fn open_ended_length_ranges_use_the_default_max() {
    for s in sample(&gen::vec(gen::bool(), 3..), 5, 100).unwrap() {
        assert!((3..=32).contains(&s.value.len()), "{:?}", s.value);
    }
    for s in sample(&gen::vec(gen::bool(), ..), 5, 100).unwrap() {
        assert!(s.value.len() <= 32, "{:?}", s.value);
    }
    for s in sample(&gen::bytes_len(..), 5, 50).unwrap() {
        assert!(s.value.len() <= 64, "{:?}", s.value);
    }
}

#[test]
#[should_panic(expected = "length range min (5) must be <= max (2)")]
fn inverted_length_range_panics_when_the_generator_is_built() {
    let (min, max) = (5usize, 2usize);
    let _ = gen::vec(gen::bool(), min..=max);
}

#[test]
fn char_is_the_unicode_charset() {
    for seed in 0..50u64 {
        let mut a = ChoiceSource::exploring(SplitMix64::new(seed), true);
        let mut b = ChoiceSource::exploring(SplitMix64::new(seed), true);
        assert_eq!(
            gen::char().draw(&mut a).unwrap(),
            gen::char_from(Charset::Unicode).draw(&mut b).unwrap()
        );
        assert_eq!(a.finish(), b.finish());
    }
}

#[test]
#[should_panic(expected = "char range start must be <= end")]
fn inverted_char_range_panics_when_the_generator_is_built() {
    let (start, end) = ('z', 'a');
    let _ = gen::char_range(start..=end);
}

#[test]
fn char_range_stays_inside_and_skips_surrogates() {
    let ranges = [
        ('\u{0}', '\u{10FFFF}'),
        ('\u{D7FF}', '\u{E001}'),
        ('a', 'z'),
        ('\u{D7FF}', '\u{D7FF}'),
    ];
    for (lo, hi) in ranges {
        let mut seen = Vec::new();
        for s in sample(&gen::char_range(lo..=hi), 9, 200).unwrap() {
            assert!(
                lo <= s.value && s.value <= hi,
                "{:?} outside {:?}..={:?}",
                s.value,
                lo,
                hi
            );
            assert!(!(0xD800..=0xDFFF).contains(&(s.value as u32)));
            seen.push(s.value);
        }
        if (lo, hi) == ('\u{D7FF}', '\u{E001}') {
            // Both sides of the gap are reachable, and the gap itself never is.
            assert!(seen.contains(&'\u{D7FF}') && seen.contains(&'\u{E000}'));
        }
    }
}

#[test]
fn char_range_shrinks_toward_its_start_across_the_surrogate_gap() {
    let failure = property(gen::char_range('\u{D7FF}'..='\u{E001}'), |_cx, c: char| {
        assert!(c < '\u{D7FF}')
    })
    .seed(1)
    .failure_dir("none")
    .run()
    .unwrap_err();
    assert_eq!(
        failure.minimal_counterexample.as_deref(),
        Some(format!("{:?}", '\u{D7FF}').as_str())
    );
}

#[test]
fn string_of_counts_characters_within_the_length_bounds() {
    let g = gen::string_of(gen::char_range('a'..='c'), 2..=5);
    let mut lengths = Vec::new();
    for s in sample(&g, 11, 200).unwrap() {
        let n = s.value.chars().count();
        assert!((2..=5).contains(&n), "{:?} has {n} chars", s.value);
        assert!(s.value.chars().all(|c| ('a'..='c').contains(&c)));
        lengths.push(n);
    }
    assert!(lengths.contains(&2) && lengths.contains(&5), "{lengths:?}");
}

#[test]
fn string_of_shrinks_to_the_shortest_and_first_characters() {
    // Every two-or-more character string fails, so shrinking reaches the two-character minimum
    // and the first character the range admits.
    let g = gen::string_of(gen::char_range('a'..='z'), 2..=4);
    let failure = property(g, |_cx, s: String| assert!(s.chars().count() < 2))
        .seed(4)
        .failure_dir("none")
        .run()
        .unwrap_err();
    assert_eq!(failure.minimal_counterexample.as_deref(), Some("\"aa\""));
}

#[test]
fn option_is_none_once_per_five_draws() {
    let values = sample(&gen::option(gen::constant(0i64)), 17, 1000).unwrap();
    let none = values.iter().filter(|s| s.value.is_none()).count();
    assert!(
        (130..=270).contains(&none),
        "None drawn {none} times in 1000"
    );
}

#[test]
fn sample_is_deterministic() {
    let a = sample(&tool(), 42, 20).unwrap();
    let b = sample(&tool(), 42, 20).unwrap();
    assert_eq!(a.len(), 20);
    assert_eq!(
        a.iter().map(|s| (&s.value, &s.token)).collect::<Vec<_>>(),
        b.iter().map(|s| (&s.value, &s.token)).collect::<Vec<_>>()
    );
    let c = sample(&tool(), 43, 20).unwrap();
    assert_ne!(
        a.iter().map(|s| &s.value).collect::<Vec<_>>(),
        c.iter().map(|s| &s.value).collect::<Vec<_>>()
    );
}

#[test]
fn sample_matches_the_property_phase_3_values() {
    let seen = RefCell::new(Vec::new());
    property(tool(), |_cx, v: (String, i64)| seen.borrow_mut().push(v))
        .seed(7)
        .runs(30)
        .failure_dir("none")
        .check();
    let drawn: Vec<_> = sample(&tool(), 7, 30)
        .unwrap()
        .into_iter()
        .map(|s| s.value)
        .collect();
    assert_eq!(drawn, seen.into_inner());
}

#[test]
fn tokens_regenerate_values_and_other_generators_are_refused() {
    for s in sample(&tool(), 1, 25).unwrap() {
        assert_eq!(regenerate(&tool(), &s.token).unwrap(), s.value);
        let want = if s.value.0 == "read" {
            "tool:read"
        } else {
            "tool:shell"
        };
        assert_eq!(s.labels, vec![want.to_owned()]);
    }
    let other = gen::vec(gen::i64_range(0..=1000), 3..=8);
    let bad = sample(&other, 1, 1).unwrap().remove(0);
    assert!(matches!(
        regenerate(&tool(), &bad.token),
        Err(SampleError::Mismatch(_))
    ));
}

#[test]
fn sample_skips_filter_rejections_and_gives_up_when_nothing_passes() {
    let even = gen::i64_range(0..=100).filter_with_tries(1, |n| n % 2 == 0);
    assert!(sample(&even, 5, 10)
        .unwrap()
        .iter()
        .all(|s| s.value % 2 == 0));
    let none = gen::i64_range(0..=100).filter_with_tries(1, |_| false);
    assert!(matches!(
        sample(&none, 5, 3),
        Err(SampleError::FilterTooMuch { .. })
    ));
}

#[test]
fn a_passing_run_reports_runs_statistics_labels_and_targets() {
    let n = gen::i64_range(0..=100).label("n");
    let g = gen::one_of(vec![n, gen::constant(-1i64).label("neg")]);
    let report = property(g, |cx, v: i64| {
        cx.collect_in("parity", if v % 2 == 0 { "even" } else { "odd" });
        cx.target(v as f64, "big");
    })
    .seed(3)
    .runs(50)
    .failure_dir("none")
    .check();
    assert_eq!(report.status, ReportStatus::Passed);
    assert!(report.failure.is_none());
    assert_eq!((report.seed, report.runs, report.rejected), (3, 50, 0));
    let events: Vec<_> = report
        .statistics
        .iter()
        .filter(|s| s.category == "events")
        .collect();
    let mut tags: Vec<_> = events.iter().map(|s| s.tag.as_str()).collect();
    tags.sort_unstable();
    assert_eq!(tags, ["n", "neg"]);
    assert_eq!(events.iter().map(|s| s.runs).sum::<usize>(), 50);
    let parity: usize = report
        .statistics
        .iter()
        .filter(|s| s.category == "parity")
        .map(|s| s.runs)
        .sum();
    assert_eq!(parity, 50);
    assert_eq!(report.targets.len(), 1);
    assert_eq!(report.targets[0].label, "big");
    assert!(report.targets[0].score >= 90.0);
}

#[test]
fn a_wide_integer_failure_shrinks_inside_its_high_and_low_atoms() {
    let failure = property(gen::i128_range(i128::MIN..=i128::MAX), |_cx, v: i128| {
        assert!(v < 1_000);
    })
    .seed(1)
    .failure_dir("none")
    .run()
    .unwrap_err();
    assert_eq!(failure.minimal_counterexample.as_deref(), Some("1000"));

    let failure = property(gen::u128_range(u128::MIN..=u128::MAX), |_cx, v: u128| {
        assert!(v < 1_000);
    })
    .seed(1)
    .failure_dir("none")
    .run()
    .unwrap_err();
    assert_eq!(failure.minimal_counterexample.as_deref(), Some("1000"));
}

#[test]
fn a_negative_wide_integer_failure_shrinks_toward_the_origin() {
    // Negative offsets sit in the bucket below the origin's, whose low atom shrinks upward:
    // shrinking -100 must reach -5, not run down to -2^64.
    let failure = property(gen::i128_range(i128::MIN..=i128::MAX), |_cx, v: i128| {
        assert!(v > -5);
    })
    .seed(1)
    .failure_dir("none")
    .run()
    .unwrap_err();
    assert_eq!(failure.minimal_counterexample.as_deref(), Some("-5"));

    // A bound 70 bits below the origin crosses several high-atom buckets, not just one.
    let bound = -(1i128 << 70) - 12345;
    let failure = property(
        gen::i128_range(i128::MIN..=i128::MAX),
        move |_cx, v: i128| {
            assert!(v > bound);
        },
    )
    .seed(3)
    .failure_dir("none")
    .run()
    .unwrap_err();
    assert_eq!(
        failure.minimal_counterexample.as_deref(),
        Some("-1180591620717411315769"),
        "the shrink target climbs through the buckets below the origin's"
    );
}

#[test]
fn arbitrary_wide_thresholds_shrink_to_exactly_the_threshold() {
    // An arbitrary threshold on either side of the origin (0), inside a 2^64 bucket: the
    // failure starts at the threshold and runs away from the origin, so the simplest
    // counterexample is exactly the threshold. (Thresholds near a bucket edge, or a nonzero
    // origin at one, hit a separate per-atom shrink limitation that predates this fix.)
    let cases = gen::i128_range(-(1i128 << 40)..=(1i128 << 40));
    property(cases, |_cx, threshold| {
        let g = gen::i128_range(i128::MIN..=i128::MAX);
        let failure = property(g, move |_cx, v: i128| {
            if threshold >= 0 {
                assert!(v < threshold, "{v} >= {threshold}");
            } else {
                assert!(v > threshold, "{v} <= {threshold}");
            }
        })
        .seed(1)
        .runs(100)
        .failure_dir("none")
        .run()
        .expect_err("a full-range draw crosses any threshold inside the band");
        let want = threshold.to_string();
        assert_eq!(
            failure.minimal_counterexample.as_deref(),
            Some(want.as_str()),
            "threshold {threshold}"
        );
    })
    .seed(1)
    .runs(24)
    .failure_dir("none")
    .check();
}

#[test]
fn a_failure_carries_the_counterexample_and_token_in_its_report() {
    let n = gen::i64_range(0..=100);
    let failure = property(n.clone(), |_cx, v: i64| assert!(v < 10, "planted: too big"))
        .seed(3)
        .failure_dir("none")
        .run()
        .unwrap_err();
    assert!(failure.to_string().contains("PBT_REPLAY="));
    let report = failure.property_report.clone().unwrap();
    assert_eq!(report.status, ReportStatus::Failed);
    let f = report.failure.unwrap();
    assert_eq!(f.verdict, "AssertionFailed");
    assert!(f.message.contains("planted"));
    assert_eq!(f.counterexample.as_deref(), Some("10"));
    assert_eq!(regenerate(&n, f.token.as_deref().unwrap()).unwrap(), 10);
}

#[test]
fn coverage_rule_matches_the_spec_vectors() {
    let raw = include_str!("../../../pbt/spec/fixtures/coverage/decisions.json");
    let data: Value = serde_json::from_str(raw).unwrap();
    let cases = data["cases"].as_array().unwrap();
    assert!(cases.len() > 20);
    for c in cases {
        let got = coverage_status(
            c["runs"].as_u64().unwrap() as usize,
            c["hits"].as_u64().unwrap() as usize,
            c["minPercent"].as_f64().unwrap(),
        );
        assert_eq!(
            got.as_str(),
            c["expectedStatus"].as_str().unwrap(),
            "{}",
            c["id"]
        );
    }
}

/// About 10% of values are "rare"; "common" is everything else.
fn kind() -> Gen<i64> {
    gen::frequency(vec![
        (9, gen::i64_range(0..=100).label("common")),
        (1, gen::i64_range(0..=100).label("rare")),
    ])
}

#[test]
fn met_coverage_passes_without_extra_runs() {
    let report = property(kind(), |_cx, _v: i64| {})
        .cover("common", 50.0)
        .cover("rare", 1.0)
        .seed(11)
        .runs(200)
        .failure_dir("none")
        .check();
    assert_eq!(report.runs, 200);
    let got: Vec<_> = report
        .coverage
        .iter()
        .map(|c| (c.label.as_str(), c.status))
        .collect();
    assert_eq!(
        got,
        [
            ("common", CoverageStatus::Met),
            ("rare", CoverageStatus::Met)
        ]
    );
    assert!(report.never_hit.is_empty());
}

#[test]
fn uncertain_coverage_extends_phase_3_in_batches() {
    let report = property(kind(), |_cx, _v: i64| {})
        .cover("rare", 5.0)
        .seed(11)
        .runs(100)
        .failure_dir("none")
        .check();
    assert_eq!(report.coverage[0].status, CoverageStatus::Met);
    assert!(report.runs > 100);
    assert_eq!(report.runs % 100, 0);
}

#[test]
fn planted_shortfall_fails_with_insufficient_coverage() {
    let failure = property(kind(), |_cx, _v: i64| {})
        .cover("rare", 30.0)
        .seed(11)
        .runs(100)
        .failure_dir("none")
        .run()
        .unwrap_err();
    assert!(failure.to_string().contains("InsufficientCoverage"));
    let report = failure.property_report.clone().unwrap();
    assert_eq!(report.status, ReportStatus::Failed);
    assert_eq!(report.failure.unwrap().verdict, "InsufficientCoverage");
    assert_eq!(report.coverage[0].status, CoverageStatus::Insufficient);
}

#[test]
fn never_hit_label_fails_and_is_listed() {
    let failure = property(kind(), |_cx, _v: i64| {})
        .cover("ghost", 0.0)
        .seed(11)
        .runs(20)
        .failure_dir("none")
        .run()
        .unwrap_err();
    assert!(failure.to_string().contains("never hit"));
    let report = failure.property_report.clone().unwrap();
    assert_eq!(report.never_hit, ["ghost"]);
    assert_eq!(report.coverage[0].status, CoverageStatus::Undecided);
    assert_eq!(report.runs, 2000);
}

#[test]
#[should_panic(expected = "percentage in [0, 100]")]
fn out_of_range_requirement_is_a_usage_error() {
    let _ = property(kind(), |_cx, _v: i64| {}).cover("rare", 101.0);
}

/// A map whose keys always collide: every entry after the first is a rejected duplicate, whose
/// value's label must be dropped with it.
fn colliding_map() -> Gen<BTreeMap<bool, i64>> {
    gen::btree_map(
        gen::constant(true),
        gen::one_of([
            gen::constant(0i64).label("zero"),
            gen::constant(1i64).label("one"),
        ]),
        0..=8,
    )
}

/// A unique vector whose elements are all equal, labelled by the branch that drew them.
fn colliding_unique_vec() -> Gen<Vec<i64>> {
    gen::unique_vec(
        gen::one_of([
            gen::constant(0i64).label("a"),
            gen::constant(0i64).label("b"),
        ]),
        0..=8,
    )
}

/// A set whose elements are all equal, labelled by the branch that drew them.
fn colliding_set() -> Gen<BTreeSet<i64>> {
    gen::btree_set(
        gen::one_of([
            gen::constant(0i64).label("a"),
            gen::constant(0i64).label("b"),
        ]),
        0..=8,
    )
}

fn map_labels(m: &BTreeMap<bool, i64>) -> Vec<String> {
    m.values()
        .map(|v| if *v == 0 { "zero" } else { "one" }.to_owned())
        .collect()
}

#[test]
fn rejected_duplicate_draws_leave_no_sample_labels() {
    let mut saw_nonempty = false;
    for s in sample(&colliding_map(), 3, 200).unwrap() {
        assert_eq!(s.labels, map_labels(&s.value), "map {:?}", s.value);
    }
    for s in sample(&colliding_set(), 3, 200).unwrap() {
        assert!(
            s.labels.len() <= s.value.len(),
            "set {:?} labels {:?}",
            s.value,
            s.labels
        );
        saw_nonempty |= !s.value.is_empty();
    }
    assert!(saw_nonempty);
}

#[test]
fn unique_vec_keeps_exact_lengths_and_distinct_elements() {
    let g = gen::unique_vec(gen::u8_range(0..=255), 5);
    for s in sample(&g, 4, 50).unwrap() {
        assert_eq!(s.value.len(), 5);
        let mut distinct = s.value.clone();
        distinct.sort_unstable();
        distinct.dedup();
        assert_eq!(distinct.len(), 5, "duplicate in {:?}", s.value);
    }
}

#[test]
fn unique_vec_dedupes_within_the_length_bounds() {
    let g = gen::unique_vec(gen::i64_range(0..=3), 0..=8);
    for s in sample(&g, 5, 200).unwrap() {
        let mut distinct = s.value.clone();
        distinct.sort_unstable();
        distinct.dedup();
        assert_eq!(distinct.len(), s.value.len(), "duplicate in {:?}", s.value);
        assert!(s.value.len() <= 8);
    }
}

#[test]
fn unique_vec_by_dedupes_by_its_key() {
    let g = gen::unique_vec_by(gen::u8_range(0..=255), 0..=8, |n| n % 2);
    let mut saw_both_keys = false;
    for s in sample(&g, 6, 200).unwrap() {
        let mut keys: Vec<_> = s.value.iter().map(|n| n % 2).collect();
        let before = keys.len();
        keys.sort_unstable();
        keys.dedup();
        assert_eq!(keys.len(), before, "duplicate key in {:?}", s.value);
        saw_both_keys |= before == 2;
    }
    assert!(saw_both_keys);
}

#[test]
fn unique_vec_rejected_duplicates_leave_no_sample_labels() {
    let mut saw_nonempty = false;
    for s in sample(&colliding_unique_vec(), 3, 200).unwrap() {
        assert!(s.value.len() <= 1, "{:?}", s.value);
        assert!(
            s.labels.len() <= s.value.len(),
            "vec {:?} labels {:?}",
            s.value,
            s.labels
        );
        saw_nonempty |= !s.value.is_empty();
    }
    assert!(saw_nonempty);
}

#[test]
fn rejected_duplicate_draws_do_not_count_toward_coverage() {
    let ones = RefCell::new(0usize);
    let report = property(colliding_map(), |_cx, m: BTreeMap<bool, i64>| {
        if m.values().any(|v| *v == 1) {
            *ones.borrow_mut() += 1;
        }
    })
    .cover("one", 0.0)
    .seed(11)
    .runs(300)
    .failure_dir("none")
    .check();
    assert_eq!(report.coverage[0].runs, *ones.borrow());

    let nonempty = RefCell::new(0usize);
    let report = property(colliding_set(), |_cx, s: BTreeSet<i64>| {
        if !s.is_empty() {
            *nonempty.borrow_mut() += 1;
        }
    })
    .cover("a", 0.0)
    .cover("b", 0.0)
    .seed(11)
    .runs(300)
    .failure_dir("none")
    .check();
    assert_eq!(
        report.coverage[0].runs + report.coverage[1].runs,
        *nonempty.borrow()
    );
}

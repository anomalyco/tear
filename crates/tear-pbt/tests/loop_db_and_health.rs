//! Tests for the 5-phase property loop, failure DB lifecycle, health checks, targeting, and stats.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tear_pbt::FailureStore;
use tear_pbt::{failure_db::sanitize_test_id, FileStore};

fn load_entries(
    dir: &std::path::Path,
    test_id: &str,
) -> std::io::Result<Vec<tear_pbt::FailureDbEntry>> {
    Ok(FileStore {
        dir: dir.to_owned(),
    }
    .load(test_id))
}

fn failure_file_path(dir: &std::path::Path, test_id: &str) -> std::path::PathBuf {
    FileStore {
        dir: dir.to_owned(),
    }
    .path(test_id)
}
use tear_pbt::prelude::*;
use tear_pbt::runner::EnvOverrides;
use tear_pbt::{
    decode_token, derive_subseed, encode_token, ChoiceAtom, FailureDbEntry, FailureOrigin,
    PlainTape, RunEnv, StdEnv, TAG_RUN_INDEX, TAG_TARGET,
};

fn temp_failure_dir(label: &str) -> std::path::PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "tear-pbt-test-{label}-{}-{}",
        std::process::id(),
        tear_pbt::prng::SplitMix64::new(label.len() as u64).next_u64()
    ));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

/// A fresh directory per call, for properties whose cases share the process.
fn unique_property_dir(label: &str) -> std::path::PathBuf {
    static NEXT: AtomicUsize = AtomicUsize::new(0);
    let n = NEXT.fetch_add(1, Ordering::SeqCst);
    let dir =
        std::env::temp_dir().join(format!("tear-pbt-test-{label}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    dir
}

#[test]
fn invalid_utf8_lines_are_skipped_and_save_keeps_later_entries() {
    let fdir = temp_failure_dir("db-invalid-utf8");
    std::fs::create_dir_all(&fdir).unwrap();
    let entry = |test_id: &str, value: u64| tear_pbt::FailureDbEntry {
        v: 1,
        test_id: test_id.to_owned(),
        origin: FailureOrigin::plain_assertion(),
        token: encode_token(
            3,
            &PlainTape::new(vec![ChoiceAtom::new(value, 1001, 0)], Vec::new()),
        ),
        flaky: false,
        recorded_at: String::new(),
    };
    let a = "suite::case";
    let b = "suite_case";
    assert_eq!(
        sanitize_test_id(a),
        sanitize_test_id(b),
        "the two ids must share a file for this test to mean anything"
    );
    let a_entry = entry(a, 1);
    let b_entry = entry(b, 2);
    let a_line = serde_json::to_string(&a_entry).unwrap();
    let b_line = serde_json::to_string(&b_entry).unwrap();

    // An invalid UTF-8 line, a CRLF-terminated valid entry, a malformed JSON line, and a final
    // valid entry with no trailing newline.
    let mut bytes = b"\xff\xfe invalid utf8\r\n".to_vec();
    bytes.extend_from_slice(b_line.as_bytes());
    bytes.extend_from_slice(b"\r\n{not json}\n");
    bytes.extend_from_slice(a_line.as_bytes());
    let path = fdir.join(format!("{}.jsonl", sanitize_test_id(a)));
    std::fs::write(&path, bytes).unwrap();

    let mut store = FileStore { dir: fdir.clone() };
    assert_eq!(store.load(a), vec![a_entry.clone()]);
    assert_eq!(store.load(b), vec![b_entry.clone()]);

    // Forgetting b's failures must keep the valid entry for a after the bad line.
    store.save(b, &[]);
    assert!(path.exists());
    assert_eq!(store.load(a), vec![a_entry]);
    assert!(store.load(b).is_empty());

    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn rewriting_a_shared_file_keeps_other_tests_lines_as_they_are() {
    let (a, b) = ("suite::case", "suite_case");
    let entry = |value: u64| FailureDbEntry {
        v: 1,
        test_id: a.to_owned(),
        origin: FailureOrigin::plain_assertion(),
        token: encode_token(
            3,
            &PlainTape::new(vec![ChoiceAtom::new(value, 1001, 0)], Vec::new()),
        ),
        flaky: false,
        recorded_at: String::new(),
    };
    // What TypeScript saves for one test id in two files, with fields a FailureDbEntry doesn't have.
    let line = |file: &str| {
        format!(
            r#"{{"v":1,"testId":"{b}","testFile":"{file}","describePath":["suite"],"origin":{{"property":"default","operator":"assertion","verdict":"assertionFailed"}},"token":"{}","flaky":false,"recordedAt":""}}"#,
            entry(5).token
        )
    };
    // A git checkout on Windows can end lines in CRLF, and an edited file can be indented.
    let others = [line("a.test.ts"), format!("  {}\t\r", line("b.test.ts"))];

    let fdir = temp_failure_dir("db-foreign-lines");
    std::fs::create_dir_all(&fdir).unwrap();
    let path = failure_file_path(&fdir, a);
    std::fs::write(&path, format!("{}\n{}\n", others[0], others[1])).unwrap();
    let saved = || -> Vec<String> {
        let text = std::fs::read_to_string(&path).unwrap();
        let text = text.strip_suffix('\n').expect("a final newline");
        text.split('\n').map(str::to_owned).collect()
    };
    let own = |value: u64| serde_json::to_string(&entry(value)).unwrap();

    let mut store = FileStore { dir: fdir.clone() };
    store.save(a, &[entry(9)]);
    assert_eq!(saved(), [own(9), others[0].clone(), others[1].clone()]);
    store.merge(a, &[entry(4)], &Default::default());
    assert_eq!(saved(), [own(4), others[0].clone(), others[1].clone()]);
    assert!(store.prune(a, &[entry(4).token].into()));
    assert_eq!(saved(), others);
    store.save(a, &[entry(9)]);
    store.save(a, &[]);
    assert_eq!(saved(), others);

    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn sanitize_test_id_handles_special_chars_and_long_names() {
    assert_eq!(sanitize_test_id("  foo::bar / baz!! "), "foo_bar_baz");
    let long = "a".repeat(140);
    let san = sanitize_test_id(&long);
    assert_eq!(san.len(), 84 + 1 + 8);
    assert!(san.starts_with(&"a".repeat(84)));
}

#[test]
fn colliding_sanitized_test_ids_keep_their_own_entries() {
    let fdir = temp_failure_dir("db-collision");
    let mut store = FileStore { dir: fdir.clone() };
    let entry = |test_id: &str, value: u64| tear_pbt::FailureDbEntry {
        v: 1,
        test_id: test_id.to_owned(),
        origin: FailureOrigin::plain_assertion(),
        token: tear_pbt::encode_token(
            3,
            &tear_pbt::PlainTape::new(vec![tear_pbt::ChoiceAtom::new(value, 1001, 0)], Vec::new()),
        ),
        flaky: false,
        recorded_at: String::new(),
    };
    let a = "suite::case";
    let b = "suite_case";
    assert_eq!(
        sanitize_test_id(a),
        sanitize_test_id(b),
        "the two ids must share a file for this test to mean anything"
    );

    store.save(a, &[entry(a, 1)]);
    store.save(b, &[entry(b, 2)]);
    assert_eq!(load_entries(&fdir, a).unwrap(), vec![entry(a, 1)]);
    assert_eq!(load_entries(&fdir, b).unwrap(), vec![entry(b, 2)]);

    // Forgetting one test's failures keeps the other test's entries in the shared file.
    store.save(b, &[]);
    assert!(failure_file_path(&fdir, a).exists());
    assert_eq!(load_entries(&fdir, a).unwrap(), vec![entry(a, 1)]);
    assert!(load_entries(&fdir, b).unwrap().is_empty());

    // Only the last test's entries going away deletes the file.
    store.save(a, &[]);
    assert!(!failure_file_path(&fdir, a).exists());
    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn save_writes_only_entries_for_its_own_test_id() {
    let fdir = temp_failure_dir("db-save-filter");
    let mut store = FileStore { dir: fdir.clone() };
    let entry = |test_id: &str, value: u64| tear_pbt::FailureDbEntry {
        v: 1,
        test_id: test_id.to_owned(),
        origin: FailureOrigin::plain_assertion(),
        token: tear_pbt::encode_token(
            3,
            &tear_pbt::PlainTape::new(vec![tear_pbt::ChoiceAtom::new(value, 1001, 0)], Vec::new()),
        ),
        flaky: false,
        recorded_at: String::new(),
    };
    let a = "suite::save";
    let b = "suite_save";
    assert_eq!(
        sanitize_test_id(a),
        sanitize_test_id(b),
        "the two ids must share a file for this test to mean anything"
    );

    store.save(a, &[entry(a, 1), entry(b, 2)]);
    assert_eq!(load_entries(&fdir, a).unwrap(), vec![entry(a, 1)]);
    assert!(
        load_entries(&fdir, b).unwrap().is_empty(),
        "another test's entry must not be written by this test's save"
    );
    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn a_shared_file_is_written_in_origin_then_test_id_order() {
    let fdir = temp_failure_dir("db-sorted");
    let mut store = FileStore { dir: fdir.clone() };
    let make = |test_id: &str, operator: &str, value: u64| tear_pbt::FailureDbEntry {
        v: 1,
        test_id: test_id.to_owned(),
        origin: FailureOrigin::new("default", operator, "assertionFailed"),
        token: tear_pbt::encode_token(
            3,
            &tear_pbt::PlainTape::new(vec![tear_pbt::ChoiceAtom::new(value, 1001, 0)], Vec::new()),
        ),
        flaky: false,
        recorded_at: String::new(),
    };
    let ids = |path: &std::path::Path| -> Vec<String> {
        std::fs::read_to_string(path)
            .unwrap()
            .lines()
            .map(|line| {
                let e: tear_pbt::FailureDbEntry = serde_json::from_str(line).unwrap();
                format!("{}:{}", e.origin.operator, e.test_id)
            })
            .collect()
    };

    // Two colliding ids with the same origin sort by test id; a later save rearranges by origin.
    store.save("suite_case", &[make("suite_case", "same", 2)]);
    store.save("suite::case", &[make("suite::case", "same", 1)]);
    let path = failure_file_path(&fdir, "suite::case");
    assert_eq!(ids(&path), ["same:suite::case", "same:suite_case"]);

    store.save("suite::case", &[make("suite::case", "zzz", 3)]);
    assert_eq!(ids(&path), ["same:suite_case", "zzz:suite::case"]);
    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn phase1_examples_and_xfail() {
    // xfail failing is expected and succeeds
    let ok_summary = property(gen::i64_range(0..=10), |_cx, x| {
        prop_assert!(x <= 10);
    })
    .failure_dir("none")
    .runs(10)
    .example(5)
    .xfail_example(99)
    .run()
    .expect("xfail failing should pass Phase 1");
    assert_eq!(ok_summary.runs, 10);

    // xfail passing triggers UnexpectedPass health check
    let err = property(gen::i64_range(0..=10), |_cx, x| {
        prop_assert!(x <= 100);
    })
    .failure_dir("none")
    .xfail_example(42)
    .run()
    .expect_err("passing xfail must fail");
    assert_eq!(err.health_check, Some(HealthCheck::UnexpectedPass));
}

#[test]
fn constant_from_shrinks_toward_the_first_value() {
    let err = property(
        gen::constant_from(["add", "delete", "update", "remove"]),
        |_cx, k| {
            prop_assert!(!k.contains('e'), "{k} has an e");
        },
    )
    .failure_dir("none")
    .seed(1)
    .run()
    .expect_err("must fail");
    assert_eq!(err.minimal_counterexample.as_deref(), Some("\"delete\""));
}

#[test]
fn counterexample_prints_nested_values_and_truncates_long_ones() {
    use tear_pbt::runner::report::{parse_max_value_chars, truncate_value_text};
    let nested = gen::vec(
        gen::vec(gen::vec(gen::i64_range(5..=5), 1..=1), 1..=1),
        1..=1,
    );
    let err = property(gen::vec(gen::vec(nested, 1..=1), 1..=1), |_cx, _v| {
        prop_assert!(false, "always fails");
    })
    .failure_dir("none")
    .seed(1)
    .run()
    .expect_err("must fail");
    assert_eq!(err.minimal_counterexample.as_deref(), Some("[[[[[5]]]]]"));
    assert!(err.format_canonical().contains("[[[[[5]]]]]"));

    assert_eq!(
        truncate_value_text("abcdef", 4),
        "abcd… (2 more characters)"
    );
    assert_eq!(truncate_value_text("abcde", 4), "abcd… (1 more character)");
    assert_eq!(truncate_value_text("abcd", 4), "abcd");
    assert_eq!(truncate_value_text("abcdef", 0), "abcdef");
    assert_eq!(truncate_value_text("ééé", 2), "éé… (1 more character)");
    assert_eq!(parse_max_value_chars(" 250 "), Ok(Some(250)));
    assert_eq!(parse_max_value_chars(""), Ok(None));
    assert!(parse_max_value_chars("-1").is_err());
}

#[test]
fn phase2_failure_db_persist_replay_and_prune_on_fix() {
    let fdir = temp_failure_dir("db-lifecycle");
    let fdir_str = fdir.to_string_lossy().into_owned();
    let test_id = "db-roundtrip-prop";

    // 1. Bug present: fails, shrinks to 42, writes .tear-failures/db-roundtrip-prop.jsonl
    let err1 = property(gen::i64_range(0..=1000), |_cx, x| {
        prop_assert!(x < 42, "x={x} exceeded bound 42");
    })
    .id(test_id)
    .seed(7)
    .failure_dir(fdir_str.clone())
    .run()
    .expect_err("planted bug must fail");
    assert_eq!(err1.minimal_counterexample.as_deref(), Some("42"));
    let jsonl = failure_file_path(&fdir, test_id);
    assert!(jsonl.exists(), "failure DB file should be created");
    let entries = load_entries(&fdir, test_id).unwrap();
    assert_eq!(entries.len(), 1);
    assert!(!entries[0].flaky);

    // 2. Bug narrowed (threshold raised to 80, but 42 is replayed first and passes, then 80 fails -> updates DB)
    // Wait: if bug still fails at >= 30, Phase 2 replays 42 immediately and re-shrinks to 30!
    let runs_seen = Arc::new(AtomicUsize::new(0));
    let runs_clone = Arc::clone(&runs_seen);
    let err2 = property(gen::i64_range(0..=1000), move |_cx, x| {
        runs_clone.fetch_add(1, Ordering::SeqCst);
        prop_assert!(x < 30);
    })
    .id(test_id)
    .seed(99999)
    .failure_dir(fdir_str.clone())
    .run()
    .expect_err("Phase 2 replay should fail immediately and re-shrink to 30");
    assert_eq!(err2.minimal_counterexample.as_deref(), Some("30"));

    // 3. Bug fixed: Phase 2 replays 30 (passes), Phase 3 runs 20 valid seeds (all pass), Phase 5 deletes .jsonl!
    property(gen::i64_range(0..=1000), |_cx, x| {
        prop_assert!(x <= 1000);
    })
    .id(test_id)
    .runs(20)
    .seed(1)
    .failure_dir(fdir_str)
    .run()
    .expect("fixed property should pass");
    assert!(
        !jsonl.exists(),
        "resolved .jsonl file must be deleted on full pass"
    );
    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn phase2_prunes_saved_failures_that_no_longer_decode_or_fit() {
    let fdir = temp_failure_dir("db-stale");
    let test_id = "db-stale-prop";
    let mut store = FileStore { dir: fdir.clone() };
    let entry = |operator: &str, token: String| tear_pbt::FailureDbEntry {
        v: 1,
        test_id: test_id.to_owned(),
        origin: FailureOrigin::new("default", operator, "assertionFailed"),
        token,
        flaky: false,
        recorded_at: String::new(),
    };
    // A tape of sixteen 5s makes the filter below give up; a corrupt token doesn't decode.
    let fives = tear_pbt::PlainTape::new(vec![tear_pbt::ChoiceAtom::new(5, 10, 0); 16], Vec::new());
    store.save(
        test_id,
        &[
            entry("corrupt", "tpbt1_not-a-token".to_owned()),
            entry("filtered", tear_pbt::encode_token(3, &fives)),
        ],
    );
    property(gen::i64_range(0..=9).filter(|x| *x != 5), |_cx, _x| {})
        .id(test_id)
        .runs(5)
        .seed(1)
        .failure_dir(fdir.to_string_lossy().into_owned())
        .run()
        .expect("the property passes");
    assert_eq!(
        load_entries(&fdir, test_id).unwrap(),
        Vec::new(),
        "entries that can never replay are pruned once the run passes"
    );
    let _ = std::fs::remove_dir_all(&fdir);
}

fn saved_values(dir: &std::path::Path, test_id: &str) -> Vec<(String, bool, u64)> {
    load_entries(dir, test_id)
        .unwrap()
        .into_iter()
        .map(|e| {
            let tape = decode_token(&e.token).unwrap().tape;
            (e.origin.operator, e.flaky, tape.atoms[0].value)
        })
        .collect()
}

#[test]
fn a_narrowed_bug_replaces_the_saved_witness_that_now_passes() {
    let fdir = temp_failure_dir("db-narrowed");
    let dir = fdir.to_string_lossy().into_owned();
    let test_id = "db-narrowed-prop";
    let run = |bound: i64, seed: u64| {
        property(gen::i64_range(0..=1000), move |_cx, x| {
            prop_assert!(x < bound, "x={x}");
        })
        .id(test_id)
        .seed(seed)
        .failure_dir(dir.clone())
        .run()
        .expect_err("the bug is planted")
    };
    assert_eq!(run(42, 7).minimal_counterexample.as_deref(), Some("42"));
    // The saved 42 passes now; exploration finds the narrowed bug and shrinks it to 80. 80 is
    // not shortlex-simpler than 42, but 42 no longer fails, so 80 replaces it.
    assert_eq!(
        run(80, 99_999).minimal_counterexample.as_deref(),
        Some("80")
    );
    assert_eq!(
        saved_values(&fdir, test_id),
        vec![("assertion".to_owned(), false, 80)]
    );
    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn a_saved_failure_with_a_shifted_origin_keeps_the_other_origins_witness() {
    let fdir = temp_failure_dir("db-shifted");
    let test_id = "db-shifted-prop";
    let mut store = FileStore { dir: fdir.clone() };
    let entry = |operator: &str, value: u64| tear_pbt::FailureDbEntry {
        v: 1,
        test_id: test_id.to_owned(),
        origin: FailureOrigin::new("default", operator, "assertionFailed"),
        token: tear_pbt::encode_token(
            3,
            &tear_pbt::PlainTape::new(vec![tear_pbt::ChoiceAtom::new(value, 1001, 0)], Vec::new()),
        ),
        flaky: false,
        recorded_at: String::new(),
    };
    // "a" was saved for 500, which now fails as "b"; "b" already has the simpler 10.
    store.save(test_id, &[entry("a", 500), entry("b", 10)]);
    let err = property(gen::i64_range(0..=1000), |cx, x| {
        if x >= 10 {
            cx.fail_with_origin(FailureOrigin::new("default", "b", "assertionFailed"), "big");
        }
    })
    .id(test_id)
    .seed(1)
    .max_shrink_trials(0)
    .failure_dir(fdir.to_string_lossy().into_owned())
    .run()
    .expect_err("the replayed entry fails");
    assert_eq!(err.minimal_counterexample.as_deref(), Some("500"));
    assert_eq!(
        saved_values(&fdir, test_id),
        vec![("a".to_owned(), false, 500), ("b".to_owned(), false, 10)],
        "the unshrunk 500 must not replace b's simpler witness"
    );
    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn a_saved_flaky_failure_that_fails_again_is_replaced_by_its_shrunk_witness() {
    let fdir = temp_failure_dir("db-reshrink");
    let test_id = "db-reshrink-prop";
    let mut store = FileStore { dir: fdir.clone() };
    store.save(
        test_id,
        &[tear_pbt::FailureDbEntry {
            v: 1,
            test_id: test_id.to_owned(),
            origin: FailureOrigin::plain_assertion(),
            token: tear_pbt::encode_token(
                3,
                &tear_pbt::PlainTape::new(
                    vec![tear_pbt::ChoiceAtom::new(500, 1001, 0)],
                    Vec::new(),
                ),
            ),
            flaky: true,
            recorded_at: String::new(),
        }],
    );
    let err = property(gen::i64_range(0..=1000), |_cx, x| {
        prop_assert!(x < 42);
    })
    .id(test_id)
    .seed(1)
    .failure_dir(fdir.to_string_lossy().into_owned())
    .run()
    .expect_err("the saved failure fails again");
    assert_eq!(err.minimal_counterexample.as_deref(), Some("42"));
    assert_eq!(
        err.master_seed, 1,
        "a phase 2 failure reports the campaign master seed, not the stored token's"
    );
    assert_eq!(
        err.property_report.as_ref().unwrap().seed,
        1,
        "the failure report and the property report agree on the seed"
    );
    let token = err.token.clone().expect("the failure has a token");
    assert_eq!(
        decode_token(&token).unwrap().seed,
        3,
        "the re-encoded token keeps the stored failure's trial seed"
    );
    assert_eq!(
        saved_values(&fdir, test_id),
        vec![("assertion".to_owned(), false, 42)]
    );
    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn filter_too_much_when_attempts_run_out_before_the_run_target() {
    // 5 runs allow 50 attempts: fewer than 100, so the 90% guard never looks, and a few pass,
    // so the run isn't starved either.
    let err = property(gen::i64_range(0..=999), |_cx, x| {
        assume!(x == 0);
    })
    .failure_dir("none")
    .runs(5)
    .seed(1)
    .run()
    .expect_err("too few valid runs must fail FilterTooMuch");
    assert_eq!(err.health_check, Some(HealthCheck::FilterTooMuch));
    let report = err.property_report.as_ref().unwrap();
    assert!(report.runs > 0 && report.runs < 5, "runs: {}", report.runs);
}

#[test]
fn health_checks_filter_too_much_and_flaky_detection() {
    let filter_err = property(gen::i64_range(0..=100), |_cx, x| {
        assume!(x > 1_000);
    })
    .failure_dir("none")
    .seed(1)
    .run()
    .expect_err("100% rejection must trigger FilterTooMuch");
    assert_eq!(filter_err.health_check, Some(HealthCheck::FilterTooMuch));

    // Flaky failure: fails once then passes on confirmation replay
    let fdir = temp_failure_dir("flaky");
    let calls = Arc::new(AtomicUsize::new(0));
    let calls_c = Arc::clone(&calls);
    let flaky_err = property(gen::i64_range(0..=100), move |_cx, _x| {
        let n = calls_c.fetch_add(1, Ordering::SeqCst);
        prop_assert!(n != 0, "transient race on first run");
    })
    .id("flaky-prop")
    .seed(1)
    .failure_dir(fdir.to_string_lossy().into_owned())
    .run()
    .expect_err("transient failure must trigger FlakyFailure");
    assert_eq!(flaky_err.health_check, Some(HealthCheck::FlakyFailure));
    let formatted = flaky_err.format_canonical();
    if cfg!(windows) {
        assert!(formatted.contains("$env:PBT_REPLAY='tpbt2_"));
    } else {
        assert!(formatted.contains("PBT_REPLAY=tpbt2_"));
    }
    let entries = load_entries(&fdir, "flaky-prop").unwrap();
    assert_eq!(entries.len(), 1);
    assert!(entries[0].flaky);
    let _ = std::fs::remove_dir_all(&fdir);
}

#[test]
fn target_hill_climbing_collect_stats_and_multi_bug_report() {
    // Without target(), 25 unguided draws on seed 12 miss exact needle x == 333 in 0..=1_000:
    property(gen::i64_range(0..=1_000), |_cx, x| {
        prop_assert!(x != 333);
    })
    .failure_dir("none")
    .seed(12)
    .runs(25)
    .run()
    .expect("25 unguided draws miss x == 333 on seed 12");

    // With target(-|x - 333|), Phase 4 hill-climbs from the closest Phase 3 draw right onto 333!
    let target_err = property(gen::i64_range(0..=1_000), |cx, x| {
        let dist = (x - 333).abs() as f64;
        cx.target(-dist, "near-333");
        prop_assert!(x != 333);
    })
    .failure_dir("none")
    .seed(12)
    .runs(25)
    .run()
    .expect_err("Phase 4 hill-climbing should walk onto exact needle x == 333");
    assert_eq!(target_err.minimal_counterexample.as_deref(), Some("333"));
    assert_eq!(
        target_err.master_seed, 12,
        "Phase 4 reports the campaign's master seed"
    );
    assert_eq!(
        target_err.property_report.as_ref().unwrap().seed,
        12,
        "the failure report and the property report agree on the seed"
    );

    let dec_tok = decode_token(target_err.token.as_deref().unwrap()).unwrap();
    assert_ne!(
        dec_tok.seed, 12,
        "Phase 4 token must store derived mut_seed rather than master_seed"
    );
    assert!(
        (0..50u64).any(|step| derive_subseed(12, step, TAG_TARGET) == dec_tok.seed),
        "Phase 4 token seed must match derive_subseed(master_seed, step, TAG_TARGET)"
    );

    // target(NaN | +Inf | -Inf) raises an immediate UsageError
    for bad_score in [f64::NAN, f64::INFINITY, f64::NEG_INFINITY] {
        let bad_err = property(gen::i64_range(0..=10), move |cx, _x| {
            cx.target(bad_score, "bad");
        })
        .failure_dir("none")
        .run()
        .expect_err("non-finite target score must fail");
        assert_eq!(bad_err.outcome_label, "UsageError");
    }

    // Multi-bug harvesting + statistics table
    let multi_err = property(gen::i64_range(-100..=100), |cx, x| {
        cx.collect(if x >= 0 { "non_neg" } else { "neg" });
        if x <= -50 {
            cx.fail_with_origin(
                FailureOrigin::new("P_NEG", "neg", "assertionFailed"),
                "negative bound violated",
            );
        }
        if x >= 10 {
            cx.fail_with_origin(
                FailureOrigin::new("P_POS", "pos", "assertionFailed"),
                "positive bound violated",
            );
        }
    })
    .id("multi-bug-prop")
    .failure_dir("none")
    .seed(4)
    .run()
    .expect_err("multi-bug property must fail");
    assert_eq!(multi_err.minimal_counterexample.as_deref(), Some("-50"));
    assert_eq!(multi_err.secondary_failures.len(), 1);
    assert_eq!(multi_err.secondary_failures[0].minimal_debug, "10");

    // Pass 6.3 full-width (width == 0) lexicographic borrow shrinks (hi, u64) to (0, 500)
    let borrow_err = property(
        (gen::i64_range(0..=5), gen::u64_range(0..=u64::MAX)),
        |_cx, (hi, lo)| {
            prop_assert!(hi < 1 && lo < 500);
        },
    )
    .failure_dir("none")
    .seed(30)
    .run()
    .expect_err("u64 borrow challenge must fail");
    assert_eq!(
        borrow_err.minimal_counterexample.as_deref(),
        Some("(0, 500)")
    );
}

#[test]
fn recursive_default_depth_and_override_builder() {
    #[derive(Clone, Debug, PartialEq, Eq)]
    enum BinTree {
        Leaf(i64),
        Branch(Box<BinTree>, Box<BinTree>),
    }
    impl BinTree {
        fn depth(&self) -> usize {
            match self {
                Self::Leaf(_) => 0,
                Self::Branch(l, r) => 1 + l.depth().max(r.depth()),
            }
        }
    }

    let default_tree = gen::recursive(gen::i64_range(0..=9).map(BinTree::Leaf), |sub| {
        gen::tuple((sub.clone(), sub)).map(|(l, r)| BinTree::Branch(Box::new(l), Box::new(r)))
    });
    let mut s0 = tear_pbt::ChoiceSource::exploring(tear_pbt::SplitMix64::new(0), true);
    let t0 = default_tree.draw_arg(&mut s0).unwrap();
    assert_eq!(t0.depth(), 5);

    let capped_tree = default_tree.max_depth(3);
    let mut s0_capped = tear_pbt::ChoiceSource::exploring(tear_pbt::SplitMix64::new(0), true);
    let t0_capped = capped_tree.draw_arg(&mut s0_capped).unwrap();
    assert!(t0_capped.depth() <= 3);
}

/// A property marked as an expected failure: `#[should_panic]` passes while the planted bug is
/// there and fails once it is fixed.
#[tear_pbt::test]
#[should_panic(expected = "Minimal counterexample")]
fn known_bug_is_an_expected_failure() {
    property(
        (gen::i64_range(0..=100), gen::i64_range(0..=100)),
        |_cx, (a, b)| {
            prop_assert!(a + b <= 100, "planted bug");
        },
    )
    .failure_dir("none")
    .check();
}

/// Child half of `pbt_seed_from_a_failure_report_reproduces_the_campaign`.
#[test]
fn pbt_seed_reproduces_campaign_child() {
    let Ok(expected) = std::env::var("TEAR_TEST_REPRO_SEED") else {
        return;
    };
    let expected: u64 = expected.parse().expect("numeric TEAR_TEST_REPRO_SEED");
    let err = property(gen::u8_range(0..=255), |_cx, _x| {
        prop_assert!(false, "planted failure");
    })
    .id("pbt-seed-repro")
    .failure_dir("none")
    .run()
    .expect_err("the property always fails");
    assert_eq!(
        err.master_seed, expected,
        "PBT_SEED is the master seed the report prints"
    );
    assert_eq!(
        err.property_report.as_ref().unwrap().seed,
        expected,
        "the failure report and the property report agree on the seed"
    );
    println!("TOKEN={}", err.token.as_deref().unwrap());
}

#[test]
fn pbt_seed_from_a_failure_report_reproduces_the_campaign() {
    const SEED: u64 = 7;
    let failing = || {
        property(gen::u8_range(0..=255), |_cx, _x| {
            prop_assert!(false, "planted failure");
        })
        .id("pbt-seed-repro")
        .failure_dir("none")
    };
    let err = failing()
        .seed(SEED)
        .run()
        .expect_err("the property always fails");
    assert_eq!(
        err.master_seed, SEED,
        "the report prints the campaign's master seed"
    );
    assert_eq!(
        err.property_report.as_ref().unwrap().seed,
        SEED,
        "the failure report and the property report agree on the seed"
    );
    let token = err.token.clone().expect("a property failure has a token");
    let dec = decode_token(&token).expect("the token decodes");
    assert_ne!(
        dec.seed, SEED,
        "the token still stores the failing trial's derived seed"
    );
    assert!(
        err.format_canonical()
            .contains(&format!("Verdict: AssertionFailed (seed = {SEED})")),
        "the printed verdict shows the master seed: {}",
        err.format_canonical()
    );

    let exe = std::env::current_exe().expect("current test binary");
    let out = std::process::Command::new(&exe)
        .args([
            "--exact",
            "pbt_seed_reproduces_campaign_child",
            "--nocapture",
        ])
        .env("PBT_SEED", SEED.to_string())
        .env("TEAR_TEST_REPRO_SEED", SEED.to_string())
        .env_remove("PBT_PROFILE")
        .env_remove("PBT_REPLAY")
        .env_remove("PBT_FAILURE_DIR")
        .env_remove("PBT_MAX_RUNS")
        .env_remove("PBT_STATS")
        .output()
        .expect("spawn the child test");
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success(),
        "PBT_SEED={SEED} must reproduce the failing campaign: {stdout}\n{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        stdout.contains(&format!("TOKEN={token}")),
        "the rerun replays the same failing trial: {stdout}"
    );
}

#[test]
fn slow_case_and_generation_budget_builders_raise_too_slow() {
    let slow = || {
        property(gen::u8_range(0..=10), |_cx, _n| {
            std::thread::sleep(std::time::Duration::from_millis(5));
        })
        .seed(1)
        .failure_dir("none")
    };

    let err = slow()
        .slow_case_ms(Some(0))
        .runs(10)
        .run()
        .expect_err("three slow cases are TooSlow");
    assert_eq!(err.health_check, Some(HealthCheck::TooSlow));
    assert!(err.message.contains("slow_case_ms"), "{}", err.message);

    let err = slow()
        .total_generation_timeout_ms(Some(0))
        .runs(10)
        .run()
        .expect_err("Phase 3 over its budget is TooSlow");
    assert_eq!(err.health_check, Some(HealthCheck::TooSlow));
    assert!(
        err.message.contains("Phase 3 exploration"),
        "{}",
        err.message
    );
}

/// A [`StdEnv`] whose clock advances `step_ms` on every read: Phase 3 spends fake time, so a
/// run sized past the default budget finishes at once. The settings are `StdEnv`'s own — these
/// tests are about what it derives for a run count.
struct FastClock {
    inner: StdEnv,
    now_ms: u64,
    step_ms: u64,
}

impl FastClock {
    fn new(step_ms: u64) -> Self {
        Self {
            inner: StdEnv::new(),
            now_ms: 0,
            step_ms,
        }
    }
}

impl RunEnv for FastClock {
    fn overrides(&mut self) -> Result<EnvOverrides, String> {
        self.inner.overrides()
    }

    fn now_ms(&mut self) -> u64 {
        let now = self.now_ms;
        self.now_ms += self.step_ms;
        now
    }

    fn timestamp(&mut self) -> String {
        "2026-01-01T00:00:00Z".to_owned()
    }
}

#[test]
fn raising_the_run_count_scales_the_default_phase3_budget() {
    // Two clock reads a trial: 1,000 runs spend 50s in Phase 3, past the `pr` profile's fixed
    // 30s budget, but inside the 300ms-per-run budget the std environment derives for 1,000.
    let mut env = FastClock::new(25);
    let report = property(gen::u8_range(0..=10), |_cx, _n| {})
        .failure_dir("none")
        .runs(1_000)
        .run_in(&mut env)
        .expect("raising the run count must not fail on a budget sized for 100 runs");
    assert_eq!(report.runs, 1_000);
}

#[test]
fn the_phase3_budget_too_slow_message_names_its_settings() {
    let mut env = FastClock::new(1);
    let err = property(gen::u8_range(0..=10), |_cx, _n| {})
        .failure_dir("none")
        .total_generation_timeout_ms(Some(0))
        .run_in(&mut env)
        .expect_err("a zero Phase 3 budget is TooSlow");
    assert_eq!(err.health_check, Some(HealthCheck::TooSlow));
    assert!(err.message.contains("PBT_MAX_RUNS"), "{}", err.message);
    assert!(
        err.message.contains("total_generation_timeout_ms"),
        "{}",
        err.message
    );
}

fn property_origin() -> Gen<FailureOrigin> {
    gen::tuple((gen::u8_range(0..=2), gen::u8_range(0..=2))).map(|(property, operator)| {
        FailureOrigin::new(
            format!("property{property}"),
            format!("operator{operator}"),
            "assertionFailed",
        )
    })
}

fn property_token() -> Gen<String> {
    gen::tuple((gen::u64_range(0..=999), gen::u64_range(1..=1000))).map(|(value, width)| {
        encode_token(
            3,
            &PlainTape::new(
                vec![ChoiceAtom::new(value.min(width - 1), width, 0)],
                Vec::new(),
            ),
        )
    })
}

fn property_entry(id: &str, origin: FailureOrigin, token: String, flaky: bool) -> FailureDbEntry {
    FailureDbEntry {
        v: 1,
        test_id: id.to_owned(),
        origin,
        token,
        flaky,
        recorded_at: String::new(),
    }
}

/// Entries in `.jsonl` order: origin, then test id (§8.1.3).
fn sorted_entries(mut entries: Vec<FailureDbEntry>) -> Vec<FailureDbEntry> {
    entries.sort_by(|a, b| {
        a.origin
            .cmp(&b.origin)
            .then_with(|| a.test_id.cmp(&b.test_id))
    });
    entries
}

#[test]
fn arbitrary_colliding_ids_keep_their_saved_entries_apart_in_one_file() {
    let raw_entry = gen::tuple((
        gen::u8_range(0..=1),
        property_origin(),
        property_token(),
        gen::bool(),
    ));
    let cases = gen::tuple((gen::u16_range(0..=999), gen::vec(raw_entry, 0..=4)));
    property(cases, |_cx, (suffix, raws)| {
        let dir = temp_failure_dir(&format!("db-prop-{suffix}"));
        let mut store = FileStore { dir: dir.clone() };
        let a = format!("suite::case{suffix}");
        let b = format!("suite_case{suffix}");
        assert_eq!(
            sanitize_test_id(&a),
            sanitize_test_id(&b),
            "the two ids must share a file for this property to mean anything"
        );

        let mut a_entries = vec![property_entry(
            &a,
            FailureOrigin::plain_assertion(),
            property_token_value(88),
            false,
        )];
        let mut b_entries = vec![property_entry(
            &b,
            FailureOrigin::plain_assertion(),
            property_token_value(99),
            false,
        )];
        for (slot, origin, token, flaky) in raws {
            if slot == 0 {
                a_entries.push(property_entry(&a, origin, token, flaky));
            } else {
                b_entries.push(property_entry(&b, origin, token, flaky));
            }
        }

        // Save b first: the shared file must still come out in origin-then-test-id order.
        store.save(&b, &b_entries);
        store.save(&a, &a_entries);
        assert_eq!(
            load_entries(&dir, &a).unwrap(),
            sorted_entries(a_entries.clone())
        );
        assert_eq!(
            load_entries(&dir, &b).unwrap(),
            sorted_entries(b_entries.clone())
        );

        let file = std::fs::read_to_string(failure_file_path(&dir, &a)).unwrap();
        let on_disk: Vec<FailureDbEntry> = file
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(on_disk, sorted_entries(on_disk.clone()));
        assert!(
            on_disk.iter().any(|e| e.test_id == a) && on_disk.iter().any(|e| e.test_id == b),
            "both tests' entries live in the shared file"
        );

        // Forgetting a's failures leaves b's entries alone.
        store.save(&a, &[]);
        assert!(load_entries(&dir, &a).unwrap().is_empty());
        assert_eq!(load_entries(&dir, &b).unwrap(), sorted_entries(b_entries));

        let _ = std::fs::remove_dir_all(&dir);
    })
    .seed(1)
    .runs(8)
    .failure_dir("none")
    .check();
}

fn property_token_value(value: u64) -> String {
    encode_token(
        3,
        &PlainTape::new(vec![ChoiceAtom::new(value, 1001, 0)], Vec::new()),
    )
}

#[test]
fn campaign_seed_and_token_trial_seed_agree_for_fresh_and_replayed_failures() {
    let cases = gen::tuple((gen::u64_range(0..=u64::MAX), gen::bool()));
    property(cases, |_cx, (campaign, from_db)| {
        let id = format!("seed-prop-{campaign}");
        let dir = unique_property_dir(&id);
        // Always different from the campaign seed, so a phase-2 replay that reported the
        // stored token's seed instead of the campaign's would be caught.
        let stored_seed = campaign ^ 0x9E37_79B9_7F4A_7C15;

        if from_db {
            let mut store = FileStore { dir: dir.clone() };
            store.save(
                &id,
                &[property_entry(
                    &id,
                    FailureOrigin::plain_assertion(),
                    encode_token(
                        stored_seed,
                        &PlainTape::new(vec![ChoiceAtom::new(500, 1001, 0)], Vec::new()),
                    ),
                    false,
                )],
            );
        }

        let failure = property(gen::i64_range(0..=1000), |_cx, value| {
            prop_assert!(value < 42, "value={value}");
        })
        .id(&id)
        .seed(campaign)
        .runs(100)
        .failure_dir(dir.to_string_lossy().into_owned())
        .run()
        .expect_err("x < 42 plants a failure");

        assert_eq!(
            failure.master_seed, campaign,
            "the failure report prints the campaign seed (from_db={from_db})"
        );
        let report = failure.property_report.as_ref().expect("a property report");
        assert_eq!(
            report.seed, campaign,
            "the property report carries the campaign seed (from_db={from_db})"
        );

        let token = failure.token.as_deref().expect("the failure has a token");
        let decoded = decode_token(token).expect("the re-encoded token decodes");
        if from_db {
            assert_eq!(
                decoded.seed, stored_seed,
                "a phase-2 replay's token keeps the saved failure's trial seed"
            );
        } else {
            assert!(
                (0..1000).any(|attempt| decoded.seed == derive_subseed(campaign, attempt, TAG_RUN_INDEX)),
                "a fresh failure's token carries the failing trial's derived seed"
            );
        }
        assert_eq!(failure.minimal_counterexample.as_deref(), Some("42"));

        let _ = std::fs::remove_dir_all(&dir);
    })
    .seed(1)
    .runs(8)
    .failure_dir("none")
    .check();
}

#[test]
fn parallel_colliding_saves_preserve_every_successful_write() {
    let dir = temp_failure_dir("parallel-saves");
    let ids: Vec<_> = (1..=8)
        .map(|n| format!("suite{}case", "_".repeat(n)))
        .collect();
    let barrier = std::sync::Barrier::new(ids.len());
    std::thread::scope(|scope| {
        for id in &ids {
            scope.spawn(|| {
                let mut store = FileStore { dir: dir.clone() };
                let entry = property_entry(
                    id,
                    FailureOrigin::plain_assertion(),
                    property_token_value(1),
                    false,
                );
                barrier.wait();
                assert!(store.save(id, &[entry]).is_some());
            });
        }
    });

    let saved = ids
        .iter()
        .filter(|id| !load_entries(&dir, id).unwrap().is_empty())
        .count();
    std::fs::remove_dir_all(dir).unwrap();
    assert_eq!(saved, ids.len(), "some successful saves were lost");
}

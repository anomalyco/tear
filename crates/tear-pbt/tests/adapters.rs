//! Tests for #[tear_pbt::test], #[derive(Arbitrary)] and batch verdict panics (§12).

use std::rc::Rc;
use std::time::Duration;
use tear_pbt::prelude::*;

fn non_zero_pair(c: &DerivedPacket) -> bool {
    c.code > 0
}

#[derive(Clone, Debug, Arbitrary)]
#[arbitrary(filter = non_zero_pair)]
struct DerivedPacket {
    #[arbitrary(with = gen::u16_range(1..=500))]
    code: u16,
    #[arbitrary(default)]
    tag_default: String,
    bytes_fixed: [u8; 3],
    ttl: Duration,
    boxed: Box<u8>,
    shared: Rc<bool>,
    op: DerivedOp,
}

#[derive(Clone, Debug, PartialEq, Eq, Arbitrary)]
enum DerivedOp {
    #[arbitrary(weight = 6)]
    Ping(#[arbitrary(with = gen::u8_range(0..=10))] u8),
    #[arbitrary(weight = 2)]
    Ack { seq: u32 },
    #[arbitrary(skip)]
    #[allow(dead_code)]
    NeverGenerated,
}

#[derive(Clone, Debug, PartialEq, Eq, Arbitrary)]
struct WideInts {
    signed: i128,
    unsigned: u128,
}

#[tear_pbt::test(profile = "pr", runs = 25, seed = 71)]
fn macro_derive_arbitrary_covers_128_bit_integers(_cx: &mut PropCx, ints: WideInts) {
    // Both fields compile through #[derive(Arbitrary)] with the default integer generators.
    let _ = (ints.signed, ints.unsigned);
}

#[tear_pbt::test(profile = "pr", runs = 30, seed = 99)]
fn macro_plain_sync_and_derive_arbitrary_features(cx: &mut PropCx, pkt: DerivedPacket) {
    assert!(pkt.code >= 1 && pkt.code <= 500);
    assert!(pkt.tag_default.is_empty());
    assert_ne!(pkt.op, DerivedOp::NeverGenerated);
    assert_eq!(pkt.bytes_fixed.len(), 3);
    let _ = (&pkt.ttl, &pkt.boxed, &pkt.shared);
    cx.collect(match pkt.op {
        DerivedOp::Ping(_) => "ping",
        DerivedOp::Ack { .. } => "ack",
        DerivedOp::NeverGenerated => "never",
    });
}

#[tear_pbt::test(runs = 20, seed = 42)]
async fn macro_plain_async_property(cx: &mut PropCx, vals: Vec<u8>) -> Result<(), String> {
    cx.collect(if vals.is_empty() {
        "empty"
    } else {
        "non-empty"
    });
    let got = YieldOnce(false).await;
    let n = async { vals.len() }.await;
    assert!(got);
    assert_eq!(n, vals.len());
    Ok(())
}

/// Set in the child processes `macro_options_reach_the_run` spawns so the `PBT_*` variables of
/// the outer run (say `PBT_FAILURE_DIR=none`) can't change what these tests assert.
const MACRO_OPTIONS_CHILD: &str = "TEAR_TEST_MACRO_OPTIONS_CHILD";

thread_local! {
    /// How many times `macro_options_show_stats`'s body has run in this thread.
    static MACRO_OPTIONS_TRIALS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

#[tear_pbt::test(
    id = "macro_options_show_stats",
    runs = 5,
    seed = 11,
    failure_dir = "none",
    show_stats = true,
    target_steps = 0,
    max_shrink_trials = 0
)]
fn macro_options_show_stats(cx: &mut PropCx, n: u8) {
    if std::env::var_os(MACRO_OPTIONS_CHILD).is_none() {
        return;
    }
    // `target_steps = 0` must keep Phase 4 from running: only the 5 Phase 3 trials call the body,
    // even though every trial targets a score. Without the budget Phase 4 would add trials, and
    // this assertion would fail.
    let trial = MACRO_OPTIONS_TRIALS.with(|c| {
        let trial = c.get() + 1;
        c.set(trial);
        trial
    });
    assert!(
        trial <= 5,
        "target_steps = 0 on #[tear_pbt::test] must skip Phase 4, but the body ran {trial} times"
    );
    cx.target(f64::from(n), "n");
    cx.collect(if n == 0 { "zero" } else { "nonzero" });
}

#[tear_pbt::test(
    id = "macro_options_failure",
    runs = 3,
    seed = 5,
    failure_dir = ".tear-failures/macro-options",
    target_steps = 0,
    max_shrink_trials = 0
)]
fn macro_options_failure() {
    if std::env::var_os(MACRO_OPTIONS_CHILD).is_none() {
        return;
    }
    let path = std::path::Path::new(".tear-failures/macro-options/macro_options_failure.jsonl");
    let _ = std::fs::remove_file(path);
    let err = property(gen::i32_range(0..=100), |_cx, x| {
        prop_assert!(x < 0, "x={x}");
    })
    .run()
    .expect_err("planted failure must fail");
    assert_eq!(
        err.shrink_trials, 0,
        "max_shrink_trials = 0 must skip shrinking"
    );
    assert!(
        path.exists(),
        "failure_dir must save the failure to {}",
        path.display()
    );
}

#[test]
fn macro_options_reach_the_run() {
    let exe = std::env::current_exe().expect("current test binary");
    let run_child = |name: &str| {
        std::process::Command::new(&exe)
            .args(["--exact", name, "--nocapture"])
            .env(MACRO_OPTIONS_CHILD, "1")
            .env_remove("PBT_FAILURE_DIR")
            .env_remove("PBT_PROFILE")
            .env_remove("PBT_MAX_RUNS")
            .env_remove("PBT_REPLAY")
            .env_remove("PBT_SEED")
            .env_remove("PBT_STATS")
            .output()
            .expect("spawn child test")
    };
    let text = |out: &std::process::Output| {
        format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )
    };

    let out = run_child("macro_options_show_stats");
    let output = text(&out);
    assert!(out.status.success(), "{output}");
    assert!(
        output.contains("Statistics for \"macro_options_show_stats\""),
        "show_stats = true on the attribute must print the table:\n{output}"
    );

    let path = std::path::Path::new(".tear-failures/macro-options/macro_options_failure.jsonl");
    let out = run_child("macro_options_failure");
    let output = text(&out);
    assert!(out.status.success(), "{output}");
    assert!(
        path.exists(),
        "failure_dir on the attribute must save the failure to {}",
        path.display()
    );
    let _ = std::fs::remove_dir_all(".tear-failures/macro-options");
}
/// Returns Pending once (waking itself), then Ready, so the async test really suspends.
struct YieldOnce(bool);

impl std::future::Future for YieldOnce {
    type Output = bool;
    fn poll(
        mut self: std::pin::Pin<&mut Self>,
        cx: &mut std::task::Context<'_>,
    ) -> std::task::Poll<bool> {
        if self.0 {
            std::task::Poll::Ready(true)
        } else {
            self.0 = true;
            cx.waker().wake_by_ref();
            std::task::Poll::Pending
        }
    }
}

/// Child half of `pbt_max_runs_env_overrides_code_and_profile`; a no-op unless the parent sets
/// `TEAR_TEST_EXPECT_RUNS`.
#[test]
fn pbt_max_runs_env_child() {
    let Ok(expected) = std::env::var("TEAR_TEST_EXPECT_RUNS") else {
        return;
    };
    let expected: usize = expected.parse().expect("numeric TEAR_TEST_EXPECT_RUNS");
    let plain = property(gen::i32_range(0..=100), |_cx, _x| {})
        .failure_dir("none")
        .runs(30)
        .run()
        .expect("plain property passes");
    assert_eq!(plain.runs, expected, "plain runs");
}

/// Child half of `pbt_profile_env_resolves_a_registered_custom_profile`; a no-op unless the
/// parent sets `TEAR_TEST_PROFILE_RUNS`.
#[test]
fn pbt_profile_env_registered_child() {
    let Ok(runs) = std::env::var("TEAR_TEST_PROFILE_RUNS") else {
        return;
    };
    let runs: usize = runs.parse().expect("numeric TEAR_TEST_PROFILE_RUNS");
    let mut profile = Profile::pr_plain();
    profile.name = "child-custom".to_owned();
    profile.max_runs = runs;
    register_profile(profile);
    let report = property(gen::i32_range(0..=100), |_cx, _x| {})
        .failure_dir("none")
        .seed(1)
        .run()
        .expect("the registered profile runs");
    assert_eq!(report.runs, runs, "the custom profile's run count");
}

#[test]
fn pbt_profile_env_resolves_a_registered_custom_profile() {
    let exe = std::env::current_exe().expect("current test binary");
    let out = std::process::Command::new(&exe)
        .args(["--exact", "pbt_profile_env_registered_child", "--nocapture"])
        .env("PBT_PROFILE", "child-custom")
        .env("TEAR_TEST_PROFILE_RUNS", "7")
        .env_remove("PBT_MAX_RUNS")
        .env_remove("PBT_SEED")
        .env_remove("PBT_REPLAY")
        .output()
        .expect("spawn child test");
    assert!(
        out.status.success(),
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn pbt_max_runs_env_overrides_code_and_profile() {
    let exe = std::env::current_exe().expect("current test binary");
    let run_child = |runs: &str, profile: Option<&str>| {
        let mut cmd = std::process::Command::new(&exe);
        cmd.args(["--exact", "pbt_max_runs_env_child", "--nocapture"])
            .env("PBT_MAX_RUNS", runs)
            .env("TEAR_TEST_EXPECT_RUNS", runs.trim())
            .env_remove("PBT_SEED")
            .env_remove("PBT_REPLAY");
        match profile {
            Some(p) => cmd.env("PBT_PROFILE", p),
            None => cmd.env_remove("PBT_PROFILE"),
        };
        cmd.output().expect("spawn child test")
    };
    let out = run_child(" 7 ", None);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    let out = run_child("9", Some("nightly"));
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stdout)
    );
    let bad = run_child("0", None);
    assert!(!bad.status.success());
    let bad_text = format!(
        "{}{}",
        String::from_utf8_lossy(&bad.stdout),
        String::from_utf8_lossy(&bad.stderr)
    );
    assert!(bad_text.contains("invalid PBT_MAX_RUNS"), "{bad_text}");
}

/// Child half of `pbt_replay_ignores_invalid_seed_and_max_runs`; a no-op unless the parent sets
/// `TEAR_TEST_PBT_REPLAY_INVALID_ENV`.
#[test]
fn pbt_replay_ignores_invalid_seed_and_max_runs_child() {
    let Ok(mode) = std::env::var("TEAR_TEST_PBT_REPLAY_INVALID_ENV") else {
        return;
    };
    let planted = mode == "plant" || std::env::var_os("PBT_REPLAY").is_some();
    property(gen::i32_range(0..=100), move |_cx, x| {
        if planted {
            prop_assert!(x < 10, "x={x} >= 10");
        }
    })
    .seed(42)
    .failure_dir("none")
    .check();
}

#[test]
fn pbt_replay_ignores_invalid_seed_and_max_runs() {
    let exe = std::env::current_exe().expect("current test binary");
    let child = |mode: &str| {
        let mut cmd = std::process::Command::new(&exe);
        cmd.args([
            "--exact",
            "pbt_replay_ignores_invalid_seed_and_max_runs_child",
            "--nocapture",
        ])
        .env("TEAR_TEST_PBT_REPLAY_INVALID_ENV", mode)
        .env_remove("PBT_REPLAY")
        .env_remove("PBT_SEED")
        .env_remove("PBT_MAX_RUNS")
        .env_remove("PBT_PROFILE")
        .env_remove("PBT_FAILURE_DIR");
        cmd
    };
    let output_text = |out: &std::process::Output| {
        format!(
            "{}{}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        )
    };

    let initial = child("plant").output().expect("spawn initial failure");
    assert!(!initial.status.success(), "planted bug must fail");
    let initial_text = output_text(&initial);
    let (token, _) = extract_native_replay_tok_and_cmd(&initial_text);

    for (name, value) in [
        ("PBT_SEED", "not-a-seed"),
        ("PBT_MAX_RUNS", "0"),
        ("PBT_SEED", "-1"),
    ] {
        let replay = child("replay")
            .env("PBT_REPLAY", &token)
            .env(name, value)
            .output()
            .expect("spawn replay");
        let replay_text = output_text(&replay);
        assert!(
            !replay.status.success(),
            "replayed failure must fail:\n{replay_text}"
        );
        assert!(
            replay_text.contains("Minimal counterexample:\n    10"),
            "invalid {name}={value} must be ignored under PBT_REPLAY:\n{replay_text}"
        );
        assert!(
            !replay_text.contains("InvalidEnvConfig"),
            "invalid {name}={value} must not be a usage error under PBT_REPLAY:\n{replay_text}"
        );
    }
}

#[tear_pbt::test(seed = 42)]
fn root_builder_without_id() {
    let plant_bug = std::env::var("TEAR_TEST_PLANT_NO_ID_BUG").as_deref() == Ok("1");
    property(gen::i32_range(0..=100), move |_cx, x| {
        if plant_bug {
            prop_assert!(x < 10, "x={x} >= 10");
        }
    })
    .failure_dir("none")
    .check();
}

#[test]
fn plain_test_builder_without_id() {
    let plant_bug = std::env::var("TEAR_TEST_PLANT_NO_ID_BUG").as_deref() == Ok("1");
    property(gen::i32_range(0..=100), move |_cx, x| {
        if plant_bug {
            prop_assert!(x < 10, "x={x} >= 10");
        }
    })
    .seed(42)
    .failure_dir("none")
    .check();
}

mod nested_suite {
    use tear_pbt::prelude::*;

    #[tear_pbt::test(seed = 42)]
    pub fn builder_without_id() {
        let plant_bug = std::env::var("TEAR_TEST_PLANT_NO_ID_BUG").as_deref() == Ok("1");
        property(gen::i32_range(0..=100), move |_cx, x| {
            if plant_bug {
                prop_assert!(x < 10, "x={x} >= 10");
            }
        })
        .failure_dir("none")
        .check();
    }
}

fn extract_verdict_seed(report_text: &str) -> u64 {
    let verdict_line = report_text
        .lines()
        .find(|l| l.trim_start().starts_with("Verdict:"))
        .unwrap_or_else(|| panic!("missing Verdict line in:\n{report_text}"));
    let after = verdict_line
        .split("(seed = ")
        .nth(1)
        .unwrap_or_else(|| panic!("missing '(seed = ' in: {verdict_line}"));
    let digits = after.split(')').next().expect("closing paren after seed");
    digits.parse::<u64>().expect("numeric seed")
}

/// The token and the command after it on the `Replay natively:` line.
fn extract_native_replay_tok_and_cmd(report_text: &str) -> (String, String) {
    let line = report_text
        .lines()
        .find(|l| l.trim_start().starts_with("Replay natively:"))
        .unwrap_or_else(|| panic!("missing Replay natively line in:\n{report_text}"));
    if cfg!(windows) {
        let rhs = line
            .split("$env:PBT_REPLAY='")
            .nth(1)
            .unwrap_or_else(|| panic!("expected $env:PBT_REPLAY='<token>'; <cmd>, got: {line}"));
        let (tok, cmd) = rhs
            .split_once("'; ")
            .unwrap_or_else(|| panic!("expected closing quote and '; ' after token: {line}"));
        (tok.replace("''", "'"), cmd.trim().to_owned())
    } else {
        let rhs = line
            .split("PBT_REPLAY=")
            .nth(1)
            .expect("PBT_REPLAY= assignment");
        let (tok, cmd) = rhs.split_once(' ').expect("space after token");
        (tok.to_owned(), cmd.trim().to_owned())
    }
}

fn isolate_pbt_env(cmd: &mut std::process::Command) -> &mut std::process::Command {
    cmd.env("PBT_FAILURE_DIR", "none")
        .env_remove("PBT_REPLAY")
        .env_remove("PBT_SEED")
        .env_remove("PBT_PROFILE")
        .env_remove("PBT_MAX_RUNS")
        .env_remove("PBT_MAX_VALUE_CHARS")
}

#[test]
fn properties_without_id_emit_runnable_replay_commands_and_keep_seed_on_replay() {
    let exe = std::env::current_exe().expect("current test binary");

    // `#[tear_pbt::test]` knows its package and test target at compile time, so the command
    // builds and runs this one test binary and only the test with exactly this name.
    // A plain `#[test]` finds its target at run time, from the manifest and its test binary.
    for (expected_filter, expected_cmd) in [
        (
            "root_builder_without_id",
            "cargo test -p tear-pbt --test adapters root_builder_without_id -- --exact",
        ),
        (
            "nested_suite::builder_without_id",
            "cargo test -p tear-pbt --test adapters nested_suite::builder_without_id -- --exact",
        ),
        (
            "plain_test_builder_without_id",
            "cargo test -p tear-pbt --test adapters plain_test_builder_without_id -- --exact",
        ),
    ] {
        // 1. Trigger initial failure in child test process
        let mut init_cmd = std::process::Command::new(&exe);
        isolate_pbt_env(&mut init_cmd)
            .arg("--exact")
            .arg(expected_filter)
            .arg("--nocapture")
            .env("TEAR_TEST_PLANT_NO_ID_BUG", "1");
        let init_out = init_cmd.output().expect("spawn initial failing test");
        assert!(!init_out.status.success(), "planted bug must fail");
        let init_combined = format!(
            "{}{}",
            String::from_utf8_lossy(&init_out.stdout),
            String::from_utf8_lossy(&init_out.stderr)
        );
        assert!(
            !init_combined.contains("unnamed-property"),
            "must never emit unnamed-property:\n{init_combined}"
        );
        assert!(
            init_combined.contains(&format!("✗ {expected_filter} › default")),
            "headline must use test name {expected_filter}:\n{init_combined}"
        );

        let (tok, printed_cmd) = extract_native_replay_tok_and_cmd(&init_combined);
        assert_eq!(printed_cmd, expected_cmd);
        let orig_seed = extract_verdict_seed(&init_combined);
        let dec = tear_pbt::decode_token(&tok).expect("decode emitted token");
        assert_ne!(
            orig_seed, dec.seed,
            "Verdict seed is the campaign master seed, not the token's trial seed"
        );

        // 2. Run the printed filter via libtest with PBT_REPLAY=<tok> and verify it runs 1 test and keeps seed
        let mut replay_cmd = std::process::Command::new(&exe);
        isolate_pbt_env(&mut replay_cmd)
            .arg(expected_filter)
            .arg("--exact")
            .arg("--nocapture")
            .env("TEAR_TEST_PLANT_NO_ID_BUG", "1")
            .env("PBT_REPLAY", &tok);
        let replay_out = replay_cmd.output().expect("spawn replay test");
        assert!(!replay_out.status.success(), "replayed failure must fail");
        let replay_combined = format!(
            "{}{}",
            String::from_utf8_lossy(&replay_out.stdout),
            String::from_utf8_lossy(&replay_out.stderr)
        );
        assert!(
            replay_combined.contains("running 1 test"),
            "printed filter '{expected_filter}' must select and run 1 test:\n{replay_combined}"
        );
        assert!(
            replay_combined.contains(
                "Minimal counterexample:
    10"
            ),
            "replay must reproduce shrunk counterexample 10:\n{replay_combined}"
        );
        let replay_seed = extract_verdict_seed(&replay_combined);
        assert_eq!(
            replay_seed, dec.seed,
            "replay Verdict seed ({replay_seed}) must match the token's trial seed ({})",
            dec.seed
        );
    }

    // 3. Outside a test (on a 'main' thread without #[tear_pbt::test]), fallback id is unique & runnable
    let main_rep = std::thread::Builder::new()
        .name("main".to_owned())
        .spawn(|| {
            let r1 = property(gen::i32_range(0..=50), |_cx, x| {
                prop_assert!(x < 5);
            })
            .seed(7)
            .failure_dir("none")
            .run()
            .expect_err("must fail");
            let r2 = property(gen::i32_range(0..=50), |_cx, x| {
                prop_assert!(x < 5);
            })
            .seed(7)
            .failure_dir("none")
            .run()
            .expect_err("must fail");
            (*r1, *r2)
        })
        .expect("spawn main-named thread")
        .join()
        .expect("join main-named thread");
    assert!(!main_rep.0.test_id.contains("unnamed-property"));
    assert!(main_rep.0.test_id.contains("adapters.rs:"));
    assert_ne!(
        main_rep.0.test_id, main_rep.1.test_id,
        "distinct property() call sites on main thread must get unique default ids"
    );
    let main_fmt = main_rep.0.format_canonical();
    let (_, main_cmd) = extract_native_replay_tok_and_cmd(&main_fmt);
    let argv0 = std::env::args().next().expect("current argv[0]");
    let quoted_argv0 = if cfg!(windows) {
        let escaped: String = argv0
            .chars()
            .flat_map(|ch| {
                matches!(ch, '\'' | '\u{2018}'..='\u{201B}')
                    .then_some(ch)
                    .into_iter()
                    .chain(std::iter::once(ch))
            })
            .collect();
        format!("& '{escaped}'")
    } else {
        format!("'{}'", argv0.replace('\'', "'\\''"))
    };
    assert!(
        main_cmd.contains(&argv0)
            || main_cmd.contains(&quoted_argv0)
            || main_cmd.contains(&exe.to_string_lossy().into_owned()),
        "outside cargo test, replay command should invoke the current binary:\n{main_fmt}"
    );
    assert!(
        matches!(
            (std::fs::canonicalize(&argv0), std::fs::canonicalize(&exe)),
            (Ok(a), Ok(b)) if a == b
        ),
        "argv[0] ({argv0:?}) should canonicalize to the current binary ({exe:?})"
    );
}

/// Child test run on a `"main"` thread so `StdEnv::identity` builds a real fallback replay
/// command from `std::env::args()`, exercised verbatim in `pwsh` below.
#[test]
#[cfg(windows)]
fn main_thread_fallback_replay_child() {
    let Ok(mode) = std::env::var("TEAR_TEST_PWSH_MAIN_REPLAY") else {
        return;
    };
    let handle = std::thread::Builder::new()
        .name("main".to_owned())
        .spawn(move || {
            let err = match mode.as_str() {
                "token" => property(gen::i32_range(0..=50), |_cx, x| {
                    prop_assert!(x < 10, "planted pwsh fallback bug");
                })
                .failure_dir("none")
                .run()
                .expect_err("must fail with planted bug"),
                "seed_init" => property(gen::i32_range(0..=50), |_cx, _| {
                    tear_pbt::assume!(false);
                })
                .seed(12_345)
                .failure_dir("none")
                .run()
                .expect_err("must fail with FilterTooMuch"),
                "seed_verify" => property(gen::i32_range(0..=50), |_cx, _| {
                    tear_pbt::assume!(false);
                })
                // Distinct default seed: only `$env:PBT_SEED='12345'` from pwsh can override it.
                .seed(999)
                .failure_dir("none")
                .run()
                .expect_err("must fail with FilterTooMuch"),
                other => panic!("unexpected TEAR_TEST_PWSH_MAIN_REPLAY={other}"),
            };
            println!("{}", err.format_canonical());
            panic!("reproduced");
        })
        .expect("spawn main-named thread");
    if handle.join().is_err() {
        panic!("child main-thread property failed");
    }
}

#[test]
#[cfg(windows)]
fn windows_powershell_replay_command_executes_in_pwsh() {
    let exe = std::env::current_exe().expect("current test binary");

    // 1. Trigger a real failure via `StdEnv::identity` + `FailureReport::format_canonical()`,
    //    then pass the printed `Replay natively:` line verbatim to `pwsh -NoProfile -Command`.
    let mut token_init = std::process::Command::new(&exe);
    isolate_pbt_env(&mut token_init)
        .args([
            "--exact",
            "main_thread_fallback_replay_child",
            "--nocapture",
        ])
        .env("TEAR_TEST_PWSH_MAIN_REPLAY", "token");
    let init_out = token_init.output().expect("spawn initial token child");
    assert!(!init_out.status.success(), "planted bug must fail");
    let init_combined = format!(
        "{}{}",
        String::from_utf8_lossy(&init_out.stdout),
        String::from_utf8_lossy(&init_out.stderr)
    );
    let (tok, _) = extract_native_replay_tok_and_cmd(&init_combined);
    let dec = tear_pbt::decode_token(&tok).expect("decode emitted token");
    let ps_cmd = init_combined
        .lines()
        .find_map(|l| l.trim_start().strip_prefix("Replay natively:"))
        .expect("Replay natively line")
        .trim();

    let mut pwsh_token = std::process::Command::new("pwsh");
    isolate_pbt_env(&mut pwsh_token)
        .args(["-NoProfile", "-Command", ps_cmd])
        .env("TEAR_TEST_PWSH_MAIN_REPLAY", "token");
    let pwsh_out = match pwsh_token.output() {
        Ok(out) => out,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return,
        Err(e) => panic!("spawn pwsh: {e}"),
    };
    assert!(
        !pwsh_out.status.success(),
        "PowerShell replay command must reproduce the failure:\n{ps_cmd}"
    );
    let combined = format!(
        "{}{}",
        String::from_utf8_lossy(&pwsh_out.stdout),
        String::from_utf8_lossy(&pwsh_out.stderr)
    );
    assert!(
        combined.contains("running 1 test"),
        "pwsh replay must run 1 test:\n{combined}"
    );
    assert!(
        combined.contains("Minimal counterexample:\n    10"),
        "pwsh replay must reproduce counterexample 10:\n{combined}"
    );
    assert_eq!(
        extract_verdict_seed(&combined),
        dec.seed,
        "pwsh replay must keep the token's trial seed:\n{combined}"
    );

    // 2. Trigger a tokenless `FilterTooMuch` failure so `format_canonical()` prints a real
    //    `Replay seed:` line, then execute it verbatim in `pwsh` against a different default seed.
    let mut seed_init = std::process::Command::new(&exe);
    isolate_pbt_env(&mut seed_init)
        .args([
            "--exact",
            "main_thread_fallback_replay_child",
            "--nocapture",
        ])
        .env("TEAR_TEST_PWSH_MAIN_REPLAY", "seed_init");
    let seed_init_out = seed_init.output().expect("spawn initial seed child");
    assert!(!seed_init_out.status.success(), "FilterTooMuch must fail");
    let seed_init_combined = format!(
        "{}{}",
        String::from_utf8_lossy(&seed_init_out.stdout),
        String::from_utf8_lossy(&seed_init_out.stderr)
    );
    let ps_seed_cmd = seed_init_combined
        .lines()
        .find_map(|l| l.trim_start().strip_prefix("Replay seed:"))
        .expect("Replay seed line")
        .trim();
    assert!(
        ps_seed_cmd.starts_with("$env:PBT_SEED='12345'; "),
        "expected PowerShell Replay seed line, got: {ps_seed_cmd}"
    );

    let mut pwsh_seed = std::process::Command::new("pwsh");
    isolate_pbt_env(&mut pwsh_seed)
        .args(["-NoProfile", "-Command", ps_seed_cmd])
        .env("TEAR_TEST_PWSH_MAIN_REPLAY", "seed_verify");
    let seed_out = pwsh_seed.output().expect("spawn pwsh for seed replay");
    assert!(
        !seed_out.status.success(),
        "PowerShell seed replay command must reproduce the failure:\n{ps_seed_cmd}"
    );
    let seed_combined = format!(
        "{}{}",
        String::from_utf8_lossy(&seed_out.stdout),
        String::from_utf8_lossy(&seed_out.stderr)
    );
    assert_eq!(
        extract_verdict_seed(&seed_combined),
        12_345,
        "pwsh seed replay must override default seed 999 with PBT_SEED=12345:\n{seed_combined}"
    );
}

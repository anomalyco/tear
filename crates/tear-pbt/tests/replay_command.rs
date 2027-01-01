//! The printed replay command, run as a user runs it: at the root of the workspace in
//! `tests/fixtures/replay-workspace`, where many targets share a test's name and three test
//! targets share or nearly share a crate name.

use std::path::PathBuf;
use std::process::{Command, Output};

const BUG: &str = "TEAR_REPLAY_FIXTURE_BUG";

fn fixture() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/replay-workspace")
}

/// `cargo <args>` in the fixture, with the planted bug on and no outer `PBT_*` settings.
fn cargo(args: &[&str], replay: Option<&str>) -> Output {
    // A target directory of its own: the outer cargo test holds the one it builds into.
    let outer_target = std::env::var_os("CARGO_TARGET_DIR")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../target"));
    let mut cmd = Command::new(std::env::var_os("CARGO").unwrap_or_else(|| "cargo".into()));
    cmd.args(args)
        .current_dir(fixture())
        .env(
            "CARGO_TARGET_DIR",
            outer_target.join("pbt-replay-workspace"),
        )
        .env(BUG, "1")
        .env("PBT_FAILURE_DIR", "none")
        .env_remove("PBT_SEED")
        .env_remove("PBT_PROFILE")
        .env_remove("PBT_MAX_RUNS")
        .env_remove("PBT_MAX_VALUE_CHARS")
        .env_remove("PBT_REPLAY");
    if let Some(token) = replay {
        cmd.env("PBT_REPLAY", token);
    }
    cmd.output().expect("run cargo in the replay fixture")
}

fn text(out: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

/// How many tests ran, summed over every test binary cargo ran.
fn tests_run(output: &str) -> usize {
    output
        .lines()
        .filter_map(|l| l.strip_prefix("running "))
        .filter_map(|rest| rest.split(' ').next()?.parse::<usize>().ok())
        .sum()
}

/// Fails the planted bug in `package` with `first` (cargo's target and filter arguments), then
/// runs the replay line it printed. `Err` says what went wrong, so every case is checked before
/// the test fails.
fn replay_case(package: &str, first: &str, expected: &str) -> Result<(), String> {
    let mut args = vec!["test", "-q", "-p", package];
    args.extend(first.split_whitespace());
    args.extend(["--", "--exact"]);
    let output = text(&cargo(&args, None));
    let line = output
        .lines()
        .find(|l| l.trim_start().starts_with("Replay natively:"))
        .ok_or_else(|| {
            format!("`{first}`: the planted bug must fail and print a replay:\n{output}")
        })?;
    let (token, printed) = if cfg!(windows) {
        line.split("$env:PBT_REPLAY='")
            .nth(1)
            .and_then(|rhs| rhs.split_once("'; "))
            .map(|(tok, cmd)| (tok.replace("''", "'"), cmd))
            .ok_or_else(|| format!("expected $env:PBT_REPLAY='<token>'; <command>, got: {line}"))?
    } else {
        line.split("PBT_REPLAY=")
            .nth(1)
            .and_then(|rhs| rhs.split_once(' '))
            .map(|(tok, cmd)| (tok.to_owned(), cmd))
            .ok_or_else(|| format!("expected PBT_REPLAY=<token> <command>, got: {line}"))?
    };
    let printed = printed.trim();
    if printed != expected {
        return Err(format!("`{first}` printed\n  {printed}\nnot\n  {expected}"));
    }
    // Pasted into any shell, cmd.exe included, the words reach cargo as printed.
    if printed.contains(['\'', '"', '*', '?']) {
        return Err(format!(
            "`{printed}` has quotes or a glob a shell would change"
        ));
    }

    let words: Vec<&str> = printed.split_whitespace().collect();
    let replay = cargo(&words[1..], Some(&token));
    let output = text(&replay);
    let problem = if replay.status.success() {
        "passed, but the failure must happen again"
    } else if !output.contains("Minimal counterexample:\n    10") {
        "didn't reproduce the counterexample"
    } else if tests_run(&output) != 1 {
        "didn't run exactly the one failing test"
    } else if output.contains("ReplayMismatch") {
        "reached another property, which refused the token"
    } else {
        return Ok(());
    };
    Err(format!("`{printed}` {problem}:\n{output}"))
}

#[test]
fn the_printed_replay_command_runs_only_the_failing_test_from_a_workspace_root() {
    let read = |path: &str| {
        std::fs::read_to_string(fixture().join(path))
            .unwrap_or_else(|e| panic!("read the fixture's {path}: {e}"))
    };
    let manifest = read("app-core/Cargo.toml");
    assert!(
        [
            "custom-dupe",
            "custom_dupe",
            "customxdupe",
            "custom-example"
        ]
        .iter()
        .all(|name| manifest.contains(&format!("name = \"{name}\"")))
            && read("app-core/src/lib.rs").contains("fn same_name")
            && read("app-core/tests/it-one.rs").contains("fn r#match(")
            && read("app-core/benches/nightly.rs").contains("#![feature(test)]")
            && read("app-core/examples/demo.rs").contains("mod common;")
            && read("app-core/benches/plain-bench.rs").contains("mod common;")
            && read("examples/ex-core/Cargo.toml").contains("path = \"src/custom_bin.rs\""),
        "the replay fixture changed"
    );

    // The package, how each failure is first run, and the command it must print.
    let cases = [
        // `#[tear_pbt::test]` in the lib's `mod tests`.
        (
            "app-core",
            "--lib tests::round_trip",
            "cargo test -p app-core --lib tests::round_trip -- --exact",
        ),
        // In `src/bin/tool-x.rs`: the bin keeps its hyphen.
        (
            "app-core",
            "--bin tool-x tests::round_trip",
            "cargo test -p app-core --bin tool-x tests::round_trip -- --exact",
        ),
        // In `tests/it-one.rs`: the target is `it-one`, not the crate name `it_one`.
        (
            "app-core",
            "--test it-one round_trip",
            "cargo test -p app-core --test it-one round_trip -- --exact",
        ),
        // In `examples/demo.rs`: `cargo test` alone builds no example.
        (
            "app-core",
            "--example demo tests::example_round_trip",
            "cargo test -p app-core --example demo tests::example_round_trip -- --exact",
        ),
        // `[[test]] name = "custom-dupe"` at `tests/custom_path.rs`, whose `same_name` the lib
        // has too: anything but this one target meets the lib's `same_name` first.
        (
            "app-core",
            "--test custom-dupe same_name",
            "cargo test -p app-core --test custom-dupe same_name -- --exact",
        ),
        // `[[test]] name = "custom_dupe"` at `tests/custom-dupe.rs`: its crate name is also
        // `custom-dupe`'s, and `customxdupe` differs by one letter. All three have this test.
        (
            "app-core",
            "--test custom_dupe dupe_round_trip",
            "cargo test -p app-core --test custom_dupe dupe_round_trip -- --exact",
        ),
        // `[[example]]` at `src/custom_example.rs`, a path that could as well hold a bin.
        (
            "app-core",
            "--example custom-example tests::custom_example_round_trip",
            "cargo test -p app-core --example custom-example tests::custom_example_round_trip -- --exact",
        ),
        // A raw identifier: libtest names the test `r#match`, and `--exact` needs that name.
        (
            "app-core",
            "--test it-one r#match",
            "cargo test -p app-core --test it-one r#match -- --exact",
        ),
        // A builder in a plain `#[test]`: the binary it runs in and its file name the target.
        (
            "app-core",
            "--test it-one plain_round_trip",
            "cargo test -p app-core --test it-one plain_round_trip -- --exact",
        ),
        // A plain `#[test]` whose builder has `.id()`: the id names the property, while the
        // replay filter is still the libtest test function.
        (
            "app-core",
            "--test it-one plain_named_round_trip",
            "cargo test -p app-core --test it-one plain_named_round_trip -- --exact",
        ),
        // A plain `#[test]` in `benches/`, which `cargo test` alone doesn't build.
        (
            "app-core",
            "--bench plain-bench bench_plain_round_trip",
            "cargo test -p app-core --bench plain-bench bench_plain_round_trip -- --exact",
        ),
        // A property built in `tests/common/mod.rs`: the running binary is `it-one`, and the
        // bench that only builds on nightly is left alone.
        (
            "app-core",
            "--test it-one helper_round_trip",
            "cargo test -p app-core --test it-one helper_round_trip -- --exact",
        ),
        // `mod common;` in `examples/demo.rs` reaches `examples/common/mod.rs`, beside it.
        (
            "app-core",
            "--example demo tests::ex_helper_round_trip",
            "cargo test -p app-core --example demo tests::ex_helper_round_trip -- --exact",
        ),
        // The same for a bench: `benches/plain-bench.rs` and `benches/common/mod.rs`.
        (
            "app-core",
            "--bench plain-bench bench_helper_round_trip",
            "cargo test -p app-core --bench plain-bench bench_helper_round_trip -- --exact",
        ),
        // A `[[bin]]` at `src/custom_bin.rs` in a package that sits under `examples/`.
        (
            "ex-core",
            "--bin custom-bin tests::bin_round_trip",
            "cargo test -p ex-core --bin custom-bin tests::bin_round_trip -- --exact",
        ),
    ];
    let failures: Vec<String> = cases
        .iter()
        .filter_map(|(package, first, expected)| replay_case(package, first, expected).err())
        .collect();
    assert!(
        failures.is_empty(),
        "{} of {} replay commands are wrong:\n\n{}",
        failures.len(),
        cases.len(),
        failures.join("\n\n")
    );
}

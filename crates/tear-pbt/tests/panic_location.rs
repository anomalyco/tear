//! A failing property's panic points at the test that ran it, not into tear: the
//! `thread '…' panicked at <file>:<line>` header, and the editor and CI annotations read from
//! it, name the caller's `.check()` (or the `#[tear_pbt::test]` attribute).
//!
//! The panic hook is process-wide, so every test that swaps it holds `HOOK` for the whole run,
//! shrinking included (the shrinker swaps it too). The attribute properties fail only when a test
//! here asks them to, so as their own `cargo test` cases they pass and never shrink.
//!
//! Left out: `check_async().await` still panics inside tear, because `#[track_caller]` has no
//! effect on an `async fn` on stable Rust.

use std::cell::Cell;
use std::panic::{self, AssertUnwindSafe};
use std::process::Command;
use std::sync::{Arc, Mutex};

use tear_pbt::prelude::*;
use tear_pbt::{ReportStatus, StdEnv};

static HOOK: Mutex<()> = Mutex::new(());

thread_local! {
    static FAIL_ATTRIBUTE_PROPERTIES: Cell<bool> = const { Cell::new(false) };
}

/// Set on the child test process that the end-to-end test runs and reads.
const FAIL_ENV: &str = "TEAR_PBT_PANIC_LOCATION_FAIL";

fn attribute_properties_fail() -> bool {
    FAIL_ATTRIBUTE_PROPERTIES.get() || std::env::var_os(FAIL_ENV).is_some()
}

const ATTRIBUTE_LINE: u32 = line!() + 1;
#[tear_pbt::test(failure_dir = "none")]
fn attribute_property(v: u8) {
    prop_assert!(!attribute_properties_fail(), "v={v}");
}

const ASYNC_ATTRIBUTE_LINE: u32 = line!() + 1;
#[tear_pbt::test(failure_dir = "none")]
async fn async_attribute_property(v: u8) {
    prop_assert!(!attribute_properties_fail(), "v={v}");
}

/// What a failed run showed: the panic's `file:line` and its message.
struct Panic {
    site: String,
    message: String,
}

/// Runs `f`, which must panic, with the attribute properties failing, and returns where it
/// panicked and with what.
fn panic_of(f: impl FnOnce()) -> Panic {
    let _hook = HOOK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let site = Arc::new(Mutex::new(None));
    let seen = Arc::clone(&site);
    let previous = panic::take_hook();
    panic::set_hook(Box::new(move |info| {
        if let Some(at) = info.location() {
            *seen.lock().unwrap() = Some(format!("{}:{}", at.file(), at.line()));
        }
    }));
    FAIL_ATTRIBUTE_PROPERTIES.set(true);
    let outcome = panic::catch_unwind(AssertUnwindSafe(f));
    FAIL_ATTRIBUTE_PROPERTIES.set(false);
    panic::set_hook(previous);
    let payload = outcome.expect_err("the property should fail");
    let message = payload
        .downcast_ref::<String>()
        .cloned()
        .expect("a failure report panics with a String");
    let site = site.lock().unwrap().take();
    Panic {
        site: site.expect("the panic should have a location"),
        message,
    }
}

fn here(line: u32) -> String {
    format!("{}:{line}", file!())
}

#[test]
fn check_panics_at_the_callers_check() {
    let failed = panic_of(|| {
        property(gen::constant(0u8), |_cx, _v| prop_assert!(false))
            .failure_dir("none")
            .runs(1)
            .check();
    });
    assert_eq!(
        failed.site,
        here(line!() - 4),
        "property(..).check() must panic at the caller's .check()"
    );
}

#[test]
fn check_in_panics_at_the_callers_check_in() {
    let failed = panic_of(|| {
        property(gen::constant(0u8), |_cx, _v| prop_assert!(false))
            .failure_dir("none")
            .runs(1)
            .check_in(&mut StdEnv::default());
    });
    assert_eq!(
        failed.site,
        here(line!() - 4),
        "property(..).check_in(env) must panic at the caller's .check_in()"
    );
}

#[test]
fn a_blocking_async_check_panics_at_the_callers_check() {
    let failed = panic_of(|| {
        property_async(gen::constant(0u8), |_cx, _v| async { prop_assert!(false) })
            .failure_dir("none")
            .runs(1)
            .check();
    });
    assert_eq!(
        failed.site,
        here(line!() - 4),
        "property_async(..).check() must panic at the caller's .check(), not in check_async"
    );
}

#[test]
fn a_blocking_async_check_in_panics_at_the_callers_check_in() {
    let failed = panic_of(|| {
        property_async(gen::constant(0u8), |_cx, _v| async { prop_assert!(false) })
            .failure_dir("none")
            .runs(1)
            .check_in(&mut StdEnv::default());
    });
    assert_eq!(
        failed.site,
        here(line!() - 4),
        "property_async(..).check_in(env) must panic at the caller's .check_in()"
    );
}

#[test]
fn an_attribute_test_panics_at_its_attribute() {
    let failed = panic_of(attribute_property);
    assert_eq!(
        failed.site,
        here(ATTRIBUTE_LINE),
        "#[tear_pbt::test] must panic at the attribute line in the test file"
    );
}

#[test]
fn an_async_attribute_test_panics_at_its_attribute() {
    let failed = panic_of(async_attribute_property);
    assert_eq!(
        failed.site,
        here(ASYNC_ATTRIBUTE_LINE),
        "#[tear_pbt::test] on an async fn must panic at the attribute line in the test file"
    );
}

/// The other direction: the header moves to the caller, but the report's `Reason` still names
/// the assertion that failed, inside the body.
#[test]
fn the_reason_still_names_the_failing_assertion() {
    let assertion = line!() + 2;
    let failed = panic_of(|| {
        property(gen::constant(0u8), |_cx, _v| prop_assert!(false))
            .failure_dir("none")
            .runs(1)
            .check();
    });
    let reason = format!("assertion failed: false at {}", here(assertion));
    assert!(
        failed.message.contains(&reason),
        "the Reason must name the prop_assert! line, got:\n{}",
        failed.message
    );
}

#[test]
fn a_passing_check_returns_its_report_without_panicking() {
    let report = property(gen::constant(0u8), |_cx, v| prop_assert_eq!(v, 0))
        .failure_dir("none")
        .runs(3)
        .check();
    assert_eq!(report.status, ReportStatus::Passed);
}

/// What `cargo test` prints for a failing `#[tear_pbt::test]`, the shape this was reported in:
/// the header a terminal, an editor or a CI annotation reads.
#[test]
fn cargo_test_prints_the_attribute_line_in_the_panic_header() {
    let out = Command::new(std::env::current_exe().unwrap())
        .args([
            "--exact",
            "attribute_property",
            "--nocapture",
            "--test-threads=1",
        ])
        .env(FAIL_ENV, "1")
        .env_remove("RUST_BACKTRACE")
        .output()
        .unwrap();
    let printed = format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    // Guards against passing vacuously: the child ran the test and failed it with tear's
    // report, not on some other panic.
    assert!(
        !out.status.success() && printed.contains("1 failed"),
        "the child should fail attribute_property:\n{printed}"
    );
    assert!(
        printed.contains("Minimal counterexample"),
        "the child should fail with a tear report:\n{printed}"
    );
    let header = format!("panicked at {}:", here(ATTRIBUTE_LINE));
    assert!(
        printed.contains(&header),
        "the panic header must name {header}, got:\n{printed}"
    );
    let into_tear: Vec<&str> = printed
        .lines()
        .filter(|line| line.contains("panicked at") && line.contains("tear-pbt-core/src"))
        .collect();
    assert!(
        into_tear.is_empty(),
        "no panic header may point into tear-pbt-core: {into_tear:?}"
    );
}

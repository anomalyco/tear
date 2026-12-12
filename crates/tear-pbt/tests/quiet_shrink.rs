//! While the shrinker re-runs a failing property, its panic messages are silenced: one
//! `thread … panicked at …` line per attempt buries the report. The minimal case's panic is still
//! shown once, and the process's previous hook comes back afterwards.

use std::panic::{self, PanicHookInfo};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::mpsc;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use tear_pbt::prelude::*;

/// Set on the child process so only it runs the failing property.
const CHILD: &str = "TEAR_QUIET_SHRINK_CHILD";

fn payload_text(info: &PanicHookInfo<'_>) -> String {
    if let Some(s) = info.payload().downcast_ref::<&str>() {
        (*s).to_owned()
    } else if let Some(s) = info.payload().downcast_ref::<String>() {
        s.clone()
    } else {
        "<non-string panic>".to_owned()
    }
}

fn run_child(backtrace: bool) -> std::process::Output {
    let exe = std::env::current_exe().expect("current test binary");
    let mut cmd = std::process::Command::new(&exe);
    cmd.args(["--exact", "quiet_shrink_report_child", "--nocapture"])
        .env(CHILD, "1")
        .env_remove("PBT_FAILURE_DIR")
        .env_remove("PBT_PROFILE")
        .env_remove("PBT_MAX_RUNS")
        .env_remove("PBT_REPLAY")
        .env_remove("PBT_SEED")
        .env_remove("PBT_STATS")
        .env_remove("RUST_LIB_BACKTRACE");
    if backtrace {
        cmd.env("RUST_BACKTRACE", "1");
    } else {
        cmd.env_remove("RUST_BACKTRACE");
    }
    cmd.output().expect("spawn the child test")
}

fn child_stdout(out: &std::process::Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    )
}

/// The failing property the child runs: every draw of 7 or more fails, and the single atom
/// takes many candidates to shrink to 7.
#[test]
fn quiet_shrink_report_child() {
    if std::env::var_os(CHILD).is_none() {
        return;
    }
    property(gen::u32_range(0..=1_000_000), |_cx, n| {
        assert!(n < 7, "quiet-shrink candidate {n}");
    })
    .seed(1)
    .runs(100)
    .failure_dir("none")
    .check();
}

#[test]
fn shrinking_prints_one_panic_per_case_not_one_per_attempt() {
    let out = run_child(false);
    let output = child_stdout(&out);
    assert!(
        !out.status.success(),
        "the child's property fails, so cargo test reports it failed:\n{output}"
    );
    let panics = output.matches("panicked at").count();
    assert!(
        (1..=3).contains(&panics),
        "a shrinking run printed {panics} 'panicked at' lines; only the first failing case, the \
         minimal case and the report may print one:\n{output}"
    );
    assert!(
        output.contains("quiet-shrink candidate 7"),
        "the report still names the minimal case's panic message:\n{output}"
    );
    assert!(
        output.contains("Reason:"),
        "the failure report prints the panic message as its reason:\n{output}"
    );
}

#[test]
fn the_minimal_cases_backtrace_survives_the_quiet_shrink() {
    let out = run_child(true);
    let output = child_stdout(&out);
    let panics: Vec<&str> = output.split("panicked at").collect();
    assert!(
        panics.len() == 4,
        "expected exactly three panics (first case, minimal case, report):\n{output}"
    );
    // The second panic is the minimal case's re-run; the third is the report.
    assert!(
        panics[2].contains("quiet-shrink candidate 7"),
        "the minimal case's panic is printed with its message:\n{output}"
    );
    assert!(
        panics[2].contains("stack backtrace:"),
        "RUST_BACKTRACE=1 still prints the minimal case's backtrace:\n{output}"
    );
}

#[test]
fn shrinking_quiets_only_its_own_thread_and_restores_the_hook() {
    // The hook is process-global; hold the test's own lock so no other test in this binary
    // replaces it while this one runs.
    static SERIAL: Mutex<()> = Mutex::new(());
    let _serial = SERIAL
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());

    let seen: Arc<Mutex<Vec<String>>> = Arc::new(Mutex::new(Vec::new()));
    let previous: Arc<dyn Fn(&PanicHookInfo<'_>) + Send + Sync> = Arc::from(panic::take_hook());
    {
        let seen = Arc::clone(&seen);
        let previous = Arc::clone(&previous);
        panic::set_hook(Box::new(move |info| {
            {
                let mut seen = seen.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
                seen.push(payload_text(info));
            }
            previous(info);
        }));
    }

    // A panic on another thread, while this one is shrinking, must still reach the hook.
    let (during_tx, during_rx) = mpsc::channel::<()>();
    let (done_tx, done_rx) = mpsc::channel::<()>();
    let background = std::thread::spawn(move || {
        if during_rx.recv_timeout(Duration::from_secs(20)).is_ok() {
            let _ = panic::catch_unwind(|| panic!("background panic while shrinking"));
        }
        let _ = done_tx.send(());
    });

    let calls = Arc::new(AtomicUsize::new(0));
    let body_calls = Arc::clone(&calls);
    let failure = property(gen::u32_range(0..=1_000_000), move |_cx, n| {
        let call = body_calls.fetch_add(1, Ordering::SeqCst);
        // Call 1 is Phase 3's failing trial; the shrink starts with the confirmation replay at
        // call 2, so a panic on another thread now happens inside the quiet window.
        if call == 1 {
            let _ = during_tx.send(());
            done_rx
                .recv_timeout(Duration::from_secs(20))
                .expect("the background thread panics during the shrink");
        }
        assert!(n < 7, "quiet-shrink candidate {n}");
    })
    .seed(1)
    .runs(100)
    .failure_dir("none")
    .run()
    .expect_err("the planted failure is found");

    let _ = background.join();
    // The previous hook is back: a panic after the run reaches it directly.
    let _ = panic::catch_unwind(|| panic!("after the run the hook is back"));
    panic::set_hook(Box::new(move |info| previous(info)));

    let seen = seen
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
        .clone();
    assert!(
        failure
            .format_canonical()
            .contains("quiet-shrink candidate 7"),
        "the report names the minimal case's panic message: {}",
        failure.format_canonical()
    );
    assert!(
        seen.iter()
            .any(|text| text.contains("background panic while shrinking")),
        "a panic on another thread is not silenced: {seen:?}"
    );
    assert!(
        seen.iter()
            .any(|text| text.contains("after the run the hook is back")),
        "the previous hook must be installed again after shrinking: {seen:?}"
    );
    let candidates = seen
        .iter()
        .filter(|text| text.contains("quiet-shrink candidate"))
        .count();
    assert!(
        candidates <= 2,
        "only the first failing case and the minimal case may print a panic ({candidates} did): {seen:?}"
    );
}

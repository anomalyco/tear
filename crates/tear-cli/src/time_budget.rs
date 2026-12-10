//! `tear test`'s `--time` budget and `--progress` output.

use crate::output::{CliError, CliResult};
use std::io::{IsTerminal, Write};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tear_mbt_core::guided::{BatchProgress, ProgressCallback, StopCallback};

/// Parses `--time`: "30s", "5m", "1h", or plain seconds.
pub fn parse_duration(raw: &str) -> CliResult<Duration> {
    let bad = || {
        CliError::new(format!(
            "--time takes a duration like 30s, 5m or 1h, got {raw:?}"
        ))
    };
    let (digits, unit) = match raw.find(|c: char| !c.is_ascii_digit()) {
        Some(at) => raw.split_at(at),
        None => (raw, ""),
    };
    let n: u64 = digits.parse().map_err(|_| bad())?;
    let secs = match unit {
        "" | "s" => n,
        "m" => n.checked_mul(60).ok_or_else(bad)?,
        "h" => n.checked_mul(3600).ok_or_else(bad)?,
        _ => return Err(bad()),
    };
    Ok(Duration::from_secs(secs))
}

/// Whether progress goes to stderr: asked for, or stderr is a terminal and the report isn't JSON.
pub fn progress_wanted(requested: bool, json: bool) -> bool {
    requested || (!json && std::io::stderr().is_terminal())
}

/// One command's budget: a time limit and progress output at most once a second. Clones share
/// the limit, so every test a command runs stops at the same moment.
#[derive(Clone, Debug)]
pub struct Budget(Arc<BudgetState>);

#[derive(Debug)]
struct BudgetState {
    started: Instant,
    limit: Option<Duration>,
    progress: bool,
    /// The test this budget's progress lines name, when a command runs several.
    label: Option<String>,
    last: Mutex<Option<Instant>>,
}

impl Budget {
    /// A budget of `limit` from now; progress prints with `progress`.
    pub fn new(limit: Option<Duration>, progress: bool) -> Self {
        Self(Arc::new(BudgetState {
            started: Instant::now(),
            limit,
            progress,
            label: None,
            last: Mutex::new(None),
        }))
    }

    /// The same budget, with its progress lines naming `label` (a test id) and their own
    /// once-a-second clock.
    #[must_use]
    pub fn labelled(&self, label: impl Into<String>) -> Self {
        let state = &*self.0;
        Self(Arc::new(BudgetState {
            started: state.started,
            limit: state.limit,
            progress: state.progress,
            label: Some(label.into()),
            last: Mutex::new(None),
        }))
    }

    /// The stop callback the engine checks before each trial, when a budget was given.
    pub fn should_stop(&self) -> Option<StopCallback> {
        self.0.limit.map(|_| {
            let state = Arc::clone(&self.0);
            StopCallback::new(move || state.expired())
        })
    }

    /// The progress callback the engine calls after each trial, when progress is on.
    pub fn progress(&self) -> Option<ProgressCallback> {
        self.0.progress.then(|| {
            let state = Arc::clone(&self.0);
            ProgressCallback::new(move |progress| state.report(progress))
        })
    }
}

impl BudgetState {
    fn expired(&self) -> bool {
        // Measuring elapsed time instead of adding the limit to `started` keeps an absurd
        // `--time` (u64::MAX seconds) from panicking on the overflow: it simply never expires.
        self.limit
            .is_some_and(|limit| self.started.elapsed() >= limit)
    }

    fn report(&self, progress: BatchProgress) {
        let now = Instant::now();
        let mut last = self.last.lock().unwrap_or_else(|e| e.into_inner());
        if last.is_some_and(|at| now.duration_since(at) < Duration::from_secs(1)) {
            return;
        }
        *last = Some(now);
        let elapsed = now.duration_since(self.started).as_secs();
        let label = self
            .label
            .as_deref()
            .map(|label| format!("{label}: "))
            .unwrap_or_default();
        let _ = writeln!(
            std::io::stderr().lock(),
            "tear: {label}{}/{} runs, {} failures, {elapsed}s",
            progress.runs,
            progress.total,
            progress.failures
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_duration_is_seconds_seconds_minutes_or_hours() {
        for (raw, secs) in [("30", 30), ("30s", 30), ("5m", 300), ("1h", 3600), ("0", 0)] {
            assert_eq!(
                parse_duration(raw).unwrap(),
                Duration::from_secs(secs),
                "{raw}"
            );
        }
        for bad in ["", "s", "5x", "1.5m", "-2s", "5m30s", "m5"] {
            let e = parse_duration(bad).unwrap_err();
            assert!(e.message.contains("--time"), "{bad}: {}", e.message);
        }
    }

    #[test]
    fn an_absurd_budget_never_expires_instead_of_panicking() {
        let budget = Budget::new(Some(Duration::from_secs(u64::MAX)), false);
        let stop = budget.should_stop().expect("a budget");
        assert!(!stop.reached());
    }
}

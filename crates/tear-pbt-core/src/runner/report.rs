//! Canonical failure report formatter (§12.2).

use std::fmt::{self, Write};

use crate::failure_db::FailureOrigin;
use crate::stats::{HealthCheck, StatsCollector};

/// Default `PBT_MAX_VALUE_CHARS` limit for one printed counterexample value (§12.2).
pub const DEFAULT_MAX_VALUE_CHARS: usize = 10_000;

/// Shell syntax used for copy-pasteable replay commands in failure reports.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum ReplayShell {
    /// POSIX sh / bash / zsh (`VAR=val cmd`).
    Posix,
    /// Windows PowerShell / pwsh (`$env:VAR='val'; cmd`).
    PowerShell,
}

impl ReplayShell {
    /// Shell syntax for the current target OS (`PowerShell` on Windows, `Posix` elsewhere).
    const fn host() -> Self {
        if cfg!(windows) {
            Self::PowerShell
        } else {
            Self::Posix
        }
    }
}

/// Wraps `value` in a PowerShell single-quoted string literal, doubling every character
/// PowerShell treats as a single-quote delimiter: ASCII `'` and Unicode `U+2018`–`U+201B`.
fn quote_powershell_single(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for ch in value.chars() {
        if matches!(ch, '\'' | '\u{2018}'..='\u{201B}') {
            out.push(ch);
        }
        out.push(ch);
    }
    out.push('\'');
    out
}

/// Formats the copy-pasteable replay line (`Replay natively:` or `Replay seed:`) for `shell`.
fn format_replay_line(
    shell: ReplayShell,
    token: Option<&str>,
    master_seed: u64,
    fw_cmd: &str,
) -> String {
    match (shell, token) {
        (ReplayShell::Posix, Some(tok)) => {
            format!("  Replay natively:   PBT_REPLAY={tok} {fw_cmd}")
        }
        (ReplayShell::Posix, None) => {
            format!("  Replay seed:       PBT_SEED={master_seed} {fw_cmd}")
        }
        (ReplayShell::PowerShell, Some(tok)) => format!(
            "  Replay natively:   $env:PBT_REPLAY={}; {fw_cmd}",
            quote_powershell_single(tok)
        ),
        (ReplayShell::PowerShell, None) => {
            format!("  Replay seed:       $env:PBT_SEED='{master_seed}'; {fw_cmd}")
        }
    }
}

/// Parses `PBT_MAX_VALUE_CHARS` (§12.1): a non-negative decimal integer, where `0` means no limit.
/// Returns `Ok(None)` when the value is blank.
pub fn parse_max_value_chars(raw: &str) -> Result<Option<usize>, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(format!(
            "invalid PBT_MAX_VALUE_CHARS '{raw}': expected a non-negative decimal integer (0 = no limit)"
        ));
    }
    trimmed
        .parse::<usize>()
        .map(Some)
        .map_err(|e| format!("invalid PBT_MAX_VALUE_CHARS '{raw}': {e}"))
}

/// Cuts `text` to `max_chars` Unicode scalar values, ending it with `… (N more characters)`
/// (§12.2). `max_chars == 0` disables the limit.
pub fn truncate_value_text(text: &str, max_chars: usize) -> String {
    if max_chars == 0 || text.len() <= max_chars {
        return text.to_owned();
    }
    let total = text.chars().count();
    if total <= max_chars {
        return text.to_owned();
    }
    let rest = total - max_chars;
    let kept: String = text.chars().take(max_chars).collect();
    let noun = if rest == 1 { "character" } else { "characters" };
    format!("{kept}… ({rest} more {noun})")
}

/// Secondary bug summary included in the failure report (§6.4, §12.2 Section 5).
#[derive(Clone, Debug)]
pub struct SecondaryFailureSummary {
    pub origin: FailureOrigin,
    pub minimal_debug: String,
    pub token: String,
}

/// Structured failure report emitted when a property or health check fails (§12.2).
#[derive(Clone, Debug)]
pub struct FailureReport {
    pub test_id: String,
    pub property_id: String,
    pub title: String,
    pub outcome_label: String,
    pub health_check: Option<HealthCheck>,
    pub message: String,
    /// The campaign's master seed (§12.4), matching `property_report.seed`; `PBT_SEED` reruns the
    /// campaign with it. The `token` keeps the failing trial's seed instead (§7.1).
    pub master_seed: u64,
    pub initial_atoms: usize,
    pub minimal_atoms: usize,
    pub shrink_trials: usize,
    pub shrink_elapsed_secs: f64,
    pub minimal_counterexample: Option<String>,
    pub token: Option<String>,
    pub secondary_failures: Vec<SecondaryFailureSummary>,
    /// Where the failure was saved for the next run, if it was.
    pub saved_to: Option<String>,
    /// How many characters of each value the report shows (`PBT_MAX_VALUE_CHARS`; 0: all).
    pub max_value_chars: usize,
    pub stats_table: Option<String>,
    pub replay_cmd: Option<String>,
    /// The property run's report (§12.4); `Some` for every property, health-check and usage
    /// failure.
    pub property_report: Option<crate::runner::PropertyReport>,
}

impl FailureReport {
    /// Formats the canonical UTF-8 failure diagnostic (§12.2) for the current host shell.
    pub fn format_canonical(&self) -> String {
        self.format_canonical_for(ReplayShell::host())
    }

    /// Formats the canonical UTF-8 failure diagnostic (§12.2) using `shell` syntax for the
    /// copy-paste replay line.
    fn format_canonical_for(&self, shell: ReplayShell) -> String {
        let mut out = String::new();
        let limit = self.max_value_chars;

        // 1. Headline
        if self.title.is_empty() {
            let _ = writeln!(&mut out, "✗ {} › {}", self.test_id, self.property_id);
        } else {
            let _ = writeln!(
                &mut out,
                "✗ {} › {} \"{}\"",
                self.test_id, self.property_id, self.title
            );
        }

        // 2. Verdict & Shrink Summary
        let has_shrink = self.shrink_trials > 0 || self.initial_atoms != self.minimal_atoms;
        if has_shrink {
            let _ = writeln!(
                &mut out,
                "  Verdict: {} (seed = {}) — shrunk from {} atoms to {} atoms in {} trials ({:.2}s)",
                self.outcome_label,
                self.master_seed,
                self.initial_atoms,
                self.minimal_atoms,
                self.shrink_trials,
                self.shrink_elapsed_secs
            );
        } else {
            let _ = writeln!(
                &mut out,
                "  Verdict: {} (seed = {})",
                self.outcome_label, self.master_seed
            );
        }
        if !self.message.is_empty() {
            let _ = writeln!(&mut out, "  Reason:  {}", self.message);
        }

        // 3. Minimal Counterexample
        if let Some(ce) = &self.minimal_counterexample {
            let ce = truncate_value_text(ce, limit);
            let _ = writeln!(
                &mut out,
                "
  Minimal counterexample:
    {ce}"
            );
        }

        // 4. Secondary Harvested Failures
        if !self.secondary_failures.is_empty() {
            let _ = writeln!(&mut out, "\n  Other failures discovered while shrinking:");
            for sec in &self.secondary_failures {
                let _ = writeln!(
                    &mut out,
                    "    - [{}/{} ({})] {} -> {}",
                    sec.origin.property,
                    sec.origin.operator,
                    sec.origin.verdict,
                    truncate_value_text(&sec.minimal_debug, limit),
                    sec.token
                );
            }
        }

        if let Some(stats) = &self.stats_table {
            let _ = writeln!(&mut out);
            for line in stats.lines() {
                let _ = writeln!(&mut out, "  {line}");
            }
        }

        // 5. Persistence Line
        let _ = writeln!(&mut out);
        if let Some(saved) = &self.saved_to {
            let _ = writeln!(
                &mut out,
                "  Saved to: {saved} (will run first on next cargo test)"
            );
        }

        // 6. Copy-Paste Replay Commands
        let fw_cmd = self
            .replay_cmd
            .clone()
            .unwrap_or_else(|| format!("cargo test {}", self.test_id));
        let _ = writeln!(
            &mut out,
            "{}",
            format_replay_line(shell, self.token.as_deref(), self.master_seed, &fw_cmd)
        );

        out
    }

    pub fn attach_stats(
        &mut self,
        collector: &StatsCollector,
        valid_runs: usize,
        rejected_runs: usize,
    ) {
        if !collector.is_empty() {
            self.stats_table =
                Some(collector.format_table(&self.test_id, valid_runs, rejected_runs));
        }
    }
}

impl fmt::Display for FailureReport {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.format_canonical())
    }
}

impl std::error::Error for FailureReport {}

#[cfg(test)]
mod tests {
    use super::*;

    fn sample_report(token: Option<&str>, replay_cmd: Option<&str>) -> FailureReport {
        FailureReport {
            test_id: "suite::my_prop".to_owned(),
            property_id: "default".to_owned(),
            title: String::new(),
            outcome_label: "AssertionFailed".to_owned(),
            health_check: None,
            message: "planted bug".to_owned(),
            master_seed: 42,
            initial_atoms: 3,
            minimal_atoms: 1,
            shrink_trials: 4,
            shrink_elapsed_secs: 0.01,
            minimal_counterexample: Some("10".to_owned()),
            token: token.map(str::to_owned),
            secondary_failures: Vec::new(),
            saved_to: None,
            max_value_chars: DEFAULT_MAX_VALUE_CHARS,
            stats_table: None,
            replay_cmd: replay_cmd.map(str::to_owned),
            property_report: None,
        }
    }

    #[test]
    fn replay_line_formats_posix_byte_for_byte() {
        assert_eq!(
            format_replay_line(
                ReplayShell::Posix,
                Some("tpbt2_abc_123-XYZ"),
                42,
                "cargo test -p my-pkg --test it suite::my_prop -- --exact",
            ),
            "  Replay natively:   PBT_REPLAY=tpbt2_abc_123-XYZ cargo test -p my-pkg --test it suite::my_prop -- --exact"
        );
        assert_eq!(
            format_replay_line(
                ReplayShell::Posix,
                None,
                99,
                "cargo test -p my-pkg --lib suite::my_prop -- --exact",
            ),
            "  Replay seed:       PBT_SEED=99 cargo test -p my-pkg --lib suite::my_prop -- --exact"
        );
    }

    #[test]
    fn replay_line_formats_powershell_and_escapes_single_quotes() {
        assert_eq!(
            format_replay_line(
                ReplayShell::PowerShell,
                Some("tpbt2_abc_123-XYZ"),
                42,
                "cargo test -p my-pkg --test it suite::my_prop -- --exact",
            ),
            "  Replay natively:   $env:PBT_REPLAY='tpbt2_abc_123-XYZ'; cargo test -p my-pkg --test it suite::my_prop -- --exact"
        );
        assert_eq!(
            format_replay_line(
                ReplayShell::PowerShell,
                Some("tok'with'quotes"),
                42,
                r"& 'C:\Program Files\O''Brien\test.exe' --exact",
            ),
            r"  Replay natively:   $env:PBT_REPLAY='tok''with''quotes'; & 'C:\Program Files\O''Brien\test.exe' --exact"
        );
        // PowerShell also treats Unicode smart single quotes U+2018..=U+201B as delimiters.
        assert_eq!(
            format_replay_line(
                ReplayShell::PowerShell,
                Some("it\u{2019}s\u{2018}a\u{201A}b\u{201B}"),
                42,
                "cargo test foo -- --exact",
            ),
            "  Replay natively:   $env:PBT_REPLAY='it\u{2019}\u{2019}s\u{2018}\u{2018}a\u{201A}\u{201A}b\u{201B}\u{201B}'; cargo test foo -- --exact"
        );
        assert_eq!(
            format_replay_line(
                ReplayShell::PowerShell,
                None,
                99,
                r"D:\Proj\target\debug\deps\app-1234.exe --exact",
            ),
            r"  Replay seed:       $env:PBT_SEED='99'; D:\Proj\target\debug\deps\app-1234.exe --exact"
        );
    }

    #[test]
    fn format_canonical_for_differs_only_on_the_replay_line() {
        let with_tok = sample_report(
            Some("tpbt2_tok"),
            Some("cargo test -p pkg --test t suite::my_prop -- --exact"),
        );
        let posix = with_tok.format_canonical_for(ReplayShell::Posix);
        let ps = with_tok.format_canonical_for(ReplayShell::PowerShell);
        assert!(posix.ends_with(
            "  Replay natively:   PBT_REPLAY=tpbt2_tok cargo test -p pkg --test t suite::my_prop -- --exact\n"
        ));
        assert!(ps.ends_with(
            "  Replay natively:   $env:PBT_REPLAY='tpbt2_tok'; cargo test -p pkg --test t suite::my_prop -- --exact\n"
        ));
        let posix_prefix = posix.rsplit_once("  Replay natively:").unwrap().0;
        let ps_prefix = ps.rsplit_once("  Replay natively:").unwrap().0;
        assert_eq!(posix_prefix, ps_prefix);
        assert_eq!(
            with_tok.format_canonical(),
            with_tok.format_canonical_for(ReplayShell::host())
        );

        let without_tok = sample_report(None, None);
        assert!(without_tok
            .format_canonical_for(ReplayShell::Posix)
            .ends_with("  Replay seed:       PBT_SEED=42 cargo test suite::my_prop\n"));
        assert!(without_tok
            .format_canonical_for(ReplayShell::PowerShell)
            .ends_with("  Replay seed:       $env:PBT_SEED='42'; cargo test suite::my_prop\n"));
    }
}

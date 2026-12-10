//! Canonical failure report formatter (§12.2).

use std::fmt::{self, Write};

use crate::failure_db::FailureOrigin;
use crate::stats::{HealthCheck, StatsCollector};

/// Default `PBT_MAX_VALUE_CHARS` limit for one printed counterexample value (§12.2).
pub const DEFAULT_MAX_VALUE_CHARS: usize = 10_000;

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
    /// Formats the canonical UTF-8 failure diagnostic (§12.2).
    pub fn format_canonical(&self) -> String {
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
        if let Some(tok) = &self.token {
            let _ = writeln!(&mut out, "  Replay natively:   PBT_REPLAY={tok} {fw_cmd}");
        } else {
            let _ = writeln!(
                &mut out,
                "  Replay seed:       PBT_SEED={} {fw_cmd}",
                self.master_seed
            );
        }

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

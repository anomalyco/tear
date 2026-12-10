//! Health check definitions (§8.2) and collect() statistics table aggregation (§8.3).

use std::collections::{BTreeMap, BTreeSet};
use std::fmt::Write;

/// Health checks catching broken property setups (§8.2).
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum HealthCheck {
    FilterTooMuch,
    DataTooLarge,
    TooSlow,
    FlakyFailure,
    UnexpectedPass,
    InsufficientCoverage,
}

impl HealthCheck {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::FilterTooMuch => "FilterTooMuch",
            Self::DataTooLarge => "DataTooLarge",
            Self::TooSlow => "TooSlow",
            Self::FlakyFailure => "FlakyFailure",
            Self::UnexpectedPass => "UnexpectedPass",
            Self::InsufficientCoverage => "InsufficientCoverage",
        }
    }

    pub const fn is_suppressible(self) -> bool {
        matches!(
            self,
            Self::FilterTooMuch | Self::DataTooLarge | Self::TooSlow
        )
    }
}

#[derive(Clone, Copy, Debug, Default)]
pub struct TagStat {
    pub runs_with_tag: usize,
    pub total_hits: usize,
}

/// Aggregates collect(tag, category) observations across valid passing Phase 3 runs (§8.3).
#[derive(Clone, Debug, Default)]
pub struct StatsCollector {
    categories: BTreeMap<String, BTreeMap<String, TagStat>>,
    trial_hits: BTreeMap<(String, String), usize>,
}

impl StatsCollector {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records one occurrence of (category, tag) in the current trial buffer.
    pub fn record(&mut self, category: &str, tag: &str) {
        *self
            .trial_hits
            .entry((category.to_owned(), tag.to_owned()))
            .or_insert(0) += 1;
    }

    /// Commits buffered observations from a valid passing trial into batch totals (§8.3).
    pub fn commit_trial(&mut self) {
        let hits = std::mem::take(&mut self.trial_hits);
        let mut seen_in_trial = BTreeSet::new();
        for ((cat, tag), count) in hits {
            let entry = self
                .categories
                .entry(cat.clone())
                .or_default()
                .entry(tag.clone())
                .or_default();
            entry.total_hits += count;
            if seen_in_trial.insert((cat, tag)) {
                entry.runs_with_tag += 1;
            }
        }
    }

    /// Discards buffered observations when a trial is rejected or fails (§5.3, §8.3).
    pub fn discard_trial(&mut self) {
        self.trial_hits.clear();
    }

    pub fn is_empty(&self) -> bool {
        self.categories.is_empty()
    }

    pub fn categories(&self) -> &BTreeMap<String, BTreeMap<String, TagStat>> {
        &self.categories
    }

    /// Formats the §8.3 ASCII statistics table.
    pub fn format_table(&self, test_id: &str, valid_runs: usize, rejected_runs: usize) -> String {
        let mut out = String::new();
        let _ = writeln!(
            &mut out,
            "Statistics for \"{test_id}\" ({valid_runs} valid runs, {rejected_runs} rejected):"
        );
        for (cat, tags) in &self.categories {
            let _ = writeln!(&mut out, "  [{cat}]");
            let max_w = tags.keys().map(String::len).max().unwrap_or(0);
            let mut sorted: Vec<(&String, &TagStat)> = tags.iter().collect();
            sorted.sort_by(|(t1, s1), (t2, s2)| {
                s2.runs_with_tag
                    .cmp(&s1.runs_with_tag)
                    .then_with(|| t1.cmp(t2))
            });
            for (tag, stat) in sorted {
                let pct = if valid_runs > 0 {
                    (stat.runs_with_tag as f64 * 100.0) / (valid_runs as f64)
                } else {
                    0.0
                };
                let _ = writeln!(
                    &mut out,
                    "    {tag:<max_w$} : {pct:5.1}% ({}/{valid_runs} runs, {} hits)",
                    stat.runs_with_tag, stat.total_hits
                );
            }
        }
        out
    }
}

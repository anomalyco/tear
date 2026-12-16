//! Health check definitions (§8.2) and collect() statistics table aggregation (§8.3).

use std::collections::BTreeMap;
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
    trial_hits: BTreeMap<String, BTreeMap<String, usize>>,
}

impl StatsCollector {
    pub fn new() -> Self {
        Self::default()
    }

    /// Records one occurrence of (category, tag) in the current trial buffer.
    pub fn record(&mut self, category: &str, tag: &str) {
        if let Some(tags) = self.trial_hits.get_mut(category) {
            if let Some(count) = tags.get_mut(tag) {
                *count += 1;
            } else {
                tags.insert(tag.to_owned(), 1);
            }
        } else {
            let mut tags = BTreeMap::new();
            tags.insert(tag.to_owned(), 1);
            self.trial_hits.insert(category.to_owned(), tags);
        }
    }

    /// Commits buffered observations from a valid passing trial into batch totals (§8.3).
    pub fn commit_trial(&mut self) {
        for (cat, tags) in std::mem::take(&mut self.trial_hits) {
            if let Some(cat_map) = self.categories.get_mut(&cat) {
                for (tag, count) in tags {
                    if let Some(entry) = cat_map.get_mut(&tag) {
                        entry.total_hits += count;
                        entry.runs_with_tag += 1;
                    } else {
                        cat_map.insert(
                            tag,
                            TagStat {
                                runs_with_tag: 1,
                                total_hits: count,
                            },
                        );
                    }
                }
            } else {
                let mut cat_map = BTreeMap::new();
                for (tag, count) in tags {
                    cat_map.insert(
                        tag,
                        TagStat {
                            runs_with_tag: 1,
                            total_hits: count,
                        },
                    );
                }
                self.categories.insert(cat, cat_map);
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn commit_trial_counts_run_once_and_accumulates_hits() {
        let mut collector = StatsCollector::new();
        collector.record("size", "small");
        collector.record("size", "small");
        collector.record("size", "large");
        collector.commit_trial();

        collector.record("size", "small");
        collector.commit_trial();

        let size = &collector.categories()["size"];
        assert_eq!(size["small"].runs_with_tag, 2);
        assert_eq!(size["small"].total_hits, 3);
        assert_eq!(size["large"].runs_with_tag, 1);
        assert_eq!(size["large"].total_hits, 1);

        let table = collector.format_table("prop", 2, 0);
        assert!(table.contains("small : 100.0% (2/2 runs, 3 hits)"));
        assert!(table.contains("large :  50.0% (1/2 runs, 1 hits)"));
    }

    #[test]
    fn discard_trial_and_empty_commit_preserve_prior_state() {
        let mut collector = StatsCollector::new();
        collector.commit_trial();
        assert!(collector.is_empty());

        collector.record("cat", "kept");
        collector.commit_trial();
        collector.record("cat", "dropped");
        collector.record("new_cat", "also_dropped");
        collector.discard_trial();

        assert_eq!(collector.categories().len(), 1);
        assert!(!collector.categories()["cat"].contains_key("dropped"));
        assert_eq!(collector.categories()["cat"]["kept"].runs_with_tag, 1);
        assert_eq!(collector.categories()["cat"]["kept"].total_hits, 1);
    }
}

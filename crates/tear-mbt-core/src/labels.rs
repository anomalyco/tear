//! Check labels: per-trial collection, the run aggregate, witness tokens and cover evaluation.

use crate::tape::{encode_token, StatefulHeader, StatefulTape, StepFrame, Tape};
use serde::ser::Serializer;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use tear_protocol::{CoverRequirement, Label};

/// The most distinct (category, tag) keys one test run tracks.
pub const MAX_LABEL_KEYS_PER_RUN: usize = 256;
/// The most distinct dropped keys counted exactly (hashed).
pub const MAX_DROPPED_KEYS: usize = 4096;

/// One check point of a trial: boot (`step: None`) or the check after executed step i.
#[derive(Clone, Debug)]
pub struct CheckPoint {
    pub step: Option<usize>,
    /// The number of tape frames recorded through this point.
    pub prefix_len: usize,
    pub labels: Vec<Label>,
    /// Ending the trial here would not fail the end-of-trial pending check.
    pub clean: bool,
}

/// A (category, tag) key, with `events` as `None`.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct LabelKey {
    pub category: Option<String>,
    pub tag: String,
}

impl LabelKey {
    pub fn new(label: &Label) -> Self {
        Self {
            category: label.category.clone(),
            tag: label.tag.clone(),
        }
    }

    pub fn category_name(&self) -> &str {
        self.category.as_deref().unwrap_or("events")
    }
}

fn serialize_seed<S: Serializer>(seed: &u64, s: S) -> Result<S::Ok, S::Error> {
    s.serialize_str(&seed.to_string())
}

/// A replay token that reaches a label at its earliest clean point.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelWitness {
    pub replay_token: String,
    /// The prefix's last step index; `None` for boot.
    pub step: Option<usize>,
    #[serde(serialize_with = "serialize_seed")]
    pub seed: u64,
    pub run_index: usize,
    #[serde(skip)]
    pub prefix_len: usize,
    #[serde(skip)]
    pub seed_rank: usize,
}

/// One label's aggregate over passing trials.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LabelSummary {
    pub tag: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
    pub trials: usize,
    pub steps: usize,
    pub percent: f64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub witness: Option<LabelWitness>,
}

/// Whether one declared cover requirement is met by the run's passing trials, or skipped when
/// no trial passed or the batch stopped early at its first failure without `--keep-going`.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum CoverageStatus {
    Met,
    Insufficient,
    Skipped,
}

impl CoverageStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Met => "met",
            Self::Insufficient => "insufficient",
            Self::Skipped => "skipped",
        }
    }
}

/// Decides one cover requirement from the observed passing-trial percentage. Returns
/// [`CoverageStatus::Skipped`] when `passing_trials == 0`. Otherwise a requirement with
/// `min_percent == 0` needs at least one passing trial to hit the label.
pub fn coverage_status(passing_trials: usize, trials: usize, min_percent: f64) -> CoverageStatus {
    if passing_trials == 0 {
        return CoverageStatus::Skipped;
    }
    if trials == 0 {
        return CoverageStatus::Insufficient;
    }
    if min_percent <= 0.0 {
        return CoverageStatus::Met;
    }
    let percent = trials as f64 / passing_trials as f64 * 100.0;
    if percent >= min_percent {
        CoverageStatus::Met
    } else {
        CoverageStatus::Insufficient
    }
}

/// One declared cover requirement's result over passing trials.
#[derive(Clone, Debug, PartialEq)]
pub struct CoverageOutcome {
    pub label: String,
    pub min_percent: f64,
    pub trials: usize,
    pub percent: f64,
    pub status: CoverageStatus,
}

impl Serialize for CoverageOutcome {
    fn serialize<S: Serializer>(&self, s: S) -> Result<S::Ok, S::Error> {
        use serde::ser::SerializeMap;
        let mut map = s.serialize_map(Some(5))?;
        map.serialize_entry("label", &self.label)?;
        map.serialize_entry("minPercent", &self.min_percent)?;
        map.serialize_entry("trials", &self.trials)?;
        map.serialize_entry("percent", &self.percent)?;
        map.serialize_entry("status", self.status.as_str())?;
        map.end()
    }
}

/// A run's coverage verdict.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum CoverageVerdict {
    Pass,
    Fail,
}

/// The coverage evaluation attached to a report.
#[derive(Clone, Debug, Default)]
pub struct CoverageReport {
    pub results: Vec<CoverageOutcome>,
    pub verdict: Option<CoverageVerdict>,
    pub message: Option<String>,
    pub replay_token: Option<String>,
}

#[derive(Clone, Debug, Default)]
struct Entry {
    trials: usize,
    steps: usize,
    witness: Option<LabelWitness>,
}

fn key_hash(key: &LabelKey) -> u64 {
    let mut h = 0xcbf2_9ce4_8422_2325_u64;
    for b in key
        .category_name()
        .bytes()
        .chain([0u8])
        .chain(key.tag.bytes())
    {
        h ^= u64::from(b);
        h = h.wrapping_mul(0x0000_0100_0000_01b3);
    }
    h
}

/// The labels of a test run, merged over passing trials only.
#[derive(Clone, Debug, Default)]
pub struct LabelAggregate {
    entries: BTreeMap<LabelKey, Entry>,
    pre_registered: BTreeSet<LabelKey>,
    passing_trials: usize,
    dropped_hashes: HashSet<u64>,
    /// A dropped key hashed into a full set: the count is a lower bound.
    dropped_capped: bool,
}

impl LabelAggregate {
    pub fn new() -> Self {
        Self::default()
    }

    /// Pre-registers declared cover labels so they are tracked even past the cap.
    pub fn pre_register(&mut self, requirements: &[CoverRequirement]) {
        for requirement in requirements {
            let key = LabelKey {
                category: None,
                tag: requirement.label.clone(),
            };
            self.pre_registered.insert(key.clone());
            self.entries.entry(key).or_default();
        }
    }

    pub fn passing_trials(&self) -> usize {
        self.passing_trials
    }

    pub fn labels_dropped(&self) -> usize {
        self.dropped_hashes.len()
    }

    /// Whether the dropped count is `≥` the returned number (the hashed set filled).
    pub fn labels_dropped_at_least(&self) -> bool {
        self.dropped_capped
    }

    pub fn key(&self, category: Option<&str>, tag: &str) -> Option<LabelKey> {
        let key = LabelKey {
            category: category.and_then(|c| (c != "events").then(|| c.to_owned())),
            tag: tag.to_owned(),
        };
        self.entries.contains_key(&key).then_some(key)
    }

    pub fn witness_for(&self, key: &LabelKey) -> Option<&LabelWitness> {
        self.entries.get(key).and_then(|e| e.witness.as_ref())
    }

    fn record_dropped(&mut self, key: &LabelKey) {
        let hash = key_hash(key);
        if self.dropped_hashes.contains(&hash) {
            return;
        }
        if self.dropped_hashes.len() >= MAX_DROPPED_KEYS {
            self.dropped_capped = true;
            return;
        }
        self.dropped_hashes.insert(hash);
    }

    fn store_allowed(&self, key: &LabelKey) -> bool {
        self.entries.contains_key(key)
            || self.pre_registered.contains(key)
            || self.entries.len() < MAX_LABEL_KEYS_PER_RUN
    }

    /// Commits one passing trial's check points. Failing trials must never be passed here.
    pub fn commit_trial(
        &mut self,
        seed: u64,
        run_index: usize,
        seed_rank: usize,
        header: StatefulHeader,
        frames: &[StepFrame],
        checks: &[CheckPoint],
    ) {
        self.passing_trials += 1;
        // Per-trial map: (category, tag) -> check-point hits, and its cleanest witness point.
        type TrialHit = (usize, Option<(usize, Option<usize>)>);
        let mut hits: BTreeMap<LabelKey, TrialHit> = BTreeMap::new();
        let mut order: Vec<LabelKey> = Vec::new();
        for point in checks {
            let mut seen_here: BTreeSet<LabelKey> = BTreeSet::new();
            for label in &point.labels {
                let key = LabelKey::new(label);
                if !seen_here.insert(key.clone()) {
                    continue;
                }
                let slot = hits.entry(key.clone()).or_insert_with(|| {
                    order.push(key.clone());
                    (0, None)
                });
                slot.0 += 1;
                if point.clean && slot.1.as_ref().is_none_or(|(k, _)| point.prefix_len < *k) {
                    slot.1 = Some((point.prefix_len, point.step));
                }
            }
        }
        for key in order {
            let (point_hits, best) = hits.remove(&key).expect("collected key");
            if !self.store_allowed(&key) {
                self.record_dropped(&key);
                continue;
            }
            let entry = self.entries.entry(key).or_default();
            entry.trials += 1;
            entry.steps += point_hits;
            if let Some((k, step)) = best {
                let earlier = entry.witness.as_ref().is_none_or(|w| {
                    (k, seed_rank, run_index) < (w.prefix_len, w.seed_rank, w.run_index)
                });
                if earlier {
                    let prefix = frames.get(..k).unwrap_or(frames);
                    let token = encode_token(
                        seed,
                        &Tape::Stateful(StatefulTape {
                            header,
                            steps: prefix.to_vec(),
                        }),
                    );
                    entry.witness = Some(LabelWitness {
                        replay_token: token,
                        step,
                        seed,
                        run_index,
                        prefix_len: k,
                        seed_rank,
                    });
                }
            }
        }
    }

    /// Merges a later seed's aggregate into this one. On equal witness prefixes the existing
    /// (earlier seed in run order) wins; pass aggregates in seed order.
    pub fn merge(&mut self, other: LabelAggregate) {
        self.passing_trials += other.passing_trials;
        self.pre_registered
            .extend(other.pre_registered.iter().cloned());
        for key in &other.pre_registered {
            self.entries.entry(key.clone()).or_default();
        }
        for (key, o) in other.entries {
            if !self.entries.contains_key(&key) {
                if !self.pre_registered.contains(&key)
                    && self.entries.len() >= MAX_LABEL_KEYS_PER_RUN
                {
                    self.record_dropped(&key);
                    continue;
                }
                self.entries.insert(
                    key,
                    Entry {
                        trials: o.trials,
                        steps: o.steps,
                        witness: o.witness,
                    },
                );
                continue;
            }
            let entry = self.entries.entry(key).or_default();
            entry.trials += o.trials;
            entry.steps += o.steps;
            if let Some(w) = o.witness {
                let replace = entry
                    .witness
                    .as_ref()
                    .is_none_or(|cur| w.prefix_len < cur.prefix_len);
                if replace {
                    entry.witness = Some(w);
                }
            }
        }
        for hash in other.dropped_hashes {
            if self.dropped_hashes.contains(&hash) {
                continue;
            }
            if self.dropped_hashes.len() >= MAX_DROPPED_KEYS {
                self.dropped_capped = true;
            } else {
                self.dropped_hashes.insert(hash);
            }
        }
        self.dropped_capped |= other.dropped_capped;
    }

    /// The aggregate in PBT table order: category, trials descending, tag.
    pub fn summaries(&self) -> Vec<LabelSummary> {
        let passing = self.passing_trials;
        let mut out: Vec<LabelSummary> = self
            .entries
            .iter()
            .map(|(key, entry)| LabelSummary {
                tag: key.tag.clone(),
                category: key.category.clone(),
                trials: entry.trials,
                steps: entry.steps,
                percent: if passing == 0 {
                    0.0
                } else {
                    entry.trials as f64 / passing as f64 * 100.0
                },
                witness: entry.witness.clone(),
            })
            .collect();
        out.sort_by(|a, b| {
            let ac = a.category.as_deref().unwrap_or("events");
            let bc = b.category.as_deref().unwrap_or("events");
            ac.cmp(bc)
                .then_with(|| b.trials.cmp(&a.trials))
                .then_with(|| a.tag.cmp(&b.tag))
        });
        out
    }
}

/// Merges label summaries from several seeds, in seed order. On equal witness prefixes the
/// earlier seed wins; percents are recomputed over the combined passing trials.
pub fn merge_label_summaries(parts: &[(usize, Vec<LabelSummary>)]) -> Vec<LabelSummary> {
    let total_passing: usize = parts.iter().map(|(passing, _)| *passing).sum();
    let mut merged: BTreeMap<LabelKey, (usize, usize, Option<LabelWitness>)> = BTreeMap::new();
    for (_, summaries) in parts {
        for summary in summaries {
            let key = LabelKey {
                category: summary.category.clone(),
                tag: summary.tag.clone(),
            };
            let entry = merged.entry(key).or_insert((0, 0, None));
            entry.0 += summary.trials;
            entry.1 += summary.steps;
            if let Some(witness) = &summary.witness {
                let replace = entry
                    .2
                    .as_ref()
                    .is_none_or(|cur| witness.prefix_len < cur.prefix_len);
                if replace {
                    entry.2 = Some(witness.clone());
                }
            }
        }
    }
    let mut out: Vec<LabelSummary> = merged
        .into_iter()
        .map(|(key, (trials, steps, witness))| LabelSummary {
            tag: key.tag,
            category: key.category,
            trials,
            steps,
            percent: if total_passing == 0 {
                0.0
            } else {
                trials as f64 / total_passing as f64 * 100.0
            },
            witness,
        })
        .collect();
    out.sort_by(|a, b| {
        let ac = a.category.as_deref().unwrap_or("events");
        let bc = b.category.as_deref().unwrap_or("events");
        ac.cmp(bc)
            .then_with(|| b.trials.cmp(&a.trials))
            .then_with(|| a.tag.cmp(&b.tag))
    });
    out
}

/// Evaluates cover requirements against the passing trials' aggregate.
pub fn evaluate_coverage(
    requirements: &[CoverRequirement],
    aggregate: &LabelAggregate,
) -> Vec<CoverageOutcome> {
    let passing = aggregate.passing_trials();
    requirements
        .iter()
        .map(|requirement| {
            let key = LabelKey {
                category: None,
                tag: requirement.label.clone(),
            };
            let trials = aggregate.entries.get(&key).map_or(0, |entry| entry.trials);
            let percent = if passing == 0 {
                0.0
            } else {
                trials as f64 / passing as f64 * 100.0
            };
            let status = coverage_status(passing, trials, requirement.min_percent);
            CoverageOutcome {
                label: requirement.label.clone(),
                min_percent: requirement.min_percent,
                trials,
                percent,
                status,
            }
        })
        .collect()
}

/// One line naming every unmet requirement.
pub fn format_coverage_failure(results: &[CoverageOutcome], passing_trials: usize) -> String {
    let unmet: Vec<String> = results
        .iter()
        .filter(|r| r.status == CoverageStatus::Insufficient)
        .map(|r| {
            let need = if r.min_percent == 0.0 {
                "at least one".to_owned()
            } else {
                format!("{}%", r.min_percent)
            };
            let mut line = format!("{} in {:.1}% of trials, needs {need}", r.label, r.percent);
            if r.trials == 0 {
                line.push_str(" (never hit)");
            }
            line
        })
        .collect();
    format!(
        "coverage not met after {passing_trials} passing trials: {}",
        unmet.join("; ")
    )
}

/// A run's cover requirements and final verdict.
#[derive(Clone, Debug)]
pub struct CoverageTracker {
    requirements: Vec<CoverRequirement>,
}

impl CoverageTracker {
    pub fn new(requirements: Vec<CoverRequirement>) -> Self {
        Self { requirements }
    }

    pub fn enabled(&self) -> bool {
        !self.requirements.is_empty()
    }

    pub fn requirements(&self) -> &[CoverRequirement] {
        &self.requirements
    }

    /// The final coverage report on the run's counts. A run with no passing trials marks every
    /// requirement [`CoverageStatus::Skipped`] and leaves the verdict unset, so it stays an
    /// inconclusive or failing run rather than a cover failure.
    pub fn finalize(&self, aggregate: &LabelAggregate) -> CoverageReport {
        if !self.enabled() {
            return CoverageReport::default();
        }
        let passing = aggregate.passing_trials();
        let results = evaluate_coverage(&self.requirements, aggregate);
        if passing == 0 {
            return CoverageReport {
                results,
                verdict: None,
                message: None,
                replay_token: None,
            };
        }
        let all_met = results.iter().all(|r| r.status == CoverageStatus::Met);
        let verdict = if all_met {
            Some(CoverageVerdict::Pass)
        } else {
            Some(CoverageVerdict::Fail)
        };
        let (message, replay_token) = match verdict {
            Some(CoverageVerdict::Fail) => {
                let message = format_coverage_failure(&results, passing);
                let first_unmet = results
                    .iter()
                    .find(|r| r.status == CoverageStatus::Insufficient);
                let replay_token = first_unmet.and_then(|r| {
                    let key = LabelKey {
                        category: None,
                        tag: r.label.clone(),
                    };
                    aggregate.witness_for(&key).map(|w| w.replay_token.clone())
                });
                (Some(message), replay_token)
            }
            _ => (None, None),
        };
        CoverageReport {
            results,
            verdict,
            message,
            replay_token,
        }
    }

    /// Records declared cover counts without evaluating pass/fail thresholds (used when a batch
    /// stopped early at its first failure without `--keep-going`). Every requirement is marked
    /// [`CoverageStatus::Skipped`] and the verdict is left unset so the original failure stays
    /// the run's failure.
    pub fn finalize_skipped(&self, aggregate: &LabelAggregate) -> CoverageReport {
        if !self.enabled() {
            return CoverageReport::default();
        }
        let mut results = evaluate_coverage(&self.requirements, aggregate);
        for outcome in &mut results {
            outcome.status = CoverageStatus::Skipped;
        }
        CoverageReport {
            results,
            verdict: None,
            message: None,
            replay_token: None,
        }
    }
}

/// The declared cover requirements of a TestInfo, or none.
pub fn cover_of(info: &tear_protocol::TestInfo) -> Vec<CoverRequirement> {
    info.cover.clone().unwrap_or_default()
}

//! How often each choice action is offered and chosen during exploration.
//!
//! The tally is read-only during a trial: it never changes the choices drawn, the tape, the
//! token or the schedules. It is committed for every explored trial, passing or failing,
//! because offered and chosen actions describe exploration, not correctness.

use crate::tape::StepFrame;
use crate::test::Choice;
use serde::Serialize;
use std::collections::{BTreeMap, BTreeSet};
use tear_pbt_core::rank_to_value;

/// The most distinct action tags one run tracks.
pub const MAX_ACTION_TAGS_PER_RUN: usize = 256;
/// The most distinct dropped action tags kept by identity for merging seeds.
pub const MAX_DROPPED_ACTION_TAGS: usize = 4096;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
struct ActionEntry {
    offered: usize,
    chosen: usize,
    trials: usize,
}

/// One action tag's totals over explored trials, as reports serialize it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ActionSummary {
    pub tag: String,
    /// Steps where the tag appeared among drawable choices (deduped per step).
    pub offered: usize,
    /// Times the tag was picked, counting every action of a concurrent round.
    pub chosen: usize,
    /// Explored trials in which the tag was chosen at least once.
    pub trials: usize,
}

/// One explored trial's offered and chosen tags, keyed by [`Choice::key`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct TrialActions {
    offered: BTreeMap<String, usize>,
    chosen: BTreeMap<String, usize>,
}

impl TrialActions {
    /// Records one drawn step: every tag among `choices` is offered once for the step (even if
    /// several choices share it), and every action the drawn step frame picked counts as chosen.
    pub fn record_step(&mut self, choices: &[Choice], frame: &StepFrame) {
        let offered: BTreeSet<String> = choices.iter().map(Choice::key).collect();
        for key in offered {
            *self.offered.entry(key).or_insert(0) += 1;
        }
        for index in chosen_indices(frame, choices.len()) {
            if let Some(choice) = choices.get(index) {
                *self.chosen.entry(choice.key()).or_insert(0) += 1;
            }
        }
    }

    pub fn is_empty(&self) -> bool {
        self.offered.is_empty() && self.chosen.is_empty()
    }
}

/// The choice indices a drawn exploring frame picked: the first choice plus every peer atom of
/// a concurrent round. The frame's first sched atom is the round's peer count, not a choice.
fn chosen_indices(frame: &StepFrame, choice_count: usize) -> Vec<usize> {
    if choice_count == 0 {
        return Vec::new();
    }
    let width = choice_count as u64;
    let pick = |atom: &tear_pbt_core::ChoiceAtom| {
        let rank = atom.rank().min(width - 1);
        rank_to_value(rank, width, 0) as usize
    };
    let mut indices = vec![pick(&frame.action_choice)];
    for atom in frame.sched_tape.iter().skip(1) {
        indices.push(pick(atom));
    }
    indices
}

/// A run's action totals, capped at [`MAX_ACTION_TAGS_PER_RUN`] distinct tags.
#[derive(Clone, Debug, Default)]
pub struct ActionTally {
    entries: BTreeMap<String, ActionEntry>,
    dropped: BTreeSet<String>,
    dropped_at_least: bool,
}

impl ActionTally {
    pub fn new() -> Self {
        Self::default()
    }

    fn add_entry(&mut self, tag: String, entry: ActionEntry) {
        if let Some(current) = self.entries.get_mut(&tag) {
            current.offered += entry.offered;
            current.chosen += entry.chosen;
            current.trials += entry.trials;
            return;
        }
        if self.entries.len() >= MAX_ACTION_TAGS_PER_RUN {
            self.record_dropped(tag);
            return;
        }
        self.entries.insert(tag, entry);
    }

    fn record_dropped(&mut self, tag: String) {
        if self.entries.contains_key(&tag) || self.dropped.contains(&tag) {
            return;
        }
        if self.dropped.len() >= MAX_DROPPED_ACTION_TAGS {
            self.dropped_at_least = true;
            return;
        }
        self.dropped.insert(tag);
    }

    /// Commits one explored trial's offered and chosen counts, passing or failing.
    pub fn commit_trial(&mut self, trial: &TrialActions) {
        let mut tags: BTreeSet<&str> = trial.offered.keys().map(String::as_str).collect();
        tags.extend(trial.chosen.keys().map(String::as_str));
        for tag in tags {
            let offered = trial.offered.get(tag).copied().unwrap_or(0);
            let chosen = trial.chosen.get(tag).copied().unwrap_or(0);
            let trials = usize::from(chosen > 0);
            self.add_entry(
                tag.to_owned(),
                ActionEntry {
                    offered,
                    chosen,
                    trials,
                },
            );
        }
    }

    /// Merges another tally in deterministic tag order.
    pub fn merge(&mut self, other: ActionTally) {
        for (tag, entry) in other.entries {
            self.add_entry(tag, entry);
        }
        for tag in other.dropped {
            self.record_dropped(tag);
        }
        self.dropped_at_least |= other.dropped_at_least;
        self.dropped.retain(|tag| !self.entries.contains_key(tag));
    }

    /// Merges one report's summaries and dropped tag identities (from an earlier seed) into
    /// this tally, keeping the first 256 distinct tracked tags in deterministic order.
    pub fn merge_summaries(
        &mut self,
        summaries: &[ActionSummary],
        dropped_tags: &BTreeSet<String>,
        dropped_at_least: bool,
    ) {
        for summary in summaries {
            self.add_entry(
                summary.tag.clone(),
                ActionEntry {
                    offered: summary.offered,
                    chosen: summary.chosen,
                    trials: summary.trials,
                },
            );
        }
        for tag in dropped_tags {
            self.record_dropped(tag.clone());
        }
        self.dropped_at_least |= dropped_at_least;
        self.dropped.retain(|tag| !self.entries.contains_key(tag));
    }

    /// The tracked tags sorted by tag.
    pub fn summaries(&self) -> Vec<ActionSummary> {
        self.entries
            .iter()
            .map(|(tag, entry)| ActionSummary {
                tag: tag.clone(),
                offered: entry.offered,
                chosen: entry.chosen,
                trials: entry.trials,
            })
            .collect()
    }

    /// Distinct tags left out because the cap was reached.
    pub fn dropped(&self) -> usize {
        self.dropped.len()
    }

    /// The dropped count is a lower bound (the dropped-tag set filled).
    pub fn dropped_at_least(&self) -> bool {
        self.dropped_at_least
    }

    /// The dropped tag identities kept for merging seeds.
    pub fn dropped_tags(&self) -> &BTreeSet<String> {
        &self.dropped
    }
}

/// One seed's action report as the input to [`merge_action_summaries`].
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ActionMergePart {
    pub actions: Vec<ActionSummary>,
    /// Distinct dropped tag identities (bounded to [`MAX_DROPPED_ACTION_TAGS`]).
    pub dropped_tags: BTreeSet<String>,
    /// The dropped count is a lower bound (the dropped-tag set filled).
    pub dropped_at_least: bool,
}

/// The merged action report of several seeds.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct MergedActions {
    pub actions: Vec<ActionSummary>,
    pub dropped_tags: BTreeSet<String>,
    pub dropped_at_least: bool,
}

impl MergedActions {
    /// Distinct tags left out because the cap was reached.
    pub fn dropped(&self) -> usize {
        self.dropped_tags.len()
    }
}

/// Merges several seeds' action summaries in seed order, enforcing the cap deterministically.
pub fn merge_action_summaries(parts: &[ActionMergePart]) -> MergedActions {
    let mut tally = ActionTally::new();
    for part in parts {
        tally.merge_summaries(&part.actions, &part.dropped_tags, part.dropped_at_least);
    }
    MergedActions {
        actions: tally.summaries(),
        dropped_tags: tally.dropped_tags().clone(),
        dropped_at_least: tally.dropped_at_least(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::tape::StepPhase;
    use serde_json::json;
    use tear_pbt_core::{ChoiceAtom, PlainTape};

    fn step_frame(first: usize, count: usize, peers: &[usize]) -> StepFrame {
        let mut sched = Vec::new();
        if !peers.is_empty() {
            sched.push(ChoiceAtom::new(peers.len() as u64, 4, 0));
            for &idx in peers {
                sched.push(ChoiceAtom::new(idx as u64, count as u64, 0));
            }
        }
        StepFrame {
            phase: StepPhase::Fuzz,
            action_choice: ChoiceAtom::new(first as u64, count as u64, 0),
            args_tape: PlainTape::default(),
            sched_tape: sched,
            streams: Vec::new(),
        }
    }

    #[test]
    fn offered_dedupes_same_tag_per_step_and_chosen_counts_round_actions() {
        let choices = vec![
            Choice::exact(json!({ "kind": "inc", "n": 1 })),
            Choice::exact(json!({ "kind": "inc", "n": 2 })),
            Choice::exact(json!({ "kind": "dec" })),
        ];
        let mut trial = TrialActions::default();
        // Step 1: a round picks both inc choices (same tag twice, chosen twice, offered once).
        trial.record_step(&choices, &step_frame(0, choices.len(), &[1]));
        // Step 2: picks dec.
        trial.record_step(&choices, &step_frame(2, choices.len(), &[]));

        let mut tally = ActionTally::new();
        tally.commit_trial(&trial);
        let summaries = tally.summaries();
        let inc = summaries.iter().find(|s| s.tag == "inc").unwrap();
        assert_eq!((inc.offered, inc.chosen, inc.trials), (2, 2, 1));
        let dec = summaries.iter().find(|s| s.tag == "dec").unwrap();
        assert_eq!((dec.offered, dec.chosen, dec.trials), (2, 1, 1));

        // A second trial offers inc but never chooses it: offered adds, trials does not.
        let choices = vec![
            Choice::exact(json!({ "kind": "inc" })),
            Choice::exact(json!({ "kind": "wait" })),
            Choice::exact(json!({ "kind": "idle" })),
        ];
        trial = TrialActions::default();
        trial.record_step(&choices, &step_frame(1, choices.len(), &[]));
        tally.commit_trial(&trial);
        let summaries = tally.summaries();
        let inc = summaries.iter().find(|s| s.tag == "inc").unwrap();
        assert_eq!((inc.offered, inc.chosen, inc.trials), (3, 2, 1));
        let wait = summaries.iter().find(|s| s.tag == "wait").unwrap();
        assert_eq!((wait.offered, wait.chosen, wait.trials), (1, 1, 1));
        let idle = summaries.iter().find(|s| s.tag == "idle").unwrap();
        assert_eq!((idle.offered, idle.chosen, idle.trials), (1, 0, 0));
    }

    #[test]
    fn cap_keeps_256_sorted_tags_and_counts_the_rest_exactly() {
        let mut tally = ActionTally::new();
        let mut choices = Vec::new();
        for i in 0..300 {
            choices.push(Choice::exact(json!({ "kind": format!("a{i:03}") })));
        }
        let mut trial = TrialActions::default();
        trial.record_step(&choices, &step_frame(299, choices.len(), &[]));
        tally.commit_trial(&trial);
        let summaries = tally.summaries();
        assert_eq!(summaries.len(), MAX_ACTION_TAGS_PER_RUN);
        assert_eq!(tally.dropped(), 44);
        assert_eq!(summaries.first().unwrap().tag, "a000");
        assert_eq!(summaries.last().unwrap().tag, "a255");
        assert!(!summaries.iter().any(|s| s.tag == "a299"));
    }

    #[test]
    fn merge_and_seed_reports_add_counts_deterministically() {
        let choices = vec![
            Choice::exact(json!({ "kind": "inc" })),
            Choice::exact(json!({ "kind": "skip" })),
        ];
        let mut first = ActionTally::new();
        let mut trial = TrialActions::default();
        trial.record_step(&choices, &step_frame(0, choices.len(), &[]));
        first.commit_trial(&trial);

        let mut second = ActionTally::new();
        let mut trial = TrialActions::default();
        trial.record_step(&choices, &step_frame(1, choices.len(), &[]));
        trial.record_step(&choices, &step_frame(0, choices.len(), &[]));
        second.commit_trial(&trial);

        let mut merged = first.clone();
        merged.merge(second.clone());
        let summaries = merged.summaries();
        let inc = summaries.iter().find(|s| s.tag == "inc").unwrap();
        assert_eq!((inc.offered, inc.chosen, inc.trials), (3, 2, 2));
        let skip = summaries.iter().find(|s| s.tag == "skip").unwrap();
        assert_eq!((skip.offered, skip.chosen, skip.trials), (3, 1, 1));

        let by_reports = merge_action_summaries(&[
            ActionMergePart {
                actions: first.summaries(),
                dropped_tags: first.dropped_tags().clone(),
                dropped_at_least: first.dropped_at_least(),
            },
            ActionMergePart {
                actions: second.summaries(),
                dropped_tags: second.dropped_tags().clone(),
                dropped_at_least: second.dropped_at_least(),
            },
        ]);
        assert_eq!(by_reports.dropped(), 0);
        assert_eq!(by_reports.actions, summaries);
    }

    #[test]
    fn dropped_tag_set_is_bounded_and_marks_at_least() {
        let mut tally = ActionTally::new();
        let mut trial = TrialActions::default();
        for i in 0..(MAX_ACTION_TAGS_PER_RUN + MAX_DROPPED_ACTION_TAGS + 100) {
            trial.offered.insert(format!("a{i:05}"), 1);
        }
        tally.commit_trial(&trial);
        assert_eq!(tally.summaries().len(), MAX_ACTION_TAGS_PER_RUN);
        assert_eq!(tally.dropped(), MAX_DROPPED_ACTION_TAGS);
        assert!(tally.dropped_at_least());
        assert_eq!(tally.dropped_tags().len(), MAX_DROPPED_ACTION_TAGS);
    }
}

//! Guided hill-climbing archive and Phase 4 mutation step (§5.4).

use std::cmp::Ordering;
use std::collections::BTreeMap;

use crate::prng::{derive_subseed, SplitMix64, TAG_TARGET};
use crate::tape::{ChoiceAtom, PlainTape};

#[derive(Clone, Debug)]
pub struct ArchiveEntry {
    pub score: f64,
    pub tape: PlainTape,
    pub trial_seed: u64,
}

/// Outcome of proposing one Phase 4 mutation step (§5.4).
#[derive(Clone, Debug)]
pub enum MutationStep {
    EmptyArchive,
    Skipped {
        label: String,
    },
    Candidate {
        label: String,
        tape: PlainTape,
        fallback_rng: SplitMix64,
        mut_seed: u64,
    },
}

/// Tracks per-label maximum target(score, label) observations across trials (§5.4).
#[derive(Clone, Debug, Default)]
pub struct TargetArchive {
    best: BTreeMap<String, ArchiveEntry>,
}

impl TargetArchive {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn is_empty(&self) -> bool {
        self.best.is_empty()
    }

    pub fn best_entries(&self) -> &BTreeMap<String, ArchiveEntry> {
        &self.best
    }

    pub fn merge_trial_scores(
        &mut self,
        scores: &BTreeMap<String, f64>,
        tape: &PlainTape,
        trial_seed: u64,
    ) {
        for (label, &raw_score) in scores {
            let score = if raw_score == 0.0 { 0.0 } else { raw_score };
            let update = match self.best.get(label) {
                None => true,
                Some(cur) => {
                    score > cur.score
                        || (score == cur.score && tape.cmp_shortlex(&cur.tape) == Ordering::Less)
                }
            };
            if update {
                self.best.insert(
                    label.clone(),
                    ArchiveEntry {
                        score,
                        tape: tape.clone(),
                        trial_seed,
                    },
                );
            }
        }
    }

    /// Generates one mutated PlainTape + fallback PRNG for Phase 4 hill-climbing step (§5.4).
    pub fn propose_mutation(&self, master_seed: u64, step: usize) -> MutationStep {
        if self.best.is_empty() {
            return MutationStep::EmptyArchive;
        }
        let labels: Vec<&String> = self.best.keys().collect();
        let chosen_label = labels[step % labels.len()].clone();
        let base = &self.best[&chosen_label];

        let mutable_indices: Vec<usize> = base
            .tape
            .atoms
            .iter()
            .enumerate()
            .filter(|(_, a)| a.width != 1)
            .map(|(i, _)| i)
            .collect();
        if mutable_indices.is_empty() {
            return MutationStep::Skipped {
                label: chosen_label,
            };
        }

        let mut_seed = derive_subseed(master_seed, step as u64, TAG_TARGET);
        let mut mut_rng = SplitMix64::new(mut_seed);
        let pick_pos = mut_rng.below(mutable_indices.len() as u64) as usize;
        let atom_idx = mutable_indices[pick_pos];
        let a = base.tape.atoms[atom_idx];
        let mode = mut_rng.below(7);
        let new_val = match mode {
            0 => step_signed(a.value, a.width, 1),
            1 => step_signed(a.value, a.width, -1),
            2 => step_signed(a.value, a.width, 2),
            3 => step_signed(a.value, a.width, -2),
            4 => step_signed(a.value, a.width, 8),
            5 => step_signed(a.value, a.width, -8),
            _ => mut_rng.below(a.width),
        };
        let mut cand_atoms = base.tape.atoms.clone();
        cand_atoms[atom_idx] = ChoiceAtom::new(new_val, a.width, a.shrink_toward);
        MutationStep::Candidate {
            label: chosen_label,
            tape: PlainTape::new(cand_atoms, Vec::new()),
            fallback_rng: mut_rng,
            mut_seed,
        }
    }
}

fn step_signed(val: u64, width: u64, delta: i64) -> u64 {
    let max_v = if width == 0 { u64::MAX } else { width - 1 };
    if delta >= 0 {
        val.saturating_add(delta as u64).min(max_v)
    } else {
        val.saturating_sub(delta.unsigned_abs())
    }
}

//! 6-pass PlainTape shrinker (§6.2–§6.4).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};

use crate::failure_db::FailureOrigin;
use crate::shrink::common::{
    delete_candidate_matches, delete_elems_candidate, digest_atoms, direct_collection_elems,
    halving_chunks, minimize_single_atom, AtomSlot, SigDigest, DIGEST_INIT,
};
use crate::shrink::{
    CandidateOutcome, HarvestedBug, RunCandidate, ShrinkConfig, ShrinkResult, MAX_SECONDARY_BUGS,
};
use crate::tape::{ChoiceAtom, PlainTape, Span, SpanKind};

#[cfg(test)]
mod tests;

fn atoms_digest(atoms: &[ChoiceAtom]) -> SigDigest {
    let mut digest = DIGEST_INIT;
    digest_atoms(&mut digest, atoms);
    digest
}

pub(crate) struct PlainSession<'a, T, F> {
    pub best_tape: PlainTape,
    pub best_value: T,
    pub target_origin: &'a FailureOrigin,
    pub cfg: ShrinkConfig,
    pub run_candidate: F,
    pub seen: HashSet<SigDigest>,
    pub trials: usize,
    pub duplicates: usize,
    pub stalls: usize,
    pub accepted_in_sweep: bool,
    pub secondary: BTreeMap<FailureOrigin, HarvestedBug<PlainTape, T>>,
}

impl<T, F: RunCandidate<T>> PlainSession<'_, T, F> {
    #[inline]
    pub fn budget_ok(&self) -> bool {
        self.trials < self.cfg.max_trials
            && self.stalls < self.cfg.max_stalls
            && self.duplicates < self.cfg.duplicate_budget()
    }

    pub async fn try_atoms(&mut self, cand_atoms: Vec<ChoiceAtom>) -> bool {
        if !self.budget_ok() {
            return false;
        }
        // Duplicates charge the duplicate budget (§6.3), not trials or stalls.
        // This bounds the work of building and digesting candidates that never run.
        if !self.seen.insert(atoms_digest(&cand_atoms)) {
            self.duplicates += 1;
            return false;
        }
        self.trials += 1;
        match self
            .run_candidate
            .run(&PlainTape::new(cand_atoms, Vec::new()))
            .await
        {
            CandidateOutcome::NonFailing { effective_tape } => {
                self.seen.insert(atoms_digest(&effective_tape.atoms));
                self.stalls += 1;
                false
            }
            CandidateOutcome::Failed {
                origin,
                effective_tape,
                value,
            } => {
                self.seen.insert(atoms_digest(&effective_tape.atoms));
                if &origin != self.target_origin {
                    self.stalls += 1;
                    if self.secondary.len() < MAX_SECONDARY_BUGS
                        || self.secondary.contains_key(&origin)
                    {
                        let replace = self
                            .secondary
                            .get(&origin)
                            .is_none_or(|b| effective_tape.cmp_shortlex(&b.tape) == Ordering::Less);
                        if replace {
                            self.secondary.insert(
                                origin.clone(),
                                HarvestedBug {
                                    origin,
                                    tape: effective_tape,
                                    value,
                                },
                            );
                        }
                    }
                    return false;
                }
                if effective_tape.cmp_shortlex(&self.best_tape) == Ordering::Less {
                    self.best_tape = effective_tape;
                    self.best_value = value;
                    self.stalls = 0;
                    self.accepted_in_sweep = true;
                    true
                } else {
                    self.stalls += 1;
                    false
                }
            }
        }
    }

    async fn pass_zero_spans(&mut self) {
        let mut idx = 0;
        while idx < self.best_tape.spans.len() && self.budget_ok() {
            let s = self.best_tape.spans[idx];
            if s.kind != SpanKind::Elem {
                let (st, en) = (s.start as usize, s.end as usize);
                if self.best_tape.atoms[st..en].iter().any(|a| a.rank() > 0) {
                    let mut cand = self.best_tape.atoms.clone();
                    for a in &mut cand[st..en] {
                        *a = a.with_rank(0);
                    }
                    if self.try_atoms(cand).await {
                        idx = 0;
                        continue;
                    }
                }
            }
            idx += 1;
        }
    }

    async fn pass_delete_collection_elems(&mut self, mandatory: bool) {
        let mut col_changed = true;
        while col_changed && self.budget_ok() {
            col_changed = false;
            for (col, mut elems) in direct_collection_elems(&self.best_tape.spans) {
                // A mandatory element starts with a width-1 slot marker; an empty
                // element has no atom of its own. The late pass only revisits
                // collections that have a mandatory one.
                let atoms = &self.best_tape.atoms;
                let optional = |e: &Span| {
                    e.start >= e.end || atoms.get(e.start as usize).is_none_or(|a| a.width != 1)
                };
                if !mandatory {
                    elems.retain(optional);
                } else if elems.iter().all(optional) {
                    continue;
                }
                for chunk in halving_chunks(elems.len()) {
                    let mut i_plus = elems.len() + 1 - chunk;
                    // The deleted atom interval of the previous position in
                    // this scan. Positions whose candidate repeats the
                    // previous position's candidate (identical elements)
                    // are skipped before construction; the tape does not
                    // change during the scan unless a candidate is
                    // accepted, which breaks out of it.
                    let mut prev_del: Option<(usize, usize)> = None;
                    while i_plus >= 1 && self.budget_ok() {
                        let i = i_plus - 1;
                        let cur_del = (elems[i].start as usize, elems[i + chunk - 1].end as usize);
                        if prev_del.is_some_and(|prev| {
                            delete_candidate_matches(&self.best_tape.atoms, prev, cur_del)
                        }) {
                            prev_del = Some(cur_del);
                            i_plus -= 1;
                            continue;
                        }
                        prev_del = Some(cur_del);
                        let cand =
                            delete_elems_candidate(&self.best_tape.atoms, &col, &elems, i, chunk);
                        if self.try_atoms(cand).await {
                            col_changed = true;
                            break;
                        }
                        i_plus -= 1;
                    }
                    if col_changed {
                        break;
                    }
                }
                if col_changed {
                    break;
                }
            }
        }
    }

    async fn pass_minimize_atoms(&mut self) {
        let mut a_idx = 0;
        while a_idx < self.best_tape.atoms.len() && self.budget_ok() {
            minimize_single_atom(&mut PlainAtom {
                sess: self,
                idx: a_idx,
            })
            .await;
            a_idx += 1;
        }
    }

    async fn pass_swap_adjacent_elems(&mut self) {
        for (_, elems) in direct_collection_elems(&self.best_tape.spans) {
            for i in 0..elems.len().saturating_sub(1) {
                if !self.budget_ok() {
                    break;
                }
                let (e1, e2) = (elems[i], elems[i + 1]);
                let (s1_st, s1_en, s2_en) = (e1.start as usize, e1.end as usize, e2.end as usize);
                if e1.end == e2.start && s2_en <= self.best_tape.atoms.len() {
                    let s1 = &self.best_tape.atoms[s1_st..s1_en];
                    let s2 = &self.best_tape.atoms[s1_en..s2_en];
                    let ord = s2.len().cmp(&s1.len()).then_with(|| {
                        s2.iter()
                            .map(ChoiceAtom::rank)
                            .cmp(s1.iter().map(ChoiceAtom::rank))
                    });
                    if ord == Ordering::Less {
                        let mut cand = Vec::with_capacity(self.best_tape.atoms.len());
                        cand.extend_from_slice(&self.best_tape.atoms[..s1_st]);
                        cand.extend_from_slice(s2);
                        cand.extend_from_slice(s1);
                        cand.extend_from_slice(&self.best_tape.atoms[s2_en..]);
                        if self.try_atoms(cand).await {
                            break;
                        }
                    }
                }
            }
        }
    }
}

/// The best tape's atom at `idx`.
struct PlainAtom<'s, 'a, T, F> {
    sess: &'s mut PlainSession<'a, T, F>,
    idx: usize,
}

impl<T, F: RunCandidate<T>> AtomSlot for PlainAtom<'_, '_, T, F> {
    fn atom(&self) -> Option<ChoiceAtom> {
        self.sess.best_tape.atoms.get(self.idx).copied()
    }

    async fn try_value(&mut self, value: u64) -> bool {
        let Some(&cur) = self.sess.best_tape.atoms.get(self.idx) else {
            return false;
        };
        let mut cand = self.sess.best_tape.atoms.clone();
        cand[self.idx] = ChoiceAtom::new(value, cur.width, cur.shrink_toward);
        self.sess.try_atoms(cand).await
    }

    fn budget_ok(&self) -> bool {
        self.sess.budget_ok()
    }
}

/// Runs the 6-pass shrinker for `target_origin`, awaiting each candidate (§6.2).
pub async fn shrink_plain_async<T, F>(
    initial_tape: PlainTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    run_candidate: F,
) -> ShrinkResult<PlainTape, T>
where
    F: RunCandidate<T>,
{
    let seen = HashSet::from([atoms_digest(&initial_tape.atoms)]);
    let mut session = PlainSession {
        best_tape: initial_tape,
        best_value: initial_value,
        target_origin,
        cfg,
        run_candidate,
        seen,
        trials: 0,
        duplicates: 0,
        stalls: 0,
        accepted_in_sweep: false,
        secondary: BTreeMap::new(),
    };
    while session.budget_ok() {
        session.accepted_in_sweep = false;
        session.pass_zero_spans().await;
        session.pass_delete_collection_elems(false).await;
        session.pass_minimize_atoms().await;
        session.pass_swap_adjacent_elems().await;
        session.pass_redistribute_pairs().await;
        // Mandatory elements last: most of these deletions only shift values,
        // and a long collection would spend the stall budget on them.
        session.pass_delete_collection_elems(true).await;
        if !session.accepted_in_sweep {
            break;
        }
    }
    ShrinkResult {
        best_tape: session.best_tape,
        best_value: session.best_value,
        trials: session.trials,
        duplicates: session.duplicates,
        secondary: session.secondary,
    }
}

pub fn run_shrink_plain<T, F>(
    initial_tape: PlainTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    run_candidate: F,
) -> ShrinkResult<PlainTape, T>
where
    F: FnMut(&PlainTape) -> CandidateOutcome<PlainTape, T>,
{
    // The candidates run synchronously, so the passes never wait: one poll finishes them.
    super::ready(shrink_plain_async(
        initial_tape,
        initial_value,
        target_origin,
        cfg,
        super::Answered(run_candidate),
    ))
}

//! 6-pass StatefulTape shrinker (§6.1–§6.4).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};

use crate::tape::{
    EndingMode, StatefulHeader, StatefulTape, StepFrame, StepPhase, StreamDecisions,
};
use tear_pbt_core::shrink::common::{
    delete_elems_candidate, direct_collection_elems, halving_chunks, minimize_single_atom, AtomSlot,
};
use tear_pbt_core::shrink::plain_pairs::{
    redistribute_pairs_on_tape, swap_collection_elems_on_tape, TapeSlot,
};
use tear_pbt_core::shrink::{
    CandidateOutcome, HarvestedBug, ShrinkConfig, ShrinkResult, MAX_SECONDARY_BUGS,
};
use tear_pbt_core::{ChoiceAtom, FailureOrigin, PlainTape, SpanKind};

/// A candidate's identity: every step's choices and its schedule deviations, so steps that
/// differ only in how their tasks were scheduled aren't taken for one already tried.
#[derive(Clone, PartialEq, Eq, Hash)]
struct StatefulSig {
    header: StatefulHeader,
    steps: Vec<StepSig>,
}

type StepSig = (
    StepPhase,
    ChoiceAtom,
    Vec<ChoiceAtom>,
    Vec<ChoiceAtom>,
    Vec<StreamDecisions>,
);

fn sig_of(t: &StatefulTape) -> StatefulSig {
    StatefulSig {
        header: t.header,
        steps: t
            .steps
            .iter()
            .map(|s| {
                (
                    s.phase,
                    s.action_choice,
                    s.args_tape.atoms.clone(),
                    s.sched_tape.clone(),
                    s.streams.clone(),
                )
            })
            .collect(),
    }
}

struct StatefulSession<'a, T, R> {
    best_tape: StatefulTape,
    best_value: T,
    target_origin: &'a FailureOrigin,
    cfg: ShrinkConfig,
    run: R,
    seen: HashSet<StatefulSig>,
    trials: usize,
    stalls: usize,
    accepted_in_sweep: bool,
    secondary: BTreeMap<FailureOrigin, HarvestedBug<StatefulTape, T>>,
}

impl<T, R> StatefulSession<'_, T, R>
where
    R: AsyncFnMut(&StatefulTape) -> CandidateOutcome<StatefulTape, T>,
{
    #[inline]
    fn budget_ok(&self) -> bool {
        self.trials < self.cfg.max_trials && self.stalls < self.cfg.max_stalls
    }

    async fn try_tape(&mut self, cand: StatefulTape) -> bool {
        if !self.budget_ok() || !self.seen.insert(sig_of(&cand)) {
            return false;
        }
        self.trials += 1;
        match (self.run)(&cand).await {
            CandidateOutcome::NonFailing { effective_tape } => {
                self.seen.insert(sig_of(&effective_tape));
                self.stalls += 1;
                false
            }
            CandidateOutcome::Failed {
                origin,
                effective_tape,
                value,
            } => {
                self.seen.insert(sig_of(&effective_tape));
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

    async fn pass_normalize_header(&mut self) {
        if self.best_tape.header.ending_mode == EndingMode::HealAndDrain {
            let fuzz_only = self
                .best_tape
                .steps
                .iter()
                .filter(|s| s.phase == StepPhase::Fuzz)
                .cloned()
                .collect();
            self.try_tape(StatefulTape {
                header: StatefulHeader {
                    ending_mode: EndingMode::StopDead,
                    ..self.best_tape.header
                },
                steps: fuzz_only,
            })
            .await;
        } else if self.best_tape.steps.len() >= 2 {
            let steps = self.best_tape.steps[..self.best_tape.steps.len() - 1].to_vec();
            self.try_tape(StatefulTape {
                header: StatefulHeader {
                    ending_mode: EndingMode::HealAndDrain,
                    ..self.best_tape.header
                },
                steps,
            })
            .await;
        }
        if self.best_tape.header.fault_budget > 0 {
            let c0 = StatefulTape {
                header: StatefulHeader {
                    fault_budget: 0,
                    ..self.best_tape.header
                },
                steps: self.best_tape.steps.clone(),
            };
            if !self.try_tape(c0).await && self.best_tape.header.fault_budget > 1 {
                let (mut lo, mut hi) = (1u32, self.best_tape.header.fault_budget);
                while lo < hi && self.budget_ok() {
                    let mid = lo + (hi - lo) / 2;
                    let cm = StatefulTape {
                        header: StatefulHeader {
                            fault_budget: mid,
                            ..self.best_tape.header
                        },
                        steps: self.best_tape.steps.clone(),
                    };
                    if self.try_tape(cm).await {
                        hi = self.best_tape.header.fault_budget;
                    } else {
                        lo = mid + 1;
                    }
                }
            }
        }
        if self.best_tape.header.swarm_mask != u64::MAX {
            self.try_tape(StatefulTape {
                header: StatefulHeader {
                    swarm_mask: u64::MAX,
                    ..self.best_tape.header
                },
                steps: self.best_tape.steps.clone(),
            })
            .await;
        }
    }

    async fn pass_delete_step_chunks(&mut self) {
        for chunk in halving_chunks(self.best_tape.steps.len()) {
            let mut start_plus = self.best_tape.steps.len().saturating_sub(chunk) + 1;
            while start_plus >= 1 && self.budget_ok() {
                let start = start_plus - 1;
                if start + chunk <= self.best_tape.steps.len() {
                    let is_suffix = start + chunk == self.best_tape.steps.len();
                    let mut sub = Vec::with_capacity(self.best_tape.steps.len() - chunk);
                    sub.extend_from_slice(&self.best_tape.steps[..start]);
                    sub.extend_from_slice(&self.best_tape.steps[start + chunk..]);
                    if self
                        .try_tape(StatefulTape {
                            header: self.best_tape.header,
                            steps: sub.clone(),
                        })
                        .await
                    {
                        start_plus =
                            start.min(self.best_tape.steps.len().saturating_sub(chunk)) + 1;
                        continue;
                    }
                    if is_suffix
                        && self.best_tape.header.ending_mode == EndingMode::StopDead
                        && self
                            .try_tape(StatefulTape {
                                header: StatefulHeader {
                                    ending_mode: EndingMode::HealAndDrain,
                                    ..self.best_tape.header
                                },
                                steps: sub,
                            })
                            .await
                    {
                        start_plus =
                            start.min(self.best_tape.steps.len().saturating_sub(chunk)) + 1;
                        continue;
                    }
                }
                start_plus -= 1;
            }
        }
    }

    async fn pass_step_args_and_atoms(&mut self) {
        let mut s_idx = 0;
        while s_idx < self.best_tape.steps.len() && self.budget_ok() {
            let spans = self.best_tape.steps[s_idx].args_tape.spans.clone();
            for sp in &spans {
                if sp.kind != SpanKind::Elem {
                    let (st, en) = (sp.start as usize, sp.end as usize);
                    if self.best_tape.steps[s_idx].args_tape.atoms[st..en]
                        .iter()
                        .any(|a| a.rank() > 0)
                    {
                        let mut cand = self.best_tape.clone();
                        for a in &mut cand.steps[s_idx].args_tape.atoms[st..en] {
                            *a = a.with_rank(0);
                        }
                        if self.try_tape(cand).await {
                            break;
                        }
                    }
                }
            }
            if s_idx < self.best_tape.steps.len() {
                let spans2 = self.best_tape.steps[s_idx].args_tape.spans.clone();
                for (col, elems) in direct_collection_elems(&spans2) {
                    let mut changed = false;
                    for chunk in halving_chunks(elems.len()) {
                        let mut i_plus = elems.len() + 1 - chunk;
                        while i_plus >= 1 && self.budget_ok() && s_idx < self.best_tape.steps.len()
                        {
                            let i = i_plus - 1;
                            let mut cand = self.best_tape.clone();
                            cand.steps[s_idx].args_tape.atoms = delete_elems_candidate(
                                &self.best_tape.steps[s_idx].args_tape.atoms,
                                &col,
                                &elems,
                                i,
                                chunk,
                            );
                            cand.steps[s_idx].args_tape.spans.clear();
                            if self.try_tape(cand).await {
                                changed = true;
                                break;
                            }
                            i_plus -= 1;
                        }
                        if changed {
                            break;
                        }
                    }
                    if changed {
                        break;
                    }
                }
            }
            s_idx += 1;
        }
        let mut s_idx = 0;
        while s_idx < self.best_tape.steps.len() && self.budget_ok() {
            minimize_single_atom(&mut StepAtom {
                sess: self,
                step: s_idx,
                at: AtomAt::Action,
            })
            .await;
            let mut a_i = 0;
            while s_idx < self.best_tape.steps.len()
                && a_i < self.best_tape.steps[s_idx].args_tape.atoms.len()
                && self.budget_ok()
            {
                minimize_single_atom(&mut StepAtom {
                    sess: self,
                    step: s_idx,
                    at: AtomAt::Arg(a_i),
                })
                .await;
                a_i += 1;
            }
            let mut sc_i = 0;
            while s_idx < self.best_tape.steps.len()
                && sc_i < self.best_tape.steps[s_idx].sched_tape.len()
                && self.budget_ok()
            {
                minimize_single_atom(&mut StepAtom {
                    sess: self,
                    step: s_idx,
                    at: AtomAt::Sched(sc_i),
                })
                .await;
                sc_i += 1;
            }
            s_idx += 1;
        }
    }

    async fn pass_swap_adjacent_steps(&mut self) {
        for i in 0..self.best_tape.steps.len().saturating_sub(1) {
            if !self.budget_ok() || i + 1 >= self.best_tape.steps.len() {
                break;
            }
            let (f1, f2) = (&self.best_tape.steps[i], &self.best_tape.steps[i + 1]);
            if f1.phase == f2.phase && f2.cmp_step_key(f1) == Ordering::Less {
                let mut cand = self.best_tape.clone();
                cand.steps.swap(i, i + 1);
                self.try_tape(cand).await;
            }
        }

        // Pass 5.2: SwapAndSortAdjacent collection elements inside each step's args_tape (D17)
        let mut s_idx = 0;
        while s_idx < self.best_tape.steps.len() && self.budget_ok() {
            swap_collection_elems_on_tape(&mut StepArgs {
                sess: self,
                step: s_idx,
            })
            .await;
            s_idx += 1;
        }

        // Pass 6: RedistributeIntPairs inside each step's args_tape (D17)
        let mut s_idx = 0;
        while s_idx < self.best_tape.steps.len() && self.budget_ok() {
            redistribute_pairs_on_tape(&mut StepArgs {
                sess: self,
                step: s_idx,
            })
            .await;
            s_idx += 1;
        }
    }
}

/// Where a step's atom is: its action choice, or an atom of its args or schedule tape.
#[derive(Clone, Copy)]
enum AtomAt {
    Action,
    Arg(usize),
    Sched(usize),
}

impl AtomAt {
    fn get(self, step: &StepFrame) -> Option<&ChoiceAtom> {
        match self {
            AtomAt::Action => Some(&step.action_choice),
            AtomAt::Arg(i) => step.args_tape.atoms.get(i),
            AtomAt::Sched(i) => step.sched_tape.get(i),
        }
    }

    fn get_mut(self, step: &mut StepFrame) -> &mut ChoiceAtom {
        match self {
            AtomAt::Action => &mut step.action_choice,
            AtomAt::Arg(i) => &mut step.args_tape.atoms[i],
            AtomAt::Sched(i) => &mut step.sched_tape[i],
        }
    }
}

/// The best tape's atom `at` in step `step`.
struct StepAtom<'s, 'a, T, R> {
    sess: &'s mut StatefulSession<'a, T, R>,
    step: usize,
    at: AtomAt,
}

impl<T, R> AtomSlot for StepAtom<'_, '_, T, R>
where
    R: AsyncFnMut(&StatefulTape) -> CandidateOutcome<StatefulTape, T>,
{
    fn atom(&self) -> Option<ChoiceAtom> {
        self.at
            .get(self.sess.best_tape.steps.get(self.step)?)
            .copied()
    }

    async fn try_value(&mut self, value: u64) -> bool {
        let Some(cur) = self.atom() else {
            return false;
        };
        let mut cand = self.sess.best_tape.clone();
        *self.at.get_mut(&mut cand.steps[self.step]) =
            ChoiceAtom::new(value, cur.width, cur.shrink_toward);
        self.sess.try_tape(cand).await
    }

    fn budget_ok(&self) -> bool {
        self.sess.budget_ok()
    }
}

/// The best tape's args tape in step `step`.
struct StepArgs<'s, 'a, T, R> {
    sess: &'s mut StatefulSession<'a, T, R>,
    step: usize,
}

impl<T, R> TapeSlot for StepArgs<'_, '_, T, R>
where
    R: AsyncFnMut(&StatefulTape) -> CandidateOutcome<StatefulTape, T>,
{
    fn tape(&self) -> Option<&PlainTape> {
        self.sess
            .best_tape
            .steps
            .get(self.step)
            .map(|s| &s.args_tape)
    }

    async fn try_atoms(&mut self, atoms: Vec<ChoiceAtom>) -> bool {
        if self.step >= self.sess.best_tape.steps.len() {
            return false;
        }
        let mut cand = self.sess.best_tape.clone();
        cand.steps[self.step].args_tape.atoms = atoms;
        cand.steps[self.step].args_tape.spans.clear();
        self.sess.try_tape(cand).await
    }

    fn budget_ok(&self) -> bool {
        self.sess.budget_ok()
    }
}

/// The 6-pass search, running each candidate with `run`.
pub async fn search<T>(
    initial_tape: StatefulTape,
    initial_value: T,
    target_origin: &FailureOrigin,
    cfg: ShrinkConfig,
    run: impl AsyncFnMut(&StatefulTape) -> CandidateOutcome<StatefulTape, T>,
) -> ShrinkResult<StatefulTape, T> {
    let mut seen = HashSet::new();
    seen.insert(sig_of(&initial_tape));
    let mut session = StatefulSession {
        best_tape: initial_tape,
        best_value: initial_value,
        target_origin,
        cfg,
        run,
        seen,
        trials: 0,
        stalls: 0,
        accepted_in_sweep: false,
        secondary: BTreeMap::new(),
    };
    while session.budget_ok() {
        session.accepted_in_sweep = false;
        session.pass_normalize_header().await;
        session.pass_delete_step_chunks().await;
        session.pass_step_args_and_atoms().await;
        session.pass_swap_adjacent_steps().await;
        if !session.accepted_in_sweep {
            break;
        }
    }
    ShrinkResult {
        best_tape: session.best_tape,
        best_value: session.best_value,
        trials: session.trials,
        secondary: session.secondary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::shrink::shrink_stateful;
    use tear_pbt_core::Span;

    #[test]
    fn shrinking_collection_args_never_produces_out_of_bounds_spans() {
        let atoms = vec![
            ChoiceAtom::new(1, 2, 0),
            ChoiceAtom::new(2, 10, 0),
            ChoiceAtom::new(1, 2, 0),
            ChoiceAtom::new(3, 10, 0),
            ChoiceAtom::new(0, 2, 0),
        ];
        let spans = vec![
            Span {
                kind: SpanKind::Collection,
                start: 0,
                end: 5,
            },
            Span {
                kind: SpanKind::Elem,
                start: 0,
                end: 2,
            },
            Span {
                kind: SpanKind::Elem,
                start: 2,
                end: 4,
            },
        ];
        let initial = StatefulTape {
            header: StatefulHeader {
                ending_mode: EndingMode::StopDead,
                fault_budget: 0,
                swarm_mask: 0,
            },
            steps: vec![StepFrame {
                phase: StepPhase::Fuzz,
                action_choice: ChoiceAtom::new(0, 2, 0),
                args_tape: PlainTape::new(atoms, spans),
                sched_tape: Vec::new(),
                streams: Vec::new(),
            }],
        };
        let origin = FailureOrigin::new("prop", "assert", "fail");
        let res = shrink_stateful(initial, (), &origin, ShrinkConfig::default(), |cand| {
            assert!(
                cand.validate().is_ok(),
                "invalid StatefulTape candidate: {:?}",
                cand.validate()
            );
            if !cand.steps.is_empty() && cand.steps[0].args_tape.atoms.len() >= 3 {
                CandidateOutcome::Failed {
                    origin: origin.clone(),
                    effective_tape: cand.clone(),
                    value: (),
                }
            } else {
                CandidateOutcome::NonFailing {
                    effective_tape: cand.clone(),
                }
            }
        });
        assert!(res.best_tape.validate().is_ok());
        assert_eq!(res.best_tape.steps[0].args_tape.atoms.len(), 3);
    }
}

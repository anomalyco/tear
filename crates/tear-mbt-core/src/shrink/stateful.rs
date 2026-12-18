//! 6-pass StatefulTape shrinker (§6.1–§6.4).

use std::cmp::Ordering;
use std::collections::{BTreeMap, HashSet};

use crate::tape::{EndingMode, StatefulHeader, StatefulTape, StepFrame, StepPhase};
use tear_pbt_core::shrink::common::{
    delete_candidate_matches, delete_elems_candidate, direct_collection_elems, halving_chunks,
    minimize_single_atom, AtomSlot,
};
use tear_pbt_core::shrink::plain_pairs::{
    redistribute_pairs_on_tape, swap_collection_elems_on_tape, TapeSlot,
};
use tear_pbt_core::shrink::{
    CandidateOutcome, HarvestedBug, ShrinkConfig, ShrinkResult, MAX_SECONDARY_BUGS,
};
use tear_pbt_core::{ChoiceAtom, FailureOrigin, PlainTape, SpanKind};

/// A candidate's identity digest: every step's choices and its schedule deviations, so steps
/// that differ only in how their tasks were scheduled aren't taken for one already tried.
///
/// The digest is two independent 64-bit mixes streamed over the tape by
/// reference. The previous form cloned every step's atoms, schedule tape
/// and streams into a signature vector per candidate, so each duplicate
/// proposal cost a second full copy of the tape on top of the candidate
/// the pass had already built, and the seen set held a full copy per
/// candidate run. Two mixes make an accidental collision negligible
/// (128 bits of digest); lengths are fed at every level so atoms cannot
/// shift between fields undetected. Spans are excluded, as they were from
/// the signature this replaces.
type SigDigest = (u64, u64);

fn digest_feed(digest: &mut SigDigest, value: u64) {
    digest.0 = (digest.0.rotate_left(5) ^ value).wrapping_mul(0x517c_c1b7_2722_0a95);
    let mut z = digest.1 ^ value.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    digest.1 = z ^ (z >> 31);
}

fn digest_atom(digest: &mut SigDigest, atom: &ChoiceAtom) {
    digest_feed(digest, atom.value);
    digest_feed(digest, atom.width);
    digest_feed(digest, atom.shrink_toward);
}

fn digest_atoms(digest: &mut SigDigest, atoms: &[ChoiceAtom]) {
    digest_feed(digest, atoms.len() as u64);
    for atom in atoms {
        digest_atom(digest, atom);
    }
}

/// Step-deletion chunk sizes: the halving sizes, plus 2 where halving skips it (runs of 6-7,
/// 12-15, 24-31, 48-63 steps, ...), so a pair of steps that only fail together, such as a
/// subscribe and its unsubscribe, can be deleted in one candidate.
fn step_chunks(len: usize) -> Vec<usize> {
    let mut chunks = halving_chunks(len);
    if len >= 4 && !chunks.contains(&2) {
        // Halving always ends in 1, so 2 goes just before it and the sizes stay descending.
        chunks.insert(chunks.len() - 1, 2);
    }
    chunks
}

fn digest_bytes(digest: &mut SigDigest, bytes: &[u8]) {
    digest_feed(digest, bytes.len() as u64);
    for chunk in bytes.chunks(8) {
        let mut word = [0u8; 8];
        word[..chunk.len()].copy_from_slice(chunk);
        digest_feed(digest, u64::from_le_bytes(word));
    }
}

fn sig_digest(t: &StatefulTape) -> SigDigest {
    let mut digest: SigDigest = (0xcbf2_9ce4_8422_2325, 0x8422_2325_cbf2_9ce4);
    digest_feed(&mut digest, t.header.ending_mode as u64);
    digest_feed(&mut digest, u64::from(t.header.fault_budget));
    digest_feed(&mut digest, t.header.swarm_mask);
    digest_feed(&mut digest, t.steps.len() as u64);
    for step in &t.steps {
        digest_feed(&mut digest, step.phase as u64);
        digest_atom(&mut digest, &step.action_choice);
        digest_atoms(&mut digest, &step.args_tape.atoms);
        digest_atoms(&mut digest, &step.sched_tape);
        digest_feed(&mut digest, step.streams.len() as u64);
        for stream in &step.streams {
            digest_bytes(&mut digest, stream.stream.as_bytes());
            digest_feed(&mut digest, stream.decisions.len() as u64);
            for decision in &stream.decisions {
                digest_feed(&mut digest, u64::from(decision.at));
                digest_feed(&mut digest, u64::from(decision.pick));
                digest_feed(&mut digest, decision.nth.map_or(u64::MAX, u64::from));
                digest_feed(
                    &mut digest,
                    decision
                        .among
                        .as_ref()
                        .map_or(u64::MAX, |among| among.len() as u64),
                );
                if let Some(among) = &decision.among {
                    for name in among {
                        digest_bytes(&mut digest, name.as_bytes());
                    }
                }
            }
        }
    }
    digest
}

struct StatefulSession<'a, T, R> {
    best_tape: StatefulTape,
    best_value: T,
    target_origin: &'a FailureOrigin,
    cfg: ShrinkConfig,
    run: R,
    seen: HashSet<SigDigest>,
    trials: usize,
    duplicates: usize,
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
        self.trials < self.cfg.max_trials
            && self.stalls < self.cfg.max_stalls
            && self.duplicates < self.cfg.duplicate_budget()
    }

    async fn try_tape(&mut self, cand: StatefulTape) -> bool {
        if !self.budget_ok() {
            return false;
        }
        // Digest the candidate by reference, so a duplicate costs one
        // streaming pass over the tape already built and no clone of it.
        // Duplicates charge the duplicate budget, as in the plain
        // shrinker: neither trials nor stalls, but enough to stop the
        // pass loops from constructing candidates without bound.
        let digest = sig_digest(&cand);
        if self.seen.contains(&digest) {
            self.duplicates += 1;
            return false;
        }
        self.seen.insert(digest);
        self.trials += 1;
        match (self.run)(&cand).await {
            CandidateOutcome::NonFailing { effective_tape } => {
                self.seen.insert(sig_digest(&effective_tape));
                self.stalls += 1;
                false
            }
            CandidateOutcome::Failed {
                origin,
                effective_tape,
                value,
            } => {
                self.seen.insert(sig_digest(&effective_tape));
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
        for chunk in step_chunks(self.best_tape.steps.len()) {
            let mut start_plus = self.best_tape.steps.len().saturating_sub(chunk) + 1;
            // Deleted step interval of the previous position in this scan,
            // as in the plain delete pass: a position whose candidate
            // repeats the previous one (identical steps) is skipped before
            // its steps are cloned. The suffix position that also tries
            // the HealAndDrain header is always the first position
            // scanned, so it is never skipped here. An accepted candidate
            // replaces the best tape, so the tracked interval resets.
            let mut prev_del: Option<(usize, usize)> = None;
            while start_plus >= 1 && self.budget_ok() {
                let start = start_plus - 1;
                if start + chunk <= self.best_tape.steps.len() {
                    let cur_del = (start, start + chunk);
                    if prev_del.is_some_and(|prev| {
                        delete_candidate_matches(&self.best_tape.steps, prev, cur_del)
                    }) {
                        prev_del = Some(cur_del);
                        start_plus -= 1;
                        continue;
                    }
                    prev_del = Some(cur_del);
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
                        prev_del = None;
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
                        prev_del = None;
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
                let groups = direct_collection_elems(&self.best_tape.steps[s_idx].args_tape.spans);
                for (col, elems) in groups {
                    let mut changed = false;
                    for chunk in halving_chunks(elems.len()) {
                        let mut i_plus = elems.len() + 1 - chunk;
                        // Previous delete position in this scan, as in the
                        // plain delete pass: skip positions whose args
                        // candidate repeats it before cloning the tape.
                        let mut prev_del: Option<(usize, usize)> = None;
                        while i_plus >= 1 && self.budget_ok() && s_idx < self.best_tape.steps.len()
                        {
                            let i = i_plus - 1;
                            let cur_del =
                                (elems[i].start as usize, elems[i + chunk - 1].end as usize);
                            if prev_del.is_some_and(|prev| {
                                delete_candidate_matches(
                                    &self.best_tape.steps[s_idx].args_tape.atoms,
                                    prev,
                                    cur_del,
                                )
                            }) {
                                prev_del = Some(cur_del);
                                i_plus -= 1;
                                continue;
                            }
                            prev_del = Some(cur_del);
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
    seen.insert(sig_digest(&initial_tape));
    let mut session = StatefulSession {
        best_tape: initial_tape,
        best_value: initial_value,
        target_origin,
        cfg,
        run,
        seen,
        trials: 0,
        duplicates: 0,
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
        duplicates: session.duplicates,
        secondary: session.secondary,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::schedule::ReplayDecision;
    use crate::shrink::shrink_stateful;
    use crate::tape::StreamDecisions;
    use tear_pbt_core::{gen, shrink::ready, ChoiceSource, Span};

    #[test]
    fn sig_digest_distinguishes_missing_nth_from_zero() {
        let tape_with_nth = |nth: Option<u32>| StatefulTape {
            header: StatefulHeader::default(),
            steps: vec![StepFrame {
                phase: StepPhase::Fuzz,
                action_choice: ChoiceAtom::new(0, 2, 0),
                args_tape: PlainTape::new(Vec::new(), Vec::new()),
                sched_tape: Vec::new(),
                streams: vec![StreamDecisions {
                    stream: "runtime:app".to_owned(),
                    decisions: vec![ReplayDecision {
                        at: 1,
                        pick: 1,
                        among: None,
                        nth,
                    }],
                }],
            }],
        };
        assert_ne!(
            sig_digest(&tape_with_nth(None)),
            sig_digest(&tape_with_nth(Some(0)))
        );
    }

    #[test]
    fn step_chunks_add_two_only_where_halving_skips_it() {
        for len in 0..=130 {
            let halving = halving_chunks(len);
            let chunks = step_chunks(len);
            let added: Vec<usize> = chunks
                .iter()
                .copied()
                .filter(|c| !halving.contains(c))
                .collect();
            let want_added = if len >= 4 && !halving.contains(&2) {
                vec![2]
            } else {
                vec![]
            };
            assert_eq!(added, want_added, "len {len}: {chunks:?}");
            assert_eq!(chunks.len(), halving.len() + added.len(), "len {len}");
            assert!(
                chunks.windows(2).all(|w| w[0] > w[1]),
                "len {len}: sizes must stay descending: {chunks:?}"
            );
        }
    }

    #[test]
    fn collection_deletion_uses_each_steps_replayed_spans() {
        let inner = gen::vec(gen::u8_range(0..=9), 0..=2);
        let generators = [gen::vec(inner.clone(), 1..=1), gen::vec(inner, 2..=2)];
        let slot = ChoiceAtom::new(0, 1, 0);
        let stop = ChoiceAtom::new(0, 2, 0);
        let more = ChoiceAtom::new(1, 2, 0);
        let five = ChoiceAtom::new(5, 10, 0);
        let six = ChoiceAtom::new(6, 10, 0);
        let replay = |step: usize, tape: PlainTape| {
            let mut src = ChoiceSource::replaying(tape);
            generators[step].draw_arg(&mut src).unwrap();
            src.finish()
        };
        let initial = StatefulTape {
            header: StatefulHeader {
                ending_mode: EndingMode::StopDead,
                fault_budget: 0,
                swarm_mask: u64::MAX,
            },
            steps: [
                vec![slot, more, five, more, six],
                vec![slot, more, five, stop, slot, stop],
            ]
            .into_iter()
            .enumerate()
            .map(|(step, atoms)| StepFrame {
                phase: StepPhase::Fuzz,
                action_choice: slot,
                args_tape: replay(step, PlainTape::new(atoms, Vec::new())),
                sched_tape: Vec::new(),
                streams: Vec::new(),
            })
            .collect(),
        };
        let origin = FailureOrigin::new("prop", "assert", "fail");
        let mut tried = Vec::new();
        let mut session = StatefulSession {
            seen: HashSet::from([sig_digest(&initial)]),
            best_tape: initial,
            best_value: (),
            target_origin: &origin,
            cfg: ShrinkConfig::default(),
            run: async |candidate: &StatefulTape| {
                candidate.validate().unwrap();
                let mut effective_tape = candidate.clone();
                tried.push([
                    candidate.steps[0].args_tape.atoms.clone(),
                    candidate.steps[1].args_tape.atoms.clone(),
                ]);
                for (i, step) in effective_tape.steps.iter_mut().enumerate() {
                    step.args_tape = replay(i, std::mem::take(&mut step.args_tape));
                }
                CandidateOutcome::Failed {
                    origin: origin.clone(),
                    effective_tape,
                    value: (),
                }
            },
            trials: 0,
            duplicates: 0,
            stalls: 0,
            accepted_in_sweep: false,
            secondary: BTreeMap::new(),
        };
        ready(session.pass_step_args_and_atoms());
        assert_eq!(session.trials, 4);
        assert_eq!(session.best_tape.steps[0].args_tape.atoms, [slot, stop]);
        assert_eq!(
            session.best_tape.steps[1].args_tape.atoms,
            [slot, stop, slot, stop]
        );
        drop(session);
        assert_eq!(tried[1][0], [stop]);
        assert_eq!(tried[3][1], [slot, stop, stop]);
    }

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

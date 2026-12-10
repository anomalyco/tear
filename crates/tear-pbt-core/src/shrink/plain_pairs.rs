//! Pass 5.2 & Pass 6 helpers: collection-element swap and RedistributeIntPairs (§6.2, D17).

use std::cmp::Ordering;

use crate::shrink::common::direct_collection_elems;
use crate::shrink::plain::PlainSession;
use crate::shrink::RunCandidate;
use crate::tape::{ChoiceAtom, PlainTape};

/// One plain tape the pair passes rewrite: where it sits in a session's best tape.
///
/// A trait rather than closures over the session, for the same reason as
/// [`AtomSlot`](crate::shrink::common::AtomSlot).
#[allow(async_fn_in_trait)]
pub trait TapeSlot {
    /// The tape now, if the best tape still has it.
    fn tape(&self) -> Option<&PlainTape>;
    /// Tries the best tape with this tape's atoms replaced; whether the candidate was kept.
    async fn try_atoms(&mut self, atoms: Vec<ChoiceAtom>) -> bool;
    fn budget_ok(&self) -> bool;
}

pub async fn swap_collection_elems_on_tape(sess: &mut impl TapeSlot) {
    let Some(t0) = sess.tape() else {
        return;
    };
    let groups = direct_collection_elems(&t0.spans);
    for (_, elems) in groups {
        for i in 0..elems.len().saturating_sub(1) {
            if !sess.budget_ok() {
                break;
            }
            let Some(cur) = sess.tape() else {
                return;
            };
            let (e1, e2) = (elems[i], elems[i + 1]);
            let (s1_st, s1_en, s2_en) = (e1.start as usize, e1.end as usize, e2.end as usize);
            if e1.end == e2.start && s2_en <= cur.atoms.len() {
                let s1 = &cur.atoms[s1_st..s1_en];
                let s2 = &cur.atoms[s1_en..s2_en];
                let ord = s2.len().cmp(&s1.len()).then_with(|| {
                    s2.iter()
                        .map(ChoiceAtom::rank)
                        .cmp(s1.iter().map(ChoiceAtom::rank))
                });
                if ord == Ordering::Less {
                    let mut cand = Vec::with_capacity(cur.atoms.len());
                    cand.extend_from_slice(&cur.atoms[..s1_st]);
                    cand.extend_from_slice(s2);
                    cand.extend_from_slice(s1);
                    cand.extend_from_slice(&cur.atoms[s2_en..]);
                    if sess.try_atoms(cand).await {
                        break;
                    }
                }
            }
        }
    }
}

pub async fn redistribute_pairs_on_tape(sess: &mut impl TapeSlot) {
    let Some(t0) = sess.tape() else {
        return;
    };
    let var_idxs: Vec<usize> = t0
        .atoms
        .iter()
        .enumerate()
        .filter(|(_, a)| a.width != 1)
        .map(|(ix, _)| ix)
        .collect();

    let headroom_of = |a: ChoiceAtom| {
        if a.width == 0 {
            u64::MAX - a.value
        } else {
            (a.width - 1) - a.value
        }
    };

    for p in 0..var_idxs.len() {
        for q in (p + 1)..var_idxs.len().min(p + 5) {
            if !sess.budget_ok() {
                break;
            }
            let (i, j) = (var_idxs[p], var_idxs[q]);
            let Some(cur) = sess.tape() else {
                break;
            };
            if j >= cur.atoms.len() {
                break;
            }

            // 6.1 Coupled lowering
            let (ai, aj) = (cur.atoms[i], cur.atoms[j]);
            if ai.rank() > 0 && aj.rank() > 0 && ai.width == aj.width {
                let mut c0 = cur.atoms.clone();
                c0[i] = ai.with_rank(0);
                c0[j] = aj.with_rank(0);
                if !sess.try_atoms(c0).await {
                    let (mut lo_d, mut hi_d) = (1u64, ai.rank().min(aj.rank()));
                    while lo_d <= hi_d && sess.budget_ok() {
                        let Some(tc) = sess.tape() else {
                            break;
                        };
                        if j >= tc.atoms.len() {
                            break;
                        }
                        let mid_d = lo_d + (hi_d - lo_d).div_ceil(2);
                        let (ai_c, aj_c) = (tc.atoms[i], tc.atoms[j]);
                        let cap = ai_c.rank().min(aj_c.rank());
                        if mid_d > cap {
                            hi_d = cap;
                            continue;
                        }
                        let mut cm = tc.atoms.clone();
                        cm[i] = ai_c.with_rank(ai_c.rank() - mid_d);
                        cm[j] = aj_c.with_rank(aj_c.rank() - mid_d);
                        if sess.try_atoms(cm).await {
                            let Some(tn) = sess.tape() else {
                                break;
                            };
                            if j >= tn.atoms.len() {
                                break;
                            }
                            lo_d = 1;
                            hi_d = tn.atoms[i].rank().min(tn.atoms[j].rank());
                            if hi_d == 0 {
                                break;
                            }
                        } else {
                            hi_d = mid_d - 1;
                        }
                    }
                }
            }

            // 6.2 Mass transfer
            if let Some(cur2) = sess.tape() {
                if j < cur2.atoms.len() && sess.budget_ok() {
                    let (ai, aj) = (cur2.atoms[i], cur2.atoms[j]);
                    if ai.rank() > 0 && ai.value > ai.shrink_toward {
                        let max_d = (ai.value - ai.shrink_toward).min(headroom_of(aj));
                        if max_d >= 1 {
                            let mut ct = cur2.atoms.clone();
                            ct[i] = ChoiceAtom::new(ai.value - max_d, ai.width, ai.shrink_toward);
                            ct[j] = ChoiceAtom::new(aj.value + max_d, aj.width, aj.shrink_toward);
                            if !sess.try_atoms(ct).await && max_d > 1 {
                                let (mut lo_t, mut hi_t) = (1u64, max_d - 1);
                                while lo_t <= hi_t && sess.budget_ok() {
                                    let Some(tc) = sess.tape() else {
                                        break;
                                    };
                                    if j >= tc.atoms.len() {
                                        break;
                                    }
                                    let mid_t = lo_t + (hi_t - lo_t).div_ceil(2);
                                    let (ai_c, aj_c) = (tc.atoms[i], tc.atoms[j]);
                                    if ai_c.value <= ai_c.shrink_toward {
                                        break;
                                    }
                                    let cap =
                                        (ai_c.value - ai_c.shrink_toward).min(headroom_of(aj_c));
                                    if mid_t > cap {
                                        hi_t = cap;
                                        continue;
                                    }
                                    let mut cm = tc.atoms.clone();
                                    cm[i] = ChoiceAtom::new(
                                        ai_c.value - mid_t,
                                        ai_c.width,
                                        ai_c.shrink_toward,
                                    );
                                    cm[j] = ChoiceAtom::new(
                                        aj_c.value + mid_t,
                                        aj_c.width,
                                        aj_c.shrink_toward,
                                    );
                                    if sess.try_atoms(cm).await {
                                        let Some(tn) = sess.tape() else {
                                            break;
                                        };
                                        if j >= tn.atoms.len() {
                                            break;
                                        }
                                        let (ai_n, aj_n) = (tn.atoms[i], tn.atoms[j]);
                                        if ai_n.value <= ai_n.shrink_toward {
                                            break;
                                        }
                                        lo_t = 1;
                                        hi_t = (ai_n.value - ai_n.shrink_toward)
                                            .min(headroom_of(aj_n));
                                        if hi_t == 0 {
                                            break;
                                        }
                                    } else {
                                        hi_t = mid_t - 1;
                                    }
                                }
                            }
                        }
                    }
                }
            }

            // 6.3 Lexicographic borrow
            if q == p + 1 && sess.budget_ok() {
                if let Some(cur3) = sess.tape() {
                    if j < cur3.atoms.len() {
                        let (ai, aj) = (cur3.atoms[i], cur3.atoms[j]);
                        if ai.rank() > 0 && aj.width != 1 {
                            let j_max = if aj.width == 0 {
                                u64::MAX
                            } else {
                                aj.width - 1
                            };
                            let mut cb0 = cur3.atoms.clone();
                            cb0[i] = ai.with_rank(0);
                            cb0[j] = ChoiceAtom::new(j_max, aj.width, aj.shrink_toward);
                            if !sess.try_atoms(cb0).await
                                && ai.value > ai.shrink_toward
                                && sess.budget_ok()
                            {
                                if let Some(cur4) = sess.tape() {
                                    if j < cur4.atoms.len() {
                                        let (ai2, aj2) = (cur4.atoms[i], cur4.atoms[j]);
                                        if ai2.value > ai2.shrink_toward && aj2.width != 1 {
                                            let j_max2 = if aj2.width == 0 {
                                                u64::MAX
                                            } else {
                                                aj2.width - 1
                                            };
                                            let mut cb1 = cur4.atoms.clone();
                                            cb1[i] = ChoiceAtom::new(
                                                ai2.value - 1,
                                                ai2.width,
                                                ai2.shrink_toward,
                                            );
                                            cb1[j] = ChoiceAtom::new(
                                                j_max2,
                                                aj2.width,
                                                aj2.shrink_toward,
                                            );
                                            sess.try_atoms(cb1).await;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }
}

impl<T, F: RunCandidate<T>> TapeSlot for PlainSession<'_, T, F> {
    fn tape(&self) -> Option<&PlainTape> {
        Some(&self.best_tape)
    }

    async fn try_atoms(&mut self, atoms: Vec<ChoiceAtom>) -> bool {
        PlainSession::try_atoms(self, atoms).await
    }

    fn budget_ok(&self) -> bool {
        PlainSession::budget_ok(self)
    }
}

impl<T, F: RunCandidate<T>> PlainSession<'_, T, F> {
    pub(crate) async fn pass_redistribute_pairs(&mut self) {
        redistribute_pairs_on_tape(self).await;
    }
}

//! Shared shrink-pass helpers over PlainTape spans and atoms (§6.2); tear-mbt-core reuses them for its stateful tapes.

use crate::tape::{ChoiceAtom, Span, SpanKind};

/// Finds every Collection span and its direct child Elem spans (§6.2 Pass 3).
///
/// Of two collections with the same atom range, the later one in pre-order is the inner one.
pub fn direct_collection_elems(spans: &[Span]) -> Vec<(Span, Vec<Span>)> {
    let cols: Vec<(usize, Span)> = spans
        .iter()
        .copied()
        .enumerate()
        .filter(|(_, s)| s.kind == SpanKind::Collection)
        .collect();
    let mut result = Vec::new();
    for (c_pos, &(c_idx, col)) in cols.iter().enumerate() {
        let col_len = col.end - col.start;
        let mut elems = Vec::new();
        for &s in spans {
            if s.kind != SpanKind::Elem {
                continue;
            }
            if !(col.start <= s.start && s.end <= col.end) {
                continue;
            }
            let has_inner = cols.iter().enumerate().any(|(j, &(o_idx, other))| {
                let other_len = other.end - other.start;
                j != c_pos
                    && col.start <= other.start
                    && other.end <= col.end
                    && other.start <= s.start
                    && s.end <= other.end
                    && (other_len < col_len || (other_len == col_len && o_idx > c_idx))
            });
            if !has_inner {
                elems.push(s);
            }
        }
        if !elems.is_empty() {
            result.push((col, elems));
        }
    }
    result
}

/// Pass 3 candidate: splices out `elems[i .. i + chunk]` (§6.2). A collection whose last
/// element ends where the collection span ends was full at `max_len` and drew no terminating
/// continuation coin, so the candidate also inserts `ChoiceAtom(0, 2, 0)` at the collection's
/// end; otherwise replay would read the next atom after the collection as a continuation coin.
pub fn delete_elems_candidate(
    atoms: &[ChoiceAtom],
    col: &Span,
    elems: &[Span],
    i: usize,
    chunk: usize,
) -> Vec<ChoiceAtom> {
    let del_start = elems[i].start as usize;
    let del_end = elems[i + chunk - 1].end as usize;
    let col_end = col.end as usize;
    let full = elems.last().is_some_and(|last| last.end == col.end);
    let mut cand = Vec::with_capacity(atoms.len() + 1 - (del_end - del_start));
    cand.extend_from_slice(&atoms[..del_start]);
    if full {
        cand.extend_from_slice(&atoms[del_end..col_end]);
        cand.push(ChoiceAtom::new(0, 2, 0));
        cand.extend_from_slice(&atoms[col_end..]);
    } else {
        cand.extend_from_slice(&atoms[del_end..]);
    }
    cand
}

/// Builds adaptive halving chunk sizes [m / 2, ..., 1] (§6.2 Pass 1 & Pass 3).
pub fn halving_chunks(len: usize) -> Vec<usize> {
    let mut chunks = Vec::new();
    let mut ck = len / 2;
    while ck >= 1 {
        chunks.push(ck);
        ck /= 2;
    }
    if !chunks.contains(&1) && len >= 1 {
        chunks.push(1);
    }
    chunks
}

/// One atom [`minimize_single_atom`] shrinks: where it sits in a session's best tape.
///
/// A trait rather than closures over the session, so rustc can prove a driven shrink's future
/// `Send` (closures taking the session hide it, rust-lang/rust#64552).
#[allow(async_fn_in_trait)]
pub trait AtomSlot {
    /// The atom now, if the best tape still has it.
    fn atom(&self) -> Option<ChoiceAtom>;
    /// Tries the best tape with the atom set to `value`; whether the candidate was kept.
    async fn try_value(&mut self, value: u64) -> bool;
    fn budget_ok(&self) -> bool;
}

/// Safe ray-monotonic binary search toward shrink_toward plus positive mirror check (§6.2 Pass 4).
pub async fn minimize_single_atom(slot: &mut impl AtomSlot) {
    let Some(a) = slot.atom() else {
        return;
    };
    if a.value == a.shrink_toward {
        return;
    }
    if slot.try_value(a.shrink_toward).await {
        return;
    }

    ray_bsearch(slot).await;

    if let Some(cur) = slot.atom() {
        if cur.value < cur.shrink_toward && slot.budget_ok() {
            let zc = cur.shrink_toward;
            let d = zc - cur.value;
            let max_v = if cur.width == 0 {
                u64::MAX
            } else {
                cur.width - 1
            };
            if let Some(mirror) = zc.checked_add(d) {
                if mirror <= max_v && slot.try_value(mirror).await {
                    ray_bsearch(slot).await;
                }
            }
        }
    }
}

async fn ray_bsearch(slot: &mut impl AtomSlot) {
    let Some(cur) = slot.atom() else {
        return;
    };
    if cur.value == cur.shrink_toward {
        return;
    }
    let positive_ray = cur.value > cur.shrink_toward;
    let mut lo: u64 = 1;
    let mut hi: u64 = cur.value.abs_diff(cur.shrink_toward);
    while lo < hi && slot.budget_ok() {
        let mid = lo + (hi - lo) / 2;
        let Some(c_now) = slot.atom() else {
            break;
        };
        if c_now.value == c_now.shrink_toward {
            break;
        }
        // A live target can record a different atom here after a kept candidate (another width
        // or shrink_toward): stop rather than step off its ray or past its width.
        if (c_now.value > c_now.shrink_toward) != positive_ray {
            break;
        }
        let zc = c_now.shrink_toward;
        let cand_v = if positive_ray {
            zc.checked_add(mid)
        } else {
            zc.checked_sub(mid)
        };
        let Some(cand_v) = cand_v.filter(|&v| c_now.width == 0 || v < c_now.width) else {
            break;
        };
        if slot.try_value(cand_v).await {
            let Some(c_after) = slot.atom() else {
                break;
            };
            hi = c_after.value.abs_diff(c_after.shrink_toward);
        } else {
            lo = mid + 1;
        }
    }
}

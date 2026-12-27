//! Shared shrink-pass helpers over PlainTape spans and atoms (§6.2); tear-mbt-core reuses them for its stateful tapes.

use crate::tape::{ChoiceAtom, Span, SpanKind};

/// A tape's identity digest, kept in the shrinkers' seen sets instead of the tape.
///
/// Two 64-bit mixes streamed over the tape by reference. Equally long word sequences that differ
/// in one word never collide. Any other collision skips a candidate as a duplicate, so a shrink
/// could end on a larger tape, but never on one that didn't fail.
pub type SigDigest = (u64, u64);

pub const DIGEST_INIT: SigDigest = (0xcbf2_9ce4_8422_2325, 0x8422_2325_cbf2_9ce4);

pub fn digest_feed(digest: &mut SigDigest, value: u64) {
    digest.0 = (digest.0.rotate_left(5) ^ value).wrapping_mul(0x517c_c1b7_2722_0a95);
    let mut z = digest.1 ^ value.wrapping_add(0x9e37_79b9_7f4a_7c15);
    z = (z ^ (z >> 30)).wrapping_mul(0xbf58_476d_1ce4_e5b9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94d0_49bb_1331_11eb);
    digest.1 = z ^ (z >> 31);
}

pub fn digest_atom(digest: &mut SigDigest, atom: &ChoiceAtom) {
    digest_feed(digest, atom.value);
    digest_feed(digest, atom.width);
    digest_feed(digest, atom.shrink_toward);
}

/// Feeds the length first, so atoms cannot shift between adjacent slices undetected.
pub fn digest_atoms(digest: &mut SigDigest, atoms: &[ChoiceAtom]) {
    digest_feed(digest, atoms.len() as u64);
    for atom in atoms {
        digest_atom(digest, atom);
    }
}

/// Finds every Collection span and its direct child Elem spans (§6.2 Pass 3).
///
/// Of two collections with the same atom range, the later one in pre-order is the inner one.
pub fn direct_collection_elems(spans: &[Span]) -> Vec<(Span, Vec<Span>)> {
    let Some(first) = spans
        .iter()
        .position(|span| span.kind == SpanKind::Collection)
    else {
        return Vec::new();
    };
    let col = spans[first];
    if col.start <= col.end
        && !spans[first + 1..]
            .iter()
            .any(|span| span.kind == SpanKind::Collection)
    {
        let elems: Vec<_> = spans
            .iter()
            .copied()
            .filter(|s| s.kind == SpanKind::Elem && col.start <= s.start && s.end <= col.end)
            .collect();
        return if elems.is_empty() {
            Vec::new()
        } else {
            vec![(col, elems)]
        };
    }

    preorder_collection_elems(spans).unwrap_or_else(|| collection_elems_by_containment(spans))
}

type CollectionGroups = Vec<(Span, Vec<Span>)>;

/// Linear on preorder spans with nonempty elements. Equal positive ranges form one run after
/// ignoring wrappers and empty collections. The whole run belongs to its last Collection, even
/// when an Elem precedes that Collection in the tape.
fn preorder_collection_elems(spans: &[Span]) -> Option<CollectionGroups> {
    let mut relevant = spans
        .iter()
        .copied()
        .filter(|s| {
            s.kind == SpanKind::Elem || (s.kind == SpanKind::Collection && s.start != s.end)
        })
        .peekable();
    let mut groups = Vec::new();
    // Each open range stores its end and the nearest collection's group index.
    let mut open: Vec<(u32, Option<usize>)> = Vec::new();
    let mut previous_start = 0;
    while let Some(span) = relevant.next() {
        if span.start >= span.end || span.start < previous_start {
            return None;
        }
        previous_start = span.start;
        while open.last().is_some_and(|&(end, _)| end <= span.start) {
            open.pop();
        }
        let mut owner = None;
        if let Some(&(end, parent)) = open.last() {
            if span.end > end {
                return None;
            }
            owner = parent;
        }

        let mut collection = span.kind == SpanKind::Collection;
        let mut elem_count = usize::from(span.kind == SpanKind::Elem);
        while let Some(equal) = relevant.next_if(|s| s.start == span.start && s.end == span.end) {
            collection |= equal.kind == SpanKind::Collection;
            elem_count += usize::from(equal.kind == SpanKind::Elem);
        }
        if collection {
            owner = Some(groups.len());
            groups.push((
                Span {
                    kind: SpanKind::Collection,
                    ..span
                },
                Vec::new(),
            ));
        }
        if let Some(index) = owner {
            let elems = &mut groups[index].1;
            elems.resize(
                elems.len() + elem_count,
                Span {
                    kind: SpanKind::Elem,
                    ..span
                },
            );
        }
        open.push((span.end, owner));
    }
    groups.retain(|(_, elems)| !elems.is_empty());
    Some(groups)
}

/// Empty elements can belong to collections on both sides of their boundary. Callers can also
/// provide non-preorder spans through the public helper, so keep the range rule in those cases.
fn collection_elems_by_containment(spans: &[Span]) -> CollectionGroups {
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

/// Whether deleting the interval `cur` from `tape` yields the same
/// candidate as deleting the interval `prev` did, where `prev` was the
/// immediately preceding position of the same delete scan (so
/// `prev.0 >= cur.0` and `prev.1 >= cur.1`, and the tape has not changed
/// between the two positions).
///
/// Both candidates are `tape` with one interval spliced out (plus, for a
/// full collection, the same terminator atom at the same collection end).
/// Writing `d = prev.0 - cur.0`, the two splices are equal exactly when
/// `tape[cur.0..prev.0] == tape[cur.1..prev.1]`: the suffix after `prev.1`
/// is shared, and the middle segment of the earlier deletion aligns with
/// the head of the later one. In particular the deleted intervals must
/// have the same length, which the slice lengths already require. The
/// comparison touches only the gap between the two positions, so a scan
/// over one collection costs O(collection length) of comparisons in
/// total, however many positions repeat a candidate. When this holds,
/// the earlier candidate is already in the session's seen set, so the
/// later one would be rejected as a duplicate without running: skipping
/// its construction cannot change the shrink outcome.
pub fn delete_candidate_matches<T: PartialEq>(
    tape: &[T],
    prev: (usize, usize),
    cur: (usize, usize),
) -> bool {
    tape[cur.0..prev.0] == tape[cur.1..prev.1]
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::gen::{i64_range, unique_vec, vec};
    use crate::{ChoiceSource, SplitMix64};

    #[test]
    fn collection_groups_match_containment_after_explore_and_replay() {
        let generator = vec(unique_vec(i64_range(0..=5), 0..=5), 3..=12);
        for seed in 0..64 {
            let mut source = ChoiceSource::exploring(SplitMix64::new(seed), true);
            let value = generator.draw_arg(&mut source).unwrap();
            let tape = source.finish();
            let mut replay = ChoiceSource::replaying(tape.clone());
            assert_eq!(generator.draw_arg(&mut replay).unwrap(), value);
            for tape in [tape, replay.finish()] {
                // Ordinary generator tapes must not need the containment fallback.
                assert_eq!(
                    preorder_collection_elems(&tape.spans),
                    Some(collection_elems_by_containment(&tape.spans)),
                    "seed {seed}"
                );
            }
        }
    }

    fn deleted(tape: &[u64], interval: (usize, usize)) -> Vec<u64> {
        tape[..interval.0]
            .iter()
            .chain(&tape[interval.1..])
            .copied()
            .collect()
    }

    #[test]
    fn delete_candidate_matches_agrees_with_splice_equality() {
        let tapes: Vec<Vec<u64>> = vec![
            vec![7, 7, 7, 7, 7],
            vec![1, 9, 1, 9],
            vec![1, 2, 3, 1, 2, 3],
            vec![5, 5, 1, 5, 5],
            vec![1, 1, 2, 1, 1],
        ];
        for tape in &tapes {
            for chunk in 1..=tape.len() {
                let mut prev: Option<(usize, usize)> = None;
                for start in (0..=tape.len() - chunk).rev() {
                    let cur = (start, start + chunk);
                    if let Some(prev) = prev {
                        assert_eq!(
                            delete_candidate_matches(tape, prev, cur),
                            deleted(tape, prev) == deleted(tape, cur),
                            "tape {tape:?} prev {prev:?} cur {cur:?}"
                        );
                    }
                    prev = Some(cur);
                }
            }
        }
    }
}

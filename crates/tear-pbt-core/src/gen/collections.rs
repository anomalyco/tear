//! Collection continuation protocol, bytes, strings, sets, and maps (§4.5–§4.6, §4.8).

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};
use std::hash::Hash;
use std::ops::{Bound, Range, RangeFrom, RangeFull, RangeInclusive, RangeTo, RangeToInclusive};

use crate::gen::char_table::Charset;
use crate::gen::numeric::draw_int_i128;
use crate::gen::Gen;
use crate::source::ChoiceSource;
use crate::tape::{DrawAbort, SpanKind};

const BYTE_EDGES: [i128; 5] = [0, 255, 1, 127, 128];

/// Ergonomic length bounds accepted by collection generators.
pub trait LenRange {
    fn into_bounds(self, default_max: usize) -> (usize, usize);

    /// Whether the range names an upper bound, so a later `min_len` may not quietly raise it.
    /// Open-ended ranges (`..`, `2..`) and `(Bound::Unbounded, Bound::Unbounded)` do not.
    fn has_upper_bound(&self) -> bool {
        true
    }
}

/// Checks a length range when the generator is built, so an inverted one fails at the call site
/// rather than on the first draw.
fn length_bounds(min: usize, max: usize) -> (usize, usize) {
    assert!(
        min <= max,
        "length range min ({min}) must be <= max ({max})"
    );
    (min, max)
}

impl LenRange for usize {
    fn into_bounds(self, _default_max: usize) -> (usize, usize) {
        length_bounds(self, self)
    }
}

impl LenRange for RangeInclusive<usize> {
    fn into_bounds(self, _default_max: usize) -> (usize, usize) {
        length_bounds(*self.start(), *self.end())
    }
}

impl LenRange for Range<usize> {
    fn into_bounds(self, _default_max: usize) -> (usize, usize) {
        assert!(self.end > 0, "empty length range 0..0");
        length_bounds(self.start, self.end - 1)
    }
}

impl LenRange for RangeFrom<usize> {
    fn into_bounds(self, default_max: usize) -> (usize, usize) {
        length_bounds(self.start, self.start.max(default_max))
    }

    fn has_upper_bound(&self) -> bool {
        false
    }
}

impl LenRange for RangeToInclusive<usize> {
    fn into_bounds(self, _default_max: usize) -> (usize, usize) {
        length_bounds(0, self.end)
    }
}

impl LenRange for RangeTo<usize> {
    fn into_bounds(self, _default_max: usize) -> (usize, usize) {
        assert!(self.end > 0, "empty length range ..0");
        length_bounds(0, self.end - 1)
    }
}

impl LenRange for RangeFull {
    fn into_bounds(self, default_max: usize) -> (usize, usize) {
        length_bounds(0, default_max)
    }

    fn has_upper_bound(&self) -> bool {
        false
    }
}

impl LenRange for (Bound<usize>, Bound<usize>) {
    fn into_bounds(self, default_max: usize) -> (usize, usize) {
        let min = match self.0 {
            Bound::Included(n) => n,
            Bound::Excluded(n) => n + 1,
            Bound::Unbounded => 0,
        };
        let max = match self.1 {
            Bound::Included(n) => n,
            Bound::Excluded(n) => {
                assert!(n > 0, "empty upper bound");
                n - 1
            }
            Bound::Unbounded => min.max(default_max),
        };
        length_bounds(min, max)
    }

    fn has_upper_bound(&self) -> bool {
        !matches!(self.1, Bound::Unbounded)
    }
}

/// Normative Collection Continuation Protocol (§4.6).
///
/// If accept_fn returns false, the element is treated as a duplicate (incrementing dup_streak).
pub fn draw_collection_elements<T, F, A>(
    src: &mut ChoiceSource,
    min_len: usize,
    max_len: usize,
    mut draw_elem: F,
    mut accept_fn: A,
) -> Result<Vec<T>, DrawAbort>
where
    F: FnMut(&mut ChoiceSource) -> Result<T, DrawAbort>,
    A: FnMut(&T) -> bool,
{
    assert!(min_len <= max_len, "collection min_len must be <= max_len");
    let col_span = src.begin_span(SpanKind::Collection);
    let res = draw_collection_inner(src, min_len, max_len, &mut draw_elem, &mut accept_fn);
    src.end_span(col_span);
    res
}

fn draw_collection_inner<T, F, A>(
    src: &mut ChoiceSource,
    min_len: usize,
    max_len: usize,
    draw_elem: &mut F,
    accept_fn: &mut A,
) -> Result<Vec<T>, DrawAbort>
where
    F: FnMut(&mut ChoiceSource) -> Result<T, DrawAbort>,
    A: FnMut(&T) -> bool,
{
    let mut p_cont = 0.0;
    let mut force_extra_one = false;
    let mut cap_len = max_len;

    if src.is_exploring() && min_len < max_len {
        if src.bias_enabled() {
            let mode = src.rng_mut().unwrap().below(16);
            match mode {
                0 => p_cont = 0.0,
                1 => force_extra_one = true,
                2 => {
                    p_cont = 0.95;
                    cap_len = max_len.min(min_len + 64);
                }
                _ => {
                    let avg = 8usize.min(max_len - min_len);
                    p_cont = (avg as f64) / ((avg + 1) as f64);
                }
            }
        } else {
            let avg = 8usize.min(max_len - min_len);
            p_cont = (avg as f64) / ((avg + 1) as f64);
        }
    }

    let mut items = Vec::with_capacity(min_len.min(64));
    let mut dup_streak = 0usize;

    while items.len() < max_len {
        let label_mark = src.labels().len();
        let val = if items.len() < min_len {
            let elem_span = src.begin_span(SpanKind::Elem);
            let r = src.draw_atom(1, 0).and_then(|_| draw_elem(src));
            src.end_span(elem_span);
            r?
        } else if src.is_exploring() {
            let cont = if force_extra_one {
                u64::from(items.len() == min_len)
            } else if items.len() >= cap_len {
                0
            } else {
                u64::from(src.rng_mut().unwrap().chance(p_cont))
            };
            if cont == 0 {
                src.record_explored_atom(0, 2, 0)?;
                break;
            }
            let elem_span = src.begin_span(SpanKind::Elem);
            let r = src
                .record_explored_atom(1, 2, 0)
                .and_then(|_| draw_elem(src));
            src.end_span(elem_span);
            r?
        } else {
            let elem_start_atom = src.current_atom_index();
            let elem_span_idx = src.current_span_index();
            let cont = src.draw_atom(2, 0)?;
            if cont == 0 {
                break;
            }
            let handle = src.insert_open_span_at(elem_span_idx, SpanKind::Elem, elem_start_atom);
            let r = draw_elem(src);
            src.end_span(handle);
            r?
        };

        if !accept_fn(&val) {
            // A rejected duplicate's labels go with it, as a rejected filter attempt's do.
            src.truncate_labels(label_mark);
            dup_streak += 1;
            if dup_streak >= 16 {
                if items.len() < min_len {
                    return Err(DrawAbort::FilterRejected);
                }
                break;
            }
            continue;
        }
        dup_streak = 0;
        items.push(val);
    }

    Ok(items)
}

/// Draws a byte vector using §4.5 edge-biased bytes.
pub fn draw_bytes(
    src: &mut ChoiceSource,
    min_len: usize,
    max_len: usize,
) -> Result<Vec<u8>, DrawAbort> {
    draw_collection_elements(
        src,
        min_len,
        max_len,
        |s| draw_int_i128(s, 0, 255, Some(0), Some(&BYTE_EDGES)).map(|v| v as u8),
        |_| true,
    )
}

/// Draws a single Unicode scalar character from charset (§4.5).
pub fn draw_char(src: &mut ChoiceSource, charset: Charset) -> Result<char, DrawAbort> {
    let size = charset.size();
    let edges = charset.edge_ranks();
    if src.is_exploring()
        && src.bias_enabled()
        && !edges.is_empty()
        && src.rng_mut().unwrap().below(8) == 0
    {
        let pick = src.rng_mut().unwrap().below(edges.len() as u64) as usize;
        let rk = edges[pick];
        src.record_explored_atom(rk, size, 0)?;
        return Ok(charset.rank_to_char(rk));
    }
    let rk = src.draw_atom(size, 0)?;
    Ok(charset.rank_to_char(rk))
}

const SURROGATE_START: u32 = 0xD800;
const SURROGATE_END: u32 = 0xDFFF;

/// How many Unicode scalar values lie in the inclusive range `start..=end`.
fn scalar_count(start: u32, end: u32) -> u64 {
    let span = u64::from(end - start) + 1;
    let gap_lo = start.max(SURROGATE_START);
    let gap_hi = end.min(SURROGATE_END);
    let surrogates = if gap_lo <= gap_hi {
        u64::from(gap_hi - gap_lo) + 1
    } else {
        0
    };
    span - surrogates
}

/// The scalar value `offset` scalars after `start`, jumping over the surrogate gap.
fn scalar_at(start: u32, offset: u64) -> u32 {
    let cp = start + offset as u32;
    if start < SURROGATE_START && cp >= SURROGATE_START {
        cp + (SURROGATE_END - SURROGATE_START + 1)
    } else {
        cp
    }
}

/// Draws a character from an inclusive, contiguous scalar-value range, skipping the surrogate
/// gap, and shrinking toward `start` (§4.5).
pub fn draw_char_range(src: &mut ChoiceSource, start: char, end: char) -> Result<char, DrawAbort> {
    let (start_cp, end_cp) = (start as u32, end as u32);
    let count = scalar_count(start_cp, end_cp);
    let offset = if count == 1 {
        src.draw_atom(1, 0)?;
        0
    } else if src.is_exploring() && src.bias_enabled() && src.rng_mut().unwrap().below(8) == 0 {
        // The range's endpoints: the smallest and largest characters it admits.
        let pick = src.rng_mut().unwrap().below(2) as usize;
        let chosen = if pick == 0 { 0 } else { count - 1 };
        src.record_explored_atom(chosen, count, 0)?;
        chosen
    } else {
        src.draw_atom(count, 0)?
    };
    Ok(char::from_u32(scalar_at(start_cp, offset))
        .expect("character range maps offsets to Unicode scalar values"))
}

/// Draws a Unicode scalar String from charset (§4.5).
pub fn draw_string(
    src: &mut ChoiceSource,
    min_len: usize,
    max_len: usize,
    charset: Charset,
) -> Result<String, DrawAbort> {
    let chars =
        draw_collection_elements(src, min_len, max_len, |s| draw_char(s, charset), |_| true)?;
    Ok(chars.into_iter().collect())
}

pub fn vec<T: 'static>(elem: Gen<T>, len: impl LenRange) -> Gen<Vec<T>> {
    let (min_len, max_len) = len.into_bounds(32);
    Gen::from_fn(move |src| {
        draw_collection_elements(src, min_len, max_len, |s| elem.draw(s), |_| true)
    })
}

/// A vector of distinct elements in draw order (§4.6), deduplicating as `hash_set` does.
pub fn unique_vec<T: Eq + Hash + Clone + 'static>(elem: Gen<T>, len: impl LenRange) -> Gen<Vec<T>> {
    unique_vec_by(elem, len, |v| v.clone())
}

/// A vector whose elements have distinct `key` values, in draw order (§4.6).
pub fn unique_vec_by<T: 'static, K: Eq + Hash + 'static>(
    elem: Gen<T>,
    len: impl LenRange,
    key: impl Fn(&T) -> K + Send + Sync + 'static,
) -> Gen<Vec<T>> {
    let (min_len, max_len) = len.into_bounds(32);
    Gen::from_fn(move |src| {
        let mut seen = HashSet::new();
        draw_collection_elements(
            src,
            min_len,
            max_len,
            |s| elem.draw(s),
            |v| seen.insert(key(v)),
        )
    })
}

pub fn btree_set<T: Ord + Clone + 'static>(elem: Gen<T>, len: impl LenRange) -> Gen<BTreeSet<T>> {
    let (min_len, max_len) = len.into_bounds(32);
    Gen::from_fn(move |src| {
        let mut seen = BTreeSet::new();
        let items = draw_collection_elements(
            src,
            min_len,
            max_len,
            |s| elem.draw(s),
            |v| seen.insert(v.clone()),
        )?;
        Ok(items.into_iter().collect())
    })
}

pub fn hash_set<T: Eq + Hash + Clone + 'static>(
    elem: Gen<T>,
    len: impl LenRange,
) -> Gen<HashSet<T>> {
    let (min_len, max_len) = len.into_bounds(32);
    Gen::from_fn(move |src| {
        let mut seen = HashSet::new();
        let items = draw_collection_elements(
            src,
            min_len,
            max_len,
            |s| elem.draw(s),
            |v| seen.insert(v.clone()),
        )?;
        Ok(items.into_iter().collect())
    })
}

pub fn btree_map<K: Ord + Clone + 'static, V: 'static>(
    key: Gen<K>,
    val: Gen<V>,
    len: impl LenRange,
) -> Gen<BTreeMap<K, V>> {
    let (min_len, max_len) = len.into_bounds(32);
    Gen::from_fn(move |src| {
        let mut seen = BTreeSet::new();
        let pairs = draw_collection_elements(
            src,
            min_len,
            max_len,
            |s| Ok((key.draw(s)?, val.draw(s)?)),
            |(k, _)| seen.insert(k.clone()),
        )?;
        Ok(pairs.into_iter().collect())
    })
}

pub fn hash_map<K: Eq + Hash + Clone + 'static, V: 'static>(
    key: Gen<K>,
    val: Gen<V>,
    len: impl LenRange,
) -> Gen<HashMap<K, V>> {
    let (min_len, max_len) = len.into_bounds(32);
    Gen::from_fn(move |src| {
        let mut seen = HashSet::new();
        let pairs = draw_collection_elements(
            src,
            min_len,
            max_len,
            |s| Ok((key.draw(s)?, val.draw(s)?)),
            |(k, _)| seen.insert(k.clone()),
        )?;
        Ok(pairs.into_iter().collect())
    })
}

/// Opt-in UTF-16 code-unit sequence generator including lone surrogates (§4.8).
pub fn wtf16_units(len: impl LenRange) -> Gen<Vec<u16>> {
    let (min_len, max_len) = len.into_bounds(64);
    const WTF16_EDGES: [i128; 8] = [0, 0x0061, 0x007F, 0xD7FF, 0xD800, 0xDC00, 0xDFFF, 0xFFFF];
    Gen::from_fn(move |src| {
        draw_collection_elements(
            src,
            min_len,
            max_len,
            |s| draw_int_i128(s, 0, 0xFFFF, Some(0x0061), Some(&WTF16_EDGES)).map(|v| v as u16),
            |_| true,
        )
    })
}

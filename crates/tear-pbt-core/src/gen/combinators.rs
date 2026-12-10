//! Generator combinators: one_of, frequency, recursive, tuple (§4.7).

use std::sync::{Arc, OnceLock};

use crate::gen::Gen;
use crate::source::ChoiceSource;
use crate::tape::SpanKind;

/// Picks uniformly among branches (branch 0 is simplest and shrinks toward 0) (§4.7).
pub fn one_of<T: 'static>(branches: impl IntoIterator<Item = Gen<T>>) -> Gen<T> {
    let vec_branches: Vec<Gen<T>> = branches.into_iter().collect();
    assert!(
        !vec_branches.is_empty(),
        "one_of requires at least 1 branch"
    );
    Gen::from_fn(move |src| {
        let sp = src.begin_span(SpanKind::Alt);
        let res = src
            .draw_atom(vec_branches.len() as u64, 0)
            .and_then(|idx| vec_branches[idx as usize].draw(src));
        src.end_span(sp);
        res
    })
}

/// Picks one of a fixed list of values, shrinking toward the first (§4.7): the same choices as
/// `one_of` over `constant`s.
pub fn constant_from<T: Clone + Send + Sync + 'static>(
    values: impl IntoIterator<Item = T>,
) -> Gen<T> {
    let items: Vec<T> = values.into_iter().collect();
    assert!(!items.is_empty(), "constant_from requires at least 1 value");
    Gen::from_fn(move |src| {
        let sp = src.begin_span(SpanKind::Alt);
        let res = src
            .draw_atom(items.len() as u64, 0)
            .map(|idx| items[idx as usize].clone());
        src.end_span(sp);
        res
    })
}

/// Picks among weighted branches in exploration mode, recording branch index 0..n-1 (§4.7).
pub fn frequency<T: 'static>(branches: impl IntoIterator<Item = (u32, Gen<T>)>) -> Gen<T> {
    let items: Vec<(u32, Gen<T>)> = branches.into_iter().collect();
    assert!(!items.is_empty(), "frequency requires at least 1 branch");
    let weights: Vec<u32> = items
        .iter()
        .map(|&(w, _)| {
            assert!(w >= 1, "frequency branch weight must be >= 1");
            w
        })
        .collect();
    Gen::from_fn(move |src| {
        let sp = src.begin_span(SpanKind::Alt);
        let n = items.len() as u64;
        let idx_res = if src.is_exploring() {
            let pick = src.rng_mut().unwrap().weighted_index(&weights) as u64;
            src.record_explored_atom(pick, n, 0)
        } else {
            src.draw_atom(n, 0)
        };
        let res = idx_res.and_then(|idx| items[idx as usize].1.draw(src));
        src.end_span(sp);
        res
    })
}

/// Defers building a generator until it is first drawn, for self-referential and mutually
/// recursive types: `lazy(|| ...)` may mention the generator it defines. The closure runs once;
/// later draws reuse the generator it built (§4.7). Adds no atoms or spans.
pub fn lazy<T: 'static, F>(f: F) -> Gen<T>
where
    F: Fn() -> Gen<T> + Send + Sync + 'static,
{
    let built: OnceLock<Gen<T>> = OnceLock::new();
    Gen::from_fn(move |src| built.get_or_init(&f).draw(src))
}

/// Normative default recursion depth bound (§4.7).
pub const DEFAULT_RECURSIVE_MAX_DEPTH: usize = 5;

type RecursiveExtendFn<T> = dyn Fn(Gen<T>) -> Gen<T> + Send + Sync;

pub(crate) struct RecursiveMeta<T> {
    pub base: Gen<T>,
    pub extend: Arc<RecursiveExtendFn<T>>,
}

impl<T> Clone for RecursiveMeta<T> {
    fn clone(&self) -> Self {
        Self {
            base: self.base.clone(),
            extend: Arc::clone(&self.extend),
        }
    }
}

fn build_recursive_at<T: 'static>(
    base: Gen<T>,
    depth: usize,
    max_depth: usize,
    extend: Arc<RecursiveExtendFn<T>>,
) -> Gen<T> {
    if depth >= max_depth {
        return base;
    }
    let base_branch = base.clone();
    Gen::from_fn(move |src: &mut ChoiceSource| {
        let next_self = build_recursive_at(base.clone(), depth + 1, max_depth, Arc::clone(&extend));
        let rec_branch = extend(next_self);
        let sp = src.begin_span(SpanKind::Alt);
        let idx_res = if src.is_exploring() {
            let pick = src.rng_mut().unwrap().weighted_index(&[3, 1]) as u64;
            src.record_explored_atom(pick, 2, 0)
        } else {
            src.draw_atom(2, 0)
        };
        let res = idx_res.and_then(|idx| {
            if idx == 0 {
                base_branch.draw(src)
            } else {
                rec_branch.draw(src)
            }
        });
        src.end_span(sp);
        res
    })
}

pub(crate) fn build_recursive_with_meta<T: 'static>(
    meta: RecursiveMeta<T>,
    max_depth: usize,
) -> Gen<T> {
    let root = build_recursive_at(meta.base.clone(), 0, max_depth, Arc::clone(&meta.extend));
    Gen::with_meta(meta, move |src| root.draw(src))
}

/// Bounded recursive generator with default max_depth = 5 and 3:1 base-to-recursive frequency (§4.7).
///
/// Depth can be customized via `.max_depth(d)` or [`recursive_with_depth`].
pub fn recursive<T, F>(base: Gen<T>, extend: F) -> Gen<T>
where
    T: 'static,
    F: Fn(Gen<T>) -> Gen<T> + Send + Sync + 'static,
{
    recursive_with_depth(base, DEFAULT_RECURSIVE_MAX_DEPTH, extend)
}

/// Bounded recursive generator with an explicit max_depth bound (§4.7).
pub fn recursive_with_depth<T, F>(base: Gen<T>, max_depth: usize, extend: F) -> Gen<T>
where
    T: 'static,
    F: Fn(Gen<T>) -> Gen<T> + Send + Sync + 'static,
{
    let meta = RecursiveMeta {
        base,
        extend: Arc::new(extend),
    };
    build_recursive_with_meta(meta, max_depth)
}

/// Trait implemented by tuples of Gen<T> to construct a composite SpanKind::Custom generator (§4.7).
pub trait TupleGen {
    type Output;
    fn into_tuple_gen(self) -> Gen<Self::Output>;
}

/// Combines a tuple of generators into a single composite generator wrapped in SpanKind::Custom.
pub fn tuple<G: TupleGen>(gens: G) -> Gen<G::Output> {
    gens.into_tuple_gen()
}

macro_rules! impl_tuple_gen {
    ($(($idx:tt, $G:ident)),+) => {
        impl<$($G: 'static),+> TupleGen for ($(Gen<$G>,)+) {
            type Output = ($($G,)+);
            fn into_tuple_gen(self) -> Gen<Self::Output> {
                Gen::from_fn(move |src| {
                    let sp = src.begin_span(SpanKind::Custom);
                    let res = (|| Ok(($(self.$idx.draw(src)?,)+)))();
                    src.end_span(sp);
                    res
                })
            }
        }
    };
}

impl_tuple_gen!((0, A));
impl_tuple_gen!((0, A), (1, B));
impl_tuple_gen!((0, A), (1, B), (2, C));
impl_tuple_gen!((0, A), (1, B), (2, C), (3, D));
impl_tuple_gen!((0, A), (1, B), (2, C), (3, D), (4, E));
impl_tuple_gen!((0, A), (1, B), (2, C), (3, D), (4, E), (5, F));
impl_tuple_gen!((0, A), (1, B), (2, C), (3, D), (4, E), (5, F), (6, G));
impl_tuple_gen!(
    (0, A),
    (1, B),
    (2, C),
    (3, D),
    (4, E),
    (5, F),
    (6, G),
    (7, H)
);

//! Builder methods keep `filter`, `edges` and `label` (S1-09); the shared shrink helpers match
//! pbt/spec/reference/shrink.py and survive a live target changing an atom mid-search (S2-11).

use tear_pbt_core::gen::{bytes, constant, f64, i64_range, recursive, string};
use tear_pbt_core::shrink::common::{direct_collection_elems, minimize_single_atom, AtomSlot};
use tear_pbt_core::shrink::ready;
use tear_pbt_core::tape::{ChoiceAtom, Span, SpanKind};
use tear_pbt_core::{Charset, ChoiceSource, Gen, SplitMix64};

fn draws<T: 'static>(g: &Gen<T>, n: u64) -> Vec<(T, Vec<String>, PlainTapeAtoms)> {
    (0..n)
        .filter_map(|seed| {
            let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
            let v = g.draw(&mut src).ok()?;
            let labels = src.labels().to_vec();
            let atoms = src
                .finish()
                .atoms
                .iter()
                .map(|a| (a.value, a.width))
                .collect();
            Some((v, labels, atoms))
        })
        .collect()
}

type PlainTapeAtoms = Vec<(u64, u64)>;

#[test]
fn string_builders_keep_charset_and_label() {
    let g = string()
        .charset(Charset::AsciiPrintable)
        .label("prompt")
        .max_len(12);
    for (v, labels, _) in draws(&g, 200) {
        assert!(v.chars().count() <= 12, "{v:?}");
        assert!(v.chars().all(|c| (' '..='~').contains(&c)), "{v:?}");
        assert_eq!(labels, vec!["prompt".to_string()]);
    }
}

#[test]
fn bytes_builders_keep_filter() {
    let g = bytes().filter(|b| !b.is_empty()).max_len(8);
    let all = draws(&g, 200);
    assert!(!all.is_empty());
    for (v, _, _) in all {
        assert!(!v.is_empty() && v.len() <= 8, "{v:?}");
    }
}

#[test]
fn f64_builders_keep_edges() {
    let a = draws(&f64().edges(false).allow_nan(false), 300);
    let b = draws(&f64().allow_nan(false).edges(false), 300);
    let ta: Vec<_> = a.iter().map(|d| d.2.clone()).collect();
    let tb: Vec<_> = b.iter().map(|d| d.2.clone()).collect();
    assert_eq!(ta, tb);
}

#[test]
fn origin_after_edges_keeps_the_range() {
    let g = i64_range(-10..=10).edges(false).origin(0);
    let a = draws(&g, 200);
    let b = draws(&i64_range(-10..=10).origin(0).edges(false), 200);
    for (v, _, _) in &a {
        assert!((-10..=10).contains(v));
    }
    let ta: Vec<_> = a.iter().map(|d| d.2.clone()).collect();
    let tb: Vec<_> = b.iter().map(|d| d.2.clone()).collect();
    assert_eq!(ta, tb);
}

#[test]
fn max_depth_after_label_keeps_the_label() {
    let g = recursive(constant(0u32), |inner| inner.map(|d| d + 1))
        .label("expr")
        .max_depth(3);
    for (v, labels, _) in draws(&g, 200) {
        assert!(v <= 3, "{v}");
        assert_eq!(labels, vec!["expr".to_string()]);
    }
}

fn span(kind: SpanKind, start: u32, end: u32) -> Span {
    Span { kind, start, end }
}

#[test]
fn equal_range_collections_list_each_elem_once() {
    // A one-element outer collection drawing no continuation coin wrapping an inner
    // collection of two ints: outer Collection, outer Elem and inner Collection share [0, 5).
    let spans = vec![
        span(SpanKind::Collection, 0, 5),
        span(SpanKind::Elem, 0, 5),
        span(SpanKind::Collection, 0, 5),
        span(SpanKind::Elem, 1, 2),
        span(SpanKind::Elem, 3, 4),
    ];
    // As pbt/spec/reference/shrink.py's _direct_collection_elems: the later collection in
    // pre-order is the inner one, so every Elem in the shared range is listed once, under it.
    let got = direct_collection_elems(&spans);
    assert_eq!(got, vec![(spans[2], vec![spans[1], spans[3], spans[4]])]);
}

/// An atom slot whose target records a narrower atom with another shrink_toward once a
/// candidate is kept, as a non-deterministic live host can.
struct Shifting {
    atom: ChoiceAtom,
    tried: Vec<u64>,
    budget: usize,
}

impl AtomSlot for Shifting {
    fn atom(&self) -> Option<ChoiceAtom> {
        Some(self.atom)
    }
    async fn try_value(&mut self, value: u64) -> bool {
        self.tried.push(value);
        self.budget -= 1;
        if value == self.atom.shrink_toward {
            return false;
        }
        self.atom = ChoiceAtom::new(4, 5, 0);
        true
    }
    fn budget_ok(&self) -> bool {
        self.budget > 0
    }
}

#[test]
fn ray_search_stops_when_a_kept_candidate_changes_the_atom() {
    let mut slot = Shifting {
        atom: ChoiceAtom::new(0, 10, 5),
        tried: Vec::new(),
        budget: 32,
    };
    ready(minimize_single_atom(&mut slot));
    assert!(slot.tried.iter().all(|&v| v < 10), "{:?}", slot.tried);
}

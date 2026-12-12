//! Composable choice-tape generators and combinators (§4).

// Low-level draw helpers used by the generators and re-exported below, and by
// `tear-pbt-conformance`. They are public for those callers, not part of the user-facing docs.
#[doc(hidden)]
pub mod arbitrary_impls;
#[doc(hidden)]
pub mod char_table;
#[doc(hidden)]
pub mod collections;
#[doc(hidden)]
pub mod combinators;
#[doc(hidden)]
pub mod numeric;

use std::any::Any;
use std::ops::RangeInclusive;
use std::sync::Arc;

pub use arbitrary_impls::Arbitrary;
pub use char_table::Charset;
pub use collections::{
    btree_map, btree_set, hash_map, hash_set, unique_vec, unique_vec_by, vec, wtf16_units, LenRange,
};
pub use combinators::{
    constant_from, frequency, lazy, one_of, recursive, recursive_with_depth, tuple, TupleGen,
    DEFAULT_RECURSIVE_MAX_DEPTH,
};
pub use numeric::{Float32Spec, Float64Spec, CANONICAL_NAN_BITS};

use crate::source::ChoiceSource;
use crate::tape::{DrawAbort, SpanKind};
use collections::{draw_bytes, draw_char, draw_char_range, draw_collection_elements, draw_string};
use numeric::{
    checked_int_bounds, checked_int_origin, draw_bool, draw_float32, draw_float64, draw_int_i128,
    draw_int_i128_range, draw_int_u128_range,
};

type GenFn<T> = dyn Fn(&mut ChoiceSource) -> Result<T, DrawAbort> + Send + Sync;
type WrapFn<T> = dyn Fn(Gen<T>) -> Gen<T> + Send + Sync;

/// First-class, cloneable choice-tape generator producing values of type T.
pub struct Gen<T> {
    runner: Arc<GenFn<T>>,
    meta: Option<Arc<dyn Any + Send + Sync>>,
    /// Re-applies the `filter`, `edges` and `label` calls made after `meta` was set, so a
    /// builder method that rebuilds the base generator keeps them.
    wrap: Option<Arc<WrapFn<T>>>,
}

impl<T> Clone for Gen<T> {
    fn clone(&self) -> Self {
        Self {
            runner: Arc::clone(&self.runner),
            meta: self.meta.as_ref().map(Arc::clone),
            wrap: self.wrap.as_ref().map(Arc::clone),
        }
    }
}

impl<T: 'static> Gen<T> {
    /// Builds a generator from a closure that draws from a [`ChoiceSource`].
    ///
    /// Record every choice with [`ChoiceSource::draw_atom`] (or a draw helper), so shrinking and
    /// replay tokens can see and reproduce it; choices made any other way are invisible to both.
    /// Prefer [`Gen::map`], [`Gen::filter`] and [`Gen::flat_map`] where they express the
    /// generator: they compose existing generators and keep your wrappers intact.
    ///
    /// ```
    /// use tear_pbt_core::{ChoiceSource, DrawAbort, Gen};
    ///
    /// // A die: one choice atom in 0..6, shifted to 1..=6.
    /// let die = Gen::<u32>::from_fn(|src: &mut ChoiceSource| -> Result<u32, DrawAbort> {
    ///     src.draw_atom(6, 0).map(|n| n as u32 + 1)
    /// });
    /// ```
    pub fn from_fn<F>(f: F) -> Self
    where
        F: Fn(&mut ChoiceSource) -> Result<T, DrawAbort> + Send + Sync + 'static,
    {
        Self {
            runner: Arc::new(f),
            meta: None,
            wrap: None,
        }
    }

    pub(crate) fn with_meta<F, M>(meta: M, f: F) -> Self
    where
        F: Fn(&mut ChoiceSource) -> Result<T, DrawAbort> + Send + Sync + 'static,
        M: Any + Send + Sync + 'static,
    {
        Self {
            runner: Arc::new(f),
            meta: Some(Arc::new(meta)),
            wrap: None,
        }
    }

    fn get_meta<M: Any + Clone>(&self) -> Option<M> {
        self.meta.as_ref()?.downcast_ref::<M>().cloned()
    }

    /// The settings a builder method changes, or a panic naming the method when this generator
    /// was mapped or composed instead of built by `constructors`.
    fn builder_meta<M: Any + Clone>(&self, method: &str, constructors: &str) -> M {
        self.get_meta::<M>().unwrap_or_else(|| {
            panic!(
                "Gen::{method} only applies to generators created with {constructors} directly; \
                 this generator was mapped or composed"
            )
        })
    }

    /// Applies this generator's `filter`, `edges` and `label` calls to `base`, a rebuilt
    /// version of the generator they were made on.
    fn rewrap(&self, base: Gen<T>) -> Gen<T> {
        match &self.wrap {
            Some(w) => w(base),
            None => base,
        }
    }

    /// Wraps this generator's runner in `outer`, keeping `meta` so builder methods still work,
    /// and records `again` to re-apply it when a builder method rebuilds the base.
    fn wrapped<F, W>(self, outer: F, again: W) -> Gen<T>
    where
        F: Fn(&Gen<T>, &mut ChoiceSource) -> Result<T, DrawAbort> + Send + Sync + 'static,
        W: Fn(Gen<T>) -> Gen<T> + Send + Sync + 'static,
    {
        let meta = self.meta.clone();
        let wrap: Arc<WrapFn<T>> = match self.wrap.clone() {
            Some(prev) => Arc::new(move |base| again(prev(base))),
            None => Arc::new(again),
        };
        let inner = Gen {
            runner: Arc::clone(&self.runner),
            meta: None,
            wrap: None,
        };
        Gen {
            runner: Arc::new(move |src| outer(&inner, src)),
            meta,
            wrap: Some(wrap),
        }
    }

    /// Executes the generator on ChoiceSource without adding an outer Arg span.
    #[inline]
    pub fn draw(&self, src: &mut ChoiceSource) -> Result<T, DrawAbort> {
        (self.runner)(src)
    }

    /// Executes the generator as a top-level property argument wrapped in SpanKind::Arg (§4.1).
    #[inline]
    pub fn draw_arg(&self, src: &mut ChoiceSource) -> Result<T, DrawAbort> {
        let sp = src.begin_span(SpanKind::Arg);
        let res = (self.runner)(src);
        src.end_span(sp);
        // A draw can cross the span cap after its last atom (zero-atom spans at the end), in
        // which case no draw_atom ever aborts. Report it here so every top-level caller
        // (sample, property trials, regenerate) sees DataTooLarge instead of encoding the tape.
        // Overflow also wins over an error: a filter that exhausts its tries after crossing the
        // cap is too large, not merely rejected.
        if src.spans_overflowed() {
            return Err(DrawAbort::DataTooLarge);
        }
        res
    }

    /// Pure mapping combinator adding zero atoms and zero spans (§4.7).
    pub fn map<U: 'static, F>(self, f: F) -> Gen<U>
    where
        F: Fn(T) -> U + Send + Sync + 'static,
    {
        Gen::from_fn(move |src| self.draw(src).map(&f))
    }

    /// Filters generated values up to 16 attempts before raising FilterRejected (§4.7).
    pub fn filter<P>(self, pred: P) -> Gen<T>
    where
        P: Fn(&T) -> bool + Send + Sync + 'static,
    {
        self.filter_with_tries(16, pred)
    }

    /// Filters generated values up to max_tries attempts, wrapping each try in SpanKind::Alt (§4.7).
    pub fn filter_with_tries<P>(self, max_tries: usize, pred: P) -> Gen<T>
    where
        P: Fn(&T) -> bool + Send + Sync + 'static,
    {
        self.filter_arc(max_tries, Arc::new(pred))
    }

    fn filter_arc(self, max_tries: usize, pred: Arc<dyn Fn(&T) -> bool + Send + Sync>) -> Gen<T> {
        let again = Arc::clone(&pred);
        self.wrapped(
            move |inner, src| {
                for _ in 0..max_tries {
                    let mark = src.labels().len();
                    let sp = src.begin_span(SpanKind::Alt);
                    // The crossing span is recorded but begin_span cannot fail, so stop the
                    // retry loop here: with zero-atom generators it would otherwise keep
                    // allocating spans and calling the predicate past the cap.
                    if src.spans_overflowed() {
                        src.end_span(sp);
                        return Err(DrawAbort::DataTooLarge);
                    }
                    let res = inner.draw(src);
                    src.end_span(sp);
                    if src.spans_overflowed() {
                        return Err(DrawAbort::DataTooLarge);
                    }
                    let val = res?;
                    if pred(&val) {
                        return Ok(val);
                    }
                    src.truncate_labels(mark);
                }
                Err(DrawAbort::FilterRejected)
            },
            move |base| base.filter_arc(max_tries, Arc::clone(&again)),
        )
    }

    /// Switches the 1-in-8 edge bias on or off for every draw inside this generator (§4.1, §4.7
    /// item 9). Edges are on by default; the innermost `edges` wins. Adds no atoms or spans.
    pub fn edges(self, enabled: bool) -> Gen<T> {
        self.wrapped(
            move |inner, src| {
                let prev = src.set_bias_enabled(enabled);
                let res = inner.draw(src);
                src.set_bias_enabled(prev);
                res
            },
            move |base| base.edges(enabled),
        )
    }

    /// Records `name` as a label each time this generator is drawn, as `cx.collect(name)` would
    /// (§4.7 item 10). Adds no atoms or spans.
    pub fn label(self, name: impl Into<String>) -> Gen<T> {
        let name: String = name.into();
        let again = name.clone();
        self.wrapped(
            move |inner, src| {
                let val = inner.draw(src)?;
                src.push_label(&name);
                Ok(val)
            },
            move |base| base.label(again.clone()),
        )
    }

    /// Monadic bind / flat_map combinator wrapped in SpanKind::Alt (§4.7).
    pub fn flat_map<U: 'static, F>(self, f: F) -> Gen<U>
    where
        F: Fn(T) -> Gen<U> + Send + Sync + 'static,
    {
        Gen::from_fn(move |src| {
            let sp = src.begin_span(SpanKind::Alt);
            let res = self.draw(src).and_then(|a| f(a).draw(src));
            src.end_span(sp);
            res
        })
    }

    /// Alias for flat_map.
    pub fn bind<U: 'static, F>(self, f: F) -> Gen<U>
    where
        F: Fn(T) -> Gen<U> + Send + Sync + 'static,
    {
        self.flat_map(f)
    }

    /// Overrides max_depth on a generator constructed with gen::recursive (§4.7).
    pub fn max_depth(self, max_depth: usize) -> Self {
        let meta = self
            .get_meta::<combinators::RecursiveMeta<T>>()
            .expect("Gen::max_depth requires a generator created with gen::recursive");
        self.rewrap(combinators::build_recursive_with_meta(meta, max_depth))
    }
}

const STRING_GENERATORS: &str =
    "gen::string() (or gen::ascii(), gen::ascii_printable(), gen::alphanumeric())";
const BYTES_GENERATORS: &str = "gen::bytes() or gen::bytes_len()";
const F64_GENERATORS: &str = "gen::f64() or gen::f64_range()";
const F32_GENERATORS: &str = "gen::f32() or gen::f32_range()";

#[derive(Clone, Copy)]
struct StringCfg {
    min_len: usize,
    max_len: usize,
    charset: Charset,
    /// Whether `max_len` set the cap, so a later `min_len` may not quietly raise it.
    max_len_set: bool,
}

fn build_string_gen(cfg: StringCfg) -> Gen<String> {
    Gen::with_meta(cfg, move |src| {
        draw_string(src, cfg.min_len, cfg.max_len, cfg.charset)
    })
}

impl Gen<String> {
    /// The shortest string this generator draws. A minimum above the current cap raises the
    /// cap, unless `.max_len(n)` set it.
    pub fn min_len(self, min_len: usize) -> Self {
        let mut cfg = self.builder_meta::<StringCfg>("min_len", STRING_GENERATORS);
        if min_len > cfg.max_len {
            assert!(
                !cfg.max_len_set,
                "Gen::min_len({min_len}) must be <= max_len ({})",
                cfg.max_len
            );
            cfg.max_len = min_len;
        }
        cfg.min_len = min_len;
        self.rewrap(build_string_gen(cfg))
    }

    /// The longest string this generator draws.
    pub fn max_len(self, max_len: usize) -> Self {
        let cfg = self.builder_meta::<StringCfg>("max_len", STRING_GENERATORS);
        assert!(
            max_len >= cfg.min_len,
            "Gen::max_len({max_len}) must be >= min_len ({})",
            cfg.min_len
        );
        let cfg = StringCfg {
            max_len,
            max_len_set: true,
            ..cfg
        };
        self.rewrap(build_string_gen(cfg))
    }

    /// The characters this generator draws from.
    pub fn charset(self, charset: Charset) -> Self {
        let cfg = self.builder_meta::<StringCfg>("charset", STRING_GENERATORS);
        self.rewrap(build_string_gen(StringCfg { charset, ..cfg }))
    }
}

#[derive(Clone, Copy)]
struct BytesCfg {
    min_len: usize,
    max_len: usize,
    /// Whether `max_len` set the cap, so a later `min_len` may not quietly raise it.
    max_len_set: bool,
}

fn build_bytes_gen(cfg: BytesCfg) -> Gen<Vec<u8>> {
    Gen::with_meta(cfg, move |src| draw_bytes(src, cfg.min_len, cfg.max_len))
}

impl Gen<Vec<u8>> {
    /// The shortest byte vector this generator draws. A minimum above the current cap raises
    /// the cap, unless `.max_len(n)` or an explicit `bytes_len` upper bound set it.
    pub fn min_len(self, min_len: usize) -> Self {
        let mut cfg = self.builder_meta::<BytesCfg>("min_len", BYTES_GENERATORS);
        if min_len > cfg.max_len {
            assert!(
                !cfg.max_len_set,
                "Gen::min_len({min_len}) must be <= max_len ({})",
                cfg.max_len
            );
            cfg.max_len = min_len;
        }
        cfg.min_len = min_len;
        self.rewrap(build_bytes_gen(cfg))
    }

    /// The longest byte vector this generator draws.
    pub fn max_len(self, max_len: usize) -> Self {
        let cfg = self.builder_meta::<BytesCfg>("max_len", BYTES_GENERATORS);
        assert!(
            max_len >= cfg.min_len,
            "Gen::max_len({max_len}) must be >= min_len ({})",
            cfg.min_len
        );
        let cfg = BytesCfg {
            max_len,
            max_len_set: true,
            ..cfg
        };
        self.rewrap(build_bytes_gen(cfg))
    }
}

fn build_f64_gen(spec: Float64Spec) -> Gen<f64> {
    Gen::with_meta(spec, move |src| draw_float64(src, spec))
}

impl Gen<f64> {
    /// Whether this generator may draw NaN.
    pub fn allow_nan(self, allow: bool) -> Self {
        let mut spec = self.builder_meta::<Float64Spec>("allow_nan", F64_GENERATORS);
        spec.allow_nan = allow;
        self.rewrap(build_f64_gen(spec))
    }

    /// Whether this generator may draw an infinity.
    pub fn allow_infinity(self, allow: bool) -> Self {
        let mut spec = self.builder_meta::<Float64Spec>("allow_infinity", F64_GENERATORS);
        spec.allow_infinity = allow;
        self.rewrap(build_f64_gen(spec))
    }

    /// Whether this generator may draw negative zero.
    pub fn allow_neg_zero(self, allow: bool) -> Self {
        let mut spec = self.builder_meta::<Float64Spec>("allow_neg_zero", F64_GENERATORS);
        spec.allow_neg_zero = allow;
        self.rewrap(build_f64_gen(spec))
    }
}

fn build_f32_gen(spec: Float32Spec) -> Gen<f32> {
    Gen::with_meta(spec, move |src| draw_float32(src, spec))
}

impl Gen<f32> {
    /// Whether this generator may draw NaN.
    pub fn allow_nan(self, allow: bool) -> Self {
        let mut spec = self.builder_meta::<Float32Spec>("allow_nan", F32_GENERATORS);
        spec.allow_nan = allow;
        self.rewrap(build_f32_gen(spec))
    }

    /// Whether this generator may draw an infinity.
    pub fn allow_infinity(self, allow: bool) -> Self {
        let mut spec = self.builder_meta::<Float32Spec>("allow_infinity", F32_GENERATORS);
        spec.allow_infinity = allow;
        self.rewrap(build_f32_gen(spec))
    }

    /// Whether this generator may draw negative zero.
    pub fn allow_neg_zero(self, allow: bool) -> Self {
        let mut spec = self.builder_meta::<Float32Spec>("allow_neg_zero", F32_GENERATORS);
        spec.allow_neg_zero = allow;
        self.rewrap(build_f32_gen(spec))
    }
}

/// Emits value without consuming any ChoiceAtoms or Spans (§4.7).
pub fn constant<T: Clone + Send + Sync + 'static>(value: T) -> Gen<T> {
    Gen::from_fn(move |_| Ok(value.clone()))
}

/// Switches edge bias on or off for every draw inside `g` (§4.7 item 9); same as `g.edges(enabled)`.
pub fn edges<T: 'static>(g: Gen<T>, enabled: bool) -> Gen<T> {
    g.edges(enabled)
}

/// Records `name` as a label each time `g` is drawn (§4.7 item 10); same as `g.label(name)`.
pub fn label<T: 'static>(name: impl Into<String>, g: Gen<T>) -> Gen<T> {
    g.label(name)
}

/// Fair boolean generator (p = 0.5, shrinks true -> false) (§4.2).
pub fn bool() -> Gen<bool> {
    Gen::from_fn(|src| draw_bool(src, 0.5))
}

/// Biased boolean generator with probability p of true (§4.2).
pub fn bool_with_prob(p: f64) -> Gen<bool> {
    assert!(
        (0.0..=1.0).contains(&p),
        "bool probability p must be in [0.0, 1.0]"
    );
    Gen::from_fn(move |src| draw_bool(src, p))
}

macro_rules! def_int_gen {
    ($fn_name:ident, $ty:ty) => {
        pub fn $fn_name(range: RangeInclusive<$ty>) -> Gen<$ty> {
            let (start, end) = checked_int_bounds(*range.start(), *range.end());
            let min_v = start as i128;
            let max_v = end as i128;
            Gen::with_meta((min_v, max_v), move |src| {
                draw_int_i128(src, min_v, max_v, None, None).map(|v| v as $ty)
            })
        }

        impl Gen<$ty> {
            pub fn origin(self, orig: $ty) -> Self {
                let (min_v, max_v) = self
                    .get_meta::<(i128, i128)>()
                    .expect("origin() requires a range-constructed integer generator");
                let orig_v = checked_int_origin(min_v, max_v, orig as i128);
                self.rewrap(Gen::with_meta((min_v, max_v), move |src| {
                    draw_int_i128(src, min_v, max_v, Some(orig_v), None).map(|v| v as $ty)
                }))
            }
        }
    };
}

def_int_gen!(i8_range, i8);
def_int_gen!(i16_range, i16);
def_int_gen!(i32_range, i32);
def_int_gen!(i64_range, i64);
def_int_gen!(u8_range, u8);
def_int_gen!(u16_range, u16);
def_int_gen!(u32_range, u32);
def_int_gen!(u64_range, u64);
def_int_gen!(isize_range, isize);
def_int_gen!(usize_range, usize);

macro_rules! def_wide_int_gen {
    ($fn_name:ident, $ty:ty, $draw:ident) => {
        pub fn $fn_name(range: RangeInclusive<$ty>) -> Gen<$ty> {
            let (min_v, max_v) = checked_int_bounds(*range.start(), *range.end());
            Gen::with_meta((min_v, max_v), move |src| $draw(src, min_v, max_v, None))
        }

        impl Gen<$ty> {
            pub fn origin(self, orig: $ty) -> Self {
                let (min_v, max_v) = self
                    .get_meta::<($ty, $ty)>()
                    .expect("origin() requires a range-constructed integer generator");
                let orig = checked_int_origin(min_v, max_v, orig);
                self.rewrap(Gen::with_meta((min_v, max_v), move |src| {
                    $draw(src, min_v, max_v, Some(orig))
                }))
            }
        }
    };
}

def_wide_int_gen!(i128_range, i128, draw_int_i128_range);
def_wide_int_gen!(u128_range, u128, draw_int_u128_range);

pub fn f64() -> Gen<f64> {
    build_f64_gen(Float64Spec::default())
}

pub fn f64_range(range: RangeInclusive<f64>) -> Gen<f64> {
    let (min, max) = (*range.start(), *range.end());
    assert!(
        min.is_finite() && max.is_finite() && min <= max,
        "float bounds must be finite with min <= max"
    );
    build_f64_gen(Float64Spec {
        min,
        max,
        ..Float64Spec::default()
    })
}

pub fn f32() -> Gen<f32> {
    build_f32_gen(Float32Spec::default())
}

pub fn f32_range(range: RangeInclusive<f32>) -> Gen<f32> {
    let (min, max) = (*range.start(), *range.end());
    assert!(
        min.is_finite() && max.is_finite() && min <= max,
        "float bounds must be finite with min <= max"
    );
    build_f32_gen(Float32Spec {
        min,
        max,
        ..Float32Spec::default()
    })
}

pub fn bytes() -> Gen<Vec<u8>> {
    build_bytes_gen(BytesCfg {
        min_len: 0,
        max_len: 64,
        max_len_set: false,
    })
}

pub fn bytes_len(len: impl LenRange) -> Gen<Vec<u8>> {
    let max_len_set = len.has_upper_bound();
    let (min_len, max_len) = len.into_bounds(64);
    build_bytes_gen(BytesCfg {
        min_len,
        max_len,
        max_len_set,
    })
}

pub fn string() -> Gen<String> {
    build_string_gen(StringCfg {
        min_len: 0,
        max_len: 64,
        charset: Charset::Unicode,
        max_len_set: false,
    })
}

pub fn ascii() -> Gen<String> {
    string().charset(Charset::Ascii)
}

pub fn ascii_printable() -> Gen<String> {
    string().charset(Charset::AsciiPrintable)
}

pub fn alphanumeric() -> Gen<String> {
    string().charset(Charset::Alphanumeric)
}

pub fn char_from(charset: Charset) -> Gen<char> {
    Gen::from_fn(move |src| draw_char(src, charset))
}

/// Any Unicode scalar character: the same as `char_from(Charset::Unicode)` (§4.5).
pub fn char() -> Gen<char> {
    char_from(Charset::Unicode)
}

/// Character generator over a contiguous scalar-value range (§4.5).
///
/// The range runs from `start` to `end` and skips the UTF-16 surrogate gap
/// (U+D800..=U+DFFF), so every draw is a Unicode scalar value. Shrinks toward `start`.
///
/// ```
/// use tear_pbt_core::gen;
///
/// let lower = gen::char_range('a'..='z');
/// let emoji = gen::char_range('\u{1F600}'..='\u{1F64F}');
/// # let _ = (lower, emoji);
/// ```
pub fn char_range(range: RangeInclusive<char>) -> Gen<char> {
    let (start, end) = (*range.start(), *range.end());
    assert!(start <= end, "char range start must be <= end");
    Gen::from_fn(move |src| draw_char_range(src, start, end))
}

pub fn option<T: 'static>(inner: Gen<T>) -> Gen<Option<T>> {
    frequency([
        (1, Gen::<Option<T>>::from_fn(|_| Ok(None))),
        (4, inner.map(Some)),
    ])
}

/// Draws a `String` of characters from `ch`, with a length from `len` (§4.5).
///
/// `len` accepts the same forms as `gen::vec`'s, and counts characters; without an upper
/// bound it defaults to 64. Shrinks toward fewer, simpler characters.
///
/// ```
/// use tear_pbt_core::gen;
///
/// let digits = gen::string_of(gen::char_range('0'..='9'), 3..=8);
/// # let _ = digits;
/// ```
pub fn string_of(ch: Gen<char>, len: impl LenRange) -> Gen<String> {
    let (min_len, max_len) = len.into_bounds(64);
    Gen::from_fn(move |src| {
        let chars = draw_collection_elements(src, min_len, max_len, |s| ch.draw(s), |_| true)?;
        Ok(chars.into_iter().collect())
    })
}

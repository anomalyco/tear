//! Primitive boolean, integer, and IEEE-754 float32/float64 generators (§4.2–§4.4).

use std::cmp::Ordering;
use std::marker::PhantomData;
use std::ops::Neg;

use crate::prng::SplitMix64;
use crate::source::ChoiceSource;
use crate::tape::{DrawAbort, SpanKind};

const CANONICAL_NAN64_BITS: u64 = 0x7FF8_0000_0000_0000;
const CANONICAL_NAN32_BITS: u64 = 0x7FC0_0000;

/// Canonical IEEE-754 quiet NaN bit pattern (§4.4).
pub const CANONICAL_NAN_BITS: u64 = CANONICAL_NAN64_BITS;

const INT_EDGE_CONSTANTS: [i128; 11] = [
    1,
    -1,
    127,
    -128,
    255,
    32767,
    -32768,
    65535,
    2_147_483_647,
    -2_147_483_648,
    4_294_967_295,
];

/// Additional edge cases for signed ranges wider than 64 bits.
const WIDE_I128_EDGES: [i128; 7] = [
    i64::MAX as i128,
    i64::MIN as i128,
    u64::MAX as i128,
    1 << 96,
    -(1 << 96),
    i128::MAX,
    i128::MIN,
];

/// Edge cases for unsigned ranges, including the 64- and 128-bit bounds.
const WIDE_U128_EDGES: [u128; 8] = [
    1,
    127,
    255,
    32_767,
    65_535,
    u64::MAX as u128,
    1 << 127,
    u128::MAX,
];

// Origin, bounds and neighbors, plus the largest built-in constant list (wide signed).
const INLINE_INT_EDGES: usize = 5 + INT_EDGE_CONSTANTS.len() + WIDE_I128_EDGES.len();

/// Draws a boolean with probability p of true (§4.2).
pub fn draw_bool(src: &mut ChoiceSource, p: f64) -> Result<bool, DrawAbort> {
    if p <= 0.0 {
        src.draw_atom(1, 0)?;
        return Ok(false);
    }
    if p >= 1.0 {
        src.draw_atom(1, 0)?;
        return Ok(true);
    }
    if p == 0.5 || !src.is_exploring() {
        return Ok(src.draw_atom(2, 0)? == 1);
    }
    let rng = src.rng_mut().expect("exploring source has rng");
    let b = u64::from(rng.chance(p));
    src.record_explored_atom(b, 2, 0)?;
    Ok(b == 1)
}

/// Draws a mathematical integer in [min_val, max_val] with max_val - min_val <= u64::MAX (§4.3).
pub fn draw_int_i128(
    src: &mut ChoiceSource,
    min_val: i128,
    max_val: i128,
    origin: Option<i128>,
    custom_edges: Option<&[i128]>,
) -> Result<i128, DrawAbort> {
    assert!(min_val <= max_val, "integer min_val must be <= max_val");
    let span = (max_val - min_val) as u128;
    assert!(
        span <= u128::from(u64::MAX),
        "integer span exceeds 2^64 - 1"
    );
    let orig = checked_origin_i128(min_val, max_val, origin);
    let z = (orig - min_val) as u64;
    let offset = draw_narrow_offset(src, narrow_width(span), z, |rng| {
        let extra = custom_edges.unwrap_or(&INT_EDGE_CONSTANTS);
        let chosen = pick_integer_edge(
            rng,
            min_val,
            max_val,
            orig,
            [orig.checked_add(1), orig.checked_sub(1)],
            extra.iter().copied(),
        );
        (chosen - min_val) as u64
    })?;
    Ok(min_val + i128::from(offset))
}

/// Draws an `i128` over any range: one atom when the span fits 64 bits, otherwise a
/// `SpanKind::Custom` span over a high and low atom (§4.3).
pub fn draw_int_i128_range(
    src: &mut ChoiceSource,
    min_val: i128,
    max_val: i128,
    origin: Option<i128>,
) -> Result<i128, DrawAbort> {
    assert!(min_val <= max_val, "integer min_val must be <= max_val");
    let span = (max_val as u128).wrapping_sub(min_val as u128);
    if span <= u128::from(u64::MAX) {
        return draw_int_i128(src, min_val, max_val, origin, None);
    }
    let orig = checked_origin_i128(min_val, max_val, origin);
    let z = (orig as u128).wrapping_sub(min_val as u128);
    let offset = draw_wide_offset(src, span, z, |rng| {
        let chosen = pick_integer_edge(
            rng,
            min_val,
            max_val,
            orig,
            [orig.checked_add(1), orig.checked_sub(1)],
            INT_EDGE_CONSTANTS.iter().chain(&WIDE_I128_EDGES).copied(),
        );
        (chosen as u128).wrapping_sub(min_val as u128)
    })?;
    Ok(min_val.wrapping_add(offset as i128))
}

/// Draws a `u128` over any range: one atom when the span fits 64 bits, otherwise a
/// `SpanKind::Custom` span over a high and low atom (§4.3).
pub fn draw_int_u128_range(
    src: &mut ChoiceSource,
    min_val: u128,
    max_val: u128,
    origin: Option<u128>,
) -> Result<u128, DrawAbort> {
    assert!(min_val <= max_val, "integer min_val must be <= max_val");
    let span = max_val - min_val;
    let orig = origin.unwrap_or_else(|| 0u128.clamp(min_val, max_val));
    assert!(
        min_val <= orig && orig <= max_val,
        "integer origin outside [min_val, max_val]"
    );
    let origin_offset = orig - min_val;
    let pick_edge = |rng: &mut SplitMix64| {
        let chosen = pick_integer_edge(
            rng,
            min_val,
            max_val,
            orig,
            [orig.checked_add(1), orig.checked_sub(1)],
            WIDE_U128_EDGES.iter().copied(),
        );
        chosen - min_val
    };
    if span <= u128::from(u64::MAX) {
        let offset = draw_narrow_offset(src, narrow_width(span), origin_offset as u64, |rng| {
            pick_edge(rng) as u64
        })?;
        return Ok(min_val + u128::from(offset));
    }
    let offset = draw_wide_offset(src, span, origin_offset, pick_edge)?;
    Ok(min_val + offset)
}

/// Checks an integer range when its generator is built, so an inverted one fails at the call
/// site rather than on the first draw. Returns the bounds unchanged.
pub(crate) fn checked_int_bounds<T: PartialOrd>(min: T, max: T) -> (T, T) {
    assert!(min <= max, "integer min_val must be <= max_val");
    (min, max)
}

/// Checks at construction that an origin sits in the range it was given, before any draw.
pub(crate) fn checked_int_origin<T: PartialOrd + Copy>(min: T, max: T, orig: T) -> T {
    assert!(
        min <= orig && orig <= max,
        "integer origin outside [min_val, max_val]"
    );
    orig
}

fn checked_origin_i128(min_val: i128, max_val: i128, origin: Option<i128>) -> i128 {
    let orig = origin.unwrap_or_else(|| 0i128.clamp(min_val, max_val));
    assert!(
        min_val <= orig && orig <= max_val,
        "integer origin outside [min_val, max_val]"
    );
    orig
}

/// `draw_atom`'s width for a span of `span` (0 denotes 2^64).
fn narrow_width(span: u128) -> u64 {
    if span == u128::from(u64::MAX) {
        0
    } else {
        (span + 1) as u64
    }
}

/// Picks from the first occurrence of each in-range candidate (§4.3).
fn pick_integer_edge<T: Copy + Ord>(
    rng: &mut SplitMix64,
    min: T,
    max: T,
    origin: T,
    [successor, predecessor]: [Option<T>; 2],
    extra: impl Iterator<Item = T>,
) -> T {
    let mut candidates = [Some(origin), Some(min), Some(max), successor, predecessor]
        .into_iter()
        .flatten()
        .chain(extra)
        .filter(|&candidate| min <= candidate && candidate <= max);
    let mut edges = [origin; INLINE_INT_EDGES];
    let mut len = 0;
    for candidate in candidates.by_ref() {
        if edges[..len].contains(&candidate) {
            continue;
        }
        if len == edges.len() {
            // Only a custom edge slice can overflow. Keep the full prefix in order.
            let mut overflow = Vec::with_capacity(len + 1);
            overflow.extend_from_slice(&edges);
            overflow.push(candidate);
            for candidate in candidates {
                if !overflow.contains(&candidate) {
                    overflow.push(candidate);
                }
            }
            return overflow[rng.below(overflow.len() as u64) as usize];
        }
        edges[len] = candidate;
        len += 1;
    }
    // The validated origin is always in range, even if the custom slice is empty.
    edges[rng.below(len as u64) as usize]
}

fn draw_narrow_offset(
    src: &mut ChoiceSource,
    width: u64,
    z: u64,
    pick_edge: impl FnOnce(&mut SplitMix64) -> u64,
) -> Result<u64, DrawAbort> {
    if width == 1 {
        src.draw_atom(1, 0)?;
        return Ok(0);
    }
    if src.is_exploring() && src.bias_enabled() && src.rng_mut().unwrap().below(8) == 0 {
        let chosen = pick_edge(src.rng_mut().unwrap());
        src.record_explored_atom(chosen, width, z)?;
        return Ok(chosen);
    }
    src.draw_atom(width, z)
}

fn wide_hi_width(hi_max: u64) -> u64 {
    if hi_max == u64::MAX {
        0
    } else {
        hi_max + 1
    }
}

fn wide_lo_width(hi_max: u64, lo_max: u64, hi: u64) -> u64 {
    if hi < hi_max {
        0
    } else {
        lo_max.wrapping_add(1)
    }
}

/// The low atom's shrink target inside `hi`'s bucket of the offset `hi * 2^64 + lo`.
///
/// The origin's bucket (`hi == hi_z`) shrinks its low half toward `lo_z`; a bucket below it
/// shrinks upward, toward the origin, so its low half stops at `u64::MAX`; a bucket above it
/// shrinks downward to `0`. Each target is below the atom's width: a bucket below `hi_z` is
/// necessarily below `hi_max`, where the width is the whole `u64` range.
fn wide_lo_shrink_toward(hi: u64, hi_z: u64, lo_z: u64) -> u64 {
    match hi.cmp(&hi_z) {
        Ordering::Less => u64::MAX,
        Ordering::Equal => lo_z,
        Ordering::Greater => 0,
    }
}

/// Draws a value in [0, span] where span > u64::MAX as a `SpanKind::Custom` high/low pair.
fn draw_wide_offset(
    src: &mut ChoiceSource,
    span: u128,
    origin_offset: u128,
    pick_edge: impl FnOnce(&mut SplitMix64) -> u128,
) -> Result<u128, DrawAbort> {
    assert!(
        span > u128::from(u64::MAX),
        "wide integer span must exceed 2^64 - 1"
    );
    assert!(
        origin_offset <= span,
        "integer origin outside [min_val, max_val]"
    );
    let sp = src.begin_span(SpanKind::Custom);
    let res = draw_wide_offset_inner(src, span, origin_offset, pick_edge);
    src.end_span(sp);
    res
}

fn draw_wide_offset_inner(
    src: &mut ChoiceSource,
    span: u128,
    origin_offset: u128,
    pick_edge: impl FnOnce(&mut SplitMix64) -> u128,
) -> Result<u128, DrawAbort> {
    let hi_max = (span >> 64) as u64;
    let lo_max = span as u64;
    let hi_z = (origin_offset >> 64) as u64;
    let lo_z = origin_offset as u64;
    if src.is_exploring() && src.bias_enabled() && src.rng_mut().unwrap().below(8) == 0 {
        let chosen = pick_edge(src.rng_mut().unwrap());
        record_wide_atoms(src, hi_max, lo_max, chosen, hi_z, lo_z)?;
        return Ok(chosen);
    }
    if src.is_exploring() {
        // A uniform offset over [0, span]: the top `hi` bucket only holds `0..=lo_max`, so two
        // independent draws would over-weight it (for `0..=2^64` they would draw the single value
        // 2^64 on half of all trials). Rejection sampling keeps every offset equally likely; at
        // least half of the draws are accepted because `span > u64::MAX` leaves `hi_max >= 1`.
        let hi_width = wide_hi_width(hi_max);
        let (hi, lo) = {
            let rng = src.rng_mut().expect("exploring source has rng");
            loop {
                let hi = rng.below(hi_width);
                let lo = rng.next_u64();
                if hi < hi_max || lo <= lo_max {
                    break (hi, lo);
                }
            }
        };
        src.record_explored_atom(hi, hi_width, hi_z)?;
        src.record_explored_atom(
            lo,
            wide_lo_width(hi_max, lo_max, hi),
            wide_lo_shrink_toward(hi, hi_z, lo_z),
        )?;
        return Ok((u128::from(hi) << 64) | u128::from(lo));
    }
    let hi = src.draw_atom(wide_hi_width(hi_max), hi_z)?;
    let lo = src.draw_atom(
        wide_lo_width(hi_max, lo_max, hi),
        wide_lo_shrink_toward(hi, hi_z, lo_z),
    )?;
    Ok((u128::from(hi) << 64) | u128::from(lo))
}

fn record_wide_atoms(
    src: &mut ChoiceSource,
    hi_max: u64,
    lo_max: u64,
    offset: u128,
    hi_z: u64,
    lo_z: u64,
) -> Result<(), DrawAbort> {
    let hi = (offset >> 64) as u64;
    let lo = offset as u64;
    src.record_explored_atom(hi, wide_hi_width(hi_max), hi_z)?;
    src.record_explored_atom(
        lo,
        wide_lo_width(hi_max, lo_max, hi),
        wide_lo_shrink_toward(hi, hi_z, lo_z),
    )?;
    Ok(())
}

/// Bit layout and value conversions for an IEEE-754 binary float (binary32 or binary64).
trait FloatFmt: Copy + PartialOrd + Neg<Output = Self> {
    const MANT_BITS: u32;
    const EXP_BIAS: u64;
    const SIGN_SHIFT: u32;
    const MANT_MASK: u64;
    const CANONICAL_NAN_BITS: u64;
    const ZERO: Self;
    const HALF: Self;
    const ONE: Self;
    const NEG_HALF: Self;
    const NEG_ONE: Self;
    const MIN_SUBNORMAL: Self;
    const MIN_NORMAL: Self;
    const MAX: Self;
    const INFINITY: Self;
    const NEG_INFINITY: Self;

    fn to_bits(self) -> u64;
    fn from_bits(bits: u64) -> Self;
    fn is_nan(self) -> bool;
    fn is_finite(self) -> bool;
}

impl FloatFmt for f64 {
    const MANT_BITS: u32 = 52;
    const EXP_BIAS: u64 = 1023;
    const SIGN_SHIFT: u32 = 63;
    const MANT_MASK: u64 = (1u64 << Self::MANT_BITS) - 1;
    const CANONICAL_NAN_BITS: u64 = CANONICAL_NAN64_BITS;
    const ZERO: Self = 0.0;
    const HALF: Self = 0.5;
    const ONE: Self = 1.0;
    const NEG_HALF: Self = -0.5;
    const NEG_ONE: Self = -1.0;
    const MIN_SUBNORMAL: Self = f64::from_bits(1);
    const MIN_NORMAL: Self = f64::MIN_POSITIVE;
    const MAX: Self = f64::MAX;
    const INFINITY: Self = f64::INFINITY;
    const NEG_INFINITY: Self = f64::NEG_INFINITY;

    fn to_bits(self) -> u64 {
        f64::to_bits(self)
    }
    fn from_bits(bits: u64) -> Self {
        f64::from_bits(bits)
    }
    fn is_nan(self) -> bool {
        f64::is_nan(self)
    }
    fn is_finite(self) -> bool {
        f64::is_finite(self)
    }
}

impl FloatFmt for f32 {
    const MANT_BITS: u32 = 23;
    const EXP_BIAS: u64 = 127;
    const SIGN_SHIFT: u32 = 31;
    const MANT_MASK: u64 = (1u64 << Self::MANT_BITS) - 1;
    const CANONICAL_NAN_BITS: u64 = CANONICAL_NAN32_BITS;
    const ZERO: Self = 0.0;
    const HALF: Self = 0.5;
    const ONE: Self = 1.0;
    const NEG_HALF: Self = -0.5;
    const NEG_ONE: Self = -1.0;
    const MIN_SUBNORMAL: Self = f32::from_bits(1);
    const MIN_NORMAL: Self = f32::MIN_POSITIVE;
    const MAX: Self = f32::MAX;
    const INFINITY: Self = f32::INFINITY;
    const NEG_INFINITY: Self = f32::NEG_INFINITY;

    fn to_bits(self) -> u64 {
        u64::from(f32::to_bits(self))
    }
    fn from_bits(bits: u64) -> Self {
        f32::from_bits(bits as u32)
    }
    fn is_nan(self) -> bool {
        f32::is_nan(self)
    }
    fn is_finite(self) -> bool {
        f32::is_finite(self)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct ExpBucket {
    is_zero: bool,
    e: u64,
    mant_lo: u64,
    mant_hi: u64,
}

#[inline]
pub fn f64_to_u64_canonical(x: f64) -> u64 {
    canonical_bits(x)
}

#[inline]
fn canonical_bits<F: FloatFmt>(x: F) -> u64 {
    if x.is_nan() {
        F::CANONICAL_NAN_BITS
    } else {
        x.to_bits()
    }
}

#[inline]
fn normalize_pos_zero<F: FloatFmt>(x: F) -> F {
    if x == F::ZERO {
        F::ZERO
    } else {
        x
    }
}

#[inline]
fn fmax<F: FloatFmt>(a: F, b: F) -> F {
    if a > b {
        a
    } else {
        b
    }
}

/// The exponent buckets of §4.4 step 2 for one magnitude interval, in simplicity order. `ZERO`
/// comes first when the interval holds `+0.0`. The normal exponents `normal_lo..=normal_hi` follow,
/// sorted by `(|e - bias|, 1 if e < bias else 0)`. The subnormal exponent `0` comes last. A draw
/// reads one bucket by index (`get`) or finds the index of one exponent (`index_of`). Neither
/// builds or sorts the list.
struct ExpBuckets<F: FloatFmt> {
    pos_lo: u64,
    bits_hi: u64,
    zero: bool,
    subnormal: bool,
    normal_lo: u64,
    normal_hi: u64,
    normal_len: u64,
    fmt: PhantomData<F>,
}

impl<F: FloatFmt> ExpBuckets<F> {
    fn new(mag_lo: F, mag_hi: F) -> Self {
        let bits_lo = canonical_bits(normalize_pos_zero(mag_lo));
        let bits_hi = canonical_bits(normalize_pos_zero(mag_hi));
        let pos_lo = bits_lo.max(1);
        let e_min = pos_lo >> F::MANT_BITS;
        let normal_lo = e_min.max(1);
        let normal_hi = bits_hi >> F::MANT_BITS;
        let has_positive = bits_hi > 0;
        Self {
            pos_lo,
            bits_hi,
            zero: bits_lo == 0,
            subnormal: has_positive && e_min == 0,
            normal_lo,
            normal_hi,
            normal_len: if has_positive && normal_hi >= normal_lo {
                normal_hi - normal_lo + 1
            } else {
                0
            },
            fmt: PhantomData,
        }
    }

    fn len(&self) -> u64 {
        u64::from(self.zero) + self.normal_len + u64::from(self.subnormal)
    }

    fn is_normal(&self, e: u64) -> bool {
        self.normal_len > 0 && (self.normal_lo..=self.normal_hi).contains(&e)
    }

    /// How many normal exponents lie closer than `d` to the bias.
    fn closer_than(&self, d: u64) -> u64 {
        if self.normal_len == 0 || d == 0 {
            return 0;
        }
        let lo = self.normal_lo.max(F::EXP_BIAS.saturating_sub(d - 1));
        let hi = self.normal_hi.min(F::EXP_BIAS + (d - 1));
        if hi >= lo {
            hi - lo + 1
        } else {
            0
        }
    }

    /// The normal exponent at position `k` (`k < normal_len`) of the sorted order.
    fn normal_at(&self, k: u64) -> u64 {
        // `closer_than` never decreases. The search keeps `closer_than(d) <= k <
        // closer_than(past)` and stops at `past == d + 1`. Then position `k` holds an exponent at
        // distance `d`. At one distance, the exponent above the bias comes first.
        let max_d = self
            .normal_lo
            .abs_diff(F::EXP_BIAS)
            .max(self.normal_hi.abs_diff(F::EXP_BIAS));
        let (mut d, mut past) = (0, max_d + 1);
        while past - d > 1 {
            let mid = d + (past - d) / 2;
            if self.closer_than(mid) <= k {
                d = mid;
            } else {
                past = mid;
            }
        }
        let above = F::EXP_BIAS + d;
        if self.is_normal(above) && k == self.closer_than(d) {
            above
        } else {
            F::EXP_BIAS - d
        }
    }

    fn get(&self, idx: u64) -> ExpBucket {
        assert!(
            idx < self.len(),
            "bucket {idx} out of range [0, {})",
            self.len()
        );
        let first_normal = u64::from(self.zero);
        if self.zero && idx == 0 {
            return ExpBucket {
                is_zero: true,
                e: 0,
                mant_lo: 0,
                mant_hi: 0,
            };
        }
        let e = if idx - first_normal < self.normal_len {
            self.normal_at(idx - first_normal)
        } else {
            0
        };
        let mut m_lo = if e == 0 { 1 } else { 0 };
        let mut m_hi = F::MANT_MASK;
        if e == (self.pos_lo >> F::MANT_BITS) {
            m_lo = m_lo.max(self.pos_lo & F::MANT_MASK);
        }
        if e == (self.bits_hi >> F::MANT_BITS) {
            m_hi = m_hi.min(self.bits_hi & F::MANT_MASK);
        }
        ExpBucket {
            is_zero: false,
            e,
            mant_lo: m_lo,
            mant_hi: m_hi,
        }
    }

    /// The index of the non-zero bucket with exponent `e`, which must be in the interval.
    fn index_of(&self, e: u64) -> u64 {
        debug_assert!(
            (e == 0 && self.subnormal) || self.is_normal(e),
            "exponent {e} is not in the interval"
        );
        if e == 0 {
            return self.len() - 1;
        }
        let d = e.abs_diff(F::EXP_BIAS);
        let mirror_first = e < F::EXP_BIAS && self.is_normal(F::EXP_BIAS + d);
        u64::from(self.zero) + self.closer_than(d) + u64::from(mirror_first)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum FloatClass {
    Finite,
    NegZero,
    PosInf,
    NegInf,
    Nan,
}

/// Bounds and special-value switches for the binary64 generator.
#[derive(Clone, Copy, Debug)]
pub struct Float64Spec {
    pub min: f64,
    pub max: f64,
    pub allow_nan: bool,
    pub allow_infinity: bool,
    pub allow_neg_zero: bool,
}

impl Default for Float64Spec {
    fn default() -> Self {
        Self {
            min: -f64::MAX,
            max: f64::MAX,
            allow_nan: false,
            allow_infinity: false,
            allow_neg_zero: true,
        }
    }
}

/// Bounds and special-value switches for the binary32 generator.
#[derive(Clone, Copy, Debug)]
pub struct Float32Spec {
    pub min: f32,
    pub max: f32,
    pub allow_nan: bool,
    pub allow_infinity: bool,
    pub allow_neg_zero: bool,
}

impl Default for Float32Spec {
    fn default() -> Self {
        Self {
            min: -f32::MAX,
            max: f32::MAX,
            allow_nan: false,
            allow_infinity: false,
            allow_neg_zero: true,
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct FloatSpec<F> {
    min: F,
    max: F,
    allow_nan: bool,
    allow_infinity: bool,
    allow_neg_zero: bool,
}

impl From<Float64Spec> for FloatSpec<f64> {
    fn from(spec: Float64Spec) -> Self {
        Self {
            min: spec.min,
            max: spec.max,
            allow_nan: spec.allow_nan,
            allow_infinity: spec.allow_infinity,
            allow_neg_zero: spec.allow_neg_zero,
        }
    }
}

impl From<Float32Spec> for FloatSpec<f32> {
    fn from(spec: Float32Spec) -> Self {
        Self {
            min: spec.min,
            max: spec.max,
            allow_nan: spec.allow_nan,
            allow_infinity: spec.allow_infinity,
            allow_neg_zero: spec.allow_neg_zero,
        }
    }
}

/// Draws an IEEE-754 binary64 float via class/sign/exponent/mantissa decomposition (§4.4).
pub fn draw_float64(src: &mut ChoiceSource, spec: Float64Spec) -> Result<f64, DrawAbort> {
    draw_float(src, spec.into())
}

/// Draws an IEEE-754 binary32 float via class/sign/exponent/mantissa decomposition.
pub fn draw_float32(src: &mut ChoiceSource, spec: Float32Spec) -> Result<f32, DrawAbort> {
    draw_float(src, spec.into())
}

fn draw_float<F: FloatFmt>(src: &mut ChoiceSource, spec: FloatSpec<F>) -> Result<F, DrawAbort> {
    assert!(
        spec.min.is_finite() && spec.max.is_finite() && spec.min <= spec.max,
        "float bounds must be finite with min <= max"
    );
    let sp = src.begin_span(SpanKind::Custom);
    let res = draw_float_inner(src, spec);
    src.end_span(sp);
    res
}

fn draw_float_inner<F: FloatFmt>(
    src: &mut ChoiceSource,
    spec: FloatSpec<F>,
) -> Result<F, DrawAbort> {
    let mut classes = vec![FloatClass::Finite];
    if spec.allow_neg_zero && spec.min <= F::ZERO && F::ZERO <= spec.max {
        classes.push(FloatClass::NegZero);
    }
    if spec.allow_infinity {
        classes.push(FloatClass::PosInf);
        classes.push(FloatClass::NegInf);
    }
    if spec.allow_nan {
        classes.push(FloatClass::Nan);
    }
    let classes_len = classes.len() as u64;

    if src.is_exploring() && src.bias_enabled() && src.rng_mut().unwrap().below(8) == 0 {
        let mut cands: Vec<(FloatClass, F)> = Vec::with_capacity(20);
        let mut seen_bits: Vec<u64> = Vec::with_capacity(16);
        for fv in [
            F::ZERO,
            F::ONE,
            F::NEG_ONE,
            F::HALF,
            F::NEG_HALF,
            spec.min,
            spec.max,
            F::MIN_SUBNORMAL,
            -F::MIN_SUBNORMAL,
            F::MIN_NORMAL,
            -F::MIN_NORMAL,
            F::MAX,
            -F::MAX,
        ] {
            if spec.min <= fv && fv <= spec.max {
                let norm = normalize_pos_zero(fv);
                let fb = canonical_bits(norm);
                if !seen_bits.contains(&fb) {
                    seen_bits.push(fb);
                    cands.push((FloatClass::Finite, norm));
                }
            }
        }
        for &c in &classes[1..] {
            let v = match c {
                FloatClass::NegZero => -F::ZERO,
                FloatClass::PosInf => F::INFINITY,
                FloatClass::NegInf => F::NEG_INFINITY,
                FloatClass::Nan => F::from_bits(F::CANONICAL_NAN_BITS),
                FloatClass::Finite => unreachable!(),
            };
            cands.push((c, v));
        }
        let pick = src.rng_mut().unwrap().below(cands.len() as u64) as usize;
        let (ckind, cval) = cands[pick];
        if ckind != FloatClass::Finite {
            let c_idx = classes.iter().position(|&c| c == ckind).unwrap() as u64;
            src.record_explored_atom(c_idx, classes_len, 0)?;
            return Ok(cval);
        }
        record_finite_float_atoms(src, cval, spec.min, spec.max, classes_len)?;
        return Ok(cval);
    }

    let class_idx = if src.is_exploring() {
        let rng = src.rng_mut().unwrap();
        let idx = if classes_len > 1 && rng.below(16) == 0 {
            1 + rng.below(classes_len - 1)
        } else {
            0
        };
        src.record_explored_atom(idx, classes_len, 0)?;
        idx as usize
    } else {
        src.draw_atom(classes_len, 0)? as usize
    };

    match classes[class_idx] {
        FloatClass::NegZero => return Ok(-F::ZERO),
        FloatClass::PosInf => return Ok(F::INFINITY),
        FloatClass::NegInf => return Ok(F::NEG_INFINITY),
        FloatClass::Nan => return Ok(F::from_bits(F::CANONICAL_NAN_BITS)),
        FloatClass::Finite => {}
    }

    let sign = if spec.min < F::ZERO && spec.max >= F::ZERO {
        src.draw_atom(2, 0)?
    } else if spec.min >= F::ZERO {
        src.draw_atom(1, 0)?;
        0
    } else {
        src.draw_atom(1, 0)?;
        1
    };
    let (mag_lo, mag_hi) = if sign == 0 {
        (fmax(F::ZERO, spec.min), spec.max)
    } else {
        (fmax(F::MIN_SUBNORMAL, -spec.max), -spec.min)
    };
    let buckets = ExpBuckets::new(mag_lo, mag_hi);
    let b = buckets.get(src.draw_atom(buckets.len(), 0)?);
    if b.is_zero {
        src.draw_atom(1, 0)?;
        return Ok(F::ZERO);
    }
    let m_width = b.mant_hi - b.mant_lo + 1;
    let mc = src.draw_atom(m_width, 0)?;
    let bits = (sign << F::SIGN_SHIFT) | (b.e << F::MANT_BITS) | (b.mant_lo + mc);
    Ok(F::from_bits(bits))
}

fn record_finite_float_atoms<F: FloatFmt>(
    src: &mut ChoiceSource,
    val: F,
    min_v: F,
    max_v: F,
    classes_len: u64,
) -> Result<(), DrawAbort> {
    src.record_explored_atom(0, classes_len, 0)?;
    let bits = canonical_bits(val);
    let sign = (bits >> F::SIGN_SHIFT) & 1;
    if min_v < F::ZERO && max_v >= F::ZERO {
        src.record_explored_atom(sign, 2, 0)?;
    } else {
        src.record_explored_atom(0, 1, 0)?;
    }
    let (mag_lo, mag_hi) = if sign == 0 {
        (fmax(F::ZERO, min_v), max_v)
    } else {
        (fmax(F::MIN_SUBNORMAL, -max_v), -min_v)
    };
    let buckets = ExpBuckets::new(mag_lo, mag_hi);
    let abs_bits = bits & ((1u64 << F::SIGN_SHIFT) - 1);
    if abs_bits == 0 {
        src.record_explored_atom(0, buckets.len(), 0)?;
        src.record_explored_atom(0, 1, 0)?;
        return Ok(());
    }
    let e = abs_bits >> F::MANT_BITS;
    let mant = abs_bits & F::MANT_MASK;
    let b_idx = buckets.index_of(e);
    let b = buckets.get(b_idx);
    src.record_explored_atom(b_idx, buckets.len(), 0)?;
    let m_width = b.mant_hi - b.mant_lo + 1;
    src.record_explored_atom(mant - b.mant_lo, m_width, 0)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::prng::SplitMix64;

    /// §4.4 step 2 as written: sort the normal exponents, then build a bucket for each one.
    fn bucket_list<F: FloatFmt>(mag_lo: F, mag_hi: F) -> Vec<ExpBucket> {
        let bits_lo = canonical_bits(normalize_pos_zero(mag_lo));
        let bits_hi = canonical_bits(normalize_pos_zero(mag_hi));
        let mut buckets = Vec::new();
        if bits_lo == 0 {
            buckets.push(ExpBucket {
                is_zero: true,
                e: 0,
                mant_lo: 0,
                mant_hi: 0,
            });
        }
        if bits_hi > 0 {
            let pos_lo = bits_lo.max(1);
            let e_min = pos_lo >> F::MANT_BITS;
            let mut exps: Vec<u64> = (e_min.max(1)..=bits_hi >> F::MANT_BITS).collect();
            exps.sort_by_key(|&e| (e.abs_diff(F::EXP_BIAS), u8::from(e < F::EXP_BIAS)));
            if e_min == 0 {
                exps.push(0);
            }
            for e in exps {
                let mut mant_lo = u64::from(e == 0);
                let mut mant_hi = F::MANT_MASK;
                if e == pos_lo >> F::MANT_BITS {
                    mant_lo = mant_lo.max(pos_lo & F::MANT_MASK);
                }
                if e == bits_hi >> F::MANT_BITS {
                    mant_hi = mant_hi.min(bits_hi & F::MANT_MASK);
                }
                buckets.push(ExpBucket {
                    is_zero: false,
                    e,
                    mant_lo,
                    mant_hi,
                });
            }
        }
        buckets
    }

    fn assert_same_buckets<F: FloatFmt>(lo_bits: u64, hi_bits: u64) {
        let (mag_lo, mag_hi) = (F::from_bits(lo_bits), F::from_bits(hi_bits));
        let want = bucket_list(mag_lo, mag_hi);
        let got = ExpBuckets::new(mag_lo, mag_hi);
        assert_eq!(
            got.len(),
            want.len() as u64,
            "len for {lo_bits:#x}..={hi_bits:#x}"
        );
        for (idx, bucket) in want.iter().enumerate() {
            assert_eq!(
                got.get(idx as u64),
                *bucket,
                "bucket {idx} for {lo_bits:#x}..={hi_bits:#x}"
            );
            if !bucket.is_zero {
                assert_eq!(
                    got.index_of(bucket.e),
                    idx as u64,
                    "index of e={} for {lo_bits:#x}..={hi_bits:#x}",
                    bucket.e
                );
            }
        }
    }

    /// Bit patterns at every edge the order depends on: zero, the subnormal/normal boundary, the
    /// exponents around the bias, partial mantissas and the largest finite value.
    fn edge_bits<F: FloatFmt>() -> Vec<u64> {
        let e = |exp: u64, mant: u64| (exp << F::MANT_BITS) | mant;
        let max_exp = F::MAX.to_bits() >> F::MANT_BITS;
        let mut bits = vec![
            0,
            1,
            2,
            F::MANT_MASK,
            F::MAX.to_bits(),
            F::MAX.to_bits() - 1,
        ];
        for exp in [
            1,
            2,
            3,
            F::EXP_BIAS - 2,
            F::EXP_BIAS - 1,
            F::EXP_BIAS,
            F::EXP_BIAS + 1,
            F::EXP_BIAS + 2,
            max_exp - 1,
            max_exp,
        ] {
            bits.extend([
                e(exp, 0),
                e(exp, 1),
                e(exp, F::MANT_MASK / 2),
                e(exp, F::MANT_MASK),
            ]);
        }
        bits.sort_unstable();
        bits.dedup();
        bits
    }

    fn check_format<F: FloatFmt>() {
        let edges = edge_bits::<F>();
        for (i, &lo) in edges.iter().enumerate() {
            for &hi in &edges[i..] {
                assert_same_buckets::<F>(lo, hi);
            }
        }
        // -0.0 endpoints count as +0.0.
        let neg_zero = 1u64 << F::SIGN_SHIFT;
        for &hi in &edges {
            assert_same_buckets::<F>(neg_zero, hi);
        }
        assert_same_buckets::<F>(0, neg_zero);
        let max_bits = F::MAX.to_bits();
        let mut rng = SplitMix64::new(0x7ea2_f10a);
        for _ in 0..4000 {
            let a = rng.below(max_bits + 1);
            let b = rng.below(max_bits + 1);
            assert_same_buckets::<F>(a.min(b), a.max(b));
        }
    }

    #[test]
    fn f64_buckets_match_the_sorted_list() {
        check_format::<f64>();
    }

    #[test]
    fn f32_buckets_match_the_sorted_list() {
        check_format::<f32>();
    }

    #[test]
    #[should_panic(expected = "bucket 1 out of range [0, 1)")]
    fn get_rejects_an_index_past_the_last_bucket() {
        // [1.0, 1.0] has one bucket: exponent 1023.
        ExpBuckets::new(1.0_f64, 1.0).get(1);
    }
}

//! SplitMix64 PRNG, unbiased bounded draws, and sub-seed derivation (§2.1–§2.3).

const GOLDEN_GAMMA: u64 = 0x9E37_79B9_7F4A_7C15;
const MIX_MUL_1: u64 = 0xBF58_476D_1CE4_E5B9;
const MIX_MUL_2: u64 = 0x94D0_49BB_1331_11EB;
const CHANCE_SCALE: u64 = 1u64 << 53;

/// Stream tag for deriving per-trial PRNG seeds from a master seed ("RUN_SEED").
pub const TAG_RUN_INDEX: u64 = 0x5255_4E5F_5345_4544;
/// Stream tag for Phase 4 hill-climbing mutations ("TARGET").
pub const TAG_TARGET: u64 = 0x0000_5441_5247_4554;
/// Backwards-compatible alias for TAG_TARGET.
pub const TAG_TARGET_MUT: u64 = TAG_TARGET;

/// Single SplitMix64 mixing step (§2.3).
#[inline]
pub fn mix64(x: u64) -> u64 {
    let mut z = x.wrapping_add(GOLDEN_GAMMA);
    z = (z ^ (z >> 30)).wrapping_mul(MIX_MUL_1);
    z = (z ^ (z >> 27)).wrapping_mul(MIX_MUL_2);
    z ^ (z >> 31)
}

/// Derives an isolated deterministic 64-bit sub-seed (§2.3).
#[inline]
pub fn derive_subseed(base_seed: u64, index: u64, stream_tag: u64) -> u64 {
    let h1 = mix64(base_seed ^ stream_tag);
    mix64(h1 ^ index)
}

/// Normative 64-bit SplitMix64 pseudorandom number generator (§2.1).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct SplitMix64 {
    state: u64,
}

impl SplitMix64 {
    /// Initializes SplitMix64 directly with the 64-bit seed (all 2^64 seeds valid).
    #[inline]
    pub const fn new(seed: u64) -> Self {
        Self { state: seed }
    }

    /// Returns the current 64-bit internal state.
    #[inline]
    pub const fn state(&self) -> u64 {
        self.state
    }

    /// Advances the state and emits the next 64-bit unsigned integer (§2.1).
    #[inline]
    pub fn next_u64(&mut self) -> u64 {
        self.state = self.state.wrapping_add(GOLDEN_GAMMA);
        let mut z = self.state;
        z = (z ^ (z >> 30)).wrapping_mul(MIX_MUL_1);
        z = (z ^ (z >> 27)).wrapping_mul(MIX_MUL_2);
        z ^ (z >> 31)
    }

    /// Unbiased uniform draw in 0..width (or full 0..=u64::MAX when width == 0) (§2.2).
    ///
    /// When width == 1, returns 0 without advancing the PRNG state.
    #[inline]
    pub fn below(&mut self, width: u64) -> u64 {
        if width == 0 {
            return self.next_u64();
        }
        if width == 1 {
            return 0;
        }
        let threshold = width.wrapping_neg() % width;
        loop {
            let x = self.next_u64();
            if x >= threshold {
                return x % width;
            }
        }
    }

    /// Exploration-only coin flip with probability p in [0.0, 1.0] (§2.2).
    #[inline]
    pub fn chance(&mut self, p: f64) -> bool {
        if p <= 0.0 {
            return false;
        }
        if p >= 1.0 {
            return true;
        }
        (self.below(CHANCE_SCALE) as f64) < p * (CHANCE_SCALE as f64)
    }

    /// Exploration-only weighted index selection with total weight >= 1 (§2.2).
    pub fn weighted_index(&mut self, weights: &[u32]) -> usize {
        let total: u64 = weights.iter().map(|&w| u64::from(w)).sum();
        assert!(total >= 1, "weighted_index requires total weight >= 1");
        let mut ticket = self.below(total);
        for (idx, &w) in weights.iter().enumerate() {
            let wu = u64::from(w);
            if ticket < wu {
                return idx;
            }
            ticket -= wu;
        }
        unreachable!("ticket is strictly less than total weight")
    }
}

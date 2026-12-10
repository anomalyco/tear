"""SplitMix64 PRNG, unbiased bounded draw, and sub-seed derivation (§2.1–§2.3)."""

from __future__ import annotations
from typing import Iterable, List

MASK64 = 0xFFFFFFFFFFFFFFFF
GOLDEN_GAMMA = 0x9E3779B97F4A7C15
MIX_MUL_1 = 0xBF58476D1CE4E5B9
MIX_MUL_2 = 0x94D049BB133111EB
CHANCE_SCALE = 1 << 53  # 9007199254740992

TAG_RUN_INDEX = 0x52554E5F53454544   # "RUN_SEED"
TAG_TARGET = 0x0000544152474554      # "TARGET"


def mix64(x: int) -> int:
    z = (x + GOLDEN_GAMMA) & MASK64
    z = ((z ^ (z >> 30)) * MIX_MUL_1) & MASK64
    z = ((z ^ (z >> 27)) * MIX_MUL_2) & MASK64
    return (z ^ (z >> 31)) & MASK64


def derive_subseed(base_seed: int, index: int, stream_tag: int) -> int:
    h1 = mix64((base_seed ^ stream_tag) & MASK64)
    return mix64((h1 ^ index) & MASK64)


class SplitMix64:
    """Exact 64-bit unsigned SplitMix64 matching crates/tear-rng."""

    __slots__ = ("state",)

    def __init__(self, seed: int) -> None:
        self.state: int = seed & MASK64

    def clone(self) -> "SplitMix64":
        return SplitMix64(self.state)

    def next_u64(self) -> int:
        self.state = (self.state + GOLDEN_GAMMA) & MASK64
        z = self.state
        z = ((z ^ (z >> 30)) * MIX_MUL_1) & MASK64
        z = ((z ^ (z >> 27)) * MIX_MUL_2) & MASK64
        return (z ^ (z >> 31)) & MASK64

    def below(self, width: int) -> int:
        """Draw uniformly in 0..width-1 (or 0..2^64-1 when width == 0)."""
        if width < 0 or width > MASK64:
            raise ValueError(f"width out of u64 range: {width}")
        if width == 0:
            return self.next_u64()
        if width == 1:
            return 0
        neg_width = ((~width) + 1) & MASK64
        threshold = neg_width % width
        while True:
            x = self.next_u64()
            if x >= threshold:
                return x % width

    def chance(self, p: float) -> bool:
        if p <= 0.0:
            return False
        if p >= 1.0:
            return True
        return float(self.below(CHANCE_SCALE)) < p * float(CHANCE_SCALE)

    def weighted_index(self, weights: Iterable[int]) -> int:
        wlist: List[int] = list(weights)
        total = sum(wlist)
        if total <= 0 or total > MASK64:
            raise ValueError(f"invalid total weight: {total}")
        ticket = self.below(total)
        for idx, w in enumerate(wlist):
            if ticket < w:
                return idx
            ticket -= w
        raise AssertionError("unreachable: ticket within total weight")

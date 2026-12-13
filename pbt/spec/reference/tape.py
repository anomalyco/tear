"""ChoiceAtom simplicity ranks, PlainTape with spans, and the choice source (§2.4–§3.1)."""

from __future__ import annotations
from dataclasses import dataclass, field
from enum import IntEnum
from typing import Dict, List, Optional
from .prng import MASK64, SplitMix64

MAX_TAPE_ATOMS = 65_536
MAX_TAPE_SPANS = 65_536


class OverrunAbort(Exception):
    """Raised when a replay/shrink draw exceeds MAX_TAPE_ATOMS, MAX_TAPE_SPANS, or MAX_STEP_ATOMS."""


class FilterRejected(Exception):
    """Raised when assume(False) or filter max-rejections aborts a trial as Invalid."""


class SpanKind(IntEnum):
    ARG = 0
    COLLECTION = 1
    ELEM = 2
    ALT = 3
    CUSTOM = 4

    def to_str(self) -> str:
        return ("arg", "collection", "elem", "alt", "custom")[int(self)]

    @staticmethod
    def from_str(s: str) -> "SpanKind":
        return {
            "arg": SpanKind.ARG,
            "collection": SpanKind.COLLECTION,
            "elem": SpanKind.ELEM,
            "alt": SpanKind.ALT,
            "custom": SpanKind.CUSTOM,
        }[s]


def atom_rank(value: int, width: int, shrink_toward: int) -> int:
    z = shrink_toward
    if value == z:
        return 0
    high_cap = (MASK64 - z) if width == 0 else ((width - 1) - z)
    low_cap = z
    if value > z:
        d = value - z
        return (2 * d - 1) if d <= low_cap else (d + low_cap)
    else:
        d = z - value
        return (2 * d) if d <= high_cap else (d + high_cap)


def rank_to_value(rank: int, width: int, shrink_toward: int) -> int:
    z = shrink_toward
    if rank == 0:
        return z
    high_cap = (MASK64 - z) if width == 0 else ((width - 1) - z)
    low_cap = z
    min_cap = high_cap if high_cap < low_cap else low_cap
    interleaved_max = 2 * min_cap
    if rank <= interleaved_max:
        if (rank & 1) == 1:
            return z + ((rank + 1) >> 1)
        return z - (rank >> 1)
    if high_cap > low_cap:
        return z + (rank - low_cap)
    return z - (rank - high_cap)


@dataclass(frozen=True)
class ChoiceAtom:
    value: int
    width: int
    shrink_toward: int = 0

    def __post_init__(self) -> None:
        if self.width < 0 or self.width > MASK64:
            raise ValueError(f"invalid width {self.width}")
        limit = (MASK64 + 1) if self.width == 0 else self.width
        if not (0 <= self.value < limit):
            raise ValueError(f"value {self.value} out of width {self.width}")
        if not (0 <= self.shrink_toward < limit):
            raise ValueError(f"shrink_toward {self.shrink_toward} out of width {self.width}")

    @property
    def rank(self) -> int:
        return atom_rank(self.value, self.width, self.shrink_toward)

    def with_rank(self, new_rank: int) -> "ChoiceAtom":
        return ChoiceAtom(
            value=rank_to_value(new_rank, self.width, self.shrink_toward),
            width=self.width,
            shrink_toward=self.shrink_toward,
        )

    def to_json(self) -> Dict[str, str]:
        return {
            "value": str(self.value),
            "width": str(self.width),
            "shrinkToward": str(self.shrink_toward),
        }

    @staticmethod
    def from_json(d: Dict[str, str]) -> "ChoiceAtom":
        return ChoiceAtom(int(d["value"]), int(d["width"]), int(d["shrinkToward"]))


@dataclass(frozen=True)
class Span:
    kind: SpanKind
    start: int
    end: int

    def to_json(self) -> Dict[str, object]:
        return {"kind": self.kind.to_str(), "start": self.start, "end": self.end}

    @staticmethod
    def from_json(d: Dict[str, object]) -> "Span":
        return Span(SpanKind.from_str(str(d["kind"])), int(d["start"]), int(d["end"]))  # type: ignore[arg-type]


@dataclass
class PlainTape:
    atoms: List[ChoiceAtom] = field(default_factory=list)
    spans: List[Span] = field(default_factory=list)

    def clone(self) -> "PlainTape":
        return PlainTape(list(self.atoms), list(self.spans))

    def to_json(self, include_kind: bool = True) -> Dict[str, object]:
        out: Dict[str, object] = {
            "atoms": [a.to_json() for a in self.atoms],
            "spans": [s.to_json() for s in self.spans],
        }
        if include_kind:
            return {"kind": "plain", **out}
        return out

    @staticmethod
    def from_json(d: Dict[str, object]) -> "PlainTape":
        return PlainTape(
            atoms=[ChoiceAtom.from_json(x) for x in d["atoms"]],  # type: ignore[index]
            spans=[Span.from_json(x) for x in d["spans"]],        # type: ignore[index]
        )


class ChoiceSource:
    """Unified choice source for exploration (PRNG) and replay/shrinking (PlainTape)."""

    def __init__(
        self,
        rng: Optional[SplitMix64] = None,
        replay_tape: Optional[PlainTape] = None,
        fallback_rng: Optional[SplitMix64] = None,
        max_atoms: int = MAX_TAPE_ATOMS,
        bias_enabled: bool = True,
    ) -> None:
        self.rng = rng
        self.replay_tape = replay_tape
        self.fallback_rng = fallback_rng
        self.pos = 0
        self.max_atoms = max_atoms
        self.bias_enabled = bias_enabled and (rng is not None) and (replay_tape is None)
        self.output = PlainTape()
        self.labels: List[str] = []
        self._open_spans: List[tuple[int, SpanKind, int]] = []

    @property
    def is_exploring(self) -> bool:
        return self.replay_tape is None and self.rng is not None

    def begin_span(self, kind: SpanKind) -> int:
        if len(self.output.spans) >= MAX_TAPE_SPANS:
            raise OverrunAbort("tape span limit exceeded")
        idx = len(self.output.spans)
        start = len(self.output.atoms)
        self.output.spans.append(Span(kind, start, start))
        self._open_spans.append((idx, kind, start))
        return idx

    def insert_open_span_at(self, idx: int, kind: SpanKind, start: int) -> int:
        if len(self.output.spans) >= MAX_TAPE_SPANS:
            raise OverrunAbort("tape span limit exceeded")
        self.output.spans.insert(idx, Span(kind, start, start))
        self._open_spans.append((idx, kind, start))
        return idx

    def end_span(self, handle: int) -> None:
        idx, kind, start = self._open_spans.pop()
        assert idx == handle, "mismatched span nesting"
        self.output.spans[idx] = Span(kind, start, len(self.output.atoms))

    def draw_atom(self, width: int, shrink_toward: int = 0) -> int:
        if len(self.output.atoms) >= self.max_atoms:
            raise OverrunAbort("tape atom limit exceeded")
        if self.replay_tape is not None:
            if self.pos < len(self.replay_tape.atoms):
                rec = self.replay_tape.atoms[self.pos]
                self.pos += 1
                if rec.width == width and rec.shrink_toward == shrink_toward:
                    v = rec.value
                else:
                    r = rec.rank
                    r_clamped = r if width == 0 else min(r, width - 1)
                    v = rank_to_value(r_clamped, width, shrink_toward)
            elif self.fallback_rng is not None:
                v = self.fallback_rng.below(width)
            else:
                v = shrink_toward
        else:
            assert self.rng is not None
            v = self.rng.below(width)
        self.output.atoms.append(ChoiceAtom(v, width, shrink_toward))
        return v

    def record_explored_atom(self, value: int, width: int, shrink_toward: int = 0) -> int:
        """Record a value chosen during biased exploration as an ordinary ChoiceAtom."""
        if len(self.output.atoms) >= self.max_atoms:
            raise OverrunAbort("tape atom limit exceeded")
        self.output.atoms.append(ChoiceAtom(value, width, shrink_toward))
        return value

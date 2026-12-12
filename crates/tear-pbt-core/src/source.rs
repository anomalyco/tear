//! Unified ChoiceSource for seeded exploration and tape replay/shrinking (§2.6, §4.1).

use crate::prng::SplitMix64;
use crate::tape::{
    rank_to_value, ChoiceAtom, DrawAbort, PlainTape, Span, SpanKind, MAX_TAPE_ATOMS, MAX_TAPE_SPANS,
};

#[derive(Clone)]
enum SourceMode {
    Exploring {
        rng: SplitMix64,
        bias_enabled: bool,
    },
    Replaying {
        replay_tape: PlainTape,
        pos: usize,
        fallback_rng: Option<SplitMix64>,
    },
}

/// Stateful cursor driving generator draws and recording the canonical output PlainTape.
#[derive(Clone)]
pub struct ChoiceSource {
    mode: SourceMode,
    max_atoms: usize,
    spans_overflowed: bool,
    output: PlainTape,
    open_spans: Vec<(usize, SpanKind, u32)>,
    labels: Vec<String>,
}

impl ChoiceSource {
    /// Creates an exploration-mode source backed by SplitMix64.
    pub fn exploring(rng: SplitMix64, bias_enabled: bool) -> Self {
        Self {
            mode: SourceMode::Exploring { rng, bias_enabled },
            max_atoms: MAX_TAPE_ATOMS,
            spans_overflowed: false,
            output: PlainTape::default(),
            open_spans: Vec::new(),
            labels: Vec::new(),
        }
    }

    /// Creates a replay/shrinking source backed by a recorded PlainTape (rank-0 over-run).
    pub fn replaying(replay_tape: PlainTape) -> Self {
        Self {
            mode: SourceMode::Replaying {
                replay_tape,
                pos: 0,
                fallback_rng: None,
            },
            max_atoms: MAX_TAPE_ATOMS,
            spans_overflowed: false,
            output: PlainTape::default(),
            open_spans: Vec::new(),
            labels: Vec::new(),
        }
    }

    /// Creates a targeting/exploration replay source with PRNG fallback on over-run (§2.6, §5.4).
    pub fn replaying_with_fallback(replay_tape: PlainTape, fallback_rng: SplitMix64) -> Self {
        Self {
            mode: SourceMode::Replaying {
                replay_tape,
                pos: 0,
                fallback_rng: Some(fallback_rng),
            },
            max_atoms: MAX_TAPE_ATOMS,
            spans_overflowed: false,
            output: PlainTape::default(),
            open_spans: Vec::new(),
            labels: Vec::new(),
        }
    }

    /// Overrides the maximum atom cap (callers drawing a bounded sub-tape use a smaller one).
    pub fn with_max_atoms(mut self, max_atoms: usize) -> Self {
        self.max_atoms = max_atoms;
        self
    }

    /// Whether a span was opened past the span cap. The draw aborts as `DataTooLarge` on the
    /// next atom, and callers that finish without drawing another atom must check this before
    /// encoding the tape.
    pub fn spans_overflowed(&self) -> bool {
        self.spans_overflowed
    }

    #[inline]
    pub const fn is_exploring(&self) -> bool {
        matches!(self.mode, SourceMode::Exploring { .. })
    }

    #[inline]
    pub const fn bias_enabled(&self) -> bool {
        match self.mode {
            SourceMode::Exploring { bias_enabled, .. } => bias_enabled,
            SourceMode::Replaying { .. } => false,
        }
    }

    /// Records a label drawn by `gen::label` (§4.7 item 10).
    pub fn push_label(&mut self, name: &str) {
        self.labels.push(name.to_owned());
    }

    /// Labels recorded so far in this draw, in order (duplicates kept).
    pub fn labels(&self) -> &[String] {
        &self.labels
    }

    /// Drops labels recorded after `mark` (a filter attempt that was rejected).
    pub fn truncate_labels(&mut self, mark: usize) {
        self.labels.truncate(mark);
    }

    /// Sets edge bias for the following draws and returns the previous setting (§4.7 `edges`).
    /// Replay/shrinking sources never use edge bias, so this changes nothing there.
    pub fn set_bias_enabled(&mut self, enabled: bool) -> bool {
        match &mut self.mode {
            SourceMode::Exploring { bias_enabled, .. } => std::mem::replace(bias_enabled, enabled),
            SourceMode::Replaying { .. } => false,
        }
    }

    /// Mutable access to the exploration PRNG (None in replay/shrinking mode).
    #[inline]
    pub fn rng_mut(&mut self) -> Option<&mut SplitMix64> {
        match &mut self.mode {
            SourceMode::Exploring { rng, .. } => Some(rng),
            SourceMode::Replaying { .. } => None,
        }
    }

    #[inline]
    pub fn output(&self) -> &PlainTape {
        &self.output
    }

    #[inline]
    pub fn current_atom_index(&self) -> u32 {
        self.output.atoms.len() as u32
    }

    #[inline]
    pub fn current_span_index(&self) -> usize {
        self.output.spans.len()
    }

    /// Begins a pre-order span at the current atom offset, returning its span handle.
    ///
    /// A handle is the span's logical stack depth, not its index in the output tape, so inserting
    /// a span elsewhere never invalidates a handle that is still open.
    #[inline]
    pub fn begin_span(&mut self, kind: SpanKind) -> usize {
        let handle = self.open_spans.len();
        let start = self.output.atoms.len() as u32;
        if self.output.spans.len() >= MAX_TAPE_SPANS {
            // Record the span anyway: the next atom draw aborts as DataTooLarge, and a caller
            // that misses the flag still fails loud at encode validation instead of silently
            // encoding a truncated tape.
            self.spans_overflowed = true;
        }
        let idx = self.output.spans.len();
        self.output.spans.push(Span {
            kind,
            start,
            end: start,
        });
        self.open_spans.push((idx, kind, start));
        handle
    }

    /// Inserts an open span at a reserved pre-order index starting at start_atom (§4.6).
    ///
    /// Like [`begin_span`](Self::begin_span), the returned handle is a logical stack depth.
    #[inline]
    pub fn insert_open_span_at(&mut self, idx: usize, kind: SpanKind, start_atom: u32) -> usize {
        assert!(
            idx <= self.output.spans.len(),
            "invalid reserved span index"
        );
        let handle = self.open_spans.len();
        if self.output.spans.len() >= MAX_TAPE_SPANS {
            self.spans_overflowed = true;
        }
        self.output.spans.insert(
            idx,
            Span {
                kind,
                start: start_atom,
                end: start_atom,
            },
        );
        for (open_idx, _, _) in &mut self.open_spans {
            if *open_idx >= idx {
                *open_idx += 1;
            }
        }
        self.open_spans.push((idx, kind, start_atom));
        handle
    }

    /// Closes the most recently opened span.
    #[inline]
    pub fn end_span(&mut self, handle: usize) {
        let depth = self
            .open_spans
            .len()
            .checked_sub(1)
            .expect("end_span called with no open spans");
        assert_eq!(depth, handle, "mismatched span nesting on ChoiceSource");
        let (idx, kind, start) = self
            .open_spans
            .pop()
            .expect("end_span called with no open spans");
        let end = self.output.atoms.len() as u32;
        self.output.spans[idx] = Span { kind, start, end };
    }

    /// Truncates atoms and spans back to a checkpoint (e.g. if needed internally).
    pub fn draw_atom(&mut self, width: u64, shrink_toward: u64) -> Result<u64, DrawAbort> {
        if self.spans_overflowed {
            return Err(DrawAbort::DataTooLarge);
        }
        if self.output.atoms.len() >= self.max_atoms {
            return Err(DrawAbort::DataTooLarge);
        }
        let v = match &mut self.mode {
            SourceMode::Exploring { rng, .. } => rng.below(width),
            SourceMode::Replaying {
                replay_tape,
                pos,
                fallback_rng,
            } => {
                if *pos < replay_tape.atoms.len() {
                    let rec = replay_tape.atoms[*pos];
                    *pos += 1;
                    if rec.width == width && rec.shrink_toward == shrink_toward {
                        rec.value
                    } else {
                        let r = rec.rank();
                        let r_clamped = if width == 0 { r } else { r.min(width - 1) };
                        rank_to_value(r_clamped, width, shrink_toward)
                    }
                } else if let Some(fb) = fallback_rng.as_mut() {
                    fb.below(width)
                } else {
                    shrink_toward
                }
            }
        };
        self.output
            .atoms
            .push(ChoiceAtom::new(v, width, shrink_toward));
        Ok(v)
    }

    /// Appends an exploration value (such as an edge-biased choice) as an ordinary ChoiceAtom (§4.1).
    #[inline]
    pub fn record_explored_atom(
        &mut self,
        value: u64,
        width: u64,
        shrink_toward: u64,
    ) -> Result<u64, DrawAbort> {
        if self.spans_overflowed {
            return Err(DrawAbort::DataTooLarge);
        }
        if self.output.atoms.len() >= self.max_atoms {
            return Err(DrawAbort::DataTooLarge);
        }
        self.output
            .atoms
            .push(ChoiceAtom::new(value, width, shrink_toward));
        Ok(value)
    }

    /// Consumes the ChoiceSource and returns the recorded canonical PlainTape.
    pub fn finish(self) -> PlainTape {
        debug_assert!(
            self.open_spans.is_empty(),
            "unclosed spans remaining on ChoiceSource"
        );
        self.output
    }
}

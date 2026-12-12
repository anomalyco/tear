import TearPBTCore

/// Trial-abort errors raised during choice drawing or precondition filtering (§2.6, §5.3).
public enum ChoiceError: Error, Sendable, Equatable {
    case filterRejected(String)
    case dataTooLarge
}

/// Unified choice source for seeded exploration and tape replay/shrinking (§2.6, §4.1).
public final class ChoiceSource {
    public static let maxTapeAtoms = 65_536
    public static let maxTapeSpans = 65_536

    /// Whether a span was opened past `maxTapeSpans`. The next atom draw throws
    /// `ChoiceError.dataTooLarge`; a draw that finishes without another atom after
    /// crossing the cap must be treated as too large by the caller before its tape is encoded.
    public private(set) var spansOverflowed = false

    public var rng: SplitMix64?
    public let replayTape: PlainTape?
    public var fallbackRng: SplitMix64?
    public private(set) var pos: Int = 0
    public let maxAtoms: Int
    public internal(set) var biasEnabled: Bool
    /// Labels recorded by `Gen.label` during this draw, in order (§4.7 item 10).
    public internal(set) var labels: [String] = []
    public private(set) var output: PlainTape = PlainTape()

    private struct OpenSpan {
        var idx: Int
        let kind: SpanKind
        let start: UInt32
    }

    private var openSpans: [OpenSpan] = []

    /// Creates a ChoiceSource in seeded exploration mode.
    public init(
        rng: SplitMix64,
        biasEnabled: Bool = true,
        maxAtoms: Int = ChoiceSource.maxTapeAtoms
    ) {
        self.rng = rng
        self.replayTape = nil
        self.fallbackRng = nil
        self.maxAtoms = maxAtoms
        self.biasEnabled = biasEnabled
    }

    /// Creates a ChoiceSource in tape replay or shrinking mode.
    public init(
        replayTape: PlainTape,
        fallbackRng: SplitMix64? = nil,
        maxAtoms: Int = ChoiceSource.maxTapeAtoms
    ) {
        self.rng = nil
        self.replayTape = replayTape
        self.fallbackRng = fallbackRng
        self.maxAtoms = maxAtoms
        self.biasEnabled = false
    }

    /// True iff operating in initial PRNG exploration mode (replayTape == nil).
    public var isExploring: Bool {
        replayTape == nil && rng != nil
    }

    /// Opens a pre-order span at the current atom offset, returning its handle (§2.5).
    ///
    /// A handle is the span's logical stack depth, not its index in the recorded spans, so
    /// inserting a span elsewhere never invalidates a handle that is still open.
    @discardableResult
    public func beginSpan(_ kind: SpanKind) -> Int {
        let handle = openSpans.count
        let start = UInt32(output.atoms.count)
        if output.spans.count >= Self.maxTapeSpans {
            // Record the span anyway: the next atom draw throws dataTooLarge, and a caller
            // that misses the flag still fails loud at encode validation instead of silently
            // encoding a truncated tape.
            spansOverflowed = true
        }
        let idx = output.spans.count
        output.spans.append(Span(kind: kind, start: start, end: start))
        openSpans.append(OpenSpan(idx: idx, kind: kind, start: start))
        return handle
    }

    /// Inserts an open pre-order span at a previously captured span index and atom offset (§4.6).
    ///
    /// Like `beginSpan`, the returned handle is a logical stack depth.
    @discardableResult
    public func insertOpenSpanAt(_ idx: Int, kind: SpanKind, start: UInt32) -> Int {
        if output.spans.count >= Self.maxTapeSpans {
            spansOverflowed = true
        }
        output.spans.insert(Span(kind: kind, start: start, end: start), at: idx)
        for i in openSpans.indices where openSpans[i].idx >= idx {
            openSpans[i].idx += 1
        }
        let handle = openSpans.count
        openSpans.append(OpenSpan(idx: idx, kind: kind, start: start))
        return handle
    }

    /// Closes the most recently opened span (§2.5).
    public func endSpan(_ handle: Int) {
        let depth = openSpans.count - 1
        precondition(depth >= 0, "endSpan called with no open spans")
        precondition(depth == handle, "mismatched span nesting: expected \(depth), got \(handle)")
        let opened = openSpans.removeLast()
        let end = UInt32(output.atoms.count)
        output.spans[opened.idx] = Span(kind: opened.kind, start: opened.start, end: end)
    }

    /// Draws an atom in [0, width - 1] (or [0, 2^64 - 1] when width == 0) per §2.6.
    @discardableResult
    public func drawAtom(width: UInt64, shrinkToward: UInt64 = 0) throws -> UInt64 {
        precondition(width == 0 || shrinkToward < width, "drawAtom shrinkToward \(shrinkToward) out of width \(width)")
        if spansOverflowed {
            throw ChoiceError.dataTooLarge
        }
        if output.atoms.count >= maxAtoms {
            throw ChoiceError.dataTooLarge
        }
        let chosen: UInt64
        if let replay = replayTape {
            if pos < replay.atoms.count {
                let rec = replay.atoms[pos]
                pos += 1
                if rec.width == width && rec.shrinkToward == shrinkToward {
                    chosen = rec.value
                } else {
                    chosen = tear_pbt_replay_clamp(rec.value, rec.width, rec.shrinkToward, width, shrinkToward)
                }
            } else if fallbackRng != nil {
                chosen = fallbackRng!.below(width)
            } else {
                chosen = shrinkToward
            }
        } else {
            chosen = rng!.below(width)
        }
        output.atoms.append(ChoiceAtom(value: chosen, width: width, shrinkToward: shrinkToward))
        return chosen
    }

    /// Appends an exploration-biased choice as an ordinary ChoiceAtom (§4.1).
    @discardableResult
    package func recordExploredAtom(value: UInt64, width: UInt64, shrinkToward: UInt64 = 0) throws -> UInt64 {
        if spansOverflowed {
            throw ChoiceError.dataTooLarge
        }
        if output.atoms.count >= maxAtoms {
            throw ChoiceError.dataTooLarge
        }
        output.atoms.append(ChoiceAtom(value: value, width: width, shrinkToward: shrinkToward))
        return value
    }
}

import TearPBTCore

/// A SplitMix64 stream (§2.1) whose words tear-pbt-core generates in bulk, and the bounded draws
/// generators make on it (§2.2). Exploring choice sources and Phase 4's fallback read from one.
public struct SplitMix64: Sendable, Equatable, Hashable {
    /// The state the stream started from.
    private let start: UInt64
    /// Words read so far.
    private var consumed: UInt64 = 0
    private var buffer: [UInt64] = []
    private var pos = 0
    /// The core's state after the buffered words.
    private var next: UInt64
    /// Words to ask for at the next refill: 64, then four times more each time, up to 1,024.
    private var chunk = 64

    public init(seed: UInt64) {
        start = seed
        next = seed
    }

    /// A stream whose first `words` the core already sent, continuing at `next`.
    init(seed: UInt64, words: [UInt64], next: UInt64) {
        start = seed
        buffer = words
        self.next = next
    }

    /// The SplitMix64 state after the words read so far.
    public var state: UInt64 {
        tear_pbt_prng_skip(start, consumed)
    }

    public static func == (lhs: SplitMix64, rhs: SplitMix64) -> Bool {
        lhs.state == rhs.state
    }

    public func hash(into hasher: inout Hasher) {
        hasher.combine(state)
    }

    /// The stream's next 64-bit word (§2.1).
    public mutating func nextUInt64() -> UInt64 {
        if pos == buffer.count {
            _ = Core.checked
            next = tear_pbt_prng_fill(next, UInt32(chunk))
            buffer = Core.receiveWords()
            pos = 0
            chunk = min(chunk * 4, 1_024)
        }
        consumed &+= 1
        defer { pos += 1 }
        return buffer[pos]
    }

    /// Unbiased bounded draw in 0 ..< width, where width == 0 means full 2^64 (§2.2).
    /// When width == 1, returns 0 without reading the stream.
    public mutating func below(_ width: UInt64) -> UInt64 {
        if width == 0 {
            return nextUInt64()
        }
        if width == 1 {
            return 0
        }
        let threshold = ((~width) &+ 1) % width
        while true {
            let x = nextUInt64()
            if x >= threshold {
                return x % width
            }
        }
    }

    /// Coin flip returning true with probability p in [0.0, 1.0] (§2.2).
    public mutating func chance(_ p: Double) -> Bool {
        if p <= 0.0 {
            return false
        }
        if p >= 1.0 {
            return true
        }
        let scale: UInt64 = 1 << 53
        return Double(below(scale)) < p * Double(scale)
    }

    /// Selects an index with probability proportional to weights (§2.2).
    public mutating func weightedIndex(_ weights: [UInt32]) -> Int {
        let total = weights.reduce(UInt64(0)) { $0 + UInt64($1) }
        precondition(total >= 1, "weightedIndex requires total weight >= 1")
        var ticket = below(total)
        for (idx, w) in weights.enumerated() {
            if ticket < UInt64(w) {
                return idx
            }
            ticket -= UInt64(w)
        }
        return weights.count - 1
    }
}

/// Normative 64-bit ASCII stream tags for sub-seed derivation (§2.3, §5.4).
public enum SubseedTag {
    /// ASCII "RUN_SEED" (0x52554E5F53454544)
    public static let runIndex: UInt64 = 0x5255_4E5F_5345_4544
    /// ASCII "TARGET" (0x544152474554)
    public static let target: UInt64 = 0x0000_5441_5247_4554
}

/// One SplitMix64 mixing step (§2.3).
public func mix64(_ x: UInt64) -> UInt64 {
    tear_pbt_mix(x)
}

/// Derives an isolated deterministic sub-seed (§2.3).
public func deriveSubseed(baseSeed: UInt64, index: UInt64, streamTag: UInt64) -> UInt64 {
    tear_pbt_derive_subseed(baseSeed, index, streamTag)
}

/// An atom's simplicity rank (§2.4), from the core (conformance).
package func atomRank(value: UInt64, width: UInt64, shrinkToward: UInt64) -> UInt64 {
    tear_pbt_rank_of(value, width, shrinkToward)
}

/// The value with simplicity rank `rank` (§2.4), from the core (conformance).
package func rankToValue(rank: UInt64, width: UInt64, shrinkToward: UInt64) -> UInt64 {
    tear_pbt_value_of_rank(rank, width, shrinkToward)
}

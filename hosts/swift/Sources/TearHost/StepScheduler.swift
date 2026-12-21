import Foundation

/// The largest PCT `depth` accepted on the wire and applied by `StepScheduler`: 1024, matching
/// `tear-protocol`'s `MAX_PCT_DEPTH`. Larger depths are rejected by the wire decoder and clamped
/// by the scheduler.
public let maxPctDepth = 1024

public enum ScheduleKind: String, Sendable, Equatable {
    case random
    case pct
}

public struct ReplayDecision: Sendable, Equatable {
    public var at: Int
    public var pick: Int
    public var among: [String]?
    public var nth: Int?

    public init(at: Int, pick: Int, among: [String]? = nil, nth: Int? = nil) {
        self.at = at
        self.pick = pick
        self.among = among
        self.nth = nth
    }
}

public enum Schedule: Sendable, Equatable {
    case strategy(kind: ScheduleKind, seed: UInt64, depth: Int?, points: Int?, calls: Int?)
    case replay(decisions: [ReplayDecision], calls: Int?)

    public var calls: Int? {
        switch self {
        case .strategy(_, _, _, _, let c), .replay(_, let c):
            return c
        }
    }

    public var isActive: Bool {
        switch self {
        case .strategy:
            return true
        case .replay(let decisions, _):
            return !decisions.isEmpty
        }
    }
}

public struct ScheduleDecision: Sendable, Equatable {
    public var pick: Int
    public var runnable: [String]

    public init(pick: Int, runnable: [String]) {
        self.pick = pick
        self.runnable = runnable
    }
}

public struct ScheduleLog: Sendable, Equatable {
    public var decisions: [ScheduleDecision]
    public var labels: [String: String]
    public var forced: UInt64

    public init(decisions: [ScheduleDecision] = [], labels: [String: String] = [:], forced: UInt64 = 0) {
        self.decisions = decisions
        self.labels = labels
        self.forced = forced
    }
}

public struct StepTask: Sendable, Equatable {
    public var id: String
    public var label: String?

    public init(id: String, label: String? = nil) {
        self.id = id
        self.label = label
    }

    var name: String {
        label ?? id
    }
}

public struct StepSchedulerOptions: Sendable, Equatable {
    public var pctExpectedPoints: Int
    public var pctDepth: Int

    public init(pctExpectedPoints: Int = 8, pctDepth: Int = 2) {
        self.pctExpectedPoints = pctExpectedPoints
        self.pctDepth = pctDepth
    }
}

/// Exact port of crates/tear-protocol/src/step.rs SplitMix64 + StepScheduler.
private struct SplitMix64: Sendable {
    var state: UInt64

    init(_ seed: UInt64) {
        self.state = seed
    }

    mutating func nextUInt64() -> UInt64 {
        state = state &+ 0x9E37_79B9_7F4A_7C15
        var z = state
        z = (z ^ (z >> 30)) &* 0xBF58_476D_1CE4_E5B9
        z = (z ^ (z >> 27)) &* 0x94D0_49BB_1331_11EB
        return z ^ (z >> 31)
    }

    mutating func below(_ width: UInt64) -> UInt64 {
        if width <= 1 {
            return 0
        }
        let threshold = (0 &- width) % width
        while true {
            let x = nextUInt64()
            if x >= threshold {
                return x % width
            }
        }
    }

    mutating func chance(_ p: Double) -> Bool {
        let scale: UInt64 = 1 << 53
        return Double(below(scale)) < p * Double(scale)
    }
}

/// The same id order as `tear-protocol` and `@tear/host`: numeric-only ids first, in numeric
/// order (equal values break by raw length, so "0" sorts before "00"), then other ids
/// lexicographically. A strict total order, so the order never depends on the reported order.
private func compareIds(_ a: String, _ b: String) -> Bool {
    let aNum = isASCIIDigits(a)
    let bNum = isASCIIDigits(b)
    if aNum && bNum {
        return compareNumericIds(a, b) < 0
    }
    if aNum != bNum {
        return aNum
    }
    // Byte order, as `str::cmp` in Rust: Swift's `<` compares canonically equivalent strings
    // as equal, which would leave two distinct ids unordered.
    return a.utf8.lexicographicallyPrecedes(b.utf8)
}

private func isASCIIDigits(_ s: String) -> Bool {
    !s.utf8.isEmpty && s.utf8.allSatisfy { $0 >= 0x30 && $0 <= 0x39 }
}

/// Numeric ids have no leading zeros after trimming, so a longer trimmed value is larger; an
/// equal value is broken by raw length ("0" < "00"), then the ids are equal.
private func compareNumericIds(_ a: String, _ b: String) -> Int {
    let aTrim = Array(a.utf8.drop(while: { $0 == 0x30 }))
    let bTrim = Array(b.utf8.drop(while: { $0 == 0x30 }))
    if aTrim.count != bTrim.count {
        return aTrim.count < bTrim.count ? -1 : 1
    }
    if aTrim != bTrim {
        return aTrim.lexicographicallyPrecedes(bTrim) ? -1 : 1
    }
    if a.utf8.count != b.utf8.count {
        return a.utf8.count < b.utf8.count ? -1 : 1
    }
    return 0
}

private func findByLabel(
    _ replay: [ReplayDecision],
    used: [Bool],
    key: [String],
    nth: Int
) -> Int? {
    for (i, d) in replay.enumerated() {
        if used[i] { continue }
        guard let among = d.among else { continue }
        if (d.nth ?? 1) != nth { continue }
        if among.sorted() == key {
            return i
        }
    }
    return nil
}

/// Clamp `pick` in `among` and resolve that name in live order, counting duplicates as in Rust.
private func resolveLabel(_ d: ReplayDecision, names: [String]) -> Int {
    guard let among = d.among, !among.isEmpty, d.pick >= 0 else {
        return 0
    }
    let pick = min(d.pick, among.count - 1)
    let target = among[pick]
    var occ = 0
    for i in 0...pick where among[i] == target {
        occ += 1
    }
    var seen = 0
    for (idx, name) in names.enumerated() where name == target {
        seen += 1
        if seen == occ {
            return idx
        }
    }
    return names.firstIndex(of: target) ?? 0
}

public struct StepScheduler: Sendable {
    private let opts: StepSchedulerOptions
    private var schedule: Schedule?
    private var rng: SplitMix64?
    private var changePoints: Set<UInt64> = []
    private var used: [Bool] = []
    private var occurrences: [[String]: Int] = [:]
    private var demoted: [String] = []
    private var decisions: [ScheduleDecision] = []
    private var labels: [String: String] = [:]
    private var forced: UInt64 = 0
    private var totalChoices: UInt64 = 0

    public init(_ opts: StepSchedulerOptions = StepSchedulerOptions()) {
        self.opts = opts
    }

    /// Starts a request with tear's schedule. A step has several requests, its act and then its
    /// turn; the turn is a `continuation`. A continuation keeps the step's demotions, so a
    /// replay's turn orders its statements as the recorded one did, and under the same strategy
    /// it also keeps the PCT change points, choice counter and PRNG: the turn must not re-apply a
    /// change point the act already spent. Only the request's own decision log starts over. The
    /// engine's `points` estimate may grow between the act and the turn; that is the same step,
    /// so a continuation never compares it.
    public mutating func begin(_ schedule: Schedule?, continuation: Bool = false) {
        if continuation {
            var sameKind = false
            if let next = schedule, let current = self.schedule,
               case .strategy(let nextKind, _, _, _, _) = next,
               case .strategy(let currentKind, _, _, _, _) = current {
                sameKind = nextKind == currentKind
            }
            if sameKind {
                self.schedule = schedule
                self.decisions = []
                self.labels = [:]
                self.forced = 0
                return
            }
            let savedDemoted = demoted
            reset(schedule)
            demoted = savedDemoted
            return
        }
        reset(schedule)
    }

    private mutating func reset(_ schedule: Schedule?) {
        self = StepScheduler(opts)
        if case .strategy(let kind, let seed, let depthOpt, let pointsOpt, _) = schedule {
            var r = SplitMix64(seed)
            if kind == .pct {
                let depth = min(max(depthOpt ?? opts.pctDepth, 1), maxPctDepth)
                let k = max(pointsOpt ?? opts.pctExpectedPoints, 1)
                if depth > 1 {
                    for _ in 1..<depth {
                        changePoints.insert(r.below(UInt64(k)))
                    }
                }
            }
            self.rng = r
        }
        if case .replay(let replay, _) = schedule {
            self.used = Array(repeating: false, count: replay.count)
        }
        self.schedule = schedule
    }

    /// The runnable tasks in the default order: numeric-only ids first in numeric order (equal
    /// values broken by raw length, so "0" sorts before "00"), then other ids lexicographically;
    /// demoted tasks last. The same rule as `tear-protocol` and `@tear/host`.
    public func order(_ runnable: [StepTask]) -> [StepTask] {
        runnable.sorted { a, b in
            let ra = demoted.firstIndex(of: a.id)
            let rb = demoted.firstIndex(of: b.id)
            switch (ra, rb) {
            case (nil, nil):
                return compareIds(a.id, b.id)
            case (nil, .some):
                return true
            case (.some, nil):
                return false
            case (.some(let x), .some(let y)):
                return x < y
            }
        }
    }

    public mutating func pick(_ runnable: [StepTask]) -> Int {
        precondition(!runnable.isEmpty, "pick needs a runnable task")
        if runnable.count == 1 {
            forced += 1
            return 0
        }
        let ordered = order(runnable)
        let n = ordered.count
        let names = ordered.map(\.name)
        let key = names.sorted()
        let nth = (occurrences[key] ?? 0) + 1
        occurrences[key] = nth
        let point = totalChoices
        totalChoices += 1
        var idx = 0

        switch schedule {
        case .replay(let replay, _):
            if let i = findByLabel(replay, used: used, key: key, nth: nth) {
                used[i] = true
                idx = resolveLabel(replay[i], names: names)
            } else if let i = replay.indices.first(where: { !used[$0] && replay[$0].among == nil && replay[$0].at >= 0 && UInt64(replay[$0].at) == point }) {
                used[i] = true
                idx = min(max(replay[i].pick, 0), n - 1)
            }
        case .strategy(let kind, _, _, _, _):
            var r = rng!
            switch kind {
            case .random:
                if !r.chance(0.5) {
                    idx = 1 + Int(r.below(UInt64(n - 1)))
                }
            case .pct:
                if changePoints.contains(point) {
                    idx = 1 + Int(r.below(UInt64(n - 1)))
                }
            }
            rng = r
        case nil:
            break
        }

        if idx > 0 {
            let leader = ordered[0].id
            demoted.removeAll { $0 == leader }
            demoted.append(leader)
        }
        for t in ordered {
            if let l = t.label {
                labels[t.id] = l
            }
        }
        decisions.append(ScheduleDecision(pick: idx, runnable: ordered.map(\.id)))
        let pickedId = ordered[idx].id
        return runnable.firstIndex { $0.id == pickedId } ?? 0
    }

    public func log() -> ScheduleLog {
        ScheduleLog(decisions: decisions, labels: labels, forced: forced)
    }
}

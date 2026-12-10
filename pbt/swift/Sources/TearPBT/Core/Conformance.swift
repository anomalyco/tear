import TearPBTCore

// tear-pbt-core's shrinker and target archive on their own, for the conformance runner's
// shrinking and targeting families (package access: TearPBTConformance only).

/// The result of shrinking a failure and then its secondary failures (§6.2–§6.4).
package struct CoreShrinkResult<Value> {
    package let bestTape: PlainTape
    package let bestValue: Value
    package let trials: Int
    /// Secondary failures, each shrunk with a quarter of the budget, in origin order.
    package let secondary: [(origin: FailureOrigin, value: Value, tape: PlainTape)]
}

/// Shrinks a failure with the core's shrinker, running each candidate with `evaluate`, which
/// returns the failure it found (if any), its effective tape and its value.
package func shrinkWithCore<Value>(
    initialTape: PlainTape,
    initialValue: Value,
    targetOrigin: FailureOrigin,
    maxTrials: Int,
    maxStalls: Int = 200,
    evaluate: (PlainTape) -> (FailureOrigin?, PlainTape, Value?)
) throws(CoreError) -> CoreShrinkResult<Value> {
    var values: [Value] = [initialValue]
    var w = CoreWriter()
    w.spans(initialTape.spans)
    w.origin(targetOrigin)
    w.u32(0)
    w.count(maxTrials)
    w.count(maxStalls)
    let handle = try Core.handle(tear_pbt_shrink_new(Core.send(w.bytes, words: initialTape.words), UInt32(w.bytes.count)))
    defer { tear_pbt_shrink_free(handle) }
    while try Core.check(tear_pbt_shrink_next(handle)) == 1 {
        let (origin, effective, value) = evaluate(PlainTape(words: Core.receive().words))
        var reply = CoreWriter()
        reply.spans(effective.spans)
        if let origin, let value {
            reply.bool(true)
            reply.origin(origin)
            values.append(value)
            reply.u32(UInt32(values.count - 1))
        } else {
            reply.bool(false)
        }
        try Core.check(tear_pbt_shrink_report(handle, Core.send(reply.bytes, words: effective.words), UInt32(reply.bytes.count)))
    }
    let r = Core.receive().msg
    let bestTape = r.inlineTape()
    let bestValue = values[Int(r.u32())]
    let trials = r.count()
    let secondary = (0..<r.count()).map { _ in
        let origin = r.origin()
        let value = values[Int(r.u32())]
        return (origin: origin, value: value, tape: r.inlineTape())
    }
    return CoreShrinkResult(bestTape: bestTape, bestValue: bestValue, trials: trials, secondary: secondary)
}

/// One Phase 4 step the archive proposes (§5.4).
package enum TargetMutationProposal {
    case emptyArchive
    case skipped(label: String)
    case candidate(label: String, tape: PlainTape, fallbackRng: SplitMix64, mutSeed: UInt64)
}

/// The core's Phase 4 target archive (§5.4).
package final class CoreTargetArchive {
    private let handle: UInt32

    package init() {
        _ = Core.checked
        handle = tear_pbt_archive_new()
    }

    deinit { tear_pbt_archive_free(handle) }

    /// Merges a passing trial's scores; returns the labels whose best entry changed.
    package func observe(scores: [String: Double], tape: PlainTape, seed: UInt64) throws(CoreError) -> [String] {
        var w = CoreWriter()
        w.spans(tape.spans)
        w.u64(seed)
        w.count(scores.count)
        for (label, score) in scores.sorted(by: { $0.key < $1.key }) {
            w.str(label)
            w.f64(score)
        }
        try Core.check(tear_pbt_archive_merge(handle, Core.send(w.bytes, words: tape.words), UInt32(w.bytes.count)))
        let r = Core.receive().msg
        return (0..<r.count()).map { _ in r.str() }
    }

    package func proposeMutation(step: Int, masterSeed: UInt64) throws(CoreError) -> TargetMutationProposal {
        let tag = try Core.check(tear_pbt_archive_propose(handle, masterSeed, UInt32(step)))
        let (words, msg) = Core.receive()
        switch tag {
        case 0:
            return .emptyArchive
        case 1:
            return .skipped(label: msg.str())
        default:
            let label = msg.str()
            let state = msg.u64()
            return .candidate(label: label, tape: PlainTape(words: words), fallbackRng: SplitMix64(seed: state), mutSeed: msg.u64())
        }
    }

    /// The best entry per label, in label order.
    package func best() throws(CoreError) -> [(label: String, score: Double, tape: PlainTape)] {
        try Core.check(tear_pbt_archive_best(handle))
        let r = Core.receive().msg
        return (0..<r.count()).map { _ in
            let label = r.str()
            let score = r.f64()
            return (label: label, score: score, tape: r.inlineTape())
        }
    }

    package var isEmpty: Bool {
        ((try? best()) ?? []).isEmpty
    }
}

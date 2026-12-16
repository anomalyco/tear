import Foundation
import TearPBT

func evalFailurePredicate(_ val: DSLValue, pred: JSONValue) throws -> FailureOrigin? {
    let op = try requireString(pred, "op")
    let origin = FailureOrigin(
        property: pred["property"]?.stringValue ?? "default",
        operatorPath: pred["operator"]?.stringValue ?? "assertion",
        verdict: pred["verdict"]?.stringValue ?? "assertionFailed"
    )

    switch op {
    case "intGe":
        guard let th = pred["threshold"]?.int64Value, let cmp = val.compareInt64(th) else {
            throw RunnerError("invalid intGe")
        }
        return (cmp == .orderedSame || cmp == .orderedDescending) ? origin : nil

    case "intLe":
        guard let th = pred["threshold"]?.int64Value, let cmp = val.compareInt64(th) else {
            throw RunnerError("invalid intLe")
        }
        return (cmp == .orderedSame || cmp == .orderedAscending) ? origin : nil

    case "intEq":
        guard let target = pred["value"]?.int64Value, let cmp = val.compareInt64(target) else {
            throw RunnerError("invalid intEq")
        }
        return cmp == .orderedSame ? origin : nil

    case "firstGeOrSecondGe":
        guard case .array(let arr) = val, arr.count >= 2,
              let minFirst = pred["minFirst"]?.int64Value,
              let minSecond = pred["minSecond"]?.int64Value,
              let c0 = arr[0].compareInt64(minFirst),
              let c1 = arr[1].compareInt64(minSecond) else {
            throw RunnerError("invalid firstGeOrSecondGe")
        }
        let ok = (c0 != .orderedAscending) || (c1 != .orderedAscending)
        return ok ? origin : nil

    case "reverseNotEqual":
        guard case .array(let arr) = val else { throw RunnerError("expected array") }
        return arr != Array(arr.reversed()) ? origin : nil

    case "arraySumGe":
        guard case .array(let arr) = val, let th = pred["threshold"]?.int64Value else {
            throw RunnerError("invalid arraySumGe")
        }
        let minCount = pred["minCount"]?.intValue ?? 1
        if arr.count < minCount { return nil }
        let sum = arr.reduce(Int64(0)) { $0 + ($1.asInt64 ?? 0) }
        return sum >= th ? origin : nil

    case "pairSumGe":
        guard case .array(let arr) = val, arr.count >= 2,
              let a = arr[0].asInt64, let b = arr[1].asInt64,
              let th = pred["threshold"]?.int64Value else {
            throw RunnerError("invalid pairSumGe")
        }
        return (a + b) >= th ? origin : nil

    case "coupledEqualGe":
        guard case .array(let arr) = val, arr.count >= 2,
              let a = arr[0].asInt64, let b = arr[1].asInt64,
              let th = pred["threshold"]?.int64Value else {
            throw RunnerError("invalid coupledEqualGe")
        }
        return (a == b && a >= th) ? origin : nil

    case "hasDuplicate":
        guard case .array(let arr) = val else { throw RunnerError("expected array") }
        let uniqueCount = Set(arr.map(\.canonicalKey)).count
        return uniqueCount != arr.count ? origin : nil

    case "notSorted":
        guard case .array(let arr) = val else { throw RunnerError("expected array") }
        if arr.count < 2 { return nil }
        for i in 0..<(arr.count - 1) {
            if let a = arr[i].asInt64, let b = arr[i + 1].asInt64, a > b {
                return origin
            }
        }
        return nil

    case "nestedTotalLenGe":
        guard case .array(let outer) = val, let th = pred["threshold"]?.intValue else {
            throw RunnerError("invalid nestedTotalLenGe")
        }
        let tot = outer.reduce(0) { acc, el in
            if case .array(let inner) = el { return acc + inner.count }
            return acc
        }
        return tot >= th ? origin : nil

    case "containsSubstring":
        guard case .string(let s) = val else { throw RunnerError("expected string") }
        let sub = try requireString(pred, "sub")
        return s.contains(sub) ? origin : nil

    case "unicodeNonAscii":
        guard case .string(let s) = val else { throw RunnerError("expected string") }
        return s.unicodeScalars.contains(where: { $0.value >= 128 }) ? origin : nil

    case "unicodeAstral":
        guard case .string(let s) = val else { throw RunnerError("expected string") }
        return s.unicodeScalars.contains(where: { $0.value >= 0x10000 }) ? origin : nil

    case "floatGe":
        guard case .float64(let d) = val, let th = pred["threshold"]?.doubleValue else {
            throw RunnerError("invalid floatGe")
        }
        if d.isNaN { return nil }
        return d >= th ? origin : nil

    case "floatIsNan":
        guard case .float64(let d) = val else { throw RunnerError("expected float64") }
        return d.isNaN ? origin : nil

    case "recordConstraint":
        guard let activeVal = val.field("active"),
              let countVal = val.field("count")?.asInt64,
              case .string(let tagStr) = val.field("tag") ?? .null,
              let minCount = pred["minCount"]?.int64Value,
              let minTagLen = pred["minTagLen"]?.intValue else {
            throw RunnerError("invalid recordConstraint")
        }
        let ok = (activeVal == .bool(true))
            && (countVal >= minCount)
            && (tagStr.unicodeScalars.count >= minTagLen)
        return ok ? origin : nil

    case "flatMapDiffGe":
        guard case .array(let arr) = val, arr.count >= 2,
              let lo = arr[0].asInt64, let hi = arr[1].asInt64,
              let minLo = pred["minLo"]?.int64Value,
              let th = pred["threshold"]?.int64Value else {
            throw RunnerError("invalid flatMapDiffGe")
        }
        return (lo >= minLo && (hi - lo) >= th) ? origin : nil

    case "treeLeavesSumGe":
        guard let th = pred["threshold"]?.int64Value else {
            throw RunnerError("invalid treeLeavesSumGe")
        }
        func leafSum(_ node: DSLValue) -> Int64 {
            if let leaf = node.asInt64 { return leaf }
            if let branchVal = node.field("branch"), case .array(let children) = branchVal {
                return children.reduce(Int64(0)) { $0 + leafSum($1) }
            }
            return 0
        }
        return leafSum(val) >= th ? origin : nil

    case "deepIntSumGe":
        guard let th = pred["threshold"]?.int64Value else {
            throw RunnerError("invalid deepIntSumGe")
        }
        func deepSum(_ node: DSLValue) -> Int64 {
            switch node {
            case .int64(let n): return n
            case .uint64(let n): return Int64(truncatingIfNeeded: n)
            case .int128(let n): return Int64(truncatingIfNeeded: n)
            case .uint128(let n): return Int64(truncatingIfNeeded: n)
            case .array(let xs): return xs.reduce(Int64(0)) { $0 + deepSum($1) }
            case .object(let fields): return fields.reduce(Int64(0)) { $0 + deepSum($1.1) }
            default: return 0
            }
        }
        return deepSum(val) >= th ? origin : nil

    case "bytesSumGe":
        guard case .bytes(let data) = val, let th = pred["threshold"]?.int64Value else {
            throw RunnerError("invalid bytesSumGe")
        }
        let sum = data.reduce(Int64(0)) { $0 + Int64($1) }
        return sum >= th ? origin : nil

    case "multiBug":
        guard let branches = pred["branches"]?.arrayValue else {
            throw RunnerError("missing multiBug branches")
        }
        for b in branches {
            if let hit = try evalFailurePredicate(val, pred: b) {
                return hit
            }
        }
        return nil

    default:
        throw RunnerError("unknown failurePredicate op: \(op)")
    }
}

func handleShrinkingCase(_ c: JSONValue) throws -> JSONValue {
    let seed = try requireUInt64(c, "seed")
    let maxRuns = try requireInt(c, "maxRuns")
    let maxShrinkTrials = try requireInt(c, "maxShrinkTrials")
    guard let gSpec = c["generator"], let predSpec = c["failurePredicate"] else {
        throw RunnerError("missing generator or failurePredicate")
    }
    let genKind = try requireString(gSpec, "kind")
    let gen = try buildDSLGen(gSpec)

    func evalTape(_ tape: PlainTape) -> (FailureOrigin?, PlainTape, DSLValue?) {
        let src = ChoiceSource(replayTape: tape)
        do {
            let v = try gen.drawRoot(from: src)
            let orig = try evalFailurePredicate(v, pred: predSpec)
            return (orig, src.output, v)
        } catch {
            return (nil, src.output, nil)
        }
    }

    var foundTape: PlainTape?
    var foundOrigin: FailureOrigin?
    var foundRunSeed: UInt64 = seed
    var validRuns = 0

    for attempt in 0..<(maxRuns * 10) {
        if validRuns >= maxRuns { break }
        let rSeed = deriveSubseed(baseSeed: seed, index: UInt64(attempt), streamTag: SubseedTag.runIndex)
        let src = ChoiceSource(rng: SplitMix64(seed: rSeed), biasEnabled: true)
        do {
            let val = try gen.drawRoot(from: src)
            if let orig = try evalFailurePredicate(val, pred: predSpec) {
                foundTape = src.output
                foundOrigin = orig
                foundRunSeed = rSeed
                break
            }
            validRuns += 1
        } catch is ChoiceError {
            continue
        }
    }

    guard let initialTape = foundTape, let targetOrigin = foundOrigin else {
        throw RunnerError("failed to find planted bug within \(maxRuns) runs")
    }

    // §6.5 Confirmation replay
    let (confOrig, confTape, confVal) = evalTape(initialTape)
    guard confOrig == targetOrigin, let confirmedValue = confVal else {
        throw RunnerError("confirmation replay diverged")
    }

    let shrinkRes = try shrinkWithCore(
        initialTape: confTape,
        initialValue: confirmedValue,
        targetOrigin: targetOrigin,
        maxTrials: maxShrinkTrials,
        evaluate: evalTape
    )
    let secondaryVals = shrinkRes.secondary.map { encodeDSLValue($0.value, genKind: genKind) }

    let minimalToken = try encodeToken(seed: foundRunSeed, plainTape: shrinkRes.bestTape)
    return .object([
        "minimalValue": encodeDSLValue(shrinkRes.bestValue, genKind: genKind),
        "minimalTape": tapeToJSON(shrinkRes.bestTape),
        "minimalToken": .string(minimalToken),
        "secondaryMinimalValues": .array(secondaryVals),
    ])
}

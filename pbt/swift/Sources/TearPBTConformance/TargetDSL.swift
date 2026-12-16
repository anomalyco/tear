import Foundation
import TearPBT

func evalTargetScore(_ val: DSLValue, fnSpec: JSONValue) throws -> Double {
    let op = try requireString(fnSpec, "op")
    switch op {
    case "intVal":
        guard let d = val.asDoubleInt else { throw RunnerError("expected integer in intVal") }
        return d

    case "negAbsDiff":
        guard let d = val.asDoubleInt, let target = fnSpec["target"]?.doubleValue else {
            throw RunnerError("invalid negAbsDiff")
        }
        return -abs(d - target)

    case "tupleElem":
        guard case .array(let arr) = val, let idx = fnSpec["index"]?.intValue, idx >= 0, idx < arr.count,
              let d = arr[idx].asDoubleInt else {
            throw RunnerError("invalid tupleElem")
        }
        return d

    case "pairWeightedSum":
        guard case .array(let arr) = val, arr.count >= 2,
              let a = arr[0].asDoubleInt, let b = arr[1].asDoubleInt,
              let w0 = fnSpec["w0"]?.doubleValue, let w1 = fnSpec["w1"]?.doubleValue else {
            throw RunnerError("invalid pairWeightedSum")
        }
        return w0 * a + w1 * b

    case "stringScalarLen":
        guard case .string(let s) = val else { throw RunnerError("expected string in stringScalarLen") }
        return Double(s.unicodeScalars.count)

    case "constantScore":
        guard let raw = fnSpec["value"] else { throw RunnerError("missing constantScore value") }
        return try parseDSLFloat(raw, "constantScore.value")

    default:
        throw RunnerError("unknown target score op: \(op)")
    }
}

func handleTargetingCase(_ c: JSONValue) throws -> JSONValue {
    let seed = try requireUInt64(c, "seed")
    let maxRuns = try requireInt(c, "maxRuns")
    let targetSteps = try requireInt(c, "targetSteps")
    let maxShrinkTrials = c["maxShrinkTrials"]?.intValue ?? 1_000
    guard let gSpec = c["generator"], let targetsArr = c["targets"]?.arrayValue else {
        throw RunnerError("missing generator or targets")
    }
    let genKind = try requireString(gSpec, "kind")
    let gen = try buildDSLGen(gSpec)
    let predSpec = c["failurePredicate"]

    func evalReplayTape(_ tape: PlainTape) -> (FailureOrigin?, PlainTape, DSLValue?) {
        let src = ChoiceSource(replayTape: tape)
        do {
            let v = try gen.drawRoot(from: src)
            let orig = try predSpec.flatMap { try evalFailurePredicate(v, pred: $0) }
            return (orig, src.output, v)
        } catch {
            return (nil, src.output, nil)
        }
    }

    func shrinkAndFormat(
        failedPhase: String,
        failedStep: Int,
        trialSeed: UInt64,
        initTape: PlainTape,
        initOrigin: FailureOrigin,
        phase4Steps: [JSONValue]
    ) throws -> JSONValue {
        let (confOrig, confTape, confVal) = evalReplayTape(initTape)
        guard confOrig == initOrigin, let confirmedValue = confVal else {
            throw RunnerError("confirmation replay diverged in targeting case")
        }
        let shrinkRes = try shrinkWithCore(
            initialTape: confTape,
            initialValue: confirmedValue,
            targetOrigin: initOrigin,
            maxTrials: maxShrinkTrials,
            evaluate: evalReplayTape
        )
        let minimalToken = try encodeToken(seed: trialSeed, plainTape: shrinkRes.bestTape)
        return .object([
            "status": .string("failed"),
            "failedPhase": .string(failedPhase),
            "failedStep": .int(Int64(failedStep)),
            "phase4Steps": .array(phase4Steps),
            "minimalValue": encodeDSLValue(shrinkRes.bestValue, genKind: genKind),
            "minimalTape": tapeToJSON(shrinkRes.bestTape),
            "minimalToken": .string(minimalToken),
        ])
    }

    let archive = CoreTargetArchive()
    var bestValues: [String: DSLValue] = [:]
    var validRuns = 0

    for attempt in 0..<(maxRuns * 10) {
        if validRuns >= maxRuns { break }
        let trialSeed = deriveSubseed(baseSeed: seed, index: UInt64(attempt), streamTag: SubseedTag.runIndex)
        let src = ChoiceSource(rng: SplitMix64(seed: trialSeed), biasEnabled: true)
        let val: DSLValue
        do {
            val = try gen.drawRoot(from: src)
        } catch is ChoiceError {
            continue
        }

        let cx = PropertyContext()
        do {
            for t in targetsArr {
                let label = try requireString(t, "label")
                guard let fnSpec = t["fn"] else { throw RunnerError("missing target fn") }
                try cx.target(evalTargetScore(val, fnSpec: fnSpec), label: label)
            }
        } catch is PropertyUsageError {
            return .object(["status": .string("usageError")])
        }

        if let ps = predSpec, let orig = try evalFailurePredicate(val, pred: ps) {
            return try shrinkAndFormat(
                failedPhase: "phase3",
                failedStep: attempt,
                trialSeed: trialSeed,
                initTape: src.output,
                initOrigin: orig,
                phase4Steps: []
            )
        }

        validRuns += 1
        for lbl in try archive.observe(scores: cx.recordedTargetScores, tape: src.output, seed: trialSeed) {
            bestValues[lbl] = val
        }
    }

    var phase4Steps: [JSONValue] = []
    if !archive.isEmpty && targetSteps > 0 {
        phase4Loop: for step in 0..<targetSteps {
            let chosenLabel: String
            let candTape: PlainTape
            let fbRng: SplitMix64
            let mutSeed: UInt64
            switch try archive.proposeMutation(step: step, masterSeed: seed) {
            case .emptyArchive:
                break phase4Loop
            case .skipped(let lbl):
                phase4Steps.append(.object([
                    "step": .int(Int64(step)),
                    "label": .string(lbl),
                    "status": .string("skipped"),
                ]))
                continue phase4Loop
            case .candidate(let lbl, let tape, let rng, let mSeed):
                chosenLabel = lbl
                candTape = tape
                fbRng = rng
                mutSeed = mSeed
            }

            let src = ChoiceSource(replayTape: candTape, fallbackRng: fbRng)
            let val: DSLValue
            do {
                val = try gen.drawRoot(from: src)
            } catch is ChoiceError {
                phase4Steps.append(.object([
                    "step": .int(Int64(step)),
                    "label": .string(chosenLabel),
                    "status": .string("rejected"),
                ]))
                continue
            }

            let cx = PropertyContext()
            do {
                for t in targetsArr {
                    let label = try requireString(t, "label")
                    guard let fnSpec = t["fn"] else { throw RunnerError("missing target fn") }
                    try cx.target(evalTargetScore(val, fnSpec: fnSpec), label: label)
                }
            } catch is PropertyUsageError {
                return .object(["status": .string("usageError")])
            }

            let stepScores = cx.recordedTargetScores
            if let ps = predSpec, let orig = try evalFailurePredicate(val, pred: ps) {
                return try shrinkAndFormat(
                    failedPhase: "phase4",
                    failedStep: step,
                    trialSeed: mutSeed,
                    initTape: src.output,
                    initOrigin: orig,
                    phase4Steps: phase4Steps
                )
            }

            var scoresDict: [String: JSONValue] = [:]
            for (k, v) in stepScores {
                scoresDict[k] = .double(v)
            }
            phase4Steps.append(.object([
                "step": .int(Int64(step)),
                "label": .string(chosenLabel),
                "status": .string("ok"),
                "value": encodeDSLValue(val, genKind: genKind),
                "scores": .object(scoresDict),
            ]))
            for lbl in try archive.observe(scores: stepScores, tape: src.output, seed: mutSeed) {
                bestValues[lbl] = val
            }
        }
    }

    var bestByLabel: [String: JSONValue] = [:]
    for entry in try archive.best() {
        let lbl = entry.label
        guard let val = bestValues[lbl] else {
            throw RunnerError("missing best entry for label \(lbl)")
        }
        bestByLabel[lbl] = .object([
            "score": .double(entry.score),
            "value": encodeDSLValue(val, genKind: genKind),
            "tape": tapeToJSON(entry.tape),
        ])
    }
    return .object([
        "status": .string("ok"),
        "phase4Steps": .array(phase4Steps),
        "bestByLabel": .object(bestByLabel),
    ])
}

func handleCampaignTokenCase(_ campaign: JSONValue) throws -> JSONValue {
    let seed = try requireUInt64(campaign, "seed")
    let maxRuns = try requireInt(campaign, "maxRuns")
    let targetSteps = campaign["targetSteps"]?.intValue ?? 0
    let maxShrinkTrials = campaign["maxShrinkTrials"]?.intValue ?? 1_000
    guard let gSpec = campaign["generator"], let predSpec = campaign["failurePredicate"] else {
        throw RunnerError("missing campaign generator or failurePredicate")
    }
    let targetsArr = campaign["targets"]?.arrayValue ?? []
    let gen = try buildDSLGen(gSpec)

    let profile = Profile(
        name: "campaign-token",
        maxRuns: maxRuns,
        targetSteps: targetSteps,
        maxShrinkTrials: maxShrinkTrials,
        maxShrinkStalls: 200,
        slowCaseMs: nil
    )
    let cfg = PropertyConfig(
        testId: "campaign-token",
        profile: profile,
        seed: seed,
        environment: ["PBT_FAILURE_DIR": "none"]
    )

    do {
        // No test file: the conformance token is the same in every host (§7.1.1).
        try checkProperty(gen, config: cfg, fileID: "") { cx, val in
            for t in targetsArr {
                let label = try requireString(t, "label")
                guard let fnSpec = t["fn"] else { throw RunnerError("missing target fn") }
                try cx.target(evalTargetScore(val, fnSpec: fnSpec), label: label)
            }
            if let orig = try evalFailurePredicate(val, pred: predSpec) {
                throw PropertyAssertionError(
                    "planted campaign failure",
                    property: orig.property,
                    operatorPath: orig.operatorPath,
                    verdict: orig.verdict
                )
            }
        }
    } catch let failure as PropertyFailureError {
        guard let tok = failure.report.replayToken else {
            throw RunnerError("expected PropertyFailureError to carry replayToken")
        }
        let dec = try decodeToken(tok)
        return .object([
            "valid": .bool(true),
            "decoded": decodedTokenToJSON(dec),
            "reencoded": .string(tok),
        ])
    }
    throw RunnerError("expected campaign token case to fail")
}

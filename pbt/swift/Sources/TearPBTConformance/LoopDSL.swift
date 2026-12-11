import Foundation
import TearPBT

/// The `loop` family: run-loop and failure-file semantics (D30, D32) through the real
/// `checkProperty` and `FailureDatabase`.
func handleLoopCase(_ c: JSONValue) throws -> JSONValue {
    let testId = try requireString(c, "testId")
    let seed = try requireUInt64(c, "seed")
    let maxRuns = try requireInt(c, "maxRuns")
    let maxShrinkTrials = try requireInt(c, "maxShrinkTrials")
    guard let gSpec = c["generator"] else { throw RunnerError("missing generator") }
    let genKind = try requireString(gSpec, "kind")
    let gen = try buildDSLGen(gSpec)
    let assume = c["assumePredicate"].flatMap { $0 == .null ? nil : $0 }
    let failure = c["failurePredicate"].flatMap { $0 == .null ? nil : $0 }
    let saved = c["saved"]?.arrayValue ?? []
    let replay = c["replay"]?.stringValue

    // §13.1.6: each saved entry names its own test id (defaulting to the case's) and the file
    // holds every entry the store handed the run, including other tests' (§8.1.3).
    let initial: [FailureDBEntry] = try saved.map { e in
        guard let o = e["origin"] else { throw RunnerError("missing saved origin") }
        return FailureDBEntry(
            testId: e["testId"]?.stringValue ?? testId,
            origin: FailureOrigin(
                property: try requireString(o, "property"),
                operatorPath: try requireString(o, "operator"),
                verdict: try requireString(o, "verdict")
            ),
            token: try requireString(e, "token"),
            flaky: e["flaky"]?.boolValue ?? false,
            recordedAt: ""
        )
    }

    // §13.1.6: PBT_PROFILE carries the case's name even when it isn't registered, so the
    // library's own resolution throws InvalidProfile/MissingReplayToken; a replay token always
    // runs under the replay profile, whatever the name.
    let profile = Profile(
        name: "loop",
        maxRuns: maxRuns,
        targetSteps: 0,
        maxShrinkTrials: maxShrinkTrials,
        maxShrinkStalls: 200,
        slowCaseMs: nil
    )

    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("tear-pbt-loop-\(UUID().uuidString)")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    if !initial.isEmpty {
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        var data = Data()
        for e in initial {
            data.append(try encoder.encode(e))
            data.append(0x0A)
        }
        try data.write(to: dir.appendingPathComponent(sanitizeTestId(testId) + ".jsonl"))
    }

    var env = ["PBT_FAILURE_DIR": dir.path]
    if let replay { env["PBT_REPLAY"] = replay }
    // The library's environment resolution must see the case's name: under a replay it ignores
    // PBT_PROFILE itself; without one an unknown name or "replay" throws.
    if let name = c["profile"]?.stringValue { env["PBT_PROFILE"] = name }
    let config = PropertyConfig(testId: testId, profile: profile, seed: seed, environment: env)

    var verdict = "passed"
    var seeded = seed
    var report: PropertyReport?
    var token: String?
    do {
        // No test file: the conformance token is the same in every host (§7.1.1).
        report = try checkProperty(gen, config: config, fileID: "") { cx, val in
            if let a = assume, try evalFailurePredicate(val, pred: a) != nil {
                try cx.assume(false)
            }
            if let f = failure, let o = try evalFailurePredicate(val, pred: f) {
                throw PropertyAssertionError("planted failure", property: o.property, operatorPath: o.operatorPath, verdict: o.verdict)
            }
        }
        seeded = report?.seed ?? seed
    } catch let err as PropertyFailureError {
        verdict = err.report.outcomeLabel
        token = err.report.replayToken
        report = err.propertyReport
        // §12.4: the failure report's master seed is the campaign seed, even for a Phase 2
        // failure whose token keeps its own trial seed.
        seeded = err.report.masterSeed
    } catch let err as PropertyConfigurationError {
        switch err {
        case .unknownProfile:
            return loopUsageResult(verdict: "InvalidProfile", saved: initial)
        case .missingReplayToken:
            return loopUsageResult(verdict: "MissingReplayToken", saved: initial)
        default:
            throw err
        }
    }

    var minimal = JSONValue.null
    if let token {
        let v = try gen.drawRoot(from: ChoiceSource(replayTape: try decodeToken(token).tape))
        minimal = encodeDSLValue(v, genKind: genKind)
    }
    let statistics: [JSONValue] = (report?.statistics ?? []).map {
        .object(["category": .string($0.category), "tag": .string($0.tag), "runs": .int(Int64($0.runs)), "hits": .int(Int64($0.hits))])
    }
    let after = FailureDatabase(directory: dir).loadEntries(testId: testId)
    return .object([
        "verdict": .string(verdict),
        "seed": .string(String(seeded)),
        "runs": .int(Int64(report?.runs ?? 0)),
        "rejected": .int(Int64(report?.rejected ?? 0)),
        "statistics": .array(statistics),
        "token": token.map { .string($0) } ?? .null,
        "minimalValue": minimal,
        "saved": .array(savedJSON(after)),
    ])
}

/// The §13.1.6 shape of the store afterwards: every entry names its test id, in the stored order
/// of §8.1.3 (by origin, then test id). The entries come from the file as it was written, so this
/// must not re-sort them: that would hide a store that wrote the wrong order.
private func savedJSON(_ entries: [FailureDBEntry]) -> [JSONValue] {
    entries
        .map {
            .object([
                "testId": .string($0.testId),
                "origin": .object([
                    "property": .string($0.origin.property),
                    "operator": .string($0.origin.operatorPath),
                    "verdict": .string($0.origin.verdict),
                ]),
                "token": .string($0.token),
                "flaky": .bool($0.flaky),
            ])
        }
}

/// A usage error before the run starts: no report, seed "0", and the store untouched.
private func loopUsageResult(verdict: String, saved: [FailureDBEntry]) -> JSONValue {
    .object([
        "verdict": .string(verdict),
        "seed": .string("0"),
        "runs": .int(0),
        "rejected": .int(0),
        "statistics": .array([]),
        "token": .null,
        "minimalValue": .null,
        "saved": .array(savedJSON(saved)),
    ])
}

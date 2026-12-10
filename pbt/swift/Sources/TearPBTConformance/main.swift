import Foundation
import TearPBT

func handlePRNGCase(_ c: JSONValue) throws -> JSONValue {
    let op = try requireString(c, "op")
    switch op {
    case "sequence":
        var rng = SplitMix64(seed: try requireUInt64(c, "seed"))
        let count = try requireInt(c, "count")
        var outs: [JSONValue] = []
        outs.reserveCapacity(count)
        for _ in 0..<count {
            outs.append(.string(String(rng.nextUInt64())))
        }
        return .object([
            "u64s": .array(outs),
            "endState": .string(String(rng.state)),
        ])

    case "below":
        var rng = SplitMix64(seed: try requireUInt64(c, "seed"))
        let width = try requireUInt64(c, "width")
        let count = try requireInt(c, "count")
        var outs: [JSONValue] = []
        outs.reserveCapacity(count)
        for _ in 0..<count {
            outs.append(.string(String(rng.below(width))))
        }
        return .object([
            "u64s": .array(outs),
            "endState": .string(String(rng.state)),
        ])

    case "chance":
        var rng = SplitMix64(seed: try requireUInt64(c, "seed"))
        guard let p = c["p"]?.doubleValue else {
            throw RunnerError("missing double field p")
        }
        let count = try requireInt(c, "count")
        var outs: [JSONValue] = []
        outs.reserveCapacity(count)
        for _ in 0..<count {
            outs.append(.bool(rng.chance(p)))
        }
        return .object([
            "bools": .array(outs),
            "endState": .string(String(rng.state)),
        ])

    case "weighted_index":
        var rng = SplitMix64(seed: try requireUInt64(c, "seed"))
        guard let weightsArr = c["weights"]?.arrayValue else {
            throw RunnerError("missing array field weights")
        }
        let weights: [UInt32] = try weightsArr.map { item in
            guard let w = item.intValue, w >= 0 else {
                throw RunnerError("invalid weight")
            }
            return UInt32(w)
        }
        let count = try requireInt(c, "count")
        var outs: [JSONValue] = []
        outs.reserveCapacity(count)
        for _ in 0..<count {
            outs.append(.int(Int64(rng.weightedIndex(weights))))
        }
        return .object([
            "indices": .array(outs),
            "endState": .string(String(rng.state)),
        ])

    case "derive_subseed":
        let seed = try requireUInt64(c, "seed")
        let index = try requireUInt64(c, "index")
        let streamTag = try requireUInt64(c, "streamTag")
        let sub = deriveSubseed(baseSeed: seed, index: index, streamTag: streamTag)
        return .object([
            "u64": .string(String(sub)),
        ])

    case "atom_rank":
        let v = try requireUInt64(c, "value")
        let w = try requireUInt64(c, "width")
        let z = try requireUInt64(c, "shrinkToward")
        let rk = atomRank(value: v, width: w, shrinkToward: z)
        let rt = rankToValue(rank: rk, width: w, shrinkToward: z)
        return .object([
            "rank": .string(String(rk)),
            "roundtripValue": .string(String(rt)),
        ])

    default:
        throw RunnerError("unknown prng op: \(op)")
    }
}

func handleCase(family: String, caseObj: JSONValue) throws -> JSONValue {
    switch family {
    case "prng":
        return try handlePRNGCase(caseObj)
    case "generators":
        return try handleGeneratorCase(caseObj)
    case "tokens":
        return try handleTokenCase(caseObj)
    case "targeting":
        return try handleTargetingCase(caseObj)
    case "shrinking":
        return try handleShrinkingCase(caseObj)
    case "loop":
        return try handleLoopCase(caseObj)
    default:
        throw RunnerError("unsupported family: \(family)")
    }
}

func runMainLoop() {
    let decoder = JSONDecoder()
    let encoder = JSONEncoder()

    while let line = readLine(strippingNewline: true) {
        let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            continue
        }
        let resp: JSONValue
        do {
            let req = try decoder.decode(JSONValue.self, from: Data(trimmed.utf8))
            let op = try requireString(req, "op")
            if op == "hello" {
                resp = .object([
                    "ok": .bool(true),
                    "language": .string("swift"),
                    "capabilities": .array([
                        .string("prng"),
                        .string("generators"),
                        .string("tokens"),
                        .string("targeting"),
                        .string("shrinking"),
                        .string("loop"),
                        .string("int128"),
                        .string("nonzero"),
                        .string("float32"),
                        .string("loop-seed"),
                        .string("loop-profile"),
                        .string("loop-test-ids"),
                    ]),
                ])
            } else if op == "run_case" {
                let family = try requireString(req, "family")
                guard let caseObj = req["case"] else {
                    throw RunnerError("missing case object")
                }
                let caseId = caseObj["id"]?.stringValue ?? "unknown"
                do {
                    let result = try handleCase(family: family, caseObj: caseObj)
                    resp = .object([
                        "id": .string(caseId),
                        "ok": .bool(true),
                        "result": result,
                    ])
                } catch {
                    resp = .object([
                        "id": .string(caseId),
                        "ok": .bool(false),
                        "error": .string("\(error)"),
                    ])
                }
            } else {
                resp = .object([
                    "ok": .bool(false),
                    "error": .string("unknown op: \(op)"),
                ])
            }
        } catch {
            resp = .object([
                "ok": .bool(false),
                "error": .string("invalid request: \(error)"),
            ])
        }

        if let outData = try? encoder.encode(resp),
           let outStr = String(data: outData, encoding: .utf8) {
            FileHandle.standardOutput.write(Data((outStr + "\n").utf8))
        }
    }
}

runMainLoop()

import Foundation

/// One drawn value, the replay token that regenerates it, and the labels drawn with it (§5.5).
public struct Sample<Value> {
    public let value: Value
    /// `tpbt1_` token: `gen.regenerate(token)` returns this value again.
    public let token: String
    /// Distinct `Gen.label` names recorded while drawing the value, in first-seen order.
    public let labels: [String]
}

extension Sample: Sendable where Value: Sendable {}

/// Why `sample` or `regenerate` failed.
public enum SampleError: Error, Sendable, Equatable, CustomStringConvertible {
    /// The generator's filters rejected too many attempts (`count * 10` attempts allowed).
    case filterTooMuch(drawn: Int, count: Int, attempts: Int)
    /// One draw exceeded `ChoiceSource.maxTapeAtoms`.
    case dataTooLarge
    /// The generator reads different choices than the token holds.
    case mismatch(String)

    public var description: String {
        switch self {
        case .filterTooMuch(let drawn, let count, let attempts):
            return "sample drew only \(drawn) of \(count) values in \(attempts) attempts (the generator's filters reject too much)"
        case .dataTooLarge:
            return "a sampled value exceeded the tape atom or span limit"
        case .mismatch(let msg):
            return msg
        }
    }
}

extension Gen {
    /// Draws `count` values without a property (§5.5). Value `i` is the argument the `i`-th valid
    /// Phase 3 trial of `checkProperty(gen, seed: seed)` sees: edge bias on, filter rejections skipped.
    public func sample(seed: UInt64, count: Int) throws -> [Sample<Value>] {
        precondition(count >= 0, "sample count must be >= 0")
        var out: [Sample<Value>] = []
        out.reserveCapacity(count)
        let maxAttempts = count * 10
        var attempt = 0
        while out.count < count {
            if attempt >= maxAttempts {
                throw SampleError.filterTooMuch(drawn: out.count, count: count, attempts: maxAttempts)
            }
            let trialSeed = deriveSubseed(baseSeed: seed, index: UInt64(attempt), streamTag: SubseedTag.runIndex)
            attempt += 1
            let src = ChoiceSource(rng: SplitMix64(seed: trialSeed), biasEnabled: true)
            let value: Value
            do {
                value = try drawRoot(from: src)
            } catch ChoiceError.dataTooLarge {
                throw SampleError.dataTooLarge
            } catch ChoiceError.filterRejected {
                if src.spansOverflowed {
                    throw SampleError.dataTooLarge
                }
                continue
            }
            if src.spansOverflowed {
                throw SampleError.dataTooLarge
            }
            var labels: [String] = []
            for name in src.labels where !labels.contains(name) {
                labels.append(name)
            }
            out.append(Sample(value: value, token: try encodeToken(seed: trialSeed, plainTape: src.output), labels: labels))
        }
        return out
    }

    /// Regenerates the value a `sample` (or one-argument property failure) token stands for (§5.5).
    /// Throws if this generator reads different choices than the token holds.
    public func regenerate(_ token: String) throws -> Value {
        let decoded = try decodeToken(token)
        let tape = decoded.tape
        let src = ChoiceSource(replayTape: tape)
        let value: Value
        do {
            value = try drawRoot(from: src)
        } catch ChoiceError.dataTooLarge {
            throw SampleError.dataTooLarge
        } catch ChoiceError.filterRejected {
            if src.spansOverflowed {
                throw SampleError.dataTooLarge
            }
            throw SampleError.mismatch("token does not match this generator (a filter rejected the replayed value)")
        }
        if src.spansOverflowed {
            throw SampleError.dataTooLarge
        }
        guard src.output.atoms == tape.atoms else {
            throw SampleError.mismatch("token does not match this generator (it reads different choices)")
        }
        return value
    }
}

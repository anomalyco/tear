import Foundation

/// Summary of an additional bug harvested while shrinking a primary failure (§6.4, §12.2).
public struct SecondaryBugSummary: Sendable, Equatable {
    public let origin: FailureOrigin
    public let counterexampleDescription: String
    public let token: String
}

/// Structured §12.2 failure report emitted on counterexample or health-check failure.
public struct PropertyFailureReport: Sendable, Equatable {
    public let testId: String
    public let propertyId: String
    public let propertyTitle: String
    public let outcomeLabel: String
    public let detailMessage: String?
    public let masterSeed: UInt64
    public let initialAtomCount: Int?
    public let minimalAtomCount: Int?
    public let shrinkTrials: Int
    public let shrinkElapsedSeconds: Double
    public let counterexampleDescription: String?
    public let replayToken: String?
    public let secondaryBugs: [SecondaryBugSummary]
    public let persistedPath: String?
    public let replayFrameworkCommand: String
    public let statisticsSection: String?
    /// `PBT_MAX_VALUE_CHARS` from the property's environment; `nil`: the process environment's.
    public let maxValueChars: Int?

    public init(
        testId: String,
        propertyId: String,
        propertyTitle: String,
        outcomeLabel: String,
        detailMessage: String?,
        masterSeed: UInt64,
        initialAtomCount: Int?,
        minimalAtomCount: Int?,
        shrinkTrials: Int,
        shrinkElapsedSeconds: Double,
        counterexampleDescription: String?,
        replayToken: String?,
        secondaryBugs: [SecondaryBugSummary],
        persistedPath: String?,
        replayFrameworkCommand: String,
        statisticsSection: String?,
        maxValueChars: Int? = nil
    ) {
        self.testId = testId
        self.propertyId = propertyId
        self.propertyTitle = propertyTitle
        self.outcomeLabel = outcomeLabel
        self.detailMessage = detailMessage
        self.masterSeed = masterSeed
        self.initialAtomCount = initialAtomCount
        self.minimalAtomCount = minimalAtomCount
        self.shrinkTrials = shrinkTrials
        self.shrinkElapsedSeconds = shrinkElapsedSeconds
        self.counterexampleDescription = counterexampleDescription
        self.replayToken = replayToken
        self.secondaryBugs = secondaryBugs
        self.persistedPath = persistedPath
        self.replayFrameworkCommand = replayFrameworkCommand
        self.statisticsSection = statisticsSection
        self.maxValueChars = maxValueChars
    }

    /// Renders all canonical §12.2 sections in deterministic plain UTF-8 text.
    public func formatted() -> String {
        var lines: [String] = []
        let env = ProcessInfo.processInfo.environment["PBT_MAX_VALUE_CHARS"]
        let limit = maxValueChars ?? ((try? parseMaxValueChars(env)) ?? nil) ?? defaultMaxValueChars

        // 1. Headline
        lines.append("✗ \(testId) › \(propertyId) \"\(propertyTitle)\"")

        // 2. Verdict & Shrink Summary
        let displayLabel: String = {
            switch outcomeLabel {
            case "assertionFailed": return "AssertionFailed"
            case "defect": return "Defect"
            default: return outcomeLabel
            }
        }()

        if let initAtoms = initialAtomCount, let minAtoms = minimalAtomCount, replayToken != nil {
            let elapsedStr = String(format: "%.2fs", shrinkElapsedSeconds)
            lines.append(
                "  Verdict: \(displayLabel) — shrunk from \(initAtoms) atoms to \(minAtoms) atoms in \(shrinkTrials) trials (\(elapsedStr)) [seed: \(masterSeed)]"
            )
        } else {
            lines.append("  Verdict: \(displayLabel) [seed: \(masterSeed)]")
        }
        if let detail = detailMessage, !detail.isEmpty {
            lines.append("  Detail:  \(truncateValueText(detail, maxChars: limit))")
        }

        // 3. Minimal Counterexample
        if let cex = counterexampleDescription {
            lines.append("")
            lines.append("  Minimal counterexample:")
            lines.append("    \(truncateValueText(cex, maxChars: limit))")
        }

        // 4. Secondary Harvested Failures
        if !secondaryBugs.isEmpty {
            lines.append("")
            lines.append("  Other failures discovered while shrinking:")
            for sec in secondaryBugs {
                lines.append(
                    "    • \(sec.origin.property)/\(sec.origin.operatorPath) (\(sec.origin.verdict)): \(truncateValueText(sec.counterexampleDescription, maxChars: limit)) — \(sec.token)"
                )
            }
        }

        if let stats = statisticsSection {
            lines.append("")
            for sLine in stats.split(separator: "\n", omittingEmptySubsequences: false) {
                lines.append("  \(sLine)")
            }
        }

        // 5. Persistence Line
        lines.append("")
        if let saved = persistedPath {
            lines.append("  Saved to: \(saved)")
        }

        // 6. Copy-Paste Replay Commands (REQUIRED by §12.2)
        if let tok = replayToken {
            lines.append("  Replay natively:  PBT_REPLAY=\(tok) \(replayFrameworkCommand)")
        } else {
            lines.append("  Replay seed:      PBT_SEED=\(masterSeed) \(replayFrameworkCommand)")
        }

        return lines.joined(separator: "\n")
    }
}

/// Default `PBT_MAX_VALUE_CHARS` limit for one printed counterexample value (§12.2).
public let defaultMaxValueChars = 10_000

/// Parses `PBT_MAX_VALUE_CHARS` (§12.1): a non-negative decimal integer, where `0` means no limit.
/// Returns `nil` when unset or blank.
public func parseMaxValueChars(_ raw: String?) throws -> Int? {
    guard let raw else { return nil }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if trimmed.isEmpty { return nil }
    guard trimmed.utf8.allSatisfy({ $0 >= 0x30 && $0 <= 0x39 }), let value = Int(trimmed) else {
        throw PropertyConfigurationError.invalidMaxValueChars(raw)
    }
    return value
}

/// Cuts `text` to `maxChars` Unicode scalar values, ending it with `… (N more characters)` (§12.2).
/// `maxChars <= 0` disables the limit.
public func truncateValueText(_ text: String, maxChars: Int) -> String {
    let scalars = text.unicodeScalars
    guard maxChars > 0, scalars.count > maxChars else { return text }
    let rest = scalars.count - maxChars
    var kept = String.UnicodeScalarView()
    kept.append(contentsOf: scalars.prefix(maxChars))
    return String(kept) + "… (\(rest) more character\(rest == 1 ? "" : "s"))"
}

/// Error thrown by checkProperty on property or health-check failure, carrying the full §12.2 report.
public struct PropertyFailureError: Error, Sendable, Equatable, CustomStringConvertible, LocalizedError {
    public let report: PropertyFailureReport
    public let healthCheck: HealthCheckKind?
    /// The run's report (§12.4), set when the error leaves `checkProperty`.
    public internal(set) var propertyReport: PropertyReport?

    public init(report: PropertyFailureReport, healthCheck: HealthCheckKind? = nil) {
        self.report = report
        self.healthCheck = healthCheck
    }

    public var description: String {
        "\n" + report.formatted()
    }

    public var errorDescription: String? {
        description
    }
}

internal func currentISO8601UTC() -> String {
    let formatter = ISO8601DateFormatter()
    formatter.timeZone = TimeZone(secondsFromGMT: 0)
    formatter.formatOptions = [.withInternetDateTime]
    return formatter.string(from: Date())
}

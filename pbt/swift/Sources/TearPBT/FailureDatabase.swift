import Foundation
import TearPBTCore
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

/// Canonical identity of a property failure (§6.4).
///
/// Identity and order are UTF-8 bytes, as in tear-pbt-core and the Python reference, not Swift's
/// Unicode canonical equivalence: `"\u{00E9}"` and `"e\u{0301}"` are different origins.
public struct FailureOrigin: Sendable, Equatable, Hashable, Comparable, Codable {
    public let property: String
    public let operatorPath: String
    public let verdict: String

    enum CodingKeys: String, CodingKey {
        case property
        case operatorPath = "operator"
        case verdict
    }

    public init(property: String = "default", operatorPath: String = "assertion", verdict: String = "assertionFailed") {
        self.property = property
        self.operatorPath = operatorPath
        self.verdict = verdict
    }

    public static func == (lhs: FailureOrigin, rhs: FailureOrigin) -> Bool {
        utf8Equal(lhs.property, rhs.property)
            && utf8Equal(lhs.operatorPath, rhs.operatorPath)
            && utf8Equal(lhs.verdict, rhs.verdict)
    }

    public func hash(into hasher: inout Hasher) {
        for byte in property.utf8 { hasher.combine(byte) }
        hasher.combine(0)
        for byte in operatorPath.utf8 { hasher.combine(byte) }
        hasher.combine(0)
        for byte in verdict.utf8 { hasher.combine(byte) }
    }

    public static func < (lhs: FailureOrigin, rhs: FailureOrigin) -> Bool {
        // Compare bytes, not String !=: Swift's String equality is canonical equivalence.
        if !utf8Equal(lhs.property, rhs.property) {
            return lhs.property.utf8.lexicographicallyPrecedes(rhs.property.utf8)
        }
        if !utf8Equal(lhs.operatorPath, rhs.operatorPath) {
            return lhs.operatorPath.utf8.lexicographicallyPrecedes(rhs.operatorPath.utf8)
        }
        return lhs.verdict.utf8.lexicographicallyPrecedes(rhs.verdict.utf8)
    }
}

/// Byte identity for two strings (§8.1.3): canonical-equivalent spellings stay distinct.
internal func utf8Equal(_ a: String, _ b: String) -> Bool {
    a.utf8.elementsEqual(b.utf8)
}

/// Persisted JSONL row in .tear-failures/<test-id>.jsonl (§8.1).
public struct FailureDBEntry: Sendable, Equatable, Codable {
    public let v: Int
    public let testId: String
    public let origin: FailureOrigin
    public var token: String
    public var flaky: Bool
    public var recordedAt: String

    public init(
        v: Int = 1,
        testId: String,
        origin: FailureOrigin,
        token: String,
        flaky: Bool = false,
        recordedAt: String
    ) {
        self.v = v
        self.testId = testId
        self.origin = origin
        self.token = token
        self.flaky = flaky
        self.recordedAt = recordedAt
    }
}

/// Sanitizes a test identifier into a portable .jsonl file stem (§8.1.2), as tear-pbt-core does.
public func sanitizeTestId(_ testId: String) -> String {
    var w = CoreWriter()
    w.str(testId)
    Core.send(w.bytes)
    do {
        try Core.check(tear_pbt_sanitize_test_id(UInt32(w.bytes.count)))
    } catch {
        preconditionFailure("sanitizeTestId: \(error.message)")
    }
    return Core.receive().msg.str()
}

/// Reads and writes .tear-failures/<test-id>.jsonl (§8.1).
public struct FailureDatabase: Sendable {
    public let directory: URL?

    public init(directory: URL?) {
        self.directory = directory
    }

    /// Resolves the failure database directory honoring PBT_FAILURE_DIR, the `failureDir` option and
    /// workspace markers (§8.1). `PBT_FAILURE_DIR` wins over `overrideDirectory`; either one set to
    /// `none` disables saving.
    public static func resolve(
        environment: [String: String] = ProcessInfo.processInfo.environment,
        overrideDirectory: String? = nil,
        currentDirectory: URL = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    ) -> FailureDatabase {
        for raw in [environment["PBT_FAILURE_DIR"], overrideDirectory] {
            guard let raw else { continue }
            let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            if trimmed.lowercased() == "none" {
                return FailureDatabase(directory: nil)
            }
            return FailureDatabase(directory: URL(fileURLWithPath: trimmed))
        }
        let fm = FileManager.default
        let markers = [".git", "Cargo.toml", "package.json", "Package.swift"]
        var cursor = currentDirectory.standardizedFileURL
        while true {
            for m in markers {
                let candidate = cursor.appendingPathComponent(m).path
                if fm.fileExists(atPath: candidate) {
                    return FailureDatabase(directory: cursor.appendingPathComponent(".tear-failures"))
                }
            }
            let parent = cursor.deletingLastPathComponent()
            if parent.path == cursor.path {
                break
            }
            cursor = parent
        }
        return FailureDatabase(directory: currentDirectory.appendingPathComponent(".tear-failures"))
    }

    public func fileURL(for testId: String) -> URL? {
        directory?.appendingPathComponent(sanitizeTestId(testId) + ".jsonl")
    }

    public func loadEntries(testId: String) -> [FailureDBEntry] {
        guard let url = fileURL(for: testId) else {
            return []
        }
        return Self.savedLines(at: url).map(\.entry)
    }

    /// The file's entries, each with the JSON line it was read from. A line can hold fields
    /// `FailureDBEntry` doesn't know, such as the `testFile` a TypeScript run saves.
    private static func savedLines(at url: URL) -> [(entry: FailureDBEntry, json: Data)] {
        guard let content = try? Data(contentsOf: url) else {
            return []
        }
        let decoder = JSONDecoder()
        var lines: [(entry: FailureDBEntry, json: Data)] = []
        // Split JSONL bytes before decoding: CRLF is a single Swift Character, and an
        // incomplete UTF-8 sequence in one row must not invalidate other saved failures.
        for line in content.split(separator: 0x0A) {
            if let entry = try? decoder.decode(FailureDBEntry.self, from: line),
               entry.v == 1 {
                lines.append((entry, line.last == 0x0D ? line.dropLast() : line))
            }
        }
        return lines
    }

    /// Replaces the saved entries for `testId` (none: removes the file); returns the file, or
    /// `nil` when failures aren't saved. tear-pbt-core decides what the entries are (§8.1.4).
    @discardableResult
    public func save(testId: String, entries: [FailureDBEntry]) throws -> URL? {
        guard let dir = directory, let targetURL = fileURL(for: testId) else {
            return nil
        }
        if entries.isEmpty {
            do {
                try FileManager.default.removeItem(at: targetURL)
            } catch let error as CocoaError where error.code == .fileNoSuchFile {
                // The file was already gone; anything else is a real removal failure.
            }
            return targetURL
        }
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        // Other tests' entries go back as the lines they were read from (§8.1.4).
        let others = Self.savedLines(at: targetURL).filter { !utf8Equal($0.entry.testId, testId) }
        try writeSortedEntries(entries, keeping: others, to: targetURL, in: dir)
        return targetURL
    }

    /// Writes `entries` in origin order. An entry that `others` holds is written as its line there.
    private func writeSortedEntries(
        _ entries: [FailureDBEntry],
        keeping others: [(entry: FailureDBEntry, json: Data)],
        to targetURL: URL,
        in dir: URL
    ) throws {
        var others = others
        let sorted = entries.sorted {
            if $0.origin != $1.origin { return $0.origin < $1.origin }
            return $0.testId.utf8.lexicographicallyPrecedes($1.testId.utf8)
        }
        let encoder = JSONEncoder()
        encoder.outputFormatting = [.sortedKeys]
        var lines = Data()
        for e in sorted {
            if let i = others.firstIndex(where: { utf8Equal($0.entry.testId, e.testId) && $0.entry == e }) {
                lines.append(others.remove(at: i).json)
            } else {
                lines.append(try encoder.encode(e))
            }
            lines.append(0x0A)
        }
        let tmpURL = dir.appendingPathComponent(".\(targetURL.lastPathComponent).tmp.\(UUID().uuidString)")
        try lines.write(to: tmpURL)
        if rename(tmpURL.path, targetURL.path) != 0 {
            try? FileManager.default.removeItem(at: tmpURL)
            throw CocoaError(.fileWriteUnknown)
        }
    }
}

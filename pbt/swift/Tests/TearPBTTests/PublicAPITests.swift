import Foundation
import Testing

/// The public API is the one `pbt/spec/API.md` lists. Engine plumbing must not leak into it,
/// because everything public is frozen by semver.
@Suite("Public API surface")
struct PublicAPITests {
    @Test("the dead HistoryValue type is gone")
    func historyValueRemoved() throws {
        let file = sourcesDir.appendingPathComponent("HistoryValue.swift")
        #expect(!FileManager.default.fileExists(atPath: file.path))
    }

    @Test("FloatConstants and recordExploredAtom stay internal")
    func enginePlumbingStaysInternal() throws {
        let sources = try swiftSources()
        #expect(sources.contains("enum FloatConstants"))
        #expect(!sources.contains("public enum FloatConstants"))
        #expect(sources.contains("func recordExploredAtom("))
        #expect(!sources.contains("public func recordExploredAtom("))
    }

    private var sourcesDir: URL {
        URL(fileURLWithPath: #filePath)
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("Sources/TearPBT")
    }

    private func swiftSources() throws -> String {
        let files = try FileManager.default.contentsOfDirectory(atPath: sourcesDir.path)
        return try files
            .filter { $0.hasSuffix(".swift") }
            .sorted()
            .map { try String(contentsOf: sourcesDir.appendingPathComponent($0), encoding: .utf8) }
            .joined(separator: "\n")
    }
}

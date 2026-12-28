import Foundation
import Testing
@testable import TearPBT

@Suite("Replay Tokens and Failure Database")
struct TokenAndFailureDBTests {
    @Test("Plain tokens round-trip canonically and reject corruption")
    func tokenRoundTripAndRejection() throws {
        let plain = PlainTape(
            atoms: [ChoiceAtom(value: 7, width: 20, shrinkToward: 5)],
            spans: [Span(kind: .arg, start: 0, end: 1)]
        )
        let encoded = try encodeToken(seed: 0xDEAD_BEEF_CAFE_BABE, plainTape: plain)
        let decoded = try decodeToken(encoded)
        #expect(decoded.seed == 0xDEAD_BEEF_CAFE_BABE)
        #expect(decoded.tape == plain)
        #expect(decoded.identity == nil)
        #expect(reencodeToken(decoded) == encoded)

        let bound = try encodeToken(
            seed: 9, tape: plain,
            identity: PropertyIdentity(name: "first int property", file: "pbt/swift/Tests/Props.swift")
        )
        let boundDecoded = try decodeToken(bound)
        #expect(boundDecoded.identity?.name == "first int property")
        #expect(boundDecoded.identity?.file == "pbt/swift/Tests/Props.swift")
        #expect(boundDecoded.identity?.id == "123ea16042bd938c67f43cc84d992724")
        #expect(reencodeToken(boundDecoded) == bound)

        // Flip last character -> CRC mismatch
        let corrupted = String(encoded.dropLast()) + (encoded.last == "A" ? "B" : "A")
        #expect(throws: TokenDecodeError.self) {
            _ = try decodeToken(corrupted)
        }

        // A cut-off token says it is probably truncated, with its length.
        let atoms = (0..<20).map { ChoiceAtom(value: UInt64($0), width: 100) }
        let long = try encodeToken(seed: 7, tape: PlainTape(atoms: atoms, spans: []))
        let cut = String(long.dropLast(8))
        do {
            _ = try decodeToken(cut)
            Issue.record("expected a decode error")
        } catch {
            #expect(error.description.contains("probably truncated or corrupted (\(cut.count - 6) characters after the prefix"))
        }
        do {
            _ = try decodeToken(String(long.prefix(6 + 8)))
            Issue.record("expected a decode error")
        } catch {
            #expect(error.description.contains("probably truncated"))
        }
    }

    @Test("encodeToken rejects an empty identity name instead of silently dropping the identity")
    func emptyIdentityNameRejected() throws {
        let tape = PlainTape(atoms: [ChoiceAtom(value: 1, width: 2)])
        #expect(throws: TokenEncodeError.self) {
            _ = try encodeToken(seed: 7, tape: tape, identity: PropertyIdentity(name: "", file: "tests/a.swift"))
        }
        // Omitting identity still encodes an identity-less token.
        let plain = try encodeToken(seed: 7, tape: tape)
        #expect(try decodeToken(plain).identity == nil)
    }

    @Test("sanitizeTestId collapses punctuation, hashes empty stems, and truncates >100-byte names with CRC32C")
    func sanitizeTestIdRules() {
        #expect(sanitizeTestId("..My Suite / test #1!..") == "My_Suite_test_1")
        #expect(sanitizeTestId("___...").hasPrefix("test-"))
        #expect(sanitizeTestId("🎉") != sanitizeTestId("🚀"))
        let longName = String(repeating: "abcde/", count: 30)
        let stem = sanitizeTestId(longName)
        #expect(stem.utf8.count == 93) // 84 + "-" + 8 hex chars
        #expect(stem.contains("-"))
    }

    @Test("FailureDatabase reads and writes the entries the core decides on")
    func failureDatabaseFile() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-db-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let db = FailureDatabase(directory: tempDir)
        #expect(db.loadEntries(testId: "suite/myTest").isEmpty)
        let entry = FailureDBEntry(
            testId: "suite/myTest",
            origin: FailureOrigin(property: "P1", operatorPath: "op", verdict: "violated"),
            token: try encodeToken(seed: 1, plainTape: PlainTape(atoms: [ChoiceAtom(value: 2, width: 20)])),
            recordedAt: "2026-11-17T00:00:00Z"
        )
        let url = try #require(try db.save(testId: "suite/myTest", entries: [entry]))
        #expect(db.loadEntries(testId: "suite/myTest") == [entry])
        try db.save(testId: "suite/myTest", entries: [])
        #expect(!FileManager.default.fileExists(atPath: url.path))
        #expect(try FailureDatabase(directory: nil).save(testId: "x", entries: [entry]) == nil)
    }

    @Test("a shared failure file keeps every test id's entries, ordered by origin then test id (§8.1.3)")
    func failureDatabaseSharedOrdering() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-db-shared-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let db = FailureDatabase(directory: tempDir)
        let token = try encodeToken(seed: 1, plainTape: PlainTape(atoms: [ChoiceAtom(value: 2, width: 20)]))
        let sameOrigin = FailureOrigin(property: "default", operatorPath: "assertion", verdict: "assertionFailed")
        let laterOrigin = FailureOrigin(property: "default", operatorPath: "zzz", verdict: "assertionFailed")
        let mine = FailureDBEntry(testId: "mine", origin: sameOrigin, token: token, recordedAt: "")
        let foreignB = FailureDBEntry(testId: "b_other", origin: sameOrigin, token: token, recordedAt: "")
        let foreignZ = FailureDBEntry(testId: "zzz_other", origin: laterOrigin, token: token, recordedAt: "")

        // The file a store hands back may arrive in any order; it is written origin, then test id.
        try db.save(testId: "mine", entries: [foreignZ, mine, foreignB])
        let stored = db.loadEntries(testId: "mine")
        #expect(stored.map(\.testId) == ["b_other", "mine", "zzz_other"])
        #expect(stored.map(\.origin) == [sameOrigin, sameOrigin, laterOrigin])
    }

    @Test("rewriting a shared file keeps other tests' lines as they are (§8.1.4)")
    func failureDatabaseKeepsForeignLines() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-db-foreign-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        let db = FailureDatabase(directory: tempDir)
        let token = try encodeToken(seed: 1, plainTape: PlainTape(atoms: [ChoiceAtom(value: 2, width: 20)]))
        // What TypeScript saves for one test id in two files, with fields a FailureDBEntry doesn't have.
        let line = { (file: String) in
            #"{"v":1,"testId":"suite_case","testFile":"\#(file)","describePath":["suite"],"origin":{"property":"default","operator":"assertion","verdict":"assertionFailed"},"token":"\#(token)","flaky":false,"recordedAt":""}"#
        }
        // A git checkout on Windows can end lines in CRLF, and an edited file can be indented.
        let foreign = [line("a.test.ts") + "\r", "  " + line("b.test.ts") + "\t\r"]
        let mine = "suite::case"
        let url = try #require(db.fileURL(for: mine))
        // Split bytes, not Characters: CRLF is a single one.
        let saved = { try Data(contentsOf: url).split(separator: 0x0A).map { String(decoding: $0, as: UTF8.self) } }
        try Data(foreign.map { $0 + "\n" }.joined().utf8).write(to: url)

        let entry = FailureDBEntry(testId: mine, origin: FailureOrigin(), token: token, recordedAt: "")
        try db.save(testId: mine, entries: [entry] + db.loadEntries(testId: mine))
        #expect(try saved().count == 3)
        #expect(try Array(saved().dropFirst()) == foreign)
        #expect(db.loadEntries(testId: mine).first == entry)

        try db.save(testId: mine, entries: db.loadEntries(testId: mine).filter { $0.testId != mine })
        #expect(try saved() == foreign)
    }

    @Test("FailureOrigin identity and order are UTF-8 bytes, not Unicode canonical equivalence (§8.1.3)")
    func failureOriginUsesUTF8Bytes() {
        let composed = FailureOrigin(property: "\u{00E9}", operatorPath: "op", verdict: "v")
        let decomposed = FailureOrigin(property: "e\u{0301}", operatorPath: "op", verdict: "v")
        // Swift's String == treats these as equal; tear-pbt-core keeps their UTF-8 bytes apart.
        #expect(composed != decomposed)
        #expect(decomposed < composed) // "e" (0x65) precedes the first byte of "é" (0xC3)
        #expect(Set([composed, decomposed]).count == 2)
    }

    @Test("a failure file is stored in UTF-8 byte order, including astral and canonical pairs (§8.1.3)")
    func failureDatabaseUTF8Ordering() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-db-unicode-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }
        let db = FailureDatabase(directory: tempDir)
        let token = try encodeToken(seed: 1, plainTape: PlainTape(atoms: [ChoiceAtom(value: 2, width: 20)]))
        let origin = FailureOrigin(property: "default", operatorPath: "assertion", verdict: "assertionFailed")
        let entry = { (testId: String) in
            FailureDBEntry(testId: testId, origin: origin, token: token, recordedAt: "")
        }
        // U+E000 (UTF-8 EE 80 80) sorts before U+10000 (F0 90 80 80) by scalar, while UTF-16 code
        // units put the astral character's leading surrogate first. NFC "é" (C3 A9) sorts after
        // its NFD spelling "e" + U+0301 (65 CC 81).
        try db.save(testId: "mine", entries: [
            entry("\u{10000}"), entry("\u{E000}"), entry("\u{00E9}"), entry("e\u{0301}"), entry("mine"),
        ])
        let stored = db.loadEntries(testId: "mine")
        #expect(stored.map(\.testId) == ["e\u{0301}", "mine", "\u{00E9}", "\u{E000}", "\u{10000}"])
    }

    @Test("save([]) ignores only a missing file; another removal failure is thrown")
    func failureDatabaseRemoveFailure() throws {
        let tempDir = FileManager.default.temporaryDirectory
            .appendingPathComponent("tear-pbt-db-remove-\(UUID().uuidString)")
        defer { try? FileManager.default.removeItem(at: tempDir) }
        try FileManager.default.createDirectory(at: tempDir, withIntermediateDirectories: true)
        // A regular file where the directory should be: removeItem fails with ENOTDIR (a Cocoa
        // error that is not fileNoSuchFile), which must not be swallowed.
        let blocker = tempDir.appendingPathComponent("blocked")
        try Data().write(to: blocker)
        let db = FailureDatabase(directory: blocker)
        #expect(throws: (any Error).self) {
            try db.save(testId: "missing", entries: [])
        }
    }
}

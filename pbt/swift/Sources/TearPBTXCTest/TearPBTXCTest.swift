import Foundation
import XCTest
import TearPBT

/// Portable attachment record captured on failure across both Apple XCTAttachment and Linux XCTest (§12.3).
public struct PBTRecordedAttachment: Sendable, Equatable {
    public let name: String
    public let data: Data

    public init(name: String, data: Data) {
        self.name = name
        self.data = data
    }

    public var utf8String: String? {
        String(data: data, encoding: .utf8)
    }
}

/// Custom sink allowing tests to intercept XCTFail messages and attachments without failing the host runner.
public typealias XCTestFailureInterceptor = @Sendable (
    _ message: String,
    _ attachments: [PBTRecordedAttachment],
    _ file: StaticString,
    _ line: UInt
) -> Void

private func recordXCTestFailure(
    report: PropertyFailureReport,
    testCase: XCTestCase?,
    interceptor: XCTestFailureInterceptor?,
    file: StaticString,
    line: UInt
) {
    var attachments: [PBTRecordedAttachment] = []
    if let token = report.replayToken {
        attachments.append(PBTRecordedAttachment(name: "replay-token.txt", data: Data(token.utf8)))
    }

    #if canImport(ObjectiveC)
    if let tc = testCase {
        if let token = report.replayToken {
            let tokAttach = XCTAttachment(string: token)
            tokAttach.name = "replay-token.txt"
            tokAttach.lifetime = .keepAlways
            tc.add(tokAttach)
        }
    }
    #else
    _ = testCase
    #endif

    let formatted = "\n" + report.formatted()
    if let intercept = interceptor {
        intercept(formatted, attachments, file, line)
    } else {
        XCTFail(formatted, file: file, line: line)
    }
}

// MARK: - XCTest Replay Command

private func xctestEscapeRegex(_ text: String) -> String {
    let meta: Set<Character> = ["\\", ".", "^", "$", "*", "+", "?", "(", ")", "[", "]", "{", "}", "|"]
    var out = ""
    out.reserveCapacity(text.count)
    for ch in text {
        if meta.contains(ch) {
            out.append("\\")
        }
        out.append(ch)
    }
    return out
}

private func xctestShellSingleQuote(_ text: String) -> String {
    "'" + text.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

private func xctestMethodName(_ testCase: XCTestCase, function: String) -> String? {
    var raw = testCase.name.trimmingCharacters(in: .whitespacesAndNewlines)
    // Darwin names an XCTest case "-[Module.Class testMethod]"; Linux uses "Class.testMethod".
    if raw.hasPrefix("-[") || raw.hasPrefix("+[") {
        if let space = raw.lastIndex(of: " ") {
            raw = String(raw[raw.index(after: space)...])
        }
    }
    raw = raw.trimmingCharacters(in: CharacterSet(charactersIn: "] "))
    if let dot = raw.lastIndex(of: ".") {
        raw = String(raw[raw.index(after: dot)...])
    }
    if let space = raw.lastIndex(of: " ") {
        raw = String(raw[raw.index(after: space)...])
    }
    if !raw.isEmpty { return raw }
    let fallback = function.split(separator: "(").first.map(String.init) ?? function
    return fallback.isEmpty ? nil : fallback
}

/// The exact `swift test --filter` command for an XCTest case's `Module.Class/testMethod`
/// identity, or an unfiltered `swift test` when no test case (and therefore no class) is known.
private func xctestReplayCommand(testCase: XCTestCase?, fileID: String, function: String) -> String {
    guard let testCase else { return "swift test" }
    let reflected = String(reflecting: type(of: testCase))
    guard !reflected.isEmpty else { return "swift test" }
    let module = fileID.split(separator: "/", maxSplits: 1).first.map(String.init)
    let qualified: String
    if !reflected.contains("."), let module, !module.isEmpty {
        qualified = "\(module).\(reflected)"
    } else {
        qualified = reflected
    }
    guard let method = xctestMethodName(testCase, function: function) else { return "swift test" }
    let identity = "\(qualified)/\(method)"
    let anchored = "^\(xctestEscapeRegex(identity))$"
    return "swift test --filter " + xctestShellSingleQuote(anchored)
}

// MARK: - XCTest Plain Property Assertions (§12.3, API.md §1)

/// Records a run that threw, and reports that the property produced no passing report.
private func recordRunFailure(
    _ error: Error,
    testCase: XCTestCase?,
    interceptor: XCTestFailureInterceptor?,
    file: StaticString,
    line: UInt
) {
    if error is CancellationError {
        // The caller cancelled the test: that isn't a configuration or usage error.
        let msg = "TearPBT property run cancelled"
        if let intercept = interceptor {
            intercept(msg, [], file, line)
        } else {
            XCTFail(msg, file: file, line: line)
        }
        return
    }
    if let failure = error as? PropertyFailureError {
        recordXCTestFailure(
            report: failure.report,
            testCase: testCase,
            interceptor: interceptor,
            file: file,
            line: line
        )
        return
    }
    let msg = "TearPBT configuration/usage error: \(error)"
    if let intercept = interceptor {
        intercept(msg, [], file, line)
    } else {
        XCTFail(msg, file: file, line: line)
    }
}

/// Runs a TearPBT plain property inside XCTest, recording failures via XCTFail (and XCTAttachment where available).
/// Returns the passing report, or nil when the failure was recorded.
@discardableResult
public func assertProperty<Value: Sendable>(
    _ gen: Gen<Value>,
    in testCase: XCTestCase? = nil,
    testId: String? = nil,
    title: String? = nil,
    profile: Profile = .pr,
    seed: UInt64? = nil,
    maxRuns: Int? = nil,
    examples: [ExampleCase<Value>] = [],
    suppressHealthChecks: Set<SuppressibleHealthCheck> = [],
    showStats: Bool = false,
    failureDir: String? = nil,
    coverage: [CoverageRequirement] = [],
    environment: [String: String]? = nil,
    failureInterceptor: XCTestFailureInterceptor? = nil,
    fileID: String = #fileID,
    file: StaticString = #filePath,
    line: UInt = #line,
    function: String = #function,
    _ body: (PropertyContext, Value) throws -> Void
) -> PropertyReport? {
    var cfg = PropertyConfig(
        testId: testId,
        title: title,
        profile: profile,
        seed: seed,
        suppressHealthChecks: suppressHealthChecks,
        showStats: showStats,
        failureDir: failureDir,
        environment: environment,
        maxRuns: maxRuns
    )
    cfg.coverage = coverage
    return assertProperty(
        gen,
        in: testCase,
        examples: examples,
        config: cfg,
        failureInterceptor: failureInterceptor,
        fileID: fileID,
        file: file,
        line: line,
        function: function,
        body
    )
}

/// The `config:` form of `assertProperty`, including `.cover(...)` requirements.
/// Returns the passing report, or nil when the failure was recorded.
@discardableResult
public func assertProperty<Value: Sendable>(
    _ gen: Gen<Value>,
    in testCase: XCTestCase? = nil,
    examples: [ExampleCase<Value>] = [],
    config: PropertyConfig,
    failureInterceptor: XCTestFailureInterceptor? = nil,
    fileID: String = #fileID,
    file: StaticString = #filePath,
    line: UInt = #line,
    function: String = #function,
    _ body: (PropertyContext, Value) throws -> Void
) -> PropertyReport? {
    var cfg = config
    if cfg.replayCommand == nil {
        cfg.replayCommand = xctestReplayCommand(testCase: testCase, fileID: fileID, function: function)
    }
    do {
        return try checkProperty(gen, examples: examples, config: cfg, fileID: fileID, function: function, body)
    } catch {
        recordRunFailure(
            error,
            testCase: testCase,
            interceptor: failureInterceptor,
            file: file,
            line: line
        )
        return nil
    }
}

/// Runs an async TearPBT property inside XCTest, recording failures the same way `assertProperty` does.
/// Returns the passing report, or nil when the failure was recorded.
@discardableResult
public func assertPropertyAsync<Value: Sendable>(
    _ gen: Gen<Value>,
    in testCase: XCTestCase? = nil,
    testId: String? = nil,
    title: String? = nil,
    profile: Profile = .pr,
    seed: UInt64? = nil,
    maxRuns: Int? = nil,
    examples: [ExampleCase<Value>] = [],
    suppressHealthChecks: Set<SuppressibleHealthCheck> = [],
    showStats: Bool = false,
    failureDir: String? = nil,
    coverage: [CoverageRequirement] = [],
    environment: [String: String]? = nil,
    failureInterceptor: XCTestFailureInterceptor? = nil,
    fileID: String = #fileID,
    file: StaticString = #filePath,
    line: UInt = #line,
    function: String = #function,
    _ body: (PropertyContext, Value) async throws -> Void,
    isolation: isolated (any Actor)? = #isolation
) async -> PropertyReport? {
    var cfg = PropertyConfig(
        testId: testId,
        title: title,
        profile: profile,
        seed: seed,
        suppressHealthChecks: suppressHealthChecks,
        showStats: showStats,
        failureDir: failureDir,
        environment: environment,
        maxRuns: maxRuns
    )
    cfg.coverage = coverage
    return await assertPropertyAsync(
        gen,
        in: testCase,
        examples: examples,
        config: cfg,
        failureInterceptor: failureInterceptor,
        fileID: fileID,
        file: file,
        line: line,
        function: function,
        body,
        isolation: isolation
    )
}

/// The `config:` form of `assertPropertyAsync`, including `.cover(...)` requirements.
/// Returns the passing report, or nil when the failure was recorded.
@discardableResult
public func assertPropertyAsync<Value: Sendable>(
    _ gen: Gen<Value>,
    in testCase: XCTestCase? = nil,
    examples: [ExampleCase<Value>] = [],
    config: PropertyConfig,
    failureInterceptor: XCTestFailureInterceptor? = nil,
    fileID: String = #fileID,
    file: StaticString = #filePath,
    line: UInt = #line,
    function: String = #function,
    _ body: (PropertyContext, Value) async throws -> Void,
    isolation: isolated (any Actor)? = #isolation
) async -> PropertyReport? {
    var cfg = config
    if cfg.replayCommand == nil {
        cfg.replayCommand = xctestReplayCommand(testCase: testCase, fileID: fileID, function: function)
    }
    do {
        return try await checkPropertyAsync(
            gen,
            examples: examples,
            config: cfg,
            fileID: fileID,
            function: function,
            body,
            isolation: isolation
        )
    } catch {
        recordRunFailure(
            error,
            testCase: testCase,
            interceptor: failureInterceptor,
            file: file,
            line: line
        )
        return nil
    }
}

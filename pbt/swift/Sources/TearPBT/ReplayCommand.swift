import Foundation

#if canImport(Testing)
import Testing
#endif

/// Escapes regular-expression metacharacters so an identity string matches itself in `swift test --filter`.
internal func escapeRegexMetacharacters(_ text: String) -> String {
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

/// Quotes a shell argument for the POSIX shells Swift's supported platforms (Linux, macOS) use.
internal func shellSingleQuote(_ text: String) -> String {
    "'" + text.replacingOccurrences(of: "'", with: "'\\''") + "'"
}

/// The runtime identity of the Swift Testing test currently running, as the canonical
/// `Module.Suite/function()` prefix of `Test.ID.description` (without its source-location suffix).
internal func currentSwiftTestingTestIdentity() -> String? {
    #if canImport(Testing)
    guard let test = Test.current, !test.isSuite else { return nil }
    let module = test.id.moduleName
    let components = test.id.nameComponents
    guard !module.isEmpty, !components.isEmpty else { return nil }
    return module + "." + components.joined(separator: "/")
    #else
    return nil
    #endif
}

/// Builds the framework command printed on the `Replay natively:` / `Replay seed:` line.
///
/// Swift Testing's `--filter` matches a regex against the test's full `Test.ID.description`,
/// which is `Module.Suite/function()/File.swift:line:col` (or just the canonical identity when
/// there is no source location). Anchoring the escaped canonical identity and allowing only a
/// `/…` suffix selects exactly that one test, including its source-location suffix, and doesn't
/// match a prefix sibling. When no runtime test identity is available we print `swift test`
/// without a guessed filter; `PropertyConfig.replayCommand` overrides this.
internal func swiftTestingReplayCommand(for identity: String?) -> String {
    guard let identity else {
        return "swift test"
    }
    let pattern = "^" + escapeRegexMetacharacters(identity) + "(/.*)?$"
    return "swift test --filter " + shellSingleQuote(pattern)
}

internal func defaultReplayFrameworkCommand() -> String {
    swiftTestingReplayCommand(for: currentSwiftTestingTestIdentity())
}

import Foundation
import XCTest
@testable import TearHost

#if canImport(Darwin)
import Darwin
#elseif canImport(Glibc)
import Glibc
#endif

// MARK: - Helpers

/// A locked single value, so a background thread can hand a result to the test.
private final class Box<T: Sendable>: @unchecked Sendable {
    private let lock = NSLock()
    private var value: T?

    func set(_ new: T) {
        lock.lock()
        value = new
        lock.unlock()
    }

    func get() -> T? {
        lock.lock()
        defer { lock.unlock() }
        return value
    }
}

/// Polls while pumping the main run loop, for work that hops through DispatchQueue.main.
private func waitOnMainQueue<T: Sendable>(_ box: Box<T>, timeout: TimeInterval = 10) -> T? {
    let deadline = Date().addingTimeInterval(timeout)
    while Date() < deadline {
        if let value = box.get() { return value }
        _ = RunLoop.current.run(mode: .default, before: Date().addingTimeInterval(0.01))
    }
    return box.get()
}

/// `SOCK_STREAM` is a C enum on Linux but an `Int32` on Darwin; `socket` takes an `Int32` on both.
private let loopbackStreamType: Int32 = {
    #if os(Linux)
    return Int32(SOCK_STREAM.rawValue)
    #else
    return SOCK_STREAM
    #endif
}()

/// A loopback TCP listener on an ephemeral POSIX fd.
private final class LoopbackServer: @unchecked Sendable {
    private let fd: Int32
    let port: UInt16

    init() throws {
        let listener = socket(AF_INET, loopbackStreamType, 0)
        guard listener >= 0 else { throw HostError("socket: errno \(errno)") }
        var reuse: Int32 = 1
        _ = setsockopt(
            listener, SOL_SOCKET, SO_REUSEADDR, &reuse, socklen_t(MemoryLayout<Int32>.size)
        )
        var addr = sockaddr_in()
        addr.sin_family = sa_family_t(AF_INET)
        addr.sin_port = 0
        #if canImport(Darwin)
        addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
        #endif
        guard inet_pton(AF_INET, "127.0.0.1", &addr.sin_addr) == 1 else {
            close(listener)
            throw HostError("inet_pton failed")
        }
        let bound = withUnsafePointer(to: &addr) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                bind(listener, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
            }
        }
        guard bound == 0 else {
            let err = errno
            close(listener)
            throw HostError("bind: errno \(err)")
        }
        guard listen(listener, 8) == 0 else {
            let err = errno
            close(listener)
            throw HostError("listen: errno \(err)")
        }
        var local = sockaddr_in()
        var length = socklen_t(MemoryLayout<sockaddr_in>.size)
        let named = withUnsafeMutablePointer(to: &local) {
            $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
                getsockname(listener, $0, &length)
            }
        }
        guard named == 0, local.sin_port != 0 else {
            let err = errno
            close(listener)
            throw HostError("getsockname: errno \(err)")
        }
        self.fd = listener
        self.port = UInt16(bigEndian: local.sin_port)
    }

    /// Accepts one connection (closing the listener, which serves once), giving its reads a
    /// deadline so a bug in a test can't hang it.
    func accept() throws -> Int32 {
        #if canImport(Darwin)
        let client = Darwin.accept(fd, nil, nil)
        #else
        let client = Glibc.accept(fd, nil, nil)
        #endif
        let err = errno
        close(fd)
        guard client >= 0 else { throw HostError("accept: errno \(err)") }
        var deadline = timeval()
        deadline.tv_sec = 10
        deadline.tv_usec = 0
        _ = setsockopt(
            client, SOL_SOCKET, SO_RCVTIMEO, &deadline, socklen_t(MemoryLayout<timeval>.size)
        )
        return client
    }

}

/// Reads one newline-terminated line, byte by byte (test-sized buffers only).
private func readLine(fd: Int32) throws -> String {
    var line: [UInt8] = []
    var byte: UInt8 = 0
    while true {
        let n = read(fd, &byte, 1)
        if n == 1 {
            if byte == UInt8(ascii: "\n") { return String(decoding: line, as: UTF8.self) }
            line.append(byte)
            if line.count > maxFrameBytes + 2 { throw HostError("line too long") }
        } else if n < 0 && errno == EINTR {
            continue
        } else {
            throw HostError("end of input before a line ended")
        }
    }
}

/// Serves a scripted exchange on one accepted loopback connection: optionally reads the hello,
/// sends the script lines, then reads one reply per line.
private final class ScriptedServer: @unchecked Sendable {
    private let server: LoopbackServer
    private let script: [String]
    private let expectHello: Bool
    private let lock = NSLock()
    private var lines: [String] = []
    private var failure: String?
    private let finished = DispatchSemaphore(value: 0)

    init(script: [String], expectHello: Bool) throws {
        self.server = try LoopbackServer()
        self.script = script
        self.expectHello = expectHello
    }

    var port: UInt16 { server.port }

    func start() {
        DispatchQueue.global().async { [self] in
            defer { finished.signal() }
            do {
                try run()
            } catch {
                lock.lock()
                failure = "\(error)"
                lock.unlock()
            }
        }
    }

    private func run() throws {
        let client = try server.accept()
        defer { close(client) }
        if expectHello {
            record(try readLine(fd: client))
        }
        let batch = script.map { $0 + "\n" }.joined()
        writeAll(client, Array(batch.utf8))
        for _ in 0..<script.count {
            record(try readLine(fd: client))
        }
    }

    private func record(_ line: String) {
        lock.lock()
        lines.append(line)
        lock.unlock()
    }

    func waitUntilDone() {
        _ = finished.wait(timeout: .now() + 15)
    }

    func received() -> [String] {
        lock.lock()
        defer { lock.unlock() }
        return lines
    }

    func errorText() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return failure
    }
}

private func jsonObject(_ line: String) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any] ?? [:]
}

// MARK: - A minimal host app and test

private enum EchoAction: Codable, Sendable {
    case add(n: Int)
}

private struct EchoReply: Codable, Sendable {
    var total: Int
}

private struct EchoSnap: Encodable, Sendable {
    var total: Int
}

private final class EchoApp: TearHostApp, @unchecked Sendable {
    typealias Action = EchoAction
    typealias Reply = EchoReply
    typealias Snap = EchoSnap

    private let lock = NSLock()
    private var total = 0

    init(ctx: HostCtx) {}

    func act(_ action: EchoAction, ctx: HostCtx) throws -> EchoReply {
        lock.lock()
        defer { lock.unlock() }
        switch action {
        case .add(let n):
            total += n
        }
        return EchoReply(total: total)
    }

    func observe(ctx: HostCtx) -> EchoSnap? {
        lock.lock()
        defer { lock.unlock() }
        return EchoSnap(total: total)
    }
}

private struct EchoTest: TearTest {
    typealias State = Void
    typealias Action = EchoAction

    func info() -> TestInfo {
        TestInfo(id: "echo", description: "adds in a loop", maxSteps: 5, hosts: ["app"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["app": AnyTearHost(EchoApp.self)]
    }

    func choices(_ w: World<Void>) -> [Choice<EchoAction>] {
        [.exact(.add(n: 1))]
    }

    func act(_ w: inout World<Void>, _ action: EchoAction) throws {
        _ = w.send("app", action)
    }
}

private let t0: UInt64 = 1_767_225_600_000_000_000

private func openLine(_ id: Int) -> String {
    "{\"v\":4,\"id\":\(id),\"op\":\"open\",\"test\":\"echo\",\"seed\":\"1\",\"nowNs\":\"\(t0)\",\"nodes\":[\"app\"],\"urls\":{},\"dataDir\":\"/t/app\",\"bug\":null,\"restart\":false}"
}

private func actLine(_ id: Int) -> String {
    "{\"v\":4,\"id\":\(id),\"op\":\"act\",\"node\":\"app\",\"nowNs\":\"\(t0)\",\"action\":{\"add\":{\"n\":2}},\"schedules\":{}}"
}

private func closeLine(_ id: Int) -> String {
    "{\"v\":4,\"id\":\(id),\"op\":\"close\"}"
}

private func describeLine(_ id: Int) -> String {
    "{\"v\":4,\"id\":\(id),\"op\":\"describe\"}"
}

// MARK: - Tests

final class MobileHostTests: XCTestCase {
    func testStrictJSONRejectsTooDeepNesting() throws {
        let tooDeep = String(repeating: "[", count: 65) + String(repeating: "]", count: 65)
        XCTAssertThrowsError(try validateStrictJSON(Array(tooDeep.utf8))) { error in
            XCTAssertTrue("\(error)".contains("nesting"), "\(error)")
        }
        let atLimit = String(repeating: "[", count: 64) + String(repeating: "]", count: 64)
        XCTAssertNoThrow(try validateStrictJSON(Array(atLimit.utf8)))

        // Brackets inside a string are not nesting.
        let quoted = "{\"s\":\"" + String(repeating: "[", count: 200) + "\"}"
        XCTAssertNoThrow(try validateStrictJSON(Array(quoted.utf8)))

        let request = "{\"v\":4,\"id\":1,\"op\":\"act\",\"node\":\"app\",\"nowNs\":\"1\",\"action\":"
            + tooDeep + ",\"schedules\":{}}"
        XCTAssertThrowsError(try decodeRequest(request))
    }

    func testStrictJSONRejectsDuplicateKeys() throws {
        XCTAssertThrowsError(try validateStrictJSON(Array(#"{"a":1,"a":2}"#.utf8)))
        // A duplicate spelled with an escape is still the same key.
        XCTAssertThrowsError(try validateStrictJSON(Array(#"{"a":1,"\u0061":2}"#.utf8)))
        XCTAssertNoThrow(try validateStrictJSON(Array(#"{"a":1,"b":2}"#.utf8)))
        XCTAssertNoThrow(try validateStrictJSON(Array(#"{"a":{"b":1},"c":{"b":2}}"#.utf8)))
        XCTAssertThrowsError(
            try decodeRequest(#"{"v":4,"id":1,"op":"describe","op":"close"}"#)
        )
    }

    func testStrictJSONRejectsNegativeZero() throws {
        for zero in ["-0", "-0.0", "-0e0", "-0E0", "-0.00e+3"] {
            XCTAssertThrowsError(
                try validateStrictJSON(Array("{\"a\":\(zero)}".utf8)), zero
            )
            let request = "{\"v\":4,\"id\":1,\"op\":\"act\",\"node\":\"app\",\"nowNs\":\"1\",\"action\":"
                + zero + ",\"schedules\":{}}"
            XCTAssertThrowsError(try decodeRequest(request), zero)
        }
        for fine in ["0", "-1", "-0.5", "1e-0", "-1e0"] {
            XCTAssertNoThrow(try validateStrictJSON(Array("{\"a\":\(fine)}".utf8)), fine)
        }
        // The same text inside a string is data, not a number.
        XCTAssertNoThrow(try validateStrictJSON(Array(#"{"s":"-0","t":"-0.0"}"#.utf8)))
    }

    func testStrictJSONRejectsProtoKeys() throws {
        XCTAssertThrowsError(try validateStrictJSON(Array(#"{"__proto__":{"x":1}}"#.utf8))) { error in
            XCTAssertTrue("\(error)".contains("__proto__"), "\(error)")
        }
        XCTAssertThrowsError(try validateStrictJSON(Array(#"{"a":{"__proto__":1}}"#.utf8)))
        XCTAssertNoThrow(try validateStrictJSON(Array(#"{"s":"__proto__"}"#.utf8)))
        XCTAssertThrowsError(
            try decodeRequest(#"{"v":4,"id":1,"op":"act","node":"app","nowNs":"1","action":{"__proto__":1},"schedules":{}}"#)
        )
    }

    func testStrictJSONAcceptsOrdinaryRequests() throws {
        for line in [describeLine(1), openLine(2), actLine(3), closeLine(4)] {
            XCTAssertNoThrow(try validateStrictJSON(Array(line.utf8)), line)
        }
        let decoded = try decodeRequest(describeLine(7))
        XCTAssertEqual(decoded.id, 7)
        XCTAssertEqual(decoded.request.op, "describe")
    }

    // MARK: - Targets

    func testParsesTCPAndUnixTargets() throws {
        XCTAssertEqual(
            try parseTearTarget("tcp://127.0.0.1:9000"), .tcp(host: "127.0.0.1", port: 9000)
        )
        XCTAssertEqual(try parseTearTarget("127.0.0.1:9000"), .tcp(host: "127.0.0.1", port: 9000))
        XCTAssertEqual(try parseTearTarget("[::1]:9000"), .tcp(host: "::1", port: 9000))
        XCTAssertEqual(try parseTearTarget("tcp://[::1]:9000"), .tcp(host: "::1", port: 9000))
        XCTAssertEqual(
            try parseTearTarget("[0:0:0:0:0:0:0:1]:80"), .tcp(host: "0:0:0:0:0:0:0:1", port: 80)
        )
        XCTAssertEqual(
            try parseTearTarget("tcp://[0:0:0:0:0:0:0:1]:80"),
            .tcp(host: "0:0:0:0:0:0:0:1", port: 80)
        )
        XCTAssertEqual(
            try parseTearTarget("[0000:0000:0000:0000:0000:0000:0000:0001]:80"),
            .tcp(host: "0000:0000:0000:0000:0000:0000:0000:0001", port: 80)
        )
        XCTAssertEqual(try parseTearTarget("localhost:9000"), .tcp(host: "localhost", port: 9000))
        XCTAssertEqual(try parseTearTarget("/tmp/tear.sock"), .unix(path: "/tmp/tear.sock"))
        XCTAssertEqual(try parseTearTarget("unix:///tmp/tear.sock"), .unix(path: "/tmp/tear.sock"))
        XCTAssertEqual(try parseTearTarget("./tear.sock"), .unix(path: "./tear.sock"))
        XCTAssertEqual(try parseTearTarget("tear.sock"), .unix(path: "tear.sock"))
        XCTAssertThrowsError(try parseTearTarget("tcp://127.0.0.1"))
        XCTAssertThrowsError(try parseTearTarget("127.0.0.1:0"))
        XCTAssertThrowsError(try parseTearTarget(""))
    }

    func testParsesPathsWithPortsAndWindowsPrefixesAsUnixTargets() throws {
        for path in [
            "/tmp/tear:1",
            "./a:1",
            "../a:1",
            ".tear:1",
            "~/tear:1",
            #"D:\tmp\tear:1"#,
            #"C:\Users\me\a:1234"#,
            #"dir\tear:1"#,
            "D:tear:1",
            "D:1234",
            "D:99999",
            "d:1234",
        ] {
            XCTAssertEqual(try parseTearTarget(path), .unix(path: path), path)
        }
        for refused in [
            "tcp://D:1234",
            "0127.0.0.1:80",
            "tcp://0127.0.0.1:80",
            "127.00.0.1:80",
            "192.168.1.1:1",
            "tcp://example.com:80",
            "[::2]:9000",
            "[::ffff:127.0.0.1]:80",
        ] {
            XCTAssertThrowsError(try parseTearTarget(refused), refused) { error in
                XCTAssertTrue(String(describing: error).contains("loopback"), "\(refused): \(error)")
            }
        }
    }

    // MARK: - TCP

    func testLoopbackTCPConnectAndServeRunsAWholeTrial() throws {
        let server = try ScriptedServer(
            script: [describeLine(1), openLine(2), actLine(3), closeLine(4)],
            expectHello: true
        )
        server.start()

        try connectAndServe(
            [AnyTearTest(EchoTest())],
            target: "tcp://127.0.0.1:\(server.port)",
            hostName: "main",
            sendHello: true,
            token: "0a1b2c3d"
        )
        // Returning at all proves the embedded path didn't exit the process.

        server.waitUntilDone()
        XCTAssertNil(server.errorText(), server.errorText() ?? "")

        let lines = server.received()
        XCTAssertEqual(lines.count, 5, "\(lines)")
        XCTAssertEqual(try decodeHello(lines[0]).name, "main")
        XCTAssertEqual(try decodeHello(lines[0]).token, "0a1b2c3d")

        let describe = jsonObject(lines[1])
        XCTAssertEqual(describe["ok"] as? Bool, true)
        let tests = (describe["result"] as? [String: Any])?["tests"] as? [[String: Any]]
        XCTAssertEqual(tests?.first?["id"] as? String, "echo")

        XCTAssertEqual(jsonObject(lines[2])["ok"] as? Bool, true)
        let acted = jsonObject(lines[3])
        XCTAssertEqual((acted["result"] as? [String: Any])?["total"] as? Int, 2)
        XCTAssertEqual(jsonObject(lines[4])["ok"] as? Bool, true)
    }

    func testServeOnTCPDialsAndServes() throws {
        let server = try ScriptedServer(
            script: [openLine(1), closeLine(2)], expectHello: true
        )
        server.start()

        try serveOnTCP([AnyTearTest(EchoTest())], port: server.port, hostName: "phone")
        server.waitUntilDone()
        XCTAssertNil(server.errorText(), server.errorText() ?? "")

        let lines = server.received()
        XCTAssertEqual(lines.count, 3, "\(lines)")
        XCTAssertEqual(try decodeHello(lines[0]).name, "phone")
        XCTAssertEqual(jsonObject(lines[1])["ok"] as? Bool, true)
        XCTAssertEqual(jsonObject(lines[2])["ok"] as? Bool, true)
    }

    func testDialTearTCPSetsNoDelayAndWritesNoHello() throws {
        let server = try ScriptedServer(
            script: [openLine(1), closeLine(2)], expectHello: false
        )
        server.start()

        let fd = try dialTearTCP(host: "127.0.0.1", port: server.port)
        defer { close(fd) }
        var noDelay: Int32 = 0
        var size = socklen_t(MemoryLayout<Int32>.size)
        XCTAssertEqual(getsockopt(fd, Int32(IPPROTO_TCP), TCP_NODELAY, &noDelay, &size), 0)
        // Darwin answers any non-zero value as 4; only zero means Nagle is still on.
        XCTAssertNotEqual(noDelay, 0, "dialTearTCP must turn Nagle off")

        // With no hello, the server's first line is the host's first reply.
        try serveOnDescriptor([AnyTearTest(EchoTest())], input: fd, output: fd)
        server.waitUntilDone()
        XCTAssertNil(server.errorText(), server.errorText() ?? "")

        let lines = server.received()
        XCTAssertEqual(lines.count, 2, "\(lines)")
        XCTAssertEqual(jsonObject(lines[0])["ok"] as? Bool, true)
        XCTAssertEqual(jsonObject(lines[0])["id"] as? Int, 1)
    }

    // MARK: - Environment channels

    func testChannelAddrDialsTCPWithoutHello() throws {
        let server = try ScriptedServer(
            script: [openLine(1), closeLine(2)], expectHello: false
        )
        server.start()

        let channel = try selectTearChannel(
            ["TEAR_CHANNEL_ADDR": "tcp://127.0.0.1:\(server.port)"]
        )
        defer {
            close(channel.write)
            close(channel.read)
        }
        XCTAssertFalse(channel.sendsHello)
        try serveOnDescriptor([AnyTearTest(EchoTest())], input: channel.read, output: channel.write)
        server.waitUntilDone()
        XCTAssertNil(server.errorText(), server.errorText() ?? "")

        let lines = server.received()
        XCTAssertEqual(lines.count, 2, "\(lines)")
        XCTAssertEqual(jsonObject(lines[0])["id"] as? Int, 1)
        XCTAssertEqual(jsonObject(lines[1])["ok"] as? Bool, true)
    }

    func testSocketTCPDialsWithHello() throws {
        let server = try ScriptedServer(
            script: [openLine(1), closeLine(2)], expectHello: true
        )
        server.start()

        let channel = try selectTearChannel(
            ["TEAR_SOCKET": "127.0.0.1:\(server.port)"]
        )
        defer {
            close(channel.write)
            close(channel.read)
        }
        XCTAssertTrue(channel.sendsHello)
        writeAll(channel.write, Array(helloLine(name: "phone").utf8))
        try serveOnDescriptor([AnyTearTest(EchoTest())], input: channel.read, output: channel.write)
        server.waitUntilDone()
        XCTAssertNil(server.errorText(), server.errorText() ?? "")

        let lines = server.received()
        XCTAssertEqual(lines.count, 3, "\(lines)")
        XCTAssertEqual(try decodeHello(lines[0]).name, "phone")
        XCTAssertEqual(jsonObject(lines[2])["ok"] as? Bool, true)
    }

    // MARK: - Line bounds

    func testFDLineReaderRefusesAnOversizedLine() throws {
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, loopbackStreamType, 0, &fds), 0)
        defer {
            close(fds[0])
            close(fds[1])
        }
        // A line of 200 bytes against a 64-byte limit is refused, not buffered.
        writeAll(fds[1], Array(repeating: UInt8(ascii: "a"), count: 200))
        let reader = FDLineReader(fd: fds[0], maxLineBytes: 64)
        XCTAssertNil(reader.readLine())
        XCTAssertNotNil(reader.failure)
        XCTAssertTrue(reader.failure?.message.contains("frame too large") ?? false)

        // A line at the limit still reads, and EOF ends the stream.
        writeAll(fds[1], Array(("b" + String(repeating: "b", count: 65) + "\n").utf8))
        close(fds[1])
        let normal = FDLineReader(fd: fds[0], maxLineBytes: 64)
        XCTAssertEqual(normal.readLine()?.count, 66)
        XCTAssertNil(normal.readLine())
        XCTAssertNil(normal.failure)
    }

    /// A line that isn't UTF-8 is refused, as tear's own reader and the Kotlin host refuse it,
    /// instead of reaching the decoder with U+FFFD in place of the bytes tear sent.
    func testFDLineReaderRefusesALineThatIsNotUTF8() throws {
        let prefix = Array(#"{"v":4,"id":2,"op":"act","node":"app","nowNs":"1","action":""#.utf8)
        let suffix = Array(#"","schedules":{}}"#.utf8) + [UInt8(ascii: "\n")]
        let valid = Array(#"{"v":4,"id":3,"op":"close"}"#.utf8) + [UInt8(ascii: "\n")]
        for bad: [UInt8] in [[0xFF], [0x80], [0xC0, 0xAF], [0xED, 0xA0, 0x80], [0xE2, 0x82], [0xF4, 0x90, 0x80, 0x80]] {
            // A bad line ends the stream, whether a valid line follows it or it is the last,
            // unterminated line.
            for tail: [UInt8] in [suffix + valid, []] {
                var fds: [Int32] = [0, 0]
                XCTAssertEqual(socketpair(AF_UNIX, loopbackStreamType, 0, &fds), 0)
                writeAll(fds[1], prefix + bad + tail)
                close(fds[1])
                let reader = FDLineReader(fd: fds[0])
                XCTAssertNil(reader.readLine(), "\(bad)")
                XCTAssertTrue(reader.failure?.message.contains("not valid UTF-8") ?? false, "\(bad): \(String(describing: reader.failure))")
                XCTAssertNil(reader.readLine(), "\(bad): nothing is read after the failure")
                close(fds[0])
            }
        }

        // Valid UTF-8 of every length still reads, with its bytes intact.
        var fds: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, loopbackStreamType, 0, &fds), 0)
        defer { close(fds[0]) }
        let text = "a\u{e9}\u{20ac}\u{1F600}"
        writeAll(fds[1], prefix + Array(text.utf8) + suffix)
        close(fds[1])
        let reader = FDLineReader(fd: fds[0])
        let line = try XCTUnwrap(reader.readLine())
        XCTAssertNil(reader.failure)
        guard case .act(_, _, let action, _) = try decodeRequest(line).request else {
            return XCTFail("not an act: \(line)")
        }
        XCTAssertEqual(action, .string(text))
    }

    /// Served over a descriptor, an act whose action string isn't UTF-8 ends the host with that
    /// error; it is never run with U+FFFD as its action.
    func testServeStopsAtARequestThatIsNotUTF8() throws {
        var input: [Int32] = [0, 0]
        var output: [Int32] = [0, 0]
        XCTAssertEqual(socketpair(AF_UNIX, loopbackStreamType, 0, &input), 0)
        XCTAssertEqual(socketpair(AF_UNIX, loopbackStreamType, 0, &output), 0)
        defer {
            close(input[0])
            close(output[0])
            close(output[1])
        }
        let act = Array(actLine(2).utf8)
        // The action's key "add" becomes "a\xFFd": one byte that can't start a UTF-8 character.
        let n = act.firstRange(of: Array(#""add""#.utf8))!.lowerBound + 2
        let bad = Array(act[..<n] + [0xFF] + act[(n + 1)...])
        // A valid act and a close follow it; neither is answered.
        let after = actLine(3) + "\n" + closeLine(4) + "\n"
        writeAll(input[1], Array((openLine(1) + "\n").utf8) + bad + [UInt8(ascii: "\n")] + Array(after.utf8))
        close(input[1])

        XCTAssertThrowsError(
            try serveOnDescriptor([AnyTearTest(EchoTest())], input: input[0], output: output[0])
        ) { error in
            XCTAssertTrue("\(error)".contains("not valid UTF-8"), "\(error)")
        }
        close(output[0])
        output[0] = -1
        var replies: [UInt8] = []
        var buf = [UInt8](repeating: 0, count: 4096)
        while true {
            let got = read(output[1], &buf, buf.count)
            if got <= 0 { break }
            replies += buf[..<got]
        }
        let lines = String(decoding: replies, as: UTF8.self).split(separator: "\n")
        XCTAssertEqual(lines.count, 1, "only the open is answered: \(lines)")
        XCTAssertEqual(jsonObject(String(lines[0]))["id"] as? Int, 1)
    }

    func testHelloLineEscapesTheHostName() throws {
        let line = helloLine(name: "ph\"one\\main")
        XCTAssertTrue(line.hasSuffix("\n"))
        XCTAssertEqual(try decodeHello(line).name, "ph\"one\\main")
        XCTAssertNil(try decodeHello(line).token)
    }

    /// The run's token travels in the hello, and its absence stays a hello a listener can refuse
    /// for the token alone.
    func testHelloLineCarriesTheRunToken() throws {
        let line = helloLine(name: "phone", token: "0a1b2c3d")
        XCTAssertEqual(try decodeHello(line).token, "0a1b2c3d")
        XCTAssertEqual(try decodeHello(line).name, "phone")
        XCTAssertThrowsError(
            try decodeHello(#"{"v":4,"hello":"host","name":"phone","token":3}"#)
        )
    }
    // MARK: - Main actor

    @MainActor
    private final class Flag {
        var value = 0
    }

    @MainActor
    private final class TickCounter: MainActorTearHostApp {
        typealias Action = EchoAction
        typealias Reply = EchoReply
        typealias Snap = EchoSnap

        private var total = 0

        init(ctx: HostCtx) {}

        func act(_ action: EchoAction, ctx: HostCtx) throws -> EchoReply {
            switch action {
            case .add(let n):
                total += n
            }
            return EchoReply(total: total)
        }
    }

    func testOnMainActorSyncFromTheMainThread() throws {
        let flag = Flag()
        try onMainActorSync {
            XCTAssertTrue(Thread.isMainThread)
            flag.value = 3
        }
        XCTAssertEqual(try onMainActorSync { flag.value }, 3)
    }

    func testOnMainActorSyncFromABackgroundQueue() throws {
        let flag = Flag()
        let box = Box<Bool>()
        DispatchQueue.global().async {
            let ran = try? onMainActorSync { () -> Bool in
                flag.value = 7
                return Thread.isMainThread
            }
            box.set(ran ?? false)
        }
        XCTAssertEqual(waitOnMainQueue(box), true as Bool?)
        XCTAssertEqual(try onMainActorSync { flag.value }, 7)
    }

    func testMainActorHostBoxHopsToTheMainActor() throws {
        let box = try MainActorHostBox<TickCounter>(ctx: HostCtx(seed: 1))
        let result = Box<Int>()
        DispatchQueue.global().async {
            guard let reply = try? box.act(.add(n: 5), ctx: HostCtx(seed: 1)) else { return }
            result.set(reply.total)
        }
        XCTAssertEqual(waitOnMainQueue(result), 5 as Int?)

        // And it is a host a test can declare.
        let host: AnyTearHost = mainActorHost(TickCounter.self)
        _ = host
    }
}
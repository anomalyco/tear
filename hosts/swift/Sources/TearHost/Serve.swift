import Foundation
import CTearHostStdio
#if canImport(Glibc)
import Glibc
#elseif canImport(Darwin)
import Darwin
#endif

private final class LockedWriter: @unchecked Sendable {
    private let lock = NSLock()
    private let writeFn: @Sendable (String) -> Void
    private var nextStreamId: UInt64 = 1

    init(_ writeFn: @escaping @Sendable (String) -> Void) {
        self.writeFn = writeFn
    }

    func send(_ frame: String) {
        lock.lock()
        defer { lock.unlock() }
        // A frame that already fits is written as it is: no UTF-8 copy just to measure it.
        guard frame.utf8.count > maxFrameBytes else {
            writeFn(frame)
            return
        }
        let sid = nextStreamId
        nextStreamId &+= 1
        if let lines = try? encodeChunkedFrame(frame, streamId: sid) {
            for line in lines {
                writeFn(line)
            }
        } else {
            writeFn(frame)
        }
    }
}

/// Writes whole frames to a file descriptor: one write loop per frame, no `FileHandle` copy and no
/// buffering that could hold a reply back.
private final class ProtocolFileWriter: @unchecked Sendable {
    private let fd: Int32

    init(fileDescriptor: Int32) {
        self.fd = fileDescriptor
    }

    func write(_ frame: String) {
        writeAll(fd, Array(frame.utf8))
    }
}

private func hostError(from error: Error) -> HostError {
    if let err = error as? HostError {
        return err
    }
    return HostError(String(describing: error))
}

/// A failed request as a reply carries it: an assertion for a `TestFailure`, its host error kind
/// otherwise.
private func outcome(for error: Error) -> Outcome {
    if let failure = error as? TestFailure {
        return .assertion(
            message: failure.failure.name ?? failure.failure.message, failure: failure.failure, stack: nil
        )
    }
    let he = hostError(from: error)
    return .failed(kind: he.kind.rawValue, message: he.message)
}

private func wireEvents(_ events: [HostEvent], node: String, tNs: UInt64) -> [WireEvent] {
    events.map { WireEvent(node: node, name: $0.name, tNs: tNs, data: $0.data) }
}

/// Reads newline-terminated frames from a file descriptor (tear's channel, or a socket) with one
/// reused 64 KiB read buffer, and refuses a line longer than `maxFrameBytes + 2` as soon as it
/// crosses that bound, instead of letting the pending buffer grow without limit. A line that
/// isn't UTF-8 is refused too.
final class FDLineReader {
    private let fd: Int32
    private let maxLineBytes: Int
    private var chunk = [UInt8](repeating: 0, count: 64 * 1024)
    private var start = 0
    private var end = 0
    private var pending: [UInt8] = []
    private var eof = false
    /// Why reading stopped, when a line was too large or not UTF-8; the peers' frames are then unusable.
    private(set) var failure: ProtocolError?

    init(fd: Int32, maxLineBytes: Int = maxFrameBytes) {
        self.fd = fd
        self.maxLineBytes = maxLineBytes
        self.pending.reserveCapacity(4096)
    }

    /// The next line without its newline, or nil at end of input (or after `failure`).
    func readLine() -> String? {
        while failure == nil {
            if start < end {
                if let nl = chunk[start..<end].firstIndex(of: UInt8(ascii: "\n")) {
                    pending.append(contentsOf: chunk[start..<nl])
                    start = nl + 1
                    return takeLine()
                }
                pending.append(contentsOf: chunk[start..<end])
                start = end
                if exceededLimit() { return nil }
            }
            if eof {
                guard !pending.isEmpty else { return nil }
                return takeLine()
            }
            let n = chunk.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if n > 0 {
                start = 0
                end = n
            } else if n < 0 && errno == EINTR {
                continue
            } else {
                eof = true
            }
        }
        return nil
    }

    private func exceededLimit() -> Bool {
        guard pending.count > maxLineBytes + 2 else { return false }
        failure = ProtocolError("frame too large: one line exceeds \(maxLineBytes + 2) bytes")
        pending.removeAll(keepingCapacity: false)
        return true
    }

    private func takeLine() -> String? {
        if exceededLimit() { return nil }
        defer { pending.removeAll(keepingCapacity: true) }
        // Strict, like tear's reader: decoding with repair would hand on U+FFFD for bytes tear never sent.
        guard let line = String(validating: pending, as: UTF8.self) else {
            failure = ProtocolError("frame is not valid UTF-8")
            return nil
        }
        return line
    }
}

/// `TEAR_CHANNEL_FDS` ("3,4"): read requests from the first descriptor, write frames to the second.
public func channelFDs(_ value: String?) -> (read: Int32, write: Int32)? {
    guard let parts = value?.split(separator: ",", omittingEmptySubsequences: false),
          parts.count == 2,
          let r = Int32(parts[0].trimmingCharacters(in: .whitespaces)), r >= 0,
          let w = Int32(parts[1].trimmingCharacters(in: .whitespaces)), w >= 0
    else { return nil }
    return (r, w)
}

/// One write to `fd`, with a peer that is already gone kept from raising `SIGPIPE` on the write
/// itself: Linux takes `MSG_NOSIGNAL`, and Darwin's `SO_NOSIGPIPE` is set by `writeAll`.
private func writeSome(_ fd: Int32, _ base: UnsafeRawPointer, _ count: Int) -> Int {
    #if canImport(Glibc)
    // `send` carries the flag, but only sockets do: a pipe or a file falls back to `write`.
    let sent = send(fd, base, count, Int32(MSG_NOSIGNAL))
    if sent >= 0 || errno != ENOTSOCK { return sent }
    #endif
    return write(fd, base, count)
}

/// Writes all of `bytes` to `fd`, retrying partial writes and EINTR, and returns false when the
/// write fails (a peer that hung up, most of the time). The failure is reported to the caller
/// instead of raising `SIGPIPE`, so no host app's signal disposition is replaced.
@discardableResult
func writeAll(_ fd: Int32, _ bytes: [UInt8]) -> Bool {
    #if canImport(Darwin)
    // A descriptor option, set before the first byte of this frame: it covers every write below.
    var one: Int32 = 1
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, socklen_t(MemoryLayout<Int32>.size))
    #endif
    var offset = 0
    while offset < bytes.count {
        let n = bytes[offset...].withUnsafeBytes { writeSome(fd, $0.baseAddress!, $0.count) }
        if n > 0 {
            offset += n
        } else if n < 0 && errno == EINTR {
            continue
        } else {
            return false
        }
    }
    return true
}

/// The hello line a host sends after dialing tear's socket, with `name` and `token` escaped as
/// JSON. The token is the run's secret (`TEAR_SOCKET_TOKEN`), which a `--listen` listener
/// requires; without one the field is left out.
public func helloLine(name: String, token: String? = nil) -> String {
    let quotedName = (try? makeJSONEncoder().encode(name))
        .flatMap { String(data: $0, encoding: .utf8) } ?? "\"main\""
    let quotedToken = token.flatMap { token in
        (try? makeJSONEncoder().encode(token)).flatMap { String(data: $0, encoding: .utf8) }
    }
    let tokenField = quotedToken.map { ",\"token\":\($0)" } ?? ""
    return "{\"v\":\(protocolVersion),\"hello\":\"host\",\"name\":\(quotedName)\(tokenField)}\n"
}

/// Where a host dials tear.
public enum TearTarget: Sendable, Equatable {
    case tcp(host: String, port: UInt16)
    case unix(path: String)
}

private func stripped(_ raw: String, _ prefix: String) -> String? {
    guard raw.hasPrefix(prefix) else { return nil }
    return String(raw.dropFirst(prefix.count))
}

private func hasWindowsDrivePrefix(_ text: String) -> Bool {
    var bytes = text.utf8.makeIterator()
    guard let first = bytes.next(), let second = bytes.next() else { return false }
    let isASCIILetter = (first >= UInt8(ascii: "A") && first <= UInt8(ascii: "Z"))
        || (first >= UInt8(ascii: "a") && first <= UInt8(ascii: "z"))
    return isASCIILetter && second == UInt8(ascii: ":")
}

/// Whether the value names a socket path rather than a `HOST:PORT` address.
private func namesAPath(_ raw: String) -> Bool {
    raw.contains("/")
        || raw.contains("\\")
        || raw.hasPrefix(".")
        || raw.hasPrefix("~")
        || hasWindowsDrivePrefix(raw)
}

private func looksLikeHostPort(_ raw: String) -> Bool {
    if namesAPath(raw) { return false }
    if raw.hasPrefix("[") { return true }
    guard let colon = raw.lastIndex(of: ":") else { return false }
    let port = raw[raw.index(after: colon)...]
    guard !port.isEmpty, port.allSatisfy({ $0.isASCII && $0.isNumber }) else { return false }
    let host = raw[..<colon]
    return !host.isEmpty
}

private func isDecimalIPv4WithoutLeadingZeros(_ host: String) -> Bool {
    let parts = host.split(separator: ".", omittingEmptySubsequences: false)
    guard parts.count == 4 else { return false }
    for part in parts {
        guard !part.isEmpty,
            part.utf8.allSatisfy({ $0 >= UInt8(ascii: "0") && $0 <= UInt8(ascii: "9") }),
            !(part.utf8.count > 1 && part.utf8.first == UInt8(ascii: "0"))
        else { return false }
    }
    return true
}

private func isLoopbackHost(_ host: String) -> Bool {
    if host.utf8.allSatisfy({ $0 < 0x80 }) && host.lowercased() == "localhost" {
        return true
    }
    guard !host.utf8.contains(0) else { return false }
    var addr4 = in_addr()
    if isDecimalIPv4WithoutLeadingZeros(host), inet_pton(AF_INET, host, &addr4) == 1 {
        return withUnsafeBytes(of: &addr4) { $0[0] == 127 }
    }
    var addr6 = in6_addr()
    if inet_pton(AF_INET6, host, &addr6) == 1 {
        return withUnsafeBytes(of: &addr6) { bytes in
            bytes.count == 16 && bytes.prefix(15).allSatisfy({ $0 == 0 }) && bytes[15] == 1
        }
    }
    return false
}

private func parseTCPHostPort(_ text: String, _ raw: String) throws -> TearTarget {
    let host: String
    let port: UInt16
    if text.hasPrefix("[") {
        guard let close = text.firstIndex(of: "]") else {
            throw HostError("TCP target '\(raw)' has no closing ']'")
        }
        host = String(text[text.index(after: text.startIndex)..<close])
        let rest = text[text.index(after: close)...]
        guard !host.isEmpty else { throw HostError("TCP target '\(raw)' has no host") }
        guard rest.hasPrefix(":") else { throw HostError("TCP target '\(raw)' needs host:port") }
        guard let parsedPort = UInt16(rest.dropFirst()), parsedPort != 0 else {
            throw HostError("TCP target '\(raw)' needs a port")
        }
        port = parsedPort
    } else {
        guard let colon = text.lastIndex(of: ":"), !text[..<colon].contains("/") else {
            throw HostError("TCP target '\(raw)' needs host:port")
        }
        host = String(text[..<colon])
        guard !host.isEmpty else { throw HostError("TCP target '\(raw)' has no host") }
        guard let parsedPort = UInt16(text[text.index(after: colon)...]), parsedPort != 0 else {
            throw HostError("TCP target '\(raw)' needs a port")
        }
        port = parsedPort
    }
    guard isLoopbackHost(host) else {
        throw HostError(
            "target '\(raw)': a host dials a loopback address only "
                + "(127.0.0.1:PORT, [::1]:PORT or localhost:PORT); "
                + "reach another machine with adb reverse or a tunnel"
        )
    }
    return .tcp(host: host, port: port)
}

/// Parses a dial target: `tcp://127.0.0.1:9000`, `127.0.0.1:9000`, `[::1]:9000`,
/// `localhost:9000`, `unix:///tmp/tear.sock`, or a Unix socket path such as `/tmp/tear.sock`.
public func parseTearTarget(_ raw: String) throws -> TearTarget {
    guard !raw.isEmpty else { throw HostError("empty channel target") }
    if let rest = stripped(raw, "tcp://") {
        return try parseTCPHostPort(rest, raw)
    }
    if let rest = stripped(raw, "unix://") {
        guard !rest.isEmpty else { throw HostError("socket target '\(raw)' has no path") }
        return .unix(path: rest.hasPrefix("/") ? rest : "/" + rest)
    }
    // A value with a path separator (`/` or `\`), a leading `.`/`~`, or a Windows drive prefix
    // (like `D:`) is a socket path, not `HOST:PORT`: `/tmp/tear:1` and `D:\tmp\tear:1` are paths,
    // and must dial as such.
    if namesAPath(raw) {
        return .unix(path: raw)
    }
    if looksLikeHostPort(raw) {
        return try parseTCPHostPort(raw, raw)
    }
    return .unix(path: raw)
}

/// Turns Nagle off on a connected TCP socket, before the first byte, and keeps a closed peer from
/// raising `SIGPIPE` on Darwin. A failure to set `TCP_NODELAY` is an error, not a silent
/// fallback: Nagle costs tens of milliseconds per request/response step.
private func configureTCPSocket(_ fd: Int32, _ target: String) throws {
    var one: Int32 = 1
    let size = socklen_t(MemoryLayout<Int32>.size)
    guard setsockopt(fd, Int32(IPPROTO_TCP), TCP_NODELAY, &one, size) == 0 else {
        let err = errno
        close(fd)
        throw HostError("TCP_NODELAY on \(target): errno \(err)")
    }
    #if canImport(Darwin)
    _ = setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, size)
    #endif
}

/// Dials `host:port` over TCP (via `getaddrinfo`, so IPv4, IPv6 and names all work) and turns
/// Nagle off before anything is written. Works on macOS, the iOS Simulator, iOS and Linux.
public func dialTearTCP(host: String, port: UInt16) throws -> Int32 {
    #if os(Linux)
    let streamType = Int32(SOCK_STREAM.rawValue)
    #else
    let streamType = SOCK_STREAM
    #endif
    var hints = addrinfo()
    hints.ai_family = AF_UNSPEC
    hints.ai_socktype = streamType
    hints.ai_protocol = Int32(IPPROTO_TCP)
    var resolved: UnsafeMutablePointer<addrinfo>?
    let status = getaddrinfo(host, String(port), &hints, &resolved)
    guard status == 0, let first = resolved else {
        let message = status == 0
            ? "no address"
            : (gai_strerror(status).map { String(cString: $0) } ?? "error \(status)")
        throw HostError("resolving \(host):\(port): \(message)")
    }
    defer { freeaddrinfo(first) }
    var last = ECONNREFUSED
    var cursor: UnsafeMutablePointer<addrinfo>? = first
    while let candidate = cursor {
        let fd = socket(
            candidate.pointee.ai_family, candidate.pointee.ai_socktype,
            candidate.pointee.ai_protocol
        )
        if fd >= 0 {
            if connect(fd, candidate.pointee.ai_addr, candidate.pointee.ai_addrlen) == 0 {
                try configureTCPSocket(fd, "\(host):\(port)")
                return fd
            }
            last = errno
            close(fd)
        } else {
            last = errno
        }
        cursor = candidate.pointee.ai_next
    }
    throw HostError("connecting to \(host):\(port): errno \(last)")
}

/// Connects to the Unix socket at `path`; returns the connected descriptor, with no hello written.
public func dialTearUnix(path: String) throws -> Int32 {
    #if os(Linux)
    let fd = socket(AF_UNIX, Int32(SOCK_STREAM.rawValue), 0)
    #else
    let fd = socket(AF_UNIX, SOCK_STREAM, 0)
    #endif
    guard fd >= 0 else { throw HostError("socket: errno \(errno)") }
    var addr = sockaddr_un()
    addr.sun_family = sa_family_t(AF_UNIX)
    let bytes = Array(path.utf8)
    let capacity = MemoryLayout.size(ofValue: addr.sun_path)
    guard bytes.count < capacity else {
        close(fd)
        throw HostError("socket path too long: \(path)")
    }
    withUnsafeMutableBytes(of: &addr.sun_path) { raw in
        raw.copyBytes(from: bytes)
        raw[bytes.count] = 0
    }
    let connected = withUnsafePointer(to: &addr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
            connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size))
        }
    }
    guard connected == 0 else {
        let err = errno
        close(fd)
        throw HostError("connecting to \(path): errno \(err)")
    }
    return fd
}

/// Connects to tear's Unix socket at `path` and sends the hello for host `name`, carrying the
/// run's `token`; returns the connected descriptor.
public func dialTear(path: String, name: String, token: String? = nil) throws -> Int32 {
    let fd = try dialTearUnix(path: path)
    writeAll(fd, Array(helloLine(name: name, token: token).utf8))
    return fd
}

/// The descriptors this process serves on, and whether the host owes tear a hello first.
struct TearChannel {
    var read: Int32
    var write: Int32
    var sendsHello: Bool
}

private func duplicating(_ fd: Int32, sendsHello: Bool) throws -> TearChannel {
    let copy = dup(fd)
    guard copy >= 0 else {
        let err = errno
        close(fd)
        throw HostError("dup: errno \(err)")
    }
    return TearChannel(read: fd, write: copy, sendsHello: sendsHello)
}

/// Picks this process's channel from the environment, in tear's order: `TEAR_CHANNEL_FDS`, then
/// `TEAR_CHANNEL_ADDR` (TCP, TCP_NODELAY, no hello), then `TEAR_SOCKET` (TCP or Unix,
/// TCP_NODELAY when TCP, with hello), then stdin and stdout.
func selectTearChannel(_ env: [String: String]) throws -> TearChannel {
    if let fds = channelFDs(env["TEAR_CHANNEL_FDS"]) {
        // The app's own children shouldn't inherit the channel.
        _ = fcntl(fds.read, F_SETFD, FD_CLOEXEC)
        _ = fcntl(fds.write, F_SETFD, FD_CLOEXEC)
        return TearChannel(read: fds.read, write: fds.write, sendsHello: false)
    }
    if let address = env["TEAR_CHANNEL_ADDR"] {
        guard case .tcp(let host, let port) = try parseTearTarget(address) else {
            throw HostError("TEAR_CHANNEL_ADDR must be a TCP address, not '\(address)'")
        }
        return try duplicating(try dialTearTCP(host: host, port: port), sendsHello: false)
    }
    if let socket = env["TEAR_SOCKET"] {
        switch try parseTearTarget(socket) {
        case .tcp(let host, let port):
            return try duplicating(try dialTearTCP(host: host, port: port), sendsHello: true)
        case .unix(let path):
            return try duplicating(try dialTearUnix(path: path), sendsHello: true)
        }
    }
    let output = dup(STDOUT_FILENO)
    guard output >= 0 else { throw HostError("dup(stdout): errno \(errno)") }
    return TearChannel(read: STDIN_FILENO, write: output, sendsHello: false)
}

private func reportError(_ message: String) {
    FileHandle.standardError.write(Data((message + "\n").utf8))
}

private struct OpenTrial {
    let trial: any TearTrial
    let info: TestInfo
    var node: String
    var nowNs: UInt64
    var step: Int
    var stepOpen: Bool

    /// Begins the step an action performs, returning the step and whether this request opened
    /// it: choices began it, or this does.
    mutating func beginStep() -> (step: Int, opened: Bool) {
        let opened = !stepOpen
        if opened { step += 1 }
        stepOpen = false
        return (step, opened)
    }

    /// Begins the step choices are read for.
    mutating func beginChoices() -> Int {
        if !stepOpen { step += 1 }
        stepOpen = true
        return step
    }
}

private struct QueuedAct {
    var id: Int
    var action: JSONValue
    var nowNs: UInt64
}

/// Serves tests over the host protocol until tear hangs up, on the channel tear gave this
/// process, then exits:
///
/// - started by tear, `TEAR_CHANNEL_FDS` names two descriptors (`3,4`): requests come in on the
///   first and frames go out on the second, and stdout and stderr stay the app's;
/// - `TEAR_CHANNEL_ADDR` (a TCP address such as `tcp://127.0.0.1:9000`): the host dials it with
///   TCP_NODELAY and sends no hello, the way tear's own child channel works;
/// - `TEAR_SOCKET`, a TCP address or a Unix socket path: the host dials it (TCP_NODELAY when TCP)
///   and says hello as host `TEAR_HOST` (default `main`), carrying `TEAR_SOCKET_TOKEN`;
/// - with none of them, stdin and stdout, for driving a host by hand.
///
/// For a channel that must not exit the process (an iOS Simulator app, an XCTest bundle), use
/// `connectAndServe(_:target:hostName:sendHello:)` or `serveOnTCP(_:host:port:hostName:sendHello:)`.
public func serveTests(_ tests: [AnyTearTest]) -> Never {
    let env = ProcessInfo.processInfo.environment
    // Processes the app starts don't get the channel, so they mustn't be told they have it.
    unsetenv("TEAR_CHANNEL_FDS")
    unsetenv("TEAR_CHANNEL_ADDR")
    unsetenv("TEAR_SOCKET")
    // The token is this host's credential, not the app's: its children must not inherit it.
    unsetenv("TEAR_SOCKET_TOKEN")
    // The app's stdout is a pipe to tear's trial log: flush it line by line, not when the
    // buffer fills or the process exits.
    tear_host_line_buffer_stdout()
    // This entry point owns the process and exits when the run ends, so a global guard is in
    // scope here: tear usually hands a process a pipe, and no per-write flag covers one. The
    // non-exiting entry points below never touch the disposition.
    _ = signal(SIGPIPE, SIG_IGN)
    let channel: TearChannel
    do {
        channel = try selectTearChannel(env)
    } catch {
        reportError("\(error)")
        exit(1)
    }
    if channel.sendsHello {
        writeAll(
            channel.write,
            Array(
                helloLine(
                    name: env["TEAR_HOST"] ?? "main",
                    token: env["TEAR_SOCKET_TOKEN"]
                ).utf8
            )
        )
    }
    let reader = FDLineReader(fd: channel.read)
    let protoWriter = ProtocolFileWriter(fileDescriptor: channel.write)
    var ok = serveTestsInternal(
        tests,
        readLine: { reader.readLine() },
        write: { frame in
            protoWriter.write(frame)
        }
    )
    if let failure = reader.failure {
        reportError("\(failure.message)")
        ok = false
    }

    fflush(nil)
    exit(ok ? 0 : 1)
}

/// Serves one test.
public func serveTests<T: TearTest>(_ test: T) -> Never {
    serveTests([AnyTearTest(test)])
}

/// Serves tests of one concrete type.
public func serveTests<T: TearTest>(_ tests: [T]) -> Never {
    serveTests(tests.map { AnyTearTest($0) })
}

/// Serves tests over a dialed connection until the peer hangs up, then returns: the embedded form
/// for an iOS Simulator app or an XCTest bundle, which must not `exit` and must not touch stdout.
///
/// `target` is a TCP endpoint (`tcp://127.0.0.1:9000`, `127.0.0.1:9000`, `[::1]:9000`,
/// `localhost:9000`) or a Unix socket path; TCP is dialed with Nagle off. `sendHello` writes the
/// host hello as `hostName` before the first frame (tear's `TEAR_SOCKET` expects it; a channel
/// like `TEAR_CHANNEL_ADDR`, which tear accepted, does not). `token` is the run's secret; nil
/// takes `TEAR_SOCKET_TOKEN` from the environment, as a host started by hand has it.
///
/// Throws when the connection can't be made or the peer breaks the protocol; the connection is
/// closed on return either way. Nothing is printed, and `tear_host_line_buffer_stdout()` is never
/// called.
public func connectAndServe(
    _ tests: [AnyTearTest],
    target: String,
    hostName: String = "main",
    sendHello: Bool = true,
    token: String? = nil
) throws {
    let fd: Int32
    switch try parseTearTarget(target) {
    case .tcp(let host, let port):
        fd = try dialTearTCP(host: host, port: port)
    case .unix(let path):
        fd = try dialTearUnix(path: path)
    }
    try serveDialed(tests, fd: fd, hostName: hostName, sendHello: sendHello, token: token)
}

/// Serves one test over `target`; see `connectAndServe(_:target:hostName:sendHello:token:)`.
public func connectAndServe<T: TearTest>(
    _ test: T,
    target: String,
    hostName: String = "main",
    sendHello: Bool = true,
    token: String? = nil
) throws {
    try connectAndServe(
        [AnyTearTest(test)],
        target: target,
        hostName: hostName,
        sendHello: sendHello,
        token: token
    )
}

/// Dials `host:port` over TCP and serves there, with Nagle off: `connectAndServe` for the common
/// loopback case. Non-exiting; see `connectAndServe(_:target:hostName:sendHello:token:)`.
public func serveOnTCP(
    _ tests: [AnyTearTest],
    host: String = "127.0.0.1",
    port: UInt16,
    hostName: String = "main",
    sendHello: Bool = true,
    token: String? = nil
) throws {
    let fd = try dialTearTCP(host: host, port: port)
    try serveDialed(tests, fd: fd, hostName: hostName, sendHello: sendHello, token: token)
}

/// Says hello (when asked) and serves on a connected descriptor, closing it on return.
private func serveDialed(
    _ tests: [AnyTearTest],
    fd: Int32,
    hostName: String,
    sendHello: Bool,
    token: String? = nil
) throws {
    let output = dup(fd)
    guard output >= 0 else {
        let err = errno
        close(fd)
        throw HostError("dup: errno \(err)")
    }
    defer {
        close(output)
        close(fd)
    }
    if sendHello {
        let runToken = token ?? ProcessInfo.processInfo.environment["TEAR_SOCKET_TOKEN"]
        writeAll(output, Array(helloLine(name: hostName, token: runToken).utf8))
    }
    try serveOnDescriptor(tests, input: fd, output: output)
}

/// Serves on an already-connected pair of descriptors without exiting, throwing instead of
/// reporting to stderr: the non-exiting core shared by `connectAndServe` and `serveOnTCP`.
func serveOnDescriptor(_ tests: [AnyTearTest], input: Int32, output: Int32) throws {
    let reader = FDLineReader(fd: input)
    let writer = ProtocolFileWriter(fileDescriptor: output)
    var reported: String?
    let ok = serveTestsInternal(
        tests,
        readLine: { reader.readLine() },
        write: { frame in
            writer.write(frame)
        },
        report: { reported = $0 }
    )
    if let failure = reader.failure {
        throw failure
    }
    guard ok else {
        throw HostError(reported ?? "the host protocol ended with an error")
    }
}

/// Serves tests over any line source and frame sink (used by `serveTests` and tests).
public func serveTestsOn(
    _ tests: [AnyTearTest],
    readLine: @escaping () -> String?,
    write: @escaping @Sendable (String) -> Void
) {
    _ = serveTestsInternal(tests, readLine: readLine, write: write)
}

/// Serves one test over any line source and frame sink.
public func serveTestsOn<T: TearTest>(
    _ test: T,
    readLine: @escaping () -> String?,
    write: @escaping @Sendable (String) -> Void
) {
    serveTestsOn([AnyTearTest(test)], readLine: readLine, write: write)
}

/// Serves tests of one concrete type over any line source and frame sink.
public func serveTestsOn<T: TearTest>(
    _ tests: [T],
    readLine: @escaping () -> String?,
    write: @escaping @Sendable (String) -> Void
) {
    serveTestsOn(tests.map { AnyTearTest($0) }, readLine: readLine, write: write)
}

@discardableResult
func serveTestsInternal(
    _ tests: [AnyTearTest],
    readLine: () -> String?,
    write: @escaping @Sendable (String) -> Void,
    report: (String) -> Void = { reportError($0) }
) -> Bool {
    let writer = LockedWriter(write)
    var reassembler = FrameReassembler()
    var trial: OpenTrial?
    var lastCalls: [OpenCall] = []
    var roundBuf: [QueuedAct] = []
    var roundExpected = 1

    func reply(
        _ id: Int,
        _ node: String?,
        _ outcome: Outcome,
        events: [HostEvent] = [],
        at tNs: UInt64 = 0,
        nextTimerNs: UInt64? = nil,
        commands: [Command] = [],
        labels: [CollectLabel] = [],
        state: JSONValue? = nil
    ) {
        writer.send(encodeReply(
            id: id, node: node, outcome: outcome,
            events: node.map { wireEvents(events, node: $0, tNs: tNs) } ?? [],
            nextTimerNs: nextTimerNs, commands: commands, labels: labels, state: state
        ))
    }

    func flushRound() {
        guard !roundBuf.isEmpty, var t = trial else {
            roundBuf.removeAll()
            roundExpected = 1
            return
        }
        let items = roundBuf
        roundBuf.removeAll()
        roundExpected = 1
        let now = items.map(\.nowNs).max() ?? t.nowNs
        t.nowNs = max(t.nowNs, now)
        let began = t.beginStep()
        trial = t
        do {
            let outcomes = try t.trial.round(
                actions: items.map(\.action), calls: lastCalls, nowNs: t.nowNs, step: began.step,
                beginStep: began.opened
            )
            guard outcomes.count == items.count else {
                throw HostError(
                    "the round returned \(outcomes.count) replies for \(items.count) actions",
                    kind: .defect
                )
            }
            let events = t.trial.takeEvents()
            let state = t.trial.stateJSON
            let timer = t.trial.nextTimerNs()
            for (index, item) in items.enumerated() {
                reply(
                    item.id, t.node, .result(outcomes[index].result),
                    events: index == 0 ? events : [], at: t.nowNs, nextTimerNs: timer,
                    commands: index == 0 ? outcomes[index].commands : [], state: state
                )
            }
        } catch {
            let failure = outcome(for: error)
            let events = t.trial.takeEvents()
            let state = t.trial.stateJSON
            let timer = t.trial.nextTimerNs()
            for (index, item) in items.enumerated() {
                reply(
                    item.id, t.node, failure, events: index == 0 ? events : [], at: t.nowNs,
                    nextTimerNs: timer, state: state
                )
            }
        }
    }

    while let rawLine = readLine() {
        if rawLine.trimmingCharacters(in: .whitespaces).isEmpty { continue }
        let line: String
        do {
            guard let assembled = try reassembler.pushLine(rawLine) else { continue }
            line = assembled
        } catch {
            report("\(error)")
            return false
        }
        let decoded: (id: Int, request: Request)
        do {
            decoded = try decodeRequest(line)
        } catch let error as ProtocolError {
            if let id = error.id {
                reply(id, trial?.node, .failed(kind: "protocol", message: error.message))
                if trial != nil { continue }
            }
            return false
        } catch {
            return false
        }

        let id = decoded.id
        if trial == nil, case .describe = decoded.request {
            reply(id, nil, .tests(tests.map(\.info)))
            continue
        }
        guard var t = trial else {
            guard case .open(let request, let nodes) = decoded.request else {
                let message = "\(decoded.request.op) outside a trial: a trial starts with open"
                reply(id, nil, .failed(kind: "not-open", message: message))
                return true
            }
            guard nodes.count == 1 else {
                reply(
                    id, nil,
                    .failed(
                        kind: "unknown-node",
                        message: "a single-node host holds one node, but open names \(nodes.count)"
                    )
                )
                continue
            }
            let selected: AnyTearTest
            if !request.test.isEmpty {
                guard let found = tests.first(where: { $0.info.id == request.test }) else {
                    reply(
                        id, nil,
                        .failed(kind: "protocol", message: "no test '\(request.test)' on this host")
                    )
                    continue
                }
                selected = found
            } else if tests.count == 1 {
                selected = tests[0]
            } else {
                reply(
                    id, nil,
                    .failed(
                        kind: "protocol",
                        message: "the host serves \(tests.count) tests: open must name one with 'test'"
                    )
                )
                continue
            }
            do {
                let opened = try selected.open(request)
                lastCalls = []
                roundBuf.removeAll()
                roundExpected = 1
                trial = OpenTrial(
                    trial: opened, info: selected.info, node: nodes[0], nowNs: request.nowNs, step: 0,
                    stepOpen: false
                )
                reply(
                    id, nodes[0], .plain, events: opened.takeEvents(), at: request.nowNs,
                    nextTimerNs: opened.nextTimerNs(), labels: opened.takeLabels(),
                    state: opened.stateJSON
                )
            } catch {
                reply(id, nil, outcome(for: error))
            }
            continue
        }

        if !roundBuf.isEmpty && decoded.request.op != "act" {
            let got = roundBuf.count
            let expected = roundExpected
            roundBuf.removeAll()
            roundExpected = 1
            let message = "a round of \(expected) acts got only \(got) before \(decoded.request.op)"
            if case .close = decoded.request {
                trial = nil
                lastCalls = []
                try? t.trial.close()
                reply(id, nil, .failed(kind: "protocol", message: message))
                continue
            }
            reply(id, t.node, .failed(kind: "protocol", message: message))
            continue
        }

        let addressed: UInt64?
        switch decoded.request {
        case .act(let node, let now, _, _), .turn(let node, let now, _), .settle(let node, let now),
             .evict(let node, let now), .reply(let node, let now, _):
            guard node == t.node else {
                reply(
                    id, t.node,
                    .failed(
                        kind: "unknown-node",
                        message: "no node '\(node)' on this host (it holds '\(t.node)')"
                    )
                )
                continue
            }
            addressed = now
        case .describe, .open, .choices, .check, .close:
            addressed = nil
        }
        if let now = addressed {
            t.nowNs = max(t.nowNs, now)
            trial = t
        }

        switch decoded.request {
        case .describe:
            reply(id, nil, .tests(tests.map(\.info)))

        case .open:
            reply(id, t.node, .failed(kind: "protocol", message: "the trial is already open"))

        case .act(_, let now, let action, let schedule):
            let calls = schedule?.calls ?? 1
            if calls > 1 && (t.info.concurrency ?? 0) < 2 {
                reply(id, t.node, .failed(kind: "protocol", message: "host doesn't support concurrent rounds"))
                continue
            }
            let concurrency = t.info.concurrency ?? 0
            if calls > 1 && calls > concurrency {
                reply(
                    id, t.node,
                    .failed(
                        kind: "protocol",
                        message: "a round of \(calls) acts exceeds the test's concurrency: \(concurrency)"
                    )
                )
                continue
            }
            if calls > 1 || !roundBuf.isEmpty {
                if roundBuf.isEmpty {
                    roundExpected = max(1, calls)
                }
                roundBuf.append(QueuedAct(id: id, action: action, nowNs: now))
                if roundBuf.count < roundExpected { continue }
                flushRound()
                continue
            }
            do {
                let began = t.beginStep()
                trial = t
                let out = try t.trial.act(
                    action: action, calls: lastCalls, nowNs: t.nowNs, step: began.step,
                    beginStep: began.opened
                )
                reply(
                    id, t.node, .result(out.result), events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), commands: out.commands,
                    state: t.trial.stateJSON
                )
            } catch {
                reply(
                    id, t.node, outcome(for: error), events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            }

        case .turn(_, _, let deliver):
            if deliver {
                reply(id, t.node, .failed(kind: "protocol", message: "a single-node host takes no messages"))
                continue
            }
            do {
                try t.trial.turn(calls: lastCalls, nowNs: t.nowNs, step: t.step)
                reply(
                    id, t.node, .plain, events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            } catch {
                let failure: Outcome
                if error is TestFailure {
                    failure = outcome(for: error)
                } else {
                    let he = hostError(from: error)
                    let kind = he.kind == .defect ? "no-quiet" : he.kind.rawValue
                    failure = .failed(kind: kind, message: he.message)
                }
                reply(
                    id, t.node, failure, events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            }

        case .settle:
            do {
                let snapshot = try t.trial.settle(calls: lastCalls, nowNs: t.nowNs, step: t.step)
                reply(
                    id, t.node, .result(snapshot), events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            } catch {
                reply(
                    id, t.node, outcome(for: error), events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            }

        case .evict:
            reply(id, t.node, .failed(kind: "protocol", message: "a single-node host's node isn't evicted"))

        case .choices(let now, let calls):
            lastCalls = calls
            t.nowNs = max(t.nowNs, now)
            let step = t.beginChoices()
            trial = t
            do {
                let choices = try t.trial.choices(
                    calls: calls, nowNs: t.nowNs, step: step, beginStep: true
                )
                reply(
                    id, t.node, .choices(choices), events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            } catch {
                reply(
                    id, t.node, outcome(for: error), events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            }

        case .reply(_, let now, let calls):
            lastCalls = calls
            t.nowNs = max(t.nowNs, now)
            trial = t
            do {
                try t.trial.reply(calls: calls, nowNs: t.nowNs, step: t.step)
                reply(
                    id, t.node, .plain, events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            } catch {
                reply(
                    id, t.node, outcome(for: error), events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            }

        case .check(let now, let calls):
            lastCalls = calls
            t.nowNs = max(t.nowNs, now)
            t.stepOpen = false
            trial = t
            do {
                let labels = try t.trial.check(calls: calls, nowNs: t.nowNs, step: t.step)
                reply(
                    id, t.node, .plain, events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), labels: labels, state: t.trial.stateJSON
                )
            } catch {
                reply(
                    id, t.node, outcome(for: error), events: t.trial.takeEvents(), at: t.nowNs,
                    nextTimerNs: t.trial.nextTimerNs(), state: t.trial.stateJSON
                )
            }

        case .close:
            trial = nil
            lastCalls = []
            do {
                try t.trial.close()
                reply(
                    id, nil, .plain, events: t.trial.takeEvents(), at: t.nowNs,
                    state: t.trial.stateJSON
                )
            } catch {
                reply(
                    id, nil, outcome(for: error), events: t.trial.takeEvents(), at: t.nowNs,
                    state: t.trial.stateJSON
                )
            }
        }
    }

    roundBuf.removeAll()
    do {
        try reassembler.finish()
        return true
    } catch {
        report("\(error)")
        return false
    }
}

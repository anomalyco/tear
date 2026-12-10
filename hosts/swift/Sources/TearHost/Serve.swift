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

private final class ProtocolFileWriter: @unchecked Sendable {
    private let handle: FileHandle

    init(fileDescriptor: Int32) {
        self.handle = FileHandle(fileDescriptor: fileDescriptor, closeOnDealloc: true)
    }

    func write(_ frame: String) {
        guard let data = frame.data(using: .utf8) else { return }
        try? handle.write(contentsOf: data)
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

/// Reads lines from a file descriptor (tear's channel, or a socket).
final class FDLineReader {
    private let fd: Int32
    private var buffer: [UInt8] = []
    private var eof = false

    init(fd: Int32) {
        self.fd = fd
    }

    /// The next line without its newline, or nil at end of input.
    func readLine() -> String? {
        while true {
            if let nl = buffer.firstIndex(of: UInt8(ascii: "\n")) {
                let line = Array(buffer[..<nl])
                buffer.removeSubrange(...nl)
                return String(decoding: line, as: UTF8.self)
            }
            if eof {
                if buffer.isEmpty { return nil }
                defer { buffer.removeAll() }
                return String(decoding: buffer, as: UTF8.self)
            }
            var chunk = [UInt8](repeating: 0, count: 65536)
            let n = chunk.withUnsafeMutableBytes { read(fd, $0.baseAddress, $0.count) }
            if n > 0 {
                buffer.append(contentsOf: chunk[..<n])
            } else if n == 0 || errno != EINTR {
                eof = true
            }
        }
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

/// Writes all of `bytes` to `fd`, retrying partial writes and EINTR.
func writeAll(_ fd: Int32, _ bytes: [UInt8]) {
    var offset = 0
    while offset < bytes.count {
        let n = bytes[offset...].withUnsafeBytes { write(fd, $0.baseAddress, $0.count) }
        if n > 0 {
            offset += n
        } else if n < 0 && errno == EINTR {
            continue
        } else {
            return
        }
    }
}

/// Connects to tear's Unix socket at `path` and sends the hello for host `name`; returns the
/// connected descriptor.
public func dialTear(path: String, name: String) throws -> Int32 {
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
    let hello = "{\"v\":\(protocolVersion),\"hello\":\"host\",\"name\":\"\(name)\"}\n"
    writeAll(fd, Array(hello.utf8))
    return fd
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
/// - started elsewhere with `TEAR_SOCKET` set, the host dials tear's socket and says hello as
///   host `TEAR_HOST` (default `main`);
/// - with neither, stdin and stdout, for driving a host by hand.
public func serveTests(_ tests: [AnyTearTest]) -> Never {
    let env = ProcessInfo.processInfo.environment
    // Processes the app starts don't get the channel, so they mustn't be told they have it.
    unsetenv("TEAR_CHANNEL_FDS")
    // The app's stdout is a pipe to tear's trial log: flush it line by line, not when the
    // buffer fills or the process exits.
    tear_host_line_buffer_stdout()
    let input: Int32
    let output: Int32
    if let fds = channelFDs(env["TEAR_CHANNEL_FDS"]) {
        // The app's own children shouldn't inherit the channel.
        _ = fcntl(fds.read, F_SETFD, FD_CLOEXEC)
        _ = fcntl(fds.write, F_SETFD, FD_CLOEXEC)
        (input, output) = (fds.read, fds.write)
    } else if let path = env["TEAR_SOCKET"] {
        do {
            let fd = try dialTear(path: path, name: env["TEAR_HOST"] ?? "main")
            (input, output) = (fd, dup(fd))
        } catch {
            FileHandle.standardError.write(Data("\(error)\n".utf8))
            exit(1)
        }
    } else {
        (input, output) = (STDIN_FILENO, dup(STDOUT_FILENO))
    }
    let reader = FDLineReader(fd: input)
    let protoWriter = ProtocolFileWriter(fileDescriptor: output)
    let ok = serveTestsInternal(
        tests,
        readLine: { reader.readLine() },
        write: { frame in
            protoWriter.write(frame)
        }
    )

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
    write: @escaping @Sendable (String) -> Void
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
        state: JSONValue? = nil
    ) {
        writer.send(encodeReply(
            id: id, node: node, outcome: outcome,
            events: node.map { wireEvents(events, node: $0, tNs: tNs) } ?? [],
            nextTimerNs: nextTimerNs, commands: commands, state: state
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
            FileHandle.standardError.write(Data("\(error)\n".utf8))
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
                    nextTimerNs: opened.nextTimerNs(), state: opened.stateJSON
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
                try t.trial.check(calls: calls, nowNs: t.nowNs, step: t.step)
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
        FileHandle.standardError.write(Data("\(error)\n".utf8))
        return false
    }
}

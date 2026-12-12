# TearHost

`TearHost` is the Swift helper for tear's JSON-lines host protocol ([the host protocol](../../web/book/src/content/docs/reference/host-protocol.mdx)). It lets a Swift product be driven by `tear test` over the channel tear gives it (`TEAR_CHANNEL_FDS`).

This package is part of tear's **model-based testing** stack and is separate from the property-testing package (`TearPBT` under `pbt/swift`). It depends only on `Foundation`.

## Minimal example

```swift
import Foundation
import TearHost

struct Increment: Codable, Sendable { let by: Int }
struct Value: Encodable, Sendable { let count: Int }
struct Ref: Codable, Sendable { var count = 0 }

/// The counter app for one trial. A concurrent round shares it, so it's behind a lock.
final class Counter: TearHostApp, @unchecked Sendable {
    typealias Action = Increment
    typealias Reply = Value
    typealias Snap = JSONValue

    let lock = NSLock()
    var count = 0

    init(ctx: HostCtx) {}

    func act(_ action: Increment, ctx: HostCtx) throws -> Value {
        lock.lock()
        defer { lock.unlock() }
        count += action.by
        return Value(count: count)
    }

    func observe(ctx: HostCtx) -> JSONValue? {
        lock.lock()
        defer { lock.unlock() }
        return .object(["count": .int(Int64(count))])
    }
}

struct CounterTest: TearTest {
    func info() -> TestInfo {
        TestInfo(id: "counter", description: "increments a counter", maxSteps: 10, hosts: ["counter"])
    }

    func hosts() -> [String: AnyTearHost] {
        ["counter": AnyTearHost(Counter.self)]
    }

    func state() -> Ref { Ref() }

    func choices(_ w: World<Ref>) -> [Choice<Increment>] {
        [
            .exact(Increment(by: 1), weight: 3),
            .generated(name: "random", gen: g.object(["by": g.int(1, 5)])),
        ]
    }

    func act(_ w: inout World<Ref>, _ action: Increment) throws {
        _ = w.send("counter", action)
    }

    func reply(_ w: inout World<Ref>, _ sent: Sent, _ reply: JSONValue) throws {
        let value = try decodeJSON(reply, as: Value.self)
        w.state.count = value.count
        try expect(value.count, "count-agrees").toEqual(w.state.count)
        w.emit("incremented", .object(["count": .int(Int64(value.count))]))
    }

    func check(_ w: World<Ref>) throws {
        let app = w.app("counter", Counter.self)
        app.lock.lock()
        let count = app.count
        app.lock.unlock()
        try expect(count, "state-agrees").toEqual(w.state.count)
    }
}

serveTests([AnyTearTest(CounterTest())])
```

A test composes named local hosts (hosts()), offers the next step's choices (choices), records sends, service replies and environment changes in act, receives each host reply in reply, and checks read-only invariants in check. state() is the optional reference model: it lives in the host for the trial and is sent to tear after every step, so the viewer can show it. w.emit records a history entry; w.calls holds the open calls to stand-in services.

- **Rounds.** A host's round defaults to act for each action, in order. A test with concurrency of 2 or more that needs real overlap overrides it.
- **Services.** act records w.replyService(...) commands; tear answers the stand-in call before it settles.
- **Failures.** TestFailure.assert(name), TestFailure.mismatch(name, expected:observed:) and TestFailure.knownBug(name) are reported as structured assertion failures; any other error is an error failure. expect(actual, name) and assert(condition, name) require a name. g.* builds the same generator descriptions as the TypeScript and Rust helpers.
- **Quiet.** A host's settle waits for work the helper can't see; nextTimerNs reports the app's earliest pending virtual timer.

## Output and concurrency rules

- **The protocol has its own channel.** `serveTests` reads requests from and writes frames to the descriptors in `TEAR_CHANNEL_FDS`, so the app's `print(...)` calls, C `stdout` writes and child processes go to its stdout, which tear keeps as the trial's log. With `TEAR_SOCKET` set it dials tear's socket instead, carrying the run's `TEAR_SOCKET_TOKEN` in its hello; with neither, it serves on stdin and stdout for driving it by hand.
- **Rounds run in the host.** The helper calls the host's `round` with the round's acts; the default runs them one after another, and a host that overlaps them must synchronize its app (for example with `NSLock`).
- **One process serves every trial.** `close` ends a trial, and the next `open` starts a fresh app.

## Build and test

```sh
swift build -j 2 --package-path hosts/swift
swift test -j 2 --package-path hosts/swift
```

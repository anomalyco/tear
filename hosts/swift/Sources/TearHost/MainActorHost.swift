import Dispatch
import Foundation

/// Runs `work` on the main actor and returns its value, from any thread:
///
/// - already on the main thread, it runs right there through `MainActor.assumeIsolated` (no hop,
///   no deadlock);
/// - on another thread, it hops with `DispatchQueue.main.sync` and waits.
///
/// This is how a host hook reaches an iOS model that is `@MainActor` while `serveTests` or
/// `connectAndServe` runs its blocking loop on a background thread. Never call it from the main
/// thread while something else is waiting on that background work in a way that needs the main
/// queue: `DispatchQueue.main.sync` from the main thread itself would deadlock, which the
/// `Thread.isMainThread` branch prevents.
public func onMainActorSync<T: Sendable>(_ work: @MainActor () throws -> T) throws -> T {
    if Thread.isMainThread {
        return try MainActor.assumeIsolated { try work() }
    }
    return try DispatchQueue.main.sync {
        try MainActor.assumeIsolated { try work() }
    }
}

/// A host app whose every hook belongs to the main actor: for an iOS model that owns UIKit state
/// and can only be touched from there.
///
/// It mirrors `TearHostApp` exactly, and `MainActorHostBox` turns one into a `TearHostApp` the
/// blocking serving loop can call from any thread.
@MainActor
public protocol MainActorTearHostApp: AnyObject, Sendable {
    associatedtype Action: Codable & Sendable
    associatedtype Reply: Encodable & Sendable
    associatedtype Snap: Encodable & Sendable

    init(ctx: HostCtx) throws
    func act(_ action: Action, ctx: HostCtx) throws -> Reply
    func round(_ actions: [Action], ctx: HostCtx) throws -> [Reply]
    /// The app's snapshot at quiet, or nil when it has none.
    func observe(ctx: HostCtx) -> Snap?
    /// Awaits work tear can't see before the app counts as quiet.
    func settle(ctx: HostCtx) throws
    /// Ends a trial.
    func close(ctx: HostCtx) throws
    /// Earliest pending virtual timer on this host (Unix-epoch nanoseconds), if any.
    func nextTimerNs() -> UInt64?
}

public extension MainActorTearHostApp {
    func round(_ actions: [Action], ctx: HostCtx) throws -> [Reply] {
        try actions.map { try act($0, ctx: ctx) }
    }

    func observe(ctx: HostCtx) -> Snap? {
        nil
    }

    func settle(ctx: HostCtx) throws {}

    func close(ctx: HostCtx) throws {}

    func nextTimerNs() -> UInt64? {
        nil
    }
}

/// A `TearHostApp` around a `MainActorTearHostApp`: every hook hops to the main actor, so the
/// model never leaves it while `connectAndServe` or `serveTests` runs its loop on a background
/// thread. Use it as a test's host:
///
/// ```swift
/// @MainActor final class Model: MainActorTearHostApp { /* ... */ }
/// let host = AnyTearHost(MainActorHostBox<Model>.self)
/// ```
public final class MainActorHostBox<App: MainActorTearHostApp>: TearHostApp, @unchecked Sendable {
    public typealias Action = App.Action
    public typealias Reply = App.Reply
    public typealias Snap = App.Snap

    private let app: App

    public init(ctx: HostCtx) throws {
        self.app = try onMainActorSync { try App(ctx: ctx) }
    }

    public func act(_ action: App.Action, ctx: HostCtx) throws -> App.Reply {
        try onMainActorSync { try self.app.act(action, ctx: ctx) }
    }

    public func round(_ actions: [App.Action], ctx: HostCtx) throws -> [App.Reply] {
        try onMainActorSync { try self.app.round(actions, ctx: ctx) }
    }

    public func observe(ctx: HostCtx) -> App.Snap? {
        (try? onMainActorSync { self.app.observe(ctx: ctx) }) ?? nil
    }

    public func settle(ctx: HostCtx) throws {
        try onMainActorSync { try self.app.settle(ctx: ctx) }
    }

    public func close(ctx: HostCtx) throws {
        try onMainActorSync { try self.app.close(ctx: ctx) }
    }

    public func nextTimerNs() -> UInt64? {
        (try? onMainActorSync { self.app.nextTimerNs() }) ?? nil
    }
}

/// A test host for a `MainActorTearHostApp`, boxed for the serving loop.
public func mainActorHost<App: MainActorTearHostApp>(_ type: App.Type) -> AnyTearHost {
    AnyTearHost(MainActorHostBox<App>.self)
}

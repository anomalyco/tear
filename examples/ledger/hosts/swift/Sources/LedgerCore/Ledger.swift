import Foundation
import TearHost

/// One ledger action: `{"Deposit":{"n":N}}` or `{"Withdraw":{"n":N}}`.
public enum LedgerAction: Codable, Sendable, Equatable {
    case deposit(n: Int)
    case withdraw(n: Int)

    private struct AnyKey: CodingKey {
        var stringValue: String
        var intValue: Int? { nil }

        init?(stringValue: String) {
            self.stringValue = stringValue
        }

        init?(intValue: Int) {
            nil
        }
    }

    private struct AmountPayload: Codable {
        let n: Int
    }

    public init(from decoder: Decoder) throws {
        let container = try decoder.container(keyedBy: AnyKey.self)
        let keys = container.allKeys
        guard keys.count == 1 else {
            throw HostError("invalid action")
        }
        let key = keys[0]
        switch key.stringValue {
        case "Deposit":
            let payload = try container.decode(AmountPayload.self, forKey: key)
            self = .deposit(n: payload.n)
        case "Withdraw":
            let payload = try container.decode(AmountPayload.self, forKey: key)
            self = .withdraw(n: payload.n)
        default:
            throw HostError("invalid action")
        }
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: AnyKey.self)
        switch self {
        case .deposit(let n):
            guard let key = AnyKey(stringValue: "Deposit") else {
                throw HostError("invalid action")
            }
            try container.encode(AmountPayload(n: n), forKey: key)
        case .withdraw(let n):
            guard let key = AnyKey(stringValue: "Withdraw") else {
                throw HostError("invalid action")
            }
            try container.encode(AmountPayload(n: n), forKey: key)
        }
    }
}

/// The app's reply: `{"Ok":{"balance":B}}` or `{"Insufficient":{"balance":B}}`.
public enum LedgerReply: Codable, Sendable, Equatable {
    case ok(balance: Int)
    case insufficient(balance: Int)

    private enum CodingKeys: String, CodingKey {
        case ok = "Ok"
        case insufficient = "Insufficient"
    }

    private struct BalancePayload: Encodable {
        let balance: Int
    }

    public func encode(to encoder: Encoder) throws {
        var container = encoder.container(keyedBy: CodingKeys.self)
        switch self {
        case .ok(let balance):
            try container.encode(BalancePayload(balance: balance), forKey: .ok)
        case .insufficient(let balance):
            try container.encode(BalancePayload(balance: balance), forKey: .insufficient)
        }
    }
}

/// How long the buggy deposit holds the balance it read before writing it back.
private let raceDelay: TimeInterval = 0.01

/// The ledger app: a balance, an audit log and the events each action records.
///
/// A deposit adds to both and emits `deposited`; a withdrawal is allowed only when the balance
/// covers it, subtracts from both and emits `withdrew`; a withdrawal above the balance is refused
/// with the balance unchanged. `bug` plants one of the bugs the tear test turns on by name.
public final class Ledger: TearHostApp, @unchecked Sendable {
    public typealias Action = LedgerAction
    public typealias Reply = LedgerReply
    public typealias Snap = JSONValue
    private let lock = NSLock()
    private let bug: String
    private var balance = 0
    private var audit: [Int] = []
    private var pendingEvents: [HostEvent] = []

    public init(bug: String = "") {
        self.bug = bug
    }

    public func currentBalance() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return balance
    }

    public func auditTotal() -> Int {
        lock.lock()
        defer { lock.unlock() }
        return audit.reduce(0, +)
    }

    public func snapshot() -> JSONValue {
        lock.lock()
        defer { lock.unlock() }
        return .object([
            "balance": .int(Int64(balance)),
            "auditTotal": .int(Int64(audit.reduce(0, +))),
        ])
    }

    /// The events recorded since the last call.
    public func takeEvents() -> [HostEvent] {
        lock.lock()
        defer { lock.unlock() }
        let events = pendingEvents
        pendingEvents.removeAll()
        return events
    }

    public func apply(_ action: LedgerAction) throws -> LedgerReply {
        switch action {
        case .deposit(let n):
            return try deposit(n)
        case .withdraw(let n):
            return try withdraw(n)
        }
    }

    private func deposit(_ n: Int) throws -> LedgerReply {
        guard (1...50).contains(n) else {
            throw HostError("invalid action")
        }

        if bug == "race" {
            lock.lock()
            let read = balance
            lock.unlock()

            Thread.sleep(forTimeInterval: raceDelay)

            lock.lock()
            balance = read + n
            let updated = balance
            audit.append(n)
            pendingEvents.append(HostEvent(name: "deposited", data: .object(["n": .int(Int64(n))])))
            lock.unlock()
            return .ok(balance: updated)
        }

        lock.lock()
        balance += n
        let updated = balance
        audit.append(n)
        pendingEvents.append(HostEvent(name: "deposited", data: .object(["n": .int(Int64(n))])))
        lock.unlock()
        return .ok(balance: updated)
    }

    private func withdraw(_ n: Int) throws -> LedgerReply {
        guard (1...50).contains(n) else {
            throw HostError("invalid action")
        }

        lock.lock()
        defer { lock.unlock() }

        let canWithdraw = (bug == "withdraw") ? (n < balance) : (n <= balance)
        if canWithdraw {
            balance -= n
            let updated = balance
            if !(bug == "audit" && n > 40) {
                audit.append(-n)
            }
            pendingEvents.append(HostEvent(name: "withdrew", data: .object(["n": .int(Int64(n))])))
            if bug == "event" && updated == 0 {
                pendingEvents.append(HostEvent(name: "overdrawn", data: .object([:])))
            }
            return .ok(balance: updated)
        }

        return .insufficient(balance: balance)
    }
    // MARK: - TearHostApp

    public convenience init(ctx: HostCtx) {
        self.init(bug: ctx.bug ?? "")
    }

    public func act(_ action: LedgerAction, ctx: HostCtx) throws -> LedgerReply {
        try apply(action)
    }

    public func round(_ actions: [LedgerAction], ctx: HostCtx) throws -> [LedgerReply] {
        let box = LedgerRound(actions.count)
        let group = DispatchGroup()
        for (index, action) in actions.enumerated() {
            DispatchQueue.global().async(group: group) {
                box.set(index, Result { try self.apply(action) })
            }
        }
        group.wait()
        return try box.collect()
    }

    public func observe(ctx: HostCtx) -> JSONValue? {
        snapshot()
    }

    public func nextTimerNs() -> UInt64? {
        nil
    }

}


private final class LedgerRound: @unchecked Sendable {
    private let lock = NSLock()
    private var replies: [Result<LedgerReply, Error>?]

    init(_ count: Int) {
        replies = Array(repeating: nil, count: count)
    }

    func set(_ index: Int, _ result: Result<LedgerReply, Error>) {
        lock.lock()
        defer { lock.unlock() }
        replies[index] = result
    }

    func collect() throws -> [LedgerReply] {
        lock.lock()
        defer { lock.unlock() }
        return try replies.map {
            guard let reply = $0 else {
                throw HostError("the round left an action without a reply", kind: .defect)
            }
            return try reply.get()
        }
    }
}

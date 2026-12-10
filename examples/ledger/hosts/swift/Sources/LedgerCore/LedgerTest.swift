import Foundation
import TearHost

/// The ledger as a tear test: the app is opened per trial, the choices read its balance, each
/// reply is recorded against the balance the action saw, and the audit total and the events are
/// checked at quiet. With concurrency 2 a step may be two actions started together, which is
/// what makes the buggy deposit's lost update visible.
public struct LedgerTest: TearTest {
    public typealias State = LedgerState
    public typealias Action = LedgerAction

    /// The bug --plant-bug turns on; --bug-name may plant any of the others.
    public static let plantedBug = "race"

    public init() {}

    public func info() -> TestInfo {
        TestInfo(
            id: "ledger-swift",
            description: "a ledger app, deposited and withdrawn in concurrent rounds",
            maxSteps: 10,
            bug: LedgerTest.plantedBug,
            hosts: ["ledger"],
            concurrency: 2
        )
    }

    public func hosts() -> [String: AnyTearHost] {
        ["ledger": AnyTearHost(Ledger.self)]
    }

    public func state() -> LedgerState {
        LedgerState()
    }

    public func choices(_ w: World<LedgerState>) -> [Choice<LedgerAction>] {
        var out: [Choice<LedgerAction>] = [
            .generated(
                name: "deposit",
                gen: g.object(["Deposit": g.object(["n": g.int(1, 50)])]),
                weight: 2
            ),
        ]
        let balance = w.app("ledger", Ledger.self).currentBalance()
        if balance > 0 {
            out.append(.exact(.withdraw(n: min(balance, 50)), weight: 2))
            out.append(.generated(
                name: "withdraw",
                gen: g.object(["Withdraw": g.object(["n": g.int(1, 50)])])
            ))
        }
        return out
    }

    public func act(_ w: inout World<LedgerState>, _ action: LedgerAction) throws {
        if w.state.step != w.step {
            w.state.step = w.step
            w.state.actions = 0
            w.state.withdraws = 0
            w.state.chosen.removeAll()
        }
        w.state.actions += 1
        var balance: Int?
        if case .withdraw = action {
            w.state.withdraws += 1
            balance = w.state.balance
        }
        let sent = w.send("ledger", action)
        if let balance {
            w.state.chosen[sent.id] = balance
        }
    }

    public func reply(_ w: inout World<LedgerState>, _ sent: Sent, _ reply: JSONValue) throws {
        let action = try sent.decode(LedgerAction.self)
        let reply = try decodeJSON(reply, as: LedgerReply.self)
        for event in w.app("ledger", Ledger.self).takeEvents() {
            w.emit(event.name, event.data)
        }
        if case .withdraw(let n) = action, let balance = w.state.chosen.removeValue(forKey: sent.id) {
            // A round's other actions may legitimately change the balance first.
            if w.state.actions == 1 {
                try LedgerTest.checkWithdraw(balance: balance, n: n, reply: reply)
            }
        }
        LedgerTest.record(&w.state, action: action, reply: reply)
    }

    public func check(_ w: World<LedgerState>) throws {
        try LedgerTest.checkLedger(w.app("ledger", Ledger.self), state: w.state, events: w.events)
    }

    /// Adds a successful reply's delta to the oracle.
    static func record(_ state: inout LedgerState, action: LedgerAction, reply: LedgerReply) {
        guard case .ok = reply else { return }
        switch action {
        case .deposit(let n):
            state.balance += n
        case .withdraw(let n):
            state.balance -= n
        }
    }

    /// What a withdrawal must reply, from the balance the oracle had when it was chosen.
    static func checkWithdraw(balance: Int, n: Int, reply: LedgerReply) throws {
        let covers = n <= balance
        switch (covers, reply) {
        case (true, .ok), (false, .insufficient):
            return
        default:
            let expected: LedgerReply = covers
                ? .ok(balance: balance - n)
                : .insufficient(balance: balance)
            throw TestFailure.mismatch("reply", expected: expected, observed: reply)
        }
    }

    /// Checks the ledger's balance, audit log and events.
    static func checkLedger(_ app: Ledger, state: LedgerState, events: [HostEvent]) throws {
        let balance = app.currentBalance()
        let auditTotal = app.auditTotal()
        if balance != state.balance {
            throw TestFailure.mismatch("balance-agrees", expected: state.balance, observed: balance)
        }
        if auditTotal != balance {
            throw TestFailure.mismatch("audit-agrees", expected: balance, observed: auditTotal)
        }
        if balance < 0 {
            throw TestFailure.assert("balance-nonnegative", "balance is \(balance)")
        }
        if events.contains(where: { $0.name == "overdrawn" }) {
            throw TestFailure.assert("no-overdrawn", "a withdrawal emitted an overdrawn event")
        }
    }
}

/// The optional oracle: the balance the successful replies add up to, and the balance each
/// pending withdrawal saw so its reply can be judged in any round order.
public struct LedgerState: Sendable, Equatable, Encodable {
    public var balance = 0
    public var chosen: [String: Int] = [:]
    public var step = 0
    public var actions = 0
    public var withdraws = 0

    public init() {}
}

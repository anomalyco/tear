package dev.tear.examples.ledger

import dev.tear.host.Choice
import dev.tear.host.HostCtx
import dev.tear.host.TearHostApp
import dev.tear.host.TearTest
import dev.tear.host.Sent
import dev.tear.host.TestFailure
import dev.tear.host.World
import dev.tear.host.assertCond
import dev.tear.host.g
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonValue
import dev.tear.host.json.asLong
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonLong
import dev.tear.host.json.jsonObj
import dev.tear.host.wire.TestInfo

/** The bug `--plant-bug` turns on; `--bug-name` may plant any of the others. */
const val BUG: String = "race"

/**
 * The optional oracle: the balance the successful replies add up to, and the balance each
 * pending withdrawal saw so its reply can be judged in any round order.
 */
data class LedgerState(
    var balance: Long = 0,
    val chosen: MutableMap<String, Long> = LinkedHashMap(),
    /** The step these bookkeeping fields belong to. */
    var step: Int = 0,
    /** How many actions this step drew, and how many of them withdraw: only a lone
     * withdrawal's reply is judged by the oracle, since a round may race for the balance. */
    var actions: Int = 0,
    var withdraws: Int = 0,
)

private fun depositGen() = g.objectOf("Deposit" to g.objectOf("n" to g.int(1, 50)))

private fun withdrawGen() = g.objectOf("Withdraw" to g.objectOf("n" to g.int(1, 50)))

/** `{"Withdraw":{"n":n}}` for an exact choice, and `{"Deposit":{"n":n}}` in tests. */
internal fun withdrawAction(n: Long): JsonObject =
    jsonObj("Withdraw" to jsonObj("n" to jsonLong(n)))

/** The withdrawal amount an action carries, or null for anything else. */
private fun amount(action: JsonValue, key: String): Long? =
    ((action as? JsonObject)?.entries?.get(key) as? JsonObject)?.entries?.get("n")?.asLong

/**
 * The ledger as a tear test: the app is a local host, the choices read its balance, each
 * withdrawal's reply is asserted against the balance the oracle had, and the audit total and the
 * events are checked at quiet. With `concurrency: 2` a step may be two actions started together,
 * which is what makes the buggy deposit's lost update visible.
 */
class LedgerTest : TearTest<LedgerState> {
    override fun info(): TestInfo = TestInfo(
        id = "ledger-kotlin",
        description = "a ledger app, deposited and withdrawn in concurrent rounds",
        maxSteps = 10,
        bug = BUG,
        hosts = listOf("ledger"),
        concurrency = 2,
    )

    override fun hosts(): Map<String, (HostCtx) -> TearHostApp> =
        mapOf("ledger" to { ctx -> Ledger(Bug.parse(ctx.bug)) })

    override fun state(): LedgerState = LedgerState()

    override fun encodeState(state: LedgerState): JsonValue = jsonObj(
        "balance" to jsonLong(state.balance),
        "chosen" to jsonObj(state.chosen.entries.associate { it.key to jsonLong(it.value) }),
        "step" to jsonInt(state.step),
        "actions" to jsonInt(state.actions),
        "withdraws" to jsonInt(state.withdraws),
    )

    override fun choices(w: World<LedgerState>): List<Choice> {
        val out = mutableListOf<Choice>(Choice.generated("deposit", depositGen(), 2))
        val balance = w.app<Ledger>("ledger").currentBalance()
        if (balance > 0) {
            out.add(Choice.exact(withdrawAction(balance.coerceIn(1, 50)), 2))
            out.add(Choice.generated("withdraw", withdrawGen()))
        }
        return out
    }

    override fun act(w: World<LedgerState>, action: JsonValue) {
        if (w.state.step != w.step) {
            w.state.step = w.step
            w.state.actions = 0
            w.state.withdraws = 0
            w.state.chosen.clear()
        }
        w.state.actions += 1
        val chosen = if (amount(action, "Withdraw") != null) {
            w.state.withdraws += 1
            w.state.balance
        } else {
            null
        }
        val sent = w.send("ledger", action)
        if (chosen != null) w.state.chosen[sent.id] = chosen
    }

    override fun reply(w: World<LedgerState>, sent: Sent, reply: JsonValue) {
        for (event in w.app<Ledger>("ledger").takeEvents()) {
            w.emit(event.name, event.data)
        }
        val n = amount(sent.action, "Withdraw")
        if (n != null) {
            val balance = w.state.chosen.remove(sent.id)
            // A round's other actions may legitimately change the balance first.
            if (balance != null && w.state.actions == 1) {
                checkWithdraw(balance, n, reply)
            }
        }
        record(w.state, sent.action, reply)
    }

    override fun check(w: World<LedgerState>) {
        val app = w.app<Ledger>("ledger")
        val balance = app.currentBalance()
        val auditTotal = app.auditTotal()
        if (balance != w.state.balance) {
            throw TestFailure.mismatch(
                "balance-agrees",
                jsonLong(w.state.balance),
                jsonLong(balance),
            )
        }
        if (auditTotal != balance) {
            throw TestFailure.mismatch(
                "audit-agrees",
                jsonLong(balance),
                jsonLong(auditTotal),
            )
        }
        assertCond(balance >= 0, "balance-nonnegative", "balance is $balance")
        assertCond(
            w.events.none { it.name == "overdrawn" },
            "no-overdrawn",
            "a withdrawal emitted an overdrawn event",
        )
    }

    /** Adds a successful reply's delta to the oracle. */
    private fun record(state: LedgerState, action: JsonValue, reply: JsonValue) {
        if ((reply as? JsonObject)?.containsKey("Ok") != true) return
        val n = amount(action, "Deposit") ?: amount(action, "Withdraw") ?: return
        state.balance += if (amount(action, "Deposit") != null) n else -n
    }

    /** What a withdrawal must reply, from the balance the oracle had when it was chosen. */
    private fun checkWithdraw(balance: Long, n: Long, reply: JsonValue) {
        val covers = n <= balance
        val matches = when {
            covers -> (reply as? JsonObject)?.containsKey("Ok") == true
            else -> (reply as? JsonObject)?.containsKey("Insufficient") == true
        }
        if (matches) return
        val expected = if (covers) {
            LedgerReply.Ok(balance - n)
        } else {
            LedgerReply.Insufficient(balance)
        }
        throw TestFailure.mismatch("reply", expected.toJson(), reply)
    }
}
package dev.tear.examples.ledger

import dev.tear.host.HostError
import dev.tear.host.wire.HostErrorKind
import dev.tear.host.TearHostApp
import dev.tear.host.json.JsonLong
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonValue
import dev.tear.host.json.jsonLong
import dev.tear.host.json.jsonObj
import java.util.concurrent.CountDownLatch
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

/** The bug a trial may plant; anything unrecognised runs the clean ledger. */
enum class Bug(val wire: String?) {
    None(null),
    Withdraw("withdraw"),
    Race("race"),
    Audit("audit"),
    Event("event");

    companion object {
        fun parse(name: String?): Bug = when (name) {
            "withdraw" -> Withdraw
            "race" -> Race
            "audit" -> Audit
            "event" -> Event
            else -> None
        }
    }
}

/** One ledger action: `{"Deposit":{"n":N}}` or `{"Withdraw":{"n":N}}`, with `1 <= N <= 50`. */
sealed interface LedgerAction {
    data class Deposit(val n: Int) : LedgerAction

    data class Withdraw(val n: Int) : LedgerAction

    /** `Deposit n=5`, the shape the chatty log prints. */
    fun label(): String = when (this) {
        is Deposit -> "Deposit n=$n"
        is Withdraw -> "Withdraw n=$n"
    }

    companion object {
        /** Parses exactly the wire shape, refusing everything else as a `defect`. */
        fun parse(raw: JsonValue): LedgerAction {
            val obj = raw as? JsonObject ?: throw invalid()
            if (obj.entries.size != 1) throw invalid()
            val (key, payload) = obj.entries.entries.first()
            val n = amount(payload)
            return when (key) {
                "Deposit" -> Deposit(n)
                "Withdraw" -> Withdraw(n)
                else -> throw invalid()
            }
        }

        private fun amount(payload: JsonValue): Int {
            val obj = payload as? JsonObject ?: throw invalid()
            if (obj.entries.size != 1) throw invalid()
            val value = obj["n"] as? JsonLong ?: throw invalid()
            val n = value.value
            if (n < 1 || n > 50) throw invalid()
            return n.toInt()
        }

        private fun invalid(): HostError = HostError(HostErrorKind.DEFECT, "invalid action")
    }
}

/** The app's reply: `{"Ok":{"balance":B}}` or `{"Insufficient":{"balance":B}}`. */
sealed interface LedgerReply {
    data class Ok(val balance: Long) : LedgerReply

    data class Insufficient(val balance: Long) : LedgerReply

    fun toJson(): JsonObject = when (this) {
        is Ok -> jsonObj("Ok" to jsonObj("balance" to jsonLong(balance)))
        is Insufficient -> jsonObj("Insufficient" to jsonObj("balance" to jsonLong(balance)))
    }
}

/** A history entry an action recorded, drained into the reply's events. */
class LedgerEvent(val name: String, val data: JsonValue)

/** How long the buggy deposit holds the balance it read before writing it back. */
private const val RACE_DELAY_MS: Long = 10

/**
 * The ledger app: a balance, an audit log and the events each action records.
 *
 * A deposit adds to both and emits `deposited`; a withdrawal is allowed only when the balance
 * covers it, subtracts from both and emits `withdrew`; a withdrawal above the balance is refused
 * with the balance unchanged. [bug] plants one of the bugs the tear test turns on by name.
 *
 * A round runs one thread per action behind a latch, so two deposits really overlap — which is
 * what makes the race bug's lost update visible.
 */
class Ledger(private val bug: Bug) : TearHostApp {
    private val lock = ReentrantLock()
    private var balance = 0L
    private val audit = ArrayList<Long>()
    private val pendingEvents = ArrayList<LedgerEvent>()

    init {
        chatty("open bug=${bug.wire ?: "none"}")
    }

    fun currentBalance(): Long = lock.withLock { balance }

    fun auditTotal(): Long = lock.withLock { audit.sum() }

    /** The snapshot at quiet: `{"balance":B,"auditTotal":A}`. */
    fun snapshot(): JsonObject = lock.withLock {
        jsonObj("balance" to jsonLong(balance), "auditTotal" to jsonLong(audit.sum()))
    }

    /** The events recorded since the last call. */
    fun takeEvents(): List<LedgerEvent> = lock.withLock {
        val events = pendingEvents.toList()
        pendingEvents.clear()
        events
    }

    override fun act(action: JsonValue): JsonValue {
        val parsed = LedgerAction.parse(action)
        chatty("act ${parsed.label()}")
        return apply(parsed).toJson()
    }

    override fun round(actions: List<JsonValue>): List<JsonValue> {
        if (actions.size <= 1) return actions.map { act(it) }
        val start = CountDownLatch(1)
        val done = CountDownLatch(actions.size)
        val replies = arrayOfNulls<JsonValue>(actions.size)
        val failures = arrayOfNulls<Throwable>(actions.size)
        actions.forEachIndexed { index, action ->
            val thread = Thread({
                try {
                    start.await()
                    replies[index] = act(action)
                } catch (failure: Throwable) {
                    failures[index] = failure
                } finally {
                    done.countDown()
                }
            }, "ledger-round-$index")
            thread.isDaemon = true
            thread.start()
        }
        start.countDown()
        done.await()
        failures.forEach { failure -> if (failure != null) throw failure }
        return replies.map { reply ->
            reply ?: throw HostError(HostErrorKind.DEFECT, "the round left an action without a reply")
        }
    }

    override fun observe(): JsonValue = snapshot()

    private fun apply(action: LedgerAction): LedgerReply = when (action) {
        is LedgerAction.Deposit -> deposit(action.n)
        is LedgerAction.Withdraw -> withdraw(action.n)
    }

    private fun deposit(n: Int): LedgerReply {
        val delta = n.toLong()
        if (bug == Bug.Race) {
            val read = lock.withLock { balance }
            Thread.sleep(RACE_DELAY_MS)
            val updated = lock.withLock {
                balance = read + delta
                audit.add(delta)
                pendingEvents.add(LedgerEvent("deposited", jsonObj("n" to jsonLong(delta))))
                balance
            }
            return LedgerReply.Ok(updated)
        }
        val updated = lock.withLock {
            balance += delta
            audit.add(delta)
            pendingEvents.add(LedgerEvent("deposited", jsonObj("n" to jsonLong(delta))))
            balance
        }
        return LedgerReply.Ok(updated)
    }

    private fun withdraw(n: Int): LedgerReply = lock.withLock {
        val delta = n.toLong()
        val allowed = if (bug == Bug.Withdraw) delta < balance else delta <= balance
        if (!allowed) return@withLock LedgerReply.Insufficient(balance)
        balance -= delta
        if (!(bug == Bug.Audit && n > 40)) {
            audit.add(-delta)
        }
        pendingEvents.add(LedgerEvent("withdrew", jsonObj("n" to jsonLong(delta))))
        if (bug == Bug.Event && balance == 0L) {
            pendingEvents.add(LedgerEvent("overdrawn", JsonObject.EMPTY))
        }
        LedgerReply.Ok(balance)
    }

    private fun chatty(line: String) {
        if (System.getenv("LEDGER_CHATTY") != "1") return
        System.out.println("ledger: $line")
        System.out.flush()
    }
}
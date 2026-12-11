package dev.tear.examples.ledger

import dev.tear.host.json.JsonArray
import dev.tear.host.json.JsonBool
import dev.tear.host.json.JsonNull
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonParser
import dev.tear.host.json.JsonString
import dev.tear.host.json.JsonValue
import dev.tear.host.json.JsonWriter
import dev.tear.host.json.asLong
import dev.tear.host.json.jsonArr
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonLong
import dev.tear.host.json.jsonObj
import dev.tear.host.json.jsonStr
import dev.tear.host.serveTestsOn
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.util.ArrayDeque

/**
 * Drives [LedgerTest] through [serveTestsOn] with the raw v4 frames tear sends: describe, open,
 * act, reply, check and close. No tear binary, no Gradle task, just the protocol.
 */
class LedgerHostTest {
    @Test
    fun describeListsTheKotlinTest() {
        val frames = Frames()
        val describe = frames.describe()
        val replies = serve(frames)
        val info = testInfo(replies, describe)
        assertEquals("ledger-kotlin", info.text("id"))
        assertEquals(
            "a ledger app, deposited and withdrawn in concurrent rounds",
            info.text("description"),
        )
        assertEquals(10L, info.number("maxSteps"))
        assertEquals("race", info.text("bug"))
        assertEquals(2L, info.number("concurrency"))
        assertEquals(listOf("ledger"), info.strings("hosts"))
    }

    @Test
    fun theFixedAppTakesDepositsAndWithdrawals() {
        val frames = Frames()
        val open = frames.open(bug = null)
        val boot = frames.check()
        val deposit = frames.act(deposit(5))
        val deposited = frames.reply()
        val exact = frames.act(withdraw(5))
        frames.reply()
        val refusal = frames.act(withdraw(1))
        frames.reply()
        val check = frames.check()
        frames.close()
        val replies = serve(frames)

        assertOk(replies, open)
        assertOk(replies, boot)
        assertResult(replies, deposit, jsonObj("Ok" to jsonObj("balance" to jsonLong(5))))
        assertResult(replies, exact, jsonObj("Ok" to jsonObj("balance" to jsonLong(0))))
        assertResult(
            replies,
            refusal,
            jsonObj("Insufficient" to jsonObj("balance" to jsonLong(0))),
        )
        assertTrue("the fixed app is consistent: ${replies[check]}", replies.getValue(check).ok())
        assertEquals(
            listOf("deposited"),
            eventNames(replies.getValue(deposited)),
        )
    }

    @Test
    fun theWithdrawBugRefusesTheWholeBalance() {
        val frames = Frames()
        frames.open(bug = "withdraw")
        frames.act(deposit(1))
        frames.reply()
        frames.act(withdraw(1))
        val withdraw = frames.reply()
        val replies = serve(frames)
        assertFailure(
            replies,
            withdraw,
            name = "reply",
            kind = "assert",
            expected = jsonObj("Ok" to jsonObj("balance" to jsonLong(0))),
            observed = jsonObj("Insufficient" to jsonObj("balance" to jsonLong(1))),
        )
    }

    @Test
    fun theRaceBugLosesAConcurrentDeposit() {
        val frames = Frames()
        frames.open(bug = "race")
        frames.act(deposit(1), calls = 2)
        frames.act(deposit(1), calls = 2)
        frames.reply()
        frames.reply()
        val check = frames.check()
        val replies = serve(frames)
        assertFailure(
            replies,
            check,
            name = "balance-agrees",
            kind = "assert",
            expected = jsonLong(2),
            observed = jsonLong(1),
        )
    }

    @Test
    fun theAuditBugDropsALargeWithdrawalFromTheAuditLog() {
        val frames = Frames()
        frames.open(bug = "audit")
        frames.act(deposit(41))
        frames.reply()
        frames.act(withdraw(41))
        frames.reply()
        val check = frames.check()
        val replies = serve(frames)
        assertFailure(
            replies,
            check,
            name = "audit-agrees",
            kind = "assert",
            expected = jsonLong(0),
            observed = jsonLong(41),
        )
    }

    @Test
    fun theEventBugEmitsAnOverdrawnEvent() {
        val frames = Frames()
        frames.open(bug = "event")
        frames.act(deposit(1))
        frames.reply()
        frames.act(withdraw(1))
        val drained = frames.reply()
        val check = frames.check()
        val replies = serve(frames)
        assertEquals(
            listOf("withdrew", "overdrawn"),
            eventNames(replies.getValue(drained)),
        )
        assertFailure(replies, check, name = "no-overdrawn", kind = "assert")
    }

    @Test
    fun anInvalidActionIsADefect() {
        val frames = Frames()
        frames.open(bug = null)
        val invalid = frames.act(jsonObj("Deposit" to jsonObj("n" to jsonInt(0))))
        val replies = serve(frames)
        val reply = replies.getValue(invalid)
        assertFalse("the invalid action is refused: $reply", reply.ok())
        val error = reply["error"] as JsonObject
        assertEquals("defect", error.text("kind"))
        assertEquals("invalid action", error.text("message"))
        assertNull(error["failure"])
    }

    // MARK: - frames

    private fun deposit(n: Long): JsonObject = jsonObj("Deposit" to jsonObj("n" to jsonLong(n)))

    private fun withdraw(n: Long): JsonObject = jsonObj("Withdraw" to jsonObj("n" to jsonLong(n)))

    private fun serve(frames: Frames): Map<Long, JsonObject> {
        val queue = ArrayDeque(frames.lines)
        val written = ArrayList<String>()
        serveTestsOn(LedgerTest(), { queue.pollFirst() }, { line -> written.add(line) })
        return written.associate { line ->
            val reply = JsonParser.parse(line) as JsonObject
            reply.number("id")!! to reply
        }
    }

    private class Frames {
        private var nextId = 1L
        val lines = ArrayList<String>()

        fun describe(): Long = add("describe")

        fun open(bug: String?): Long = add(
            "open",
            mapOf(
                "test" to jsonStr("ledger-kotlin"),
                "seed" to jsonStr("7"),
                "nowNs" to jsonStr("1"),
                "nodes" to jsonArr(jsonStr("app")),
                "urls" to JsonObject.EMPTY,
                "dataDir" to jsonStr(""),
                "bug" to (bug?.let { jsonStr(it) } ?: JsonNull),
                "restart" to JsonBool(false),
            ),
        )

        fun act(action: JsonValue, calls: Int = 1): Long = add(
            "act",
            mapOf(
                "node" to jsonStr("app"),
                "nowNs" to jsonStr("1"),
                "action" to action,
                "schedules" to schedules(calls),
            ),
        )

        fun reply(): Long = add(
            "reply",
            mapOf("node" to jsonStr("app"), "nowNs" to jsonStr("1"), "calls" to JsonArray.EMPTY),
        )

        fun check(): Long = add("check", mapOf("nowNs" to jsonStr("1"), "calls" to JsonArray.EMPTY))

        fun close(): Long = add("close")

        private fun schedules(calls: Int): JsonObject =
            if (calls <= 1) {
                JsonObject.EMPTY
            } else {
                jsonObj(
                    "runtime" to jsonObj("replay" to JsonArray.EMPTY, "calls" to jsonInt(calls)),
                )
            }

        private fun add(op: String, fields: Map<String, JsonValue> = emptyMap()): Long {
            val id = nextId++
            val entries = LinkedHashMap<String, JsonValue>()
            entries["v"] = jsonInt(4)
            entries["id"] = jsonLong(id)
            entries["op"] = jsonStr(op)
            entries.putAll(fields)
            lines.add(JsonWriter.write(JsonObject(entries)))
            return id
        }
    }

    private fun testInfo(replies: Map<Long, JsonObject>, id: Long): JsonObject {
        val result = replies.getValue(id)["result"] as JsonObject
        return (result["tests"] as JsonArray).items.first() as JsonObject
    }

    private fun JsonObject.ok(): Boolean = (this["ok"] as? JsonBool)?.value == true

    private fun JsonObject.text(key: String): String? = (this[key] as? JsonString)?.value

    private fun JsonObject.number(key: String): Long? = this[key]?.asLong

    private fun JsonObject.strings(key: String): List<String> =
        (this[key] as? JsonArray)?.items?.map { (it as JsonString).value } ?: emptyList()

    private fun eventNames(reply: JsonObject): List<String> =
        (reply["events"] as? JsonArray)?.items?.mapNotNull { (it as? JsonObject)?.text("name") }
            ?: emptyList()

    private fun assertOk(replies: Map<Long, JsonObject>, id: Long) {
        val reply = replies.getValue(id)
        assertTrue("request $id is ok: $reply", reply.ok())
    }

    private fun assertResult(replies: Map<Long, JsonObject>, id: Long, expected: JsonValue) {
        val reply = replies.getValue(id)
        assertTrue("request $id is ok: $reply", reply.ok())
        assertEquals("request $id's result", expected, reply["result"])
    }

    private fun assertFailure(
        replies: Map<Long, JsonObject>,
        id: Long,
        name: String,
        kind: String,
        expected: JsonValue? = null,
        observed: JsonValue? = null,
    ) {
        val reply = replies.getValue(id)
        assertFalse("request $id failed: $reply", reply.ok())
        val error = reply["error"] as JsonObject
        assertEquals("request $id's kind", kind, error.text("kind"))
        val failure = error["failure"] as JsonObject
        assertEquals("request $id's failure name", name, failure.text("name"))
        if (expected != null) assertEquals("request $id's expected", expected, failure["expected"])
        if (observed != null) assertEquals("request $id's observed", observed, failure["observed"])
    }
}
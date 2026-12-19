package dev.tear.host

import dev.tear.host.json.JsonBool
import dev.tear.host.json.JsonLong
import dev.tear.host.json.JsonNull
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonParser
import dev.tear.host.json.JsonString
import dev.tear.host.json.JsonValue
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonLong
import dev.tear.host.json.jsonObj
import dev.tear.host.wire.TestInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The trial clock: a timer a host schedules on [HostCtx.clock] fires when a request's nowNs
 * moves past it, a turn drains the timers already due, and a step sees the clock at its own
 * nowNs.
 */
class ClockTest {

    /** An app whose one timer is due 1 ms after open, reported to tear like a real host's. */
    private class TimerApp(ctx: HostCtx) : TearHostApp {
        private val clock: HostClock = ctx.clock
        private var fired: Int = 0

        init {
            clock.schedule(1_000_000u) { fired += 1 }
        }

        override fun act(action: JsonValue): JsonValue = jsonInt(fired)

        override fun observe(): JsonValue =
            jsonObj("fired" to jsonInt(fired), "nowNs" to jsonLong(clock.nowNs.toLong()))

        override fun nextTimerNs(): ULong? = clock.nextTimerNs()
    }

    private class TimerTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "timer", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> =
            mapOf("client" to { ctx -> TimerApp(ctx) })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("wait" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }
    }

    /** An app that arms a timer due now when it is told to, the way a host follows up a step. */
    private class FollowUpApp(ctx: HostCtx) : TearHostApp {
        private val clock: HostClock = ctx.clock
        private var fired: Int = 0

        override fun act(action: JsonValue): JsonValue {
            if (action == jsonObj("arm" to jsonInt(1))) clock.schedule(0u) { fired += 1 }
            return jsonInt(fired)
        }

        override fun observe(): JsonValue = jsonObj("fired" to jsonInt(fired))

        override fun nextTimerNs(): ULong? = clock.nextTimerNs()
    }

    private class FollowUpTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "follow-up", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> =
            mapOf("client" to { ctx -> FollowUpApp(ctx) })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("arm" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }
    }

    /** An app that moves its own trial clock ahead, like a host whose clock runs slightly ahead. */
    private class AdvancingApp(ctx: HostCtx) : TearHostApp {
        private val clock: HostClock = ctx.clock

        override fun act(action: JsonValue): JsonValue {
            if (action == jsonObj("jump" to jsonInt(1))) {
                clock.advanceTo(clock.nowNs + 1_000_000_000u)
                clock.advanceTo(clock.nowNs + 1_000_000_000u)
            }
            return jsonLong(clock.nowNs.toLong())
        }

        override fun observe(): JsonValue = jsonObj("nowNs" to jsonLong(clock.nowNs.toLong()))
    }

    private class AdvancingTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "advancing", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { AdvancingApp(it) })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("wait" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }

        override fun check(w: World<Int>) {
            expect(w.nowNs.toLong(), "world-now").toEqual(jsonLong(w.clock.nowNs.toLong()))
        }
    }

    /** A test that reads the trial clock in its hooks: both must show the step's own nowNs. */
    private class StepClockTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "step-clock", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { TimerApp(it) })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("wait" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {
            expect(w.clock.nowNs.toLong(), "clock-now").toEqual(jsonLong(w.nowNs.toLong()))
        }

        override fun check(w: World<Int>) {
            expect(w.clock.nowNs.toLong(), "clock-now").toEqual(jsonLong(w.nowNs.toLong()))
        }
    }

    // ---- the scripted serve loop -------------------------------------------------------------

    private fun json(line: String): JsonObject = JsonParser.parse(line.trimEnd('\n')) as JsonObject

    private fun serve(tests: List<TearTest<*>>, vararg requests: String): List<JsonObject> {
        var index = 0
        val replies = ArrayList<String>()
        serveTestsOn(tests, { if (index < requests.size) requests[index++] else null }) { replies.add(it) }
        assertEquals(requests.size, replies.size)
        return replies.map { json(it) }
    }

    private fun open(id: Int, nowNs: Long = 0L): String =
        "{\"v\":4,\"id\":" + id + ",\"op\":\"open\",\"seed\":\"0\",\"nowNs\":\"" + nowNs + "\",\"nodes\":[\"client\"]," +
            "\"urls\":{},\"dataDir\":\"/tmp/clock\",\"bug\":null,\"restart\":false}"

    private fun act(id: Int, nowNs: Long, action: String = "{\"wait\":1}"): String =
        "{\"v\":4,\"id\":" + id + ",\"op\":\"act\",\"node\":\"client\",\"nowNs\":\"" + nowNs + "\",\"action\":" +
            action + ",\"schedules\":{}}"

    private fun turn(id: Int, nowNs: Long): String =
        "{\"v\":4,\"id\":" + id + ",\"op\":\"turn\",\"node\":\"client\",\"nowNs\":\"" + nowNs + "\",\"timers\":true,\"schedules\":{}}"

    private fun check(id: Int, nowNs: Long): String =
        "{\"v\":4,\"id\":" + id + ",\"op\":\"check\",\"nowNs\":\"" + nowNs + "\",\"calls\":[]}"

    private fun settle(id: Int, nowNs: Long): String =
        "{\"v\":4,\"id\":" + id + ",\"op\":\"settle\",\"node\":\"client\",\"nowNs\":\"" + nowNs + "\"}"

    private val close = "{\"v\":4,\"id\":99,\"op\":\"close\"}"

    private fun JsonObject.requireOk(what: String): JsonObject {
        assertTrue(what + " failed: " + this, (entries["ok"] as JsonBool).value)
        return this
    }

    @Test
    fun aTimerScheduledOnTheClockFiresWhenNowNsMovesPastIt() {
        val replies = serve(
            listOf(TimerTest()),
            open(1),
            act(2, 0L),
            act(3, 2_000_000L),
            check(4, 2_000_000L),
            close,
        )
        replies.forEachIndexed { index, reply -> reply.requireOk("reply " + (index + 1)) }

        assertEquals("the timer hasn't come due yet", JsonLong(0), replies[1].entries["result"])
        assertEquals("its due time is reported", JsonString("1000000"), replies[1].entries["nextTimerNs"])
        assertEquals("the timer ran once nowNs passed it", JsonLong(1), replies[2].entries["result"])
        assertEquals("nothing is left pending", JsonNull, replies[2].entries["nextTimerNs"])
        assertEquals("the clock is at the step's nowNs", JsonString("2000000"), replies[2].entries["nowNs"])
    }

    @Test
    fun aTurnDrainsTheTimersAlreadyDue() {
        val replies = serve(
            listOf(FollowUpTest()),
            open(1),
            act(2, 0L, "{\"arm\":1}"),
            turn(3, 0L),
            settle(4, 0L),
            close,
        )
        replies.forEachIndexed { index, reply -> reply.requireOk("reply " + (index + 1)) }

        assertEquals("the timer is armed for now", JsonString("0"), replies[1].entries["nextTimerNs"])
        val state = replies[3].entries["result"] as JsonObject
        assertEquals("the turn ran the timer due now", JsonLong(1), state.entries["fired"])
    }

    @Test
    fun aStepSeesTheClockAtItsOwnNowNs() {
        val replies = serve(
            listOf(StepClockTest()),
            open(1),
            act(2, 0L),
            act(3, 5_000_000_000L),
            check(4, 5_000_000_000L),
            close,
        )
        replies.forEachIndexed { index, reply -> reply.requireOk("reply " + (index + 1)) }
        assertEquals("the step ran at its own nowNs", JsonString("5000000000"), replies[2].entries["nowNs"])
    }

    @Test
    fun repliesAndLaterStepsFollowAClockThatMovedAheadOfTheRequest() {
        val replies = serve(
            listOf(AdvancingTest()),
            open(1),
            act(2, 0L, "{\"jump\":1}"),
            act(3, 0L),
            check(4, 0L),
            close,
        )
        replies.forEachIndexed { index, reply -> reply.requireOk("reply " + (index + 1)) }
        assertEquals("the app advanced cumulatively", JsonLong(2_000_000_000L), replies[1].entries["result"])
        assertEquals("the reply reports the trial clock", JsonString("2000000000"), replies[1].entries["nowNs"])
        assertEquals("the next reply still reports the trial clock", JsonString("2000000000"), replies[2].entries["nowNs"])
        assertEquals("a later check reports the trial clock", JsonString("2000000000"), replies[3].entries["nowNs"])
    }
}

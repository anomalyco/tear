package dev.tear.host

import dev.tear.host.json.JsonArray
import dev.tear.host.json.JsonNull
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonParser
import dev.tear.host.json.JsonString
import dev.tear.host.json.JsonValue
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonObj
import dev.tear.host.json.jsonStr
import dev.tear.host.schedule.Schedule
import dev.tear.host.schedule.ScheduleKind
import dev.tear.host.schedule.StepScheduler
import dev.tear.host.schedule.Task
import dev.tear.host.wire.CoverRequirement
import dev.tear.host.wire.TestInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.StandardProtocolFamily
import java.net.UnixDomainSocketAddress
import java.nio.ByteBuffer
import java.nio.channels.ServerSocketChannel
import java.nio.channels.SocketChannel
import java.util.concurrent.CountDownLatch
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * The host end to end over the in-memory serve loop and over real loopback sockets: describe,
 * open, act, check, close; a test's own bug caught as an assertion failure with its FailureWire;
 * a host that does work while it is being observed; and the hello, warm-connection reuse and
 * clean return that an embedded Android or Robolectric host depends on.
 */
class ServeAndTransportTest {

    // ---- a counter test, its planted bug, and a host that will not sit still -----------------

    private class CounterApp : TearHostApp {
        var count = 0
        override fun act(action: JsonValue): JsonValue {
            count += 1
            return jsonInt(count)
        }

        override fun observe(): JsonValue = jsonInt(count)
    }

    private class CounterTest(private val bug: String? = null) : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "counter", hosts = listOf("client"), maxSteps = 3, bug = bug)

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {
            // The planted bug: a step that counts twice.
            w.state += if (bug == null) 1 else 2
        }

        override fun check(w: World<Int>) {
            // At boot the counter is zero and there is nothing to assert yet; after a step it
            // must have counted exactly once.
            if (w.state > 0) expect(jsonInt(w.state), "count").toEqual(jsonInt(1))
        }

        override fun encodeState(state: Int): JsonValue? = jsonObj("count" to jsonInt(state))
    }

    /** A test that asserts the step choices opened survives a check for the act that follows. */
    private class StepAfterCheckTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "step-after-check", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {
            // Rust's serve loop leaves step_open alone in check, so this act belongs to the step
            // choices began; it must not become a new step.
            expect(w.step, "step-after-check").toEqual(jsonInt(1))
            w.send("client", action)
        }
    }

    /** A test that records each reply's send id, to check they stay unique across steps. */
    private class SendIdTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "send-ids", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonInt(1)))

        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }

        override fun reply(w: World<Int>, sent: Sent, reply: JsonValue) {
            w.emit("sent", jsonObj("id" to jsonStr(sent.id)))
        }
    }

    /** An app whose snapshot changes on every read: observing it must be caught as work. */
    private class RestlessApp : TearHostApp {
        private var reads = 0
        override fun act(action: JsonValue): JsonValue = jsonInt(0)
        override fun observe(): JsonValue = jsonInt(++reads)
    }

    private class RestlessTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "restless", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> RestlessApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(dev.tear.host.json.JsonNull))
        override fun act(w: World<Int>, action: JsonValue) {}
    }

    /** A host whose scheduler picks tasks in act and turn, so a step's continuation is visible. */
    private class ScheduledTurnApp : TearHostApp {
        private val sched = StepScheduler()
        private var settleTasks: List<String> = emptyList()

        override fun scheduler(): StepScheduler = sched

        override fun act(action: JsonValue): JsonValue {
            val mode = (action as JsonString).value
            val (actTasks, settle) = when (mode) {
                "replay" -> listOf("1", "2") to listOf("1", "3")
                "pct" -> listOf("1", "2", "3") to listOf("2", "3")
                "fresh" -> listOf("1", "3") to listOf("1", "2")
                else -> listOf("1", "2") to listOf("1", "2")
            }
            settleTasks = settle
            return jsonStr(pick(actTasks))
        }

        override fun settle() {
            if (settleTasks.isNotEmpty()) pick(settleTasks)
        }

        private fun pick(ids: List<String>): String {
            val tasks = ids.map { Task(id = it) }
            return tasks[sched.pick(tasks)].id
        }
    }

    private class ScheduledTurnTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "scheduled-turn", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> ScheduledTurnApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = emptyList()
        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }
    }

    /** An app whose act demotes "1" and arms a timer that picks before the turn settles. */
    private class TimerContinuationApp(
        private val clock: HostClock,
        private val timerPicks: MutableList<String>,
    ) : TearHostApp {
        private val sched = StepScheduler()

        override fun scheduler(): StepScheduler = sched

        override fun act(action: JsonValue): JsonValue {
            val chosen = pick(listOf("1", "2"))
            clock.schedule(0uL) {
                timerPicks.add(pick(listOf("1", "3")))
            }
            return jsonStr(chosen)
        }

        private fun pick(ids: List<String>): String {
            val tasks = ids.map { Task(id = it) }
            return tasks[sched.pick(tasks)].id
        }
    }

    private class TimerContinuationTest(
        private val timerPicks: MutableList<String>,
    ) : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "timer-continuation", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> =
            mapOf("client" to { ctx -> TimerContinuationApp(ctx.clock, timerPicks) })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = emptyList()
        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }
    }

    /**
     * An app whose snapshot throws: observing it must fail the request, not be skipped. It notes
     * each close it is given, so the test can tell the app was closed when the open failed.
     */
    private class BrokenObserveApp(private val closes: MutableList<String>) : TearHostApp {
        override fun act(action: JsonValue): JsonValue = jsonInt(0)
        override fun observe(): JsonValue = throw IllegalStateException("the snapshot won't encode")
        override fun close() {
            closes.add("client")
        }
    }

    private class BrokenObserveTest(private val closes: MutableList<String>) : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "broken-observe", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> BrokenObserveApp(closes) })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(dev.tear.host.json.JsonNull))
        override fun act(w: World<Int>, action: JsonValue) {}
    }

    /** A test whose state won't encode once it has stepped: every later reply must fail. */
    private class BrokenStateTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "broken-state", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))
        override fun act(w: World<Int>, action: JsonValue) {
            w.state += 1
        }

        override fun encodeState(state: Int): JsonValue? {
            if (state > 0) throw IllegalStateException("the state won't encode")
            return jsonObj("count" to jsonInt(state))
        }
    }

    /** A concurrent test whose host counts acts, to tell whether a buffered act ran. */
    private class PartialApp(private val closes: MutableList<String>) : TearHostApp {
        private var count = 0
        override fun act(action: JsonValue): JsonValue {
            count += 1
            return jsonInt(count)
        }

        override fun observe(): JsonValue = jsonObj("count" to jsonInt(count))
        override fun close() {
            closes.add("client")
        }
    }

    private class PartialTest(private val closes: MutableList<String>) : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "partial", hosts = listOf("client"), concurrency = 2)
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> PartialApp(closes) })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = emptyList()
        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }
    }

    /** A concurrent test whose host counts acts, for command-order defects. */
    private class OrderApp : TearHostApp {
        private var count = 0
        override fun act(action: JsonValue): JsonValue {
            count += 1
            return jsonInt(count)
        }

        override fun observe(): JsonValue = jsonObj("count" to jsonInt(count))
    }

    private class OrderTest : TearTest<Int> {
        override fun info(): TestInfo =
            TestInfo(id = "order", services = listOf("llm"), hosts = listOf("client"), concurrency = 2)
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> OrderApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = emptyList()
        override fun act(w: World<Int>, action: JsonValue) {
            val map = action as? JsonObject ?: run {
                w.send("client", action)
                return
            }
            val kind = (map.entries["kind"] as? JsonString)?.value
            when {
                map.entries.containsKey("llm") -> {
                    val llm = map.entries["llm"] as JsonObject
                    val call = (llm.entries["call"] as JsonString).value
                    w.replyService("llm", call, llm.entries["part"] ?: JsonNull)
                }
                map.entries.containsKey("env") -> w.env.advance(10)
                kind == "service-then-send" -> {
                    w.replyService("llm", "llm#1", jsonObj("kind" to jsonStr("end")))
                    w.send("client", jsonObj("tag" to jsonInt(1)))
                }
                kind == "env-then-send" -> {
                    w.env.advance(10)
                    w.send("client", jsonObj("tag" to jsonInt(1)))
                }
                kind == "send-then-service" -> {
                    w.send("client", jsonObj("tag" to jsonInt(1)))
                    w.replyService("llm", "llm#1", jsonObj("kind" to jsonStr("end")))
                }
                else -> w.send("client", action)
            }
        }
    }

    /** A test that collects labels at boot and on each check, including a repeated tag. */
    private class CollectingTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "collecting", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {
            w.state += 1
        }

        override fun check(w: World<Int>) {
            if (w.state == 0) {
                w.collect("boot-label")
                w.collect("boot-phase", "phase")
            } else {
                w.collect("rewrite-interrupted")
                w.collect("rewrite-interrupted")
                w.collect("phase-b", "phase")
                w.collect("rewrite-interrupted")
            }
        }

        override fun encodeState(state: Int): JsonValue? = jsonObj("count" to jsonInt(state))
    }

    /** A test whose check body is chosen by the test, for invalid collects and the label cap. */
    private class CollectCheckTest(private val body: (World<Int>) -> Unit) : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "collect-check", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {}

        override fun check(w: World<Int>) {
            body(w)
        }
    }

    /** A test that calls collect from one hook outside check. */
    private class CollectOutsideTest(private val hook: String) : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "collect-outside-" + hook, hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> {
            if (hook == "choices") w.collect("bad")
            return listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))
        }

        override fun act(w: World<Int>, action: JsonValue) {
            if (hook == "act") w.collect("bad")
            if (hook == "reply") w.send("client", action)
        }

        override fun reply(w: World<Int>, sent: Sent, reply: JsonValue) {
            if (hook == "reply") w.collect("bad")
        }
    }

    /**
     * A test whose hook can fail through the recorder: a send in choices, check or reply, or a
     * bad send in act. The poison fires once, so later requests can prove it was cleared.
     */
    private class RecorderLeakTest(private val poison: String) : TearTest<Int> {
        private var armed: Boolean = true

        override fun info(): TestInfo = TestInfo(id = "recorder-" + poison, hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> {
            if (poison == "choices" && armed) {
                armed = false
                w.send("missing", jsonInt(1))
            }
            return listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))
        }

        override fun act(w: World<Int>, action: JsonValue) {
            val kind = ((action as? JsonObject)?.entries?.get("kind") as? JsonString)?.value
            if (kind == "bump") {
                w.state += 1
                return
            }
            if ((poison == "act" || poison == "act-throw") && armed && kind == "bad") {
                armed = false
                w.send("missing", jsonInt(1))
                if (poison == "act-throw") throw TestFailure.assertion("boom", "boom")
                return
            }
            w.send("client", action)
        }

        override fun reply(w: World<Int>, sent: Sent, reply: JsonValue) {
            if (poison == "reply" && armed) {
                armed = false
                w.send("missing", jsonInt(1))
            }
        }

        override fun check(w: World<Int>) {
            if (poison == "check" && armed && w.state > 0) {
                armed = false
                w.send("missing", jsonInt(1))
            }
        }
    }

    /** A test carrying a cover declaration the host should refuse. */
    private class CoverTest(private val cover: List<CoverRequirement>) : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "cover-invalid", hosts = listOf("client"), cover = cover)

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = emptyList()

        override fun act(w: World<Int>, action: JsonValue) {}
    }

    // ---- a scripted peer on the other end of serveTestsOn ------------------------------------

    private class Peer(private val tests: List<TearTest<*>>) {
        private object Eof
        private val inbound = LinkedBlockingQueue<Any>()
        private val outbound = LinkedBlockingQueue<String>()
        val thread = Thread({
            serveTestsOn(tests, { inbound.take().let { if (it === Eof) null else it as String } }, { outbound.put(it) })
        }, "w08-serve")

        init {
            thread.isDaemon = true
            thread.start()
        }

        fun send(line: String) {
            inbound.put(line.trimEnd('\n') + "\n")
        }

        fun endInput() {
            inbound.put(Eof)
        }

        fun next(timeoutMs: Long = 5000): String {
            return outbound.poll(timeoutMs, TimeUnit.MILLISECONDS)
                ?: throw AssertionError("no reply within " + timeoutMs + "ms")
        }

        fun tryNext(): String? = outbound.poll()

        fun awaitExit(timeoutMs: Long = 5000) {
            thread.join(timeoutMs)
            assertFalse("the serve loop returned after tear closed", thread.isAlive)
        }
    }

    private fun json(line: String): JsonObject = JsonParser.parse(line.trimEnd('\n')) as JsonObject

    private fun JsonObject.bool(key: String): Boolean = (entries[key] as dev.tear.host.json.JsonBool).value

    private fun described(peer: Peer): JsonObject {
        peer.send("""{"v":4,"id":1,"op":"describe"}""")
        val reply = json(peer.next())
        assertTrue(reply.bool("ok"))
        return reply
    }

    private fun open(peer: Peer, id: Int, bug: String? = null) {
        val bugWire = if (bug == null) "null" else "\"" + bug + "\""
        peer.send(
            "{\"v\":4,\"id\":" + id + ",\"op\":\"open\",\"seed\":\"0\",\"nowNs\":\"0\",\"nodes\":[\"client\"]," +
                "\"urls\":{},\"dataDir\":\"/tmp/w08\",\"bug\":" + bugWire + ",\"restart\":false}",
        )
        val reply = json(peer.next())
        assertTrue("open failed: " + reply, reply.bool("ok"))
    }

    private fun close(peer: Peer, id: Int) {
        peer.send("{\"v\":4,\"id\":" + id + ",\"op\":\"close\"}")
        val reply = json(peer.next())
        assertTrue("close failed: " + reply, reply.bool("ok"))
    }

    private fun sendOpen(peer: Peer, id: Int): JsonObject {
        peer.send(
            "{\"v\":4,\"id\":" + id + ",\"op\":\"open\",\"seed\":\"0\",\"nowNs\":\"0\",\"nodes\":[\"client\"]," +
                "\"urls\":{},\"dataDir\":\"/tmp/w08\",\"bug\":null,\"restart\":false}",
        )
        return json(peer.next())
    }

    private fun assertDefect(reply: JsonObject, message: String) {
        assertFalse("expected a failure: " + reply, reply.bool("ok"))
        val error = reply.entries["error"] as JsonObject
        assertEquals("defect", (error.entries["kind"] as JsonString).value)
        assertEquals(message, (error.entries["message"] as JsonString).value)
    }

    // ---- the in-memory loop ------------------------------------------------------------------

    @Test
    fun describeOpenActCheckCloseOverTheServeLoop() {
        val peer = Peer(listOf(CounterTest()))
        val described = described(peer)
        val tests = (described.entries["result"] as JsonObject).entries["tests"] as dev.tear.host.json.JsonArray
        val first = tests.items[0] as JsonObject
        assertEquals("counter", (first.entries["id"] as dev.tear.host.json.JsonString).value)
        assertEquals(listOf("client"), (first.entries["hosts"] as dev.tear.host.json.JsonArray).items.map {
            (it as dev.tear.host.json.JsonString).value
        })

        open(peer, id = 2)
        peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        assertTrue(json(peer.next()).bool("ok"))

        peer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertTrue("the clean counter passes: " + checked, checked.bool("ok"))
        assertEquals(jsonInt(1), (checked.entries["state"] as JsonObject).entries["count"])

        close(peer, id = 5)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun anActAfterChoicesAndCheckKeepsItsStep() {
        val peer = Peer(listOf(StepAfterCheckTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertTrue("choices failed: " + chosen, chosen.bool("ok"))

        peer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertTrue("the check failed: " + checked, checked.bool("ok"))

        peer.send("""{"v":4,"id":5,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val acted = json(peer.next())
        assertTrue("the act after check opened a new step: " + acted, acted.bool("ok"))

        close(peer, id = 6)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun aReplaysTurnThroughServeKeepsTheActsDemotionsAndANewStepResetsThem() {
        val peer = Peer(listOf(ScheduledTurnTest()))
        described(peer)
        open(peer, id = 2)
        peer.send(
            """{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":"replay",""" +
                """"schedules":{"runtime":{"replay":[{"at":0,"pick":1}]}}}""",
        )
        val acted = json(peer.next())
        assertTrue("act failed: " + acted, acted.bool("ok"))
        assertEquals(jsonStr("2"), acted.entries["result"])

        peer.send(
            """{"v":4,"id":4,"op":"turn","node":"client","nowNs":"0","timers":true,""" +
                """"schedules":{"runtime":{"replay":[]}}}""",
        )
        val turned = json(peer.next())
        assertTrue("turn failed: " + turned, turned.bool("ok"))
        val runtime = (turned.entries["decisions"] as JsonObject).entries["runtime"] as JsonObject
        val decisions = (runtime.entries["decisions"] as dev.tear.host.json.JsonArray).items
        assertEquals(1, decisions.size)
        val decision = decisions[0] as JsonObject
        assertEquals(jsonInt(0), decision.entries["pick"])
        assertEquals(
            listOf("3", "1"),
            (decision.entries["runnable"] as dev.tear.host.json.JsonArray).items.map {
                (it as JsonString).value
            },
        )

        peer.send(
            """{"v":4,"id":5,"op":"act","node":"client","nowNs":"0","action":"fresh",""" +
                """"schedules":{"runtime":{"replay":[]}}}""",
        )
        val fresh = json(peer.next())
        assertTrue("fresh act failed: " + fresh, fresh.bool("ok"))
        assertEquals("a new step resets the demotions", jsonStr("1"), fresh.entries["result"])

        close(peer, id = 6)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun pctContinuationThroughServeKeepsTheActsChangePointsAndANewStepResetsThem() {
        val peer = Peer(listOf(ScheduledTurnTest()))
        described(peer)
        open(peer, id = 2)
        val actSchedule = """{"runtime":{"strategy":"pct","seed":"6","depth":2,"points":2}}"""
        peer.send(
            """{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":"pct",""" +
                """"schedules":$actSchedule}""",
        )
        val acted = json(peer.next())
        assertTrue("act failed: " + acted, acted.bool("ok"))
        assertEquals(jsonStr("3"), acted.entries["result"])

        peer.send(
            """{"v":4,"id":4,"op":"turn","node":"client","nowNs":"0","timers":true,""" +
                """"schedules":{"runtime":{"strategy":"pct","seed":"6","depth":2,"points":8}}}""",
        )
        val turned = json(peer.next())
        assertTrue("turn failed: " + turned, turned.bool("ok"))
        val runtime = (turned.entries["decisions"] as JsonObject).entries["runtime"] as JsonObject
        val decisions = (runtime.entries["decisions"] as dev.tear.host.json.JsonArray).items
        assertEquals(1, decisions.size)
        val decision = decisions[0] as JsonObject
        assertEquals(
            "point 1 is not the act's change point",
            jsonInt(0),
            decision.entries["pick"],
        )
        assertEquals(
            listOf("2", "3"),
            (decision.entries["runnable"] as dev.tear.host.json.JsonArray).items.map {
                (it as JsonString).value
            },
        )

        peer.send(
            """{"v":4,"id":5,"op":"act","node":"client","nowNs":"0","action":"pct",""" +
                """"schedules":$actSchedule}""",
        )
        val fresh = json(peer.next())
        assertTrue("fresh act failed: " + fresh, fresh.bool("ok"))
        assertEquals("a new step draws change point 0 again", jsonStr("3"), fresh.entries["result"])

        close(peer, id = 6)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun aTurnRunsItsDueTimersAsAContinuationOfTheActsSchedule() {
        val timerPicks = ArrayList<String>()
        val peer = Peer(listOf(TimerContinuationTest(timerPicks)))
        described(peer)
        open(peer, id = 2)
        peer.send(
            """{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":"tick",""" +
                """"schedules":{"runtime":{"replay":[{"at":0,"pick":1}]}}}""",
        )
        val acted = json(peer.next())
        assertTrue("act failed: " + acted, acted.bool("ok"))
        assertEquals("the act demotes \"1\"", jsonStr("2"), acted.entries["result"])

        peer.send(
            """{"v":4,"id":4,"op":"turn","node":"client","nowNs":"0","timers":true,""" +
                """"schedules":{"runtime":{"replay":[]}}}""",
        )
        val turned = json(peer.next())
        assertTrue("turn failed: " + turned, turned.bool("ok"))
        val runtime = (turned.entries["decisions"] as JsonObject).entries["runtime"] as JsonObject
        val decisions = (runtime.entries["decisions"] as dev.tear.host.json.JsonArray).items
        assertEquals("the timer's pick is part of the turn's continuation", 1, decisions.size)
        assertEquals("the timer honors the act's demotion", listOf("3"), timerPicks)

        close(peer, id = 5)
        peer.endInput()
        peer.awaitExit()
    }

    private fun partialAct(id: Int) =
        "{\"v\":4,\"id\":" + id + ",\"op\":\"act\",\"node\":\"client\",\"nowNs\":\"0\",\"action\":{\"tag\":1}," +
            "\"schedules\":{\"runtime\":{\"replay\":[],\"calls\":2}}}"

    @Test
    fun largeRoundSizesNeedConcurrencySupport() {
        assertLargeRoundsRefused(CounterTest(), { "host doesn't support concurrent rounds" }) { reply ->
            assertEquals(jsonInt(1), (reply.entries["state"] as JsonObject).entries["count"])
        }
    }

    @Test
    fun largeRoundSizesExceedTheConcurrencyLimit() {
        assertLargeRoundsRefused(PartialTest(ArrayList()), { calls ->
            "a round of $calls acts exceeds test \"partial\"'s concurrency: 2"
        }) { reply ->
            assertEquals(jsonInt(1), reply.entries["result"])
        }
    }

    private fun assertLargeRoundsRefused(
        test: TearTest<*>,
        message: (Long) -> String,
        checkNextAct: (JsonObject) -> Unit,
    ) {
        val peer = Peer(listOf(test))
        try {
            described(peer)
            open(peer, id = 2)
            for ((index, calls) in listOf(2_147_483_648L, 4_294_967_295L).withIndex()) {
                val id = index + 3
                peer.send(
                    """{"v":4,"id":$id,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{"runtime":{"replay":[],"calls":$calls}}}""",
                )
                val reply = json(peer.next())
                assertEquals(jsonInt(id), reply.entries["id"])
                assertFalse("calls=$calls: $reply", reply.bool("ok"))
                val error = reply.entries["error"] as JsonObject
                assertEquals(jsonStr("protocol"), error.entries["kind"])
                assertEquals(jsonStr(message(calls)), error.entries["message"])
            }
            peer.send(actFrame(5, """{"inc":1}"""))
            val reply = json(peer.next())
            assertTrue("the next act failed: $reply", reply.bool("ok"))
            checkNextAct(reply)
            close(peer, id = 6)
        } finally {
            peer.endInput()
            peer.awaitExit()
        }
    }

    @Test
    fun aPartialRoundBeforeSettleIsRejectedWithoutRunningItsActs() {
        val peer = Peer(listOf(PartialTest(ArrayList())))
        described(peer)
        open(peer, id = 2)
        peer.send(partialAct(3))
        peer.send("""{"v":4,"id":4,"op":"settle","node":"client","nowNs":"0"}""")

        val failed = json(peer.next())
        assertEquals(4L, (failed.entries["id"] as dev.tear.host.json.JsonLong).value)
        assertFalse(failed.bool("ok"))
        val error = failed.entries["error"] as JsonObject
        assertEquals("protocol", (error.entries["kind"] as dev.tear.host.json.JsonString).value)
        assertEquals(
            "a round of 2 acts got only 1 before settle",
            (error.entries["message"] as dev.tear.host.json.JsonString).value,
        )

        peer.send("""{"v":4,"id":5,"op":"settle","node":"client","nowNs":"0"}""")
        val settled = json(peer.next())
        assertEquals(5L, (settled.entries["id"] as dev.tear.host.json.JsonLong).value)
        val result = settled.entries["result"] as JsonObject
        assertEquals(jsonInt(0), result.entries["count"])
        close(peer, id = 6)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun aPartialRoundBeforeCloseIsRejectedAndClosesTheTrial() {
        val closes = ArrayList<String>()
        val peer = Peer(listOf(PartialTest(closes)))
        described(peer)
        open(peer, id = 2)
        peer.send(partialAct(3))
        peer.send("""{"v":4,"id":4,"op":"close"}""")

        val failed = json(peer.next())
        assertEquals(4L, (failed.entries["id"] as dev.tear.host.json.JsonLong).value)
        assertFalse(failed.bool("ok"))
        val error = failed.entries["error"] as JsonObject
        assertEquals("protocol", (error.entries["kind"] as dev.tear.host.json.JsonString).value)
        assertEquals(
            "a round of 2 acts got only 1 before close",
            (error.entries["message"] as dev.tear.host.json.JsonString).value,
        )
        peer.endInput()
        peer.awaitExit()
        assertEquals(listOf("client"), closes)
    }

    @Test
    fun aPartialRoundAtEofIsDroppedWithoutRunningItsActs() {
        val peer = Peer(listOf(PartialTest(ArrayList())))
        described(peer)
        open(peer, id = 2)
        peer.send(partialAct(3))
        peer.endInput()
        peer.awaitExit()
        assertNull("a partial round at EOF is not run", peer.tryNext())
    }

    private fun actFrame(id: Int, action: String, calls: Int = 1): String {
        val schedules = if (calls > 1) "{\"runtime\":{\"replay\":[],\"calls\":" + calls + "}}" else "{}"
        return "{\"v\":4,\"id\":" + id + ",\"op\":\"act\",\"node\":\"client\",\"nowNs\":\"0\"," +
            "\"action\":" + action + ",\"schedules\":" + schedules + "}"
    }

    @Test
    fun aLocalActRefusesSendingAfterAServiceReplyOrEnvChange() {
        val peer = Peer(listOf(OrderTest()))
        described(peer)
        open(peer, id = 2)

        peer.send(actFrame(3, """{"kind":"service-then-send"}"""))
        val failedService = json(peer.next())
        assertEquals(3L, (failedService.entries["id"] as dev.tear.host.json.JsonLong).value)
        assertFalse(failedService.bool("ok"))
        val serviceError = failedService.entries["error"] as JsonObject
        assertEquals("defect", (serviceError.entries["kind"] as JsonString).value)
        assertEquals(
            "act: a local-host step can't send to a host after replying to a service; send first, or split the action in two",
            (serviceError.entries["message"] as JsonString).value,
        )

        peer.send(actFrame(4, """{"kind":"env-then-send"}"""))
        val failedEnv = json(peer.next())
        assertEquals(4L, (failedEnv.entries["id"] as dev.tear.host.json.JsonLong).value)
        assertFalse(failedEnv.bool("ok"))
        val envError = failedEnv.entries["error"] as JsonObject
        assertEquals("defect", (envError.entries["kind"] as JsonString).value)
        assertEquals(
            "act: a local-host step can't send to a host after an environment change; send first, or split the action in two",
            (envError.entries["message"] as JsonString).value,
        )

        peer.send(actFrame(5, """{"kind":"send-then-service"}"""))
        val allowed = json(peer.next())
        assertEquals(5L, (allowed.entries["id"] as dev.tear.host.json.JsonLong).value)
        assertTrue(allowed.bool("ok"))
        val commands = allowed.entries["commands"] as dev.tear.host.json.JsonArray
        assertEquals(1, commands.items.size)
        val reply = (commands.items[0] as JsonObject).entries["serviceReply"] as JsonObject
        assertEquals("llm#1", (reply.entries["call"] as JsonString).value)

        peer.send("""{"v":4,"id":6,"op":"settle","node":"client","nowNs":"0"}""")
        val settled = json(peer.next())
        assertEquals(jsonInt(1), (settled.entries["result"] as JsonObject).entries["count"])
        close(peer, id = 7)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun aConcurrentRoundRefusesMixingHostSendsWithServiceOrEnvCommands() {
        val peer = Peer(listOf(OrderTest()))
        described(peer)
        open(peer, id = 2)

        peer.send(actFrame(3, """{"llm":{"call":"llm#1","part":{"kind":"end"}}}""", calls = 2))
        peer.send(actFrame(4, """{"tag":1}"""))
        for (expectedId in listOf(3L, 4L)) {
            val failed = json(peer.next())
            assertEquals(expectedId, (failed.entries["id"] as dev.tear.host.json.JsonLong).value)
            assertFalse(failed.bool("ok"))
            val error = failed.entries["error"] as JsonObject
            assertEquals("defect", (error.entries["kind"] as JsonString).value)
            assertEquals(
                "act: a concurrent step can't mix host sends with service replies or environment changes",
                (error.entries["message"] as JsonString).value,
            )
        }

        peer.send(actFrame(5, """{"env":{"kind":"advance","by":{"ms":10}}}""", calls = 2))
        peer.send(actFrame(6, """{"tag":1}"""))
        for (expectedId in listOf(5L, 6L)) {
            val failed = json(peer.next())
            assertEquals(expectedId, (failed.entries["id"] as dev.tear.host.json.JsonLong).value)
            assertFalse(failed.bool("ok"))
            val error = failed.entries["error"] as JsonObject
            assertEquals("defect", (error.entries["kind"] as JsonString).value)
            assertEquals(
                "act: a concurrent step can't mix host sends with service replies or environment changes",
                (error.entries["message"] as JsonString).value,
            )
        }

        peer.send("""{"v":4,"id":7,"op":"settle","node":"client","nowNs":"0"}""")
        val settled = json(peer.next())
        assertEquals(jsonInt(0), (settled.entries["result"] as JsonObject).entries["count"])
        close(peer, id = 8)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun sendIdsAreUniqueAcrossSteps() {
        val peer = Peer(listOf(SendIdTest()))
        described(peer)
        open(peer, id = 2)

        for ((round, id) in listOf(1 to "client#1", 2 to "client#2")) {
            val baseId = 2 + round * 3
            peer.send("""{"v":4,"id":$baseId,"op":"choices","nowNs":"0","calls":[]}""")
            val chosen = json(peer.next())
            assertTrue("choices failed: " + chosen, chosen.bool("ok"))
            peer.send(
                """{"v":4,"id":${baseId + 1},"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""",
            )
            val acted = json(peer.next())
            assertTrue("act failed: " + acted, acted.bool("ok"))
            peer.send("""{"v":4,"id":${baseId + 2},"op":"reply","node":"client","nowNs":"0","calls":[]}""")
            val replied = json(peer.next())
            assertTrue("reply failed: " + replied, replied.bool("ok"))
            val events = replied.entries["events"] as dev.tear.host.json.JsonArray
            val data = (events.items[0] as JsonObject).entries["data"] as JsonObject
            assertEquals("round $round", id, (data.entries["id"] as dev.tear.host.json.JsonString).value)
        }

        close(peer, id = 12)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun collectLabelsRideOnOpenAndCheckRepliesOnly() {
        val peer = Peer(listOf(CollectingTest()))
        described(peer)
        val opened = sendOpen(peer, 2)
        assertTrue("open failed: " + opened, opened.bool("ok"))
        assertEquals(
            "boot labels",
            JsonParser.parse("""[{"tag":"boot-label"},{"tag":"boot-phase","category":"phase"}]"""),
            opened.entries["labels"],
        )

        peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val acted = json(peer.next())
        assertTrue("act failed: " + acted, acted.bool("ok"))
        assertFalse("act carries no labels", acted.entries.containsKey("labels"))

        peer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertTrue("check failed: " + checked, checked.bool("ok"))
        assertEquals(
            "step labels",
            JsonParser.parse("""[{"tag":"rewrite-interrupted"},{"tag":"phase-b","category":"phase"}]"""),
            checked.entries["labels"],
        )

        peer.send("""{"v":4,"id":5,"op":"close"}""")
        val closed = json(peer.next())
        assertTrue("close failed: " + closed, closed.bool("ok"))
        assertFalse("close carries no labels", closed.entries.containsKey("labels"))
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun openAndCheckRepliesOmitLabelsWhenNothingWasCollected() {
        val peer = Peer(listOf(CounterTest()))
        described(peer)
        val opened = sendOpen(peer, 2)
        assertTrue("open failed: " + opened, opened.bool("ok"))
        assertFalse("open omits labels", opened.entries.containsKey("labels"))

        peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        assertTrue(json(peer.next()).bool("ok"))
        peer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertTrue("check failed: " + checked, checked.bool("ok"))
        assertFalse("check omits labels", checked.entries.containsKey("labels"))

        close(peer, id = 5)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun collectOutsideCheckFailsAsADefect() {
        for (hook in listOf("choices", "act", "reply")) {
            val peer = Peer(listOf(CollectOutsideTest(hook)))
            described(peer)
            val opened = sendOpen(peer, 2)
            assertTrue(hook + " open failed: " + opened, opened.bool("ok"))
            when (hook) {
                "choices" -> {
                    peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
                    assertDefect(json(peer.next()), "collect is only available in check")
                }
                "act" -> {
                    peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
                    assertDefect(json(peer.next()), "collect is only available in check")
                }
                "reply" -> {
                    peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
                    assertTrue(json(peer.next()).bool("ok"))
                    peer.send("""{"v":4,"id":4,"op":"reply","node":"client","nowNs":"0","calls":[]}""")
                    assertDefect(json(peer.next()), "collect is only available in check")
                }
            }
            close(peer, id = 9)
            peer.endInput()
            peer.awaitExit()
        }
    }

    @Test
    fun collectValidatesTagCategoryAndTheSixtyFourLabelCap() {
        val emptyTag: (World<Int>) -> Unit = { w -> w.collect("") }
        val longTag: (World<Int>) -> Unit = { w -> w.collect("a".repeat(1025)) }
        val emptyCategory: (World<Int>) -> Unit = { w -> w.collect("x", "") }
        val longCategory: (World<Int>) -> Unit = { w -> w.collect("x", "c".repeat(257)) }
        val tooMany: (World<Int>) -> Unit = { w -> for (i in 0 until 65) w.collect("tag-" + i) }
        val cases = listOf(
            emptyTag to "collect: tag must be a non-empty string up to 1024 bytes",
            longTag to "collect: tag must be a non-empty string up to 1024 bytes",
            emptyCategory to "collect: category must be a non-empty string up to 256 bytes",
            longCategory to "collect: category must be a non-empty string up to 256 bytes",
            tooMany to "collect: more than 64 labels in one check",
        )
        for ((body, message) in cases) {
            val peer = Peer(listOf(CollectCheckTest(body)))
            described(peer)
            assertDefect(sendOpen(peer, 2), message)
            peer.endInput()
            peer.awaitExit()
        }

        val accepted = Peer(
            listOf(
                CollectCheckTest { w ->
                    for (i in 0 until 64) w.collect("tag-" + i)
                    w.collect("tag-0")
                },
            ),
        )
        described(accepted)
        val opened = sendOpen(accepted, 2)
        assertTrue("64 labels are accepted: " + opened, opened.bool("ok"))
        val labels = opened.entries["labels"] as JsonArray
        assertEquals(64, labels.items.size)
        close(accepted, id = 3)
        accepted.endInput()
        accepted.awaitExit()
    }

    @Test
    fun anInvalidCoverDeclarationFailsServingTheTest() {
        val invalid = listOf(
            listOf(CoverRequirement("", 5.0)),
            listOf(CoverRequirement("a".repeat(1025), 5.0)),
            listOf(CoverRequirement("same", 5.0), CoverRequirement("same", 10.0)),
            listOf(CoverRequirement("low", -1.0)),
            listOf(CoverRequirement("high", 101.0)),
            listOf(CoverRequirement("nan", Double.NaN)),
            listOf(CoverRequirement("inf", Double.POSITIVE_INFINITY)),
        )
        for (cover in invalid) {
            try {
                serveTestsOn(listOf(CoverTest(cover)), { null }, {})
                fail("accepted an invalid cover: " + cover)
            } catch (expected: IllegalArgumentException) {
                // refused when the test is served, like a bad maxSteps
            }
        }
        serveTestsOn(
            listOf(
                CoverTest(
                    listOf(
                        CoverRequirement("a".repeat(1024), 0.0),
                        CoverRequirement("full", 100.0),
                    ),
                ),
            ),
            { null },
            {},
        )
    }

    @Test
    fun aPlantedBugIsCaughtWithItsFailureWire() {
        val peer = Peer(listOf(CounterTest(bug = "double-inc")))
        described(peer)
        open(peer, id = 2, bug = "double-inc")
        peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        assertTrue(json(peer.next()).bool("ok"))

        peer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        val failed = json(peer.next())
        assertFalse("the planted bug fails its check", failed.bool("ok"))
        val error = failed.entries["error"] as JsonObject
        assertEquals("assert", (error.entries["kind"] as dev.tear.host.json.JsonString).value)
        val failure = error.entries["failure"] as JsonObject
        assertEquals("count", (failure.entries["name"] as dev.tear.host.json.JsonString).value)
        assertEquals(jsonInt(1), failure.entries["expected"])
        assertEquals(jsonInt(2), failure.entries["observed"])
        // The message is the host's own, produced by TestFailure.mismatch, and reads as Rust does.
        assertEquals("2 != 1", (failure.entries["message"] as dev.tear.host.json.JsonString).value)
        assertEquals(
            "count: 2 != 1",
            (error.entries["message"] as dev.tear.host.json.JsonString).value,
        )
        assertNotNull("a failed check still carries the state", failed.entries["state"])
        close(peer, id = 5)
    }

    @Test
    fun observingAnAppThatChangesIsSettleDidWork() {
        val peer = Peer(listOf(RestlessTest()))
        described(peer)
        peer.send(
            """{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":["client"],"urls":{},"dataDir":"/tmp/w08","bug":null,"restart":false}""",
        )
        val opened = json(peer.next())
        val guard = if (!opened.bool("ok")) opened else {
            peer.send("""{"v":4,"id":3,"op":"settle","node":"client","nowNs":"0"}""")
            json(peer.next())
        }
        assertFalse("a snapshot that changes while observed is not quiet", guard.bool("ok"))
        assertEquals(
            "settle-did-work",
            ((guard.entries["error"] as JsonObject).entries["kind"] as dev.tear.host.json.JsonString).value,
        )
        close(peer, id = 4)
    }

    @Test
    fun aStateThatWillNotEncodeFailsTheReply() {
        val peer = Peer(listOf(BrokenStateTest()))
        described(peer)
        open(peer, id = 2)
        peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val failed = json(peer.next())
        assertFalse("a state that won't encode fails its reply", failed.bool("ok"))
        val error = failed.entries["error"] as JsonObject
        assertEquals("assert", (error.entries["kind"] as dev.tear.host.json.JsonString).value)
        val failure = error.entries["failure"] as JsonObject
        assertEquals("state", (failure.entries["name"] as dev.tear.host.json.JsonString).value)
        assertTrue(
            "the failure says what broke: " + error.entries["message"],
            (error.entries["message"] as dev.tear.host.json.JsonString).value.contains("the state won't encode"),
        )
        peer.send("""{"v":4,"id":4,"op":"close"}""")
        assertFalse("a close still fails on the state it can't encode", json(peer.next()).bool("ok"))
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun anObserveThatThrowsFailsTheRequest() {
        val closes = ArrayList<String>()
        val peer = Peer(listOf(BrokenObserveTest(closes)))
        described(peer)
        peer.send(
            """{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":["client"],"urls":{},"dataDir":"/tmp/w08","bug":null,"restart":false}""",
        )
        val failed = json(peer.next())
        assertFalse("an observe that throws doesn't open silently", failed.bool("ok"))
        val error = failed.entries["error"] as JsonObject
        assertEquals("defect", (error.entries["kind"] as dev.tear.host.json.JsonString).value)
        assertTrue(
            "the failure says what broke: " + error.entries["message"],
            (error.entries["message"] as dev.tear.host.json.JsonString).value.contains("the snapshot won't encode"),
        )
        // The app was made before observe threw, and no session exists to close it at trial end.
        assertEquals("an open that fails closes the app it made", listOf("client"), closes)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun aFailedActDoesNotPoisonLaterReplyChoicesOrCheck() {
        val peer = Peer(listOf(RecorderLeakTest("act")))
        described(peer)
        open(peer, id = 2)
        peer.send(
            """{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"kind":"bad"},"schedules":{}}""",
        )
        val failed = json(peer.next())
        assertFalse("the bad act fails: " + failed, failed.bool("ok"))
        assertEquals(
            "assert",
            ((failed.entries["error"] as JsonObject).entries["kind"] as JsonString).value,
        )

        peer.send("""{"v":4,"id":4,"op":"reply","node":"client","nowNs":"0","calls":[]}""")
        val replied = json(peer.next())
        assertTrue("reply after a failed act: " + replied, replied.bool("ok"))
        peer.send("""{"v":4,"id":5,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertTrue("choices after a failed act: " + chosen, chosen.bool("ok"))
        peer.send("""{"v":4,"id":6,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertTrue("check after a failed act: " + checked, checked.bool("ok"))
        close(peer, id = 7)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun aThrowingActClearsTheRecorderErrorForLaterHooks() {
        val peer = Peer(listOf(RecorderLeakTest("act-throw")))
        described(peer)
        open(peer, id = 2)
        peer.send(
            """{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"kind":"bad"},"schedules":{}}""",
        )
        val failed = json(peer.next())
        assertFalse("the throwing act fails: " + failed, failed.bool("ok"))
        peer.send("""{"v":4,"id":4,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertTrue("choices after a throwing act: " + chosen, chosen.bool("ok"))
        close(peer, id = 5)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun failedChoicesCheckAndReplyHooksDoNotPoisonLaterRequests() {
        for (poison in listOf("choices", "check", "reply")) {
            val peer = Peer(listOf(RecorderLeakTest(poison)))
            described(peer)
            open(peer, id = 2)
            when (poison) {
                "choices" -> {
                    peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
                    assertFalse("$poison fails once", json(peer.next()).bool("ok"))
                    peer.send("""{"v":4,"id":4,"op":"choices","nowNs":"0","calls":[]}""")
                    assertTrue("$poison poison cleared", json(peer.next()).bool("ok"))
                }
                "check" -> {
                    peer.send(
                        """{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"kind":"bump"},"schedules":{}}""",
                    )
                    assertTrue(json(peer.next()).bool("ok"))
                    peer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
                    assertFalse("$poison fails once", json(peer.next()).bool("ok"))
                    peer.send("""{"v":4,"id":5,"op":"check","nowNs":"0","calls":[]}""")
                    assertTrue("$poison poison cleared", json(peer.next()).bool("ok"))
                    peer.send("""{"v":4,"id":6,"op":"choices","nowNs":"0","calls":[]}""")
                    assertTrue("$poison does not poison choices", json(peer.next()).bool("ok"))
                }
                "reply" -> {
                    peer.send(
                        """{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""",
                    )
                    assertTrue(json(peer.next()).bool("ok"))
                    peer.send("""{"v":4,"id":4,"op":"reply","node":"client","nowNs":"0","calls":[]}""")
                    assertFalse("$poison fails once", json(peer.next()).bool("ok"))
                    peer.send("""{"v":4,"id":5,"op":"check","nowNs":"0","calls":[]}""")
                    assertTrue("$poison poison cleared", json(peer.next()).bool("ok"))
                    peer.send("""{"v":4,"id":6,"op":"choices","nowNs":"0","calls":[]}""")
                    assertTrue("$poison does not poison choices", json(peer.next()).bool("ok"))
                }
            }
            close(peer, id = 9)
            peer.endInput()
            peer.awaitExit()
        }
    }

    // ---- request ids, protocol replies and entry points -------------------------------------

    @Test
    fun anUnencodableRequestIdEndsWithFalseAndNoReply() {
        for (line in listOf(
            """{"v":4,"id":9007199254740992,"op":"describe"}""",
            """{"v":4,"id":-1,"op":"describe"}""",
        )) {
            val replies = ArrayList<String>()
            val served = serveTestsOn(listOf(CounterTest()), { line }, { replies.add(it) })
            assertFalse("an id that can't be replied to ends the loop with false: $line", served)
            assertTrue("no reply is attempted for $line: $replies", replies.isEmpty())
        }
    }

    @Test
    fun anEncodableMalformedRequestStillGetsItsProtocolReplyAndReturnsFalse() {
        val replies = ArrayList<String>()
        val served = serveTestsOn(
            listOf(CounterTest()),
            { """{"v":4,"id":7,"op":"wat"}""" },
            { replies.add(it) },
        )
        assertFalse("a malformed request ends the loop with false", served)
        assertEquals("it still answers with a protocol failure", 1, replies.size)
        val reply = json(replies[0])
        assertEquals(7L, (reply.entries["id"] as dev.tear.host.json.JsonLong).value)
        assertFalse(reply.bool("ok"))
        val error = reply.entries["error"] as JsonObject
        assertEquals("protocol", (error.entries["kind"] as JsonString).value)
    }

    @Test
    fun aCleanServeLoopReturnsTrue() {
        assertTrue(serveTestsOn(listOf(CounterTest()), { null }, {}))
    }

    @Test
    fun connectAndServeThrowsIOExceptionAfterAProtocolError() {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 10_000
        val failure = AtomicReference<Throwable?>()
        val host = Thread({
            try {
                connectAndServe(listOf(CounterTest()), "127.0.0.1:" + server.localPort)
            } catch (t: Throwable) {
                failure.set(t)
            }
        }, "w08-protocol-error-host")
        host.isDaemon = true
        host.start()
        server.accept().use { socket ->
            socket.soTimeout = 10_000
            val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
            readLine(reader)
            writeLine(socket.getOutputStream(), """{"v":4,"id":7,"op":"wat"}""")
        }
        host.join(10_000)
        assertFalse("the host returned after the protocol error", host.isAlive)
        val error = failure.get()
        assertTrue("connectAndServe throws IOException: " + error, error is IOException)
        assertTrue(
            "the error names the protocol end: " + error?.message,
            error?.message.orEmpty().contains("host protocol ended"),
        )
        server.close()
    }

    /** An app whose act blocks until released, so a test can stop the client mid-step. */
    private class BlockingActApp(
        private val entered: CountDownLatch,
        private val release: CountDownLatch,
    ) : TearHostApp {
        override fun act(action: JsonValue): JsonValue {
            entered.countDown()
            release.await(10, TimeUnit.SECONDS)
            return jsonInt(1)
        }

        override fun observe(): JsonValue = jsonInt(0)
    }

    private class BlockingActTest(
        private val entered: CountDownLatch,
        private val release: CountDownLatch,
    ) : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "blocking-act", hosts = listOf("client"))

        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> =
            mapOf("client" to { _ -> BlockingActApp(entered, release) })

        override fun state(): Int = 0

        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("wait" to jsonInt(1))))

        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }
    }

    @Test
    fun aHostClientStopsCleanlyDuringAReplyWrite() {
        val entered = CountDownLatch(1)
        val release = CountDownLatch(1)
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 10_000
        val client = TearHostClient(listOf(BlockingActTest(entered, release)))
        val failure = AtomicReference<Throwable?>()
        val host = Thread({
            try {
                client.connectAndServe("127.0.0.1:" + server.localPort)
            } catch (t: Throwable) {
                failure.set(t)
            }
        }, "w08-stop-during-reply")
        host.isDaemon = true
        host.start()
        try {
            server.accept().use { socket ->
                socket.soTimeout = 10_000
                val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                readLine(reader)
                writeLine(
                    socket.getOutputStream(),
                    """{"v":4,"id":1,"op":"open","seed":"0","nowNs":"0","nodes":["client"],"urls":{},"dataDir":"/tmp/w08","bug":null,"restart":false}""",
                )
                val opened = json(readLine(reader))
                assertTrue("open ok: " + opened, opened.bool("ok"))
                writeLine(
                    socket.getOutputStream(),
                    """{"v":4,"id":2,"op":"act","node":"client","nowNs":"0","action":{"wait":1},"schedules":{}}""",
                )
                assertTrue("the act reached the host", entered.await(5, TimeUnit.SECONDS))
                client.stop()
                release.countDown()
                host.join(10_000)
                assertFalse("the host returned after stop", host.isAlive)
                assertNull("stop during a reply write is a clean end: " + failure.get(), failure.get())
            }
        } finally {
            release.countDown()
            runCatching { server.close() }
            runCatching { host.join(1_000) }
        }
    }

    @Test
    fun aHostClientThrowsAfterAProtocolErrorWhenNotStopped() {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 10_000
        val client = TearHostClient(listOf(CounterTest()))
        val failure = AtomicReference<Throwable?>()
        val host = Thread({
            try {
                client.connectAndServe("127.0.0.1:" + server.localPort)
            } catch (t: Throwable) {
                failure.set(t)
            }
        }, "w08-client-protocol-error")
        host.isDaemon = true
        host.start()
        try {
            server.accept().use { socket ->
                socket.soTimeout = 10_000
                val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                readLine(reader)
                writeLine(socket.getOutputStream(), """{"v":4,"id":7,"op":"wat"}""")
            }
            host.join(10_000)
            assertFalse("the host returned after the protocol error", host.isAlive)
            val error = failure.get()
            assertTrue("TearHostClient throws IOException: " + error, error is IOException)
            assertTrue(
                "the error names the protocol end: " + error?.message,
                error?.message.orEmpty().contains("host protocol ended"),
            )
        } finally {
            runCatching { server.close() }
            runCatching { host.join(1_000) }
        }
    }

    /** A host binary's main that serves on stdio, so a subprocess proves its exit code. */
    object StdioHostMain {
        @JvmStatic
        fun main(args: Array<String>) {
            serveTests(listOf(CounterTest()))
        }
    }

    @Test
    fun serveTestsFailsTheProcessAfterAProtocolError() {
        val java = File(System.getProperty("java.home"), "bin/java").absolutePath
        val process = ProcessBuilder(
            java,
            "-cp",
            System.getProperty("java.class.path"),
            StdioHostMain::class.java.name,
        ).redirectErrorStream(true).apply {
            environment().remove("TEAR_CHANNEL_FDS")
            environment().remove("TEAR_CHANNEL_ADDR")
            environment().remove("TEAR_SOCKET")
            environment().remove("TEAR_SOCKET_TOKEN")
        }.start()
        try {
            process.outputStream.use { out ->
                writeLine(out, """{"v":4,"id":7,"op":"wat"}""")
            }
            assertTrue("the host exits after a protocol error", process.waitFor(20, TimeUnit.SECONDS))
            assertTrue("a protocol error must make serveTests fail the process", process.exitValue() != 0)
        } finally {
            process.destroyForcibly()
        }
    }

    // ---- empty hello name parity and the dial helper's null sentinel -------------------------

    private fun parseHello(line: String): JsonObject = json(line)

    @Test
    fun unixDialWithEmptyHelloNameSendsAnEmptyNameHello() {
        val path = File(System.getProperty("java.io.tmpdir"), "tear-w08-empty-" + ProcessHandle.current().pid() + ".sock")
        path.delete()
        val server = ServerSocketChannel.open(StandardProtocolFamily.UNIX)
        server.bind(UnixDomainSocketAddress.of(path.toPath()), 1)
        val accepted = AtomicReference<SocketChannel?>()
        val hello = AtomicReference<String?>()
        val readerFailure = AtomicReference<Throwable?>()
        val reader = Thread({
            try {
                val channel = server.accept()
                accepted.set(channel)
                try {
                    hello.set(readChannelLine(channel))
                } finally {
                    channel.close()
                }
            } catch (t: Throwable) {
                readerFailure.set(t)
            }
        }, "w08-unix-empty-hello")
        reader.isDaemon = true
        reader.start()
        val hostFailure = AtomicReference<Throwable?>()
        val host = Thread({
            try {
                connectAndServe(listOf(CounterTest()), path.absolutePath, hostName = "")
            } catch (t: Throwable) {
                hostFailure.set(t)
            }
        }, "w08-unix-empty-host")
        host.isDaemon = true
        host.start()
        val deadline = System.currentTimeMillis() + 3_000
        while (hello.get() == null && System.currentTimeMillis() < deadline && reader.isAlive) Thread.sleep(10)
        val line = hello.get()
        if (line == null) {
            runCatching { accepted.get()?.close() }
            runCatching { server.close() }
            host.join(1_000)
            path.delete()
            fail("Unix host did not send an empty-name hello: reader=" + readerFailure.get())
            return
        }
        val parsed = parseHello(line)
        assertEquals(4, (parsed.entries["v"] as dev.tear.host.json.JsonLong).value.toInt())
        assertEquals("host", (parsed.entries["hello"] as JsonString).value)
        assertEquals("", (parsed.entries["name"] as JsonString).value)
        assertNull("no token is sent without one", parsed.entries["token"])
        host.join(5_000)
        assertFalse("the Unix host returned after the peer hung up", host.isAlive)
        assertNull("no host failure: " + hostFailure.get(), hostFailure.get())
        server.close()
        path.delete()
    }

    @Test
    fun unixDialWithoutHelloSendsNoHelloBeforeFrames() {
        val path = File(System.getProperty("java.io.tmpdir"), "tear-w08-nohello-" + ProcessHandle.current().pid() + ".sock")
        path.delete()
        val server = ServerSocketChannel.open(StandardProtocolFamily.UNIX)
        server.bind(UnixDomainSocketAddress.of(path.toPath()), 1)
        val hostFailure = AtomicReference<Throwable?>()
        val host = Thread({
            try {
                connectAndServe(listOf(CounterTest()), path.absolutePath, hostName = "", sendHello = false)
            } catch (t: Throwable) {
                hostFailure.set(t)
            }
        }, "w08-unix-nohello-host")
        host.isDaemon = true
        host.start()
        val channel = server.accept()
        try {
            writeChannelLine(channel, """{"v":4,"id":1,"op":"describe"}""")
            val reply = parseHello(readChannelLine(channel))
            assertEquals(1L, (reply.entries["id"] as dev.tear.host.json.JsonLong).value)
            assertTrue("describe succeeds without a hello first: " + reply, (reply.entries["ok"] as dev.tear.host.json.JsonBool).value)
        } finally {
            channel.close()
            server.close()
            path.delete()
        }
        host.join(5_000)
        assertFalse("the Unix host returned after the peer hung up", host.isAlive)
        assertNull("no host failure: " + hostFailure.get(), hostFailure.get())
    }

    @Test
    fun tcpDialWithEmptyHelloNameAlsoSendsAnEmptyNameHello() {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 10_000
        val hostFailure = AtomicReference<Throwable?>()
        val host = Thread({
            try {
                connectAndServe(listOf(CounterTest()), "127.0.0.1:" + server.localPort, hostName = "")
            } catch (t: Throwable) {
                hostFailure.set(t)
            }
        }, "w08-tcp-empty-host")
        host.isDaemon = true
        host.start()
        server.accept().use { socket ->
            socket.soTimeout = 10_000
            val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
            val parsed = parseHello(readLine(reader))
            assertEquals(4, (parsed.entries["v"] as dev.tear.host.json.JsonLong).value.toInt())
            assertEquals("host", (parsed.entries["hello"] as JsonString).value)
            assertEquals("", (parsed.entries["name"] as JsonString).value)
            assertNull("no token is sent without one", parsed.entries["token"])
        }
        host.join(5_000)
        assertFalse("the TCP host returned after the peer hung up", host.isAlive)
        assertNull("no host failure: " + hostFailure.get(), hostFailure.get())
        server.close()
    }

    // ---- real sockets ------------------------------------------------------------------------

    private fun readLine(reader: BufferedReader): String =
        reader.readLine() ?: throw AssertionError("the host closed the connection early")

    private fun writeLine(out: OutputStream, line: String) {
        out.write((line + "\n").toByteArray(Charsets.UTF_8))
        out.flush()
    }

    /** Reads one newline-terminated line from a UNIX socket channel (it has no streams). */
    private fun readChannelLine(channel: SocketChannel): String {
        val buffer = ByteBuffer.allocate(1)
        val line = StringBuilder()
        while (true) {
            buffer.clear()
            val read = channel.read(buffer)
            if (read < 0) throw AssertionError("the host closed the connection early")
            if (read == 0) continue
            val b = buffer.get(0)
            if (b == '\n'.code.toByte()) return line.toString()
            line.append(b.toInt().toChar())
        }
    }

    private fun writeChannelLine(channel: SocketChannel, line: String) {
        val bytes = ByteBuffer.wrap((line + "\n").toByteArray(Charsets.UTF_8))
        while (bytes.hasRemaining()) channel.write(bytes)
    }

    private fun assertHello(hello: String, token: String? = null) {
        val parsed = json(hello)
        assertEquals(4, (parsed.entries["v"] as dev.tear.host.json.JsonLong).value.toInt())
        assertEquals("host", (parsed.entries["hello"] as dev.tear.host.json.JsonString).value)
        assertEquals("main", (parsed.entries["name"] as dev.tear.host.json.JsonString).value)
        if (token == null) {
            assertNull("no token is sent without one", parsed.entries["token"])
        } else {
            assertEquals(token, (parsed.entries["token"] as dev.tear.host.json.JsonString).value)
        }
    }

    private fun serveTwoTrials(reader: BufferedReader, out: OutputStream) {
        writeLine(out, """{"v":4,"id":1,"op":"describe"}""")
        assertTrue(json(readLine(reader)).bool("ok"))

        for (trial in 0 until 2) {
            writeLine(
                out,
                """{"v":4,"id":${10 + trial},"op":"open","seed":"0","nowNs":"0","nodes":["client"],"urls":{},"dataDir":"/tmp/w08","bug":null,"restart":false}""",
            )
            assertTrue("trial $trial opens on the warm connection", json(readLine(reader)).bool("ok"))
            writeLine(out, """{"v":4,"id":${20 + trial},"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
            assertTrue(json(readLine(reader)).bool("ok"))
            writeLine(out, """{"v":4,"id":${30 + trial},"op":"close"}""")
            assertTrue("trial $trial closes", json(readLine(reader)).bool("ok"))
        }
    }

    @Test
    fun tcpLoopbackSpeaksHelloAndServesTwoTrialsOnOneWarmConnection() {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 10_000
        val port = server.localPort
        var hostFailure: Throwable? = null
        val host = Thread({
            try {
                connectAndServe(listOf(CounterTest()), "127.0.0.1:" + port, token = "0a1b2c3d")
            } catch (t: Throwable) {
                hostFailure = t
            }
        }, "w08-host-tcp")
        host.isDaemon = true
        host.start()

        server.accept().use { socket ->
            socket.soTimeout = 10_000
            val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
            assertHello(readLine(reader), token = "0a1b2c3d")
            serveTwoTrials(reader, socket.getOutputStream())
        }

        host.join(10_000)
        assertFalse("the host returned when tear closed the batch", host.isAlive)
        if (hostFailure != null) throw AssertionError("the host threw: " + hostFailure, hostFailure)
    }

    @Test
    fun aDialedHostTakesItsNameFromTearHost() {
        assertEquals("api", dialedHostName { if (it == "TEAR_HOST") "api" else null })
        assertEquals("main", dialedHostName { null })
    }

    /** A dialing host's entry point, run in a JVM of its own so the environment can name it. */
    object DialedHostMain {
        @JvmStatic
        fun main(args: Array<String>) {
            connectAndServe(listOf(CounterTest()), args[0])
        }
    }

    @Test
    fun aDialedHostSaysHelloAsTearHostFromItsEnvironment() {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 20_000
        val java = File(System.getProperty("java.home"), "bin/java").absolutePath
        val process = ProcessBuilder(
            java,
            "-cp",
            System.getProperty("java.class.path"),
            DialedHostMain::class.java.name,
            "127.0.0.1:" + server.localPort,
        ).redirectErrorStream(true).apply {
            environment()["TEAR_HOST"] = "api"
        }.start()
        try {
            server.accept().use { socket ->
                socket.soTimeout = 20_000
                val hello = json(readLine(BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))))
                assertEquals("api", (hello.entries["name"] as dev.tear.host.json.JsonString).value)
            }
            assertTrue("the host returns once tear hangs up", process.waitFor(20, TimeUnit.SECONDS))
            assertEquals(0, process.exitValue())
        } finally {
            process.destroyForcibly()
            server.close()
        }
    }

    @Test
    fun unixSocketLoopbackSpeaksHelloAndReturnsCleanly() {
        val path = File(System.getProperty("java.io.tmpdir"), "tear-w08-" + ProcessHandle.current().pid() + ".sock")
        path.delete()
        val address = UnixDomainSocketAddress.of(path.toPath())
        val server = ServerSocketChannel.open(StandardProtocolFamily.UNIX)
        server.bind(address, 1)

        var hostFailure: Throwable? = null
        val host = Thread({
            try {
                connectAndServe(listOf(CounterTest()), path.absolutePath)
            } catch (t: Throwable) {
                hostFailure = t
            }
        }, "w08-host-unix")
        host.isDaemon = true
        host.start()

        val channel: SocketChannel = server.accept()
        assertHello(readChannelLine(channel))
        writeChannelLine(channel, """{"v":4,"id":1,"op":"describe"}""")
        assertTrue(json(readChannelLine(channel)).bool("ok"))
        writeChannelLine(
            channel,
            """{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":["client"],"urls":{},"dataDir":"/tmp/w08","bug":null,"restart":false}""",
        )
        assertTrue(json(readChannelLine(channel)).bool("ok"))
        writeChannelLine(channel, """{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        assertTrue(json(readChannelLine(channel)).bool("ok"))
        writeChannelLine(channel, """{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        assertTrue(json(readChannelLine(channel)).bool("ok"))
        writeChannelLine(channel, """{"v":4,"id":5,"op":"close"}""")
        assertTrue(json(readChannelLine(channel)).bool("ok"))

        channel.close()
        server.close()
        path.delete()

        host.join(10_000)
        assertFalse("the host returned after close", host.isAlive)
        if (hostFailure != null) throw AssertionError("the host threw: " + hostFailure, hostFailure)
    }

    @Test
    fun inboundChunkedRequestAboveOneMiBIsDecodedAndServed() {
        val bigPayload = "x".repeat(1_200_000)
        val actLine =
            """{"v":4,"id":2,"op":"act","node":"client","nowNs":"1","action":{"inc":1,"pad":"$bigPayload"},"schedules":{}}""" + "\n"
        val chunks = dev.tear.host.wire.encodeChunkedFrame(actLine, streamId = 7L)
        assertTrue("frame should split into multiple chunks", chunks.size >= 2)

        val requests = mutableListOf(
            """{"v":4,"id":1,"op":"open","seed":"0","nowNs":"0","nodes":["client"],"urls":{},"dataDir":"/tmp/chunk","bug":null,"restart":false}""",
        )
        requests.addAll(chunks.map { it.trimEnd('\n') })
        requests.add("""{"v":4,"id":3,"op":"close"}""")

        var idx = 0
        val replies = mutableListOf<String>()
        serveTestsOn(
            tests = listOf(CounterTest()),
            readLine = { if (idx < requests.size) requests[idx++] else null },
            write = { replies.add(it) },
        )
        assertEquals(3, replies.size)
        assertTrue("open ok", json(replies[0]).bool("ok"))
        assertTrue("chunked >1 MiB act ok", json(replies[1]).bool("ok"))
        assertTrue("close ok", json(replies[2]).bool("ok"))
    }

    @Test
    fun aHostClientCanBeStoppedById() {
        val client = TearHostClient(listOf(CounterTest()))
        assertEquals(1, client.tests.size)
        // stop() before connect is a no-op, never an exception, and the object is reusable.
        client.stop()
    }
}

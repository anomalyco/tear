package dev.tear.host

import dev.tear.host.json.JsonNull
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonLong
import dev.tear.host.json.JsonParser
import dev.tear.host.json.JsonString
import dev.tear.host.json.JsonValue
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonLong
import dev.tear.host.json.jsonObj
import dev.tear.host.json.jsonStr
import dev.tear.host.wire.TestInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.ServerSocket
import java.net.StandardProtocolFamily
import java.net.UnixDomainSocketAddress
import java.nio.ByteBuffer
import java.nio.channels.ServerSocketChannel
import java.nio.channels.SocketChannel
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit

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

    private fun partialAct(id: Int) =
        "{\"v\":4,\"id\":" + id + ",\"op\":\"act\",\"node\":\"client\",\"nowNs\":\"0\",\"action\":{\"tag\":1}," +
            "\"schedules\":{\"runtime\":{\"replay\":[],\"calls\":2}}}"

    @Test
    fun aPartialRoundBeforeSettleIsRejectedWithoutRunningItsActs() {
        val peer = Peer(listOf(PartialTest(ArrayList())))
        described(peer)
        open(peer, id = 2)
        peer.send(partialAct(3))
        peer.send("""{"v":4,"id":4,"op":"settle","node":"client","nowNs":"0"}""")

        val failed = json(peer.next())
        assertEquals(4L, (failed.entries["id"] as JsonLong).value)
        assertFalse(failed.bool("ok"))
        val error = failed.entries["error"] as JsonObject
        assertEquals("protocol", (error.entries["kind"] as dev.tear.host.json.JsonString).value)
        assertEquals(
            "a round of 2 acts got only 1 before settle",
            (error.entries["message"] as dev.tear.host.json.JsonString).value,
        )

        peer.send("""{"v":4,"id":5,"op":"settle","node":"client","nowNs":"0"}""")
        val settled = json(peer.next())
        assertEquals(5L, (settled.entries["id"] as JsonLong).value)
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
        assertEquals(4L, (failed.entries["id"] as JsonLong).value)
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
        assertEquals(3L, (failedService.entries["id"] as JsonLong).value)
        assertFalse(failedService.bool("ok"))
        val serviceError = failedService.entries["error"] as JsonObject
        assertEquals("defect", (serviceError.entries["kind"] as JsonString).value)
        assertEquals(
            "act: a local-host step can't send to a host after replying to a service; send first, or split the action in two",
            (serviceError.entries["message"] as JsonString).value,
        )

        peer.send(actFrame(4, """{"kind":"env-then-send"}"""))
        val failedEnv = json(peer.next())
        assertEquals(4L, (failedEnv.entries["id"] as JsonLong).value)
        assertFalse(failedEnv.bool("ok"))
        val envError = failedEnv.entries["error"] as JsonObject
        assertEquals("defect", (envError.entries["kind"] as JsonString).value)
        assertEquals(
            "act: a local-host step can't send to a host after an environment change; send first, or split the action in two",
            (envError.entries["message"] as JsonString).value,
        )

        peer.send(actFrame(5, """{"kind":"send-then-service"}"""))
        val allowed = json(peer.next())
        assertEquals(5L, (allowed.entries["id"] as JsonLong).value)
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
            assertEquals(expectedId, (failed.entries["id"] as JsonLong).value)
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
            assertEquals(expectedId, (failed.entries["id"] as JsonLong).value)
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

    // ---- read-only choices and check hooks (#153) --------------------------------------------

    /** A test whose choices reassigns the state; the reply must fail as a defect and state stays 0. */
    private class ChoicesWriteStateTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "choices-write-state", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> {
            w.state = 99
            return emptyList()
        }
        override fun act(w: World<Int>, action: JsonValue) {}
        override fun check(w: World<Int>) {
            expect(jsonInt(w.state), "count").toEqual(jsonInt(0))
        }
        override fun encodeState(state: Int): JsonValue? = jsonObj("count" to jsonInt(state))
    }

    /** A test whose boot check reassigns the state; opening must fail as a defect. */
    private class CheckWriteStateAtBootTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "check-write-state-boot", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = emptyList()
        override fun act(w: World<Int>, action: JsonValue) {}
        override fun check(w: World<Int>) {
            w.state = 9
        }
    }

    /** A test whose check after a step reassigns the state; the check must fail and keep state 1. */
    private class CheckWriteStateAfterStepTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "check-write-state-step", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = emptyList()
        override fun act(w: World<Int>, action: JsonValue) {
            w.state += 1
        }
        override fun check(w: World<Int>) {
            if (w.state == 1) w.state = 99
        }
        override fun encodeState(state: Int): JsonValue? = jsonObj("count" to jsonInt(state))
    }

    private data class MutableBox(var count: Int)

    /** A test whose choices mutates a mutable reference state in place. */
    private class ChoicesMutateBoxTest : TearTest<MutableBox> {
        override fun info(): TestInfo = TestInfo(id = "choices-mutate-box", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): MutableBox = MutableBox(0)
        override fun choices(w: World<MutableBox>): List<Choice> {
            w.state.count = 99
            return emptyList()
        }
        override fun act(w: World<MutableBox>, action: JsonValue) {}
        override fun encodeState(state: MutableBox): JsonValue? = jsonObj("count" to jsonInt(state.count))
    }

    /** A test whose check mutates a mutable reference state in place. */
    private class CheckMutateBoxTest : TearTest<MutableBox> {
        override fun info(): TestInfo = TestInfo(id = "check-mutate-box", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): MutableBox = MutableBox(0)
        override fun choices(w: World<MutableBox>): List<Choice> = emptyList()
        override fun act(w: World<MutableBox>, action: JsonValue) {}
        override fun check(w: World<MutableBox>) {
            w.state.count = 99
        }
        override fun encodeState(state: MutableBox): JsonValue? = jsonObj("count" to jsonInt(state.count))
    }

    /** A test whose post-step check mutates a mutable reference state in place. */
    private class CheckMutateBoxAfterStepTest : TearTest<MutableBox> {
        override fun info(): TestInfo = TestInfo(id = "check-mutate-box-step", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): MutableBox = MutableBox(0)
        override fun choices(w: World<MutableBox>): List<Choice> = emptyList()
        override fun act(w: World<MutableBox>, action: JsonValue) {
            w.state.count += 1
        }
        override fun check(w: World<MutableBox>) {
            if (w.state.count == 1) w.state.count = 99
        }
        override fun encodeState(state: MutableBox): JsonValue? = jsonObj("count" to jsonInt(state.count))
    }

    /** A test whose choices mutates mutable state and then fails an assertion. */
    private class ChoicesMutateThenFailTest : TearTest<MutableBox> {
        override fun info(): TestInfo = TestInfo(id = "choices-mutate-then-fail", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): MutableBox = MutableBox(0)
        override fun choices(w: World<MutableBox>): List<Choice> {
            w.state.count = 99
            expect(jsonInt(w.state.count), "count").toEqual(jsonInt(0))
            return emptyList()
        }
        override fun act(w: World<MutableBox>, action: JsonValue) {}
        override fun encodeState(state: MutableBox): JsonValue? = jsonObj("count" to jsonInt(state.count))
    }

    /** A test that reassigns state in choices, then asserts act still sees the original state. */
    private class ChoicesReassignThenActTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "choices-reassign-then-act", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> {
            w.state = 99
            return emptyList()
        }
        override fun act(w: World<Int>, action: JsonValue) {
            expect(jsonInt(w.state), "count").toEqual(jsonInt(0))
        }
        override fun encodeState(state: Int): JsonValue? = jsonObj("count" to jsonInt(state))
    }

    /** A test that reads the state in choices and check without writing it. */
    private class CleanReadOnlyTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "clean-read-only", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> {
            expect(jsonInt(w.state), "count").toEqual(jsonInt(0))
            return listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))
        }
        override fun act(w: World<Int>, action: JsonValue) {
            w.state += 1
            w.send("client", action)
        }
        override fun check(w: World<Int>) {
            if (w.state > 0) expect(jsonInt(w.state), "count").toEqual(jsonInt(1))
        }
        override fun encodeState(state: Int): JsonValue? = jsonObj("count" to jsonInt(state))
    }

    /** A test whose choices mutates a mutable map state exposed through JsonObject(state). */
    private class ChoicesMutateMapTest : TearTest<MutableMap<String, JsonValue>> {
        override fun info(): TestInfo = TestInfo(id = "choices-mutate-map", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): MutableMap<String, JsonValue> = mutableMapOf("count" to jsonLong(0))
        override fun choices(w: World<MutableMap<String, JsonValue>>): List<Choice> {
            w.state["count"] = jsonLong(99)
            return emptyList()
        }
        override fun act(w: World<MutableMap<String, JsonValue>>, action: JsonValue) {}
        override fun encodeState(state: MutableMap<String, JsonValue>): JsonValue? = JsonObject(state)
    }

    /** A test whose post-step check mutates a mutable map state exposed through JsonObject(state). */
    private class CheckMutateMapTest : TearTest<MutableMap<String, JsonValue>> {
        override fun info(): TestInfo = TestInfo(id = "check-mutate-map", hosts = listOf("client"))
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> CounterApp() })
        override fun state(): MutableMap<String, JsonValue> = mutableMapOf("count" to jsonLong(0))
        override fun choices(w: World<MutableMap<String, JsonValue>>): List<Choice> = emptyList()
        override fun act(w: World<MutableMap<String, JsonValue>>, action: JsonValue) {
            w.state["count"] = jsonLong((w.state["count"] as JsonLong).value + 1)
        }
        override fun check(w: World<MutableMap<String, JsonValue>>) {
            if ((w.state["count"] as JsonLong).value == 1L) w.state["count"] = jsonLong(99)
        }
        override fun encodeState(state: MutableMap<String, JsonValue>): JsonValue? = JsonObject(state)
    }

    private fun JsonObject.errorField(key: String): String =
        ((entries["error"] as JsonObject).entries[key] as JsonString).value

    private fun JsonObject.stateCount(): JsonValue =
        ((entries["state"] as JsonObject).entries["count"])!!

    @Test
    fun choicesRejectsStateReassignmentAndKeepsOriginalState() {
        val peer = Peer(listOf(ChoicesWriteStateTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertFalse("choices writing state must fail: " + chosen, chosen.bool("ok"))
        assertEquals("defect", chosen.errorField("kind"))
        assertEquals("choices is read-only", chosen.errorField("message"))

        peer.send("""{"v":4,"id":4,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val acted = json(peer.next())
        assertTrue("the act after rejected choices succeeds: " + acted, acted.bool("ok"))
        assertEquals(jsonInt(0), acted.stateCount())

        peer.send("""{"v":4,"id":5,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertTrue("the check still sees the original state 0: " + checked, checked.bool("ok"))
        assertEquals(jsonInt(0), checked.stateCount())

        close(peer, id = 6)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun checkAtBootRejectsStateReassignment() {
        val peer = Peer(listOf(CheckWriteStateAtBootTest()))
        described(peer)
        peer.send(
            """{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":["client"],"urls":{},"dataDir":"/tmp/w08","bug":null,"restart":false}""",
        )
        val opened = json(peer.next())
        assertFalse("boot check writing state must fail open: " + opened, opened.bool("ok"))
        assertEquals("defect", opened.errorField("kind"))
        assertEquals("check is read-only", opened.errorField("message"))
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun checkAfterStepRejectsStateReassignmentAndKeepsOriginalState() {
        val peer = Peer(listOf(CheckWriteStateAfterStepTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val acted = json(peer.next())
        assertTrue("act succeeds: " + acted, acted.bool("ok"))
        assertEquals(jsonInt(1), acted.stateCount())

        peer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertFalse("check writing state must fail: " + checked, checked.bool("ok"))
        assertEquals("defect", checked.errorField("kind"))
        assertEquals("check is read-only", checked.errorField("message"))
        assertEquals(jsonInt(1), checked.stateCount())

        close(peer, id = 5)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun choicesRejectsInPlaceMutationOfMutableState() {
        val peer = Peer(listOf(ChoicesMutateBoxTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertFalse("choices mutating a box in place must fail: " + chosen, chosen.bool("ok"))
        assertEquals("defect", chosen.errorField("kind"))
        assertEquals("choices is read-only", chosen.errorField("message"))

        close(peer, id = 4)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun checkRejectsInPlaceMutationOfMutableState() {
        val peer = Peer(listOf(CheckMutateBoxTest()))
        described(peer)
        peer.send(
            """{"v":4,"id":2,"op":"open","seed":"0","nowNs":"0","nodes":["client"],"urls":{},"dataDir":"/tmp/w08","bug":null,"restart":false}""",
        )
        val opened = json(peer.next())
        assertFalse("check mutating a box in place must fail open: " + opened, opened.bool("ok"))
        assertEquals("defect", opened.errorField("kind"))
        assertEquals("check is read-only", opened.errorField("message"))
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun checkAfterStepRejectsInPlaceMutationAndReportsPreHookState() {
        val peer = Peer(listOf(CheckMutateBoxAfterStepTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val acted = json(peer.next())
        assertTrue("act succeeds: " + acted, acted.bool("ok"))
        assertEquals(jsonInt(1), acted.stateCount())

        peer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertFalse("check mutating a box in place must fail: " + checked, checked.bool("ok"))
        assertEquals("defect", checked.errorField("kind"))
        assertEquals("check is read-only", checked.errorField("message"))
        assertEquals("the error reply carries the pre-hook state", jsonInt(1), checked.stateCount())

        close(peer, id = 5)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun choicesMutateThenThrowKeepsTheTestFailure() {
        val peer = Peer(listOf(ChoicesMutateThenFailTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertFalse("choices failing after mutation must fail: " + chosen, chosen.bool("ok"))
        assertEquals("assert", chosen.errorField("kind"))
        val error = chosen.entries["error"] as JsonObject
        assertEquals("count: 99 != 0", (error.entries["message"] as JsonString).value)
        val failure = error.entries["failure"] as JsonObject
        assertEquals("count", (failure.entries["name"] as JsonString).value)
        assertEquals(jsonInt(0), failure.entries["expected"])
        assertEquals(jsonInt(99), failure.entries["observed"])
        assertEquals("99 != 0", (failure.entries["message"] as JsonString).value)

        close(peer, id = 4)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun rejectedChoicesStateReassignmentLeavesLaterActAtOriginalState() {
        val peer = Peer(listOf(ChoicesReassignThenActTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertFalse("choices writing state must fail: " + chosen, chosen.bool("ok"))
        assertEquals("defect", chosen.errorField("kind"))
        assertEquals("choices is read-only", chosen.errorField("message"))

        peer.send("""{"v":4,"id":4,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val acted = json(peer.next())
        assertTrue("the following act still sees state 0: " + acted, acted.bool("ok"))
        assertEquals(jsonInt(0), acted.stateCount())

        close(peer, id = 5)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun cleanReadOnlyChoicesAndCheckPass() {
        val peer = Peer(listOf(CleanReadOnlyTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertTrue("clean choices pass: " + chosen, chosen.bool("ok"))

        peer.send("""{"v":4,"id":4,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val acted = json(peer.next())
        assertTrue("act updates state: " + acted, acted.bool("ok"))
        assertEquals(jsonInt(1), acted.stateCount())

        peer.send("""{"v":4,"id":5,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(peer.next())
        assertTrue("clean check passes: " + checked, checked.bool("ok"))
        assertEquals(jsonInt(1), checked.stateCount())

        close(peer, id = 6)
        peer.endInput()
        peer.awaitExit()
    }

    @Test
    fun mutableMapStateMutationIsDetectedWithoutAliasing() {
        val choicesPeer = Peer(listOf(ChoicesMutateMapTest()))
        described(choicesPeer)
        open(choicesPeer, id = 2)

        choicesPeer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(choicesPeer.next())
        assertFalse("choices mutating a map in place must fail: " + chosen, chosen.bool("ok"))
        assertEquals("defect", chosen.errorField("kind"))
        assertEquals("choices is read-only", chosen.errorField("message"))
        assertEquals("the error reply carries the pre-hook state", jsonInt(0), chosen.stateCount())

        close(choicesPeer, id = 4)
        choicesPeer.endInput()
        choicesPeer.awaitExit()

        val checkPeer = Peer(listOf(CheckMutateMapTest()))
        described(checkPeer)
        open(checkPeer, id = 2)

        checkPeer.send("""{"v":4,"id":3,"op":"act","node":"client","nowNs":"0","action":{"inc":1},"schedules":{}}""")
        val acted = json(checkPeer.next())
        assertTrue("act succeeds: " + acted, acted.bool("ok"))
        assertEquals(jsonInt(1), acted.stateCount())

        checkPeer.send("""{"v":4,"id":4,"op":"check","nowNs":"0","calls":[]}""")
        val checked = json(checkPeer.next())
        assertFalse("check mutating a map in place must fail: " + checked, checked.bool("ok"))
        assertEquals("defect", checked.errorField("kind"))
        assertEquals("check is read-only", checked.errorField("message"))
        assertEquals("the error reply carries the pre-hook state", jsonInt(1), checked.stateCount())

        close(checkPeer, id = 5)
        checkPeer.endInput()
        checkPeer.awaitExit()
    }

    @Test
    fun choicesMutateThenThrowReportsPreHookState() {
        val peer = Peer(listOf(ChoicesMutateThenFailTest()))
        described(peer)
        open(peer, id = 2)

        peer.send("""{"v":4,"id":3,"op":"choices","nowNs":"0","calls":[]}""")
        val chosen = json(peer.next())
        assertFalse("choices failing after mutation must fail: " + chosen, chosen.bool("ok"))
        assertEquals("assert", chosen.errorField("kind"))
        val error = chosen.entries["error"] as JsonObject
        val failure = error.entries["failure"] as JsonObject
        assertEquals("count", (failure.entries["name"] as JsonString).value)
        assertEquals(
            "the error reply carries the pre-hook state, not 99",
            jsonInt(0),
            chosen.stateCount(),
        )

        close(peer, id = 4)
        peer.endInput()
        peer.awaitExit()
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
        assertEquals(4, (parsed.entries["v"] as JsonLong).value.toInt())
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

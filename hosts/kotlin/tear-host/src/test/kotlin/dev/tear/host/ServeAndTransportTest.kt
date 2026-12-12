package dev.tear.host

import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonParser
import dev.tear.host.json.JsonValue
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonObj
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

package dev.tear.host

import dev.tear.host.json.JsonNull
import dev.tear.host.json.JsonObject
import dev.tear.host.json.JsonParser
import dev.tear.host.json.JsonString
import dev.tear.host.json.JsonValue
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonObj
import dev.tear.host.json.jsonStr
import dev.tear.host.wire.TestInfo
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetAddress
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.SocketTimeoutException
import java.util.concurrent.TimeUnit

/**
 * The channel [Transports.openEnvironment] picks, target parsing parity with the Rust and
 * TypeScript helpers, direct [TcpTransport] behaviour, and real loopback TCP dial-in through
 * [Transports.openEnvironment] and [serveTests] with `TEAR_SOCKET`.
 */
class TransportTest {
    private fun env(vararg pairs: Pair<String, String>): (String) -> String? {
        val values = pairs.toMap()
        return { values[it] }
    }

    private fun json(line: String): JsonObject =
        JsonParser.parse(line.trimEnd('\n')) as JsonObject

    private fun stringField(obj: JsonObject, name: String): String? =
        (obj.entries[name] as? JsonString)?.value

    private fun readLine(reader: BufferedReader): String =
        reader.readLine() ?: throw AssertionError("closed the connection early")

    private fun writeLine(out: OutputStream, line: String) {
        out.write((line + "\n").toByteArray(Charsets.UTF_8))
        out.flush()
    }

    // ---- the channel environment chooses -------------------------------------------------

    @Test
    fun aSetButUnusableChannelFdsIsAnErrorNamingTheDescriptors() {
        val error = assertThrows(IOException::class.java) {
            Transports.openEnvironment(env("TEAR_CHANNEL_FDS" to "999999,999998"))
        }
        assertTrue("names the descriptors: " + error.message, error.message.orEmpty().contains("999999,999998"))
    }

    @Test
    fun anUnparseableChannelFdsIsAnError() {
        val error = assertThrows(IOException::class.java) {
            Transports.openEnvironment(env("TEAR_CHANNEL_FDS" to "3"))
        }
        assertTrue("names the value: " + error.message, error.message.orEmpty().contains("3"))
    }

    @Test
    fun withoutAChannelTheHostUsesStdio() {
        val side = Transports.openEnvironment(env())
        try {
            assertTrue("stdio when nothing is set: " + side.description, side.description == "stdio")
        } finally {
            side.close()
        }
    }

    // ---- parseTarget: valid targets and loopback parity ----------------------------------

    @Test
    fun parseTargetAcceptsLoopbackTcpIpv6LocalhostAndUnixPaths() {
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("127.0.0.1:9000"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("tcp://127.0.0.1:9000"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("tcp://127.0.0.1:9000/"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("127.0.0.1:9000/"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 0), parseTarget("127.0.0.1:0"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("localhost:9000"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("tcp://LOCALHOST:9000"))
        assertEquals(HostTarget.Tcp("::1", 9000), parseTarget("[::1]:9000"))
        assertEquals(HostTarget.Tcp("::1", 9000), parseTarget("tcp://[::1]:9000"))
        assertEquals(HostTarget.Tcp("::1", 9000), parseTarget("::1:9000"))
        assertEquals(HostTarget.Tcp("::1", 9000), parseTarget("tcp://::1:9000"))
        assertEquals(HostTarget.Tcp("::1", 0), parseTarget("::1:0"))
        assertEquals(HostTarget.Unix("/tmp/host.sock"), parseTarget("/tmp/host.sock"))
        assertEquals(HostTarget.Unix("/tmp/tear:1"), parseTarget("/tmp/tear:1"))
        assertEquals(HostTarget.Unix("/tmp/host.sock"), parseTarget("unix:///tmp/host.sock"))
        assertEquals(HostTarget.Unix("./host.sock"), parseTarget("./host.sock"))
        assertEquals(HostTarget.Unix("C:\\tmp\\host.sock"), parseTarget("C:\\tmp\\host.sock"))
        assertEquals(HostTarget.Unix("a:b"), parseTarget("a:b"))
        assertEquals(HostTarget.Unix("[sock]"), parseTarget("[sock]"))
    }

    @Test
    fun parseTargetRejectsNonLoopbackTcpAddresses() {
        for (raw in listOf(
            "192.168.1.1:1",
            "192.168.1.5:9000",
            "0.0.0.0:9000",
            "example.com:80",
            "tcp://example.com:80",
            "tcp://0.0.0.0:9999",
            "[::2]:9000",
            "tcp://[fe80::1]:9000",
            "fe80::1:9000",
            "2001:db8::1:9000",
            "tcp://fe80::1:9000",
            "tcp://2001:db8::1:9000",
        )) {
            val error = assertThrows("expected $raw to be refused", IllegalArgumentException::class.java) {
                parseTarget(raw)
            }
            val message = error.message.orEmpty()
            assertTrue("names the target: $message", message.contains(raw))
            assertTrue("names loopback: $message", message.contains("loopback"))
        }
    }

    @Test
    fun parseTargetRejectsMalformedPortsInsteadOfTreatingThemAsUnixPaths() {
        for (raw in listOf(
            "127.0.0.1:99999",
            "127.0.0.1:70000",
            "[::1]:99999",
            "tcp://127.0.0.1",
            "tcp://127.0.0.1:bad",
            "tcp://127.0.0.1:",
            "tcp://127.0.0.1:abc",
            "tcp://127.0.0.1:70000",
            "tcp://[::1]:bad",
            "tcp://[::1]:70000",
            "::1:99999",
            "tcp://::1:99999",
            "tcp://zz::1:9000",
            "tcp://bad",
            "tcp://",
        )) {
            val error = assertThrows("expected $raw to be refused", IllegalArgumentException::class.java) {
                parseTarget(raw)
            }
            val message = error.message.orEmpty()
            assertTrue("names the target: $message", message.contains(raw))
            assertTrue("explains the address or port: $message", message.contains("port") || message.contains("TCP"))
        }
        assertThrows(IllegalArgumentException::class.java) { parseTarget("") }
        // Without tcp://, a value without a numeric-port HOST:PORT is a path, not a broken
        // address: a relative name or bracket literal can contain a colon.
        for (raw in listOf("127.0.0.1:abc", "127.0.0.1:", "[::1]:bad")) {
            assertEquals(HostTarget.Unix(raw), parseTarget(raw))
        }
    }

    // ---- TcpTransport directly -----------------------------------------------------------

    @Test
    fun tcpTransportSaysHelloWithTheTokenAndReadsAndWritesFrames() {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 10_000
        val transport = TcpTransport(
            "127.0.0.1",
            server.localPort,
            helloName = "api",
            helloToken = "0a1b2c3d",
        )
        assertEquals("tcp 127.0.0.1:" + server.localPort, transport.description)
        val side = transport.open()
        try {
            server.accept().use { socket ->
                socket.soTimeout = 10_000
                val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                val hello = json(readLine(reader))
                assertEquals(4L, (hello.entries["v"] as dev.tear.host.json.JsonLong).value)
                assertEquals("host", stringField(hello, "hello"))
                assertEquals("api", stringField(hello, "name"))
                assertEquals("0a1b2c3d", stringField(hello, "token"))

                writeLine(socket.getOutputStream(), "{\"v\":4,\"id\":1,\"ok\":true}")
                assertEquals("{\"v\":4,\"id\":1,\"ok\":true}", side.readLine())

                side.write("{\"v\":4,\"id\":1,\"op\":\"describe\"}\n")
                side.flush()
                assertEquals("{\"v\":4,\"id\":1,\"op\":\"describe\"}", readLine(reader))
            }
        } finally {
            side.close()
            server.close()
        }
    }

    @Test
    fun tcpTransportWithoutAHelloNameSendsNoHello() {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 10_000
        val side = TcpTransport("127.0.0.1", server.localPort, helloName = null).open()
        try {
            server.accept().use { socket ->
                socket.soTimeout = 300
                val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                val noHello = runCatching { reader.readLine() }
                val error = noHello.exceptionOrNull()
                assertTrue("expected no hello bytes, got " + noHello.getOrNull(), error is SocketTimeoutException)
                writeLine(socket.getOutputStream(), "{\"v\":4,\"id\":1,\"ok\":true}")
                assertEquals("{\"v\":4,\"id\":1,\"ok\":true}", side.readLine())
            }
        } finally {
            side.close()
            server.close()
        }
    }

    @Test
    fun tcpTransportRefusesAConnectionWithoutAListener() {
        val bound = Socket()
        bound.bind(InetSocketAddress("127.0.0.1", 0))
        try {
            val transport = TcpTransport("127.0.0.1", bound.localPort, connectTimeoutMs = 500)
            assertThrows(IOException::class.java) { transport.open() }
        } finally {
            bound.close()
        }
    }

    // ---- openEnvironment with TEAR_SOCKET over loopback TCP ------------------------------

    @Test
    fun openEnvironmentDialsTearSocketOverLoopbackTcp() {
        for (target in listOf(
            { port: Int -> "127.0.0.1:" + port },
            { port: Int -> "tcp://127.0.0.1:" + port },
        )) {
            val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
            server.soTimeout = 10_000
            val side = Transports.openEnvironment(
                env(
                    "TEAR_SOCKET" to target(server.localPort),
                    "TEAR_HOST" to "api",
                    "TEAR_SOCKET_TOKEN" to "0a1b2c3d",
                ),
            )
            try {
                assertEquals("tcp 127.0.0.1:" + server.localPort, side.description)
                server.accept().use { socket ->
                    socket.soTimeout = 10_000
                    val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                    val hello = json(readLine(reader))
                    assertEquals("host", stringField(hello, "hello"))
                    assertEquals("api", stringField(hello, "name"))
                    assertEquals("0a1b2c3d", stringField(hello, "token"))

                    writeLine(socket.getOutputStream(), "{\"v\":4,\"id\":1,\"ok\":true}")
                    assertEquals("{\"v\":4,\"id\":1,\"ok\":true}", side.readLine())
                    side.write("{\"v\":4,\"id\":1,\"op\":\"describe\"}\n")
                    side.flush()
                    assertEquals("{\"v\":4,\"id\":1,\"op\":\"describe\"}", readLine(reader))
                }
            } finally {
                side.close()
                server.close()
            }
        }
    }

    @Test
    fun openEnvironmentOmitsTheTokenWhenNoneIsSet() {
        val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
        server.soTimeout = 10_000
        val side = Transports.openEnvironment(
            env("TEAR_SOCKET" to "127.0.0.1:" + server.localPort),
        )
        try {
            server.accept().use { socket ->
                socket.soTimeout = 10_000
                val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                val hello = json(readLine(reader))
                assertEquals("main", stringField(hello, "name"))
                assertNull("no token is sent without one", hello.entries["token"])
            }
        } finally {
            side.close()
            server.close()
        }
    }

    // ---- serveTests dials in from TEAR_SOCKET (full round trip) -------------------------

    private class EnvCounterApp : TearHostApp {
        var count = 0
            private set

        override fun act(action: JsonValue): JsonValue {
            count += 1
            return jsonInt(count)
        }

        override fun observe(): JsonValue = jsonInt(count)
    }

    private class EnvCounterTest : TearTest<Int> {
        override fun info(): TestInfo = TestInfo(id = "env-counter", hosts = listOf("client"), maxSteps = 3)
        override fun hosts(): Map<String, (HostCtx) -> TearHostApp> = mapOf("client" to { _ -> EnvCounterApp() })
        override fun state(): Int = 0
        override fun choices(w: World<Int>): List<Choice> = listOf(Choice.Exact(jsonObj("inc" to jsonInt(1))))
        override fun act(w: World<Int>, action: JsonValue) {
            w.send("client", action)
        }

        override fun reply(w: World<Int>, sent: Sent, reply: JsonValue) {
            expect(jsonStr(sent.host), "reply-host").toEqual(jsonStr("client"))
            expect(reply, "reply").toEqual(jsonInt(1))
            w.state = 1
        }

        override fun check(w: World<Int>) {
            if (w.state > 0) {
                expect(jsonInt(w.state), "count").toEqual(jsonInt(1))
                expect(jsonInt(w.app<EnvCounterApp>("client").count), "app-count").toEqual(jsonInt(1))
                expect(w.snapshot("client") ?: JsonNull, "snapshot").toEqual(jsonInt(1))
            }
        }
    }

    /** Entry point run in a child JVM so `serveTests` reads `TEAR_SOCKET` from its environment. */
    object ServeTestsFromEnvMain {
        @JvmStatic
        fun main(args: Array<String>) {
            serveTests(listOf(EnvCounterTest()))
        }
    }

    @Test
    fun serveTestsDialsFromTearSocketEnvironmentAndServesOverLoopbackTcp() {
        for (target in listOf(
            { port: Int -> "127.0.0.1:" + port },
            { port: Int -> "tcp://127.0.0.1:" + port },
        )) {
            val server = ServerSocket(0, 1, InetAddress.getLoopbackAddress())
            server.soTimeout = 20_000
            val java = File(System.getProperty("java.home"), "bin/java").absolutePath
            val process = ProcessBuilder(
                java,
                "-cp",
                System.getProperty("java.class.path"),
                ServeTestsFromEnvMain::class.java.name,
            ).redirectErrorStream(true).apply {
                environment()["TEAR_SOCKET"] = target(server.localPort)
                environment()["TEAR_SOCKET_TOKEN"] = "0a1b2c3d"
                environment()["TEAR_HOST"] = "api"
            }.start()
            try {
                server.accept().use { socket ->
                    socket.soTimeout = 20_000
                    val reader = BufferedReader(InputStreamReader(socket.getInputStream(), Charsets.UTF_8))
                    val out = socket.getOutputStream()
                    val hello = json(readLine(reader))
                    assertEquals("host", stringField(hello, "hello"))
                    assertEquals("api", stringField(hello, "name"))
                    assertEquals("0a1b2c3d", stringField(hello, "token"))

                    writeLine(out, "{\"v\":4,\"id\":1,\"op\":\"describe\"}")
                    val describe = json(readLine(reader))
                    assertTrue("describe ok: " + describe, describe.entries["ok"] == dev.tear.host.json.JsonBool(true))

                    writeLine(
                        out,
                        "{\"v\":4,\"id\":2,\"op\":\"open\",\"seed\":\"0\",\"nowNs\":\"0\",\"nodes\":[\"client\"],\"urls\":{},\"dataDir\":\"/tmp/tear\",\"bug\":null,\"restart\":false}",
                    )
                    val opened = json(readLine(reader))
                    assertTrue("open ok: " + opened, opened.entries["ok"] == dev.tear.host.json.JsonBool(true))

                    writeLine(
                        out,
                        "{\"v\":4,\"id\":3,\"op\":\"act\",\"node\":\"client\",\"nowNs\":\"0\",\"action\":{\"inc\":1},\"schedules\":{}}",
                    )
                    val acted = json(readLine(reader))
                    assertTrue("act ok: " + acted, acted.entries["ok"] == dev.tear.host.json.JsonBool(true))

                    writeLine(out, "{\"v\":4,\"id\":4,\"op\":\"reply\",\"node\":\"client\",\"nowNs\":\"0\",\"calls\":[]}")
                    val replied = json(readLine(reader))
                    assertTrue("reply ok: " + replied, replied.entries["ok"] == dev.tear.host.json.JsonBool(true))

                    writeLine(out, "{\"v\":4,\"id\":5,\"op\":\"settle\",\"node\":\"client\",\"nowNs\":\"0\"}")
                    val settled = json(readLine(reader))
                    assertTrue("settle ok: " + settled, settled.entries["ok"] == dev.tear.host.json.JsonBool(true))
                    assertEquals(jsonInt(1), settled.entries["result"])

                    writeLine(out, "{\"v\":4,\"id\":6,\"op\":\"check\",\"nowNs\":\"0\",\"calls\":[]}")
                    val checked = json(readLine(reader))
                    assertTrue("check ok: " + checked, checked.entries["ok"] == dev.tear.host.json.JsonBool(true))

                    writeLine(out, "{\"v\":4,\"id\":7,\"op\":\"close\"}")
                    val closed = json(readLine(reader))
                    assertTrue("close ok: " + closed, closed.entries["ok"] == dev.tear.host.json.JsonBool(true))
                }
                assertTrue("the host exits once tear hangs up", process.waitFor(20, TimeUnit.SECONDS))
                assertEquals(0, process.exitValue())
                assertFalse("the host returned cleanly", process.isAlive)
            } finally {
                process.destroyForcibly()
                server.close()
            }
        }
    }
}

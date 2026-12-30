package dev.tear.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException
import java.net.InetSocketAddress
import java.net.Socket

/**
 * The channel [Transports.openEnvironment] picks: a set [TEAR_CHANNEL_FDS] is the channel tear
 * handed this process, so it is either opened or the host fails, never quietly replaced by stdio
 * (where tear attached /dev/null and the host would exit 0 without reporting a broken channel).
 */
class TransportTest {
    private fun env(vararg pairs: Pair<String, String>): (String) -> String? {
        val values = pairs.toMap()
        return { values[it] }
    }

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

    // ---- strict UTF-8 line decoding parity ----------------------------------------------

    @Test
    fun invalidUtf8FrameIsRefusedInsteadOfReplaced() {
        val input = "{\"ok\":true}\n{\"a\":\"".toByteArray(Charsets.UTF_8) +
            byteArrayOf(0xFF.toByte(), 0x22, 0x7D, 0x0A) +
            "{\"after\":true}\n".toByteArray(Charsets.UTF_8)
        val reader = BoundedLineReader(ByteArrayInputStream(input))
        assertEquals("{\"ok\":true}", reader.readLine())
        assertThrows(IOException::class.java) { reader.readLine() }
    }

    @Test
    fun validUtf8AndLineFramingArePreserved() {
        val input = ("first\r\n\ncaf\u00e9 \uD83D\uDE00\nlast").toByteArray(Charsets.UTF_8)
        val reader = BoundedLineReader(ByteArrayInputStream(input))
        assertEquals("first", reader.readLine())
        assertEquals("caf\u00e9 \uD83D\uDE00", reader.readLine())
        assertEquals("last", reader.readLine())
        assertNull(reader.readLine())
    }

    // ---- TEAR_CHANNEL_ADDR is usable or an error, never a fallthrough ----------------------

    @Test
    fun aSetButUnusableChannelAddrIsAnErrorNamingTheValue() {
        for (raw in listOf("/tmp/tear-channel.sock", "127.0.0.1:99999", "bad", "tcp://")) {
            val error = assertThrows("expected $raw to fail", IOException::class.java) {
                Transports.openEnvironment(env("TEAR_CHANNEL_ADDR" to raw))
            }
            val message = error.message.orEmpty()
            assertTrue("names TEAR_CHANNEL_ADDR: " + message, message.contains("TEAR_CHANNEL_ADDR"))
            assertTrue("names the value $raw: " + message, message.contains(raw))
        }
    }

    @Test
    fun aChannelAddrThatCannotConnectNamesTheValue() {
        val bound = Socket()
        bound.bind(InetSocketAddress("127.0.0.1", 0))
        try {
            val raw = "127.0.0.1:" + bound.localPort
            val error = assertThrows(IOException::class.java) {
                Transports.openEnvironment(env("TEAR_CHANNEL_ADDR" to raw))
            }
            val message = error.message.orEmpty()
            assertTrue("names TEAR_CHANNEL_ADDR: " + message, message.contains("TEAR_CHANNEL_ADDR"))
            assertTrue("names the value $raw: " + message, message.contains(raw))
        } finally {
            bound.close()
        }
    }

    // ---- parseTarget: loopback TCP, paths and trailing slash parity -----------------------

    @Test
    fun parseTargetFollowsTheLoopbackAndPathRules() {
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("127.0.0.1:9000"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("127.0.0.1:9000/"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("tcp://127.0.0.1:9000/"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("localhost:9000"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 9000), parseTarget("tcp://LOCALHOST:9000"))
        assertEquals(HostTarget.Tcp("127.0.0.2", 9000), parseTarget("127.0.0.2:9000"))
        assertEquals(HostTarget.Tcp("127.0.0.1", 0), parseTarget("127.0.0.1:0"))
        assertEquals(HostTarget.Tcp("::1", 9000), parseTarget("[::1]:9000"))
        assertEquals(HostTarget.Tcp("::1", 9000), parseTarget("tcp://[::1]:9000/"))
        assertEquals(HostTarget.Tcp("::1", 9000), parseTarget("::1:9000"))
        assertEquals(HostTarget.Unix("~tear:9000"), parseTarget("~tear:9000"))
        assertEquals(HostTarget.Unix("./tear:9000"), parseTarget("./tear:9000"))
        assertEquals(HostTarget.Unix("/tmp/tear:9000"), parseTarget("/tmp/tear:9000"))
        assertEquals(HostTarget.Unix("/tmp/tear:9000/"), parseTarget("/tmp/tear:9000/"))
        assertEquals(HostTarget.Unix("a:b"), parseTarget("a:b"))
        assertEquals(HostTarget.Unix("C:\\tmp\\tear.sock"), parseTarget("C:\\tmp\\tear.sock"))
        assertEquals(HostTarget.Unix("/tmp/host.sock"), parseTarget("unix:///tmp/host.sock"))
        for (path in listOf(
            "D:\\tmp\\tear:1",
            "C:\\Users\\me\\a:1234",
            "dir\\tear:1",
            "D:tear:1",
            "D:1234",
            "d:1234",
            "D:99999",
            "a:1234",
            ".tear:1",
        )) {
            assertEquals("path $path", HostTarget.Unix(path), parseTarget(path))
        }
    }

    @Test
    fun parseTargetRejectsNonLoopbackAndMalformedTcpAddresses() {
        for (raw in listOf(
            "8.8.8.8:9000",
            "8.8.8.8:9000/",
            "example.com:80",
            "tcp://example.com:80",
            "tcp://D:1234",
            "\u00e9:1234",
            "0127.0.0.1:80",
            "tcp://0127.0.0.1:80",
            "127.00.0.1:80",
            "10.0.2.2:9000",
            "tcp://10.0.2.2:9000",
            "0.0.0.0:9000",
            "[::2]:9000",
            "[::1:9000",
            "tcp://[fe80::1]:9000",
            "tcp://~tear:9000",
            "127.0.0.1:99999",
            "tcp://127.0.0.1:99999",
            "tcp://127.0.0.1:",
            "tcp://127.0.0.1:abc",
            "tcp://localhost",
            "tcp://",
        )) {
            val error = assertThrows("expected $raw to be refused", IllegalArgumentException::class.java) {
                parseTarget(raw)
            }
            assertTrue("names the target $raw: " + error.message, error.message.orEmpty().contains(raw))
        }
    }

    @Test
    fun parseTargetRejectsIPv4MappedLoopbackHosts() {
        for (raw in listOf(
            "[::ffff:127.0.0.1]:9000",
            "tcp://[::ffff:127.0.0.1]:9000",
            "[::ffff:7f00:1]:9000",
            "tcp://[::ffff:7f00:1]:9000",
        )) {
            val error = assertThrows("expected $raw to be refused", IllegalArgumentException::class.java) {
                parseTarget(raw)
            }
            assertTrue("names the target $raw: " + error.message, error.message.orEmpty().contains(raw))
        }
    }
}

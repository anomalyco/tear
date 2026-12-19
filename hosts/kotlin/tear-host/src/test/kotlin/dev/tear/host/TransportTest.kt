package dev.tear.host

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.IOException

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
}

package dev.tear.host

import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test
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
}

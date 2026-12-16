package dev.tear.host.android

import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

class TearAndroidHostRunnerTest {

    @Test
    fun unstartedRunnerIsNotRunning() {
        val runner = TearAndroidHostRunner(emptyList())
        assertFalse(runner.isRunning)
        assertNull(runner.address)
    }

    @Test(timeout = 2_000)
    fun awaitWithoutStartThrowsImmediately() {
        val runner = TearAndroidHostRunner(emptyList())
        try {
            runner.await()
            fail("await should throw when the runner never started")
        } catch (expected: IllegalStateException) {
            val message = expected.message ?: ""
            assertTrue("message should name start: " + message, message.contains("start"))
            assertTrue("message should name tear_socket: " + message, message.contains("tear_socket"))
            assertTrue("message should name tear.addr: " + message, message.contains("tear.addr"))
            assertTrue("message should name tear.port: " + message, message.contains("tear.port"))
        }
    }
}

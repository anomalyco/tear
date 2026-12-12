package dev.tear.host

import dev.tear.host.json.jsonInt
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * Failure messages: a mismatch reads `observed != expected` as the Rust helper writes it, and a
 * known bug carries its issue only when it has one.
 */
class FailureTest {

    @Test
    fun aMismatchReadsObservedThenExpected() {
        val failure = TestFailure.mismatch("count", expected = jsonInt(1), observed = jsonInt(2))
        assertEquals("2 != 1", failure.wire.message)
    }

    @Test
    fun aKnownBugDropsAnEmptyIssue() {
        assertEquals("TICKET-1", TestFailure.knownBug("abort", issue = "TICKET-1").wire.issue)
        assertNull(TestFailure.knownBug("abort", issue = "").wire.issue)
        assertNull(TestFailure.knownBug("abort").wire.issue)
    }
}

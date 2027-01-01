package dev.tear.host

import dev.tear.host.wire.DEFAULT_MAX_REASSEMBLED_BYTES
import dev.tear.host.wire.FrameReassembler
import dev.tear.host.wire.MAX_CHUNKS_PER_FRAME
import dev.tear.host.wire.MAX_FRAME_BYTES
import dev.tear.host.wire.MAX_IN_FLIGHT_STREAMS
import dev.tear.host.wire.WireProtocolException
import dev.tear.host.wire.encodeChunkedFrame
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assert.fail
import org.junit.Test

/**
 * The chunked frame envelope (`{"v":4,"chunk":{id,seq,total,data}}`) that lets a host send a
 * frame larger than the 1 MiB line limit. Every rule the Rust reassembler enforces is pinned
 * here, including the ones a hostile or broken peer can trip.
 */
class ChunkingTest {

    /** A JSON line of exactly `size` bytes, ending in a newline. */
    private fun frameOfSize(size: Int): String {
        require(size >= 9)
        val body = "{\"p\":\"" + "a".repeat(size - 9) + "\"}\n"
        assertEquals(size, body.toByteArray(Charsets.UTF_8).size)
        return body
    }

    private fun envelope(id: String, seq: Int, total: Int, data: String): String =
        "{\"v\":4,\"chunk\":{\"id\":\"" + id + "\",\"seq\":" + seq + ",\"total\":" + total + ",\"data\":\"" + data + "\"}}\n"

    @Test
    fun aFrameWithinTheLimitIsOneLineUnchanged() {
        val frame = frameOfSize(MAX_FRAME_BYTES - 1)
        val lines = encodeChunkedFrame(frame, 1)
        assertEquals(1, lines.size)
        assertEquals(frame, lines[0])
    }

    @Test
    fun aFrameOverTheLimitSplitsIntoBoundedChunksAndReassembles() {
        val frame = frameOfSize(MAX_FRAME_BYTES + 1)
        val lines = encodeChunkedFrame(frame, 42)
        assertTrue("a 1 MiB + 1 frame needs more than one chunk", lines.size > 1)
        assertTrue(lines.all { it.toByteArray(Charsets.UTF_8).size <= MAX_FRAME_BYTES })

        val reassembler = FrameReassembler()
        var assembled: String? = null
        for ((i, chunk) in lines.withIndex()) {
            val out = reassembler.pushLine(chunk)
            if (i < lines.size - 1) assertNull("chunk $i is not the frame yet", out)
            assembled = out ?: assembled
        }
        assertEquals(frame, assembled)
        assertEquals(0, reassembler.inFlightCount)
    }

    @Test
    fun chunksCarryTheProtocolVersionAndTheirSequence() {
        val frame = frameOfSize(MAX_FRAME_BYTES + 1)
        val lines = encodeChunkedFrame(frame, 7)
        val total = lines.size
        for ((seq, chunk) in lines.withIndex()) {
            val trimmed = chunk.trimEnd('\n')
            assertTrue(trimmed.startsWith("{\"v\":4,\"chunk\":{\"id\":\"7\",\"seq\":$seq,\"total\":$total,\"data\":\""))
        }
    }

    @Test
    fun twoStreamsInterleaveWithoutMixing() {
        val limit = 512
        val first = frameOfSize(limit + 300)
        val second = frameOfSize(limit + 500)
        val firstChunks = encodeChunkedFrame(first, 1, limit)
        val secondChunks = encodeChunkedFrame(second, 2, limit)
        assertTrue(firstChunks.size > 1 && secondChunks.size > 1)

        val reassembler = FrameReassembler(maxFrameBytes = limit)
        val done = mutableMapOf<Long, String>()
        var i = 0
        var j = 0
        while (i < firstChunks.size || j < secondChunks.size) {
            if (i < firstChunks.size) {
                reassembler.pushLine(firstChunks[i])?.let { done[1L] = it }
                i++
            }
            if (j < secondChunks.size) {
                reassembler.pushLine(secondChunks[j])?.let { done[2L] = it }
                j++
            }
        }
        assertEquals(first, done[1L])
        assertEquals(second, done[2L])
        assertEquals(0, reassembler.inFlightCount)
    }

    @Test
    fun sixteenStreamsAreTrackedAndTheSeventeenthIsRefused() {
        val reassembler = FrameReassembler()
        for (id in 1..MAX_IN_FLIGHT_STREAMS) {
            assertNull(reassembler.pushLine(envelope(id.toString(), 0, 2, "eA==")))
        }
        assertEquals(MAX_IN_FLIGHT_STREAMS, reassembler.inFlightCount)
        try {
            reassembler.pushLine(envelope((MAX_IN_FLIGHT_STREAMS + 1).toString(), 0, 2, "eA=="))
            fail("a 17th in-flight stream was accepted")
        } catch (expected: IllegalArgumentException) {
            assertTrue(expected.message!!.contains("in-flight"))
        }
    }

    @Test
    fun aRepeatedSequenceNumberIsRefused() {
        val reassembler = FrameReassembler()
        assertNull(reassembler.pushLine(envelope("1", 0, 3, "eA==")))
        try {
            reassembler.pushLine(envelope("1", 0, 3, "eA=="))
            fail("a duplicate seq was accepted")
        } catch (expected: IllegalArgumentException) {
        }
    }

    @Test
    fun aTotalThatChangesMidStreamIsRefused() {
        val reassembler = FrameReassembler()
        assertNull(reassembler.pushLine(envelope("1", 0, 3, "eA==")))
        try {
            reassembler.pushLine(envelope("1", 1, 4, "eA=="))
            fail("a changed total was accepted")
        } catch (expected: IllegalArgumentException) {
        }
    }

    @Test
    fun badBase64IsRefused() {
        for (data in listOf("!!!!", "eA", "eA===", "e A=")) {
            val reassembler = FrameReassembler()
            try {
                reassembler.pushLine(envelope("1", 0, 2, data))
                fail("bad base64 was accepted: " + data)
            } catch (expected: IllegalArgumentException) {
            }
        }
    }

    @Test
    fun aStreamTruncatedAtEofIsRefused() {
        val reassembler = FrameReassembler()
        assertNull(reassembler.pushLine(envelope("1", 0, 2, "eA==")))
        try {
            reassembler.finish()
            fail("finish() accepted an incomplete stream")
        } catch (expected: IllegalArgumentException) {
            assertTrue(expected.message!!.contains("1"))
        }
    }

    @Test
    fun sequenceAndTotalRangesAreChecked() {
        fun bad(seq: Int, total: Int, data: String = "eA==") {
            try {
                FrameReassembler().pushLine(envelope("1", seq, total, data))
                fail("accepted seq=$seq total=$total")
            } catch (expected: IllegalArgumentException) {
            }
        }
        bad(0, 0)
        bad(3, 3)
        bad(0, MAX_CHUNKS_PER_FRAME + 1)
        // A multi-chunk frame may not carry an empty part.
        bad(0, 2, "")
    }

    @Test
    fun oversizedChunkTotalIsReportedBeforeCheckingSequence() {
        val error = assertThrows(WireProtocolException::class.java) {
            FrameReassembler().pushLine("""{"v":4,"chunk":{"id":"1","seq":0,"total":4294967295,"data":"eA=="}}""")
        }
        assertEquals("chunk: 'total' 4294967295 exceeds limit $MAX_CHUNKS_PER_FRAME", error.message)
    }

    @Test
    fun outOfRangeChunkSequenceIsReportedAsU32() {
        val error = assertThrows(WireProtocolException::class.java) {
            FrameReassembler().pushLine("""{"v":4,"chunk":{"id":"1","seq":4294967295,"total":2,"data":"eA=="}}""")
        }
        assertEquals("chunk: seq 4294967295 is out of range for total 2", error.message)
    }

    @Test
    fun unsupportedChunkVersionIsReportedAsU32() {
        val error = assertThrows(WireProtocolException::class.java) {
            FrameReassembler().pushLine("""{"v":4294967295,"chunk":{"id":"1","seq":0,"total":2,"data":"eA=="}}""")
        }
        assertEquals("unsupported protocol version: 4294967295 (expected 4)", error.message)
    }

    @Test
    fun aLineThatIsNotAnEnvelopePassesStraightThrough() {
        val reassembler = FrameReassembler()
        val plain = "{\"v\":4,\"id\":1,\"op\":\"describe\"}\n"
        assertEquals(plain, reassembler.pushLine(plain))
        assertEquals(0, reassembler.inFlightCount)
    }

    @Test
    fun reassembledBytesAreCapped() {
        val reassembler = FrameReassembler(maxReassembledBytes = 2)
        assertNull(reassembler.pushLine(envelope("1", 0, 2, "eA==")))
        try {
            // One byte then three: the stream's bytes, not its chunk count, pass the cap.
            reassembler.pushLine(envelope("1", 1, 2, "eAEC"))
            fail("a frame past the reassembly cap was accepted")
        } catch (expected: IllegalArgumentException) {
        }
        assertTrue(DEFAULT_MAX_REASSEMBLED_BYTES >= 64 * 1024 * 1024)
    }
}
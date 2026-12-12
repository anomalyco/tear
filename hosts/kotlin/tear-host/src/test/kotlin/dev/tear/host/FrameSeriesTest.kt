package dev.tear.host

import dev.tear.host.json.JsonParser
import dev.tear.host.json.JsonValue
import dev.tear.host.json.asArray
import dev.tear.host.json.asLong
import dev.tear.host.json.asObject
import dev.tear.host.json.asString
import dev.tear.host.record.FrameSeriesWriter
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files

/**
 * The `frame-series` a recorded host writes into its recording directory: the frames, the
 * `frames.jsonl` index stamped with the trial clock, and the `artifacts.json` entry that
 * `tear view` finds the series through (a directory of PNGs alone shows nothing).
 */
class FrameSeriesTest {

    private fun ctx(dir: File?, nowNs: ULong = 1_000_000_000u): HostCtx = HostCtx(
        seed = 1u,
        nowNs = nowNs,
        bug = null,
        urls = emptyMap(),
        dataDir = "",
        sharedDir = null,
        recordDir = dir?.path,
        clock = VirtualHostClock(nowNs),
    )

    private fun tempDir(): File = Files.createTempDirectory("tear-frames").toFile()

    private fun entries(dir: File): List<JsonValue> =
        JsonParser.parse(File(dir, "artifacts.json").readText(Charsets.UTF_8)).asArray!!.items

    @Test
    fun a_frame_writes_its_image_an_index_line_and_the_series_declaration() {
        val dir = tempDir()
        val writer = FrameSeriesWriter(ctx(dir))
        val png = byteArrayOf(0x89.toByte(), 0x50, 0x4e, 0x47)

        val file = writer.capture(0, 8, 6) { file -> file.writeBytes(png); true }

        assertEquals(File(dir, "frames/0000.png"), file)
        assertArrayEquals(png, file!!.readBytes())
        val line = JsonParser.parse(File(dir, "frames.jsonl").readLines().single()).asObject!!
        assertEquals(0L, line["seq"]!!.asLong)
        assertEquals("1000000000", line["tNs"]!!.asString)
        assertEquals("frames/0000.png", line["file"]!!.asString)
        assertEquals(8L, line["w"]!!.asLong)
        assertEquals(6L, line["h"]!!.asLong)
        val entry = entries(dir).single().asObject!!
        assertEquals("host", entry["node"]!!.asString)
        assertEquals("frame-series", entry["kind"]!!.asString)
        assertEquals(FrameSeriesWriter.FRAME_SERIES_MIME, entry["mime"]!!.asString)
        assertEquals("frames.jsonl", entry["path"]!!.asString)
        val meta = entry["meta"]!!.asObject!!
        assertEquals(8L, meta["width"]!!.asLong)
        assertEquals(6L, meta["height"]!!.asLong)
        assertEquals(1L, meta["frames"]!!.asLong)
    }

    @Test
    fun each_frame_is_stamped_with_the_trial_clock_at_its_step() {
        val dir = tempDir()
        val ctx = ctx(dir)
        val writer = FrameSeriesWriter(ctx)
        writer.capture(1, 2, 2) { file -> file.writeBytes(byteArrayOf(1)); true }
        ctx.clock.advanceTo(1_500_000_000u)
        writer.capture(2, 3, 3) { file -> file.writeBytes(byteArrayOf(2)); true }

        val lines = File(dir, "frames.jsonl").readLines().map { JsonParser.parse(it).asObject!! }
        assertEquals(listOf("1000000000", "1500000000"), lines.map { it["tNs"]!!.asString })

        val meta = entries(dir).single().asObject!!["meta"]!!.asObject!!
        assertEquals(3L, meta["width"]!!.asLong)
        assertEquals(3L, meta["height"]!!.asLong)
        assertEquals(2L, meta["frames"]!!.asLong)
    }

    @Test
    fun an_existing_declaration_is_merged_and_the_series_entry_replaced() {
        val dir = tempDir()
        File(dir, "artifacts.json").writeText(
            """[{"node":"host","kind":"frame-series","mime":"m","path":"frames.jsonl","meta":{"width":1}},""" +
                """{"node":"host","kind":"log","path":"notes.txt"}]""",
            Charsets.UTF_8,
        )
        val writer = FrameSeriesWriter(ctx(dir))

        writer.capture(0, 4, 3) { file -> file.writeBytes(byteArrayOf(1)); true }

        val entries = entries(dir)
        assertEquals(2, entries.size)
        assertEquals("log", entries[0].asObject!!["kind"]!!.asString)
        assertEquals("frame-series", entries[1].asObject!!["kind"]!!.asString)
        assertEquals("frames.jsonl", entries[1].asObject!!["path"]!!.asString)
    }

    @Test
    fun without_a_record_dir_nothing_is_written() {
        val writer = FrameSeriesWriter(ctx(null))

        assertFalse(writer.enabled)
        assertNull(writer.capture(0, 2, 2) { file -> file.writeBytes(byteArrayOf(1)); true })
    }

    /**
     * A host whose filesystem isn't tear's (a device dialing in over `--listen`) gets tear's own
     * recordDir and can't create it. It records nothing, and the writer says which directory it
     * couldn't make instead of dropping frames silently.
     */
    @Test
    fun a_record_dir_that_cannot_be_created_is_reported_and_writes_nothing() {
        val blocked = File(tempDir(), "file")
        blocked.writeText("not a directory", Charsets.UTF_8)
        val root = File(blocked, "host")
        val writer = FrameSeriesWriter(ctx(root))

        assertTrue(writer.enabled)
        assertNull(writer.capture(0, 2, 2) { file -> file.writeBytes(byteArrayOf(1)); true })

        assertEquals(
            "can't create the record directory " + File(root, FrameSeriesWriter.FRAMES_DIR).path,
            writer.unavailable,
        )
        assertFalse(File(root, FrameSeriesWriter.FRAMES_DIR).exists())
        assertFalse(File(root, FrameSeriesWriter.INDEX_FILE).exists())
        assertFalse(File(root, FrameSeriesWriter.ARTIFACTS_FILE).exists())
    }

    @Test
    fun a_frame_that_cannot_be_written_is_not_indexed_or_declared() {
        val dir = tempDir()
        val writer = FrameSeriesWriter(ctx(dir))

        assertNull(writer.capture(0, 2, 2) { false })

        assertFalse(File(dir, "frames/0000.png").exists())
        assertFalse(File(dir, "frames.jsonl").exists())
        assertFalse(File(dir, "artifacts.json").exists())
    }
}

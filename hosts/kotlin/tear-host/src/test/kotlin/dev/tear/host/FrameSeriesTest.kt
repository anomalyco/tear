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
import java.util.Locale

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

    /**
     * Two nodes sharing one recording directory keep their own images and index, and both keep
     * their declaration. Before, both wrote `frames/0000.png` and `frames.jsonl`: the second
     * node's step 0 replaced the first's image and left both index lines pointing at it, and its
     * `artifacts.json` entry replaced the first node's.
     */
    @Test
    fun nodes_sharing_a_record_dir_keep_their_own_frames_and_declarations() {
        val dir = tempDir()
        val host = FrameSeriesWriter(ctx(dir))
        val app = FrameSeriesWriter(ctx(dir), "app")

        val hostFrame = host.capture(0, 2, 2) { file -> file.writeBytes(byteArrayOf(0x11)); true }
        val appFrame = app.capture(0, 3, 3) { file -> file.writeBytes(byteArrayOf(0x22)); true }

        assertEquals(File(dir, "frames/0000.png"), hostFrame)
        assertEquals(File(dir, "frames-app/0000.png"), appFrame)
        assertArrayEquals(byteArrayOf(0x11), File(dir, "frames/0000.png").readBytes())
        assertArrayEquals(byteArrayOf(0x22), File(dir, "frames-app/0000.png").readBytes())

        val hostLine = JsonParser.parse(File(dir, "frames.jsonl").readLines().single()).asObject!!
        assertEquals("frames/0000.png", hostLine["file"]!!.asString)
        val appLine = JsonParser.parse(File(dir, "frames-app.jsonl").readLines().single()).asObject!!
        assertEquals("frames-app/0000.png", appLine["file"]!!.asString)

        val byPath = entries(dir).map { it.asObject!! }.associateBy { it["path"]!!.asString }
        assertEquals(setOf("frames.jsonl", "frames-app.jsonl"), byPath.keys)
        val hostEntry = byPath.getValue("frames.jsonl")
        assertEquals("host", hostEntry["node"]!!.asString)
        assertEquals(1L, hostEntry["meta"]!!.asObject!!["frames"]!!.asLong)
        assertEquals(2L, hostEntry["meta"]!!.asObject!!["width"]!!.asLong)
        val appEntry = byPath.getValue("frames-app.jsonl")
        assertEquals("app", appEntry["node"]!!.asString)
        assertEquals(1L, appEntry["meta"]!!.asObject!!["frames"]!!.asLong)
        assertEquals(3L, appEntry["meta"]!!.asObject!!["width"]!!.asLong)
    }

    /**
     * Nodes whose names differ but whose file names used to agree still get separate series.
     * Before, every character outside `[A-Za-z0-9-]` became `_`, so `app.one` and `app_one` both
     * wrote `frames-app_one/` and `frames-app_one.jsonl`: the second step 0 replaced the first's
     * image, both index lines pointed at it, and one declaration replaced the other. Now each
     * other character is escaped as `_` plus its UTF-8 bytes, so the names stay distinct.
     */
    @Test
    fun nodes_whose_names_collide_as_plain_slugs_keep_their_own_series() {
        val dir = tempDir()
        val dotted = FrameSeriesWriter(ctx(dir), "app.one")
        val underscored = FrameSeriesWriter(ctx(dir), "app_one")
        val accented = FrameSeriesWriter(ctx(dir), "appé")

        val files = mapOf(
            "app.one" to dotted.capture(0, 2, 2) { file -> file.writeBytes(byteArrayOf(0x11)); true },
            "app_one" to underscored.capture(0, 3, 3) { file -> file.writeBytes(byteArrayOf(0x22)); true },
            "appé" to accented.capture(0, 4, 4) { file -> file.writeBytes(byteArrayOf(0x33)); true },
        )

        assertEquals(File(dir, "frames-app_2eone/0000.png"), files["app.one"])
        assertEquals(File(dir, "frames-app_5fone/0000.png"), files["app_one"])
        assertEquals(File(dir, "frames-app_c3_a9/0000.png"), files["appé"])
        assertArrayEquals(byteArrayOf(0x11), File(dir, "frames-app_2eone/0000.png").readBytes())
        assertArrayEquals(byteArrayOf(0x22), File(dir, "frames-app_5fone/0000.png").readBytes())
        assertArrayEquals(byteArrayOf(0x33), File(dir, "frames-app_c3_a9/0000.png").readBytes())

        val lines = mapOf(
            "frames-app_2eone.jsonl" to "frames-app_2eone/0000.png",
            "frames-app_5fone.jsonl" to "frames-app_5fone/0000.png",
            "frames-app_c3_a9.jsonl" to "frames-app_c3_a9/0000.png",
        )
        for ((index, frame) in lines) {
            val line = JsonParser.parse(File(dir, index).readLines().single()).asObject!!
            assertEquals(frame, line["file"]!!.asString)
            assertEquals(0L, line["seq"]!!.asLong)
        }

        val byPath = entries(dir).map { it.asObject!! }.associateBy { it["path"]!!.asString }
        assertEquals(lines.keys, byPath.keys)
        assertEquals(listOf("app.one", "app_one", "appé"), byPath.values.map { it["node"]!!.asString }.sortedBy { it })
        assertEquals(
            listOf(2L, 3L, 4L),
            byPath.entries.sortedBy { it.key }.map { it.value["meta"]!!.asObject!!["width"]!!.asLong },
        )
    }

    @Test
    fun frame_names_use_ascii_digits_under_an_arabic_locale() {
        val previous = Locale.getDefault()
        Locale.setDefault(Locale.forLanguageTag("ar-EG"))
        try {
            val dir = tempDir()
            val writer = FrameSeriesWriter(ctx(dir))

            val file = writer.capture(1, 2, 2) { target -> target.writeBytes(byteArrayOf(1)); true }

            assertEquals(File(dir, "frames/0001.png"), file)
            val line = JsonParser.parse(File(dir, "frames.jsonl").readLines().single()).asObject!!
            assertEquals("frames/0001.png", line["file"]!!.asString)
        } finally {
            Locale.setDefault(previous)
        }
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

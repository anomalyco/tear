package dev.tear.host.android

import android.graphics.Bitmap
import dev.tear.host.HostCtx
import dev.tear.host.json.JsonWriter
import dev.tear.host.json.jsonInt
import dev.tear.host.json.jsonObj
import dev.tear.host.json.jsonStr
import java.io.File
import java.io.FileOutputStream

/**
 * Writes a Compose or View screenshot into the trial's recording directory.
 *
 * tear records a trial by handing the host a `recordDir` (`tear test --record`); nothing in it
 * is part of the trial, so a host may write whatever helps a person watch it back. This hook
 * keeps the shape the viewer reads: one PNG per recorded step under
 * `<recordDir>/<node>/frames/`, numbered by step, plus a `frames.jsonl` line naming the frame's
 * virtual time and size. When [HostCtx.recordDir] is null the hook does nothing and returns null,
 * so a host can call it unconditionally on every step.
 *
 * [capture] is safe to call from any thread; the index append is serialized per hook.
 */
class AndroidScreenshotHook(
    private val ctx: HostCtx,
    private val node: String = DEFAULT_NODE,
) {

    /** The trial's recording root, or null when tear is not recording. */
    val recordDir: File?
        get() = ctx.recordDir?.takeIf { it.isNotBlank() }?.let { File(it) }

    /** Whether a capture would write anything. */
    val enabled: Boolean
        get() = recordDir != null

    /**
     * Saves [bitmap] as the frame for [step]. Returns the file written, or null when recording is
     * off or the frame could not be encoded.
     */
    fun capture(step: Int, bitmap: Bitmap): File? {
        require(step >= 0) { "a step number cannot be negative: " + step }
        val root = recordDir ?: return null
        val hostDir = File(root, node)
        val frames = File(hostDir, FRAMES_DIR)
        if (!frames.exists() && !frames.mkdirs() && !frames.isDirectory) return null

        val name = String.format(java.util.Locale.ROOT, "%04d", step) + ".png"
        val file = File(frames, name)
        val written = FileOutputStream(file).use { out ->
            bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
        }
        if (!written) {
            file.delete()
            return null
        }
        appendIndex(hostDir, step, name, bitmap.width, bitmap.height)
        return file
    }

    /** Saves an already-rendered view's pixels; see [capture]. */
    fun captureView(step: Int, view: android.view.View): File? {
        val bitmap = Bitmap.createBitmap(
            view.width.coerceAtLeast(1),
            view.height.coerceAtLeast(1),
            Bitmap.Config.ARGB_8888,
        )
        val canvas = android.graphics.Canvas(bitmap)
        view.draw(canvas)
        return capture(step, bitmap)
    }

    private fun appendIndex(hostDir: File, step: Int, name: String, width: Int, height: Int) {
        val line = JsonWriter.write(
            jsonObj(
                "seq" to jsonInt(step),
                "tNs" to jsonStr(ctx.nowNs.toString()),
                "file" to jsonStr(FRAMES_DIR + "/" + name),
                "w" to jsonInt(width),
                "h" to jsonInt(height),
            ),
        ) + "\n"
        synchronized(this) {
            FileOutputStream(File(hostDir, INDEX_FILE), true).use { out ->
                out.write(line.toByteArray(Charsets.UTF_8))
            }
        }
    }

    companion object {
        const val DEFAULT_NODE = "main"
        const val FRAMES_DIR = "frames"
        const val INDEX_FILE = "frames.jsonl"
    }
}
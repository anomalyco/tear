package dev.tear.host.android

import android.graphics.Bitmap
import dev.tear.host.HostCtx
import dev.tear.host.record.FrameSeriesWriter
import java.io.File
import java.io.FileOutputStream

/**
 * Writes a Compose or View screenshot into the trial's recording as a `frame-series`.
 *
 * tear records a trial by handing the host a `recordDir` (`tear test --record`); nothing in it
 * is part of the trial, so a host may write whatever helps a person watch it back. This hook
 * keeps the shape the viewer reads: one PNG per recorded step under the host's `frames/`
 * (`frames-<node>/` for a node other than the default), numbered by step, a `frames.jsonl`
 * (`frames-<node>.jsonl`) line stamped with the trial clock's time, and the `artifacts.json`
 * entry `tear view` finds the series through. When [HostCtx.recordDir] is null the hook does
 * nothing and returns null, so a host can call it unconditionally on every step.
 *
 * [HostCtx.recordDir] is a path on tear's machine, so these files reach `tear view` only when
 * this process shares that filesystem. A device dialing in over `--listen` doesn't: `adb reverse`
 * forwards the socket, not files. The hook then writes nothing and returns null, and
 * [unavailable] names the directory it couldn't create, so a person can see why the recording
 * has no frames. To record on a device, give the hook a copy of the recording context with
 * a device-local directory. After the run, copy that directory to the recording's `host/`
 * before starting `tear view` (see the mobile guide).
 *
 * [capture] is safe to call from any thread; the writer serializes the index.
 */
class AndroidScreenshotHook(
    ctx: HostCtx,
    node: String = DEFAULT_NODE,
) {

    private val writer: FrameSeriesWriter = FrameSeriesWriter(ctx, node)

    /** The host's recording directory, or null when tear is not recording. */
    val recordDir: File?
        get() = writer.dir

    /** Whether a capture would write anything. */
    val enabled: Boolean
        get() = writer.enabled

    /**
     * Why a requested recording wrote nothing: the record directory is on tear's machine and this
     * process couldn't create or write it (a device dialing in over `--listen`). Null when
     * recording is off or the frames are being written.
     */
    val unavailable: String?
        get() = writer.unavailable

    /**
     * Saves [bitmap] as the frame for [step], stamped with the trial clock's current time.
     * Returns the file written, or null when recording is off or the frame could not be encoded.
     */
    fun capture(step: Int, bitmap: Bitmap): File? =
        writer.capture(step, bitmap.width, bitmap.height) { file ->
            FileOutputStream(file).use { out ->
                bitmap.compress(Bitmap.CompressFormat.PNG, 100, out)
            }
        }

    /** Saves an already-rendered view's pixels; see [capture]. */
    fun captureView(step: Int, view: android.view.View): File? = capture(step, render(view))

    private fun render(view: android.view.View): Bitmap {
        val bitmap = Bitmap.createBitmap(
            view.width.coerceAtLeast(1),
            view.height.coerceAtLeast(1),
            Bitmap.Config.ARGB_8888,
        )
        val canvas = android.graphics.Canvas(bitmap)
        view.draw(canvas)
        return bitmap
    }

    companion object {
        /** The lane a single-host recording gives its one host; a host composing several passes its own. */
        const val DEFAULT_NODE: String = FrameSeriesWriter.DEFAULT_NODE

        /** The directory of a series' images, inside the host's recording directory. */
        const val FRAMES_DIR: String = FrameSeriesWriter.FRAMES_DIR

        /** The series' index, a line per image, inside the host's recording directory. */
        const val INDEX_FILE: String = FrameSeriesWriter.INDEX_FILE
    }
}

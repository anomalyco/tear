package dev.tear.host.android

import androidx.compose.ui.test.MainTestClock

/**
 * tear's virtual clock, driven onto Compose's [MainTestClock].
 *
 * Compose only produces frames when its clock moves, so the bridge parks the clock
 * (`autoAdvance = false`) for the life of a trial and moves it only when tear asks: an act or a
 * settle advances by exactly the requested milliseconds, flushes one composition frame so the
 * change is drawn, and waits for Compose to go idle before the next step is observed. That makes
 * a Compose app as reproducible as any other tear host: recomposition, animation and
 * `LaunchedEffect` delays all advance in virtual time.
 *
 * The bridge is [AutoCloseable] and restores the clock's previous `autoAdvance` setting on
 * [close], so a test that failed mid-trial does not leave the next test with a frozen clock.
 * Frames are [DEFAULT_FRAME_MS] apart by default, matching Compose's own frame duration.
 */
class ComposeClockBridge(
    private val clock: MainTestClock,
    private val frameDurationMs: Long = DEFAULT_FRAME_MS,
    private val waitForIdle: () -> Unit = {},
) : AutoCloseable {

    private val savedAutoAdvance: Boolean = clock.autoAdvance
    private var closed = false

    init {
        // Nothing moves unless tear says so.
        clock.autoAdvance = false
        require(frameDurationMs >= 1) { "a frame needs at least one millisecond" }
    }

    /** The clock's virtual time in milliseconds since the app was first composed. */
    val nowMs: Long
        get() = clock.currentTime

    /** The clock's virtual time in nanoseconds, the unit tear stamps events with. */
    val nowNs: Long
        get() = clock.currentTime * NANOS_PER_MS

    /** Whether the clock is parked (the bridge always parks it). */
    val isPaused: Boolean
        get() = !clock.autoAdvance

    /**
     * Advances Compose's clock by [ms] without drawing intermediate frames, then waits for the
     * composition to settle. This is the exact jump an act that "waits 500 ms" needs.
     */
    fun advanceTimeBy(ms: Long) {
        require(ms >= 0) { "cannot advance a clock backwards: " + ms }
        if (ms > 0) {
            clock.advanceTimeBy(ms, ignoreFrameDuration = true)
        }
        waitForIdle()
    }

    /** Draws exactly one frame at the current virtual time. */
    fun advanceTimeByFrame() {
        clock.advanceTimeByFrame()
        waitForIdle()
    }

    /**
     * tear's step advancement: move [ms] of virtual time, draw the frame that shows it, and wait
     * for Compose to be idle.
     */
    fun advance(ms: Long) {
        advanceTimeBy(ms)
        advanceTimeByFrame()
    }

    /** Draws [count] frames, each [frameDurationMs] apart. */
    fun advanceFrames(count: Int) {
        require(count >= 0) { "cannot draw a negative number of frames" }
        repeat(count) {
            clock.advanceTimeBy(frameDurationMs, ignoreFrameDuration = false)
            waitForIdle()
        }
    }

    /** Advances to an absolute virtual time; refuses to go backwards. */
    fun advanceTo(ms: Long) {
        require(ms >= nowMs) { "cannot advance from " + nowMs + "ms back to " + ms + "ms" }
        advance(ms - nowMs)
    }

    /**
     * Advances in frame steps until [condition] holds or [timeoutMs] of virtual time passes.
     * Returns whether the condition held, so a caller can turn a timeout into a `no-quiet`
     * rather than hanging.
     */
    fun advanceUntil(timeoutMs: Long, condition: () -> Boolean): Boolean {
        require(timeoutMs >= 0) { "a timeout cannot be negative" }
        var elapsed = 0L
        while (!condition()) {
            if (elapsed >= timeoutMs) return false
            val step = minOf(frameDurationMs, timeoutMs - elapsed)
            clock.advanceTimeBy(step, ignoreFrameDuration = true)
            clock.advanceTimeByFrame()
            waitForIdle()
            elapsed += step
        }
        return true
    }

    /** Puts the clock back the way the bridge found it. Safe to call twice. */
    override fun close() {
        if (closed) return
        closed = true
        clock.autoAdvance = savedAutoAdvance
    }

    companion object {
        /** Compose's default frame duration, in milliseconds. */
        const val DEFAULT_FRAME_MS: Long = 16L

        private const val NANOS_PER_MS: Long = 1_000_000L
    }
}

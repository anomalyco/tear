package dev.tear.host

import java.io.File
import java.util.PriorityQueue
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.ScheduledFuture
import java.util.concurrent.ScheduledThreadPoolExecutor
import java.util.concurrent.TimeUnit

/**
 * A handle to a timer a [HostClock] scheduled.
 *
 * Cancelling an already run or already cancelled timer does nothing.
 */
public interface TimerHandle {
    /** Stops the timer running, if it hasn't run yet. */
    public fun cancel()
}

/**
 * The clock a trial runs on.
 *
 * A host's app reads [nowNs] instead of the system clock, so a trial replays byte for byte.
 * [VirtualHostClock] moves only when the trial moves it; [SystemHostClock] follows real time for
 * hosts that drive a real app (a UI toolkit's frame clock, say).
 *
 * Times are Unix-epoch nanoseconds.
 */
public interface HostClock {
    /** The clock's current time, in Unix-epoch nanoseconds. */
    public val nowNs: ULong

    /**
     * Moves the clock forward to [ns], running every timer that falls due on the way in due
     * order. A clock never rewinds.
     */
    public fun advanceTo(ns: ULong)

    /**
     * Schedules [task] to run [delayNs] from now, and returns a handle that can cancel it.
     * The task runs on the thread that advances the clock.
     */
    public fun schedule(delayNs: ULong, task: () -> Unit): TimerHandle

    /** The earliest pending timer's due time, or null when nothing is pending. */
    public fun nextTimerNs(): ULong?

    /**
     * Runs every timer due at or before [nowNs] and returns how many ran. Unlike [advanceTo],
     * a time before the clock's now is allowed: the timers due by then run anyway.
     */
    public fun drainDue(nowNs: ULong): Int
}

/**
 * A clock that moves only when the trial moves it: the default for a deterministic host.
 *
 * Timers due at the same time run in the order they were scheduled, and a timer scheduled by a
 * timer that falls due in the same step runs in that step too.
 */
public class VirtualHostClock(startNs: ULong = 0u) : HostClock {
    private class Timer(val due: ULong, val seq: Long, val task: () -> Unit) {
        @Volatile
        var cancelled: Boolean = false
    }

    private var current: ULong = startNs
    private var nextSeq: Long = 0L
    private val timers: PriorityQueue<Timer> =
        PriorityQueue(Comparator { a, b -> if (a.due != b.due) a.due.compareTo(b.due) else a.seq.compareTo(b.seq) })

    public override val nowNs: ULong
        get() = current

    public override fun schedule(delayNs: ULong, task: () -> Unit): TimerHandle {
        val due = if (ULong.MAX_VALUE - current < delayNs) ULong.MAX_VALUE else current + delayNs
        val timer = Timer(due, nextSeq++, task)
        timers.add(timer)
        return object : TimerHandle {
            public override fun cancel() {
                timer.cancelled = true
            }
        }
    }

    public override fun nextTimerNs(): ULong? {
        purge()
        return timers.peek()?.due
    }

    public override fun drainDue(nowNs: ULong): Int = runUntil(nowNs)

    public override fun advanceTo(ns: ULong) {
        require(ns >= current) { "a virtual clock doesn't rewind: " + ns + " is before " + current }
        runUntil(ns)
    }

    /** How many timers are waiting to run. */
    public fun pending(): Int {
        purge()
        return timers.size
    }

    private fun runUntil(target: ULong): Int {
        var ran = 0
        while (true) {
            purge()
            val next = timers.peek() ?: break
            if (next.due > target) break
            timers.poll()
            if (next.cancelled) continue
            if (next.due > current) current = next.due
            ran++
            next.task()
        }
        if (target > current) current = target
        return ran
    }

    private fun purge() {
        while (true) {
            val head = timers.peek() ?: return
            if (head.cancelled) timers.poll() else return
        }
    }
}

/**
 * A clock that follows real time, for hosts that drive a real app (a UI toolkit's frame clock,
 * say). [advanceTo] does nothing: real time can't be moved.
 *
 * Timers run on one daemon thread, so a host that uses this clock never has to advance anything.
 */
public class SystemHostClock(
    private val epochNs: ULong = System.currentTimeMillis().toULong() * 1_000_000u,
) : HostClock {
    private class Timer(val due: ULong, val task: () -> Unit) {
        @Volatile
        var cancelled: Boolean = false

        @Volatile
        var future: ScheduledFuture<*>? = null
    }

    private val originNanos: Long = System.nanoTime()
    private val timers = CopyOnWriteArrayList<Timer>()
    private val executor = ScheduledThreadPoolExecutor(
        1,
        { runnable ->
            Thread(runnable, "tear-host-clock").apply { isDaemon = true }
        },
    )

    init {
        executor.removeOnCancelPolicy = true
    }

    public override val nowNs: ULong
        get() {
            val elapsed = System.nanoTime() - originNanos
            return epochNs + (if (elapsed <= 0L) 0u else elapsed.toULong())
        }

    public override fun advanceTo(ns: ULong) {
        // Real time can't be moved; a host that needs to skip ahead uses a virtual clock.
    }

    public override fun schedule(delayNs: ULong, task: () -> Unit): TimerHandle {
        val due = if (ULong.MAX_VALUE - nowNs < delayNs) ULong.MAX_VALUE else nowNs + delayNs
        val timer = Timer(due, task)
        timers.add(timer)
        val delay = if (delayNs > Long.MAX_VALUE.toULong()) Long.MAX_VALUE else delayNs.toLong()
        timer.future = executor.schedule(
            {
                timers.remove(timer)
                if (!timer.cancelled) task()
            },
            delay,
            TimeUnit.NANOSECONDS,
        )
        return object : TimerHandle {
            public override fun cancel() {
                timer.cancelled = true
                timer.future?.cancel(false)
                timers.remove(timer)
            }
        }
    }

    public override fun nextTimerNs(): ULong? {
        var earliest: ULong? = null
        for (timer in timers) {
            if (timer.cancelled) continue
            val due = timer.due
            if (earliest == null || due < earliest) earliest = due
        }
        return earliest
    }

    public override fun drainDue(nowNs: ULong): Int = 0

    /** Stops the clock's timer thread. Timers that haven't run are dropped. */
    public fun close() {
        executor.shutdownNow()
        timers.clear()
    }
}

/**
 * Saves a host's frames as PNG files under a trial's record directory, so a recording shows what
 * the app drew at each step.
 *
 * Files are named frame-000001.png in the directory's order, or by an explicit name. The
 * directory is recordDir, or recordDir/host when a host name is given (tear records each host of
 * a system in its own directory).
 */
public class FrameRecorder(
    recordDir: String,
    host: String? = null,
    private val prefix: String = "frame",
) : AutoCloseable {
    private val dir: File = if (host.isNullOrEmpty()) File(recordDir) else File(recordDir, host)
    private var saved: Int = 0

    /** How many frames have been written. */
    public val count: Int
        get() = synchronized(this) { saved }

    /** Writes [png] as the next frame and returns its path. */
    public fun frame(png: ByteArray): String = frame(png, null)

    /** Writes [png] under [name], or as the next numbered frame when [name] is null. */
    public fun frame(png: ByteArray, name: String?): String {
        synchronized(this) {
            if (!dir.isDirectory && !dir.mkdirs() && !dir.isDirectory) {
                throw IllegalStateException("can't make record directory " + dir)
            }
            val index = saved + 1
            val file = if (name.isNullOrEmpty()) File(dir, String.format(prefix + "-%06d.png", index)) else File(dir, name)
            file.writeBytes(png)
            saved = index
            return file.path
        }
    }

    /** Writes [png] at a fixed [index], naming it the way [frame] would. */
    public fun frameAt(index: Int, png: ByteArray): String {
        require(index >= 0) { "a frame index is 0 or more, not " + index }
        return frame(png, String.format(prefix + "-%06d.png", index))
    }

    public override fun close() {
        // Every frame is written when it arrives; nothing is held open.
    }
}
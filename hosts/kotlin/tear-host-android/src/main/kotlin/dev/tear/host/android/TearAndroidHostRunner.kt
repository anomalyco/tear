package dev.tear.host.android

import android.os.Bundle
import android.os.Handler
import android.os.Looper
import androidx.test.platform.app.InstrumentationRegistry
import dev.tear.host.TearHostClient
import dev.tear.host.TearTest
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicReference

/**
 * Runs a tear host inside an instrumentation (or Robolectric) test without blocking the test
 * thread that Android needs for the main looper.
 *
 * The runner dials tear on a dedicated background thread. On a device the address is reached
 * through `adb reverse tcp:<port> tcp:<port>`, so the host always dials `127.0.0.1:<port>`;
 * the target comes from the instrumentation arguments ([ARG_TEAR_SOCKET], or an explicit
 * parameter) and the run's token from the environment or [ARG_TEAR_TOKEN], so the same test
 * binary serves a local run and CI. When tear closes the trial batch
 * the socket ends, [connectAndServe] returns, and the background thread finishes: the runner
 * never calls `exitProcess`, which would kill the instrumentation process and every other test
 * in it.
 *
 * App callbacks are marshalled onto the main looper through [runOnMainSync], which posts to a
 * [Handler] for [Looper.getMainLooper] and waits on a [CountDownLatch]. It is reentrant: a call
 * already on the main thread runs inline instead of deadlocking on its own latch.
 */
class TearAndroidHostRunner(
    private val tests: List<TearTest<*>>,
    private val hostName: String = DEFAULT_HOST_NAME,
    private val sendHello: Boolean = true,
    private val token: String? = null,
) {

    private val client = TearHostClient(tests)
    private val finished = CountDownLatch(1)
    private val failure = AtomicReference<Throwable?>(null)

    @Volatile
    private var worker: Thread? = null

    @Volatile
    private var target: String? = null

    /** The address the runner dialed, once [start] has been called. */
    val address: String?
        get() = target

    /** Whether the background thread is still serving. */
    val isRunning: Boolean
        get() = worker?.isAlive == true

    /**
     * Starts dialing [target] on a daemon background thread and returns at once. [target] is a
     * Unix socket path or a loopback TCP address only (`127.0.0.1:PORT`, `[::1]:PORT` or
     * `localhost:PORT`); a device or emulator reaches tear's loopback listener through
     * `adb reverse`, not a non-loopback host. The hello carries the run's token ([token], else
     * `TEAR_SOCKET_TOKEN` from the environment).
     */
    fun start(target: String, token: String? = this.token): TearAndroidHostRunner {
        check(worker == null) { "this runner has already been started" }
        require(target.isNotBlank()) { "a target such as 127.0.0.1:7878 is required" }
        this.target = target
        val thread = Thread({
            try {
                client.connectAndServe(
                    target,
                    hostName = hostName,
                    sendHello = sendHello,
                    token = token,
                )
            } catch (t: Throwable) {
                failure.set(t)
            } finally {
                finished.countDown()
            }
        }, "tear-android-host")
        thread.isDaemon = true
        try {
            thread.start()
        } catch (t: Throwable) {
            failure.set(t)
            finished.countDown()
            throw t
        }
        worker = thread
        return this
    }

    /**
     * Starts from the instrumentation arguments, if they name a target. Returns this runner
     * either way, so a caller can branch on [isRunning].
     */
    fun startFromArguments(args: Bundle = InstrumentationRegistry.getArguments()): TearAndroidHostRunner {
        val fromArguments = targetFromArguments(args)
        if (fromArguments != null) start(fromArguments, tokenFromArguments(args))
        return this
    }

    /**
     * Waits for the background thread to finish. A [timeoutMs] of 0 waits until tear closes the
     * batch; a positive timeout waits at most that long and returns false while the thread is
     * still serving.
     *
     * Throws [IllegalStateException] immediately when nothing was started — call [start] or pass
     * `tear_socket`, `tear.addr` or `tear.port` to [startFromArguments] — instead of waiting
     * forever on a latch no thread will count down. A failure that killed the thread is rethrown
     * here, on the test thread, where JUnit can report it.
     */
    fun await(timeoutMs: Long = 0): Boolean {
        if (worker == null) {
            throw IllegalStateException(
                "the tear host has not started: call start(target) or pass " +
                    "tear_socket / tear.addr / tear.port to startFromArguments()",
            )
        }
        val done = if (timeoutMs <= 0) {
            finished.await()
            true
        } else {
            finished.await(timeoutMs, TimeUnit.MILLISECONDS)
        }
        failure.get()?.let { throw AssertionError("the tear host failed: " + it.message, it) }
        return done
    }

    /** Stops the host: closes the connection so the serve loop returns. Never exits the process. */
    fun stop() {
        client.stop()
    }

    /** Stops the host and waits for its thread, bounded. */
    fun stopAndJoin(timeoutMs: Long = 5_000) {
        stop()
        worker?.join(timeoutMs)
    }

    companion object {
        const val ARG_TEAR_SOCKET = "tear_socket"
        const val ARG_TEAR_ADDR = "tear.addr"
        const val ARG_TEAR_PORT = "tear.port"

        /** The run's token from `tear test --listen`, when the environment can't carry it. */
        const val ARG_TEAR_TOKEN = "tear.token"
        const val DEFAULT_HOST_NAME = "main"

        /**
         * The target the instrumentation arguments name, or null: `tear_socket` (a loopback
         * host:port or a socket path), `tear.addr` (a loopback host:port only: `127.0.0.1:PORT`,
         * `[::1]:PORT` or `localhost:PORT`), or a bare `tear.port` on `127.0.0.1`. A device or
         * emulator reaches tear through `adb reverse`; non-loopback targets are refused.
         */
        fun targetFromArguments(args: Bundle): String? {
            args.getString(ARG_TEAR_SOCKET)?.takeIf { it.isNotBlank() }?.let { return it }
            args.getString(ARG_TEAR_ADDR)?.takeIf { it.isNotBlank() }?.let { return it }
            val port = args.getString(ARG_TEAR_PORT)?.takeIf { it.isNotBlank() } ?: return null
            return "127.0.0.1:" + port
        }

        /** The run's token the instrumentation arguments name, or null. */
        fun tokenFromArguments(args: Bundle): String? =
            args.getString(ARG_TEAR_TOKEN)?.takeIf { it.isNotBlank() }

        /**
         * Runs [block] on the main thread and waits for it. Called from the main thread, it runs
         * inline; otherwise it posts to the main looper and blocks on a latch, rethrowing
         * whatever the block threw on the caller's thread.
         */
        fun runOnMainSync(block: () -> Unit) {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                block()
                return
            }
            val error = AtomicReference<Throwable?>(null)
            val latch = CountDownLatch(1)
            val handler = Handler(Looper.getMainLooper())
            val posted = handler.post {
                try {
                    block()
                } catch (t: Throwable) {
                    error.set(t)
                } finally {
                    latch.countDown()
                }
            }
            check(posted) { "the main looper refused the task" }
            try {
                if (!latch.await(MAIN_SYNC_TIMEOUT_MS, TimeUnit.MILLISECONDS)) {
                    throw AssertionError("the main thread did not run the task within " + MAIN_SYNC_TIMEOUT_MS + "ms")
                }
            } catch (interrupted: InterruptedException) {
                Thread.currentThread().interrupt()
                throw AssertionError("interrupted waiting for the main thread", interrupted)
            }
            error.get()?.let { throw it }
        }

        private const val MAIN_SYNC_TIMEOUT_MS = 30_000L
    }
}

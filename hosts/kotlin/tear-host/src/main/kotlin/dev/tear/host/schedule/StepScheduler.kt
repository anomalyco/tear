package dev.tear.host.schedule

/**
 * A runnable task as the host's runtime reports it: an opaque id, and an optional label that
 * stays the same across code changes (saved schedules address tasks by it).
 */
data class Task(
    val id: String,
    val label: String? = null,
) {
    /** The task's name on the wire: its label, or its id. */
    fun name(): String = label ?: id
}

/** Swift's name for a step's runnable task; the same type. */
typealias StepTask = Task

/** Defaults for strategies that don't say. */
data class StepSchedulerOptions(
    /** PCT: choice points to expect when the schedule has no `points` (default 8). */
    val pctExpectedPoints: Int = 8,
    /** PCT depth when the schedule has no `depth` (default 2: one change point). */
    val pctDepth: Int = 2,
)

/** SplitMix64, bit for bit the generator the other hosts use. */
private class SplitMix64(private var state: ULong) {
    fun nextU64(): ULong {
        state += 0x9E37_79B9_7F4A_7C15uL
        var z = state
        z = (z xor (z shr 30)) * 0xBF58_476D_1CE4_E5B9uL
        z = (z xor (z shr 27)) * 0x94D0_49BB_1331_11EBuL
        return z xor (z shr 31)
    }

    fun below(width: ULong): ULong {
        if (width <= 1uL) return 0uL
        val threshold = (0uL - width) % width
        while (true) {
            val x = nextU64()
            if (x >= threshold) return x % width
        }
    }

    fun chance(p: Double): Boolean {
        val scale = 1uL shl 53
        return below(scale).toDouble() < p * SCALE_AS_DOUBLE
    }

    companion object {
        private const val SCALE_AS_DOUBLE = 9007199254740992.0
    }
}

/**
 * Decides which runnable task runs at each scheduling point of one step and records the
 * decisions. The rule every strategy shares: runnable tasks in ascending id order (numeric ids
 * numerically), demoted tasks last in the order they were demoted. Pick 0 runs the first; a pick
 * `i > 0` runs the `i`-th and demotes the one that would have run, so one deviation is a priority
 * change point that lasts for the rest of the step.
 */
class StepScheduler(
    private val opts: StepSchedulerOptions = StepSchedulerOptions(),
) {
    private var schedule: Schedule? = null
    private var rng: SplitMix64? = null
    private val changePoints = HashSet<ULong>()
    private var used: BooleanArray = BooleanArray(0)
    private val occurrences = HashMap<List<String>, Int>()
    private val demoted = ArrayList<String>()
    private val decisions = ArrayList<ScheduleDecision>()
    private val labels = LinkedHashMap<String, String>()
    private var forced: ULong = 0uL

    /** Starts a step with tear's schedule (`null`: the default order). */
    fun begin(schedule: Schedule?) {
        this.schedule = null
        rng = null
        changePoints.clear()
        used = BooleanArray(0)
        occurrences.clear()
        demoted.clear()
        decisions.clear()
        labels.clear()
        forced = 0uL

        val strategy = schedule as? Schedule.Strategy
        if (strategy != null) {
            // One generator, seeded once: the PCT change points are its first draws, exactly as
            // in the Rust and TypeScript schedulers.
            val random = SplitMix64(strategy.seed)
            if (strategy.strategy == ScheduleKind.PCT) {
                val depth = (strategy.depth ?: opts.pctDepth).coerceAtLeast(1)
                val points = (strategy.points ?: opts.pctExpectedPoints).coerceAtLeast(1)
                for (i in 1 until depth) {
                    changePoints.add(random.below(points.toULong()))
                }
            }
            rng = random
        }
        val replay = schedule as? Schedule.Replay
        if (replay != null) {
            used = BooleanArray(replay.replay.size)
        }
        this.schedule = schedule
    }

    /** The round size the step's schedule announced: wait for that many calls before running. */
    fun expectedCalls(): Int = schedule?.calls?.coerceAtLeast(1) ?: 1

    /** The runnable tasks in the default order. */
    fun order(runnable: List<Task>): List<Task> {
        fun rank(task: Task): Int = demoted.indexOf(task.id)
        return runnable.sortedWith { a, b ->
            val ra = rank(a)
            val rb = rank(b)
            when {
                ra < 0 && rb < 0 -> compareIds(a.id, b.id)
                ra < 0 -> -1
                rb < 0 -> 1
                else -> ra.compareTo(rb)
            }
        }
    }

    /**
     * Picks the task to run among `runnable` (which must not be empty) and records the decision.
     * Returns its index in `runnable`. A single runnable task is only counted.
     */
    fun pick(runnable: List<Task>): Int {
        require(runnable.isNotEmpty()) { "pick needs a runnable task" }
        if (runnable.size == 1) {
            forced += 1uL
            return 0
        }
        val ordered = order(runnable)
        val n = ordered.size
        val names = ordered.map { it.name() }
        val key = names.sorted()
        val nth = (occurrences[key] ?: 0) + 1
        occurrences[key] = nth
        val point = decisions.size
        var index = 0

        when (val active = schedule) {
            is Schedule.Replay -> {
                val byLabel = findByLabel(active.replay, used, key, nth)
                if (byLabel != null) {
                    used[byLabel] = true
                    index = resolveLabel(active.replay[byLabel], names)
                } else {
                    val byIndex = active.replay.indices.firstOrNull { i ->
                        !used[i] && active.replay[i].among == null && active.replay[i].at == point
                    }
                    if (byIndex != null) {
                        used[byIndex] = true
                        index = active.replay[byIndex].pick.coerceIn(0, n - 1)
                    }
                }
            }
            is Schedule.Strategy -> {
                val random = rng ?: SplitMix64(active.seed).also { rng = it }
                when (active.strategy) {
                    ScheduleKind.RANDOM -> {
                        if (!random.chance(0.5)) {
                            index = 1 + random.below((n - 1).toULong()).toInt()
                        }
                    }
                    ScheduleKind.PCT -> {
                        if (changePoints.contains(point.toULong())) {
                            index = 1 + random.below((n - 1).toULong()).toInt()
                        }
                    }
                }
            }
            null -> Unit
        }

        if (index > 0) {
            val leader = ordered[0].id
            demoted.removeAll { it == leader }
            demoted.add(leader)
        }
        for (task in ordered) {
            val label = task.label
            if (label != null) labels[task.id] = label
        }
        decisions.add(ScheduleDecision(pick = index, runnable = ordered.map { it.id }))
        val chosen = ordered[index]
        return runnable.indexOfFirst { it === chosen }.takeIf { it >= 0 } ?: runnable.indexOf(chosen)
    }

    /**
     * The replay's decisions addressed by label that matched no choice point so far (the code
     * renamed a task, or the race moved). They never apply by index on the way.
     */
    fun unmatched(): List<ReplayDecision> {
        val active = schedule as? Schedule.Replay ?: return emptyList()
        return active.replay.filterIndexed { i, decision ->
            decision.among != null && !used[i]
        }
    }

    /** The step's log so far. */
    fun log(): ScheduleLog = ScheduleLog(
        decisions = decisions.toList(),
        labels = LinkedHashMap(labels),
        forced = forced,
    )

    private fun findByLabel(
        replay: List<ReplayDecision>,
        used: BooleanArray,
        key: List<String>,
        nth: Int,
    ): Int? {
        replay.forEachIndexed { i, decision ->
            if (used[i]) return@forEachIndexed
            val among = decision.among ?: return@forEachIndexed
            if ((decision.nth ?: 1) != nth) return@forEachIndexed
            if (among.sorted() == key) return i
        }
        return null
    }

    private fun resolveLabel(decision: ReplayDecision, names: List<String>): Int {
        val among = decision.among ?: return 0
        if (among.isEmpty()) return 0
        val pick = decision.pick.coerceIn(0, among.size - 1)
        val target = among[pick]
        var duplicate = 0
        for (i in 0 until pick) {
            if (among[i] == target) duplicate += 1
        }
        var seen = 0
        names.forEachIndexed { index, name ->
            if (name == target) {
                if (seen == duplicate) return index
                seen += 1
            }
        }
        return names.indexOfFirst { it == target }.takeIf { it >= 0 } ?: 0
    }

    /**
     * Orders task ids as `tear-protocol` and `@tear/host` do: numeric-only ids first, in numeric
     * order (equal values break by raw length, so "0" sorts before "00"), then other ids by their
     * UTF-8 bytes. A strict total order, so the reported order never decides it.
     */
    private fun compareIds(a: String, b: String): Int {
        val aNumeric = isAsciiDigits(a)
        val bNumeric = isAsciiDigits(b)
        if (aNumeric && bNumeric) return compareNumericIds(a, b)
        if (aNumeric != bNumeric) return if (aNumeric) -1 else 1
        val ba = a.toByteArray(Charsets.UTF_8)
        val bb = b.toByteArray(Charsets.UTF_8)
        val limit = minOf(ba.size, bb.size)
        for (i in 0 until limit) {
            val x = ba[i].toInt() and 0xFF
            val y = bb[i].toInt() and 0xFF
            if (x != y) return x.compareTo(y)
        }
        return ba.size.compareTo(bb.size)
    }

    private fun isAsciiDigits(value: String): Boolean =
        value.isNotEmpty() && value.all { it in '0'..'9' }

    private fun compareNumericIds(a: String, b: String): Int {
        val aTrimmed = a.trimStart('0')
        val bTrimmed = b.trimStart('0')
        val byValue = aTrimmed.length.compareTo(bTrimmed.length)
        if (byValue != 0) return byValue
        val byDigits = aTrimmed.compareTo(bTrimmed)
        if (byDigits != 0) return byDigits
        return a.length.compareTo(b.length)
    }
}
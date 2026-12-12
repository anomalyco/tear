package dev.tear.host.schedule

/** The kind of strategy a host's in-process scheduler follows during a step. */
enum class ScheduleKind(val wire: String) {
    /** At each choice point, run the default task with probability 1/2, otherwise one of the others. */
    RANDOM("random"),

    /** Probabilistic concurrency testing: change points drawn among the step's first points. */
    PCT("pct");

    companion object {
        fun fromWire(value: String): ScheduleKind? = entries.firstOrNull { it.wire == value }
    }
}

/** One recorded deviation for a [Schedule.Replay]. */
data class ReplayDecision(
    /** The choice point's index in the step (0-based): the address without `among`. */
    val at: Int,
    /** The index of the task that ran, in the default order (and in `among`). */
    val pick: Int,
    /** The runnable tasks' names, in default order. */
    val among: List<String>? = null,
    /** 1-based occurrence of this set of names among the step's choice points. */
    val nth: Int? = null,
)

/** What a host that schedules its own tasks does during one step on one stream. */
sealed class Schedule {
    /** A round's size, sent with its first `act`. */
    abstract val calls: Int?

    data class Strategy(
        val strategy: ScheduleKind,
        /** Seeded by `seed` (a decimal string on the wire). */
        val seed: ULong,
        /** PCT depth (change points + 1); hosts default to 2. */
        val depth: Int? = null,
        /** PCT: how many choice points to expect in this step; hosts default to 8. */
        val points: Int? = null,
        override val calls: Int? = null,
    ) : Schedule()

    /** Follow recorded decisions; every other choice point runs the default task. */
    data class Replay(
        val replay: List<ReplayDecision>,
        override val calls: Int? = null,
    ) : Schedule()

    /** The same schedule, telling the host a round of `n` calls is coming. */
    fun withCalls(n: Int): Schedule = when (this) {
        is Strategy -> copy(calls = n)
        is Replay -> copy(calls = n)
    }

    /** Whether the schedule asks for anything but the default order. */
    val isActive: Boolean
        get() = when (this) {
            is Strategy -> true
            is Replay -> replay.isNotEmpty()
        }

    companion object {
        /** The default order: no deviations. */
        fun defaultOrder(): Schedule = Replay(emptyList())
    }
}

/** One request's schedules, by stream. A missing stream runs its default order. */
data class StepSchedules(
    val platform: Schedule? = null,
    val runtime: Schedule? = null,
    /** The order of the app's database statements at the head of a connection. */
    val db: Schedule? = null,
) {
    val isEmpty: Boolean
        get() = platform == null && runtime == null && db == null
}

/** One choice point of a [ScheduleLog]. */
data class ScheduleDecision(
    val pick: Int,
    val runnable: List<String>,
) {
    /** The id of the task that ran. */
    fun ran(): String = runnable.getOrNull(pick) ?: ""
}

/** Scheduling decisions a host made on one stream. */
data class ScheduleLog(
    /** Choice points (two or more runnable tasks), in order. */
    val decisions: List<ScheduleDecision> = emptyList(),
    /** Task labels by id. Unlabeled tasks go by their id. */
    val labels: Map<String, String> = emptyMap(),
    /** Scheduling points with a single runnable task (run without a decision). */
    val forced: ULong = 0uL,
) {
    /** Whether the host made no decision at all. */
    fun isEmpty(): Boolean = decisions.isEmpty() && forced == 0uL && labels.isEmpty()

    /** A task's name: its label, or its id. */
    fun name(id: String): String = labels[id] ?: id

    /** The number of non-default picks. */
    fun deviations(): Int = decisions.count { it.pick != 0 }

    /** The deviations, addressed by label and occurrence (with the index as well). */
    fun addressed(): List<ReplayDecision> {
        val seen = HashMap<List<String>, Int>()
        val out = ArrayList<ReplayDecision>()
        decisions.forEachIndexed { index, decision ->
            val names = decision.runnable.map { name(it) }
            val key = names.sorted()
            val nth = (seen[key] ?: 0) + 1
            seen[key] = nth
            if (decision.pick != 0) {
                out.add(ReplayDecision(at = index, pick = decision.pick, among = names, nth = nth))
            }
        }
        return out
    }
}

/** This request's decisions, by stream. The database stream is omitted when it made no decision. */
data class StreamDecisions(
    val platform: ScheduleLog = ScheduleLog(),
    val runtime: ScheduleLog = ScheduleLog(),
    val db: ScheduleLog = ScheduleLog(),
) {
    val isEmpty: Boolean
        get() = platform.isEmpty() && runtime.isEmpty() && db.isEmpty()
}
package dev.tear.host

import dev.tear.host.schedule.MAX_PCT_DEPTH
import dev.tear.host.schedule.ReplayDecision
import dev.tear.host.schedule.Schedule
import dev.tear.host.schedule.ScheduleDecision
import dev.tear.host.schedule.ScheduleKind
import dev.tear.host.schedule.ScheduleLog
import dev.tear.host.schedule.StepScheduler
import dev.tear.host.schedule.StepSchedulerOptions
import dev.tear.host.schedule.Task
import dev.tear.host.wire.RequestCodec
import dev.tear.host.wire.WireRequest
import org.junit.Assert.assertEquals
import org.junit.Test

/**
 * The step scheduler's draws, pinned against the same seeds and vectors as
 * `crates/tear-protocol/src/step.rs` (`matches_the_typescript_scheduler_draws`),
 * `hosts/typescript/test/schedule.test.ts` and `StepSchedulerTests.swift`.
 */
class StepSchedulerTest {

    private fun tasks(vararg ids: String): List<Task> = ids.map { Task(id = it) }

    private fun drive(scheduler: StepScheduler, schedule: Schedule?, ts: List<Task>, points: Int): String {
        scheduler.begin(schedule)
        return (0 until points).joinToString(",") { ts[scheduler.pick(ts)].id }
    }

    private fun strategy(kind: ScheduleKind, seed: ULong, depth: Int? = null, points: Long? = null) =
        Schedule.Strategy(strategy = kind, seed = seed, depth = depth, points = points)

    @Test
    fun aLaterRequestOfTheSameStepContinuesItsStrategyAndANewStepStartsOver() {
        val schedule = Schedule.Strategy(
            strategy = ScheduleKind.PCT,
            seed = 6uL,
            depth = 2,
            points = 2,
        )
        val scheduler = StepScheduler()
        scheduler.begin(schedule)
        assertEquals("3", tasks("1", "2", "3").let { it[scheduler.pick(it)].id })
        // The step's next request: point 1 is not the change point (0), so the default order
        // runs. The engine's `points` estimate may have grown; the same step keeps its change
        // points and PRNG.
        scheduler.begin(
            Schedule.Strategy(strategy = ScheduleKind.PCT, seed = 6uL, depth = 2, points = 8),
            continuation = true,
        )
        assertEquals("2", tasks("2", "3").let { it[scheduler.pick(it)].id })
        // A new step draws change point 0 again and runs the third task.
        scheduler.begin(schedule)
        assertEquals("3", tasks("1", "2", "3").let { it[scheduler.pick(it)].id })
    }

    @Test
    fun aReplaysTurnKeepsTheActsDemotionsAndANewStepDoesNot() {
        val scheduler = StepScheduler()
        scheduler.begin(
            Schedule.Replay(
                listOf(ReplayDecision(at = 0, pick = 1)),
            ),
        )
        assertEquals("2", tasks("1", "2").let { it[scheduler.pick(it)].id })
        scheduler.begin(Schedule.Replay(emptyList()), continuation = true)
        assertEquals("3", tasks("1", "3").let { it[scheduler.pick(it)].id })
        scheduler.begin(Schedule.Replay(emptyList()))
        assertEquals("1", tasks("1", "3").let { it[scheduler.pick(it)].id })
    }

    @Test
    fun pctDepthIsCappedAtMax() {
        assertEquals(1024, MAX_PCT_DEPTH)
        val mixed = tasks("1a", "2", "10", "00", "0")
        val capped = drive(
            StepScheduler(),
            strategy(ScheduleKind.PCT, ULong.MAX_VALUE, depth = MAX_PCT_DEPTH, points = 6),
            mixed,
            12,
        )
        val huge = drive(
            StepScheduler(),
            strategy(ScheduleKind.PCT, ULong.MAX_VALUE, depth = 1_000_000, points = 6),
            mixed,
            12,
        )
        assertEquals(capped, huge)
        val fromOpts = drive(
            StepScheduler(StepSchedulerOptions(pctDepth = 1_000_000)),
            strategy(ScheduleKind.PCT, ULong.MAX_VALUE, points = 6),
            mixed,
            12,
        )
        assertEquals(capped, fromOpts)
    }

    @Test
    fun drawsTheSameDecisionsAsRustAndTypeScript() {
        val random = drive(
            StepScheduler(),
            strategy(ScheduleKind.RANDOM, 42uL),
            tasks("1", "2", "3"),
            10,
        )
        val pct = drive(
            StepScheduler(),
            strategy(ScheduleKind.PCT, ULong.MAX_VALUE, depth = 3, points = 6),
            tasks("1", "2", "3"),
            10,
        )
        assertEquals("3311311212", random.replace(",", ""))
        assertEquals("1133333333", pct.replace(",", ""))

        // Mixed and leading-zero ids: the same order and draws as tear-protocol, @tear/host and
        // TearHost, so one implementation drifting changes its picks.
        val mixed = tasks("1a", "2", "10", "00", "0")
        assertEquals(
            listOf("0", "00", "2", "10", "1a"),
            StepScheduler().order(mixed).map { it.id },
        )
        assertEquals(
            "1a,2,0,10,0,10,10,2,1a,2",
            drive(StepScheduler(), strategy(ScheduleKind.RANDOM, 42uL), mixed, 10),
        )
        assertEquals(
            "0,0,2,1a,2,2,2,2,2,2",
            drive(StepScheduler(), strategy(ScheduleKind.PCT, ULong.MAX_VALUE, depth = 3, points = 6), mixed, 10),
        )
    }

    private fun driveWireSchedule(schedule: String): String {
        val frame = """{"v":4,"id":1,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"runtime":$schedule}}"""
        val act = RequestCodec.decode(frame + "\n").request as WireRequest.Act
        return drive(StepScheduler(), act.schedules.runtime, tasks("1", "2", "3"), 8)
    }

    @Test
    fun largePctWidthsMatchRustDraws() {
        // Vectors from tear_protocol::StepScheduler with tasks 1, 2, 3 and depth 2.
        val max = """{"strategy":"pct","seed":"1782971816","depth":2,"points":4294967295}"""
        val firstAboveInt = """{"strategy":"pct","seed":"422949275","depth":2,"points":2147483648}"""
        assertEquals("1,1,1,2,2,2,2,2", driveWireSchedule(max))
        assertEquals("1,1,1,3,2,2,2,2", driveWireSchedule(firstAboveInt))
    }

    @Test
    fun largePctWidthConsumesItsDrawEvenWhenTheChangePointIsZero() {
        val schedule = """{"strategy":"pct","seed":"1699837378","depth":2,"points":4294967295}"""
        assertEquals("2,2,2,2,2,2,2,2", driveWireSchedule(schedule))
    }

    @Test
    fun largeIndexReplayPickClampsToTheLastRunnableTask() {
        for (pick in listOf(2_147_483_647L, 2_147_483_648L, 4_294_967_295L)) {
            val schedule = """{"replay":[{"at":0,"pick":$pick}]}"""
            assertEquals("pick=$pick", "3,2,2,2,2,2,2,2", driveWireSchedule(schedule))
        }
    }

    @Test
    fun largeLabelReplayPickClampsInTheRecordedOrder() {
        val schedule = """{"replay":[{"at":0,"pick":4294967295,"among":["2","3","1"],"nth":1}]}"""
        assertEquals("1,1,1,1,1,1,1,1", driveWireSchedule(schedule))
    }

    @Test
    fun labelReplayIgnoresTheIndexSentinel() {
        val schedule = """{"replay":[{"at":4294967295,"pick":1,"among":["1","2","3"],"nth":1}]}"""
        assertEquals("2,2,2,2,2,2,2,2", driveWireSchedule(schedule))
    }

    @Test
    fun largeReplayAddressesDoNotMatchEarlyChoices() {
        for (value in listOf(2_147_483_648L, 4_294_967_295L)) {
            val byIndex = """{"replay":[{"at":$value,"pick":1}]}"""
            val byLabel = """{"replay":[{"at":0,"pick":1,"among":["1","2","3"],"nth":$value}]}"""
            assertEquals("at=$value", "1,1,1,1,1,1,1,1", driveWireSchedule(byIndex))
            assertEquals("nth=$value", "1,1,1,1,1,1,1,1", driveWireSchedule(byLabel))
        }
    }

    private class NaiveSplitMix64(private var state: ULong) {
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
            return below(scale).toDouble() < p * 9007199254740992.0
        }
    }

    private class NaiveStepScheduler(private val opts: StepSchedulerOptions = StepSchedulerOptions()) {
        private var schedule: Schedule? = null
        private var rng: NaiveSplitMix64? = null
        private val changePoints = HashSet<ULong>()
        private var used: BooleanArray = BooleanArray(0)
        private val occurrences = HashMap<List<String>, Long>()
        private val demoted = ArrayList<String>()
        private val decisions = ArrayList<ScheduleDecision>()
        private val labels = LinkedHashMap<String, String>()
        private var forced: ULong = 0uL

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
                val random = NaiveSplitMix64(strategy.seed)
                if (strategy.strategy == ScheduleKind.PCT) {
                    val depth = (strategy.depth ?: opts.pctDepth).coerceAtLeast(1)
                    val points = (strategy.points ?: opts.pctExpectedPoints.toLong()).coerceAtLeast(1)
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
            val point = decisions.size.toLong()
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
                            index = active.replay[byIndex].pick.coerceIn(0, (n - 1).toLong()).toInt()
                        }
                    }
                }
                is Schedule.Strategy -> {
                    val random = rng ?: NaiveSplitMix64(active.seed).also { rng = it }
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

        fun unmatched(): List<ReplayDecision> {
            val active = schedule as? Schedule.Replay ?: return emptyList()
            return active.replay.filterIndexed { i, decision ->
                decision.among != null && !used[i]
            }
        }

        fun log(): ScheduleLog = ScheduleLog(
            decisions = decisions.toList(),
            labels = LinkedHashMap(labels),
            forced = forced,
        )

        fun progress(): Long = decisions.size.toLong() + forced.toLong()

        private fun findByLabel(
            replay: List<ReplayDecision>,
            used: BooleanArray,
            key: List<String>,
            nth: Long,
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
            val pick = decision.pick.coerceIn(0, (among.size - 1).toLong()).toInt()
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

    private class EquivalenceRng(seed: ULong) {
        private var state = seed

        fun next(): ULong {
            state = state * 6364136223846793005uL + 1442695040888963407uL
            return state
        }

        fun below(n: Int): Int = (next() % n.toULong()).toInt()

        fun bool(): Boolean = (next() and 1uL) == 1uL
    }

    private fun <T> shuffled(rng: EquivalenceRng, items: List<T>): List<T> {
        val out = items.toMutableList()
        for (i in out.indices.reversed()) {
            val j = rng.below(i + 1)
            val tmp = out[i]
            out[i] = out[j]
            out[j] = tmp
        }
        return out
    }

    private val equivalenceIds = listOf(
        "1",
        "2",
        "10",
        "0",
        "00",
        "1a",
        "999999999999999999999999999999999999999",
        "18446744073709551616",
        "3",
        "é",
    )

    private fun randomPool(rng: EquivalenceRng, withLabels: Boolean): List<Task> {
        val ids = shuffled(rng, equivalenceIds).take(2 + rng.below(equivalenceIds.size - 1))
        val labels = listOf("a", "b", "a", "c", "x y", "")
        return ids.map { id ->
            if (withLabels && rng.below(3) != 0) {
                Task(id, labels[rng.below(labels.size)])
            } else {
                Task(id)
            }
        }
    }

    private fun randomRunnable(rng: EquivalenceRng, tasks: List<Task>): List<Task> {
        val subset = shuffled(rng, tasks)
        val max = subset.size
        val len = if (rng.below(6) == 0) 1 else minOf(max, 2 + rng.below(maxOf(max, 2) - 1))
        return subset.take(len)
    }

    private fun exactReplayFromLog(log: ScheduleLog, rng: EquivalenceRng): List<ReplayDecision> {
        val replay = ArrayList<ReplayDecision>()
        log.decisions.forEachIndexed { i, d ->
            if (d.pick != 0 || rng.below(4) == 0) {
                replay.add(ReplayDecision(at = i.toLong(), pick = d.pick.toLong() + if (rng.below(3) == 0) 1 else 0))
            }
        }
        if (replay.isNotEmpty()) {
            replay.add(ReplayDecision(at = replay[0].at, pick = 1))
        }
        if (rng.bool()) {
            replay.add(ReplayDecision(at = 0, pick = 1, among = listOf("renamed-a", "renamed-b"), nth = 1))
        }
        return shuffled(rng, replay)
    }

    private fun addressed(log: ScheduleLog): List<ReplayDecision> {
        val seen = HashMap<List<String>, Long>()
        val out = ArrayList<ReplayDecision>()
        log.decisions.forEachIndexed { index, decision ->
            val names = decision.runnable.map { log.name(it) }
            val key = names.sorted()
            val nth = (seen[key] ?: 0) + 1
            seen[key] = nth
            if (decision.pick != 0) {
                out.add(ReplayDecision(at = index.toLong(), pick = decision.pick.toLong(), among = names, nth = nth))
            }
        }
        return out
    }

    private fun labelReplayFromLog(log: ScheduleLog, rng: EquivalenceRng): List<ReplayDecision> {
        val replay = addressed(log).toMutableList()
        for (i in replay.indices) {
            val d = replay[i]
            when (rng.below(4)) {
                0 -> if (d.among != null) replay[i] = d.copy(among = d.among.map { "renamed:$it" })
                1 -> replay[i] = d.copy(pick = 0)
                2 -> replay[i] = d.copy(pick = d.pick + 1)
            }
        }
        if (replay.isNotEmpty()) {
            val first = replay[0]
            replay.add(first.copy(pick = first.pick + 1, among = first.among?.toList()))
        }
        log.decisions.forEachIndexed { i, d ->
            if (rng.below(3) == 0) replay.add(ReplayDecision(at = i.toLong(), pick = d.pick.toLong() + 1))
            if (rng.below(5) == 0) {
                replay.add(ReplayDecision(at = i.toLong(), pick = 1, among = listOf("ghost-1", "ghost-2"), nth = i + 1L))
            }
        }
        return shuffled(rng, replay)
    }

    @Test
    fun optimizedSchedulerIsBitExactWithNaiveReferenceAcrossRandomizedMultiStepWorkloads() {
        for (seed in 0 until 12) {
            val rng = EquivalenceRng(0x1820uL + seed.toULong())
            val tasks = randomPool(rng, seed % 2 == 0)
            val actual = StepScheduler()
            val naive = NaiveStepScheduler()
            var lastLog: ScheduleLog? = null
            for (step in 0 until 6) {
                val schedule: Schedule? = when (step) {
                    0 -> null
                    1 -> Schedule.Replay(emptyList())
                    2 -> Schedule.Strategy(ScheduleKind.RANDOM, rng.next())
                    3 -> Schedule.Strategy(
                        ScheduleKind.PCT,
                        rng.next(),
                        depth = 1 + rng.below(4),
                        points = 1L + rng.below(8),
                    )
                    4 -> lastLog?.let { Schedule.Replay(exactReplayFromLog(it, rng)) }
                    else -> lastLog?.let { Schedule.Replay(labelReplayFromLog(it, rng)) }
                }
                actual.begin(schedule)
                naive.begin(schedule)
                for (pick in 0 until 24) {
                    val runnable = randomRunnable(rng, tasks)
                    val a = actual.pick(runnable)
                    val b = naive.pick(runnable)
                    assertEquals("seed=$seed step=$step pick=$pick", b, a)
                    assertEquals(naive.order(runnable).map { it.id }, actual.order(runnable).map { it.id })
                    val actualLog = actual.log()
                    assertEquals(naive.log(), actualLog)
                    assertEquals(actualLog.decisions.size, actual.decisionCount())
                    assertEquals(actualLog.forced, actual.forcedCount())
                    assertEquals(naive.progress(), actual.progress())
                    assertEquals(actualLog.decisions.size.toLong() + actualLog.forced.toLong(), actual.progress())
                }
                lastLog = actual.log()
                assertEquals(naive.log(), lastLog)
            }
        }
    }

    @Test
    fun progressIsCheapAndTracksDecisionsAndForcedCounts() {
        val s = StepScheduler()
        s.begin(null)
        assertEquals(0, s.decisionCount())
        assertEquals(0uL, s.forcedCount())
        assertEquals(0L, s.progress())
        s.pick(tasks("1"))
        assertEquals(0, s.decisionCount())
        assertEquals(1uL, s.forcedCount())
        assertEquals(1L, s.progress())
        s.pick(tasks("2", "1"))
        assertEquals(1, s.decisionCount())
        assertEquals(1uL, s.forcedCount())
        assertEquals(2L, s.progress())
    }
}

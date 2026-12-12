package dev.tear.host

import dev.tear.host.schedule.Schedule
import dev.tear.host.schedule.ScheduleKind
import dev.tear.host.schedule.StepScheduler
import dev.tear.host.schedule.Task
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

    private fun strategy(kind: ScheduleKind, seed: ULong, depth: Int? = null, points: Int? = null) =
        Schedule.Strategy(strategy = kind, seed = seed, depth = depth, points = points)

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
}

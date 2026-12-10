import { describe, expect, test } from "bun:test";
import { DbGates } from "../src/db/gates.ts";
import type { Schedule, ScheduleLog } from "../src/protocol.ts";
import type { GatedConnection, LockProbe, StatementHandle } from "../src/db/types.ts";

/**
 * A step's strategy is one strategy, not one per request: its act and its turn continue the same
 * PCT change points, demotions, choice counter and PRNG. Only a new step starts it over.
 */

const FAST = { pollMs: 1, ioDeadlineMs: 1_000, deadlockGraceMs: 30, weightSettleMs: 0 } as const;

/** A probe that never reports a wait: this test decides order, not locks. */
const noWaitProbe = (): LockProbe => ({
  snapshot: async () => ({ waiting: new Set<string>(), edges: [] }),
  interrupt: async () => {},
  close: () => {},
});

async function until(cond: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 2_000;
  while (!cond()) {
    if (Date.now() > deadline) throw new Error("timed out waiting for " + what);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

describe("DbGates step strategy", () => {
  test("a step's PCT state carries from its act into its turn", async () => {
    // Catches: begin() starting the strategy over at the turn. The act spent change point 0 and
    // demoted c1; a reset turn draws change point 0 again with the same seed and forgets the
    // demotion, so it releases a different statement than the step's schedule says.
    const run = async (schedule: Schedule, turn: boolean) => {
      const gates = new DbGates({ ...FAST });
      gates.begin(schedule);
      gates.resume();
      const released: string[] = [];
      const clients: GatedConnection[] = [];
      const submit = (conn: GatedConnection, sql: string): void => {
        let handle!: StatementHandle;
        handle = conn.submit({
          sql,
          gated: true,
          send: () => {
            released.push(conn.name + ": " + sql);
            gates.pause();
            handle.done();
          },
          fail: () => {},
        });
      };
      for (let i = 0; i < 3; i++) clients.push(gates.connection({ serverId: () => "s" + i, probe: noWaitProbe() }));
      for (const conn of clients) submit(conn, "BEGIN");
      await until(() => released.length > 0, "the act's release");
      const actLog = gates.log();
      const actPick = actLog.decisions[0]?.pick ?? 0;
      const actReleased = [...released];
      if (!turn) {
        gates.teardown();
        return { actPick, actReleased, turnFirst: undefined as string | undefined, turnLog: undefined as ScheduleLog | undefined };
      }
      gates.takeEvents();
      released.length = 0;
      gates.begin(schedule, true);
      gates.resume();
      submit(clients[2]!, "COMMIT");
      await until(() => released.length > 0, "the turn's release");
      const turnLog = gates.log();
      const turnFirst = released[0];
      gates.teardown();
      return { actPick, actReleased, turnFirst, turnLog };
    };

    let chosen: Schedule | null = null;
    for (let seed = 0n; seed < 256n && chosen === null; seed++) {
      const schedule: Schedule = { strategy: "pct", seed, depth: 2, points: 2 };
      const act = await run(schedule, false);
      if (act.actPick === 2) chosen = schedule;
    }
    expect(chosen).not.toBeNull();
    const step = await run(chosen!, true);
    // The act sent c3 (the third in default order) and demoted c1, leaving c1 and c2 parked.
    expect(step.actReleased).toEqual(["c3: BEGIN"]);
    // The turn's next choice point is point 1, which the schedule's one change point (0) does not
    // cover: the default order carries c1's demotion, so c2 leads. A reset turn would draw change
    // point 0 again and send c3's COMMIT.
    expect(step.turnFirst).toBe("c2: BEGIN");
    expect(step.turnLog?.decisions[0]).toMatchObject({ pick: 0, runnable: ["2000001", "3000002", "1000001"] });
  });
});

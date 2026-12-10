/**
 * Who owns which order (plan §11.1). Whether a request or an object's due alarm *arrives* first is
 * the switch's choice (`timers@<node>` against the message): delivering a request never queues
 * the alarm. Once two or more events wait behind a closed gate, the order the gate lets them
 * through when it reopens is the object's `platform:<node>` choice, recorded as a `ScheduleLog`
 * and replayed identically.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { addressed } from "@tear/host/effect";
import type { Schedule, ScheduleLog } from "@tear/host/system";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, T0_MS, fixtureHost } from "./helpers.ts";

const NODE = "do:Probe/c";

describe("an open gate: arrival order is the switch's", () => {
  test("a request delivered at the alarm's instant runs alone; the alarm waits for its timers turn", async () => {
    log.length = 0;
    const rig = new Rig(fixtureHost());
    await rig.open();
    rig.send(`/probe/c/alarm-set?at=${T0_MS + 1000}`);
    await rig.run();
    rig.T = T0 + 1000n * MS;
    rig.send("/probe/c/enter?tag=R");
    const replies = await rig.run();
    // The request went in on its own: one forced pick, no choice, and the alarm is still pending.
    const turn = replies.find((r) => r.decisions.platform.forced === 1)!;
    expect(turn.decisions.platform).toEqual({ decisions: [], forced: 1 });
    expect(log).toEqual(["R:enter"]);
    expect(rig.platform.nextTimerNs(NODE)).toBe(T0 + 1000n * MS);
    // The timers turn (the switch's other order) then runs the alarm.
    await rig.timers(NODE);
    expect(log).toEqual(["R:enter", "alarm:getAlarm=null"]);
    await rig.close();
  });
});

/**
 * Sets an alarm at T0+1s; A holds the gate (blockConcurrencyWhile across a held charge); the alarm
 * fires at T0+1s and request R arrives, both waiting behind the closed gate; the charge is
 * answered and the gate reopens on both.
 */
async function behindGate(platform?: Schedule): Promise<{ log: string[]; decisions: ScheduleLog }> {
  log.length = 0;
  const rig = new Rig(fixtureHost());
  await rig.open();
  rig.send(`/probe/c/alarm-set?at=${T0_MS + 1000}`);
  await rig.run();
  rig.send("/probe/c/bcw-fetch?tag=A");
  await rig.run();
  expect(rig.payments).toHaveLength(1);
  await rig.timers(NODE, T0 + 1000n * MS);
  rig.send("/probe/c/enter?tag=R");
  await rig.run();
  expect(rig.platform.inspect(NODE)!.queued).toEqual(["alarm do:Probe/*", "gate do:Probe/*: POST /enter"]);
  rig.pay(rig.payments[0]!);
  const turn = await rig.next(platform); // the charge's response reopens the gate
  await rig.run();
  await rig.close();
  expect(turn.ok).toBe(true);
  return { log: [...log], decisions: turn.decisions.platform };
}

describe("a closed gate: the order it reopens in is the platform's", () => {
  test("default order: the alarm (queued first) goes first; the choice is recorded with labels", async () => {
    const r = await behindGate();
    expect(r.log).toEqual(["A:enter", "A:exit", "alarm:getAlarm=null", "R:enter"]);
    const [first] = r.decisions.decisions;
    expect(first!.pick).toBe(0);
    expect(first!.runnable.map((id) => r.decisions.labels![id])).toEqual(["alarm do:Probe/*", "gate do:Probe/*: POST /enter"]);
  });

  test("a random platform schedule can pick the request first; its log replays identically", async () => {
    let found: { log: string[]; decisions: ScheduleLog } | null = null;
    for (let seed = 1n; seed <= 20n && found === null; seed++) {
      const r = await behindGate({ strategy: "random", seed });
      if (r.decisions.decisions[0]!.pick === 1) found = r;
    }
    expect(found).not.toBeNull();
    expect(found!.log).toEqual(["A:enter", "A:exit", "R:enter", "alarm:getAlarm=null"]);
    const replay: Schedule = { replay: addressed(found!.decisions) };
    expect(replay).toEqual({ replay: [{ at: 0, pick: 1, among: ["alarm do:Probe/*", "gate do:Probe/*: POST /enter"], nth: 1 }] });
    for (let i = 0; i < 3; i++) expect(await behindGate(replay)).toEqual(found!);
  });
});

let rig: Rig | null = null;
beforeEach(() => {
  rig = null;
});
afterEach(async () => {
  await rig?.close();
});

test("a lone event is a forced pick, not a choice point", async () => {
  log.length = 0;
  rig = new Rig(fixtureHost());
  await rig.open();
  rig.send("/probe/c/enter?tag=A");
  const replies = await rig.run();
  const turn = replies.find((r) => (r.decisions.platform.forced ?? 0) > 0)!;
  expect(turn.decisions.platform).toEqual({ decisions: [], forced: 1 });
});

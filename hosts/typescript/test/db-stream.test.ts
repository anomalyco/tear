import { describe, expect, test } from "bun:test";
import { type HostScheduler, type Schedule, type SchedulerEvent, type Test, fail, host, serveTestsOn } from "../src/index.ts";
import {
  type ScheduleLog,
  type SystemReply,
  decodeSystemReply,
  decodeSystemRequest,
  encodeSystemReply,
  encodeSystemRequest,
} from "../src/system/protocol.ts";
import { act, close, fromLines, open, replies, settle, T0 } from "./wire.ts";

async function run(tests: readonly Test<any, any, any>[], lines: readonly string[]) {
  const frames: string[] = [];
  await serveTestsOn(tests, fromLines(lines), (f) => frames.push(f));
  return replies(frames);
}

const empty = (): ScheduleLog => ({ decisions: [], forced: 0 });

/** A db scheduler that logs one decision and one event once its first db schedule begins. */
function dbScheduler() {
  const begun: (Schedule | undefined)[] = [];
  const pending: SchedulerEvent[] = [];
  let decided = false;
  let torn = false;
  const scheduler: HostScheduler = {
    stream: "db",
    begin(schedule) {
      begun.push(schedule);
      if (schedule !== undefined && !decided) {
        decided = true;
        pending.push({ name: "db.statement", data: { sql: "UPDATE accounts" } });
      }
    },
    log: () =>
      decided
        ? {
            decisions: [{ pick: 1, runnable: ["1000001", "2000001"] }],
            labels: { "1000001": "c1: UPDATE accounts", "2000001": "c2: UPDATE accounts" },
            forced: 0,
          }
        : empty(),
    settle: async () => ({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null }),
    takeEvents: () => pending.splice(0),
    teardown() {
      torn = true;
    },
  };
  return { scheduler, begun, torn: () => torn };
}

describe("the db decision stream on the wire", () => {
  test("a request's db schedule is written alone, after platform and runtime", () => {
    const line = encodeSystemRequest(3, {
      op: "act",
      node: "app",
      nowNs: 5n,
      action: null,
      schedules: { db: { strategy: "pct", seed: 9n, points: 8 } },
    });
    expect(line).toBe(
      '{"v":4,"id":3,"op":"act","node":"app","nowNs":"5","action":null,"schedules":{"db":{"strategy":"pct","seed":"9","points":8}}}\n',
    );
    expect(decodeSystemRequest(line).request).toEqual({
      op: "act",
      node: "app",
      nowNs: 5n,
      action: null,
      schedules: { db: { strategy: "pct", seed: 9n, points: 8 } },
    });

    // All three streams keep Rust serde's order: platform, runtime, db.
    const all = encodeSystemRequest(4, {
      op: "turn",
      node: "app",
      nowNs: 6n,
      timers: true,
      schedules: {
        platform: { strategy: "random", seed: 1n },
        runtime: { strategy: "random", seed: 2n },
        db: { strategy: "random", seed: 3n },
      },
    });
    expect(all).toBe(
      '{"v":4,"id":4,"op":"turn","node":"app","nowNs":"6","timers":true,"schedules":{"platform":{"strategy":"random","seed":"1"},"runtime":{"strategy":"random","seed":"2"},"db":{"strategy":"random","seed":"3"}}}\n',
    );
  });

  test("a reply's db decisions are written after runtime, and omitted when empty", () => {
    const reply: SystemReply = {
      id: 3,
      ok: true,
      idle: true,
      out: [],
      nextTimerNs: null,
      timers: {},
      events: [],
      done: [],
      decisions: {
        platform: empty(),
        runtime: empty(),
        db: {
          decisions: [{ pick: 1, runnable: ["1000001", "2000001"] }],
          labels: { "1000001": "c1: UPDATE accounts", "2000001": "c2: UPDATE accounts" },
          forced: 0,
        },
      },
      nodes: [],
    };
    const line = encodeSystemReply(reply);
    expect(line).toBe(
      '{"v":4,"id":3,"ok":true,"idle":true,"out":[],"nextTimerNs":null,"timers":{},"events":[],"done":[],"decisions":{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0},"db":{"decisions":[{"pick":1,"runnable":["1000001","2000001"]}],"labels":{"1000001":"c1: UPDATE accounts","2000001":"c2: UPDATE accounts"},"forced":0}},"nodes":[]}\n',
    );
    const back = decodeSystemReply(line);
    expect(back.ok && back.decisions.db).toEqual(reply.decisions.db);
    expect(back.decisions.runtime).toEqual(empty());

    // The same reply with an empty db log is byte-identical to one that never had the stream.
    const quiet = encodeSystemReply({ ...reply, decisions: { platform: empty(), runtime: empty(), db: empty() } });
    expect(quiet).toBe(encodeSystemReply({ ...reply, decisions: { platform: empty(), runtime: empty() } }));
    expect(quiet).not.toContain('"db"');
    // A frame without it reads as an empty log, never as a missing stream.
    expect(decodeSystemReply(quiet).decisions.db).toEqual(empty());
  });
});

describe("serveTestsOn: the db stream", () => {
  test("a db scheduler begins on the db schedule, reports on db, and its events ride the reply", async () => {
    const gate = dbScheduler();
    const app = host({ open: () => ({}), act: () => ({}), scheduler: () => gate.scheduler });
    const t: Test<unknown, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "db",
      hosts: { app },
      choices: () => [],
    };
    const runtime: Schedule = { strategy: "random", seed: 1n };
    const db: Schedule = { strategy: "pct", seed: 9n, points: 8 };
    const got = await run([t], [open(1), act(2, { app: "update" }, runtime, T0, db), close(3)]);

    expect(got.map((r) => r.ok)).toEqual([true, true, true]);
    // The scheduler got the db schedule, not the runtime one.
    expect(gate.begun.filter((s) => s !== undefined)).toEqual([db]);
    // Its decision is reported on db, and runtime stays empty: report it under runtime and this fails.
    expect(got[1]!.decisions.db?.decisions).toEqual([{ pick: 1, runnable: ["1000001", "2000001"] }]);
    expect(got[1]!.decisions.db?.labels).toEqual({
      "1000001": "c1: UPDATE accounts",
      "2000001": "c2: UPDATE accounts",
    });
    expect(got[1]!.decisions.runtime).toEqual(empty());
    // Its event is the host's own, stamped at the request's virtual time.
    expect(got[1]!.events).toEqual([{ node: "app", name: "db.statement", tNs: T0, data: { sql: "UPDATE accounts" } }]);
    // The next request reports no decision twice.
    expect(got[2]!.decisions.db).toEqual(empty());
    expect(gate.torn()).toBe(true);
  });

  test("an act's reply carries the wait its scheduler flushes at the end", async () => {
    // Catches: an act reply written without asking the scheduler what it has just observed. A lock
    // probe can see the app's wait a moment after the act hook returns; whether it lands in the act
    // reply or the next request then depends on real timing, and a --twice replay reports the same
    // step as divergent. Flushing at the end of the act makes the reply the same on every run.
    let observed = false;
    const events: SchedulerEvent[] = [];
    const scheduler: HostScheduler = {
      stream: "db",
      begin() {},
      log: empty,
      settle: async () => ({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null }),
      async flush() {
        if (observed) return;
        observed = true;
        events.push({ name: "db.wait", data: { label: "c1: SELECT a FOR UPDATE" } });
      },
      takeEvents: () => events.splice(0),
      teardown() {},
    };
    const app = host({ open: () => ({}), act: () => ({}), scheduler: () => scheduler });
    const t: Test<unknown, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "flush",
      hosts: { app },
      choices: () => [],
    };
    const got = await run([t], [open(1), act(2, { app: "update" }), settle(3), close(4)]);

    expect(got[1]!.events).toEqual([
      { node: "app", name: "db.wait", tNs: T0, data: { label: "c1: SELECT a FOR UPDATE" } },
    ]);
    expect(got[2]!.events).toEqual([]);
  });

  test("a host whose only scheduler is db may use clock: virtual", async () => {
    const gate = dbScheduler();
    const app = host({ clock: "virtual", open: () => ({}), act: () => ({}), scheduler: () => gate.scheduler });
    const t: Test<unknown, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "db-virtual",
      hosts: { app },
      choices: () => [],
    };
    const got = await run([t], [open(1), act(2, { app: "update" }, undefined, T0, { strategy: "random", seed: 2n }), close(3)]);
    expect(got.map((r) => r.ok)).toEqual([true, true, true]);
    expect(got[1]!.decisions.db?.decisions).toHaveLength(1);
  });

  test("a scheduler that can't settle replies no-quiet with its db log and events", async () => {
    // Catches: a no-quiet settle that drops the decisions made before it stuck, or its events.
    let armed = false;
    let decisions: ScheduleLog = empty();
    const events: SchedulerEvent[] = [];
    const scheduler: HostScheduler = {
      stream: "db",
      begin() {},
      log: () => decisions,
      settle: async () => {
        if (!armed) return { settled: true, reason: "idle", pendingIo: [], nextTimerNs: null };
        decisions = {
          decisions: [{ pick: 1, runnable: ["1000001", "2000001"] }],
          labels: { "1000001": "c1: SELECT b FOR UPDATE", "2000001": "c2: SELECT a FOR UPDATE" },
          forced: 0,
        };
        events.push({ name: "db.wait", data: { label: "c1: SELECT b FOR UPDATE" } });
        return {
          settled: false,
          reason: "io",
          pendingIo: ["c1: SELECT b FOR UPDATE waits on a lock"],
          nextTimerNs: null,
        };
      },
      takeEvents: () => events.splice(0),
      teardown() {},
    };
    const app = host({
      open: () => ({}),
      act: () => {
        armed = true;
        return {};
      },
      scheduler: () => scheduler,
    });
    const t: Test<unknown, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "stuck",
      hosts: { app },
      choices: () => [],
    };
    const got = await run([t], [open(1), act(2, { app: "update" }), settle(3), close(4)]);

    expect(got.map((r) => r.ok)).toEqual([true, true, false, true]);
    expect(got[2]).toMatchObject({ ok: false, error: { kind: "no-quiet" } });
    expect(got[2]!.ok ? "" : got[2]!.error.message).toContain("c1: SELECT b FOR UPDATE waits on a lock");
    expect(got[2]!.decisions.db).toEqual({
      decisions: [{ pick: 1, runnable: ["1000001", "2000001"] }],
      labels: { "1000001": "c1: SELECT b FOR UPDATE", "2000001": "c2: SELECT a FOR UPDATE" },
      forced: 0,
    });
    expect(got[2]!.events).toContainEqual({
      node: "app",
      name: "db.wait",
      tNs: T0 + 5n,
      data: { label: "c1: SELECT b FOR UPDATE" },
    });
  });

  test("an act that throws keeps the events its scheduler made before it", async () => {
    // Catches: an act failure reply that drops the db events the scheduler already emitted.
    const events: SchedulerEvent[] = [];
    const scheduler: HostScheduler = {
      stream: "db",
      begin() {
        events.push({ name: "db.release", data: { label: "c1: UPDATE accounts" } });
      },
      log: empty,
      settle: async () => ({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null }),
      takeEvents: () => events.splice(0),
      teardown() {},
    };
    const app = host({
      open: () => ({}),
      act: () => {
        throw fail("boom");
      },
      scheduler: () => scheduler,
    });
    const t: Test<unknown, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "act-fails",
      hosts: { app },
      choices: () => [],
    };
    const got = await run([t], [open(1), act(2, { app: "update" }), close(3)]);
    expect(got[1]).toMatchObject({ ok: false, error: { kind: "assert" } });
    expect(got[1]!.events).toContainEqual({
      node: "app",
      name: "db.release",
      tNs: T0,
      data: { label: "c1: UPDATE accounts" },
    });
  });

  test("a db scheduler and a runtime scheduler each begin on their own stream's schedule", async () => {
    const dbGate = dbScheduler();
    const runtimeBegun: (Schedule | undefined)[] = [];
    const runtimeScheduler: HostScheduler = {
      begin: (schedule) => {
        runtimeBegun.push(schedule);
      },
      log: empty,
      settle: async () => ({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null }),
      teardown: () => {},
    };
    const app = host({ open: () => ({}), act: () => ({}), scheduler: () => [runtimeScheduler, dbGate.scheduler] });
    const t: Test<unknown, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "both",
      hosts: { app },
      choices: () => [],
    };
    const runtime: Schedule = { strategy: "random", seed: 1n };
    const db: Schedule = { strategy: "pct", seed: 9n };
    const got = await run([t], [open(1), act(2, { app: "update" }, runtime, T0, db), close(3)]);
    expect(got.map((r) => r.ok)).toEqual([true, true, true]);
    expect(runtimeBegun.filter((s) => s !== undefined)).toEqual([runtime]);
    expect(dbGate.begun.filter((s) => s !== undefined)).toEqual([db]);
    expect(got[1]!.decisions.runtime).toEqual(empty());
    expect(got[1]!.decisions.db?.decisions).toHaveLength(1);
  });

  test("a concurrent round keeps the db schedule its first act carried", async () => {
    const gate = dbScheduler();
    const app = host({ open: () => ({}), act: () => ({}), scheduler: () => gate.scheduler });
    const t: Test<unknown, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "db-round",
      concurrency: 2,
      hosts: { app },
      choices: () => [],
    };
    const runtime: Schedule = { strategy: "random", seed: 1n, calls: 2 };
    const db: Schedule = { strategy: "pct", seed: 9n, calls: 2 };
    // Only the round's first act carries schedules; launching it with the last act's (none) drops db.
    const got = await run([t], [open(1), act(2, { app: "a" }, runtime, T0, db), act(3, { app: "b" }), close(4)]);
    expect(got.map((r) => r.ok)).toEqual([true, true, true, true]);
    expect(gate.begun.filter((s) => s !== undefined)).toEqual([db]);
  });
});

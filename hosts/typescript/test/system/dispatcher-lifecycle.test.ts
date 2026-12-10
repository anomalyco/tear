import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  type ActOutcome,
  type Message,
  type NodeInfo,
  type PlatformAdapter,
  type Ran,
  type RuntimeAdapter,
  type ScheduleLog,
  type SystemEvent,
  SystemHostDispatcher,
  type SystemReply,
  type SystemRequest,
  TEAR_EPOCH_NS,
  type WireMessage,
} from "../../src/system/index.ts";

const T = TEAR_EPOCH_NS;

interface Deferred<A> {
  readonly promise: Promise<A>;
  resolve(value: A): void;
  reject(err: unknown): void;
}

function deferred<A>(): Deferred<A> {
  let resolve!: (value: A) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<A>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

/** A promise that settles `depth` microtasks after `source` does. */
function deep<A>(source: Promise<A>, depth: number): Promise<A> {
  let p = source;
  for (let i = 0; i < depth; i++) p = p.then((v) => v);
  return p;
}

class QuietRuntime implements RuntimeAdapter {
  install(): void {}
  begin(): void {}
  async run<A>(_node: string, invoke: () => A | Promise<A>): Promise<Ran<A>> {
    return { done: true, value: await invoke() };
  }
  quiet() {
    return { idle: true, nextTimerNs: null };
  }
  drainDecisions(): ScheduleLog {
    return { decisions: [], forced: 0 };
  }
  purge(): void {}
}

/**
 * One node `n`. An action `{ wait: key }` replies pending on the deferred named `key` (settling
 * through a 32-step promise chain); a delivered message runs the script registered for its `conn`.
 */
class ScriptedPlatform implements PlatformAdapter {
  readonly waits = new Map<string, Deferred<unknown>>();
  readonly scripts = new Map<string, () => void>();
  closes = 0;
  /** Holds the node not quiet (an `act` with `busy: true` sets it). */
  busy = false;
  /** The platform stream's log; `open` makes a start-up choice in it, outside any request. */
  log: ScheduleLog = { decisions: [], forced: 0 };
  nodes(): NodeInfo[] {
    return [{ name: "n" }];
  }
  async open(): Promise<void> {
    this.log = { decisions: [{ pick: 0, runnable: ["boot-a", "boot-b"] }], forced: 0 };
  }
  wait(key: string): Deferred<unknown> {
    let d = this.waits.get(key);
    if (d === undefined) {
      d = deferred();
      this.waits.set(key, d);
    }
    return d;
  }
  async act(_node: string, action: unknown): Promise<ActOutcome> {
    const a = action as { wait?: string; settleNow?: unknown; busy?: boolean; release?: boolean };
    if (a.release === true) this.busy = false;
    if (a.busy === true) this.busy = true;
    if (a.wait === undefined) return { kind: "done", result: null };
    const d = this.wait(a.wait);
    if ("settleNow" in a) d.resolve(a.settleNow);
    return { kind: "pending", id: a.wait, settled: deep(d.promise, 32) };
  }
  async deliver(_node: string, item: WireMessage | "timers"): Promise<void> {
    if (item === "timers") return;
    const script = this.scripts.get(item.conn);
    if (script === undefined) throw new Error(`no script for ${item.conn}`);
    script();
  }
  async observe(): Promise<unknown> {
    return null;
  }
  quiet(): boolean {
    return !this.busy;
  }
  evict(): void {}
  async close(): Promise<void> {
    this.closes += 1;
  }
  drainOut(): Message[] {
    return [];
  }
  drainEvents(): SystemEvent[] {
    return [];
  }
  drainNodes(): NodeInfo[] {
    return [];
  }
  drainDecisions(): ScheduleLog {
    const log = this.log;
    this.log = { decisions: [], forced: 0 };
    return log;
  }
}

const open: SystemRequest = { op: "open", seed: 1n, nowNs: T, nodes: ["n"], urls: {}, dataDir: "/tmp/x", bug: null, restart: false };
const act = (key: string, extra: Record<string, unknown> = {}): SystemRequest => ({
  op: "act",
  node: "n",
  nowNs: T,
  action: { wait: key, ...extra },
  schedules: {},
});
const turn = (conn: string): SystemRequest => ({
  op: "turn",
  node: "n",
  nowNs: T,
  deliver: { seq: 1n, conn, from: "peer", to: "n", kind: "end" },
  schedules: {},
});

function setup() {
  const platform = new ScriptedPlatform();
  const dispatcher = new SystemHostDispatcher(platform, new QuietRuntime());
  return { platform, send: (id: number, r: SystemRequest): Promise<SystemReply> => dispatcher.handle(id, r) };
}

let unhandled: unknown[] = [];
const onUnhandled = (reason: unknown) => {
  unhandled.push(reason);
};
beforeEach(() => {
  unhandled = [];
  process.on("unhandledRejection", onUnhandled);
});
afterEach(() => {
  process.off("unhandledRejection", onUnhandled);
});

describe("pending acts (review B1)", () => {
  test("a pending act settled inside a turn is in that turn's done, however long its promise chain", async () => {
    const s = setup();
    await s.send(1, open);
    expect(await s.send(2, act("a"))).toMatchObject({ ok: true, pending: true, done: [] });
    s.platform.scripts.set("c/1", () => s.platform.wait("a").resolve({ got: 1 }));
    expect(await s.send(3, turn("c/1"))).toMatchObject({ ok: true, done: [{ id: 2, result: { got: 1 } }] });
  });

  test("a pending act already settled when act returns is in the act's own reply", async () => {
    const s = setup();
    await s.send(1, open);
    expect(await s.send(2, act("a", { settleNow: "early" }))).toMatchObject({ ok: true, pending: true, done: [{ id: 2, result: "early" }] });
  });

  test("a rejected pending act becomes an error done entry, never an unhandled rejection", async () => {
    const s = setup();
    await s.send(1, open);
    await s.send(2, act("a"));
    s.platform.scripts.set("c/1", () => s.platform.wait("a").reject(new Error("peer reset")));
    expect(await s.send(3, turn("c/1"))).toMatchObject({ ok: true, done: [{ id: 2, error: "peer reset" }] });
    await new Promise((r) => setTimeout(r, 5));
    expect(unhandled).toEqual([]);
  });

  test("concurrent pending acts finishing out of order are reported in completion order", async () => {
    const s = setup();
    await s.send(1, open);
    await s.send(2, act("a"));
    await s.send(3, act("b"));
    await s.send(4, act("c"));
    s.platform.scripts.set("c/1", () => {
      s.platform.wait("c").resolve("C");
      s.platform.wait("a").reject(new Error("A failed"));
    });
    s.platform.scripts.set("c/2", () => s.platform.wait("b").resolve("B"));
    expect(await s.send(5, turn("c/1"))).toMatchObject({ ok: true, done: [{ id: 4, result: "C" }, { id: 2, error: "A failed" }] });
    expect(await s.send(6, turn("c/2"))).toMatchObject({ ok: true, done: [{ id: 3, result: "B" }] });
  });

  test("re-open without close (after a mid-turn failure) resets the trial; stale acts never report", async () => {
    const s = setup();
    await s.send(1, open);
    await s.send(2, act("old"));
    s.platform.scripts.set("c/1", () => {
      throw new Error("handler crashed");
    });
    expect(await s.send(3, turn("c/1"))).toMatchObject({ ok: false, error: { kind: "defect" } });
    // tear starts the next trial without a close; request ids start over.
    expect(await s.send(1, open)).toMatchObject({ ok: true, done: [] });
    expect(s.platform.closes).toBe(1);
    await s.send(2, act("new"));
    s.platform.scripts.set("c/2", () => {
      s.platform.wait("old").resolve("stale");
      s.platform.wait("new").resolve("fresh");
    });
    expect(await s.send(3, turn("c/2"))).toMatchObject({ ok: true, done: [{ id: 2, result: "fresh" }] });
  });

  test("close drops pending acts; their late results don't reach the next trial", async () => {
    const s = setup();
    await s.send(1, open);
    await s.send(2, act("x"));
    expect(await s.send(3, { op: "close" })).toMatchObject({ ok: true, done: [] });
    await s.send(1, open);
    s.platform.scripts.set("c/1", () => s.platform.wait("x").reject(new Error("late")));
    expect(await s.send(2, turn("c/1"))).toMatchObject({ ok: true, done: [] });
    await new Promise((r) => setTimeout(r, 5));
    expect(unhandled).toEqual([]);
  });

  test("a pending act whose request fails the quiet check never reports done (review v2 SF1)", async () => {
    const s = setup();
    await s.send(1, open);
    expect(await s.send(2, act("held", { busy: true }))).toMatchObject({ ok: false, error: { kind: "no-quiet" } });
    expect(await s.send(3, { op: "act", node: "n", nowNs: T, action: { release: true }, schedules: {} })).toMatchObject({ ok: true });
    s.platform.scripts.set("c/1", () => s.platform.wait("held").resolve("late"));
    expect(await s.send(4, turn("c/1"))).toMatchObject({ ok: true, done: [] });
  });

  test("a platform choice made outside any request never reaches a request's reply (review v2 B1)", async () => {
    const s = setup();
    await s.send(1, open);
    const reply = await s.send(2, { op: "act", node: "n", nowNs: T, action: {}, schedules: {} });
    expect(reply).toMatchObject({ ok: true, decisions: { platform: { decisions: [], forced: 0 } } });
  });
});

import { describe, expect, test } from "bun:test";
import {
  type Message,
  type ScheduleLog,
  SystemHostDispatcher,
  type SystemReply,
  type SystemRequest,
  TEAR_EPOCH_NS,
  type WireMessage,
  decodeSystemReply,
  decodeSystemRequest,
  encodeSystemReply,
  encodeSystemRequest,
} from "../../src/system/index.ts";
import { MemoryPlatform, MemoryRuntime } from "./memory.ts";

const T = TEAR_EPOCH_NS;
const MS = 1_000_000n;

function named(log: ScheduleLog): { pick: number; runnable: string[] }[] {
  return log.decisions.map((d) => ({ pick: d.pick, runnable: d.runnable.map((id) => log.labels?.[id] ?? id) }));
}

function system() {
  const runtime = new MemoryRuntime();
  const platform = new MemoryPlatform(runtime);
  const dispatcher = new SystemHostDispatcher(platform, runtime);
  let nextId = 1;
  let seq = 0n;
  const send = async (request: SystemRequest): Promise<SystemReply> => {
    const decoded = decodeSystemRequest(encodeSystemRequest(nextId++, request));
    return decodeSystemReply(encodeSystemReply(await dispatcher.handle(decoded.id, decoded.request)));
  };
  const number = (m: Message): WireMessage => ({ ...m, seq: ++seq });
  const open = () =>
    send({ op: "open", seed: 7n, nowNs: T, nodes: ["client", "server"], urls: {}, dataDir: "/tmp/x", bug: null, restart: false });
  const request = (path: string): WireMessage => ({
    seq: ++seq,
    conn: `client/${seq}`,
    from: "client",
    to: "server",
    kind: "request",
    method: "GET",
    url: `http://server.tear.test${path}`,
    headers: {},
    body: null,
  });
  return { runtime, platform, dispatcher, send, number, open, request };
}

describe("decisions are per request (review v2 B1)", () => {
  test("a request that fails in enter or runs nothing reports no decisions, never the previous request's", async () => {
    const s = system();
    await s.open();
    const served = await s.send({ op: "turn", node: "server", nowNs: T + MS, deliver: s.request("/get/a"), schedules: {} });
    expect(named(served.decisions.runtime)).toEqual([{ pick: 0, runnable: ["read", "audit"] }]);
    expect(named(served.decisions.platform)).toEqual([{ pick: 0, runnable: ["gate in", "gate out"] }]);

    // The clock can't go back: enter fails before anything runs.
    const backwards = await s.send({ op: "turn", node: "server", nowNs: T, timers: true, schedules: {} });
    expect(backwards).toMatchObject({ ok: false, error: { kind: "protocol" } });
    expect(backwards.decisions).toEqual({ platform: { decisions: [], forced: 0 }, runtime: { decisions: [], forced: 0 }, db: { decisions: [], forced: 0 } });

    // A platform-only action never calls runtime.run.
    const released = await s.send({ op: "act", node: "server", nowNs: T + MS, action: { kind: "release" }, schedules: {} });
    expect(released).toMatchObject({ ok: true });
    expect(released.decisions).toEqual({ platform: { decisions: [], forced: 0 }, runtime: { decisions: [], forced: 0 }, db: { decisions: [], forced: 0 } });
  });

  test("choices made outside any request (start-up work in open) never reach a request's reply", async () => {
    const s = system();
    const opened = await s.send({ op: "open", seed: 1n, nowNs: T, nodes: ["client", "server"], urls: {}, dataDir: "/tmp/x", bug: "open-choices", restart: false });
    expect(opened).toMatchObject({ ok: true });
    const empty = { platform: { decisions: [], forced: 0 }, runtime: { decisions: [], forced: 0 }, db: { decisions: [], forced: 0 } };
    // A request that fails in enter begins no stream: no decisions at all.
    const backwards = await s.send({ op: "act", node: "server", nowNs: T - 1n, action: { kind: "release" }, schedules: {} });
    expect(backwards).toMatchObject({ ok: false, error: { kind: "protocol" } });
    expect(backwards.decisions).toEqual(empty);
    // A request that runs nothing reports an empty log, not the start-up choice.
    const released = await s.send({ op: "act", node: "server", nowNs: T, action: { kind: "release" }, schedules: {} });
    expect(released.decisions).toEqual(empty);
  });

  test("two runtime.run calls in one turn share one schedule cursor and one log", async () => {
    const s = system();
    await s.open();
    const reply = await s.send({
      op: "turn",
      node: "server",
      nowNs: T,
      deliver: s.request("/twice"),
      // Index-addressed: the second choice point of the request, which is in the second run.
      schedules: { runtime: { replay: [{ at: 1, pick: 1 }] } },
    });
    expect(reply).toMatchObject({ ok: true });
    expect(named(reply.decisions.runtime)).toEqual([
      { pick: 0, runnable: ["a", "b"] },
      { pick: 1, runnable: ["c", "d"] },
    ]);
    expect(reply.events.map((e) => e.name)).toEqual(["a", "b", "d", "c"]);
    expect(reply.decisions.runtime.forced).toBe(2);
  });

  test("decisions go on the wire as Rust's ScheduleLog: decisions, labels when any, forced", async () => {
    const s = system();
    await s.open();
    const line = encodeSystemReply(await s.dispatcher.handle(9, { op: "turn", node: "server", nowNs: T, deliver: s.request("/get/a"), schedules: {} }));
    const decisions = JSON.stringify(JSON.parse(line).decisions);
    expect(decisions).toMatch(/^\{"platform":\{"decisions":\[\{"pick":0,"runnable":\["1","2"\]\}\],"labels":\{"1":"gate in","2":"gate out"\},"forced":0\},"runtime":\{"decisions":\[\{"pick":0,"runnable":\["\d+","\d+"\]\}\],"labels":\{"\d+":"read","\d+":"audit"\},"forced":1\}\}$/);
    const quiet = encodeSystemReply(await s.dispatcher.handle(10, { op: "settle", node: "server", nowNs: T }));
    expect(JSON.stringify(JSON.parse(quiet).decisions)).toBe('{"platform":{"decisions":[],"forced":0},"runtime":{"decisions":[],"forced":0}}');
  });
});

describe("open fails cleanly and replies quiet (review v2 SF1)", () => {
  const opening = (bug: string | null, nodes = ["client", "server"]): SystemRequest => ({
    op: "open",
    seed: 1n,
    nowNs: T,
    nodes,
    urls: {},
    dataDir: "/tmp/x",
    bug,
    restart: false,
  });

  test("a node-list mismatch closes the half-open trial", async () => {
    const s = system();
    expect(await s.send(opening(null, ["client"]))).toMatchObject({ ok: false, error: { kind: "unknown-node" } });
    expect(s.dispatcher.isOpen).toBe(false);
    expect(s.runtime.shutdowns).toBe(1);
    expect(await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "ping" }, schedules: {} })).toMatchObject({
      ok: false,
      error: { kind: "not-open" },
    });
  });

  test("a platform that throws in open leaves the host closed", async () => {
    const s = system();
    expect(await s.send(opening("open-throws"))).toMatchObject({ ok: false, error: { kind: "defect", message: "the app failed to start" } });
    expect(s.dispatcher.isOpen).toBe(false);
    expect(await s.send({ op: "settle", node: "server", nowNs: T })).toMatchObject({ ok: false, error: { kind: "not-open" } });
    expect(await s.send(opening(null))).toMatchObject({ ok: true });
  });

  test("open replies only once every static node is quiet", async () => {
    const s = system();
    expect(await s.send(opening("open-busy"))).toMatchObject({
      ok: false,
      error: { kind: "no-quiet", message: expect.stringContaining("server isn't quiet after open") },
    });
    expect(s.dispatcher.isOpen).toBe(false);
  });
});

describe("platform timers survive eviction (review v2 SF3)", () => {
  test("an evicted node's storage alarm is still its timer, and firing it wakes the node", async () => {
    const s = system();
    await s.open();
    expect(await s.send({ op: "act", node: "server", nowNs: T, action: { kind: "alarm", ms: 500 }, schedules: {} })).toMatchObject({
      ok: true,
      nextTimerNs: T + 50n * MS, // the runtime's heartbeat comes first
    });
    const evicted = await s.send({ op: "evict", node: "server", nowNs: T + MS });
    expect(evicted).toMatchObject({ ok: true, nextTimerNs: T + 500n * MS });
    expect(evicted.timers).toEqual({ client: null, server: T + 500n * MS });
    expect(await s.send({ op: "settle", node: "server", nowNs: T + MS })).toMatchObject({ ok: true, result: { evicted: true } });
    const fired = await s.send({ op: "turn", node: "server", nowNs: T + 500n * MS, timers: true, schedules: {} });
    expect(fired).toMatchObject({ ok: true, events: [{ node: "server", name: "alarm", tNs: T + 500n * MS }], nextTimerNs: null });
    expect(s.platform.wakes).toBe(1);
  });

  test("an evicted node with no surviving timer leaves the timers map", async () => {
    const s = system();
    await s.open();
    const evicted = await s.send({ op: "evict", node: "server", nowNs: T });
    expect(evicted).toMatchObject({ ok: true, nextTimerNs: null, timers: { client: null } });
    expect("server" in evicted.timers).toBe(false);
  });
});

describe("settle-did-work catches every kind of work (review v2 SF2)", () => {
  test("an event recorded while observing", async () => {
    const s = system();
    await s.open();
    s.platform.flags.observeEmits = true;
    const reply = await s.send({ op: "settle", node: "client", nowNs: T });
    expect(reply).toMatchObject({ ok: false, error: { kind: "settle-did-work", message: expect.stringContaining("recorded 1 event") } });
    expect(reply.events).toEqual([{ node: "client", name: "rendered", tNs: T }]);
  });

  test("a pending act finished by observing", async () => {
    const s = system();
    await s.open();
    expect(await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "get", key: "a" }, schedules: {} })).toMatchObject({ pending: true });
    s.platform.flags.observeAnswers = true;
    const reply = await s.send({ op: "settle", node: "client", nowNs: T });
    expect(reply).toMatchObject({ ok: false, error: { kind: "settle-did-work", message: expect.stringContaining("finished 1 pending act") } });
    expect(reply.done).toEqual([{ id: 2, result: { got: "observed" } }]);
  });

  test("a timer armed while observing, on a live node or an evicted one", async () => {
    const s = system();
    await s.open();
    s.platform.flags.observeArms = true;
    const live = await s.send({ op: "settle", node: "client", nowNs: T });
    expect(live).toMatchObject({ ok: false, error: { kind: "settle-did-work", message: expect.stringContaining("changed the node's timers") } });
    expect(live.timers["client"]).toBe(T + 1_000n * MS);

    s.platform.flags.observeArms = false;
    await s.send({ op: "evict", node: "server", nowNs: T });
    s.platform.flags.observeArms = true;
    const evicted = await s.send({ op: "settle", node: "server", nowNs: T });
    expect(evicted).toMatchObject({ ok: false, error: { kind: "settle-did-work", message: expect.stringContaining("changed the node's timers") } });
  });

  test("an observe that does nothing still passes", async () => {
    const s = system();
    await s.open();
    expect(await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "get", key: "a" }, schedules: {} })).toMatchObject({ pending: true });
    expect(await s.send({ op: "settle", node: "client", nowNs: T })).toMatchObject({ ok: true, done: [], events: [] });
  });

  test("failed act does not leak its own settled result into reply.done", async () => {
    const s = system();
    await s.open();
    s.platform.act = async () => ({ kind: "pending", id: "leak", settled: Promise.resolve("leaked") });
    s.platform.quiet = () => false;

    const reply = await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "get", key: "a" }, schedules: {} });
    expect(reply).toMatchObject({ ok: false, error: { kind: "no-quiet" } });
    expect(reply.done).toEqual([]);
  });
});

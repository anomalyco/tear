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
  serveSystemOn,
} from "../../src/system/index.ts";
import { MemoryPlatform, MemoryRuntime } from "./memory.ts";

/** A stream log's decisions with task ids replaced by their labels. */
export function named(log: ScheduleLog): { pick: number; runnable: string[] }[] {
  return log.decisions.map((d) => ({ pick: d.pick, runnable: d.runnable.map((id) => log.labels?.[id] ?? id) }));
}

const T = TEAR_EPOCH_NS;
const MS = 1_000_000n;

/** A host under test, driven the way tear drives it: every request and reply goes over the wire. */
function system() {
  const runtime = new MemoryRuntime();
  const platform = new MemoryPlatform(runtime);
  const dispatcher = new SystemHostDispatcher(platform, runtime);
  let nextId = 1;
  let seq = 0n;
  const send = async (request: SystemRequest): Promise<SystemReply> => {
    const line = encodeSystemRequest(nextId++, request);
    const decoded = decodeSystemRequest(line);
    const reply = await dispatcher.handle(decoded.id, decoded.request);
    return decodeSystemReply(encodeSystemReply(reply));
  };
  /** What tear's switch does with a sent message: number it. */
  const number = (m: Message): WireMessage => ({ ...m, seq: ++seq });
  const open = () =>
    send({
      op: "open",
      seed: 7n,
      nowNs: T,
      nodes: ["client", "server"],
      urls: { client: "http://client.tear.test", server: "http://server.tear.test" },
      dataDir: "/tmp/tear-trial",
      bug: null,
      restart: false,
    });
  return { runtime, platform, dispatcher, send, number, open, nextId: () => nextId };
}

function ok(reply: SystemReply): asserts reply is Extract<SystemReply, { ok: true }> {
  if (!reply.ok) throw new Error(`expected ok, got ${reply.error.kind}: ${reply.error.message}`);
}

describe("a two-node system through PlatformAdapter + RuntimeAdapter", () => {
  test("open, boot settle on T, observe every node", async () => {
    const s = system();
    const opened = await s.open();
    ok(opened);
    expect(s.runtime.seed).toBe(7n);
    expect(s.platform.opened?.dataDir).toBe("/tmp/tear-trial");
    expect(opened.timers).toEqual({ client: null, server: T + 50n * MS });
    expect(opened.nextTimerNs).toBe(T + 50n * MS);

    // Boot settle: the server's heartbeat is within the horizon, so tear moves T to it.
    const boot = await s.send({ op: "turn", node: "server", nowNs: T + 50n * MS, timers: true, schedules: {} });
    ok(boot);
    expect(boot.events).toEqual([{ node: "server", name: "heartbeat", tNs: T + 50n * MS }]);
    expect(boot.nextTimerNs).toBeNull();

    const client = await s.send({ op: "settle", node: "client", nowNs: T + 50n * MS });
    const server = await s.send({ op: "settle", node: "server", nowNs: T + 50n * MS });
    expect(client).toMatchObject({ ok: true, result: { received: [], inFlight: 0 }, out: [] });
    expect(server).toMatchObject({ ok: true, result: { hits: 0, served: [] } });
  });

  test("an act that awaits its peer replies pending, and its result arrives in a later turn's done", async () => {
    const s = system();
    ok(await s.open());
    const actId = s.nextId();
    const acted = await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "get", key: "a" }, schedules: {} });
    ok(acted);
    expect("pending" in acted && acted.pending).toBe(true);
    expect("result" in acted).toBe(false);
    expect(acted.out).toEqual([
      { conn: "client/1", from: "client", to: "server", kind: "request", method: "GET", url: "http://server.tear.test/get/a", headers: {}, body: null },
    ]);

    // The switch delivers the request; the server answers after a platform and a runtime choice.
    const served = await s.send({ op: "turn", node: "server", nowNs: T, deliver: s.number(acted.out[0]!), schedules: {} });
    ok(served);
    expect(served.out).toEqual([
      { conn: "client/1", from: "server", to: "client", kind: "response", status: 200, headers: {}, body: { text: "apple" } },
    ]);
    expect(named(served.decisions.platform)).toEqual([{ pick: 0, runnable: ["gate in", "gate out"] }]);
    expect(named(served.decisions.runtime)).toEqual([{ pick: 0, runnable: ["read", "audit"] }]);
    expect(served.done).toEqual([]);

    const answered = await s.send({ op: "turn", node: "client", nowNs: T, deliver: s.number(served.out[0]!), schedules: {} });
    ok(answered);
    expect(answered.done).toEqual([{ id: actId, result: { got: "apple" } }]);
    expect(answered.events).toEqual([{ node: "client", name: "got", tNs: T, data: { key: "a", body: "apple" } }]);

    const snap = await s.send({ op: "settle", node: "client", nowNs: T });
    expect(snap).toMatchObject({ ok: true, result: { received: ["apple"], inFlight: 0 } });
  });

  test("the runtime schedule reaches the runtime: a replayed deviation runs audit first", async () => {
    const s = system();
    ok(await s.open());
    const acted = await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "get", key: "b" }, schedules: {} });
    ok(acted);
    const served = await s.send({
      op: "turn",
      node: "server",
      nowNs: T,
      deliver: s.number(acted.out[0]!),
      schedules: { runtime: { replay: [{ at: 0, pick: 1, among: ["read", "audit"], nth: 1 }] }, platform: { replay: [{ at: 0, pick: 1 }] } },
    });
    ok(served);
    expect(named(served.decisions.runtime)).toEqual([{ pick: 1, runnable: ["read", "audit"] }]);
    expect(named(served.decisions.platform)).toEqual([{ pick: 1, runnable: ["gate in", "gate out"] }]);
  });

  test("quiet is platform.quiet AND runtime.quiet", async () => {
    const s = system();
    ok(await s.open());
    // The runtime is idle but the platform holds I/O open.
    const held = await s.send({ op: "act", node: "server", nowNs: T, action: { kind: "hold" }, schedules: {} });
    expect(held).toMatchObject({ ok: false, error: { kind: "no-quiet", message: expect.stringContaining("platform still busy") } });
    ok(await s.send({ op: "act", node: "server", nowNs: T, action: { kind: "release" }, schedules: {} }));

    // The platform is quiet but work was left runnable on the runtime.
    const leaked = await s.send({ op: "act", node: "server", nowNs: T, action: { kind: "leak" }, schedules: {} });
    expect(leaked).toMatchObject({ ok: false, error: { kind: "no-quiet", message: expect.stringContaining("runtime still busy") } });
    // A turn runs it, and the node is quiet again.
    const drained = await s.send({ op: "turn", node: "server", nowNs: T, timers: true, schedules: {} });
    expect(drained).toMatchObject({ ok: true, events: [{ node: "server", name: "late", tNs: T }] });

    // A timer due at T isn't quiet either: settle refuses before observing.
    const due = await s.send({ op: "settle", node: "server", nowNs: T + 50n * MS });
    expect(due).toMatchObject({ ok: false, error: { kind: "no-quiet", message: expect.stringContaining("before settle") } });
  });

  test("settle only observes: output or lost quiet fails as settle-did-work, with what it did", async () => {
    const s = system();
    ok(await s.open());
    s.platform.flags.observeSends = true;
    const sent = await s.send({ op: "settle", node: "client", nowNs: T });
    expect(sent).toMatchObject({ ok: false, error: { kind: "settle-did-work", message: expect.stringContaining("sent 1 message") } });
    expect(sent.out).toEqual([{ conn: "client/0", from: "client", to: "client", kind: "chunk", body: { text: "render" } }]);

    s.platform.flags.observeSends = false;
    s.platform.flags.observeWakes = true;
    const woke = await s.send({ op: "settle", node: "client", nowNs: T });
    expect(woke).toMatchObject({ ok: false, error: { kind: "settle-did-work", message: expect.stringContaining("not quiet") } });

    s.platform.flags.observeWakes = false;
    ok(await s.send({ op: "turn", node: "client", nowNs: T, timers: true, schedules: {} }));
    expect(await s.send({ op: "settle", node: "client", nowNs: T })).toMatchObject({ ok: true });
  });

  test("a mid-turn failure replies ok: false with the decisions, events and messages before it", async () => {
    const s = system();
    ok(await s.open());
    const boom: WireMessage = {
      seq: 9n,
      conn: "client/9",
      from: "client",
      to: "server",
      kind: "request",
      method: "POST",
      url: "http://server.tear.test/boom",
      headers: {},
      body: null,
    };
    const failed = await s.send({ op: "turn", node: "server", nowNs: T, deliver: boom, schedules: {} });
    expect(failed.ok).toBe(false);
    if (failed.ok) return;
    expect(failed.error).toEqual({ kind: "defect", message: "handler crashed", stack: expect.stringContaining("at ") });
    expect(failed.events).toEqual([
      { node: "server", name: "boom.start", tNs: T },
      { node: "server", name: "first", tNs: T },
    ]);
    expect(failed.out).toEqual([{ conn: "client/9", from: "server", to: "client", kind: "enqueue", queue: "audit", body: { text: "boom" } }]);
    expect(named(failed.decisions.runtime)).toEqual([{ pick: 0, runnable: ["first", "second"] }]);
    expect(named(failed.decisions.platform)).toEqual([{ pick: 0, runnable: ["gate in", "gate out"] }]);
    expect(failed.timers).toEqual({ client: null, server: T + 50n * MS });
  });

  test("dynamic nodes are reported, then addressable; unknown nodes fail", async () => {
    const s = system();
    ok(await s.open());
    const spawned = await s.send({ op: "act", node: "server", nowNs: T, action: { kind: "spawn", name: "w1" }, schedules: {} });
    ok(spawned);
    expect(spawned.nodes).toEqual([{ name: "worker:w1" }]);
    expect(spawned.timers["worker:w1"]).toBe(T + 100n * MS);
    expect(s.dispatcher.nodeStates().get("worker:w1")).toEqual({ dynamic: true, evicted: false });

    const pinged = await s.send({ op: "act", node: "worker:w1", nowNs: T, action: { kind: "ping" }, schedules: {} });
    expect(pinged).toMatchObject({ ok: true, result: { pong: "worker:w1" }, nodes: [] });
    const ticked = await s.send({ op: "turn", node: "worker:w1", nowNs: T + 100n * MS, timers: true, schedules: {} });
    expect(ticked).toMatchObject({ ok: true, events: [{ node: "worker:w1", name: "tick", tNs: T + 100n * MS }] });

    const unknown = await s.send({ op: "act", node: "worker:nope", nowNs: T + 100n * MS, action: { kind: "ping" }, schedules: {} });
    expect(unknown).toMatchObject({ ok: false, error: { kind: "unknown-node" } });
  });

  test("evict purges the node's tasks and timers without finalizers; observe doesn't wake it", async () => {
    const s = system();
    ok(await s.open());
    const acted = await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "get", key: "a" }, schedules: {} });
    ok(acted);
    ok(await s.send({ op: "turn", node: "server", nowNs: T, deliver: s.number(acted.out[0]!), schedules: {} }));
    const waitId = s.nextId();
    const waiting = await s.send({ op: "act", node: "server", nowNs: T, action: { kind: "wait", ms: 1000 }, schedules: {} });
    expect(waiting).toMatchObject({ ok: true, pending: true });
    expect(s.runtime.quiet("server").nextTimerNs).toBe(T + 50n * MS);

    const evicted = await s.send({ op: "evict", node: "server", nowNs: T + 10n * MS });
    ok(evicted);
    expect(evicted.done).toEqual([{ id: waitId, error: "node server was evicted" }]);
    expect(evicted.timers).toEqual({ client: null });
    expect(s.runtime.purged).toEqual(["server"]);
    expect(s.runtime.quiet("server")).toEqual({ idle: true, nextTimerNs: null });
    expect(s.runtime.finalized).toEqual([]);
    expect(s.dispatcher.nodeStates().get("server")).toEqual({ dynamic: false, evicted: true });

    // Memory is gone, storage kept; observing reads storage and doesn't wake the node.
    const observed = await s.send({ op: "settle", node: "server", nowNs: T + 10n * MS });
    expect(observed).toMatchObject({ ok: true, result: { evicted: true, served: ["a"] } });
    expect(s.platform.wakes).toBe(0);
    // Its timers are gone: time passing fires nothing.
    const later = await s.send({ op: "turn", node: "client", nowNs: T + 2000n * MS, timers: true, schedules: {} });
    expect(later).toMatchObject({ ok: true, events: [] });

    // New work wakes it (memory fresh), as a request to an evicted Durable Object does.
    const woken = await s.send({ op: "act", node: "server", nowNs: T + 2000n * MS, action: { kind: "ping" }, schedules: {} });
    expect(woken).toMatchObject({ ok: true, result: { pong: "server" } });
    expect(s.platform.wakes).toBe(1);
    expect(s.dispatcher.nodeStates().get("server")?.evicted).toBe(false);
    const fresh = await s.send({ op: "settle", node: "server", nowNs: T + 2000n * MS });
    expect(fresh).toMatchObject({ ok: true, result: { hits: 0, served: ["a"] } });

    // The purged finalizer is gone for good: not even a clean close runs it.
    ok(await s.send({ op: "close" }));
    expect(s.runtime.finalized).toEqual([]);
  });

  test("close ends the trial; requests outside one fail; the clock never moves backwards", async () => {
    const s = system();
    expect(await s.send({ op: "settle", node: "client", nowNs: T })).toMatchObject({ ok: false, error: { kind: "not-open" } });
    // Without eviction, close shuts down cleanly and runs finalizers.
    ok(await s.open());
    ok(await s.send({ op: "close" }));
    expect(s.runtime.finalized).toEqual(["server:flush"]);
    ok(await s.open());
    // A second open resets the warm host: the old trial is closed first.
    ok(await s.open());
    expect(s.runtime.shutdowns).toBe(2);
    ok(await s.send({ op: "turn", node: "client", nowNs: T + 5n, timers: true, schedules: {} }));
    expect(await s.send({ op: "turn", node: "client", nowNs: T + 4n, timers: true, schedules: {} })).toMatchObject({
      ok: false,
      error: { kind: "protocol", message: expect.stringContaining("backwards") },
    });
    // A pending act's result never leaks into the next trial.
    ok(await s.send({ op: "act", node: "client", nowNs: T + 5n, action: { kind: "get", key: "a" }, schedules: {} }));
    const closed = await s.send({ op: "close" });
    ok(closed);
    expect(await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "ping" }, schedules: {} })).toMatchObject({
      ok: false,
      error: { kind: "not-open" },
    });
    ok(await s.open());
    expect(await s.send({ op: "act", node: "client", nowNs: T, action: { kind: "ping" }, schedules: {} })).toMatchObject({
      ok: true,
      done: [],
    });
  });

  test("open fails when the host's static nodes don't match the list", async () => {
    const s = system();
    const reply = await s.send({
      op: "open",
      seed: 1n,
      nowNs: T,
      nodes: ["client"],
      urls: {},
      dataDir: "/tmp/x",
      bug: null,
      restart: false,
    });
    expect(reply).toMatchObject({ ok: false, error: { kind: "unknown-node", message: expect.stringContaining("server") } });
  });
});

describe("serveSystemOn", () => {
  test("serves lines, answers undecodable requests with protocol failures, and keeps going", async () => {
    const runtime = new MemoryRuntime();
    const dispatcher = new SystemHostDispatcher(new MemoryPlatform(runtime), runtime);
    async function* lines() {
      yield encodeSystemRequest(1, {
        op: "open",
        seed: 3n,
        nowNs: T,
        nodes: ["client", "server"],
        urls: {},
        dataDir: "/tmp/x",
        bug: "planted",
        restart: false,
      });
      yield JSON.stringify({ v: 4, id: 2, op: "act", node: "client", nowNs: 1, action: null, schedules: {} });
      yield JSON.stringify({ v: 4, id: 3, op: "teleport" });
      yield encodeSystemRequest(4, { op: "act", node: "client", nowNs: T, action: { kind: "ping" }, schedules: {} });
      yield encodeSystemRequest(5, { op: "close" });
    }
    const frames: string[] = [];
    await serveSystemOn(dispatcher, lines(), (f) => frames.push(f));
    const replies = frames.map((f) => decodeSystemReply(f));
    expect(replies.map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [2, false],
      [3, false],
      [4, true],
      [5, true],
    ]);
    expect(replies[1]).toMatchObject({ error: { kind: "protocol", message: expect.stringContaining("decimal u64 string") } });
    expect(replies[2]).toMatchObject({ error: { kind: "protocol", message: "unknown op: teleport" } });
    expect(replies[3]).toMatchObject({ result: { pong: "client" } });
  });

  test("a node named with half a character fails its act as protocol, and the host still answers what follows", async () => {
    // The app names a node `"hello👋".slice(0, 6)`, a lone surrogate, which no frame can carry, not even
    // the failure's own node list or timers.
    const runtime = new MemoryRuntime();
    const dispatcher = new SystemHostDispatcher(new MemoryPlatform(runtime), runtime);
    async function* lines() {
      yield encodeSystemRequest(1, { op: "open", seed: 3n, nowNs: T, nodes: ["client", "server"], urls: {}, dataDir: "/tmp/x", bug: null, restart: false });
      yield encodeSystemRequest(2, { op: "act", node: "client", nowNs: T, action: { kind: "spawn", name: "hello\u{1F44B}", cut: 6 }, schedules: {} });
      yield JSON.stringify({ v: 4, id: 3, op: "teleport" });
      yield encodeSystemRequest(4, { op: "close" });
    }
    const frames: string[] = [];
    await serveSystemOn(dispatcher, lines(), (f) => frames.push(f));
    const replies = frames.map((f) => decodeSystemReply(f));
    expect(replies.map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [2, false],
      [3, false],
      [4, true],
    ]);
    expect(replies[1]).toMatchObject({
      error: { kind: "protocol", message: 'the reply couldn\'t be encoded: the app string at key "spawned" holds half a character (a lone surrogate) and can\'t be sent as JSON: "worker:hello\\ud83d"' },
    });
  });

  test("an error quoting half a character still reaches tear, well-formed", async () => {
    // The result's toJSON throws `new Error("hello👋".slice(0, 6))`; the failure quotes it with U+FFFD.
    const runtime = new MemoryRuntime();
    const dispatcher = new SystemHostDispatcher(new MemoryPlatform(runtime), runtime);
    async function* lines() {
      yield encodeSystemRequest(1, { op: "open", seed: 3n, nowNs: T, nodes: ["client", "server"], urls: {}, dataDir: "/tmp/x", bug: null, restart: false });
      yield encodeSystemRequest(2, { op: "act", node: "client", nowNs: T, action: { kind: "opaque", text: "hello\u{1F44B}", cut: 6 }, schedules: {} });
      yield encodeSystemRequest(3, { op: "close" });
    }
    const frames: string[] = [];
    await serveSystemOn(dispatcher, lines(), (f) => frames.push(f));
    const replies = frames.map((f) => decodeSystemReply(f));
    expect(replies.map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [2, false],
      [3, true],
    ]);
    expect(replies[1]).toMatchObject({ error: { kind: "protocol", message: "the reply couldn't be encoded: hello\uFFFD" } });
  });

  test("describe answers before open with no tests; the test is the driver's; choices and check are refused", async () => {
    const s = system();
    const described = await s.send({ op: "describe" });
    ok(described);
    expect("result" in described ? described.result : undefined).toEqual({ tests: [] });
    expect(described.timers).toEqual({});

    const choices = await s.send({ op: "choices", nowNs: T, calls: [] });
    expect(choices).toMatchObject({ ok: false, error: { kind: "not-open" } });

    ok(await s.open());
    const check = await s.send({ op: "check", nowNs: T, calls: [] });
    expect(check).toMatchObject({ ok: false, error: { kind: "protocol", message: "a system host takes no check requests: the test runs in the driver" } });
  });
});

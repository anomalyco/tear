/**
 * The unanswered-at-quiet check for Workers and Durable Objects: a handler that never answers
 * while the node waits on nothing tear could deliver fails observe as a defect naming the
 * unanswered connections; waits on timers, peers, streams, WebSockets and gate work stay quiet.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Message, type SystemReply, raw } from "@tear/host/system";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, T0_MS, fixtureHost } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

async function within<T>(label: string, p: Promise<T>, ms = 5000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = raw.setTimeout(() => reject(new Error(`${label} hung for ${ms} ms`)), ms) as ReturnType<typeof setTimeout>;
  });
  try {
    return await Promise.race([p, timeout]);
  } finally {
    if (timer !== undefined) raw.clearTimeout(timer);
  }
}

const failure = (r: SystemReply): { kind: string; message: string } | null =>
  !r.ok ? { kind: r.error.kind, message: r.error.message } : null;

const on = (replies: readonly SystemReply[], conn: string): Message[] =>
  replies.flatMap((r) => r.out).filter((m): m is Message => m.conn === conn);

const service = (rig: Rig, pay: Message) => {
  const base = { conn: pay.conn, from: pay.to, to: pay.from } as const;
  return {
    head: (headers: Record<string, string> = { "content-type": "text/plain" }) =>
      rig.sendFrom({ ...base, kind: "response", status: 200, headers, stream: true }),
    chunk: (text: string) => rig.sendFrom({ ...base, kind: "chunk", body: { text } }),
    end: () => rig.sendFrom({ ...base, kind: "end" }),
  };
};

describe("unanswered-at-quiet defects", () => {
  test("a Worker inbound request hanging on a never-settling promise fails settle as a defect naming the connection", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/hang", "GET");
    const turn = await within("the request turn", rig.next());
    expect(turn.ok).toBe(true);
    expect(rig.platform.quiet("worker")).toBe(true);
    expect(rig.response(conn)).toBeNull();

    const settled = await within("settle", rig.settle("worker"));
    expect(failure(settled)).toEqual({
      kind: "defect",
      message: `http check unanswered-at-quiet on worker: ${conn} still unanswered at quiet, and the server waits on nothing tear could deliver`,
    });

    // The failure is only an observation: the connection can still be reset and the node settles.
    rig.sendFrom({ conn, from: "client", to: "worker", kind: "reset", reason: "cancelled" });
    expect((await within("the reset turn", rig.next())).ok).toBe(true);
    expect((await within("settle after reset", rig.settle("worker"))).ok).toBe(true);
  });

  test("a Worker fetch action hanging on a never-settling promise fails settle as a defect", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const act = await within("the act", rig.act("worker", { path: "/hang", method: "GET" }));
    expect(act.ok && "pending" in act).toBe(true);
    expect(rig.platform.quiet("worker")).toBe(true);

    const settled = await within("settle", rig.settle("worker"));
    expect(failure(settled)).toEqual({
      kind: "defect",
      message: "http check unanswered-at-quiet on worker: worker/act-1 still unanswered at quiet, and the server waits on nothing tear could deliver",
    });
  });

  test("a handler that keeps waiting after its outbound reply arrives fails settle then", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const act = await within("the act", rig.act("worker", { path: "/wait/then-hang", method: "GET" }));
    expect(act.ok && "pending" in act).toBe(true);
    expect(rig.payments).toHaveLength(1);
    const pay = rig.payments[0]!;
    // While the fetch is in flight, the pending action waits on the peer.
    expect((await within("settle while fetching", rig.settle("worker"))).ok).toBe(true);

    rig.pay(pay);
    const replies = await within("the reply turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    const settled = await within("settle after the fetch", rig.settle("worker"));
    expect(failure(settled)).toEqual({
      kind: "defect",
      message: "http check unanswered-at-quiet on worker: worker/act-1 still unanswered at quiet, and the server waits on nothing tear could deliver",
    });
  });

  test("a Durable Object handler hanging on a never-settling promise fails settle as a defect naming the connection", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const client = rig.send("/probe/p/hang", "GET");
    const first = await within("the Worker turn", rig.next());
    expect(first.ok).toBe(true);
    const outbound = first.out.find((m) => m.kind === "request" && m.to === "do:Probe/p");
    expect(outbound).toBeDefined();
    const second = await within("the object turn", rig.next());
    expect(second.ok).toBe(true);
    const node = "do:Probe/p";
    expect(rig.platform.quiet(node)).toBe(true);
    expect(rig.response(client)).toBeNull();

    const settled = await within("settle on the object", rig.settle(node));
    expect(failure(settled)).toEqual({
      kind: "defect",
      message: `http check unanswered-at-quiet on ${node}: ${outbound!.conn} still unanswered at quiet, and the server waits on nothing tear could deliver`,
    });

    // The Worker is waiting on its peer, so its own node waits on something tear can deliver.
    expect((await within("settle on the Worker", rig.settle("worker"))).ok).toBe(true);

    // Eviction resets the unanswered request and cleans up the object's inbound connection.
    const evicted = await within("evict", rig.evict(node));
    expect(evicted.ok).toBe(true);
    const replies = await within("the reset turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.platform.inspect(node)!.connections.inbound).toEqual([]);
    expect(rig.response(client)!.status).toBe(500);
  });

  test("a Worker fetch action that fails after starting still tracks its hung handler", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const act = await within("the act", rig.act("worker", { path: "/hang-after-unhooked", method: "GET" }));
    expect(act.ok).toBe(false);
    if (!act.ok) {
      expect(act.error.kind).toBe("unhooked-traffic");
      expect(act.error.message).toContain("http://evil.test/leak");
    }
    const settled = await within("settle", rig.settle("worker"));
    expect(failure(settled)).toEqual({
      kind: "defect",
      message: "http check unanswered-at-quiet on worker: worker/act-1 still unanswered at quiet, and the server waits on nothing tear could deliver",
    });
    expect((await within("evict after the failed act", rig.evict("worker"))).ok).toBe(true);
    expect((await within("settle after evict", rig.settle("worker"))).ok).toBe(true);
  });

  test("a Durable Object hung inside blockConcurrencyWhile stays a defect when another request queues behind its closed gate", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const client = rig.send("/probe/p/hang-bcw", "GET");
    const workerTurn = await within("the Worker turn", rig.next());
    expect(workerTurn.ok).toBe(true);
    const outbound = workerTurn.out.find((m) => m.kind === "request" && m.to === "do:Probe/p");
    expect(outbound).toBeDefined();
    expect((await within("the object turn", rig.next())).ok).toBe(true);

    rig.send("/probe/p/enter?tag=B", "GET");
    expect((await within("the queued Worker turn", rig.next())).ok).toBe(true);
    expect((await within("the queued object turn", rig.next())).ok).toBe(true);
    const node = "do:Probe/p";
    expect(rig.platform.inspect(node)!.queued).toHaveLength(1);
    expect(rig.platform.quiet(node)).toBe(true);
    expect(rig.response(client)).toBeNull();

    const settled = await within("settle on the object", rig.settle(node));
    expect(failure(settled)).toEqual({
      kind: "defect",
      message: `http check unanswered-at-quiet on ${node}: ${outbound!.conn} still unanswered at quiet, and the server waits on nothing tear could deliver`,
    });
  });

  test("evicting or resetting the Worker drops a pending hung fetch action", async () => {
    for (const mode of ["evict", "reset-isolate"] as const) {
      rig = new Rig(fixtureHost());
      await rig.open();
      const act = await within("the act", rig.act("worker", { path: "/hang", method: "GET" }));
      expect(act.ok && "pending" in act).toBe(true);
      expect((await within("settle before cleanup", rig.settle("worker"))).ok).toBe(false);
      const cleared =
        mode === "evict"
          ? await within("evict", rig.evict("worker"))
          : await within("reset-isolate", rig.act("worker", { kind: "reset-isolate", isolate: "worker" }));
      expect(cleared.ok).toBe(true);
      expect((await within("settle after cleanup", rig.settle("worker"))).ok).toBe(true);
      await within("close", rig.close());
      rig = null;
    }
  });

  test("closing drops a pending hung fetch action and the next trial is clean", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const act = await within("the act", rig.act("worker", { path: "/hang", method: "GET" }));
    expect(act.ok && "pending" in act).toBe(true);
    expect((await within("settle before close", rig.settle("worker"))).ok).toBe(false);
    await within("close", rig.close());
    expect((await within("reopen", rig.open())).ok).toBe(true);
    expect((await within("settle after reopen", rig.settle("worker"))).ok).toBe(true);
  });

  for (const mode of ["evict", "reset-isolate"] as const) {
    test(`Worker ${mode} resets a proxied WebSocket on both sides and drops its link`, async () => {
      rig = new Rig(fixtureHost());
      await rig.open();
      log.length = 0;
      const ws = rig.wsOpen("/ws/counter?name=w&tag=room");
      expect((await within("the websocket turns", rig.run())).every((r) => r.ok)).toBe(true);
      expect(rig.frames(ws)).toEqual(["ws-accept"]);
      expect(rig.platform.inspect("do:Probe/w")!.sockets).toHaveLength(1);

      const cleared =
        mode === "evict"
          ? await within("evict", rig.evict("worker"))
          : await within("reset-isolate", rig.act("worker", { kind: "reset-isolate", isolate: "worker" }));
      expect(cleared.ok).toBe(true);
      expect(cleared.out).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ conn: ws, from: "worker", to: "client", kind: "reset" }),
          expect.objectContaining({ from: "worker", to: "do:Probe/w", kind: "reset" }),
        ]),
      );
      expect((await within("the reset delivery turns", rig.run())).every((r) => r.ok)).toBe(true);
      expect(rig.frames(ws)).toEqual(["ws-accept", "reset"]);
      expect(rig.platform.inspect("do:Probe/w")!.sockets).toEqual([]);
      expect(log).toContain("ws-close:1006::false");

      const conn = rig.send("/hang", "GET");
      expect((await within("the hanging request turn", rig.next())).ok).toBe(true);
      expect(failure(await within("settle after the Worker reset", rig.settle("worker")))).toEqual({
        kind: "defect",
        message: `http check unanswered-at-quiet on worker: ${conn} still unanswered at quiet, and the server waits on nothing tear could deliver`,
      });
    });
  }

  test("closing after a failed settle cleans up and a new trial opens normally", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    rig.send("/hang", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    expect((await within("settle", rig.settle("worker"))).ok).toBe(false);

    await within("close", rig.close());
    expect((await within("reopen", rig.open())).ok).toBe(true);
    const conn = rig.send("/hello", "GET");
    expect((await within("the next trial turn", rig.next())).ok).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: "hi" });
  });
});

describe("the check can be turned off", () => {
  for (const checks of [false, { unansweredAtQuiet: false }] as const) {
    test(`checks: ${JSON.stringify(checks)} allows a hanging request to stay unanswered`, async () => {
      rig = new Rig(fixtureHost({ checks }));
      await rig.open();
      const conn = rig.send("/hang", "GET");
      expect((await within("the request turn", rig.next())).ok).toBe(true);
      const settled = await within("settle", rig.settle("worker"));
      expect(settled.ok).toBe(true);
      expect(rig.response(conn)).toBeNull();
    });
  }

  test("an object with checks off also settles while its handler hangs", async () => {
    rig = new Rig(fixtureHost({ checks: { unansweredAtQuiet: false } }));
    await rig.open();
    rig.send("/probe/p/hang", "GET");
    expect((await within("the Worker turn", rig.next())).ok).toBe(true);
    expect((await within("the object turn", rig.next())).ok).toBe(true);
    expect((await within("settle on the object", rig.settle("do:Probe/p"))).ok).toBe(true);
  });
});

describe("legitimate waits stay quiet", () => {
  test("Worker handler waiting on a timer", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/wait/timer", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    expect(rig.platform.quiet("worker")).toBe(true);
    const settled = await within("settle while waiting on the timer", rig.settle("worker"));
    expect(settled.ok).toBe(true);
    expect(rig.response(conn)).toBeNull();

    const fired = await within("the timer turn", rig.timers("worker", rig.T + 60_000n * MS));
    expect(fired.ok).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: "timer" });
  });

  test("Worker handler waiting on an outbound fetch", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/wait/fetch", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    expect(rig.payments).toHaveLength(1);
    const pay = rig.payments[0]!;
    expect(rig.platform.quiet("worker")).toBe(true);
    expect((await within("settle while the fetch is in flight", rig.settle("worker"))).ok).toBe(true);

    rig.pay(pay);
    expect((await within("the reply turn", rig.run())).every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: "fetch" });
  });

  test("Worker handler waiting on an outbound response stream", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/service/stream-reader", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    const pay = rig.payments[0]!;
    const svc = service(rig, pay);
    expect((await within("settle while waiting for the stream head", rig.settle("worker"))).ok).toBe(true);

    svc.head();
    expect((await within("the stream head turn", rig.next())).ok).toBe(true);
    expect((await within("settle while reading the open stream", rig.settle("worker"))).ok).toBe(true);

    svc.chunk("hello");
    svc.end();
    const replies = await within("the stream end turns", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: JSON.stringify({ chunks: ["hello"], text: "hello" }) });
  });

  test("Durable Object handler waiting on a timer", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/probe/p/timer", "GET");
    expect((await within("the Worker turn", rig.next())).ok).toBe(true);
    expect((await within("the object turn", rig.next())).ok).toBe(true);
    expect((await within("settle on the object", rig.settle("do:Probe/p"))).ok).toBe(true);
    expect((await within("settle on the Worker", rig.settle("worker"))).ok).toBe(true);

    const fired = await within("the timer turn", rig.timers("do:Probe/p", rig.T + 60_000n * MS));
    expect(fired.ok).toBe(true);
    expect((await within("the reply turn", rig.run())).every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: "timer" });
  });

  test("Durable Object handler waiting on an outbound fetch", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/probe/p/fetch?tag=A", "GET");
    expect((await within("the Worker turn", rig.next())).ok).toBe(true);
    expect((await within("the object turn", rig.next())).ok).toBe(true);
    expect(rig.payments).toHaveLength(1);
    const pay = rig.payments[0]!;
    expect((await within("settle on the object", rig.settle("do:Probe/p"))).ok).toBe(true);

    rig.pay(pay);
    expect((await within("the reply turns", rig.run())).every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 200, text: "ok" });
  });

  test("Durable Object handler waiting on storage and gate work", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const storage = rig.send("/probe/p/storage?tag=A", "GET");
    expect((await within("the storage Worker turn", rig.next())).ok).toBe(true);
    expect((await within("the storage object turn", rig.next())).ok).toBe(true);
    expect(rig.payments).toHaveLength(1);
    const pay = rig.payments[0]!;
    expect((await within("settle on the object", rig.settle("do:Probe/p"))).ok).toBe(true);
    rig.pay(pay);
    expect((await within("the storage reply turns", rig.run())).every((r) => r.ok)).toBe(true);
    expect(rig.response(storage)).toEqual({ status: 200, text: "ok" });

    // A request behind a closed gate waits on the blockConcurrencyWhile fetch.
    const held = rig.send("/probe/p/bcw-fetch?tag=B", "GET");
    expect((await within("the bcw Worker turn", rig.next())).ok).toBe(true);
    expect((await within("the bcw object turn", rig.next())).ok).toBe(true);
    expect(rig.payments).toHaveLength(1);
    const blocked = rig.payments[0]!;
    const queued = rig.send("/probe/p/enter?tag=C", "GET");
    for (let i = 0; i < 2; i++) expect((await within("the queued turn", rig.next())).ok).toBe(true);
    expect(rig.platform.inspect("do:Probe/p")!.queued).toHaveLength(1);
    expect((await within("settle with a closed gate and queued event", rig.settle("do:Probe/p"))).ok).toBe(true);

    rig.pay(blocked);
    expect((await within("the gate reply turns", rig.run())).every((r) => r.ok)).toBe(true);
    expect(rig.response(held)).toEqual({ status: 200, text: "ok" });
    expect(rig.response(queued)).toEqual({ status: 200, text: "ok" });
  });

  test("a pending Worker fetch action waiting on a timer or a peer stays quiet", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const timerAct = await within("the timer act", rig.act("worker", { path: "/wait/timer", method: "GET" }));
    expect(timerAct.ok && "pending" in timerAct).toBe(true);
    expect((await within("settle with the timer act", rig.settle("worker"))).ok).toBe(true);
    const fired = await within("the timer turn", rig.timers("worker", rig.T + 60_000n * MS));
    expect(fired.ok).toBe(true);
    expect(fired.done).toContainEqual({ id: timerAct.id, result: { status: 200, body: "timer" } });

    const fetchAct = await within("the fetch act", rig.act("worker", { path: "/wait/fetch", method: "GET" }));
    expect(fetchAct.ok && "pending" in fetchAct).toBe(true);
    expect(rig.payments).toHaveLength(1);
    const pay = rig.payments[0]!;
    expect((await within("settle with the fetch act", rig.settle("worker"))).ok).toBe(true);
    rig.pay(pay);
    const replies = await within("the fetch reply turns", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(replies.flatMap((r) => r.done)).toContainEqual({ id: fetchAct.id, result: { status: 200, body: "fetch" } });
  });

  test("a Worker request waiting while its outbound accepted WebSocket is open", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/ws/outbound-hang", "GET");
    const turn = await within("the outbound WebSocket turn", rig.next());
    expect(turn.ok).toBe(true);
    expect(rig.payments).toHaveLength(1);
    const peer = rig.payments[0]!;
    expect(peer.kind).toBe("ws-open");
    rig.sendFrom({ conn: peer.conn, from: "payments", to: "worker", kind: "ws-accept", protocol: null });
    expect((await within("the ws-accept turn", rig.next())).ok).toBe(true);
    expect(rig.platform.quiet("worker")).toBe(true);
    expect((await within("settle with an outbound WebSocket", rig.settle("worker"))).ok).toBe(true);
    expect(rig.response(conn)).toBeNull();

    rig.sendFrom({ conn: peer.conn, from: "payments", to: "worker", kind: "ws-close", code: 1000, reason: "bye" });
    expect((await within("the peer close turn", rig.next())).ok).toBe(true);
    const settled = await within("settle after the peer close", rig.settle("worker"));
    expect(failure(settled)).toEqual({
      kind: "defect",
      message: `http check unanswered-at-quiet on worker: ${conn} still unanswered at quiet, and the server waits on nothing tear could deliver`,
    });
  });

  test("a Worker hanging request waits safely on a platform-only KV expiry timer", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    rig.send("/kv/put-ttl?key=k&value=v", "GET");
    expect((await within("the kv put turns", rig.run())).every((r) => r.ok)).toBe(true);
    const conn = rig.send("/hang", "GET");
    expect((await within("the hanging request turn", rig.next())).ok).toBe(true);
    expect(rig.host.runtime.quiet("worker").nextTimerNs).toBeNull();
    expect(rig.platform.nextTimerNs("worker")).toBe(T0 + 60_000n * MS);
    expect((await within("settle with a KV expiry timer", rig.settle("worker"))).ok).toBe(true);
    expect(rig.response(conn)).toBeNull();
  });

  test("a Durable Object hanging request waits safely on a platform-only alarm timer", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    rig.send(`/probe/p/alarm-set?at=${T0_MS + 1000}`, "GET");
    expect((await within("the alarm set turns", rig.run())).every((r) => r.ok)).toBe(true);
    const conn = rig.send("/probe/p/hang", "GET");
    expect((await within("the hanging turns", rig.run())).every((r) => r.ok)).toBe(true);
    const node = "do:Probe/p";
    expect(rig.platform.quiet(node)).toBe(true);
    expect(rig.host.runtime.quiet(node).nextTimerNs).toBeNull();
    expect(rig.platform.nextTimerNs(node)).toBe(T0 + 1000n * MS);
    expect((await within("settle with a pending alarm", rig.settle(node))).ok).toBe(true);
    expect(rig.response(conn)).toBeNull();
  });

  test("a Worker request waiting while a WebSocket is open", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const ws = rig.wsOpen("/ws/counter?name=w&tag=room");
    expect((await within("the websocket turns", rig.run())).every((r) => r.ok)).toBe(true);
    expect(rig.frames(ws)).toEqual(["ws-accept"]);

    rig.send("/hang", "GET");
    expect((await within("the hanging request turn", rig.next())).ok).toBe(true);
    expect((await within("settle with an open WebSocket", rig.settle("worker"))).ok).toBe(true);
  });

  test("a Durable Object request waiting while its WebSocket is open", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const ws = rig.wsOpen("/ws/counter?name=w&tag=room");
    expect((await within("the websocket turns", rig.run())).every((r) => r.ok)).toBe(true);
    expect(rig.frames(ws)).toEqual(["ws-accept"]);

    const conn = rig.send("/probe/w/hang", "GET");
    expect((await within("the Worker turn", rig.next())).ok).toBe(true);
    expect((await within("the object turn", rig.next())).ok).toBe(true);
    expect(rig.response(conn)).toBeNull();
    expect((await within("settle on the object with its WebSocket", rig.settle("do:Probe/w"))).ok).toBe(true);
    expect((await within("settle on the Worker with its proxied WebSocket", rig.settle("worker"))).ok).toBe(true);
  });

  test("an open inbound response stream and a paused stream pump stay quiet", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const openConn = rig.send("/stream/start?id=s1&initial=one", "GET");
    expect((await within("the open stream turn", rig.next())).ok).toBe(true);
    expect((await within("settle with an open stream", rig.settle("worker"))).ok).toBe(true);
    const endConn = rig.send("/stream/end?id=s1", "POST");
    const ended = await within("the stream end turn", rig.next());
    expect(ended.ok).toBe(true);
    expect(on([ended], openConn).some((m) => m.kind === "end")).toBe(true);
    expect(rig.response(endConn)?.text).toBe("ended");

    const paused = rig.send("/stream/sync?count=1000&size=1", "GET");
    const opened = await within("the paused stream turn", rig.next());
    expect(opened.ok).toBe(true);
    expect(opened.nextTimerNs).toBe(rig.T);
    // The paused pump is a platform timer due now, not a runtime timer.
    expect(rig.host.runtime.quiet("worker").nextTimerNs).toBeNull();
    expect(rig.platform.nextTimerNs("worker")).toBe(rig.T);
    expect((await within("settle with a paused pump", rig.settle("worker"))).ok).toBe(true);

    // A second unanswered request while the pause is deliverable work is not a hang.
    rig.send("/hang", "GET");
    expect((await within("the hanging request turn", rig.next())).ok).toBe(true);
    expect((await within("settle with a paused pump and a waiting request", rig.settle("worker"))).ok).toBe(true);
    expect(rig.response(paused)).toBeNull();
  });
});

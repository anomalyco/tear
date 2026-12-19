/**
 * Streamed HTTP responses in both directions: a Worker reading a streamed fake-service response
 * (stream head, chunks, end or reset) and a Worker returning a ReadableStream body to its caller.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type Message, type SystemReply, raw } from "@tear/host/system";
import { Wire } from "../src/index.ts";
import { Rig, fixtureHost } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

/** Fails the test instead of hanging when a turn is waiting for a stream that never finishes. */
async function within<T>(label: string, p: Promise<T>, ms = 2000): Promise<T> {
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

/** Messages a fake service sends back on the connection it received `pay`. */
function service(rig: Rig, pay: Message) {
  const base = { conn: pay.conn, from: pay.to, to: pay.from } as const;
  return {
    head: (headers: Record<string, string> = { "content-type": "text/plain" }) =>
      rig.sendFrom({ ...base, kind: "response", status: 200, headers, stream: true }),
    chunk: (text: string) => rig.sendFrom({ ...base, kind: "chunk", body: { text } }),
    end: () => rig.sendFrom({ ...base, kind: "end" }),
    reset: (reason = "cut") => rig.sendFrom({ ...base, kind: "reset", reason }),
  };
}

const on = (replies: readonly SystemReply[], conn: string): Message[] =>
  replies.flatMap((r) => r.out).filter((m): m is Message => m.conn === conn);

const chunkText = (m: Message | undefined): string =>
  m !== undefined && m.kind === "chunk" && "text" in m.body ? m.body.text : "";

describe("inbound streaming: a Worker fetching a streamed fake-service response", () => {
  test("r.text() preserves every chunk in order and the full text", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const client = rig.send("/service/stream-text", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    expect(rig.payments).toHaveLength(1);
    const wire = service(rig, rig.payments[0]!);

    wire.head();
    expect((await within("the stream head turn", rig.next())).ok).toBe(true);
    wire.chunk("alpha ");
    wire.chunk("beta ");
    wire.chunk("gamma");
    wire.end();
    const replies = await within("the stream end turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(client)).toEqual({ status: 200, text: "alpha beta gamma" });
  });

  test("a streaming reader sees each chunk boundary and sequence in order", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const client = rig.send("/service/stream-reader", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    const wire = service(rig, rig.payments[0]!);

    wire.head();
    expect((await within("the stream head turn", rig.next())).ok).toBe(true);
    wire.chunk("one");
    wire.chunk("two\n");
    wire.chunk("three");
    wire.end();
    const replies = await within("the stream end turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    const res = rig.response(client)!;
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text)).toEqual({ chunks: ["one", "two\n", "three"], text: "onetwo\nthree" });
  });

  test("cancelling the response body sends reset on the fake-service connection", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const client = rig.send("/service/stream-cancel", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    const pay = rig.payments[0]!;
    const wire = service(rig, pay);

    wire.head();
    expect((await within("the stream head turn", rig.next())).ok).toBe(true);
    wire.chunk("first");
    const chunkTurn = await within("the chunk turn", rig.next());
    expect(chunkTurn.ok).toBe(true);
    expect(chunkTurn.out).toContainEqual(expect.objectContaining({ conn: pay.conn, from: "worker", to: "payments", kind: "reset", reason: "cancelled" }));

    // Late frames crossing the close are dropped, not protocol failures.
    wire.chunk("late");
    wire.end();
    const late = await within("the late frames turn", rig.run());
    expect(late.every((r) => r.ok)).toBe(true);
    expect(rig.response(client)).toEqual({ status: 200, text: "got:first" });
  });

  test("a reset on an open stream errors the reader instead of dropping chunks silently", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const client = rig.send("/service/stream-error", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    const wire = service(rig, rig.payments[0]!);

    wire.head();
    expect((await within("the stream head turn", rig.next())).ok).toBe(true);
    wire.reset("cut");
    const turn = await within("the reset turn", rig.next());
    expect(turn.ok).toBe(true);
    expect(rig.response(client)).toEqual({ status: 200, text: "caught:cut" });
  });

  test("a forwarded stream reaches the client chunk by chunk and ends", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const client = rig.send("/service/stream-forward", "GET");
    expect((await within("the request turn", rig.next())).ok).toBe(true);
    const wire = service(rig, rig.payments[0]!);

    wire.head();
    const headTurn = await within("the head turn", rig.next());
    expect(headTurn.ok).toBe(true);
    expect(on([headTurn], client)).toEqual([
      { conn: client, from: "worker", to: "client", kind: "response", status: 200, headers: expect.objectContaining({ "content-type": "text/plain" }), stream: true },
    ]);

    wire.chunk("one");
    const one = await within("the first chunk turn", rig.next());
    expect(one.ok).toBe(true);
    expect(on([one], client)).toEqual([{ conn: client, from: "worker", to: "client", kind: "chunk", body: { text: "one" } }]);

    wire.chunk("two");
    const two = await within("the second chunk turn", rig.next());
    expect(two.ok).toBe(true);
    expect(on([two], client)).toEqual([{ conn: client, from: "worker", to: "client", kind: "chunk", body: { text: "two" } }]);

    wire.end();
    const end = await within("the end turn", rig.next());
    expect(end.ok).toBe(true);
    expect(on([end], client)).toEqual([{ conn: client, from: "worker", to: "client", kind: "end" }]);
    expect(rig.response(client)).toBeNull();
  });
});

describe("outbound streaming: a Worker returning a ReadableStream body", () => {
  test("the head and first chunk go out before the stream ends, then chunks and end follow", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/start?id=s1&initial=data%3A%20one%0A%0A", "GET");
    const opened = await within("the opening streaming turn", rig.next());
    expect(opened.ok).toBe(true);
    expect(on([opened], conn)).toEqual([
      { conn, from: "worker", to: "client", kind: "response", status: 200, headers: expect.objectContaining({ "content-type": "text/event-stream" }), stream: true },
      { conn, from: "worker", to: "client", kind: "chunk", body: { text: "data: one\n\n" } },
    ]);

    // An open stream with nothing new is quiet: settle observes and sends nothing.
    const settled = await within("settle while the stream is open", rig.settle("worker"));
    expect(settled.ok).toBe(true);
    expect(settled.out).toEqual([]);

    // Two writes in one turn merge into one chunk; the push route's response precedes it.
    const pushConn = rig.send("/stream/push?id=s1&text=data%3A%20two%0A%0A&text=data%3A%20three%0A%0A", "POST");
    const pushed = await within("the push turn", rig.next());
    expect(pushed.ok).toBe(true);
    expect(on([pushed], conn)).toEqual([
      { conn, from: "worker", to: "client", kind: "chunk", body: { text: "data: two\n\ndata: three\n\n" } },
    ]);
    expect(on([pushed], pushConn)).toEqual([
      expect.objectContaining({ kind: "response", status: 200, body: { text: "pushed" } }),
    ]);
    expect(pushed.out.findIndex((m) => m.conn === pushConn)).toBeLessThan(pushed.out.findIndex((m) => m.conn === conn));

    const endConn = rig.send("/stream/end?id=s1", "POST");
    const ended = await within("the end turn", rig.next());
    expect(ended.ok).toBe(true);
    expect(on([ended], conn)).toEqual([{ conn, from: "worker", to: "client", kind: "end" }]);
    expect(on([ended], endConn)).toEqual([
      expect.objectContaining({ kind: "response", status: 200, body: { text: "ended" } }),
    ]);
  });

  test("an error after the head resets the stream, and the node stays quiet", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/start?id=s2&initial=start", "GET");
    const opened = await within("the opening streaming turn", rig.next());
    expect(opened.ok).toBe(true);
    expect(on([opened], conn).map((m) => m.kind)).toEqual(["response", "chunk"]);

    const errorConn = rig.send("/stream/error?id=s2&message=boom", "POST");
    const failed = await within("the error turn", rig.next());
    expect(failed.ok).toBe(true);
    expect(on([failed], conn)).toEqual([{ conn, from: "worker", to: "client", kind: "reset", reason: "boom" }]);
    expect(on([failed], errorConn)).toEqual([
      expect.objectContaining({ kind: "response", status: 200, body: { text: "errored" } }),
    ]);
    const settled = await within("settle after the reset", rig.settle("worker"));
    expect(settled.ok).toBe(true);
    expect(settled.out).toEqual([]);

    // An error before the first flush sends reset without a response head.
    const early = rig.send("/stream/start?id=s2b&error=early%20boom", "GET");
    const earlyTurn = await within("the early error turn", rig.next());
    expect(earlyTurn.ok).toBe(true);
    expect(on([earlyTurn], early)).toEqual([{ conn: early, from: "worker", to: "client", kind: "reset", reason: "early boom" }]);
  });

  test("a client reset cancels the app's ReadableStream and stops its output", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/start?id=s3&initial=start", "GET");
    const opened = await within("the opening streaming turn", rig.next());
    expect(opened.ok).toBe(true);

    rig.sendFrom({ conn, from: "client", to: "worker", kind: "reset", reason: "cancelled" });
    const cancelled = await within("the client reset turn", rig.next());
    expect(cancelled.ok).toBe(true);
    expect(cancelled.out).toEqual([]);

    const seen = rig.send("/stream/cancelled", "GET");
    await within("the cancellation probe turn", rig.run());
    expect(JSON.parse(rig.response(seen)!.text)).toEqual(["s3:cancelled"]);
  });
});

describe("wire streaming cancellation and cleanup", () => {
  test("aborting a fetch after its stream head errors the reader and sends reset", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    const ac = new AbortController();
    const resP = wire.fetch("http://payments.tear.test/stream", { signal: ac.signal });
    const request = sent[0]!;
    wire.deliver({ conn: request.conn, from: "payments", to: "worker", kind: "response", status: 200, headers: { "content-type": "text/plain" }, stream: true, seq: 1n });
    const res = await resP;
    const reader = res.body!.getReader();
    wire.deliver({ conn: request.conn, from: "payments", to: "worker", kind: "chunk", body: { text: "one" }, seq: 2n });
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("one");
    ac.abort();
    await expect(reader.read()).rejects.toThrow();
    expect(sent.map((m) => m.kind)).toEqual(["request", "reset"]);
    expect(sent[1]).toMatchObject({ conn: request.conn, from: "worker", to: "payments", kind: "reset", reason: "aborted" });
    // Late frames crossing the abort are dropped.
    expect(() => wire.deliver({ conn: request.conn, from: "payments", to: "worker", kind: "chunk", body: { text: "late" }, seq: 3n })).not.toThrow();
    expect(wire.waiting).toBe(0);
  });

  test("cancelling the response reader sends reset and closes the fake-service connection", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    const resP = wire.fetch("http://payments.tear.test/stream");
    const request = sent[0]!;
    wire.deliver({ conn: request.conn, from: "payments", to: "worker", kind: "response", status: 200, headers: { "content-type": "text/plain" }, stream: true, seq: 1n });
    const res = await resP;
    const reader = res.body!.getReader();
    wire.deliver({ conn: request.conn, from: "payments", to: "worker", kind: "chunk", body: { text: "one" }, seq: 2n });
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("one");
    await reader.cancel("done");
    expect(sent.map((m) => m.kind)).toEqual(["request", "reset"]);
    expect(sent[1]).toMatchObject({ conn: request.conn, from: "worker", to: "payments", kind: "reset", reason: "cancelled" });
    expect(wire.openConnections().outbound).toEqual([]);
  });
});

describe("hardening: locked, disturbed and invalid response bodies", () => {
  test("a locked Response body answers 500 and leaves the node usable", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/locked", "GET");
    const replies = await within("the locked body turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)?.status).toBe(500);
    expect(rig.response(conn)?.text).toMatch(/locked/i);
    const next = rig.send("/hello", "GET");
    await within("the follow-up turn", rig.run());
    expect(rig.response(next)).toEqual({ status: 200, text: "hi" });
  });

  test("an already consumed Response body answers 500 with Body already used", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/disturbed", "GET");
    const replies = await within("the disturbed body turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(rig.response(conn)).toEqual({ status: 500, text: "Body already used" });
  });

  test("a locked body is rejected cleanly by Wire and its inbound entry is cleaned up", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: {}, send: (m) => sent.push(m) });
    wire.accept("client/1", "client");
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("locked"));
        controller.close();
      },
    });
    const res = new Response(stream);
    const handle = stream.getReader();
    expect(() => wire.respond("client/1", res)).not.toThrow();
    expect(sent).toEqual([
      expect.objectContaining({ conn: "client/1", from: "worker", to: "client", kind: "response", status: 500, body: { text: expect.stringMatching(/locked/i) } }),
    ]);
    expect(wire.openConnections().inbound).toEqual([]);
    await handle.cancel();
  });

  test("a bad chunk value before the head sends reset and cleans up", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/bad-chunk", "GET");
    const replies = await within("the bad chunk turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(on(replies, conn)).toEqual([
      expect.objectContaining({ conn, from: "worker", to: "client", kind: "reset", reason: expect.stringContaining("Expected an ArrayBuffer") }),
    ]);
    expect(rig.response(conn)).toBeNull();
    const next = rig.send("/hello", "GET");
    await within("the follow-up turn", rig.run());
    expect(rig.response(next)).toEqual({ status: 200, text: "hi" });
  });

  test("a bad chunk value after a chunk sends the chunk and then reset", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/bad-chunk-mid", "GET");
    const replies = await within("the mid stream bad chunk turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(on(replies, conn)).toEqual([
      { conn, from: "worker", to: "client", kind: "response", status: 200, headers: expect.any(Object), stream: true },
      { conn, from: "worker", to: "client", kind: "chunk", body: { text: "first" } },
      expect.objectContaining({ conn, from: "worker", to: "client", kind: "reset", reason: expect.stringContaining("Expected an ArrayBuffer") }),
    ]);
  });
});

describe("hardening: bounded per-turn streaming pump", () => {
  test("a 1000-chunk synchronous pull stream sends a bounded chunk per turn and ends", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/sync?count=1000&size=1", "GET");
    const opened = await within("the opening sync stream turn", rig.next());
    expect(opened.ok).toBe(true);
    const first = on([opened], conn);
    expect(first[0]).toMatchObject({ kind: "response", stream: true });
    expect(first[1]?.kind).toBe("chunk");
    let text = chunkText(first[1]);
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThan(1000);
    expect(opened.nextTimerNs).toBe(rig.T);

    const settled = await within("settle while the sync stream is paused", rig.settle("worker"));
    expect(settled.ok).toBe(true);
    expect(settled.out).toEqual([]);

    let ended = false;
    let turns = 0;
    while (!ended && turns < 200) {
      turns += 1;
      const resumed = await within("a resume turn", rig.timers("worker", rig.T));
      expect(resumed.ok).toBe(true);
      const msgs = on([resumed], conn);
      for (const m of msgs) {
        if (m.kind === "chunk" && "text" in m.body) text += m.body.text;
        else if (m.kind === "end") ended = true;
      }
      if (msgs.some((m) => m.kind === "chunk")) expect(chunkText(msgs.find((m) => m.kind === "chunk")).length).toBeLessThanOrEqual(1024);
      if (!ended) expect(resumed.nextTimerNs).toBe(rig.T);
    }
    expect(ended).toBe(true);
    expect(text).toBe("x".repeat(1000));
    expect(turns).toBeGreaterThan(1);
    const idle = await rig.timers("worker", rig.T);
    expect(idle.ok).toBe(true);
    expect(on([idle], conn)).toEqual([]);
    expect(idle.nextTimerNs).toBeNull();
    expect(rig.platform.nextTimerNs("worker")).toBeNull();
  });

  test("a synchronous pull stream with large chunks splits output to the byte budget across turns", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/sync?count=3&size=50000", "GET");
    const opened = await within("the opening large sync stream turn", rig.next());
    expect(opened.ok).toBe(true);
    const first = on([opened], conn);
    expect(first[0]).toMatchObject({ kind: "response", stream: true });
    let text = chunkText(first[1]);
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThan(50000);
    expect(opened.nextTimerNs).toBe(rig.T);

    let ended = false;
    let turns = 0;
    while (!ended && turns < 100) {
      turns += 1;
      const resumed = await within("a large resume turn", rig.timers("worker", rig.T));
      expect(resumed.ok).toBe(true);
      for (const m of on([resumed], conn)) {
        if (m.kind === "chunk" && "text" in m.body) text += m.body.text;
        else if (m.kind === "end") ended = true;
      }
    }
    expect(ended).toBe(true);
    expect(text.length).toBe(150000);
    expect(text).toBe("x".repeat(150000));
    expect(turns).toBeGreaterThan(1);
  });

  test("an endless synchronous pull stream yields bounded turns, settles, and closes cleanly", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/endless", "GET");
    const opened = await within("the opening endless stream turn", rig.next());
    expect(opened.ok).toBe(true);
    const first = on([opened], conn);
    expect(first[0]).toMatchObject({ kind: "response", stream: true });
    expect(first[1]?.kind).toBe("chunk");
    const firstText = chunkText(first[1]);
    expect(firstText.length).toBeGreaterThan(0);
    expect(firstText.length).toBeLessThan(1000);
    expect(opened.nextTimerNs).toBe(rig.T);

    const settled = await within("settle while the endless stream is paused", rig.settle("worker"));
    expect(settled.ok).toBe(true);
    expect(settled.out).toEqual([]);

    const next = await within("the next endless stream turn", rig.timers("worker", rig.T));
    expect(next.ok).toBe(true);
    const chunk = on([next], conn)[0];
    expect(chunk?.kind).toBe("chunk");
    expect(chunkText(chunk).length).toBeGreaterThan(0);
    expect(next.nextTimerNs).toBe(rig.T);

    await within("closing with the endless stream open", rig.close());
    rig = null;
  });
});

describe("hardening: flush ordering, invalid responses and cleanup", () => {
  test("a new stream head goes out before an older stream's chunk in the same turn", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const oldConn = rig.send("/stream/start?id=old&initial=first", "GET");
    const opened = await within("the old stream turn", rig.next());
    expect(opened.ok).toBe(true);

    const newConn = rig.send("/stream/push-start?old=old&text=second&new=fresh", "GET");
    const turn = await within("the push and start turn", rig.next());
    expect(turn.ok).toBe(true);
    expect(turn.out.filter((m) => m.conn === oldConn || m.conn === newConn)).toEqual([
      { conn: newConn, from: "worker", to: "client", kind: "response", status: 200, headers: expect.any(Object), stream: true },
      { conn: oldConn, from: "worker", to: "client", kind: "chunk", body: { text: "second" } },
    ]);
  });

  test("an invalid stream response status rejects the fetch and clears the outbound entry", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    const resP = wire.fetch("http://payments.tear.test/stream");
    const request = sent[0]!;
    const head: Message = { conn: request.conn, from: "payments", to: "worker", kind: "response", status: 100, headers: {}, stream: true };
    expect(() => wire.deliver({ ...head, seq: 1n })).not.toThrow();
    await expect(resP).rejects.toThrow();
    expect(wire.waiting).toBe(0);
    expect(wire.openConnections().outbound).toEqual([]);
    expect(() => wire.deliver({ conn: request.conn, from: "payments", to: "worker", kind: "chunk", body: { text: "late" }, seq: 2n })).not.toThrow();
  });

  test("closing a wire cancels an open response reader, resets the caller, and clears state", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: {}, send: (m) => sent.push(m) });
    let cancelled = "";
    wire.accept("client/1", "client");
    wire.respond(
      "client/1",
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("x"));
          },
          cancel(reason) {
            cancelled = String(reason);
          },
        }),
      ),
    );
    for (let i = 0; i < 4; i++) await Promise.resolve();
    wire.flush();
    expect(sent.map((m) => m.kind)).toEqual(["response", "chunk"]);
    wire.close(true, "evicted");
    expect(cancelled).toBe("evicted");
    expect(sent.at(-1)).toMatchObject({ conn: "client/1", from: "worker", to: "client", kind: "reset", reason: "evicted" });
    expect(wire.openConnections()).toEqual({ inbound: [], outbound: [] });
    expect(wire.busy).toBe(false);
  });

  test("evicting the Worker cancels an open response reader and resets its caller", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/start?id=evict&initial=one", "GET");
    const opened = await within("the stream before eviction", rig.next());
    expect(opened.ok).toBe(true);
    expect(on([opened], conn).map((m) => m.kind)).toEqual(["response", "chunk"]);

    const evicted = await rig.evict("worker");
    expect(evicted.ok).toBe(true);
    expect(evicted.out).toContainEqual(expect.objectContaining({ conn, from: "worker", to: "client", kind: "reset", reason: "evicted" }));
    const seen = rig.send("/stream/cancelled", "GET");
    await within("the cancellation probe turn", rig.run());
    expect(JSON.parse(rig.response(seen)!.text)).toEqual(["evict:evicted"]);
  });

  test("late frames after a normal stream end are dropped", async () => {
    const sent: Message[] = [];
    const wire = new Wire({ node: "worker", urls: { payments: "http://payments.tear.test" }, send: (m) => sent.push(m) });
    const resP = wire.fetch("http://payments.tear.test/stream");
    const request = sent[0]!;
    const base = { conn: request.conn, from: "payments", to: "worker" } as const;
    wire.deliver({ ...base, kind: "response", status: 200, headers: { "content-type": "text/plain" }, stream: true, seq: 1n });
    const res = await resP;
    const reader = res.body!.getReader();
    wire.deliver({ ...base, kind: "chunk", body: { text: "one" }, seq: 2n });
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("one");
    wire.deliver({ ...base, kind: "end", seq: 3n });
    expect(await reader.read()).toEqual({ done: true, value: undefined });
    expect(wire.openConnections().outbound).toEqual([]);
    expect(() => wire.deliver({ ...base, kind: "chunk", body: { text: "late" }, seq: 4n })).not.toThrow();
    expect(() => wire.deliver({ ...base, kind: "end", seq: 5n })).not.toThrow();
    expect(() => wire.deliver({ ...base, kind: "reset", reason: "late", seq: 6n })).not.toThrow();
    expect(wire.waiting).toBe(0);
  });
});

describe("hardening: Durable Object streaming and platform flush paths", () => {
  test("Durable Object response streams flow through the Worker and close cleanly", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/probe/p/stream/start?initial=first", "GET");
    const started = await within("the DO stream start", rig.run());
    expect(started.every((r) => r.ok)).toBe(true);
    expect(on(started, conn)).toEqual([
      { conn, from: "worker", to: "client", kind: "response", status: 200, headers: expect.any(Object), stream: true },
      { conn, from: "worker", to: "client", kind: "chunk", body: { text: "first" } },
    ]);

    const push = rig.send("/probe/p/stream/push?text=second", "POST");
    const pushed = await within("the DO stream push", rig.run());
    expect(pushed.every((r) => r.ok)).toBe(true);
    expect(on(pushed, conn)).toEqual([{ conn, from: "worker", to: "client", kind: "chunk", body: { text: "second" } }]);
    expect(rig.response(push)?.status).toBe(200);

    const end = rig.send("/probe/p/stream/end", "POST");
    const ended = await within("the DO stream end", rig.run());
    expect(ended.every((r) => r.ok)).toBe(true);
    expect(on(ended, conn)).toEqual([{ conn, from: "worker", to: "client", kind: "end" }]);
    expect(rig.response(end)?.status).toBe(200);
    expect(rig.platform.inspect("do:Probe/p")!.connections).toEqual({ inbound: [], outbound: [] });
  });

  test("Worker acts flush chunks pushed into an open stream", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/start?id=act&initial=one", "GET");
    await within("the act stream open", rig.next());
    const acted = await within("the stream push act", rig.act("worker", { path: "/stream/push?id=act&text=two", method: "POST" }));
    expect(acted.ok).toBe(true);
    expect(on([acted], conn)).toEqual([{ conn, from: "worker", to: "client", kind: "chunk", body: { text: "two" } }]);
  });

  test("scheduled Worker actions flush chunks pushed into an open stream", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/start?id=scheduled&initial=one", "GET");
    await within("the scheduled stream open", rig.next());
    const acted = await within("the scheduled flush act", rig.act("worker", { kind: "scheduled", cron: "*/5 * * * *" }));
    expect(acted.ok).toBe(true);
    if (acted.ok && "result" in acted) expect(acted.result).toMatchObject({ scheduled: "*/5 * * * *" });
    expect(on([acted], conn)).toEqual([{ conn, from: "worker", to: "client", kind: "chunk", body: { text: "cron:*/5 * * * *\n\n" } }]);
  });

  test("queue deliveries flush chunks pushed into an open stream", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const conn = rig.send("/stream/start?id=queue&initial=one", "GET");
    await within("the queue stream open", rig.next());
    rig.send("/q/send?job=stream:from-queue", "GET");
    const replies = await within("the queue flush turn", rig.run());
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(on(replies, conn)).toEqual([{ conn, from: "worker", to: "client", kind: "chunk", body: { text: "from-queue" } }]);
  });

  test("an auto-response turn also flushes a paused Durable Object stream", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const streamConn = rig.send("/probe/p/stream/sync?count=1000", "GET");
    const started = await within("the paused DO stream start", rig.run());
    expect(started.every((r) => r.ok)).toBe(true);
    expect(on(started, streamConn)[0]).toMatchObject({ kind: "response", stream: true });
    expect(on(started, streamConn)[1]?.kind).toBe("chunk");
    expect(rig.platform.nextTimerNs("do:Probe/p")).toBe(rig.T);

    const ws = rig.wsOpen("/ws/probe-auto?name=p");
    const opened = await within("the auto response socket open", rig.run());
    expect(opened.every((r) => r.ok)).toBe(true);
    expect(rig.frames(ws)).toEqual(["ws-accept"]);

    rig.wsSend(ws, "ping");
    const replies: SystemReply[] = [];
    let pong = false;
    let chunk = false;
    for (let i = 0; i < 6 && !(pong && chunk); i++) {
      const turn = await within("an auto response turn", rig.next());
      expect(turn.ok).toBe(true);
      replies.push(turn);
      if (turn.out.some((m) => m.kind === "ws-message" && JSON.stringify(m.body).includes("pong"))) pong = true;
      if (turn.out.some((m) => m.conn === streamConn && m.kind === "chunk")) chunk = true;
      if (rig.queue.length === 0 && pong && chunk) break;
      if (rig.queue.length === 0 && !(pong && chunk)) break;
    }
    expect(pong).toBe(true);
    expect(chunk).toBe(true);
    expect(replies.some((r) => r.out.some((m) => m.conn === streamConn && m.kind === "chunk"))).toBe(true);
  });
});

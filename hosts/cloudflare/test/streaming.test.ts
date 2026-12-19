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
async function within<T>(label: string, p: Promise<T>, ms = 250): Promise<T> {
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

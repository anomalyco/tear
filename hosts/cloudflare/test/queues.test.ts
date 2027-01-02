/**
 * Queues: a send is an `enqueue` message through the switch to the consuming Worker, whose
 * `queue()` gets it as a batch; retries come back with `attempts + 1`, then go to the dead-letter
 * queue; a delayed send waits for the Worker's timer; and the model can redeliver the last
 * acknowledged batch (at-least-once delivery).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { deserializeStructured, serializeStructured } from "../src/codec.ts";
import { cloudflare } from "../src/platform.ts";
import { type ContentType, type Envelope, makeBatch, producer } from "../src/queues.ts";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, fixtureHost } from "./helpers.ts";

let rig: Rig;
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost());
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

test("send: an enqueue message to the Worker, delivered as a batch to queue()", async () => {
  rig.send("/q/send?job=one", "GET");
  const replies = await rig.run();
  const enqueue = replies.flatMap((r) => r.out).find((m) => m.kind === "enqueue")!;
  expect(enqueue).toMatchObject({ from: "worker", to: "worker", kind: "enqueue", queue: "jobs" });
  expect(log).toEqual(["jobs:one:1"]);
  const events = replies.flatMap((r) => r.events).map((e) => e.name);
  expect(events).toEqual(expect.arrayContaining(["queue.sent", "queue.delivered", "queue.acked"]));
});

test("sendBatch: batches of at most max_batch_size", async () => {
  rig.send("/q/batch", "GET");
  const replies = await rig.run();
  expect(replies.flatMap((r) => r.out).filter((m) => m.kind === "enqueue")).toHaveLength(2);
  expect(log).toEqual(["jobs:a:1", "jobs:b:1", "jobs:c:1"]);
});

test("retry() redelivers with attempts + 1; a throwing handler retries until the dead-letter queue", async () => {
  rig.send("/q/send?job=retry", "GET");
  rig.send("/q/send?job=fail", "GET");
  await rig.run();
  // max_retries = 2 on jobs: three attempts, then the dead-letter queue (whose consumer retries 3 times, then drops it).
  expect(log).toEqual(["jobs:retry:1", "jobs:fail:1", "jobs:retry:2", "jobs:fail:2", "jobs:fail:3", "jobs-dead:fail:1", "jobs-dead:fail:2", "jobs-dead:fail:3", "jobs-dead:fail:4"]);
});

test("a delayed send waits for the Worker's timer", async () => {
  rig.send("/q/delay?job=later", "GET");
  const replies = await rig.run();
  expect(log).toEqual([]);
  expect(replies.at(-1)!.timers["worker"]).toBe(T0 + 30_000n * MS);
  await rig.timers("worker", T0 + 30_000n * MS);
  await rig.run();
  expect(log).toEqual(["jobs:later:1"]);
});

test("the model redelivers the last acknowledged batch: the consumer sees it again", async () => {
  rig.send("/q/send?job=kv", "GET");
  await rig.run();
  const acted = await rig.act("worker", { kind: "redeliver", queue: "jobs" });
  expect(acted.ok && "result" in acted && acted.result).toEqual({ redelivered: 1 });
  await rig.run();
  expect(log).toEqual(["jobs:kv:1", "jobs:kv:2"]);
  const nothing = await rig.act("worker", { kind: "redeliver", queue: "jobs-dead" });
  expect(nothing.ok && "result" in nothing && nothing.result).toEqual({ redelivered: 0 });
});

test("bytes messages decode to an exact-length ArrayBuffer without slab leakage", () => {
  const payload = new Uint8Array([1, 2, 3]);
  const { batch } = makeBatch(
    "jobs",
    [
      {
        id: "1",
        timestampMs: 0,
        contentType: "bytes",
        body: Buffer.from(payload).toString("base64"),
        attempts: 1,
      },
    ],
    0,
  );
  const body = batch.messages[0]!.body as ArrayBuffer;
  expect(body).toBeInstanceOf(ArrayBuffer);
  expect(body.byteLength).toBe(3);
  expect(Array.from(new Uint8Array(body))).toEqual([1, 2, 3]);
});

test("structured clone preserves Invalid Date across JSON serialization", () => {
  const encoded = serializeStructured(new Date(NaN));
  const decoded = deserializeStructured(encoded) as Date;
  expect(decoded).toBeInstanceOf(Date);
  expect(Number.isNaN(decoded.getTime())).toBe(true);
});

function makeProducerHarness() {
  const enqueued: { queue: string; envelopes: readonly Envelope[]; delaySeconds: number }[] = [];
  let ioCalls = 0;
  let idCalls = 0;
  const q = producer("jobs", {
    node: "worker",
    nowNs: () => T0,
    io: (_label, f) => {
      ioCalls += 1;
      return Promise.resolve().then(f);
    },
    choose: () => 0,
    newId: () => `m-${++idCalls}`,
    enqueue: (queue, envelopes, delaySeconds) => {
      enqueued.push({ queue, envelopes, delaySeconds });
    },
  });
  return {
    q,
    enqueued,
    get ioCalls() {
      return ioCalls;
    },
    get idCalls() {
      return idCalls;
    },
  };
}

test("delaySeconds allows up to 86_400 (24h) and delivers after 24h; rejects 86_401", async () => {
  const subDir = join(rig.dataDir, "delay-24h");
  const dataDir = join(subDir, "data");
  mkdirSync(dataDir, { recursive: true });
  const workerPath = join(subDir, "worker.ts");
  const tomlPath = join(subDir, "wrangler.toml");
  writeFileSync(
    workerPath,
    `const delivered: unknown[] = [];
    export default {
      async fetch(req: Request, env: any) {
        const url = new URL(req.url);
        if (url.pathname === "/send-24h") {
          await env.JOBS.send("day-later", { delaySeconds: 86_400 });
          return new Response("ok");
        }
        if (url.pathname === "/send-too-late") {
          try {
            await env.JOBS.send("too-late", { delaySeconds: 86_401 });
            return new Response("unexpected-ok");
          } catch (e: any) {
            return Response.json({ name: e.name, message: e.message }, { status: 400 });
          }
        }
        if (url.pathname === "/delivered") return Response.json(delivered);
        return new Response("404", { status: 404 });
      },
      async queue(batch: any) {
        for (const m of batch.messages) delivered.push(m.body);
      },
    };`,
    "utf8",
  );
  writeFileSync(
    tomlPath,
    `main = "./worker.ts"
[[queues.producers]]
binding = "JOBS"
queue = "jobs"
[[queues.consumers]]
queue = "jobs"
max_batch_size = 10
max_batch_timeout = 0
`,
    "utf8",
  );

  const localRig = new Rig(cloudflare({ wrangler: tomlPath }));
  try {
    await localRig.open(1n, dataDir);

    const tooLate = localRig.send("/send-too-late");
    await localRig.run();
    expect(localRig.response(tooLate)!.status).toBe(400);
    const err = JSON.parse(localRig.response(tooLate)!.text);
    expect(err.name).toBe("RangeError");
    expect(err.message).toContain("86400");
    expect(err.message).toContain("86401");

    const ok = localRig.send("/send-24h");
    const replies = await localRig.run();
    expect(localRig.response(ok)!.status).toBe(200);
    const due = T0 + 86_400_000n * MS;
    expect(replies.at(-1)!.timers["worker"]).toBe(due);

    const before = localRig.send("/delivered");
    await localRig.run();
    expect(JSON.parse(localRig.response(before)!.text)).toEqual([]);

    await localRig.timers("worker", due);
    await localRig.run();
    const after = localRig.send("/delivered");
    await localRig.run();
    expect(JSON.parse(localRig.response(after)!.text)).toEqual(["day-later"]);
  } finally {
    await localRig.close();
    rmSync(subDir, { recursive: true, force: true });
  }
});

test("delaySeconds validation in producer and retry uses 86_400 upper bound", async () => {
  const h = makeProducerHarness();
  await h.q.send("ok", { delaySeconds: 86_400 });
  expect(h.enqueued).toHaveLength(1);
  expect(h.enqueued[0]!.delaySeconds).toBe(86_400);

  const badSend = h.q.send("bad", { delaySeconds: 86_401 });
  await expect(badSend).rejects.toThrow(RangeError);
  await expect(badSend).rejects.toThrow(/86400/);

  await h.q.sendBatch([{ body: "batch-ok", delaySeconds: 86_400 }]);
  expect(h.enqueued).toHaveLength(2);
  expect(h.enqueued[1]!.delaySeconds).toBe(86_400);

  const badBatch = h.q.sendBatch([{ body: "ok" }, { body: "bad", delaySeconds: 86_401 }]);
  await expect(badBatch).rejects.toThrow(RangeError);
  await expect(badBatch).rejects.toThrow(/86400/);
  expect(h.enqueued).toHaveLength(2);

  const { batch, outcome } = makeBatch(
    "jobs",
    [{ id: "1", timestampMs: 0, contentType: "text", body: "a", attempts: 1 }],
    0,
  );
  expect(() => batch.messages[0]!.retry({ delaySeconds: 86_401 })).toThrow(/86400/);
  batch.messages[0]!.retry({ delaySeconds: 86_400 });
  expect(outcome(false).retried[0]!.delaySeconds).toBe(86_400);
});

test("send() and sendBatch() reject undefined body unconditionally and atomically", async () => {
  const h = makeProducerHarness();

  const pDefault = h.q.send(undefined);
  await expect(pDefault).rejects.toThrow(TypeError);
  await expect(pDefault).rejects.toThrow("a queue message's body can't be undefined");

  for (const ct of ["v8", "json", "text", "bytes"] as const) {
    const p = h.q.send(undefined, { contentType: ct });
    await expect(p).rejects.toThrow(TypeError);
    await expect(p).rejects.toThrow("a queue message's body can't be undefined");
  }

  const pBatch = h.q.sendBatch([{ body: "ok" }, { body: undefined }]);
  await expect(pBatch).rejects.toThrow(TypeError);
  await expect(pBatch).rejects.toThrow("a queue message's body can't be undefined");

  expect(h.enqueued).toHaveLength(0);
  expect(h.ioCalls).toBe(0);
  expect(h.idCalls).toBe(0);

  // null remains valid for default v8 and json
  await h.q.send(null);
  await h.q.send(null, { contentType: "json" });
  expect(h.enqueued).toHaveLength(2);
});

test("sendBatch([]) and empty iterables reject without calling ctx.io", async () => {
  const h = makeProducerHarness();

  const pEmpty = h.q.sendBatch([]);
  await expect(pEmpty).rejects.toThrow(TypeError);
  await expect(pEmpty).rejects.toThrow("sendBatch() requires at least one message");

  const emptyIter = (function* () {})();
  const pIter = h.q.sendBatch(emptyIter);
  await expect(pIter).rejects.toThrow(TypeError);
  await expect(pIter).rejects.toThrow("sendBatch() requires at least one message");

  expect(h.ioCalls).toBe(0);
  expect(h.enqueued).toHaveLength(0);
});

test("contentType validation rejects unsupported values and normalizes case for encode/decode", async () => {
  const h = makeProducerHarness();

  for (const bad of ["xml", "", " json ", 123, null, {}] as unknown[]) {
    const p = h.q.send("hello", { contentType: bad as ContentType });
    await expect(p).rejects.toThrow(TypeError);
    await expect(p).rejects.toThrow(`Unsupported queue message content type: ${String(bad)}`);
  }

  const badBatch = h.q.sendBatch([
    { body: "ok" },
    { body: "nope", contentType: "xml" as ContentType },
  ]);
  await expect(badBatch).rejects.toThrow(TypeError);
  await expect(badBatch).rejects.toThrow("Unsupported queue message content type: xml");

  expect(h.enqueued).toHaveLength(0);
  expect(h.ioCalls).toBe(0);
  expect(h.idCalls).toBe(0);

  // Upper/mixed case content types normalize to lowercase and round-trip via decode()
  await h.q.send({ n: 1 }, { contentType: "JSON" as ContentType });
  await h.q.send("hi", { contentType: "Text" as ContentType });
  await h.q.send(new Uint8Array([7, 8, 9]), { contentType: "BYTES" as ContentType });
  await h.q.send(new Date(1_767_225_600_000), { contentType: "V8" as ContentType });
  await h.q.send(new Set([1, 2])); // omitted defaults to "v8"

  // Normalized "Text" enforces string-only body
  const nonStringText = h.q.send(42, { contentType: "Text" as ContentType });
  await expect(nonStringText).rejects.toThrow(TypeError);

  await h.q.sendBatch([
    { body: { b: 2 }, contentType: "JSON" as ContentType },
    { body: "batch-text", contentType: "Text" as ContentType },
    { body: new Uint8Array([10, 11]), contentType: "BYTES" as ContentType },
  ]);

  const allEnvelopes = h.enqueued.flatMap((entry) => entry.envelopes);
  expect(allEnvelopes.map((e) => e.contentType)).toEqual([
    "json",
    "text",
    "bytes",
    "v8",
    "v8",
    "json",
    "text",
    "bytes",
  ]);

  const { batch } = makeBatch("jobs", allEnvelopes, 0);
  expect(batch.messages[0]!.body).toEqual({ n: 1 });
  expect(batch.messages[1]!.body).toBe("hi");
  expect(batch.messages[2]!.body).toBeInstanceOf(ArrayBuffer);
  expect(Array.from(new Uint8Array(batch.messages[2]!.body as ArrayBuffer))).toEqual([7, 8, 9]);
  expect(batch.messages[3]!.body).toBeInstanceOf(Date);
  expect((batch.messages[3]!.body as Date).getTime()).toBe(1_767_225_600_000);
  expect(batch.messages[4]!.body).toEqual(new Set([1, 2]));
  expect(batch.messages[5]!.body).toEqual({ b: 2 });
  expect(batch.messages[6]!.body).toBe("batch-text");
  expect(Array.from(new Uint8Array(batch.messages[7]!.body as ArrayBuffer))).toEqual([10, 11]);
});

test("undefined body takes precedence over invalid delaySeconds/contentType and options/message getters are read once", async () => {
  const h = makeProducerHarness();

  const pSend = h.q.send(undefined, { delaySeconds: 86_401, contentType: "xml" as ContentType });
  await expect(pSend).rejects.toThrow(TypeError);
  await expect(pSend).rejects.toThrow("a queue message's body can't be undefined");

  const pBatchItemDelay = h.q.sendBatch([{ body: undefined, delaySeconds: 86_401 }]);
  await expect(pBatchItemDelay).rejects.toThrow(TypeError);
  await expect(pBatchItemDelay).rejects.toThrow("a queue message's body can't be undefined");

  const pBatchOptDelay = h.q.sendBatch([{ body: undefined }], { delaySeconds: 86_401 });
  await expect(pBatchOptDelay).rejects.toThrow(TypeError);
  await expect(pBatchOptDelay).rejects.toThrow("a queue message's body can't be undefined");

  const pBatchMixed = h.q.sendBatch([{ body: "ok", delaySeconds: 86_401 }, { body: undefined }]);
  await expect(pBatchMixed).rejects.toThrow(TypeError);
  await expect(pBatchMixed).rejects.toThrow("a queue message's body can't be undefined");

  expect(h.enqueued).toHaveLength(0);
  expect(h.ioCalls).toBe(0);
  expect(h.idCalls).toBe(0);

  // Valid calls read each getter on options and batch message items exactly once
  const sendReads: string[] = [];
  await h.q.send("once", {
    get delaySeconds() {
      sendReads.push("delaySeconds");
      return 10;
    },
    get contentType(): ContentType {
      sendReads.push("contentType");
      return "text";
    },
  });
  expect(sendReads).toEqual(["delaySeconds", "contentType"]);

  const batchReads: string[] = [];
  await h.q.sendBatch(
    [
      {
        get body() {
          batchReads.push("m.body");
          return "hello";
        },
        get delaySeconds() {
          batchReads.push("m.delaySeconds");
          return 20;
        },
        get contentType(): ContentType {
          batchReads.push("m.contentType");
          return "text";
        },
      },
    ],
    {
      get delaySeconds() {
        batchReads.push("opt.delaySeconds");
        return 5;
      },
    },
  );
  expect(batchReads.filter((r) => r === "m.body")).toHaveLength(1);
  expect(batchReads.filter((r) => r === "m.delaySeconds")).toHaveLength(1);
  expect(batchReads.filter((r) => r === "m.contentType")).toHaveLength(1);
  expect(batchReads.filter((r) => r === "opt.delaySeconds")).toHaveLength(1);
  expect(h.enqueued).toHaveLength(2);
});

/**
 * Queues: a send is an `enqueue` message through the switch to the consuming Worker, whose
 * `queue()` gets it as a batch; retries come back with `attempts + 1`, then go to the dead-letter
 * queue; a delayed send waits for the Worker's timer; and the model can redeliver the last
 * acknowledged batch (at-least-once delivery).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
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

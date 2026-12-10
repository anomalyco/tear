/**
 * Isolates: one per Durable Object class, so module globals are shared by the class's objects and
 * survive eviction; `resetIsolate` (a Worker action) starts them over.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { Rig, fixtureHost } from "./helpers.ts";

let rig: Rig;
beforeEach(async () => {
  rig = new Rig(fixtureHost());
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

const hit = async (name: string) => {
  const c = rig.send(`/probe/${name}/module`, "GET");
  await rig.run();
  return JSON.parse(rig.response(c)!.text) as { module: number; mem: number };
};

test("objects of a class share module globals; eviction keeps them; an isolate reset doesn't", async () => {
  expect(await hit("a")).toEqual({ module: 1, mem: 1 });
  expect(await hit("b")).toEqual({ module: 2, mem: 1 });
  await rig.evict("do:Probe/a");
  expect(await hit("a")).toEqual({ module: 3, mem: 1 });
  const reset = await rig.act("worker", { kind: "reset-isolate", isolate: "Probe" });
  expect(reset.ok).toBe(true);
  expect(rig.platform.inspect("do:Probe/b")!.instantiated).toBe(false);
  expect(await hit("b")).toEqual({ module: 1, mem: 1 });
});

test("the Worker runs in an isolate of its own: the class's module globals aren't its", async () => {
  expect(await hit("a")).toEqual({ module: 1, mem: 1 });
  expect(await hit("b")).toEqual({ module: 2, mem: 1 });
  const c = rig.send("/module", "GET");
  await rig.run();
  expect(JSON.parse(rig.response(c)!.text)).toEqual({ module: 1 });
});

test("resetting the Worker's isolate: its module globals start over and the next request runs", async () => {
  const worker = async () => {
    const c = rig.send("/module", "GET");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    return JSON.parse(rig.response(c)!.text) as { module: number };
  };
  expect(await worker()).toEqual({ module: 1 });
  expect(await worker()).toEqual({ module: 2 });
  const reset = await rig.act("worker", { kind: "reset-isolate", isolate: "worker" });
  expect(reset.ok).toBe(true);
  expect(await worker()).toEqual({ module: 1 });
  // Queue batches run on the fresh isolate too.
  rig.send("/q/send?job=after-reset", "GET");
  expect((await rig.run()).every((r) => r.ok)).toBe(true);
});

test("resetting the Worker's isolate drops its live work: background fibers and waitUntil", async () => {
  rig.send("/bg/wait-until", "GET");
  await rig.run();
  expect(rig.payments).toHaveLength(1);
  const reset = await rig.act("worker", { kind: "reset-isolate", isolate: "worker" });
  expect(reset.ok).toBe(true);
  // The isolate's outbound request is reset with it, and the Worker is quiet.
  expect(reset.out).toContainEqual(expect.objectContaining({ from: "worker", to: "payments", kind: "reset" }));
  expect(rig.platform.quiet("worker")).toBe(true);
});

test("a fresh trial starts with fresh module globals", async () => {
  expect(await hit("a")).toEqual({ module: 1, mem: 1 });
  await rig.close();
  rig = new Rig(fixtureHost());
  await rig.open();
  expect(await hit("a")).toEqual({ module: 1, mem: 1 });
});

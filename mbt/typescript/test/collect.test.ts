import { describe, expect, test } from "bun:test";
import {
  FrameReassembler,
  decodeDriverReply,
  encodeDriverRequest,
  type DriverReply,
  type DriverRequest,
  type DriverWorld,
} from "@tear/host/system";
import { choice, test as declare, testInfo, type Choice, type ProcessHost } from "../src/index.ts";
import { serveDriverOn } from "../src/driver.ts";

const host: ProcessHost = { serve: async () => {} };

const world = (step: number): DriverWorld => ({
  step,
  snapshots: {},
  calls: [],
  events: [],
  deliveries: [],
  nowNs: 1_767_225_600_000_000_000n,
});

async function run(target: Parameters<typeof serveDriverOn>[0], requests: DriverRequest[]): Promise<DriverReply[]> {
  const writes: string[] = [];
  const input = (async function* () {
    for (const request of requests) yield encodeDriverRequest(0, request).trimEnd();
  })();
  await serveDriverOn(target, input, (frame) => void writes.push(frame));
  const reassembler = new FrameReassembler();
  const frames: string[] = [];
  for (const line of writes.flatMap((w) => w.split("\n"))) {
    if (line.trim() === "") continue;
    const frame = reassembler.pushLine(line);
    if (frame !== null) frames.push(frame);
  }
  return frames.map(decodeDriverReply);
}

describe("test() cover", () => {
  test("validates cover and emits ordered requirements in testInfo", () => {
    const t = declare({
      id: "cover-ts",
      hosts: { app: host },
      cover: { "rewrite-interrupted": 5, "phase-b": 0, full: 100 },
      choices: () => [],
    });
    const info = testInfo(t);
    expect(info).toMatchObject({
      id: "cover-ts",
      hosts: ["app"],
      cover: [
        { label: "rewrite-interrupted", minPercent: 5 },
        { label: "phase-b", minPercent: 0 },
        { label: "full", minPercent: 100 },
      ],
    });
    expect(info.cover).toEqual([
      { label: "rewrite-interrupted", minPercent: 5 },
      { label: "phase-b", minPercent: 0 },
      { label: "full", minPercent: 100 },
    ]);
    const empty = declare({ id: "empty-cover", hosts: { app: host }, cover: {}, choices: () => [] });
    const emptyInfo = testInfo(empty);
    expect(emptyInfo).toMatchObject({ id: "empty-cover", hosts: ["app"] });
    expect("cover" in emptyInfo).toBe(false);
  });

  test("rejects invalid cover at declaration", () => {
    const base = { id: "bad", hosts: { app: host }, choices: () => [] };
    for (const cover of [null, [], "x", 5] as unknown[]) {
      expect(() => declare({ ...base, cover: cover as Record<string, number> })).toThrow(/cover/);
    }
    expect(() => declare({ ...base, cover: { "": 5 } })).toThrow(/cover/);
    expect(() => declare({ ...base, cover: { ["a".repeat(1025)]: 5 } })).toThrow(/1024/);
    for (const min of [NaN, Infinity, -1, 101, "5" as unknown as number]) {
      expect(() => declare({ ...base, cover: { x: min } })).toThrow(/cover/);
    }
  });
});

describe("driver collect", () => {
  test("check labels ride on the driver check reply, deduplicated and ordered", async () => {
    const t = declare({
      id: "driver-collect",
      hosts: { app: host },
      choices: () => [],
      check(w) {
        w.collect("first");
        w.collect("first");
        w.collect("phase-b", "phase");
        w.collect("blank", "events");
      },
    });
    const replies = await run(t, [{ op: "open", seed: 1n, bug: null }, { op: "check", world: world(0) }, { op: "check", world: world(1) }]);
    expect(replies[0]).toMatchObject({ ok: true });
    expect("labels" in replies[0]!).toBe(false);
    for (const r of replies.slice(1)) {
      expect(r).toMatchObject({
        ok: true,
        labels: [{ tag: "first" }, { tag: "phase-b", category: "phase" }, { tag: "blank" }],
      });
    }
  });

  test("plain check replies carry no labels and stay unchanged", async () => {
    const t = declare({
      id: "driver-plain",
      hosts: { app: host },
      choices: () => [],
      check() {},
    });
    const replies = await run(t, [{ op: "open", seed: 1n, bug: null }, { op: "check", world: world(0) }, { op: "describe" }]);
    expect(replies[1]).toMatchObject({ ok: true });
    expect("labels" in replies[1]!).toBe(false);
    expect(replies[2]).toMatchObject({ ok: true, result: { tests: [{ id: "driver-plain", hosts: ["app"] }] } });
  });

  test("describe emits cover from the declaration", async () => {
    const t = declare({
      id: "driver-cover",
      hosts: { app: host },
      cover: { "interrupt-after-rewrite": 1 },
      choices: () => [],
    });
    const replies = await run(t, [{ op: "describe" }]);
    expect(replies[0]).toMatchObject({
      ok: true,
      result: { tests: [{ id: "driver-cover", hosts: ["app"], cover: [{ label: "interrupt-after-rewrite", minPercent: 1 }] }] },
    });
  });

  test("collect is only available in check (choices, act and reply reject it)", async () => {
    const badChoices = declare({
      id: "bad-choices",
      hosts: { app: host },
      choices(w): Choice<unknown>[] {
        (w as unknown as { collect(tag: string): void }).collect("x");
        return [];
      },
    });
    const choicesReplies = await run(badChoices, [{ op: "open", seed: 1n, bug: null }, { op: "choices", world: world(0) }]);
    expect(choicesReplies[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "collect is only available in check" },
    });

    const badAct = declare<{ app: { go: true } }>({
      id: "bad-act",
      hosts: { app: host },
      choices: () => [choice({ app: { go: true } })],
      act(w) {
        (w as unknown as { collect(tag: string): void }).collect("x");
      },
    });
    const actReplies = await run(badAct, [
      { op: "open", seed: 1n, bug: null },
      { op: "act", world: world(1), actions: [{ app: { go: true } }] },
    ]);
    expect(actReplies[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "collect is only available in check" },
    });

    const badReply = declare<{ app: { go: true } }>({
      id: "bad-reply",
      hosts: { app: host },
      choices: () => [choice({ app: { go: true } })],
      reply(w) {
        (w as unknown as { collect(tag: string): void }).collect("x");
      },
    });
    const replyReplies = await run(badReply, [
      { op: "open", seed: 1n, bug: null },
      { op: "reply", world: world(1), sent: { id: "app#1", step: 1, host: "app", action: { go: true } }, reply: null },
    ]);
    expect(replyReplies[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "collect is only available in check" },
    });
  });

  test("driver check validates collect arguments and the 64 label cap", async () => {
    const tagBad = declare({
      id: "bad-tag",
      hosts: { app: host },
      choices: () => [],
      check(w) {
        w.collect("");
      },
    });
    const gotTag = await run(tagBad, [{ op: "open", seed: 1n, bug: null }, { op: "check", world: world(0) }]);
    expect(gotTag[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "collect: tag must be a non-empty string up to 1024 bytes" },
    });

    const categoryBad = declare({
      id: "bad-category",
      hosts: { app: host },
      choices: () => [],
      check(w) {
        w.collect("x", "c".repeat(257));
      },
    });
    const gotCategory = await run(categoryBad, [{ op: "open", seed: 1n, bug: null }, { op: "check", world: world(0) }]);
    expect(gotCategory[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "collect: category must be a non-empty string up to 256 bytes" },
    });

    const tooMany = declare({
      id: "too-many",
      hosts: { app: host },
      choices: () => [],
      check(w) {
        for (let i = 0; i < 65; i++) w.collect("t" + i);
      },
    });
    const gotMany = await run(tooMany, [{ op: "open", seed: 1n, bug: null }, { op: "check", world: world(0) }]);
    expect(gotMany[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "collect: more than 64 labels in one check" },
    });

    const exactly64 = declare({
      id: "exactly-64",
      hosts: { app: host },
      choices: () => [],
      check(w) {
        for (let i = 0; i < 64; i++) w.collect("t" + i);
        w.collect("t" + 0);
      },
    });
    const got64 = await run(exactly64, [{ op: "open", seed: 1n, bug: null }, { op: "check", world: world(0) }]);
    expect(got64[1]).toMatchObject({ ok: true });
    expect((got64[1] as { labels?: unknown[] }).labels).toHaveLength(64);
  });
});

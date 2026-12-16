import { describe, expect, test } from "bun:test";
import {
  type Host,
  type Test,
  choice,
  host,
  serveTestsOn,
} from "../src/index.ts";
import { fromLines, replies, open, check, choices as choicesReq, act as actReq, reply as replyReq, outcome } from "./wire.ts";

async function run(tests: readonly Test<any, any, any>[], lines: readonly string[]) {
  const frames: string[] = [];
  await serveTestsOn(tests, fromLines(lines), (f) => frames.push(f));
  return replies(frames);
}

type Counter = { n: number };
const counter = (): Host<Counter, number, number, Counter> =>
  host<Counter, number, number, Counter>({
    open: () => ({ n: 0 }),
    act: (app, by) => {
      app.n += by;
      return app.n;
    },
    observe: (app) => ({ n: app.n }),
  });

function testWithCheck(check: (w: any) => void): Test<any, any, any> {
  return {
    kind: "tear-test",
    id: "collect-check",
    hosts: { app: counter() },
    choices: () => [],
    check,
  } as Test<any, any, any>;
}

async function bootError(check: (w: any) => void): Promise<{ kind: string; message: string }> {
  const got = await run([testWithCheck(check)], [open(1, { test: "collect-check" })]);
  const out = outcome(got[0]!) as { error: { kind: string; message: string } };
  return out.error;
}

describe("local host collect", () => {
  test("boot labels ride on the open reply and step labels on the check reply", async () => {
    const app = counter();
    const t: Test<{ app: number }, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "collect-steps",
      hosts: { app },
      choices: () => [choice({ app: 1 })],
      check(w) {
        (w as any).collect(w.step === 0 ? "boot" : "step");
        (w as any).collect("shared");
        (w as any).collect("shared");
        (w as any).collect("phase-a", "phase");
      },
    };
    const got = await run([t], [open(1, { test: "collect-steps" }), actReq(2, { app: 1 }), check(3)]);
    expect(got[0]).toMatchObject({
      ok: true,
      labels: [{ tag: "boot" }, { tag: "shared" }, { tag: "phase-a", category: "phase" }],
    });
    expect(got[1]).toMatchObject({ ok: true });
    expect("labels" in got[1]!).toBe(false);
    expect(got[2]).toMatchObject({
      ok: true,
      labels: [{ tag: "step" }, { tag: "shared" }, { tag: "phase-a", category: "phase" }],
    });
  });

  test("a check reply without collect has no labels field", async () => {
    const app = counter();
    const t: Test<{ app: number }, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "plain-check",
      hosts: { app },
      choices: () => [],
      check() {},
    };
    const got = await run([t], [open(1, { test: "plain-check" }), check(2)]);
    expect(got[0]).toMatchObject({ ok: true });
    expect(got[1]).toMatchObject({ ok: true });
    expect("labels" in got[0]!).toBe(false);
    expect("labels" in got[1]!).toBe(false);
  });

  test("collect is only available in check (choices, act and reply reject it)", async () => {
    const app = counter();
    const badChoices = {
      kind: "tear-test",
      id: "bad-choices",
      hosts: { app },
      choices(w: any) {
        w.collect("x");
        return [];
      },
    } as Test<any, any, any>;
    const gotChoices = await run([badChoices], [open(1, { test: "bad-choices" }), choicesReq(2)]);
    expect(outcome(gotChoices[1]!)).toMatchObject({
      error: { kind: "defect", message: "collect is only available in check" },
    });

    const badAct = {
      kind: "tear-test",
      id: "bad-act",
      hosts: { app: counter() },
      choices: () => [choice({ app: 1 })],
      act(w: any) {
        w.collect("x");
      },
    } as Test<any, any, any>;
    const gotAct = await run([badAct], [open(1, { test: "bad-act" }), actReq(2, { app: 1 })]);
    expect(outcome(gotAct[1]!)).toMatchObject({
      error: { kind: "defect", message: "collect is only available in check" },
    });

    const badReply = {
      kind: "tear-test",
      id: "bad-reply",
      hosts: { app: counter() },
      choices: () => [choice({ app: 1 })],
      reply(w: any) {
        w.collect("x");
      },
    } as Test<any, any, any>;
    const gotReply = await run([badReply], [open(1, { test: "bad-reply" }), actReq(2, { app: 1 }), replyReq(3)]);
    expect(outcome(gotReply[2]!)).toMatchObject({
      error: { kind: "defect", message: "collect is only available in check" },
    });
  });

  test("collect validates tags and categories", async () => {
    const tagCases = [
      () => (w: any) => w.collect(""),
      () => (w: any) => w.collect("a".repeat(1025)),
      () => (w: any) => w.collect(5),
    ];
    for (const make of tagCases) {
      const err = await bootError(make());
      expect(err).toMatchObject({
        kind: "defect",
        message: "collect: tag must be a non-empty string up to 1024 bytes",
      });
    }
    const categoryCases = [
      () => (w: any) => w.collect("x", ""),
      () => (w: any) => w.collect("x", "c".repeat(257)),
      () => (w: any) => w.collect("x", 5),
    ];
    for (const make of categoryCases) {
      const err = await bootError(make());
      expect(err).toMatchObject({
        kind: "defect",
        message: "collect: category must be a non-empty string up to 256 bytes",
      });
    }
    const ok = await run(
      [
        testWithCheck((w) => {
          w.collect("a".repeat(1024));
          w.collect("x", "c".repeat(256));
          w.collect("same");
          w.collect("same", "events");
        }),
      ],
      [open(1, { test: "collect-check" })],
    );
    expect(ok[0]).toMatchObject({
      ok: true,
      labels: [
        { tag: "a".repeat(1024) },
        { tag: "x", category: "c".repeat(256) },
        { tag: "same" },
      ],
    });
  });

  test("collect caps distinct labels at 64 per check, counting duplicates once", async () => {
    const exactly64 = await run(
      [
        testWithCheck((w) => {
          for (let i = 0; i < 32; i++) w.collect("t" + i);
          for (let i = 0; i < 32; i++) w.collect("t" + i);
          for (let i = 0; i < 32; i++) w.collect("t" + i);
        }),
      ],
      [open(1, { test: "collect-check" })],
    );
    expect(exactly64[0]!.ok).toBe(true);
    expect((exactly64[0] as any).labels).toHaveLength(32);

    const err = await bootError((w) => {
      for (let i = 0; i < 65; i++) w.collect("t" + i);
    });
    expect(err).toMatchObject({ kind: "defect", message: "collect: more than 64 labels in one check" });

    const duplicate64PlusOne = await bootError((w) => {
      for (let i = 0; i < 64; i++) w.collect("t" + i);
      w.collect("t" + 0);
      w.collect("t" + 64);
    });
    expect(duplicate64PlusOne).toMatchObject({ kind: "defect", message: "collect: more than 64 labels in one check" });
  });
});

describe("local host cover in testInfo", () => {
  test("cover maps labels in declaration order to wire requirements", async () => {
    const t = {
      kind: "tear-test",
      id: "cover-local",
      cover: { "rewrite-interrupted": 5, "phase-b": 0 },
      hosts: { app: counter() },
      choices: () => [],
    } as unknown as Test<any, any, any>;
    const got = await run([t], ['{"v":4,"id":1,"op":"describe"}\n']);
    expect(got[0]).toMatchObject({
      ok: true,
      result: {
        tests: [
          {
            id: "cover-local",
            hosts: ["app"],
            cover: [
              { label: "rewrite-interrupted", minPercent: 5 },
              { label: "phase-b", minPercent: 0 },
            ],
          },
        ],
      },
    });
  });

  test("invalid cover is rejected as a protocol declaration error", async () => {
    const t = {
      kind: "tear-test",
      id: "bad-cover",
      cover: { "": 5 },
      hosts: { app: counter() },
      choices: () => [],
    } as unknown as Test<any, any, any>;
    const got = await run([t], ['{"v":4,"id":1,"op":"describe"}\n']);
    expect(got[0]).toMatchObject({
      ok: false,
      error: { kind: "protocol" },
    });
    expect((outcome(got[0]!) as { error: { message: string } }).error.message).toContain("cover");
  });
});

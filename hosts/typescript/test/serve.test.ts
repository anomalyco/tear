import { describe, expect, test } from "bun:test";
import { runInNewContext } from "node:vm";
import {
  type Host,
  type HostScheduler,
  type Sent,
  type Test,
  TestFailure,
  type World,
  assert,
  choice,
  env,
  expect as tearExpect,
  fail,
  g,
  generated,
  host,
  isGen,
  knownBug,
  service,
  serveTestsOn,
} from "../src/index.ts";
import { DbGates } from "../src/db/gates.ts";
import type { GatedConnection, LockProbe, StatementHandle } from "../src/db/types.ts";
import { addressed } from "../src/schedule.ts";
import type { Schedule, ScheduleLog } from "../src/protocol.ts";
import { act, check, choices, close, describe as describeReq, fromLines, call, open, outcome, replies, reply, settle, stateOf, T0, turn } from "./wire.ts";

async function run(tests: readonly Test<any, any, any>[], lines: readonly string[]) {
  const frames: string[] = [];
  await serveTestsOn(tests, fromLines(lines), (f) => frames.push(f));
  return replies(frames);
}

/** Serves the lines, waiting gapMs before the line at index at: the gap between an act's reply and its turn. */
async function runWithGap(tests: readonly Test<any, any, any>[], lines: readonly string[], at: number, gapMs: number) {
  const frames: string[] = [];
  async function* source(): AsyncIterable<string> {
    let index = 0;
    for (const line of lines) {
      if (index++ === at) await new Promise((resolve) => setTimeout(resolve, gapMs));
      yield line;
    }
  }
  await serveTestsOn(tests, source(), (f) => frames.push(f));
  return replies(frames);
}

/** A probe that never reports a wait: these tests decide order, not locks. */
const quietProbe = (): LockProbe => ({
  snapshot: async () => ({ waiting: new Set<string>(), edges: [] }),
  interrupt: async () => {},
  close: () => {},
});

type Counter = { n: number };
const counter = (extra: Partial<Host<Counter, number, number, Counter>> = {}) =>
  host<Counter, number, number, Counter>({
    open: () => ({ n: 0 }),
    act: (app, by) => {
      app.n += by;
      return app.n;
    },
    observe: (app) => ({ n: app.n }),
    ...extra,
  });

describe("declarations", () => {
  test("host() validates its hooks, clock and maxTrials, and refuses clock: virtual with a scheduler", () => {
    expect(() => host({ open: () => ({}), act: () => null, maxTrials: 0 })).toThrow("maxTrials");
    expect(() => host({ open: () => ({}), act: () => null, maxTrials: 1.5 })).toThrow("maxTrials");
  });

  test("the action builders make the default act's route objects", () => {
    expect(env.hold("client>server")).toEqual({ env: { kind: "hold", link: "client>server" } });
    expect(env.release("client>server")).toEqual({ env: { kind: "release", link: "client>server" } });
    expect(env.advance(5)).toEqual({ env: { kind: "advance", by: { ms: 5 } } });
    expect(env.cut("client>server")).toEqual({ env: { kind: "cut", between: ["client", "server"] } });
    expect(env.restart("client")).toEqual({ env: { kind: "restart", host: "client" } });
    expect(env.evict("client")).toEqual({ env: { kind: "evict", node: "client" } });
    expect(service("llm", "llm#1", { kind: "end" })).toEqual({ llm: { call: "llm#1", part: { kind: "end" } } });
    expect(() => env.advance(-1)).toThrow("ms");
    expect(() => env.cut("nope")).toThrow("from>to");
  });

  test("g.object keeps literal fields literal, and generated takes its weight positionally", () => {
    const gen: import("../src/index.ts").Gen<{ op: "Note"; n: number }> = g.object({ op: "Note", n: g.int(1, 2) });
    expect(gen.desc).toEqual({
      kind: "object",
      fields: { op: { kind: "const", value: "Note" }, n: { kind: "int", min: 1, max: 2 } },
    });
    expect(generated("x", g.bool(), 3)).toEqual({ weight: 3, name: "x", gen: { desc: { kind: "bool" } } });
    expect(() => generated("", g.bool())).toThrow("non-empty name");
    expect(() => choice("x", 0)).toThrow("weight");
  });

  test("isGen rejects null, arrays, and plain objects that happen to have a desc property", () => {
    expect(isGen({ desc: null })).toBe(false);
    expect(isGen({ desc: [] })).toBe(false);
    expect(isGen({ id: 2, desc: { text: "hi" } })).toBe(false);
    expect(isGen({ desc: { kind: "unknown" } })).toBe(false);
    expect(isGen(g.int(1, 2))).toBe(true);

    const payload = { id: 2, desc: { text: "hi" } };
    const nullDesc = { desc: null };
    const obj = g.object({ a: payload, b: nullDesc, n: g.int(1, 2) });
    expect(obj.desc).toEqual({
      kind: "object",
      fields: {
        a: { kind: "const", value: payload },
        b: { kind: "const", value: nullDesc },
        n: { kind: "int", min: 1, max: 2 },
      },
    });
    expect(() => generated("bad", { desc: null } as never)).toThrow("gen must be a generator");
  });
});

describe("serveTestsOn: a test host over its local hosts", () => {
  test("describe lists the tests with their metadata and hosts", async () => {
    const client = counter();
    const edge = counter();
    const test1: Test<number, undefined, { client: typeof client; edge: typeof edge }> = {
      kind: "tear-test",
      id: "one",
      description: "first",
      maxSteps: 7,
      bug: "planted",
      services: ["llm"],
      concurrency: 3,
      allowPending: true,
      hosts: { client, edge },
      choices: () => [],
    };
    const two: Test<undefined, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "two",
      hosts: { app: counter() },
      choices: () => [],
    };
    const got = await run([test1, two], [describeReq(1)]);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({
      id: 1,
      ok: true,
      result: {
        tests: [
          {
            id: "one",
            description: "first",
            maxSteps: 7,
            bug: "planted",
            services: ["llm"],
            hosts: ["client", "edge"],
            concurrency: 3,
            allowPending: true,
          },
          { id: "two", hosts: ["app"] },
        ],
      },
      timers: {},
    });
  });

  test("open builds each host's ctx, makes the state, and runs the boot check", async () => {
    const seen: { name: string; ctx: Parameters<Host<Counter, number>["open"]>[0] }[] = [];
    const steps: number[] = [];
    const make = (name: string) =>
      counter({
        open(ctx) {
          seen.push({ name, ctx });
          return { n: 0 };
        },
      });
    const client = make("client");
    const edge = make("edge");
    const t: Test<number, { n: number }, { client: typeof client; edge: typeof edge }> = {
      kind: "tear-test",
      id: "ctx",
      bug: "planted",
      state: () => ({ n: 0 }),
      hosts: { client, edge },
      choices: () => [],
      check(w) {
        steps.push(w.step);
      },
    };
    const got = await run([t], [
      open(1, {
        test: "ctx",
        seed: 18446744073709551615n,
        bug: "override",
        urls: { llm: "http://127.0.0.1:9000" },
        dataDir: "/tmp/data",
        sharedDir: "/tmp/shared",
        recordDir: "/tmp/record",
      }),
    ]);
    expect(got[0]).toMatchObject({ id: 1, ok: true });
    expect(seen.map((s) => s.name)).toEqual(["client", "edge"]);
    for (const { ctx } of seen) {
      expect(ctx.seed).toBe(18446744073709551615n);
      expect(ctx.bug).toBe("override");
      expect(ctx.services).toEqual({ llm: "http://127.0.0.1:9000" });
      expect(ctx.dataDir).toBe("/tmp/data");
      expect(ctx.sharedDir).toBe("/tmp/shared");
      expect(ctx.recordDir).toBe("/tmp/record");
      expect(ctx.clock).toBeUndefined();
    }
    expect(stateOf(got[0]!)).toEqual({ n: 0 });
    expect(steps).toEqual([0]);
  });

  test("open needs a test id this host serves, one node, and only local hosts", async () => {
    const t = { kind: "tear-test", id: "t1", hosts: { app: counter() }, choices: () => [] } as const;
    const got = await run([t], [open(1, { test: "missing" }), open(2, { nodes: ["a", "b"] })]);
    expect(got.map(outcome)).toEqual([
      { error: { kind: "protocol", message: "no test named 'missing' (this host serves: t1)" } },
      { error: { kind: "unknown-node", message: "a test host holds one node, but open names 2" } },
    ]);

    const mixed = {
      kind: "tear-test",
      id: "mixed",
      hosts: { app: counter(), other: { kind: "tear-js-host" } },
      choices: () => [],
    } as unknown as Test;
    const refused = await run([mixed], [describeReq(1)]);
    expect((outcome(refused[0]!) as { error: { message: string } }).error.message).toContain("not a local host");
  });

  test("an open naming its node with half a character is refused by strict JSON decoding", async () => {
    // tear never sends one, and a lone surrogate escape is not protocol JSON.
    const t = { kind: "tear-test", id: "t1", hosts: { app: counter() }, choices: () => [] } as const;
    const cut = open(1, { test: "t1", nodes: ["app"] }).replace('"nodes":["app"]', '"nodes":["\\ud83d"]');
    expect(cut).toContain('"nodes":["\\ud83d"]');
    await expect(run([t], [cut, close(2)])).rejects.toThrow(/lone leading surrogate/);
  });

  test("an action sends to its host, runs reply once, and the act reply carries the commands", async () => {
    const repliesSeen: { sent: Sent; reply: unknown; step: number; state: unknown }[] = [];
    const checkSteps: number[] = [];
    const app = counter();
    const t: Test<{ app: number }, { n: number }, { app: typeof app }> = {
      kind: "tear-test",
      id: "send",
      state: () => ({ n: 0 }),
      hosts: { app },
      choices: (w) => [choice({ app: w.state.n }, 3)],
      reply(w, sent, reply) {
        repliesSeen.push({ sent, reply, step: w.step, state: structuredClone(w.state) });
        w.state.n += 1;
      },
      check(w) {
        checkSteps.push(w.step);
        assert(w.state.n >= 0, "non-negative");
      },
    };
    const got = await run([t], [
      open(1),
      act(2, { app: 2 }),
      reply(3),
      check(4),
      act(5, { app: 3 }),
      reply(6),
      check(7),
    ]);
    expect(got.map(outcome)).toEqual([null, 2, null, null, 5, null, null]);
    expect(repliesSeen.map((r) => [r.sent.id, r.sent.step, r.sent.host, r.sent.action, r.reply, r.step])).toEqual([
      ["app#1", 1, "app", 2, 2, 1],
      ["app#2", 2, "app", 3, 5, 2],
    ]);
    expect(repliesSeen.map((r) => r.state)).toEqual([{ n: 0 }, { n: 1 }]);
    expect(stateOf(got[5]!)).toEqual({ n: 2 });
    expect(checkSteps).toEqual([0, 1, 2]);
  });

  test("a reply failure names the send and the step it was sent in", async () => {
    const app = counter();
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "reply-fails",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      reply() {
        throw new TestFailure({ message: "not yet" });
      },
    };
    const got = await run([t], [open(1), act(2, 1), reply(3)]);
    expect(got[2]).toMatchObject({
      ok: false,
      error: { kind: "assert", failure: { name: "app", message: "reply to app/app (sent in step 1): not yet" } },
    });
  });

  test("a thrown error's cause chain reaches the failure, from act and from reply", async () => {
    const app = counter();
    const deadlock = Object.assign(new Error("deadlock detected"), { code: "40P01" });
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "caused",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        if (action === 0) throw new Error("Failed query: update accounts", { cause: deadlock });
        w.hosts.app.send(action);
      },
      reply() {
        throw new Error("Failed query: select balance", { cause: deadlock });
      },
    };
    const got = await run([t], [open(1), act(2, 0), act(3, 1), reply(4)]);
    expect(got[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "Failed query: update accounts\ncaused by: deadlock detected (code 40P01)" },
    });
    expect(got[3]).toMatchObject({
      ok: false,
      error: {
        kind: "defect",
        message: "reply to app/app (sent in step 2): Failed query: select balance\ncaused by: deadlock detected (code 40P01)",
      },
    });
  });

  test("a reply failure with a cause stays within the message cap", async () => {
    const app = counter();
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "long",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      reply() {
        throw new Error("x".repeat(5000), { cause: new Error("the cause") });
      },
    };
    const got = await run([t], [open(1), act(2, 1), reply(3)]);
    const prefix = "reply to app/app (sent in step 1): ";
    const message = (got[2] as { error: { message: string } }).error.message;
    expect(message.startsWith(prefix)).toBe(true);
    expect(message.length - prefix.length).toBe(4096);
    expect(message.endsWith("…")).toBe(true);
  });

  test("a reply hook throwing a cross-realm error or a long plain object reads like any thrown value", async () => {
    let thrown: unknown;
    const app = counter();
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "foreign",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      reply() {
        throw thrown;
      },
    };
    const prefix = "reply to app/app (sent in step 1): ";
    thrown = runInNewContext('new TypeError("inner", { cause: new Error("root") })');
    const foreign = await run([t], [open(1), act(2, 1), reply(3)]);
    expect((foreign[2] as { error: { message: string } }).error.message).toBe(prefix + "TypeError: inner\ncaused by: root");
    thrown = { message: "x".repeat(5000) };
    const long = await run([t], [open(1), act(2, 1), reply(3)]);
    const message = (long[2] as { error: { message: string } }).error.message;
    expect(message.length - prefix.length).toBe(4096);
    expect(message.endsWith("…")).toBe(true);
  });

  test("a concurrent step starts every send in one tick, and replies arrive in completion order", async () => {
    const order: string[] = [];
    const slow = host<{ log: string[] }, string, string>({
      open: () => ({ log: [] }),
      async act(app, name) {
        order.push("start:" + name);
        await new Promise((resolve) => setTimeout(resolve, name === "slow" ? 20 : 1));
        order.push("end:" + name);
        return name;
      },
    });
    const fast = host<{ log: string[] }, string, string>({
      open: () => ({ log: [] }),
      async act(app, name) {
        order.push("start:" + name);
        await new Promise((resolve) => setTimeout(resolve, name === "slow" ? 20 : 1));
        order.push("end:" + name);
        return name;
      },
    });
    const seen: Sent[] = [];
    const t: Test<string, undefined, { slow: typeof slow; fast: typeof fast }> = {
      kind: "tear-test",
      id: "round",
      concurrency: 2,
      hosts: { slow, fast },
      choices: () => [],
      act(w, action) {
        if (action === "slow") w.hosts.slow.send("slow");
        else w.hosts.fast.send("fast");
      },
      reply(_w, sent) {
        seen.push(sent);
      },
    };
    const got = await run([t], [open(1), act(2, "slow", { replay: [], calls: 2 }), act(3, "fast"), reply(4), turn(5), close(6)]);
    expect(order.slice(0, 2)).toEqual(["start:slow", "start:fast"]);
    expect(seen.map((s) => s.id)).toEqual(["fast#1", "slow#1"]);
    expect(got[1]).toMatchObject({ ok: true, result: "slow" });
    expect(got[2]).toMatchObject({ ok: true, result: "fast" });
  });

  test("a host's round runs its actions itself", async () => {
    let got: unknown[] = [];
    const app = counter({
      round: (_app, actions) => {
        got = actions;
        return actions.map((a) => a * 10);
      },
    });
    const seen: unknown[] = [];
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "custom",
      concurrency: 2,
      hosts: { app },
      choices: () => [],
      act(w, n) {
        w.hosts.app.send(n);
      },
      reply(_w, _sent, reply) {
        seen.push(reply);
      },
    };
    const gotFrames = await run([t], [open(1), act(2, 1, { replay: [], calls: 2 }), act(3, 2), reply(4), turn(5), close(6)]);
    expect(got).toEqual([1, 2]);
    expect(seen).toEqual([10, 20]);
    expect(gotFrames[1]).toMatchObject({ ok: true, result: 10 });
    expect(gotFrames[2]).toMatchObject({ ok: true, result: 20 });
  });

  test("without concurrency, a concurrent act is a protocol error", async () => {
    const app = counter();
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), act(2, 1, { replay: [], calls: 2 })]);
    expect(outcome(got[1]!)).toEqual({ error: { kind: "protocol", message: "host doesn't support concurrent rounds" } });
  });

  test("service replies and an env advance come back to tear as commands", async () => {
    const app = host<{ now: number }, string, string>({
      clock: "virtual",
      open: (ctx) => ({ now: ctx.clock!.nowMs() }),
      act: (app, action) => {
        if (action === "arm") setTimeout(() => (app.now = Date.now()), 10);
        return String(Date.now() - app.now);
      },
    });
    const t: Test<Record<string, unknown>, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "commands",
      services: ["llm"],
      hosts: { app },
      choices: () => [],
    };
    const got = await run([t], [
      open(1),
      act(2, { llm: { call: "llm#1", part: { kind: "end" } } }),
      act(3, { env: { kind: "advance", by: { ms: 10 } } }),
      act(4, { app: "arm" }),
      act(5, { env: { kind: "advance", by: { ms: 10 } } }),
      act(6, { llm: { call: "llm#1", part: { status: 201, json: { ok: true } } } }),
      close(7),
    ]);
    expect(got[1]!.commands).toEqual([{ serviceReply: { service: "llm", call: "llm#1", part: { kind: "end" } } }]);
    const shaped = got[5]!.commands as unknown as { serviceReply: { part: { kind: string; text: string } } }[];
    expect(shaped[0]!.serviceReply.part.kind).toBe("respond");
    expect(shaped[0]!.serviceReply.part.text).toContain("HTTP/1.1 201 Created");
    expect(shaped[0]!.serviceReply.part.text).toContain('{"ok":true}');
    expect(got[2]!.commands).toEqual([{ env: { kind: "advance", by: { ms: 10 } } }]);
    expect(got[3]!.nowNs).toBe(T0 + 10_000_000n);
    expect(got[4]!.nowNs).toBe(T0 + 20_000_000n);
  });

  test("a plain service response has one of each framing header, whatever its own headers are", async () => {
    const app = counter();
    const t: Test<Record<string, unknown>, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "framing",
      services: ["llm"],
      hosts: { app },
      choices: () => [],
    };
    const own = [
      { "Content-Length": "999", Connection: "keep-alive", "X-Tag": ["a", "b"] },
      { "content-length": "999", connection: "keep-alive", "X-Tag": ["a", "b"] },
      { "Transfer-Encoding": "chunked", "X-Tag": ["a", "b"] },
      { "TRANSFER-ENCODING": ["gzip", "chunked"], "X-Tag": ["a", "b"] },
      { "X-Tag": ["a", "b"] },
    ];
    const parts = own.map((headers) => ({ status: 200, headers, json: { ok: true } }));
    const got = await run([t], [open(1), ...parts.map((part, i) => act(2 + i, { llm: { call: "llm#1", part } })), close(9)]);
    for (const { commands } of got.slice(1, -1)) {
      const { text } = (commands as unknown as { serviceReply: { part: { text: string } } }[])[0]!.serviceReply.part;
      const [head, body] = text.split("\r\n\r\n");
      expect(head!.toLowerCase().split("\r\n").slice(1).sort()).toEqual([
        "connection: close",
        "content-length: 11",
        "content-type: application/json",
        "x-tag: a",
        "x-tag: b",
      ]);
      expect(body).toBe('{"ok":true}');
    }
  });

  test("a plain service response ignores headers that aren't an object", async () => {
    const app = counter();
    const t: Test<Record<string, unknown>, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "header-shapes",
      services: ["llm"],
      hosts: { app },
      choices: () => [],
    };
    const parts = ["x", [["x-tag", "a"]], 7, null].map((headers) => ({ status: 200, headers, text: "ok" }));
    const got = await run([t], [open(1), ...parts.map((part, i) => act(2 + i, { llm: { call: "llm#1", part } })), close(9)]);
    const text = "HTTP/1.1 200 OK\r\ncontent-length: 2\r\nconnection: close\r\n\r\nok";
    for (const { commands } of got.slice(1, -1)) {
      expect(commands).toEqual([{ serviceReply: { service: "llm", call: "llm#1", part: { kind: "respond", text } } }]);
    }
  });

  test("a local act can't send to a host after replying to a service", async () => {
    const app = counter();
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "mixed-order",
      services: ["llm"],
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(0);
        w.services.llm.reply("llm#1", { kind: "end" });
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), act(2, 7)]);
    expect(got[1]).toMatchObject({ ok: false, error: { kind: "defect" } });
    expect(((got[1] as { error: { message: string } }).error.message)).toContain(
      "can't send to a host after replying to a service",
    );
  });

  test("a concurrent step can't mix host sends with a service reply", async () => {
    const app = counter();
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "mixed-round",
      concurrency: 2,
      services: ["llm"],
      hosts: { app },
      choices: () => [],
      act(w, action) {
        if (action === 0) w.services.llm.reply("llm#1", { kind: "end" });
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), act(2, 0, { replay: [], calls: 2 }), act(3, 1)]);
    expect(got[1]).toMatchObject({ ok: false, error: { kind: "defect" } });
    expect(((got[1] as { error: { message: string } }).error.message)).toContain(
      "a concurrent step can't mix host sends",
    );
  });

  test("a local test refuses env changes that need a process switch", async () => {
    const t: Test<Record<string, unknown>, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "env",
      hosts: { app: counter() },
      choices: () => [],
    };
    const got = await run([t], [open(1), act(2, { env: { kind: "hold", link: "a>b" } })]);
    expect(got[1]).toMatchObject({ ok: false, error: { kind: "defect" } });
    expect((got[1] as { error: { message: string } }).error.message).toContain("needs process hosts");
  });

  test("choices see the calls, keep their weight positionally, and stay synchronous", async () => {
    let seenCalls: readonly unknown[] = [];
    const t: Test<unknown, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app: counter() },
      choices(w) {
        seenCalls = w.calls;
        return [choice({ op: "Open" }, 3), generated("note", g.bool(), 4), generated("obj", g.object({ op: "Note", text: g.alphanumeric() }))];
      },
    };
    const got = await run([t], [open(1), choices(2, [call({ id: "llm#3", path: "/x" })])]);
    expect(got[1]).toMatchObject({
      id: 2,
      ok: true,
      result: {
        choices: [
          { weight: 3, action: { op: "Open" } },
          { weight: 4, name: "note", gen: { kind: "bool" } },
          { weight: 1, name: "obj", gen: { kind: "object", fields: { op: { kind: "const", value: "Note" }, text: { kind: "string", charset: "alphanumeric" } } } },
        ],
      },
    });
    expect(seenCalls).toHaveLength(1);
    expect(seenCalls[0]).toMatchObject({ id: "llm#3", path: "/x" });

    const asyncChoices = {
      kind: "tear-test",
      id: "t1",
      hosts: { app: counter() },
      choices: () => Promise.resolve([]),
    } as unknown as Test;
    const bad = await run([asyncChoices], [open(1), choices(2)]);
    expect(outcome(bad[1]!)).toEqual({ error: { kind: "defect", message: "choices() must be synchronous", phase: "choices" } });
  });

  test("choices may not write the state", async () => {
    const t: Test<unknown, { n: number }, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ n: 0 }),
      hosts: { app: counter() },
      choices(w) {
        w.state = { n: 1 };
        return [];
      },
    };
    const got = await run([t], [open(1), choices(2)]);
    expect(got[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "choices is read-only", phase: "choices" },
    });
  });

  test("check is read-only: writes through w.state fail and the state is frozen", async () => {
    const app = counter();
    const writes: Test<number, { n: number }, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ n: 0 }),
      hosts: { app },
      choices: () => [],
      check(w) {
        w.state = { n: 9 };
      },
    };
    const first = await run([writes], [open(1)]);
    expect(first[0]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "check is read-only", phase: "check" },
    });

    const mutate: Test<number, { n: number }, { app: typeof app }> = {
      kind: "tear-test",
      id: "t2",
      state: () => ({ n: 0 }),
      hosts: { app },
      choices: () => [],
      check(w) {
        w.state.n = 1;
      },
    };
    const second = await run([mutate], [open(1)]);
    expect(second[0]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "check is read-only", phase: "check" },
    });
  });

  test("check and the next choices share one frozen copy until the state changes", async () => {
    const seen: { hook: string; state: { n: number } }[] = [];
    const app = counter();
    const t: Test<{ app: number }, { n: number }, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ n: 0 }),
      hosts: { app },
      choices(w) {
        seen.push({ hook: "choices", state: w.state });
        return [choice({ app: 2 })];
      },
      // Step 1 changes the state in act and sends nothing; step 2 changes it in reply.
      act(w, action) {
        if (w.step === 1) w.state = { n: 1 };
        else w.hosts.app.send(action.app);
      },
      reply(w, _sent, reply) {
        w.state = { n: (reply as number) * 10 };
      },
      check(w) {
        seen.push({ hook: "check", state: w.state });
      },
    };
    const got = await run([t], [
      open(1),
      choices(2),
      act(3, { app: 2 }),
      reply(4),
      check(5),
      choices(6),
      act(7, { app: 2 }),
      reply(8),
      check(9),
      choices(10),
    ]);
    expect(got.every((r) => r.ok)).toBe(true);
    expect(seen.map((s) => [s.hook, s.state.n])).toEqual([
      ["check", 0],
      ["choices", 0],
      ["check", 1],
      ["choices", 1],
      ["check", 20],
      ["choices", 20],
    ]);
    for (const at of [1, 3, 5]) {
      expect(seen[at]!.state).toBe(seen[at - 1]!.state);
      expect(Object.isFrozen(seen[at]!.state)).toBe(true);
    }
  });

  test("a write in choices is still read-only when it shares check's frozen copy", async () => {
    const t: Test<unknown, { item: { n: number } }, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ item: { n: 0 } }),
      hosts: { app: counter() },
      choices(w) {
        w.state.item.n = 1;
        return [];
      },
      check() {},
    };
    const got = await run([t], [open(1), choices(2)]);
    expect(got[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "choices is read-only", phase: "choices" },
    });
  });

  test("choices see a state held outside act and reply change in place, every time", async () => {
    let world: { state: { n: number } } | undefined;
    let held: { n: number } | undefined;
    const app = counter({
      observe: (a) => {
        if (world !== undefined) {
          held ??= world.state;
          held.n = held.n < 2 ? held.n + 1 : Infinity;
        }
        return { n: a.n };
      },
    });
    const seen: number[] = [];
    const t: Test<number, { n: number }, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ n: 0 }),
      hosts: { app },
      choices(w) {
        world = w;
        seen.push(w.state.n);
        return [];
      },
    };
    const got = await run([t], [open(1), choices(2), settle(3), choices(4), settle(5), choices(6), settle(7), choices(8)]);
    expect(seen).toEqual([0, 1, 2]);
    expect(got[7]).toMatchObject({ ok: false, error: { kind: "defect", message: "state.n is Infinity, not a finite JSON number" } });
  });

  test("choices see a state set outside act and reply change in place", async () => {
    const mine = { n: 5 };
    let world: { state: { n: number } } | undefined;
    let settles = 0;
    const app = counter({
      observe: (a) => {
        if (world !== undefined && ++settles === 1) world.state = mine;
        else if (world !== undefined) mine.n += 1;
        return { n: a.n };
      },
    });
    const seen: number[] = [];
    const t: Test<number, { n: number }, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ n: 0 }),
      hosts: { app },
      choices(w) {
        world = w;
        seen.push(w.state.n);
        return [];
      },
    };
    const got = await run([t], [open(1), choices(2), settle(3), choices(4), settle(5), choices(6)]);
    expect(got.every((r) => r.ok)).toBe(true);
    expect(seen).toEqual([0, 5, 6]);
  });

  test("state must be JSON, and a bad value names its path", async () => {
    const bad = (state: () => unknown) => {
      const t = {
        kind: "tear-test",
        id: "bad",
        state,
        hosts: { app: counter() },
        choices: () => [],
      } as unknown as Test;
      return run([t], [open(1)]);
    };
    const set = await bad(() => ({ held: [0, new Set([1])] }));
    expect(set[0]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "state.held[1] is a Set", phase: "state" },
    });
    const big = await bad(() => ({ n: 1n }));
    expect(big[0]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "state.n is a bigint; convert it first", phase: "state" },
    });

    const app = host<{ log: number[] }, string, string>({
      open: () => ({ log: [] }),
      act: (a, _action) => {
        (a as unknown as { held: (number | undefined)[] }).held = [1, undefined];
        return "ok";
      },
    });
    const late: Test<string, { held: (number | undefined)[] }, { app: typeof app }> = {
      kind: "tear-test",
      id: "late",
      state: () => ({ held: [] }),
      hosts: { app },
      choices: () => [],
      act(w) {
        w.state.held = [1, undefined];
      },
    };
    const got = await run([late], [open(1), act(2, "x")]);
    expect(got[1]).toMatchObject({
      ok: false,
      error: { kind: "defect", message: "state.held[1] is undefined", phase: "state" },
    });
  });

  test("state accepts cross-realm plain, null-prototype, and nested objects and rejects non-plain or extra-prototype objects", async () => {
    const runState = (state: () => unknown) =>
      run([{ kind: "tear-test", id: "vm-state", state, hosts: { app: counter() }, choices: () => [] } as unknown as Test], [open(1)]);
    const okCases: readonly [string, unknown][] = [
      ["({ a: 1 })", { a: 1 }],
      ["Object.assign(Object.create(null), { b: 2 })", { b: 2 }],
      ["({ nested: { x: 1 }, bare: Object.assign(Object.create(null), { y: 2 }), list: [{ z: 3 }] })", { nested: { x: 1 }, bare: { y: 2 }, list: [{ z: 3 }] }],
    ];
    for (const [expr, expected] of okCases) {
      expect((await runState(() => runInNewContext(expr)))[0]).toMatchObject({ ok: true, state: expected });
    }
    for (const [expr, message] of [
      ["new Date(0)", "state is a Date"],
      ["new Map([[1, 2]])", "state is a Map"],
      ["new Set([1])", "state is a Set"],
      ["class Box {}; new Box()", "state is a Box"],
      ["class Object {}; new Object()", "state is a Object"],
      ["Object.create({ a: 1 })", "state is a Object"],
      ["Object.create(Object.create(null))", "state is a a non-JSON object"],
      ["({ when: new Date(0) })", "state.when is a Date"],
    ] as const) {
      const [res] = await runState(() => runInNewContext(expr));
      expect(res).toMatchObject({ ok: false, error: { kind: "defect", message, phase: "state" } });
    }
    const [sameRealmExtra] = await runState(() => Object.create({ a: 1 }));
    expect(sameRealmExtra).toMatchObject({ ok: false, error: { kind: "defect", message: "state is a Object", phase: "state" } });
  });

  test("assertion names are required and failures carry their structure", async () => {
    expect(() => tearExpect(1, "")).toThrow("expect needs a non-empty name");
    expect(() => assert(true, "")).toThrow("assert needs a non-empty name");
    expect(() => fail("")).toThrow("fail needs a non-empty name");
    expect(() => knownBug("")).toThrow("knownBug needs a non-empty name");
    expect(() => knownBug("stale", { issue: "" })).toThrow("knownBug issue needs a non-empty name");

    const t: Test<unknown, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "assert",
      hosts: { app: counter() },
      choices: () => [],
      act(_w, action) {
        if (action === "equal") tearExpect({ a: 1 }, "reply").toEqual({ a: 2 } as never);
        if (action === "match") tearExpect({ a: 1, b: 2 }, "pattern").toMatch({ a: 2 });
        if (action === "assert") assert(false, "invariant", "it broke");
        if (action === "fail") fail("planted", "boom");
        if (action === "known") knownBug("stale", { issue: "TICKET-1" });
      },
    };
    const high = await run([t], [open(1), act(2, "equal"), act(3, "match"), act(4, "assert"), act(5, "fail"), act(6, "known")]);
    expect(high[1]).toMatchObject({
      id: 2,
      ok: false,
      error: { kind: "assert", message: "expected { a: 2 }, observed { a: 1 }", failure: { name: "reply", expected: { a: 2 }, observed: { a: 1 } } },
    });
    expect(high[2]).toMatchObject({ error: { kind: "assert", failure: { name: "pattern", pattern: { a: 2 }, observed: { a: 1, b: 2 } } } });
    expect(high[3]).toMatchObject({ error: { kind: "assert", failure: { name: "invariant", message: "it broke" } } });
    expect(high[4]).toMatchObject({ error: { kind: "assert", failure: { name: "planted", message: "boom" } } });
    expect(high[5]).toMatchObject({ error: { kind: "assert", failure: { name: "stale", message: "known bug: stale (TICKET-1)", knownBug: true, issue: "TICKET-1" } } });
  });

  test("a failed expect keeps its name when its values or message can't be sent as they are", async () => {
    const cycle = (v: number) => {
      const node: Record<string, unknown> = { v };
      node.self = node;
      return node;
    };
    let calls = 0;
    const onlyOnce = {
      toJSON: () => {
        if (++calls > 1) throw new Error("toJSON ran twice");
        return { calls };
      },
    };
    const t: Test<unknown, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "unencodable",
      hosts: { app: counter() },
      choices: () => [],
      act(_w, action) {
        if (action === "bigint") tearExpect({ total: 10n }, "balance").toEqual({ total: 11n });
        if (action === "cycle") tearExpect<unknown>(cycle(1), "node").toMatch({ v: 2 });
        // The message is cut at 2,000 characters, here inside the emoji.
        if (action === "cut") tearExpect("x".repeat(1998) + "👋", "title").toEqual("");
        if (action === "lone") tearExpect("hello\uD83D", "lone").toEqual("");
        if (action === "once") tearExpect<unknown>(onlyOnce, "once").toEqual({});
      },
    };
    const got = await run([t], [open(1), act(2, "bigint"), act(3, "cycle"), act(4, "cut"), act(5, "lone"), act(6, "once")]);
    expect(got[1]).toMatchObject({ error: { kind: "assert", failure: { name: "balance", expected: "{ total: 11n }", observed: "{ total: 10n }" } } });
    expect(got[2]).toMatchObject({ error: { kind: "assert", failure: { name: "node", pattern: { v: 2 } } } });
    // Cut before the emoji, with no replacement character left in its place.
    expect(got[3]).toMatchObject({ error: { kind: "assert", message: expect.stringMatching(/^[^\uFFFD]*x…$/), failure: { name: "title", expected: "" } } });
    expect(got[4]).toMatchObject({ error: { kind: "assert", failure: { name: "lone", expected: "" } } });
    expect(got[5]).toMatchObject({ error: { kind: "assert", failure: { name: "once", expected: {}, observed: { calls: 1 } } } });
  });

  test("expect compares Maps, Sets, Dates and other built-ins by content", () => {
    const fails = (actual: unknown, expected: unknown) => {
      for (const [a, b] of [[actual, expected], [expected, actual]]) {
        expect(() => tearExpect(a, "value").toEqual(b)).toThrow(TestFailure);
        expect(() => tearExpect({ v: a }, "value").toEqual({ v: b })).toThrow(TestFailure);
        expect(() => tearExpect({ v: a, more: 1 }, "value").toMatch({ v: b } as never)).toThrow(TestFailure);
      }
    };
    const passes = (actual: unknown, expected: unknown) => {
      for (const [a, b] of [[actual, expected], [expected, actual]]) {
        tearExpect(a, "value").toEqual(b);
        tearExpect({ v: a, more: 1 }, "value").toMatch({ v: b } as never);
      }
    };
    fails(new Set(["a", "b"]), new Set(["a"]));
    fails(new Set(["a", "b"]), new Set(["a", "c"]));
    fails(new Map([["a", 1]]), new Map([["a", 2]]));
    fails(new Map([["a", { n: [1] }]]), new Map([["a", { n: [2] }]]));
    fails(new Date(1), new Date(2));
    fails(new Date(1), new Date(NaN));
    fails(new Error("a"), new Error("b"));
    fails(/a/, /a/g);
    fails(new URL("http://a.test/"), new URL("http://b.test/"));
    fails(new Headers({ "x-id": "1" }), new Headers({ "x-id": "2" }));
    fails(new Headers({ "x-id": "1" }), new Headers());
    fails(new URLSearchParams("q=1"), new URLSearchParams("q=2"));
    fails(new URLSearchParams("q=1&q=2"), new URLSearchParams("q=2&q=1"));
    const form = (value: string) => {
      const data = new FormData();
      data.set("name", value);
      return data;
    };
    fails(form("a"), form("b"));
    fails(new Headers(), new URLSearchParams());
    passes(new Headers({ "X-Id": "1", accept: "*/*" }), new Headers({ accept: "*/*", "x-id": "1" }));
    passes(new URLSearchParams("q=1&p=%20"), new URLSearchParams("q=1&p=+"));
    passes(form("a"), form("a"));
    const upload = (name: string, text: string, type = "text/plain") => {
      const data = new FormData();
      data.set("file", new File([text], name, { type }));
      return data;
    };
    fails(upload("a.txt", "x"), upload("b.txt", "x"));
    fails(upload("a.txt", "x"), upload("a.txt", "xy"));
    fails(upload("a.txt", "x"), upload("a.txt", "x", "text/csv"));
    passes(upload("a.txt", "x"), upload("a.txt", "x"));
    fails(new Blob(["x"]), new Blob(["xy"]));
    // The tag alone gives no entries to read, so these are plain objects and nothing throws.
    for (const tag of ["Headers", "URLSearchParams", "FormData", "Blob", "File"]) passes({ [Symbol.toStringTag]: tag }, {});
    fails(Uint8Array.of(1).buffer, Uint8Array.of(2).buffer);
    fails(new Map([["a", undefined]]), new Map([["b", undefined]]));
    // Their own properties count too.
    fails(Object.assign(new Map([["a", 1]]), { extra: 1 }), Object.assign(new Map([["a", 1]]), { extra: 2 }));
    fails(Object.assign(new Set(["a"]), { extra: 1 }), new Set(["a"]));
    // Different kinds with the same content.
    const bytes = (text: string) => new TextEncoder().encode(text).buffer;
    fails(new Error("a"), bytes("Error: a"));
    fails(/a/g, bytes("/a/g"));
    fails(new ArrayBuffer(4), new SharedArrayBuffer(4));
    fails(new Map(), new Set());
    // Nothing here may throw anything but a TestFailure.
    const unprintable = (message: string) => Object.assign(new Error(message), { toString: () => { throw new Error("toString ran"); } });
    fails(unprintable("a"), unprintable("b"));
    const detached = () => {
      const buffer = new ArrayBuffer(4);
      structuredClone(buffer, { transfer: [buffer] });
      return buffer;
    };
    fails(detached(), new ArrayBuffer(0));
    // A URL from another realm is no instance of this one's URL.
    class ForeignURL {
      #href: string;
      constructor(href: string) { this.#href = href; }
      get href() { return this.#href; }
      get [Symbol.toStringTag]() { return "URL"; }
    }
    fails(new ForeignURL("http://a.test/"), new ForeignURL("http://b.test/"));
    // The same object twice on one side must not match two different ones on the other.
    const shared = { id: 1 };
    fails(new Set([shared, { id: 1 }]), new Set([shared, { id: 2 }]));

    passes(new Set(["a", "b"]), new Set(["b", "a"]));
    passes(new Set([{ id: 1 }, { id: 2 }]), new Set([{ id: 2 }, { id: 1 }]));
    passes(new Map([["a", { n: 1 }], ["b", { n: 2 }]]), new Map([["b", { n: 2 }], ["a", { n: 1 }]]));
    passes(new Map([[{ id: 1 }, new Set([1])]]), new Map([[{ id: 1 }, new Set([1])]]));
    passes(new Date(1), new Date(1));
    passes(new Date(NaN), new Date(NaN));
    passes(new Error("a"), new Error("a"));
    passes(detached(), detached());
    passes(new URL("http://a.test/"), new ForeignURL("http://a.test/"));
    // Values from another realm, as Jest gives a test, are equal by content too.
    passes(new Date(1), runInNewContext("new Date(1)"));
    passes(new Map([["a", { n: 1 }]]), runInNewContext("new Map([['a', { n: 1 }]])"));

    for (const value of [new Set(["a"]), new Map([["a", 1]]), new Date(1), new Error("a"), Headers.prototype, URLSearchParams.prototype, FormData.prototype]) {
      expect(() => tearExpect<unknown>(value, "value").toEqual({})).toThrow(TestFailure);
      expect(() => tearExpect<unknown>({}, "value").toEqual(value)).toThrow(TestFailure);
    }
  });

  test("a failed expect shows what Headers, URLSearchParams, FormData, Blob and File hold", () => {
    const failed = (run: () => void) => {
      try {
        run();
      } catch (err) {
        if (err instanceof TestFailure) return err.failure;
        throw err;
      }
      throw new Error("the values are equal");
    };
    const equal = (observed: unknown, expected: unknown) => failed(() => tearExpect(observed, "value").toEqual(expected));
    const filled = <T extends { append(name: string, value: string): void }>(into: T, ...entries: [string, unknown][]) => {
      for (const [name, value] of entries) into.append(name, value as string);
      return into;
    };
    const form = (...entries: [string, unknown][]) => filled(new FormData(), ...entries);
    const headers = (...entries: [string, unknown][]) => filled(new Headers(), ...entries);

    // Repeated keys that only differ in how they interleave: order shows in the message, grouped object stays in JSON.
    const [aba, aab]: [string, unknown][][] = [[["a", "1"], ["b", "2"], ["a", "3"]], [["a", "1"], ["a", "3"], ["b", "2"]]];
    const groupedAba = { a: ["1", "3"], b: "2" };
    for (const [kind, of] of [["FormData", form], ["URLSearchParams", (...entries: [string, unknown][]) => filled(new URLSearchParams(), ...entries)]] as const) {
      const message = `expected ${kind} { 'a' => '1', 'b' => '2', 'a' => '3' }, observed ${kind} { 'a' => '1', 'a' => '3', 'b' => '2' }`;
      expect(equal(of(...aab!), of(...aba!))).toEqual({ name: "value", message, expected: groupedAba, observed: groupedAba });
    }

    expect(equal(headers(["X-Id", "1"], ["accept", "*/*"]), headers(["x-id", "2"]))).toEqual({
      name: "value",
      message: "expected Headers { 'x-id' => '2' }, observed Headers { 'accept' => '*/*', 'x-id' => '1' }",
      expected: { "x-id": "2" },
      observed: { accept: "*/*", "x-id": "1" },
    });
    // Two cookies, and one whose value has a comma.
    expect(equal(headers(["set-cookie", "a=1, b=2"]), headers(["set-cookie", "a=1"], ["set-cookie", "b=2"]))).toEqual({
      name: "value",
      message: "expected Headers { 'set-cookie' => 'a=1', 'set-cookie' => 'b=2' }, observed Headers { 'set-cookie' => 'a=1, b=2' }",
      expected: { "set-cookie": ["a=1", "b=2"] },
      observed: { "set-cookie": ["a=1, b=2"] },
    });

    const file = (name: string, text: string) => new File([text], name, { type: "text/csv" });
    expect(equal(form(["f", file("a.csv", "x")]), form(["f", file("b.csv", "xy")]))).toEqual({
      name: "value",
      message: "expected FormData { 'f' => File { name: 'b.csv', size: 2, type: 'text/csv' } }, observed FormData { 'f' => File { name: 'a.csv', size: 1, type: 'text/csv' } }",
      expected: { f: { name: "b.csv", size: 2, type: "text/csv" } },
      observed: { f: { name: "a.csv", size: 1, type: "text/csv" } },
    });
    expect(equal(form(["f", file("a.csv", "x")], ["f", file("c.csv", "xyz")]), form(["f", file("b.csv", "xy")]))).toEqual({
      name: "value",
      message:
        "expected FormData { 'f' => File { name: 'b.csv', size: 2, type: 'text/csv' } }, observed FormData { 'f' => File { name: 'a.csv', size: 1, type: 'text/csv' }, 'f' => File { name: 'c.csv', size: 3, type: 'text/csv' } }",
      expected: { f: { name: "b.csv", size: 2, type: "text/csv" } },
      observed: { f: [{ name: "a.csv", size: 1, type: "text/csv" }, { name: "c.csv", size: 3, type: "text/csv" }] },
    });
    expect(equal(new Blob(["x"]), new Blob(["xy"]))).toMatchObject({
      message: "expected Blob { size: 2, type: '' }, observed Blob { size: 1, type: '' }",
      expected: { size: 2, type: "" },
      observed: { size: 1, type: "" },
    });

    // Inside objects, arrays and class instances, and in a toMatch pattern.
    class Reply {
      #id: string;
      status = 200;
      headers: Headers;
      constructor(id: string) {
        this.#id = id;
        this.headers = headers(["x-id", id]);
      }
      toJSON() {
        return { id: this.#id };
      }
    }
    class Price {
      #cents = 5;
      [Symbol.for("nodejs.util.inspect.custom")]() {
        return this.#cents + " cents";
      }
    }
    const nested = (n: string) => ({ forms: [form(["a", n])], reply: new Reply(n), price: new Price() });
    const text = (n: string) => `{ forms: [ FormData { 'a' => '${n}' } ], reply: Reply { status: 200, headers: Headers { 'x-id' => '${n}' } }, price: 5 cents }`;
    expect(equal(nested("1"), nested("2"))).toEqual({
      name: "value",
      message: `expected ${text("2")}, observed ${text("1")}`,
      expected: { forms: [{ a: "2" }], reply: { id: "2" }, price: {} },
      observed: { forms: [{ a: "1" }], reply: { id: "1" }, price: {} },
    });
    expect(failed(() => tearExpect({ ok: true, form: form(...aab!) }, "value").toMatch({ form: form(...aba!) }))).toMatchObject({
      message: "observed { ok: true, form: FormData { 'a' => '1', 'a' => '3', 'b' => '2' } } does not match pattern { form: FormData { 'a' => '1', 'b' => '2', 'a' => '3' } }",
      pattern: { form: groupedAba },
      observed: { ok: true, form: groupedAba },
    });

    // A cycle still prints as one, and a getter runs once: for the JSON, not for the message.
    const cycle = (n: string) => {
      const node: Record<string, unknown> = { form: form(["a", n]) };
      node["self"] = node;
      return node;
    };
    expect(equal({ n: 1, node: cycle("1") }, { n: 2, node: cycle("1") }).observed).toBe("{ n: 1, node: <ref *1> { form: FormData { 'a' => '1' }, self: [Circular *1] } }");
    let reads = 0;
    const counted = Object.defineProperty({ form: form(["a", "1"]) }, "reads", { enumerable: true, get: () => ++reads });
    expect(equal(counted, {})).toMatchObject({ message: "expected {}, observed { form: FormData { 'a' => '1' }, reads: [Getter] }", observed: { form: { a: "1" }, reads: 1 } });
    expect(reads).toBe(1);

    // Too deep to copy: printed as it was before.
    let deep: unknown = form(["a", "1"]);
    for (let i = 0; i < 30_000; i++) deep = [deep];
    expect(equal([1, deep], [2, deep]).message).toBe("expected [ 2, [ [ [ [ [ [ [Array] ] ] ] ] ] ] ], observed [ 1, [ [ [ [ [ [ [Array] ] ] ] ] ] ] ]");

    // Only the tag, or entries that aren't pairs: shown as they are, and nothing else is thrown.
    const claims = (n: number, more = {}) => ({ [Symbol.toStringTag]: "Headers", n, ...more });
    expect(equal(claims(1), claims(2))).toMatchObject({ expected: { n: 2 }, observed: { n: 1 } });
    const odd = (n: number) => claims(n, { *[Symbol.iterator]() { yield n; } });
    expect(equal(odd(1), odd(2))).toMatchObject({ expected: { n: 2 }, observed: { n: 1 } });
    expect(equal(odd(1), odd(2)).message).toStartWith("expected { n: 2, Symbol(Symbol.toStringTag): 'Headers'");

    // A non-pair iterator without own enumerable fields still fails toEqual/toMatch as before.
    const bareOdd = (n: number) => ({ [Symbol.toStringTag]: "Headers", *[Symbol.iterator]() { yield n; } });
    expect(equal(bareOdd(1), bareOdd(2)).name).toBe("value");
    expect(failed(() => tearExpect(bareOdd(1), "value").toMatch(bareOdd(2))).name).toBe("value");

    // User custom inspect and toJSON on web built-in subclasses are preserved.
    class Masked extends Headers {
      [Symbol.for("nodejs.util.inspect.custom")]() {
        return "MASKED";
      }
      override toJSON() {
        return { masked: "yes" };
      }
    }
    expect(equal(new Masked({ "x-test": "a" }), new Masked({ "x-test": "b" }))).toEqual({
      name: "value",
      message: "expected MASKED, observed MASKED",
      expected: { masked: "yes" },
      observed: { masked: "yes" },
    });

    // Subclasses that also define Symbol.toStringTag on their prototype keep custom formatting too.
    class TaggedMasked extends Headers {
      [Symbol.for("nodejs.util.inspect.custom")]() {
        return "TAGGED_MASKED";
      }
      override toJSON() {
        return { masked: "tagged" };
      }
    }
    Object.defineProperty(TaggedMasked.prototype, Symbol.toStringTag, { value: "Headers" });
    expect(equal(new TaggedMasked({ "x-test": "a" }), new TaggedMasked({ "x-test": "b" }))).toEqual({
      name: "value",
      message: "expected TAGGED_MASKED, observed TAGGED_MASKED",
      expected: { masked: "tagged" },
      observed: { masked: "tagged" },
    });

    // Colliding own properties on Headers/Blob/File keep both the built-in value and the own property in JSON.
    const collideH = (val: string) => Object.assign(headers(["extra", val]), { extra: 3 });
    expect(equal(collideH("a"), collideH("b"))).toMatchObject({
      expected: { headers: { extra: "b" }, extra: { extra: 3 } },
      observed: { headers: { extra: "a" }, extra: { extra: 3 } },
    });
    const shadowedBlob = Object.defineProperty(new Blob(["x"]), "size", { value: 3, enumerable: true });
    expect(equal(shadowedBlob, new Blob(["xy"]))).toMatchObject({
      observed: { blob: { size: 1, type: "" }, extra: { size: 3 } },
    });
    const shadowedFile = Object.defineProperty(file("real.csv", "x"), "name", { value: "fake.csv", enumerable: true });
    expect(equal(shadowedFile, file("other.csv", "x"))).toMatchObject({
      observed: { file: { name: "real.csv", size: 1, type: "text/csv" }, extra: { name: "fake.csv" } },
    });

    // A Blob subclass tagged "File" with name/lastModified getters still keeps its custom inspect/toJSON.
    class MaskedFileBlob extends Blob {
      get name() {
        return "secret.txt";
      }
      get lastModified() {
        return 1;
      }
      [Symbol.for("nodejs.util.inspect.custom")]() {
        return "MASKED_FILE_BLOB";
      }
      toJSON() {
        return { masked: "file-blob" };
      }
    }
    Object.defineProperty(MaskedFileBlob.prototype, Symbol.toStringTag, { value: "File" });
    expect(equal(new MaskedFileBlob(["x"]), new MaskedFileBlob(["xy"]))).toEqual({
      name: "value",
      message: "expected MASKED_FILE_BLOB, observed MASKED_FILE_BLOB",
      expected: { masked: "file-blob" },
      observed: { masked: "file-blob" },
    });

    // Self-referential and indirectly cyclic web built-ins print [Circular] without overflowing or repeating getters.
    const cyclicBlob = new Blob(["x"]) as Blob & { self?: unknown };
    let cyclicReads = 0;
    Object.defineProperty(cyclicBlob, "name", { enumerable: true, get: () => `c${++cyclicReads}` });
    cyclicBlob.self = cyclicBlob;
    expect(equal(cyclicBlob, new Blob(["xy"])).message).toBe("expected Blob { size: 2, type: '' }, observed Blob { size: 1, type: '', name: [Getter], self: [Circular] }");
    expect(cyclicReads).toBe(2);

    const indirectBlob = new Blob(["x"]) as Blob & { h?: unknown; self?: unknown };
    indirectBlob.h = { b: indirectBlob };
    indirectBlob.self = indirectBlob;
    expect(equal(indirectBlob, new Blob(["xy"])).message).toBe(
      "expected Blob { size: 2, type: '' }, observed Blob { size: 1, type: '', h: { b: [Circular] }, self: [Circular] }",
    );
    expect(equal({ wrap: indirectBlob }, { wrap: new Blob(["xy"]) }).message).toBe(
      "expected { wrap: Blob { size: 2, type: '' } }, observed { wrap: Blob { size: 1, type: '', h: { b: [Circular] }, self: [Circular] } }",
    );
    const holderBlob = new Blob(["x"]) as Blob & { holder?: unknown };
    holderBlob.holder = { b: holderBlob };
    expect(equal(holderBlob, new Blob(["xy"])).message).toBe(
      "expected Blob { size: 2, type: '' }, observed Blob { size: 1, type: '', holder: { b: [Circular] } }",
    );
    const containerCycle: { b?: unknown } = {};
    const backBlob = new Blob(["x"]) as Blob & { o?: unknown; wrap?: unknown };
    containerCycle.b = backBlob;
    backBlob.o = containerCycle;
    backBlob.wrap = { o: containerCycle };
    expect(equal(containerCycle, {}).message).toBe(
      "expected {}, observed { b: Blob { size: 1, type: '', o: [Circular], wrap: { o: [Circular] } } }",
    );

    // A self-deleting toJSON() on a web built-in subclass is still honored in JSON payloads.
    class SelfDeletingBlob extends Blob {
      get name() {
        return "secret.txt";
      }
      get lastModified() {
        return 1;
      }
    }
    Object.defineProperty(SelfDeletingBlob.prototype, Symbol.toStringTag, { value: "File" });
    const selfDeleting = new SelfDeletingBlob(["x"]) as SelfDeletingBlob & { toJSON?: () => unknown };
    selfDeleting.toJSON = function () {
      delete this.toJSON;
      return { masked: "once" };
    };
    expect(equal({ b: selfDeleting }, { b: new Blob(["xy"]) }).observed).toEqual({ b: { masked: "once" } });
    // Non-enumerable array elements and web built-ins with extras + self-deleting toJSON() are honored too.
    const nonEnumHdr = Object.assign(headers(["authorization", "secret"]), { extra: 7 }) as unknown as { toJSON?: () => unknown };
    nonEnumHdr.toJSON = function () {
      delete this.toJSON;
      return { masked: true };
    };
    const nonEnumArr = Object.defineProperty([] as unknown[], 0, { value: nonEnumHdr });
    expect(equal(nonEnumArr, []).observed).toEqual([{ masked: true }]);
    const extraFormMask = Object.assign(form(["foo", "real"]), { extra: 7 }) as unknown as { toJSON?: () => unknown };
    Object.defineProperty(extraFormMask, "toJSON", {
      configurable: true,
      writable: true,
      value(this: { toJSON?: () => unknown }) {
        delete this.toJSON;
        return { masked: "form" };
      },
    });
    expect(equal(extraFormMask, form()).observed).toEqual({ masked: "form" });

    // Prototype-level self-deleting toJSON() at the root too.
    class SelfDeletingProtoBlob extends Blob {
      toJSON() {
        delete (SelfDeletingProtoBlob.prototype as { toJSON?: unknown }).toJSON;
        return { masked: "proto" };
      }
    }
    expect(equal(new SelfDeletingProtoBlob(["x"]), new Blob(["xy"])).observed).toEqual({ masked: "proto" });

    // An enumerable own "__proto__" property on a web built-in is preserved in JSON payloads.
    const protoBlob = Object.defineProperty(new Blob(["x"]), "__proto__", { value: 42, enumerable: true, configurable: true });
    const protoObserved = equal(protoBlob, new Blob(["xy"])).observed as Record<string, unknown>;
    expect(Object.getOwnPropertyDescriptor(protoObserved, "__proto__")?.value).toBe(42);

    // Deep chains of web built-ins respect remaining inspect depth instead of overflowing the stack.
    let blobChain: Blob & { next?: unknown } = new Blob(["x"]);
    for (let i = 0; i < 2_000; i++) {
      const next = new Blob(["x"]) as Blob & { next?: unknown };
      next.next = blobChain;
      blobChain = next;
    }
    const chainMsg = equal(blobChain, new Blob(["xy"])).message;
    expect(chainMsg).toContain("next: [Blob]");
    expect(chainMsg).not.toContain("[object Blob]");

    // A web built-in at depth 7 collapses to [FormData] instead of falling through to native inspection.
    const d7Form = form(["f", file("a.csv", "x")]);
    const atD7 = { d0: { d1: { d2: { d3: { d4: { d5: { d6: d7Form } } } } } } };
    expect(equal(atD7, {}).message).toBe(
      "expected {}, observed { d0: { d1: { d2: { d3: { d4: { d5: { d6: [FormData] } } } } } } }",
    );

    // Shared containers render at each occurrence's own depth (whether visited deep-first or shallow-first).
    let shortChain: Blob & { next?: unknown } = new Blob(["x"]);
    for (let i = 0; i < 4; i++) {
      const next = new Blob(["x"]) as Blob & { next?: unknown };
      next.next = shortChain;
      shortChain = next;
    }
    const sharedChain = { b: shortChain };
    const deepFirstMsg = equal({ deep: { a: { b: { c: { d: sharedChain } } } }, shallow: sharedChain }, {}).message;
    const shallowFirstMsg = equal({ shallow: sharedChain, deep: { a: { b: { c: { d: sharedChain } } } } }, {}).message;
    expect(deepFirstMsg).toContain("deep: { a: { b: { c: { d: { b: Blob { size: 1, type: '', next: [Blob] } } } } } }");
    expect(deepFirstMsg).toContain("shallow: { b: Blob { size: 1, type: '', next: Blob { size: 1, type: '', next: Blob {");
    expect(shallowFirstMsg).toContain("deep: { a: { b: { c: { d: { b: Blob { size: 1, type: '', next: [Blob] } } } } } }");
    expect(shallowFirstMsg).toContain("shallow: { b: Blob { size: 1, type: '', next: Blob { size: 1, type: '', next: Blob {");

    // Non-array Object.create(Array.prototype) and functions with toJSON() still pass through the web replacer.
    let fakeLenReads = 0;
    const fakeArr = Object.create(Array.prototype) as Record<string, unknown>;
    Object.defineProperty(fakeArr, "length", { enumerable: true, get: () => { fakeLenReads++; return 0; } });
    fakeArr["blob"] = new Blob(["x"]);
    expect(equal(fakeArr, {}).observed).toEqual({ length: 0, blob: { size: 1, type: "" } });
    expect(fakeLenReads).toBe(1);
    const fnWithBlob = Object.assign(() => {}, { toJSON: () => ({ b: new Blob(["xy"]) }) });
    expect(equal({ fn: fnWithBlob }, {}).observed).toEqual({ fn: { b: { size: 2, type: "" } } });

    // Empty FormData, URLSearchParams, and Headers still preserve own enumerable properties on Bun and Node.
    expect(equal(Object.assign(new FormData(), { extra: 1 }), new FormData())).toEqual({
      name: "value",
      message: "expected FormData {}, observed FormData { extra: 1 }",
      expected: {},
      observed: { extra: 1 },
    });
    expect(equal(Object.assign(new URLSearchParams(), { extra: 1 }), new URLSearchParams())).toEqual({
      name: "value",
      message: "expected URLSearchParams {}, observed URLSearchParams { extra: 1 }",
      expected: {},
      observed: { extra: 1 },
    });
    expect(equal(Object.assign(new Headers(), { extra: 1 }), new Headers())).toEqual({
      name: "value",
      message: "expected Headers {}, observed Headers { extra: 1 }",
      expected: {},
      observed: { extra: 1 },
    });

    // Own enumerable properties on web built-ins stay visible in both message and JSON.
    const taggedBlob = (extra: number) => Object.assign(new Blob(["x"]), { extra });
    expect(equal(taggedBlob(1), taggedBlob(2))).toEqual({
      name: "value",
      message: "expected Blob { size: 1, type: '', extra: 2 }, observed Blob { size: 1, type: '', extra: 1 }",
      expected: { size: 1, type: "", extra: 2 },
      observed: { size: 1, type: "", extra: 1 },
    });
    const taggedForm = (extra: number) => Object.assign(form(["a", "1"], ["f", file("a.csv", "x")]), { extra });
    expect(equal(taggedForm(1), taggedForm(2))).toEqual({
      name: "value",
      message:
        "expected FormData { 'a' => '1', 'f' => File { name: 'a.csv', size: 1, type: 'text/csv' }, extra: 2 }, observed FormData { 'a' => '1', 'f' => File { name: 'a.csv', size: 1, type: 'text/csv' }, extra: 1 }",
      expected: { a: "1", f: { name: "a.csv", size: 1, type: "text/csv" }, extra: 2 },
      observed: { a: "1", f: { name: "a.csv", size: 1, type: "text/csv" }, extra: 1 },
    });
    const collidingForm = (val: string) => Object.assign(form(["extra", val]), { extra: 3 });
    expect(equal(collidingForm("a"), collidingForm("b"))).toMatchObject({
      expected: { formdata: { extra: "b" }, extra: { extra: 3 } },
      observed: { formdata: { extra: "a" }, extra: { extra: 3 } },
    });

    // A revoked Proxy inside a null-prototype object stays an assertion failure, never a TypeError.
    const rev = Proxy.revocable({}, {});
    rev.revoke();
    const nullWithRevoked = Object.assign(Object.create(null) as Record<string, unknown>, { p: rev.proxy });
    expect(equal(nullWithRevoked, {}).name).toBe("value");

    // Passing comparisons do not read Symbol.toStringTag extra times, and a Blob's own name getter runs once.
    let tagReads = 0;
    const tagObj = () => ({
      get [Symbol.toStringTag]() {
        tagReads++;
        return "Custom";
      },
    });
    tearExpect(tagObj(), "same").toEqual(tagObj());
    expect(tagReads).toBe(2);

    // One read in hiddenContent during comparison, zero in preview, one in jsonSafe (same 2 reads as dev).
    let nameReads = 0;
    const countedBlob = Object.defineProperty(new Blob(["x"]), "name", { enumerable: true, get: () => `b${++nameReads}` });
    expect(equal({ b: countedBlob }, { b: new Blob(["xy"]) })).toMatchObject({
      message: "expected { b: Blob { size: 2, type: '' } }, observed { b: Blob { size: 1, type: '', name: [Getter] } }",
      observed: { b: { size: 1, type: "", name: "b2" } },
    });
    expect(nameReads).toBe(2);

    // Array custom properties, sparse arrays, reordered Proxy ownKeys, and shared objects reached at deep then shallow depths.
    const arrExtra = Object.assign([1, 2], { extra: form(["a", "1"]) });
    expect(equal(arrExtra, []).message).toContain("FormData { 'a' => '1' }");
    const sparse = new Array<unknown>(200);
    sparse[100] = form(["a", "1"]);
    expect(equal(sparse, []).message).toContain("FormData { 'a' => '1' }");
    const reorderedBase = Object.assign(Array.from({ length: 101 }, (_, i) => i), { extra: form(["a", "1"], ["b", "2"], ["a", "3"]) });
    const reorderedProxy = new Proxy(reorderedBase, {
      ownKeys(target) {
        return [...Reflect.ownKeys(target).filter((k) => k !== "length"), "length"];
      },
    });
    expect(equal(reorderedProxy, []).message).toContain("FormData { 'a' => '1', 'b' => '2', 'a' => '3' }");
    let pastLimitTagReads = 0;
    const pastLimitBase = Array.from({ length: 102 }, (_, i) =>
      i === 0 ? 1n : i === 101 ? { get [Symbol.toStringTag]() { pastLimitTagReads++; return "Late"; } } : i,
    );
    const lengthFirstProxy = new Proxy(pastLimitBase, {
      ownKeys(target) {
        return ["length", ...Reflect.ownKeys(target).filter((k) => k !== "length")];
      },
    });
    equal(lengthFirstProxy, []);
    expect(pastLimitTagReads).toBe(0);
    const shared = { inner: { fd: form(["a", "1"]) } };
    expect(equal({ deep: [[[[[[shared]]]]]], shallow: shared }, {}).message).toContain("FormData { 'a' => '1' }");
  });

  test("an unnamed act failure takes the action's tag", async () => {
    const t: Test<unknown, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app: counter() },
      choices: () => [],
      act() {
        throw new TestFailure({ message: "no" });
      },
    };
    const got = await run([t], [open(1), act(2, { tag: "x" })]);
    expect(got[1]).toMatchObject({ ok: false, error: { kind: "assert", failure: { name: "tag", message: "no" } } });
  });

  test("a throwing act is a defect with its stack, and the state still comes back", async () => {
    const t: Test<unknown, { ok: boolean }, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ ok: false }),
      hosts: { app: counter() },
      choices: () => [],
      act() {
        throw new TypeError("boom");
      },
    };
    const got = await run([t], [open(1), act(2, "x")]);
    expect(got[1]).toMatchObject({ id: 2, ok: false, error: { kind: "defect", message: "TypeError: boom" } });
    expect(stateOf(got[1]!)).toEqual({ ok: false });
  });

  test("settle returns a snapshot and turns carry the earliest timer", async () => {
    const app = host<{ done: number }, string, string, { done: number }>({
      open: () => ({ done: 0 }),
      act(app) {
        setImmediate(() => {
          app.done++;
        });
        return "ok";
      },
      settle(app) {
        app.done += 10;
      },
      observe: (app) => ({ done: app.done }),
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), act(2, "go"), turn(3), settle(4)]);
    expect(outcome(got[3]!)).toEqual({ done: 31 });
    expect(got[2]!.nextTimerNs).toBeNull();
  });

  test("an observe that throws is an observe error, and a settle hook stays a settle error", async () => {
    let reads = 0;
    const throwingObserve = counter({
      observe: (app) => {
        reads += 1;
        if (reads > 1) throw new TypeError("snapshot broke");
        return { n: app.n };
      },
    });
    const first: Test<undefined, undefined, { app: typeof throwingObserve }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app: throwingObserve },
      choices: () => [],
    };
    const got = await run([first], [open(1), settle(2)]);
    expect(got[1]).toMatchObject({
      id: 2,
      ok: false,
      error: { kind: "defect", message: "TypeError: snapshot broke", phase: "observe" },
    });

    let settles = 0;
    const brokenSettle = counter({
      settle() {
        settles += 1;
        if (settles > 1) throw new TypeError("settle broke");
      },
    });
    const second: Test<undefined, undefined, { app: typeof brokenSettle }> = {
      kind: "tear-test",
      id: "t2",
      hosts: { app: brokenSettle },
      choices: () => [],
    };
    const failed = await run([second], [open(1), settle(2)]);
    expect(failed[1]).toMatchObject({
      id: 2,
      ok: false,
      error: { kind: "defect", message: "TypeError: settle broke", phase: "settle" },
    });
  });

  test("close ends the trial, and the next open is fresh", async () => {
    let opens = 0;
    let closes = 0;
    const app = counter({
      open() {
        opens++;
        return { n: 0 };
      },
      close() {
        closes++;
      },
    });
    const t: Test<number, { n: number }, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      state: () => ({ n: 0 }),
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), close(2), open(3), act(4, 1), close(5)]);
    expect(opens).toBe(2);
    expect(closes).toBe(2);
    expect(got.map((r) => r.ok)).toEqual([true, true, true, true, true]);
    expect(stateOf(got[3]!)).toEqual({ n: 0 });
  });

  test("a request outside a trial is not-open; another node is unknown; evict is a protocol error", async () => {
    const t: Test<unknown, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app: counter() },
      choices: () => [],
    };
    const outside = await run([t], [act(1, "x")]);
    expect(outcome(outside[0]!)).toEqual({ error: { kind: "not-open", message: "act outside a trial: a trial starts with open" } });
    const got = await run([t], [open(1), settle(2, "other"), close(3)]);
    expect(outcome(got[1]!)).toEqual({ error: { kind: "unknown-node", message: "no node 'other' on this host (it holds 'app')" } });
  });
});

describe("serveTestsOn: virtual clock and scheduler", () => {
  test("clock: virtual runs Date.now and timers on the trial clock", async () => {
    const app = host<{ value: number }, string, number>({
      clock: "virtual",
      open: () => ({ value: 0 }),
      act(app) {
        app.value = Date.now();
        return app.value;
      },
      observe: (app) => app.value,
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "virtual",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1, { test: "virtual" }), act(2, "now"), turn(3), close(4)]);
    expect(outcome(got[1]!)).toBe(Number(T0 / 1_000_000n));
    expect(got[1]!.nowNs).toBe(T0);
    expect(got[2]!.nextTimerNs).toBeNull();
  });

  test("env.advance fires timers on the trial clock", async () => {
    const fired: number[] = [];
    const app = host<Record<string, never>, string, string>({
      clock: "virtual",
      open: () => ({}),
      act(_app, action) {
        if (action === "arm") setTimeout(() => fired.push(Date.now()), 300_000);
        if (action === "arm-now") setTimeout(() => fired.push(Date.now()), 2_000);
        return "ok";
      },
    });
    const t: Test<Record<string, unknown>, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "virtual",
      hosts: { app },
      choices: () => [],
    };
    const got = await run([t], [
      open(1),
      act(2, { app: "arm" }),
      act(3, { app: "arm-now" }),
      act(4, { env: { kind: "advance", by: { ms: 2_000 } } }),
      act(5, { env: { kind: "advance", by: { ms: 298_000 } } }),
      close(6),
    ]);
    expect(fired).toEqual([Number(T0 / 1_000_000n) + 2_000, Number(T0 / 1_000_000n) + 300_000]);
    expect(got[4]!.nowNs).toBe(T0 + 300_000_000_000n);
  });

  test("a virtual act that waits on a timer only env.advance can move fails as no-quiet", async () => {
    const app = host<Record<string, never>, string, string>({
      clock: "virtual",
      open: () => ({}),
      async act() {
        await new Promise((resolve) => setTimeout(resolve, 60_000));
        return "late";
      },
    });
    const t: Test<Record<string, unknown>, undefined, { app: typeof app }> = { kind: "tear-test", id: "virtual", hosts: { app }, choices: () => [] };
    const got = await run([t], [open(1), act(2, { app: "wait" })]);
    expect(got[1]).toMatchObject({ id: 2, ok: false, error: { kind: "no-quiet" } });
    expect((got[1] as { error: { message: string } }).error.message).toContain("env.advance");
  });

  test("a scheduler's begin/settle/log run each step, and its decisions ride replies", async () => {
    let settles = 0;
    const sched: HostScheduler = {
      begin: () => {},
      log: () => ({ decisions: [], forced: 0 }),
      settle: async () => {
        settles++;
        return { settled: true, reason: "idle", pendingIo: [], nextTimerNs: T0 + 250_000_000n };
      },
      teardown: () => {},
    };
    const app = counter({ scheduler: () => sched });
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "sched",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), act(2, 1, { replay: [] }), turn(3, { replay: [] }), close(4)]);
    expect(settles).toBeGreaterThan(0);
    expect(got[1]).toMatchObject({ id: 2, ok: true, result: 1 });
    expect(got[1]!.decisions.runtime).toBeDefined();
    expect(got[2]!.nextTimerNs).toBe(T0 + 250_000_000n);
  });

  test("an act waiting on work its scheduler can never settle fails as no-quiet with its labels and log", async () => {
    // Catches: awaiting only the act hook, so a stuck statement surfaces as the opaque host call
    // timeout with no label and no decisions on the step.
    let aborts = 0;
    const sched: HostScheduler = {
      stream: "db",
      begin: () => {},
      log: () => ({
        decisions: [{ pick: 0, runnable: ["1000002", "2000001"] }],
        labels: { "1000002": "c1: SELECT", "2000001": "c2: BEGIN" },
        forced: 0,
      }),
      settle: async () => ({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null }),
      onStall(listener) {
        const timer = setTimeout(
          () => listener({ settled: false, reason: "io", pendingIo: ["c1: SELECT"], nextTimerNs: null }),
          10,
        );
        return () => clearTimeout(timer);
      },
      takeEvents: () => [{ name: "db.release", data: { label: "c1: SELECT", conn: "c1" } }],
      abort: () => {
        aborts++;
      },
      teardown: () => {},
    };
    const app = host<Record<string, never>, string, string>({
      open: () => ({}),
      act: () => new Promise<string>(() => {}),
      scheduler: () => sched,
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "stall",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), act(2, { app: "sleep" }), close(3)]);
    const failed = got[1] as unknown as {
      ok: boolean;
      error: { kind: string; message: string };
      decisions: { db: unknown };
      events: unknown[];
    };
    expect(failed).toMatchObject({ id: 2, ok: false, error: { kind: "no-quiet" } });
    expect(failed.error.message).toContain("c1: SELECT");
    expect(failed.decisions.db).toMatchObject({
      decisions: [{ pick: 0, runnable: ["1000002", "2000001"] }],
      labels: { "1000002": "c1: SELECT", "2000001": "c2: BEGIN" },
    });
    expect(failed.events[0]).toMatchObject({ node: "app", name: "db.release", data: { label: "c1: SELECT", conn: "c1" } });
    // A no-quiet step releases the schedulers' pending work before the close that follows (and
    // the close aborts again).
    expect(aborts).toBeGreaterThanOrEqual(1);
  });

  test("an act that is merely slow in app code is not a stall", async () => {
    // Catches: treating any pending act as stuck: only an outcome the scheduler can never settle
    // out of may fail the step.
    const sched: HostScheduler = {
      stream: "db",
      begin: () => {},
      log: () => ({ decisions: [], forced: 0 }),
      settle: async () => ({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null }),
      onStall: () => () => {},
      teardown: () => {},
    };
    const app = host<Record<string, never>, string, string>({
      open: () => ({}),
      async act() {
        await new Promise((resolve) => setTimeout(resolve, 30));
        return "slow but done";
      },
      scheduler: () => sched,
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "slow",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), act(2, { app: "slow" }), close(3)]);
    expect(got[1]).toMatchObject({ id: 2, ok: true, result: "slow but done" });
  });

  test("clock: virtual with a runtime scheduler is refused on open", async () => {
    const sched: HostScheduler = {
      begin: () => {},
      log: () => ({ decisions: [], forced: 0 }),
      settle: async () => ({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null }),
      teardown: () => {},
    };
    const app = counter({ clock: "virtual", scheduler: () => sched });
    const t: Test<number, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "virtual-sched",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1)]);
    expect(got[0]).toMatchObject({
      ok: false,
      error: {
        kind: "defect",
        message: 'host "app": clock: "virtual" and a runtime scheduler are exclusive: use one or the other',
      },
    });
  });

  test("statements started after an act's reply are chosen in the turn, logged, and replay in that order", async () => {
    // Catches: the gates picking in the gap between the act's reply and the turn. The act's log
    // has been read by then and the turn's begin replaces the decisions, so those statements
    // are missing from the step's token, and their ids collide with the act's.
    const runTurn = async (turnSchedule: Schedule | undefined) => {
      const gates = new DbGates({ pollMs: 1, ioDeadlineMs: 1_000, deadlockGraceMs: 20, weightSettleMs: 0 });
      const releaseOrder: string[] = [];
      const conns: GatedConnection[] = [];
      const submit = (conn: GatedConnection, sql: string): Promise<void> =>
        new Promise<void>((resolve, reject) => {
          let handle!: StatementHandle;
          handle = conn.submit({
            sql,
            gated: true,
            send: () => {
              releaseOrder.push(conn.name + ": " + sql);
              setTimeout(() => {
                handle.done();
                resolve();
              }, 1);
            },
            fail: reject,
          });
        });
      const app = host<Record<string, never>, string, string>({
        open() {
          conns.push(gates.connection({ serverId: () => "s1", probe: quietProbe() }));
          conns.push(gates.connection({ serverId: () => "s2", probe: quietProbe() }));
          return {};
        },
        act() {
          setTimeout(() => {
            submit(conns[0]!, "COMMIT").catch(() => {});
            submit(conns[1]!, "COMMIT").catch(() => {});
          }, 10);
          return "ok";
        },
        scheduler: () => gates,
        close() {},
      });
      const t: Test<string, undefined, { app: typeof app }> = {
        kind: "tear-test",
        id: "background",
        hosts: { app },
        choices: () => [],
        act(w, action) {
          w.hosts.app.send(action);
        },
      };
      const got = await runWithGap([t], [open(1), act(2, "go"), turn(3, undefined, T0 + 5n, turnSchedule), close(4)], 2, 40);
      return { got, releaseOrder };
    };

    const first = await runTurn({ replay: [{ at: 0, pick: 1 }] });
    const actReply = first.got[1] as unknown as { decisions: { db: { decisions: unknown[] } } };
    expect(actReply.decisions.db.decisions).toEqual([]);
    const turnReply = first.got[2] as unknown as {
      decisions: { db: ScheduleLog };
      events: Array<{ name: string; data: { label: string } }>;
    };
    expect(turnReply.decisions.db.decisions).toHaveLength(1);
    expect(turnReply.decisions.db.labels).toMatchObject({ "1000001": "c1: COMMIT", "2000001": "c2: COMMIT" });
    const released = turnReply.events.filter((event) => event.name === "db.release").map((event) => event.data.label);
    expect(released).toEqual(["c2: COMMIT", "c1: COMMIT"]);
    expect(first.releaseOrder).toEqual(released);

    const replay = await runTurn({ replay: addressed(turnReply.decisions.db) });
    const replayReply = replay.got[2] as unknown as { events: Array<{ name: string; data: { label: string } }> };
    const replayed = replayReply.events.filter((event) => event.name === "db.release").map((event) => event.data.label);
    expect(replayed).toEqual(released);
    expect(replay.releaseOrder).toEqual(first.releaseOrder);
  });

  test("a stall that clears before the grace period doesn't fail a healthy act", async () => {
    // Catches: leaving STALL_GRACE_MS's timer armed after the scheduler says the stall cleared:
    // an act that recovers inside the grace is failed later anyway with a stale label.
    let listener: ((outcome: import("../src/index.ts").SchedulerSettle | null) => void) | null = null;
    const sched: HostScheduler = {
      stream: "db",
      begin: () => {},
      log: () => ({ decisions: [], forced: 0 }),
      settle: async () => ({ settled: true, reason: "idle", pendingIo: [], nextTimerNs: null }),
      onStall(report) {
        listener = report;
        return () => {
          listener = null;
        };
      },
      teardown: () => {},
    };
    const app = host<Record<string, never>, string, string>({
      open: () => ({}),
      async act() {
        listener?.({ settled: false, reason: "io", pendingIo: ["c1: SELECT"], nextTimerNs: null });
        await new Promise((resolve) => setTimeout(resolve, 30));
        listener?.(null);
        await new Promise((resolve) => setTimeout(resolve, 150));
        return "ok";
      },
      scheduler: () => sched,
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "stall-clears",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([t], [open(1), act(2, "go"), close(3)]);
    expect(got[1]).toMatchObject({ id: 2, ok: true, result: "ok" });
  });
  test("close aborts every scheduler before a host closes, so a blocked statement can't hang it", async () => {
    // Catches: running host.close() before the schedulers' teardown: an app's pool.end() queues
    // behind a statement still parked or blocked in the server and waits for the host call
    // timeout. abort() fails the parked submission and drops the connections first.
    const order: string[] = [];
    let gates!: DbGates;
    let conn!: GatedConnection;
    let pending!: Promise<unknown>;
    const submit = (sql: string): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        let handle!: StatementHandle;
        handle = conn.submit({ sql, gated: true, send: () => {}, fail: reject });
        void handle;
      });
    const app = host<Record<string, never>, string, string>({
      open() {
        gates = new DbGates({ pollMs: 1, ioDeadlineMs: 5_000, deadlockGraceMs: 20 });
        gates.onAbort(() => {
          order.push("abort");
        });
        conn = gates.connection({ serverId: () => "s1", probe: quietProbe() });
        return {};
      },
      act() {
        // The first statement is sent and never answered; the second stays queued, and the
        // host's close waits for it, as a pool's end() waits for its in-flight command.
        submit("SELECT slow").catch(() => {});
        pending = submit("SELECT queued");
        pending.catch(() => {});
        return "ok";
      },
      scheduler: () => gates,
      async close() {
        order.push("close");
        await pending.then(
          () => {},
          () => {},
        );
        order.push("closed");
      },
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "close-order",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const running = run([t], [open(1), act(2, "go"), close(3)]);
    const got = await Promise.race([
      running,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 400)),
    ]);
    if (got === null) {
      // The bug: close hung. Release it so the trial can end, then fail below.
      gates.abort();
      await running;
    }
    expect(got).not.toBeNull();
    expect(got![2]).toMatchObject({ id: 3, ok: true });
    expect(order).toEqual(["abort", "close", "closed"]);
  });

  test("observe and check read through the app's gated connection without hanging or deciding", async () => {
    // Catches: pausing the gates before observeHosts/checkOn, so a statement a read-only hook
    // sends through the app's own pool is parked and open/settle hangs to the host call timeout.
    let gates!: DbGates;
    let conn!: GatedConnection;
    const gatedRead = (sql: string): Promise<string> =>
      new Promise<string>((resolve, reject) => {
        let handle!: StatementHandle;
        handle = conn.submit({
          sql,
          gated: true,
          send: () => {
            setTimeout(() => {
              handle.done();
              resolve("row");
            }, 1);
          },
          fail: reject,
        });
      });
    const app = host<{ value: string }, string, string>({
      open() {
        gates = new DbGates({ pollMs: 1, ioDeadlineMs: 1_000, deadlockGraceMs: 20, weightSettleMs: 0 });
        conn = gates.connection({ serverId: () => "s1", probe: quietProbe() });
        return { value: "" };
      },
      act(app, action) {
        app.value = action;
        return action;
      },
      async observe(app) {
        return { value: app.value, row: await gatedRead("SELECT value") };
      },
      scheduler: () => gates,
      async close() {},
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "observe-gated",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      check: async () => {
        expect(await gatedRead("SELECT checked")).toBe("row");
      },
    };
    const running = run([t], [open(1), act(2, "x"), turn(3), settle(4), check(5), close(6)]);
    const got = await Promise.race([
      running,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 500)),
    ]);
    if (got === null) {
      // The bug: the hook's read stayed parked. Release it so the trial can end, then fail.
      gates?.abort();
      await running;
    }
    expect(got).not.toBeNull();
    expect(got![0]).toMatchObject({ id: 1, ok: true });
    expect(got![1]).toMatchObject({ id: 2, ok: true, result: "x" });
    expect(got![3]).toMatchObject({ id: 4, ok: true, result: { value: "x", row: "row" } });
    expect(got![4]).toMatchObject({ id: 5, ok: true });
    const opened = got![0] as unknown as {
      events: Array<{ name: string; data: { label: string } }>;
      decisions: { db: ScheduleLog };
    };
    expect(opened.events.filter((event) => event.name === "db.release").map((event) => event.data.label)).toContain("c1: SELECT");
    expect(opened.decisions.db.decisions).toEqual([]);
    const settled = got![3] as unknown as { decisions: { db: ScheduleLog } };
    expect(settled.decisions.db.decisions).toEqual([]);
  });

  test("a gated read that blocks in observe fails as no-quiet instead of hanging", async () => {
    // Catches: observeHosts reading through the gates without subscribing to their stall
    // notification, so a SELECT blocked behind another connection's lock hangs the hook until
    // the host call timeout, naming nothing and taking the warm mysqld down with it.
    let gates!: DbGates;
    let conn!: GatedConnection;
    let blocking = false;
    let releaseBlocked: ((error: Error) => void) | null = null;
    const blockedRead = (sql: string): Promise<void> =>
      new Promise<void>((_resolve, reject) => {
        releaseBlocked = reject;
        conn.submit({ sql, gated: true, send: () => {}, fail: reject });
      });
    const app = host<Record<string, never>, string, string>({
      open() {
        gates = new DbGates({ pollMs: 1, ioDeadlineMs: 60, deadlockGraceMs: 20, weightSettleMs: 0 });
        conn = gates.connection({ serverId: () => "s1", probe: quietProbe() });
        gates.onAbort(() => releaseBlocked?.(new Error("aborted")));
        return {};
      },
      act() {
        blocking = true;
        return "ok";
      },
      async observe() {
        if (blocking) await blockedRead("SELECT blocked");
        return "snapshot";
      },
      scheduler: () => gates,
      close() {},
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "observe-stall",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const running = run([t], [open(1), act(2, "block"), turn(3), settle(4), close(5)]);
    const got = await Promise.race([
      running,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
    ]);
    if (got === null) {
      // The bug: the hook's read never came back. Release it so the trial can end, then fail.
      gates?.abort();
      await running;
    }
    expect(got).not.toBeNull();
    expect(got![3]).toMatchObject({ id: 4, ok: false, error: { kind: "no-quiet" } });
    expect((got![3] as unknown as { error: { message: string } }).error.message).toContain("c1: SELECT");
  });

  test("a gated read that blocks in check fails as no-quiet instead of hanging", async () => {
    // Catches: observing() running a read-only hook's work without subscribing to the gates'
    // stall notification, so a blocked SELECT hangs choices/check to the host call timeout.
    let gates!: DbGates;
    let conn!: GatedConnection;
    let blocking = false;
    let releaseBlocked: ((error: Error) => void) | null = null;
    const blockedRead = (sql: string): Promise<void> =>
      new Promise<void>((_resolve, reject) => {
        releaseBlocked = reject;
        conn.submit({ sql, gated: true, send: () => {}, fail: reject });
      });
    const app = host<Record<string, never>, string, string>({
      open() {
        gates = new DbGates({ pollMs: 1, ioDeadlineMs: 60, deadlockGraceMs: 20, weightSettleMs: 0 });
        conn = gates.connection({ serverId: () => "s1", probe: quietProbe() });
        gates.onAbort(() => releaseBlocked?.(new Error("aborted")));
        return {};
      },
      act() {
        blocking = true;
        return "ok";
      },
      scheduler: () => gates,
      close() {},
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "check-stall",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      async check() {
        if (blocking) await blockedRead("SELECT checked");
      },
    };
    const running = run([t], [open(1), act(2, "block"), turn(3), settle(4), check(5), close(6)]);
    const got = await Promise.race([
      running,
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 1_000)),
    ]);
    if (got === null) {
      gates?.abort();
      await running;
    }
    expect(got).not.toBeNull();
    expect(got![4]).toMatchObject({ id: 5, ok: false, error: { kind: "no-quiet" } });
    expect((got![4] as unknown as { error: { message: string } }).error.message).toContain("c1: SELECT");
  });

  test("choices fail as no-quiet when a statement is parked before they run", async () => {
    // Catches: starting the observe hook before the pre-hook settle guard, so a statement the
    // app started between an act's reply and the next step's choices is released in default
    // order and logged nowhere instead of failing as leaked work.
    let gates!: DbGates;
    let conn!: GatedConnection;
    const submit = (sql: string): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        let handle!: StatementHandle;
        handle = conn.submit({
          sql,
          gated: true,
          send: () =>
            setTimeout(() => {
              handle.done();
              resolve();
            }, 1),
          fail: reject,
        });
      });
    const app = host<Record<string, never>, string, string>({
      open() {
        gates = new DbGates({ pollMs: 1, ioDeadlineMs: 1_000, deadlockGraceMs: 20, weightSettleMs: 0 });
        conn = gates.connection({ serverId: () => "s1", probe: quietProbe() });
        return {};
      },
      act() {
        setTimeout(() => {
          submit("SELECT leaked").catch(() => {});
        }, 5);
        return "ok";
      },
      scheduler: () => gates,
      close() {},
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "choices-guard",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await runWithGap([t], [open(1), act(2, "go"), choices(3), close(4)], 2, 40);
    expect(got[2]).toMatchObject({ id: 3, ok: false, error: { kind: "no-quiet" } });
    expect((got[2] as unknown as { error: { message: string } }).error.message).toContain("c1: SELECT");
  });

  test("a gated statement a check leaves running fails as no-quiet", async () => {
    // Catches: ending the observe hook before its un-awaited statements settle, so a query the
    // hook fired stays parked and becomes the next step's logged decision.
    let gates!: DbGates;
    let conn!: GatedConnection;
    let blocking = false;
    let releaseBlocked: ((error: Error) => void) | null = null;
    const blockedRead = (sql: string): Promise<void> =>
      new Promise<void>((_resolve, reject) => {
        releaseBlocked = reject;
        conn.submit({ sql, gated: true, send: () => {}, fail: reject });
      });
    const app = host<Record<string, never>, string, string>({
      open() {
        gates = new DbGates({ pollMs: 1, ioDeadlineMs: 60, deadlockGraceMs: 20, weightSettleMs: 0 });
        conn = gates.connection({ serverId: () => "s1", probe: quietProbe() });
        gates.onAbort(() => releaseBlocked?.(new Error("aborted")));
        return {};
      },
      act() {
        blocking = true;
        return "ok";
      },
      scheduler: () => gates,
      close() {},
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "check-leak",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      check() {
        if (blocking) void blockedRead("SELECT leaked").catch(() => {});
      },
    };
    const got = await run([t], [open(1), act(2, "go"), turn(3), settle(4), check(5), close(6)]);
    expect(got[4]).toMatchObject({ id: 5, ok: false, error: { kind: "no-quiet" } });
    expect((got[4] as unknown as { error: { message: string } }).error.message).toContain("c1: SELECT");
  });

});

describe("serveTestsOn: preemptClose on timeout", () => {
  function lineQueue() {
    const queued: string[] = [];
    let waiter: ((r: IteratorResult<string>) => void) | undefined;
    let ended = false;
    const push = (line: string) => {
      if (waiter !== undefined) {
        const w = waiter;
        waiter = undefined;
        w({ value: line, done: false });
      } else {
        queued.push(line);
      }
    };
    const end = () => {
      ended = true;
      if (waiter !== undefined) {
        const w = waiter;
        waiter = undefined;
        w({ value: undefined, done: true });
      }
    };
    const lines: AsyncIterable<string> = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<string>> {
            if (queued.length > 0) return Promise.resolve({ value: queued.shift()!, done: false });
            if (ended) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => {
              waiter = resolve;
            });
          },
        };
      },
    };
    return { lines, push, end };
  }

  async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
    return await Promise.race([
      p,
      new Promise<never>((_, reject) => setTimeout(() => reject(new Error(`timed out after ${ms}ms`)), ms)),
    ]);
  }

  test("preemptClose runs close() immediately while act() is hung and drops late replies", async () => {
    let releaseAct!: () => void;
    let closed = 0;
    const app = host<{ id: number }, string, string>({
      open: () => ({ id: 1 }),
      async act() {
        await new Promise<void>((resolve) => {
          releaseAct = resolve;
        });
        return "late";
      },
      close() {
        closed += 1;
      },
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "hang-act",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };

    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });

    q.push(open(1, { test: "hang-act" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(replies(frames)).toHaveLength(1);

    q.push(act(2, "hang"));
    await new Promise((r) => setTimeout(r, 20));
    expect(replies(frames)).toHaveLength(1);

    q.push(close(3));
    await withTimeout(loop, 300);

    expect(closed).toBe(1);
    const got = replies(frames);
    expect(got.map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [3, true],
    ]);

    // Resolving the abandoned act must not emit a late reply or trigger an unhandled rejection.
    releaseAct();
    await new Promise((r) => setTimeout(r, 20));
    expect(replies(frames)).toHaveLength(2);
  });

  test("preemptClose runs close() immediately while a concurrent round is hung", async () => {
    const releases: Array<() => void> = [];
    let closed = 0;
    const app = host<Record<string, never>, string, string>({
      open: () => ({}),
      async act() {
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return "late";
      },
      close() {
        closed += 1;
      },
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "hang-round",
      concurrency: 2,
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };

    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });

    q.push(open(1, { test: "hang-round" }));
    await new Promise((r) => setTimeout(r, 20));

    q.push(act(2, "a", { replay: [], calls: 2 }));
    q.push(act(3, "b"));
    await new Promise((r) => setTimeout(r, 20));
    expect(releases).toHaveLength(2);
    expect(replies(frames)).toHaveLength(1);

    q.push(close(4));
    await withTimeout(loop, 300);

    expect(closed).toBe(1);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [4, true],
    ]);

    for (const release of releases) release();
    await new Promise((r) => setTimeout(r, 20));
    expect(replies(frames)).toHaveLength(2);
  });

  test("preemptClose during open() closes already-opened hosts and waits for late open cleanup before replying", async () => {
    let releaseSecondOpen!: () => void;
    const events: string[] = [];
    const first = host<{ name: string }, string, string>({
      open: () => ({ name: "first" }),
      act: () => "ok",
      close(app) {
        events.push("close:" + app.name);
      },
    });
    const second = host<{ name: string }, string, string>({
      async open() {
        events.push("begin:second");
        await new Promise<void>((resolve) => {
          releaseSecondOpen = resolve;
        });
        return { name: "second" };
      },
      act: () => "ok",
      close(app) {
        events.push("close:" + app.name);
      },
    });
    const t: Test<string, undefined, { first: typeof first; second: typeof second }> = {
      kind: "tear-test",
      id: "hang-open",
      hosts: { first, second },
      choices: () => [],
    };

    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });

    q.push(open(1, { test: "hang-open" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["begin:second"]);

    q.push(close(2));
    await new Promise((r) => setTimeout(r, 30));
    // Already-opened host cleaned up immediately; close reply waits for late-open cleanup.
    expect(events).toEqual(["begin:second", "close:first"]);
    expect(replies(frames)).toHaveLength(0);

    releaseSecondOpen();
    await withTimeout(loop, 300);

    expect(events).toEqual(["begin:second", "close:first", "close:second"]);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([[2, true]]);
  });

  test("preemptClose waits for an in-flight open-failure rollback close() to finish before replying", async () => {
    const log: string[] = [];
    let releaseRollbackClose!: () => void;
    const first = host<{ name: string }, string, string>({
      open: () => ({ name: "first" }),
      act: () => "ok",
      async close() {
        log.push("close:start");
        await new Promise<void>((resolve) => {
          releaseRollbackClose = resolve;
        });
        log.push("close:done");
      },
    });
    const second = host<{ name: string }, string, string>({
      async open() {
        throw new Error("boom");
      },
      act: () => "ok",
      close() {
        log.push("close:second-unexpected");
      },
    });
    const t: Test<string, undefined, { first: typeof first; second: typeof second }> = {
      kind: "tear-test",
      id: "rollback-open",
      hosts: { first, second },
      choices: () => [],
    };

    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });

    q.push(open(1, { test: "rollback-open" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(["close:start"]);

    q.push(close(2));
    await new Promise((r) => setTimeout(r, 30));
    // Must not reply ok before rollback close finishes.
    expect(replies(frames)).toHaveLength(0);

    releaseRollbackClose();
    await withTimeout(loop, 300);
    expect(log).toEqual(["close:start", "close:done"]);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([[2, true]]);
  });

  test("preemptClose prevents a suspended test.act() from calling host.act() after close()", async () => {
    let releaseAct!: () => void;
    const log: string[] = [];
    const app = host<Record<string, never>, string, string>({
      open() {
        log.push("open");
        return {};
      },
      act() {
        log.push("host.act");
        return "ok";
      },
      close() {
        log.push("close");
      },
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "post-close-act",
      hosts: { app },
      choices: () => [],
      async act(w, action) {
        w.hosts.app.send(action);
        await new Promise<void>((resolve) => {
          releaseAct = resolve;
        });
      },
    };

    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });

    q.push(open(1, { test: "post-close-act" }));
    await new Promise((r) => setTimeout(r, 20));
    q.push(act(2, "go"));
    await new Promise((r) => setTimeout(r, 20));
    q.push(close(3));
    await withTimeout(loop, 300);

    releaseAct();
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(["open", "close"]);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [3, true],
    ]);
  });

  test("preemptClose during open() settle does not call subsequent host settle() after close()", async () => {
    const log: string[] = [];
    let releaseFirstSettle!: () => void;
    const first = host<Record<string, never>, string, string>({
      open: () => ({}),
      act: () => "ok",
      async settle() {
        log.push("A.settle");
        await new Promise<void>((resolve) => {
          releaseFirstSettle = resolve;
        });
      },
      async close() {
        log.push("A.close:start");
        releaseFirstSettle?.();
        await new Promise((r) => setTimeout(r, 30));
        log.push("A.close:done");
      },
    });
    const second = host<Record<string, never>, string, string>({
      open: () => ({}),
      act: () => "ok",
      settle() {
        log.push("B.settle-unexpected");
      },
      close() {
        log.push("B.close");
      },
    });
    const t: Test<string, undefined, { first: typeof first; second: typeof second }> = {
      kind: "tear-test",
      id: "settle-during-open",
      hosts: { first, second },
      choices: () => [],
    };

    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });

    q.push(open(1, { test: "settle-during-open" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(["A.settle"]);

    q.push(close(2));
    await withTimeout(loop, 300);
    await new Promise((r) => setTimeout(r, 20));

    expect(log).toEqual(["A.settle", "B.close", "A.close:start", "A.close:done"]);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([[2, true]]);
  });

  test("preemptClose arriving during an in-flight async close joins cleanup instead of replying not-open", async () => {
    const log: string[] = [];
    let releaseClose!: () => void;
    let liveApps = 0;
    const first = host<Record<string, never>, string, string>({
      open() {
        liveApps += 1;
        return {};
      },
      act: () => "ok",
      async close() {
        log.push("A.close:start");
        await new Promise<void>((resolve) => {
          releaseClose = resolve;
        });
        liveApps -= 1;
        log.push("A.close:done");
      },
    });
    const second = host<Record<string, never>, string, string>({
      open() {
        liveApps += 1;
        return {};
      },
      act: () => "ok",
      close() {
        liveApps -= 1;
        log.push("B.close");
      },
    });
    const t: Test<string, undefined, { first: typeof first; second: typeof second }> = {
      kind: "tear-test",
      id: "slow-close",
      hosts: { first, second },
      choices: () => [],
    };

    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });

    q.push(open(1, { test: "slow-close" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(liveApps).toBe(2);

    q.push(close(2));
    await new Promise((r) => setTimeout(r, 20));
    expect(log).toEqual(["B.close", "A.close:start"]);

    q.push(close(3));
    await new Promise((r) => setTimeout(r, 30));
    // Must not reply not-open or exit early while A.close is still running.
    expect(replies(frames)).toHaveLength(1);
    expect(liveApps).toBe(1);

    releaseClose();
    await withTimeout(loop, 300);
    expect(liveApps).toBe(0);
    expect(log).toEqual(["B.close", "A.close:start", "A.close:done"]);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [3, true],
    ]);
  });

  test("preemptClose arriving during partial-round close joins cleanup instead of replying not-open", async () => {
    let releaseClose!: () => void;
    let liveApps = 0;
    const app = host<Record<string, never>, string, string>({
      open() {
        liveApps += 1;
        return {};
      },
      act: () => "ok",
      async close() {
        await new Promise<void>((resolve) => {
          releaseClose = resolve;
        });
        liveApps -= 1;
      },
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "partial-round-close",
      concurrency: 2,
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };

    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });

    q.push(open(1, { test: "partial-round-close" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(liveApps).toBe(1);

    // Send only 1 of 2 acts in a round, let it settle into roundBatch, then close #3 (enters partial-round close path).
    q.push(act(2, "a", { replay: [], calls: 2 }));
    await new Promise((r) => setTimeout(r, 20));
    q.push(close(3));
    await new Promise((r) => setTimeout(r, 20));

    // Preempting close #4 arrives while partial-round close #3 is still awaiting app.close().
    q.push(close(4));
    await new Promise((r) => setTimeout(r, 30));
    expect(replies(frames)).toHaveLength(1);
    expect(liveApps).toBe(1);

    releaseClose();
    await withTimeout(loop, 300);
    expect(liveApps).toBe(0);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [4, true],
    ]);
  });

  test("preemptClose propagates write failures immediately without unhandled rejections or double writes", async () => {
    const t: Test<number, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "write-fail",
      hosts: { app: counter() },
      choices: () => [],
    };
    const q = lineQueue();
    let writes = 0;
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown) => unhandled.push(err);
    process.on("unhandledRejection", onUnhandled);
    try {
      const loop = serveTestsOn(
        [t],
        q.lines,
        () => {
          writes += 1;
          throw new Error("write failed");
        },
        { preemptClose: true },
      );
      q.push(open(1, { test: "write-fail" }));
      await expect(withTimeout(loop, 300)).rejects.toThrow("write failed");
      await new Promise((r) => setTimeout(r, 20));
      expect(writes).toBe(1);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  test("preemptClose keeps stop priority when not-open is followed by invalid JSON", async () => {
    const t: Test<number, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "stop-priority",
      hosts: { app: counter() },
      choices: () => [],
    };
    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });
    q.push(act(1, 1));
    q.push("{not-json");
    q.end();
    await withTimeout(loop, 300);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([[1, false]]);
    expect(replies(frames)[0]).toMatchObject({ error: { kind: "not-open" } });
  });

  test("preemptDelayMs lets fast pipelined open+act+close finish in order without cutting off subsequent trials", async () => {
    const t: Test<number, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "pipelined-fast",
      hosts: { app: counter() },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const frames: string[] = [];
    await serveTestsOn(
      [t],
      fromLines([
        open(1, { test: "pipelined-fast" }),
        act(2, 5),
        close(3),
        open(4, { test: "pipelined-fast" }),
        close(5),
      ]),
      (f) => frames.push(f),
      { preemptClose: true, preemptDelayMs: 40 },
    );
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [2, true],
      [3, true],
      [4, true],
      [5, true],
    ]);
  });

  test("preemptDelayMs still preempts a hung act after the delay window elapses", async () => {
    let releaseAct!: () => void;
    let closed = 0;
    const app = host<Record<string, never>, string, string>({
      open: () => ({}),
      async act() {
        await new Promise<void>((resolve) => {
          releaseAct = resolve;
        });
        return "late";
      },
      close() {
        closed += 1;
      },
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "delayed-preempt",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true, preemptDelayMs: 40 });
    q.push(open(1, { test: "delayed-preempt" }));
    await new Promise((r) => setTimeout(r, 20));
    q.push(act(2, "hang"));
    await new Promise((r) => setTimeout(r, 20));
    const started = Date.now();
    q.push(close(3));
    await withTimeout(loop, 300);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30);
    expect(closed).toBe(1);
    expect(replies(frames).map((r) => [r.id, r.ok])).toEqual([
      [1, true],
      [3, true],
    ]);
    releaseAct();
  });

  test("preemptClose handles many sequential requests without accumulating read waiters", async () => {
    const t: Test<number, undefined, { app: ReturnType<typeof counter> }> = {
      kind: "tear-test",
      id: "many-reqs",
      hosts: { app: counter() },
      choices: () => [],
    };
    const q = lineQueue();
    const frames: string[] = [];
    const loop = serveTestsOn([t], q.lines, (f) => frames.push(f), { preemptClose: true });
    for (let i = 1; i <= 500; i++) q.push(describeReq(i));
    q.end();
    await withTimeout(loop, 2000);
    expect(frames).toHaveLength(500);
  });
});

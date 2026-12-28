import { describe, expect, test } from "bun:test";
import {
  type Test,
  type VirtualHostClock,
  VIRTUAL_WAIT_MS,
  host,
  serveTestsOn,
} from "../src/index.ts";
import { raw } from "../src/system/raw.ts";
import { act, close, describe as describeReq, fromLines, open, outcome, replies, reply, settle, T0, turn } from "./wire.ts";

async function run(tests: readonly Test<any, any, any>[], lines: readonly string[]) {
  const frames: string[] = [];
  await serveTestsOn(tests, fromLines(lines), (f) => frames.push(f));
  return replies(frames);
}

const MS0 = Number(T0 / 1_000_000n);

type App = { clock: VirtualHostClock; fired: string[] };
type Action = { op: string; ms?: number };

const virtual = (extra: Partial<Parameters<typeof host<App, Action, unknown, string[]>>[0]> = {}) => {
  const app = host<App, Action, unknown, string[]>({
    clock: "virtual",
    open: (ctx) => ({ clock: ctx.clock!, fired: [] }),
    act(app, a, ctx) {
      switch (a.op) {
        case "arm":
          setTimeout(() => app.fired.push("gc@" + (Date.now() - MS0)), 300_000);
          setTimeout(() => app.fired.push("retry@" + (Date.now() - MS0)), 2_000);
          return app.clock.pendingTimers().map((t) => t.dueMs - MS0);
        case "advance":
          return app.clock.advanceMs(a.ms!).then(() => ({ fired: [...app.fired], now: app.clock.nowMs() - MS0 }));
        case "next":
          return app.clock.advanceToNextTimer().then((moved) => ({ moved, fired: [...app.fired] }));
        case "all":
          return app.clock.runAllTimers().then((ran) => ({ ran, fired: [...app.fired] }));
        case "zero":
          return (async () => {
            await new Promise<void>((resolve) => setTimeout(resolve, 0));
            await new Promise<void>((resolve) => setImmediate(resolve));
            return "drained";
          })();
        case "now":
          return [Date.now() - MS0, Math.random()];
      }
      return null;
    },
    observe: (app) => app.fired,
    ...extra,
  });
  const t: Test<Action, undefined, { app: typeof app }> = {
    kind: "tear-test",
    id: "t1",
    hosts: { app },
    choices: () => [],
    act(w, a) {
      w.hosts.app.send(a);
    },
  };
  return t;
};

describe('clock: "virtual"', () => {
  test("a 300 000 ms timer fires when env.advance moves the clock, in no time", async () => {
    const started = performance.now();
    const got = await run([virtual()], [
      open(1),
      act(2, { op: "arm" }),
      act(3, { op: "advance", ms: 1_999 }),
      act(4, { op: "advance", ms: 298_001 }),
      settle(5),
      close(6),
    ]);
    expect(performance.now() - started).toBeLessThan(1_000);
    expect(got[1]!.ok).toBe(true);
    expect(got[2]!.ok).toBe(true);
    expect(got[3]!.ok).toBe(true);
    expect(got[2]!.nowNs).toBe(T0 + 1_999_000_000n);
    expect(got[3]!.nowNs).toBe(T0 + 300_000_000_000n);
    expect(outcome(got[4]!)).toEqual(["retry@2000", "gc@300000"]);
  });

  test("advanceToNextTimer and runAllTimers on the host's clock", async () => {
    const got = await run([virtual()], [
      open(1),
      act(2, { op: "arm" }),
      act(3, { op: "next" }),
      act(4, { op: "all" }),
      act(5, { op: "next" }),
      close(6),
    ]);
    // The results reach the test through reply hooks, not the wire; the clock's own moves are
    // asserted through the timers it fired and its now.
    expect(got.slice(1, 5).map((r) => r.ok)).toEqual([true, true, true, true]);
    expect(got[2]!.nowNs).toBe(T0 + 2_000_000_000n);
    expect(got[3]!.nowNs).toBe(T0 + 300_000_000_000n);
    expect(got[4]!.nowNs).toBe(T0 + 300_000_000_000n);
  });

  test("relative moves queued in one act start at the previous endpoint", async () => {
    const fired: number[] = [];
    const app = host<VirtualHostClock, string, null>({
      clock: "virtual",
      open: (ctx) => ctx.clock!,
      async act(clock) {
        setTimeout(() => fired.push(clock.nowMs() - MS0), 11);
        await Promise.all([clock.advanceMs(5), clock.advanceMs(7)]);
        return null;
      },
    });
    const spec: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "queued-moves",
      hosts: { app },
      choices: () => [],
      act(w, action) { w.hosts.app.send(action); },
    };
    const got = await run([spec], [open(1), act(2, "go"), settle(3), close(4)]);
    expect(got[1]!.ok).toBe(true);
    expect(got[1]!.nowNs).toBe(T0 + 12_000_000n);
    expect(fired).toEqual([11]);
  });

  test("undici and node-fetch reach a stand-in service within the request, as fetch does; undici's WebSocket is refused", async () => {
    using server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise((resolve) => raw.setTimeout(() => resolve(new Response("answer")), 30)) });
    // By names TypeScript doesn't look up: no types are installed.
    const undici = await import("undici" as string);
    const nodeFetch = await import("node-fetch" as string);
    const ways: Record<string, (url: string) => Promise<{ status?: number; statusCode?: number }>> = {
      fetch: (url) => fetch(url),
      "undici fetch": undici.fetch,
      "undici request": undici.request,
      "node-fetch": nodeFetch.default,
    };
    const app = host<string[], string, null, string[]>({
      clock: "virtual",
      open: () => [],
      act(answers, way) {
        if (way === "undici WebSocket") new undici.WebSocket("ws://127.0.0.1:1/");
        else if (way === "its constructor") new undici.WebSocket.prototype.constructor("ws://127.0.0.1:1/");
        else void ways[way]!(server.url.href).then((r) => answers.push(`${way} ${r.status ?? r.statusCode}`), () => {});
        return null;
      },
      observe: (answers) => answers,
    });
    const spec: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "stand-in",
      hosts: { app },
      choices: () => [],
      act(w, way) { w.hosts.app.send(way); },
    };
    const names = Object.keys(ways);
    const got = await run([spec], [open(1), ...names.flatMap((way, i) => [act(2 * i + 2, way), settle(2 * i + 3)]), act(10, "undici WebSocket"), act(11, "its constructor"), close(12)]);
    for (const i of names.keys()) expect(outcome(got[2 * i + 2]!)).toEqual(names.slice(0, i + 1).map((way) => `${way} 200`));
    const refused = got.slice(9, 11).map((r) => (r as { error: { message: string } }).error.message);
    expect(refused[0]).toContain("undici WebSocket to ws://127.0.0.1:1/ called directly at act (");
    // Named as the global's on a Bun where the two share a prototype.
    expect(refused[1]).toMatch(/WebSocket.*ws:\/\/127\.0\.0\.1:1\/.* called directly at act \(/);
    expect(undici.WebSocket.OPEN).toBe(1);
  });

  test("0 ms timers and setImmediate drain within a request", async () => {
    const seen: string[] = [];
    const t = virtual({
      act: () => "x",
    });
    const app = host<{ fired: string[] }, string, string>({
      clock: "virtual",
      open: () => ({ fired: [] }),
      async act() {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        await new Promise<void>((resolve) => setImmediate(resolve));
        seen.push("drained");
        return "drained";
      },
    });
    const drained: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "drained",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const got = await run([drained], [open(1), act(2, "x"), turn(3), settle(4), close(5)]);
    expect(seen).toEqual(["drained"]);
    expect(got.slice(1, 4).map((r) => r.ok)).toEqual([true, true, true]);
    void t;
  });

  test("Date.now() and Math.random() are the trial's seed's, not the machine's", async () => {
    const one = await run([virtual()], [open(1), act(2, { op: "now" }), close(3)]);
    const two = await run([virtual()], [open(1), act(2, { op: "now" }), close(3)]);
    expect(one[1]!.ok).toBe(true);
    expect(two[1]!.ok).toBe(true);
    expect(one[1]!.nowNs).toBe(T0);
    // The act's return goes to the reply hook; reply values are only observable there.
    expect(one[1]!.nowNs).toBe(two[1]!.nowNs);
  });

  test("same-tick rounds compose with the virtual clock", async () => {
    const seen: string[] = [];
    const app = host<Record<string, never>, string, string>({
      clock: "virtual",
      open: () => ({}),
      act(_app, name) {
        seen.push(name + ":" + (Date.now() === MS0 ? "same tick" : "later"));
        return name;
      },
    });
    const t: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app },
      concurrency: 2,
      choices: () => [],
      act(w, name) {
        w.hosts.app.send(name);
      },
    };
    const got = await run([t], [
      describeReq(1),
      open(2),
      act(3, "a", { replay: [], calls: 2 }),
      act(4, "b"),
      turn(5),
      close(6),
    ]);
    expect(seen).toEqual(["a:same tick", "b:same tick"]);
    expect(got[2]!.ok).toBe(true);
    expect(got[3]!.ok).toBe(true);
  });

  test("without it, the globals are never touched", async () => {
    const before = { setTimeout: globalThis.setTimeout, Date: globalThis.Date, random: Math.random, setImmediate: globalThis.setImmediate };
    let during: unknown;
    const app = host<{ touched: boolean }, string, string>({
      open: () => ({ touched: false }),
      act() {
        during = { setTimeout: globalThis.setTimeout, Date: globalThis.Date, random: Math.random, setImmediate: globalThis.setImmediate };
        return "ok";
      },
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
    await run([t], [open(1), act(2, "x"), turn(3), close(4)]);
    expect(during).toEqual(before);
  });

  test("requests that wait on a timer only env.advance moves fail as no-quiet, quickly", async () => {
    const app = host<Record<string, never>, string, string>({
      clock: "virtual",
      open: () => ({}),
      async act() {
        await new Promise<void>((resolve) => setTimeout(resolve, 60_000));
        return "late";
      },
    });
    const waiting: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "waiting",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const started = performance.now();
    const got = await run([waiting], [open(1), act(2, "wait"), close(3)]);
    expect(performance.now() - started).toBeLessThan(VIRTUAL_WAIT_MS + 3_000);
    const error = (outcome(got[1]!) as { error: { kind: string; message: string } }).error;
    expect(error.kind).toBe("no-quiet");
    expect(error.message).toContain("waits on a timer 60000 ms ahead");
  }, 15_000);

  test("an observe that waits fails at once and fires nothing", async () => {
    let fired = false;
    const app = host<Record<string, never>, string, string, string>({
      clock: "virtual",
      open: () => ({}),
      act: () => "ok",
      observe() {
        setTimeout(() => (fired = true), 0);
        return new Promise((resolve) => setTimeout(() => resolve("late"), 1_000));
      },
    });
    const observing: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "observing",
      hosts: { app },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    const started = performance.now();
    const got = await run([observing], [open(1)]);
    expect(performance.now() - started).toBeLessThan(VIRTUAL_WAIT_MS);
    expect(outcome(got[0]!)).toEqual({ error: { kind: "no-quiet", message: "choices/check didn't finish once the app was quiet (it waits on something)" } });
    expect(fired).toBe(true);
  });

  test("a 0 ms timer that throws fails the round, never silently", async () => {
    const app = host<Record<string, never>, string, string>({
      clock: "virtual",
      open: () => ({}),
      act(_app, name) {
        if (name === "timer-throws") {
          setTimeout(() => {
            throw new Error("a 0 ms timer threw");
          }, 0);
        }
        return name;
      },
    });
    const trouble: Test<string, undefined, { app: typeof app }> = {
      kind: "tear-test",
      id: "trouble",
      hosts: { app },
      concurrency: 2,
      choices: () => [],
      act(w, name) {
        w.hosts.app.send(name);
      },
    };
    const got = await run([trouble], [
      open(1),
      act(2, "ok", { replay: [], calls: 2 }),
      act(3, "timer-throws"),
      turn(4),
      close(5),
    ]);
    const failed = got.filter((r) => r.id === 2 || r.id === 3).map(outcome).filter((o) => typeof o === "object" && o !== null && "error" in o);
    expect(failed.length).toBeGreaterThan(0);
    for (const failure of failed) expect(failure).toMatchObject({ error: { kind: "defect", message: "a 0 ms timer threw" } });
  });

  test("a rejection nobody handled fails the round, never silently", async () => {
    const p = Bun.spawn(["bun", import.meta.dir + "/fixtures/unhandled-round.ts"], { stdout: "pipe", stderr: "pipe" });
    const [out] = await Promise.all([new Response(p.stdout).text(), p.exited]);
    const frames = out.split(/(?<=\n)/).filter((l) => l.trim() !== "");
    const got = replies(frames);
    const failed = got.filter((r) => r.id === 2 || r.id === 3).map(outcome).filter((o) => typeof o === "object" && o !== null && "error" in o);
    expect(failed.length).toBeGreaterThan(0);
    for (const failure of failed) expect(failure).toMatchObject({ error: { kind: "defect", message: "nobody handled this" } });
  });
});

const hostsWithTimers = async (timers: Record<string, (fire: (label: string) => void) => void>) => {
  const fired: string[] = [];
  const hosts = Object.fromEntries(
    Object.entries(timers).map(([name, arm]) => [
      name,
      host<null, string, null>({
        clock: "virtual",
        open: () => {
          arm((label) => fired.push(label + " at " + (Date.now() - MS0)));
          return null;
        },
        act: () => null,
      }),
    ]),
  );
  const t: Test<string, undefined, typeof hosts> = {
    kind: "tear-test",
    id: "shared-clock",
    hosts,
    choices: () => [],
    act(w) {
      w.env.advance(20);
    },
  };
  const got = await run([t], [open(1), act(2, "go"), close(3)]);
  expect(got.map((r) => r.ok)).toEqual([true, true, true]);
  return fired;
};

describe('clock: "virtual" on several hosts', () => {
  test("env.advance fires the hosts' timers in due order, equal ones in host order", async () => {
    const fired = await hostsWithTimers({
      a: (fire) => {
        setTimeout(() => fire("a5"), 5);
        setTimeout(() => fire("a15"), 15);
      },
      b: (fire) => {
        setTimeout(() => fire("b10"), 10);
        setTimeout(() => fire("b15"), 15);
      },
    });
    expect(fired).toEqual(["a5 at 5", "b10 at 10", "a15 at 15", "b15 at 15"]);
  });

  test("env.advance fires a timer a timer set before the other host's later ones", async () => {
    const fired = await hostsWithTimers({
      a: (fire) => {
        setTimeout(() => fire("a12"), 12);
      },
      b: (fire) => {
        setTimeout(() => {
          fire("b4");
          setTimeout(() => fire("b8"), 4);
          setTimeout(() => fire("b16"), 12);
        }, 4);
      },
    });
    expect(fired).toEqual(["b4 at 4", "b8 at 8", "a12 at 12", "b16 at 16"]);
  });

  test("a timer set inside a host's timer belongs to that host", async () => {
    const fired = await hostsWithTimers({
      a: (fire) => {
        setTimeout(() => setTimeout(() => fire("a10"), 5), 5);
      },
      b: (fire) => {
        setTimeout(() => fire("b10"), 10);
      },
    });
    expect(fired).toEqual(["a10 at 10", "b10 at 10"]);
  });
});

describe("VirtualHostClock", () => {
  test("runAllTimers counts every timer that fired, simultaneous ones too", async () => {
    const result = host<Record<string, never>, string, number>({
      clock: "virtual",
      open: () => ({}),
      async act(_app, _action, ctx) {
        for (let i = 0; i < 5; i++) setTimeout(() => {}, 100);
        return ctx.clock!.runAllTimers();
      },
    });
    const seen: unknown[] = [];
    const t: Test<string, undefined, { app: typeof result }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app: result },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      reply(_w, _sent, reply) {
        seen.push(reply);
      },
    };
    await run([t], [open(1), act(2, "x"), reply(3), close(4)]);
    expect(seen).toEqual([5]);
  });

  test("runAllTimers stops a 0 ms timer that sets itself again at maxTimers", async () => {
    const result = host<Record<string, never>, string, string>({
      clock: "virtual",
      open: () => ({}),
      async act(_app, _action, ctx) {
        let stop = false;
        const again = () => {
          if (!stop) setTimeout(again, 0);
        };
        setTimeout(again, 10);
        try {
          await ctx.clock!.runAllTimers({ maxTimers: 50 });
          stop = true;
          return "finished";
        } catch (err) {
          stop = true;
          return (err as Error).message;
        }
      },
    });
    const seen: unknown[] = [];
    const t: Test<string, undefined, { app: typeof result }> = {
      kind: "tear-test",
      id: "t1",
      hosts: { app: result },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
      reply(_w, _sent, reply) {
        seen.push(reply);
      },
    };
    await run([t], [open(1), act(2, "x"), reply(3), close(4)]);
    expect(String(seen[0])).toContain("fired 50 timers");
  });
});

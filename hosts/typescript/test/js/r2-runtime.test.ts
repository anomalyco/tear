/** Review round 2 (review-sys-s1-v2.md): SF2 and SF5's runtime items, plus the self-spotted gaps. */
import { afterEach, describe, expect, test } from "bun:test";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { join } from "node:path";
import { rawNet } from "../../src/js/index.ts";
import { MS, PRELOADS, T, drive, failed, ok } from "./helpers.ts";

type A = { kind: string; id?: number };

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

function timersHost(opts: { maxRounds?: number } = {}, node = "solo") {
  const log: unknown[] = [];
  const stash: { id: number | null } = { id: null };
  return {
    log,
    stash,
    h: track(
      drive(
        js<null, A>({
          runtime: builtins(opts),
          start: () => null,
          act: (_app, a) => {
            switch (a.kind) {
              case "two-throwing":
                setTimeout(() => {
                  throw new Error("first timer");
                }, 10);
                setTimeout(() => log.push("second ran"), 20);
                return "armed";
              case "sixty":
                for (let i = 1; i <= 60; i++) setTimeout(() => {}, i);
                return "armed";
              case "now":
                return Date.now();
              case "arm":
                stash.id = +setTimeout(() => log.push("armed timer fired"), 5);
                return stash.id;
              case "clear-stale":
                clearTimeout(a.id);
                return "cleared";
              case "interval0":
                setInterval(() => log.push(["tick", Date.now()]), 0);
                return "armed";
              case "interval-20":
                setInterval(() => log.push(["i20", Date.now()]), 20);
                return "armed";
              case "abort-timeout":
                AbortSignal.timeout(50).addEventListener("abort", () => log.push("abort fired"));
                return "armed";
              case "floating":
                void Promise.reject(new Error("floating boom"));
                return "ok";
              case "log":
                return log.splice(0);
            }
            return "ok";
          },
        }),
        node,
      ),
    ),
  };
}

describe("SF2: unhandled rejections fail their own node, cleanly", () => {
  // bun:test reports unhandled rejections itself, bypassing process listeners, so this runs the
  // way hosts do: in a host process, here with two in-process hosts side by side.
  test("a floating rejection fails its own request as a defect, never the sibling host's, and listeners don't pile up", async () => {
    const proc = rawNet.spawn!(["bun", ...PRELOADS, join(import.meta.dir, "fixtures", "floating-host.ts")], { stdout: "pipe", stderr: "pipe" }) as unknown as {
      stdout: ReadableStream<Uint8Array>;
      stderr: ReadableStream<Uint8Array>;
      exited: Promise<number>;
    };
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual({
      floating: { ok: false, error: { kind: "defect", message: "floating boom", stack: expect.stringContaining("at ") } },
      siblingSettle: { ok: true },
      siblingAct: { ok: true },
      sameNodeNext: { ok: true },
      late: { ok: false, error: { kind: "defect", message: "late boom", stack: expect.stringContaining("at ") } },
      afterLate: { ok: true },
      listenersGrew: 0,
      cyclesFailed: 10,
      fresh: { ok: true },
    });
  });
});

describe("SF5: catch-up", () => {
  test("after a timer throws, later due timers don't fire in that turn", async () => {
    const { h, log } = timersHost();
    ok(await h.open());
    ok(await h.act({ kind: "two-throwing" }));
    const r = failed(await h.timers(T + 30n * MS));
    expect(r.error).toEqual({ kind: "defect", message: "first timer", stack: expect.stringContaining("at ") });
    expect(log).toEqual([]);
  });

  test("hitting the round limit while catching up fails clearly and leaves the clock reading tear's T", async () => {
    const { h } = timersHost({ maxRounds: 50 });
    ok(await h.open());
    ok(await h.act({ kind: "sixty" }));
    const r = failed(await h.timers(T + 100n * MS));
    expect(r.error.message).toContain("catching up");
    // The next request catches up the rest and reads tear's T, not a stuck due time.
    expect(ok(await h.act({ kind: "now" })).result).toBe(Number((T + 100n * MS) / MS));
  });

  test("setInterval across several periods fires once per period, each at its own due time", async () => {
    const { h, log } = timersHost();
    ok(await h.open());
    ok(await h.act({ kind: "interval-20" }));
    const r = ok(await h.timers(T + 105n * MS));
    expect(r.nextTimerNs).toBe(T + 120n * MS);
    const ms = Number(T / MS);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([20, 40, 60, 80, 100].map((d) => ["i20", ms + d]));
  });

  test("setInterval(fn, 0) first ticks 1 ms out, not within the turn", async () => {
    const { h, log } = timersHost();
    ok(await h.open());
    const r = ok(await h.act({ kind: "interval0" }));
    expect(r.nextTimerNs).toBe(T + MS);
    expect(log).toEqual([]);
  });
});

describe("SF5: timers don't leak across trials", () => {
  test("a stale numeric timer id from trial 1 can't clear a timer in trial 2", async () => {
    const { h, log, stash } = timersHost();
    ok(await h.open());
    ok(await h.act({ kind: "arm" }));
    const stale = stash.id!;
    ok(await h.close());
    ok(await h.open());
    ok(await h.act({ kind: "arm" }));
    ok(await h.act({ kind: "clear-stale", id: stale }));
    ok(await h.timers(T + 5n * MS));
    expect(log).toEqual(["armed timer fired"]);
  });

  test("an AbortSignal.timeout from trial 1 never fires in trial 2", async () => {
    const { h, log } = timersHost();
    ok(await h.open());
    ok(await h.act({ kind: "abort-timeout" }));
    ok(await h.close());
    ok(await h.open());
    const r = ok(await h.timers(T + 60n * MS));
    expect(r.nextTimerNs).toBeNull();
    expect(log).toEqual([]);
  });
});

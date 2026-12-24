/** `js({ keepModules })`: the app's modules stay loaded across a warm host's trials, and every trial is still its own. */
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { MS, T, drive, json, msg, ok } from "./helpers.ts";
import type { App } from "./fixtures/keep-modules/app.ts";

const APP = join(import.meta.dir, "fixtures", "keep-modules", "app.ts");
const moduleCache = createRequire(import.meta.url).cache as Record<string, unknown>;
const scratch = mkdtempSync(join(tmpdir(), "tear-keep-modules-"));
// The data directory `drive` opens with by default: the app writes to it.
mkdirSync("/tmp/opencode/tear-bun-trial", { recursive: true });
afterAll(() => {
  // Leave no kept module or counter behind for the files after this one.
  delete moduleCache[APP];
  delete counter.__tearKeepModulesLoads;
  rmSync(scratch, { recursive: true, force: true });
});

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

// The counter object lives before the first open, so the trial-state snapshot keeps it (an object
// the app creates itself would be deleted at close).
const counter = globalThis as unknown as { __tearKeepModulesLoads?: { count: number } };
const loads = () => counter.__tearKeepModulesLoads?.count ?? 0;

function host(keepModules: boolean | undefined) {
  counter.__tearKeepModulesLoads ??= { count: 0 };
  const h = drive(app(keepModules), "server");
  open.push(h);
  return h;
}

function app(keepModules: boolean | undefined) {
  return js<App, { kind: "ask" }>({
      runtime: builtins(),
      ...(keepModules === undefined ? {} : { keepModules }),
      start: async (ctx) => (await import(APP)).createApp(ctx),
      act: (app) => app.ask(),
      observe: (app) => ({ hits: app.hits, opened: app.opened, boot: app.boot }),
  });
}

interface Observed {
  hits: number;
  opened: App["opened"];
  boot: App["boot"];
}

describe("js({ keepModules })", () => {
  test("by default every trial evaluates the app's modules afresh; keepModules evaluates them once", async () => {
    delete moduleCache[APP];
    const fresh = host(undefined);
    const before = loads();
    const freshTrials: number[] = [];
    for (let i = 0; i < 3; i++) {
      ok(await fresh.open());
      const seen = ok(await fresh.settle()).result as Observed;
      freshTrials.push(seen.boot.trialsOfModule);
      ok(await fresh.close());
    }
    expect(loads() - before).toBe(3);
    expect(freshTrials).toEqual([1, 1, 1]);

    const kept = host(true);
    const between = loads();
    const keptTrials: number[] = [];
    for (let i = 0; i < 3; i++) {
      ok(await kept.open());
      const seen = ok(await kept.settle()).result as Observed;
      keptTrials.push(seen.boot.trialsOfModule);
      ok(await kept.close());
    }
    expect(loads() - between).toBe(1);
    expect(moduleCache[APP]).toBeDefined();
    // Module-level state is the process's: why keepModules is for apps whose start builds their state.
    expect(keptTrials).toEqual([1, 2, 3]);
  });

  test("each trial still gets its own start(ctx) state, dataDir, clock, seeded randomness and Bun.serve", async () => {
    const h = host(true);
    const seeds = [5n, 6n, 5n];
    const boots: Observed["boot"][] = [];
    for (const [i, seed] of seeds.entries()) {
      const dir = join(scratch, `isolate-${i}`);
      const dataDir = join(dir, "data");
      const sharedDir = join(dir, "shared");
      const recordDir = join(dir, "record");
      for (const d of [dataDir, sharedDir, recordDir]) mkdirSync(d, { recursive: true });
      ok(await h.open({ seed, dataDir, sharedDir, recordDir }));
      const seen = ok(await h.settle()).result as Observed;
      expect(seen.hits).toBe(0);
      expect(seen.opened).toEqual({ dataDir, sharedDir, recordDir, seed: String(seed) });
      expect(readFileSync(join(dataDir, "boot.txt"), "utf8")).toBe(`seed ${seed}`);
      // tear's clock, read the live way and through a reference the module took in trial 1.
      expect(seen.boot.now).toBe(Number(T / MS));
      expect(seen.boot.topNow).toBe(Number(T / MS));
      boots.push(seen.boot);

      // This trial's Bun.serve is the node's inbound side, counting from 0.
      const res = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/hello")));
      const body = JSON.parse((res.out[0] as { body: { text: string } }).body.text) as { path: string; hits: number; now: number };
      expect([body.path, body.hits, body.now]).toEqual(["/hello", 1, Number(T / MS)]);

      // Its outbound fetch (through the module's trial-1 reference) goes through this trial's switch.
      const asked = ok(await h.act({ kind: "ask" }));
      expect(asked.pending).toBe(true);
      expect(json(asked.out)).toEqual([
        { conn: "server/0", from: "server", to: "llm", kind: "request", method: "GET", url: "http://llm.tear.test/ask", headers: {}, body: null },
      ]);
      ok(await h.close());
      expect(existsSync(join(dataDir, "boot.txt"))).toBe(true);
    }
    // Seeded: the same seed draws the same numbers, another seed others.
    expect(boots[2]!.random).toBe(boots[0]!.random);
    expect(boots[2]!.topRandom).toBe(boots[0]!.topRandom);
    expect(boots[1]!.random).not.toBe(boots[0]!.random);
    expect(boots.map((b) => b.evaluations)).toEqual([boots[0]!.evaluations, boots[0]!.evaluations, boots[0]!.evaluations]);
  });

  test("twice: the same trials make the same exchanges, warm or fresh, kept or not", async () => {
    // Like `tear test --twice`: the same requests, numbered the same, on a fresh connection to the host.
    const script = async (bunHost: ReturnType<typeof app>) => {
      counter.__tearKeepModulesLoads ??= { count: 0 };
      const h = drive(bunHost, "server");
      open.push(h);
      const replies: unknown[] = [];
      for (const seed of [11n, 12n, 11n]) {
        replies.push(ok(await h.open({ seed })));
        const seen = ok(await h.settle()).result as Observed;
        replies.push({ hits: seen.hits, now: seen.boot.now, random: seen.boot.random, topNow: seen.boot.topNow, topRandom: seen.boot.topRandom });
        replies.push(ok(await h.deliver(msg.request("client/0", "client", "server", "POST", "http://server.tear.test/a", "x"))));
        replies.push(ok(await h.act({ kind: "ask" })));
        replies.push(ok(await h.deliver(msg.response("server/0", "llm", "server", JSON.stringify({ answer: String(seed) })))));
        replies.push(ok(await h.timers(T + 5n * MS)));
        replies.push(ok(await h.deliver(msg.request("client/1", "client", "server", "GET", "http://server.tear.test/b"))));
        replies.push(ok(await h.close()));
      }
      return JSON.stringify(json(replies));
    };
    const kept = app(true);
    const first = await script(kept);
    const second = await script(kept);
    expect(second).toBe(first);
    // Forgotten first, so the default host's trials each evaluate the app afresh (a module already
    // loaded when a trial opens is part of its baseline, and stays).
    delete moduleCache[APP];
    const before = loads();
    expect(await script(app(undefined))).toBe(first);
    expect(loads() - before).toBe(3);
  });
});

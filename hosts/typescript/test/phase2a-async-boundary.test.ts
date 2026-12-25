import { afterEach, describe, expect, test } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { promisify } from "node:util";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { builtins, withoutGate } from "../src/builtins/index.ts";
import { effect } from "../src/effect/index.ts";
import { js } from "../src/js/index.ts";
import { addressed } from "../src/schedule.ts";
import type { Schedule } from "../src/protocol.ts";
import { T, drive, ok } from "./js/helpers.ts";

const openHosts: ReturnType<typeof drive>[] = [];
const dirs: string[] = [];

function track<H extends ReturnType<typeof drive>>(h: H): H {
  openHosts.push(h);
  return h;
}

function makeDir(): string {
  const d = mkdtempSync(join(tmpdir(), "tear-abs-"));
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const h of openHosts.splice(0)) await h.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe("Phase 2A AsyncBoundaryScheduler (Spike 3 Rules 1-3 & P38-M2)", () => {
  test("P38-M2 planted bug: catches concurrent write + read-modify-write edit lost update and replays deterministically", async () => {
    const dir = makeDir();
    const target = join(dir, "p38.txt");

    const runTrial = async (schedule: Schedule | undefined) => {
      writeFileSync(target, "OLD_HEAD\nOLD_TAIL");
      const trace: string[] = [];
      const h = track(
        drive(
          js<null, string>({
            runtime: builtins(),
            start: () => null,
            act: async () => {
              const writeOp = (async () => {
                await fsp.writeFile(target, "NEW_FULL");
                trace.push("write:done");
              })();
              const editOp = (async () => {
                const cur = await fsp.readFile(target, "utf8");
                trace.push(`edit:read(${cur.split("\n")[0]})`);
                const updated = cur.replace("OLD_HEAD", "EDITED_HEAD");
                await fsp.writeFile(target, updated);
                trace.push("edit:wrote");
              })();
              await Promise.all([writeOp, editOp]);
              return { content: readFileSync(target, "utf8"), trace: trace.join(" -> ") };
            },
          }),
          "app",
        ),
      );
      ok(await h.open());
      const reply = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "race", schedules: schedule ? { runtime: schedule } : {} }));
      await h.close();
      return {
        result: reply.result as { content: string; trace: string },
        log: reply.decisions.runtime,
      };
    };

    // Without --schedule: AsyncBoundaryScheduler stays off and records 0 decisions.
    for (let i = 0; i < 5; i++) {
      const r = await runTrial(undefined);
      expect(r.log.decisions).toEqual([]);
    }

    // With --schedule: discovers P38-M2 lost-update corruption ("EDITED_HEAD\nOLD_TAIL")!
    let bugLog: ReturnType<typeof addressed> | null = null;
    let bugTrace = "";
    const seen = new Set<string>();
    for (let seed = 1n; seed <= 25n; seed++) {
      const r = await runTrial({ strategy: "random", seed });
      seen.add(r.result.content);
      if (r.result.content === "EDITED_HEAD\nOLD_TAIL" && bugLog === null) {
        bugLog = addressed(r.log);
        bugTrace = r.result.trace;
        // Rule 3: labels carry caller file:line tags!
        const labelValues = Object.values(r.log.labels ?? {});
        expect(labelValues.some((l) => l.includes("phase2a-async-boundary.test.ts:"))).toBe(true);
      }
    }
    expect(bugLog).not.toBeNull();
    expect(seen.has("EDITED_HEAD\nOLD_TAIL")).toBe(true);
    expect(seen.has("NEW_FULL")).toBe(true);

    // Exact replay of the discovered schedule reproduces P38-M2 100%!
    const r1 = await runTrial({ replay: bugLog! });
    const r2 = await runTrial({ replay: bugLog! });
    expect(r1.result).toEqual({ content: "EDITED_HEAD\nOLD_TAIL", trace: bugTrace });
    expect(r2.result).toEqual(r1.result);
  });

  test("Rule 1: effect({ patchBuiltins: true }) never deadlocks with EffectHostScheduler.drainLocalIo()", async () => {
    const dir = makeDir();
    const file = join(dir, "effect-io.txt");
    writeFileSync(file, "hello-effect");
    const h = track(
      drive(
        js<null, string>({
          runtime: effect({ patchBuiltins: true }),
          start: () => null,
          act: async () => {
            const [a, b] = await Promise.all([
              fsp.readFile(file, "utf8"),
              fsp.writeFile(join(dir, "out.txt"), "written").then(() => "ok"),
            ]);
            return `${a}:${b}`;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "go", schedules: { runtime: { strategy: "random", seed: 3n } } }));
    expect(r.result).toBe("hello-effect:ok");
  });

  test("Rule 2: FileHandle methods are gated on fsp.open(), and withoutGate() bypasses gating cleanly", async () => {
    const dir = makeDir();
    const file = join(dir, "fh.txt");
    const png = join(dir, "frame.png");
    writeFileSync(file, "init");

    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async () => {
            // Host-internal PNG write via withoutGate() must not add choice points.
            await withoutGate(() => fsp.writeFile(png, "PNG_BYTES"));
            const fh = await fsp.open(file, "r+");
            const [w, r] = await Promise.all([
              fh.writeFile("updated").then(() => "w"),
              fsp.readFile(file, "utf8"),
            ]);
            await fh.close();
            return { w, r };
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const reply = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "go", schedules: { runtime: { strategy: "random", seed: 7n } } }));
    expect(reply.decisions.runtime.decisions.length).toBeGreaterThan(0);
    const labels = Object.values(reply.decisions.runtime.labels ?? {});
    expect(labels.some((l) => l.startsWith("fh.writeFile:"))).toBe(true);
    expect(labels.some((l) => l.includes("frame.png"))).toBe(false);
  });

  test("explores concurrent zlib.deflate, crypto.scrypt, Atomics.waitAsync, and equal-deadline timers", async () => {
    const deflateP = promisify(zlib.deflate);
    const scryptP = promisify(crypto.scrypt);
    const orders = new Set<string>();

    for (let seed = 1n; seed <= 12n; seed++) {
      const h = track(
        drive(
          js<null, string>({
            runtime: builtins(),
            start: () => null,
            act: async () => {
              const order: string[] = [];
              const sab = new SharedArrayBuffer(4);
              const i32 = new Int32Array(sab);
              const p1 = deflateP(Buffer.from("hello-zlib")).then(() => order.push("zlib"));
              const p2 = scryptP("pw", "salt", 16).then(() => order.push("scrypt"));
              const waitAsync = (Atomics as unknown as { waitAsync: (ta: Int32Array, idx: number, val: number, ms?: number) => { async: true; value: Promise<string> } | { async: false; value: string } }).waitAsync;
              const w = waitAsync(i32, 0, 0, 1);
              const p3 = w.async ? w.value.then(() => order.push("waitAsync")) : Promise.resolve();
              setTimeout(() => Atomics.notify(i32, 0, 1), 0);
              const p4 = new Promise<void>((r) => setTimeout(() => { order.push("tA"); r(); }, 0));
              const p5 = new Promise<void>((r) => setTimeout(() => { order.push("tB"); r(); }, 0));
              await Promise.all([p1, p2, p3, p4, p5]);
              return order.join(",");
            },
          }),
          "app",
        ),
      );
      ok(await h.open());
      const r = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "mix", schedules: { runtime: { strategy: "random", seed } } }));
      orders.add(r.result as string);
      await h.close();
    }
    expect(orders.size).toBeGreaterThan(1);
  });

  test("P38-M2 planted bug on Node.js: catches lost update and replays deterministically", async () => {
    const dir = makeDir();
    const script = join(dir, "node-p38.mts");
    const target = join(dir, "p38-node.txt");
    const preload = join(import.meta.dir, "../src/system/preload-builtins.ts");
    const builtinsPath = join(import.meta.dir, "../src/builtins/index.ts");
    const jsPath = join(import.meta.dir, "../src/js/index.ts");
    const schedPath = join(import.meta.dir, "../src/schedule.ts");
    const protoPath = join(import.meta.dir, "../src/system/index.ts");
    writeFileSync(
      script,
      `
import { readFileSync, writeFileSync } from "node:fs";
import fsp from "node:fs/promises";
import { builtins } from ${JSON.stringify(pathToFileURL(builtinsPath).href)};
import { js } from ${JSON.stringify(pathToFileURL(jsPath).href)};
import { addressed } from ${JSON.stringify(pathToFileURL(schedPath).href)};
import { TEAR_EPOCH_NS as T } from ${JSON.stringify(pathToFileURL(protoPath).href)};

const target = ${JSON.stringify(target)};

async function runTrial(schedule) {
  writeFileSync(target, "OLD_HEAD\\nOLD_TAIL");
  const trace = [];
  const host = js({
    runtime: builtins(),
    start: () => null,
    act: async () => {
      const w = (async () => {
        await fsp.writeFile(target, "NEW_FULL");
        trace.push("write:done");
      })();
      const e = (async () => {
        const cur = await fsp.readFile(target, "utf8");
        trace.push("edit:read(" + cur.split("\\n")[0] + ")");
        await fsp.writeFile(target, cur.replace("OLD_HEAD", "EDITED_HEAD"));
        trace.push("edit:wrote");
      })();
      await Promise.all([w, e]);
      return { content: readFileSync(target, "utf8"), trace: trace.join(" -> ") };
    },
  });
  const d = host.dispatcher();
  await d.handle(1, { op: "open", seed: 1n, nowNs: T, nodes: ["app"], urls: {}, dataDir: ${JSON.stringify(dir)}, bug: null, restart: false });
  const r = await d.handle(2, { op: "act", node: "app", nowNs: T, action: "race", schedules: schedule ? { runtime: schedule } : {} });
  await d.handle(3, { op: "close" });
  return { result: r.result, log: r.decisions.runtime };
}

let bugReplay = null;
let bugTrace = "";
for (let seed = 1n; seed <= 25n; seed++) {
  const r = await runTrial({ strategy: "random", seed });
  if (r.result.content === "EDITED_HEAD\\nOLD_TAIL") {
    bugReplay = addressed(r.log);
    bugTrace = r.result.trace;
    break;
  }
}
const rep1 = bugReplay ? await runTrial({ replay: bugReplay }) : null;
const rep2 = bugReplay ? await runTrial({ replay: bugReplay }) : null;
console.log(JSON.stringify({ found: bugReplay !== null, bugTrace, rep1: rep1?.result, rep2: rep2?.result }));
`,
    );
    const proc = Bun.spawnSync(["node", "--import", pathToFileURL(preload).href, script], { stdout: "pipe", stderr: "pipe" });
    expect(proc.exitCode).toBe(0);
    const out = JSON.parse(proc.stdout.toString().trim()) as {
      found: boolean;
      bugTrace: string;
      rep1: { content: string; trace: string };
      rep2: { content: string; trace: string };
    };
    expect(out.found).toBe(true);
    expect(out.rep1).toEqual({ content: "EDITED_HEAD\nOLD_TAIL", trace: out.bugTrace });
    expect(out.rep2).toEqual(out.rep1);
  });

  test("Finding #1: concurrent fs ops + equal-deadline 0ms timers have disjoint namespaced IDs and replay 100% identically", async () => {
    const dir = makeDir();
    const target = join(dir, "mix-id.txt");

    const runOnce = async (schedule: Schedule) => {
      writeFileSync(target, "v0");
      const order: string[] = [];
      const h = track(
        drive(
          js<null, string>({
            runtime: builtins(),
            start: () => null,
            act: async () => {
              const p1 = fsp.readFile(target, "utf8").then((v) => order.push(`read:${v}`));
              const p2 = fsp.writeFile(target, "v1").then(() => order.push("write"));
              const p3 = new Promise<void>((r) => setTimeout(() => { order.push("t1"); r(); }, 0));
              const p4 = new Promise<void>((r) => setTimeout(() => { order.push("t2"); r(); }, 0));
              await Promise.all([p1, p2, p3, p4]);
              return order.join(",");
            },
          }),
          "app",
        ),
      );
      ok(await h.open());
      const r = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "go", schedules: { runtime: schedule } }));
      await h.close();
      return { order: r.result as string, log: r.decisions.runtime };
    };

    for (let seed = 1n; seed <= 8n; seed++) {
      const explored = await runOnce({ strategy: "random", seed });
      // Every runnable id is namespaced ("io:..." or "tm:..."), never colliding.
      for (const d of explored.log.decisions) {
        for (const id of d.runnable) expect(id.startsWith("io:") || id.startsWith("tm:")).toBe(true);
      }
      // Replays 100% identically even for 0-deviation schedules ({ replay: [] }).
      const replayed = await runOnce({ replay: addressed(explored.log) });
      expect(replayed.order).toBe(explored.order);
    }
  });

  test("a timer set inside withoutGate() keeps the app's async context, but not the bypass", async () => {
    const file = join(makeDir(), "timer.txt");
    writeFileSync(file, "data");
    const store = new AsyncLocalStorage<string>();
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: () =>
            new Promise((resolve) => {
              store.run("app", () =>
                withoutGate(() =>
                  setTimeout(() => {
                    const seen = store.getStore();
                    // Two gated reads: one choice point, as for any other callback.
                    void Promise.all([fsp.readFile(file), fsp.readFile(file)]).then(() => resolve(seen));
                  }, 0),
                ),
              );
            }),
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "go", schedules: { runtime: { strategy: "random", seed: 1n } } }));
    expect(r.result).toBe("app");
    expect(r.decisions.runtime.decisions.length).toBeGreaterThan(0);
  });

  test("Finding #10: async withoutGate retains bypass across awaits, and AbortSignal removes queued ops", async () => {
    const dir = makeDir();
    const f1 = join(dir, "a.txt");
    const f2 = join(dir, "b.txt");
    const target = join(dir, "abort.txt");
    writeFileSync(target, "data");

    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async () => {
            await withoutGate(async () => {
              await fsp.writeFile(f1, "1");
              await fsp.writeFile(f2, "2");
            });
            const ac = new AbortController();
            const p1 = fsp.readFile(target, { encoding: "utf8", signal: ac.signal });
            const p2 = fsp.readFile(target, "utf8");
            ac.abort(new DOMException("cancelled", "AbortError"));
            let abortedName = "";
            try {
              await p1;
            } catch (e) {
              abortedName = (e as Error).name;
            }
            return { abortedName, p2: await p2 };
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const reply = ok(await h.send({ op: "act", node: "app", nowNs: T, action: "go", schedules: { runtime: { strategy: "random", seed: 5n } } }));
    expect(reply.result).toEqual({ abortedName: "AbortError", p2: "data" });
    const labels = Object.values(reply.decisions.runtime.labels ?? {});
    expect(labels.some((l) => l.includes("a.txt") || l.includes("b.txt"))).toBe(false);
  });
});

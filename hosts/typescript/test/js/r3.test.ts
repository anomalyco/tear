/** Review round 3 (review-sys-s1.md): B1, B4, S1 and S4. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { type PlatformAdapter, type RuntimeAdapter } from "../../src/system/index.ts";
import { MS, T, drive, failed, msg, ok } from "./helpers.ts";

const FIX = join(import.meta.dir, "fixtures", "warm-app");

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

/** Stage 1b's `SystemHost` (`mbt/typescript/src/system.ts` on systems-1b-runner), as tear test reads it. */
interface SystemHost {
  readonly platform?: PlatformAdapter | (() => PlatformAdapter | Promise<PlatformAdapter>);
  readonly runtime?: RuntimeAdapter | (() => RuntimeAdapter | Promise<RuntimeAdapter>);
  readonly serve?: () => Promise<void>;
  readonly nodes?: readonly string[];
  readonly dynamic?: readonly string[];
  readonly preload?: string | readonly string[];
}
const isSystemHost = (h: SystemHost) => typeof h.serve === "function" || (h.platform !== undefined && h.runtime !== undefined);
function hostNodes(name: string, h: SystemHost): string[] {
  if (h.nodes !== undefined) return [...h.nodes];
  const p = h.platform;
  if (typeof p === "object" && p !== null && typeof p.nodes === "function") return p.nodes().map((n) => n.name);
  return [name];
}

describe("B1: js() is a Stage 1b SystemHost", () => {
  test("preload, platform and runtime; nodes is data (or absent), never a method", async () => {
    const h = js({ runtime: builtins(), start: () => null });
    const host: SystemHost = h;
    expect(host.preload).toEqual(["@tear/host/preload", "@tear/host/js"]);
    expect(typeof (h as { nodes?: unknown }).nodes).not.toBe("function");
    expect(isSystemHost(host)).toBe(true);
    // Read the way tear test discovers a host, before it starts: one node named after the host.
    expect(hostNodes("client", host)).toEqual(["client"]);
    expect(hostNodes("solo", js({ runtime: builtins(), node: "solo", start: () => null }))).toEqual(["solo"]);
    const platform = typeof host.platform === "function" ? await host.platform() : host.platform!;
    for (const m of ["nodes", "open", "act", "deliver", "observe", "quiet", "evict", "close", "drainOut", "drainEvents", "drainNodes", "drainDecisions"]) {
      expect(typeof (platform as unknown as Record<string, unknown>)[m]).toBe("function");
    }
    for (const m of ["install", "begin", "run", "quiet", "drainDecisions"]) expect(typeof (host.runtime as unknown as Record<string, unknown>)[m]).toBe("function");
    expect(host.runtime).toBe(h.runtime);
  });
});

describe("B4: a warm host resets the app's whole module graph between trials", () => {
  test("a module imported by main starts fresh on every open", async () => {
    const h = track(drive(js<{ count(): number }>({ runtime: builtins(), main: join(FIX, "main.ts"), observe: (app) => app.count() }), "server"));
    for (let i = 0; i < 3; i++) {
      ok(await h.open());
      expect(ok(await h.settle()).result).toBe(1);
      ok(await h.close());
    }
  });

  test("a module start() imports dynamically starts fresh on every open", async () => {
    const h = track(
      drive(
        js<{ count: number }>({
          runtime: builtins(),
          start: async () => {
            const { state } = await import(join(FIX, "state.ts"));
            state.count++;
            return state;
          },
          observe: (s) => s.count,
        }),
        "client",
      ),
    );
    for (let i = 0; i < 3; i++) {
      ok(await h.open());
      expect(ok(await h.settle()).result).toBe(1);
      ok(await h.close());
    }
  });
});

describe("S1: boot", () => {
  test("a start() that fails after waiting on a peer fails the request it fails in", async () => {
    const h = track(
      drive(
        js<object>({
          runtime: builtins(),
          start: async () => {
            const r = await fetch("http://server.tear.test/config");
            if (!r.ok) throw new Error(`bad config: ${r.status}`);
            return {};
          },
        }),
        "client",
      ),
    );
    const opened = ok(await h.open());
    expect(opened.out.map((m) => m.kind)).toEqual(["request"]);
    const r = failed(await h.deliver(msg.response("client/0", "server", "client", "nope", 500)));
    expect(r.error).toEqual({ kind: "defect", message: "bad config: 500", stack: expect.stringContaining("at ") });
  });

  test("a background timer from main doesn't cut short start()'s dynamic import", async () => {
    // A module big enough that loading it takes real time, well past one drain.
    const big = join(mkdtempSync(join(tmpdir(), "tear-boot-")), "big.ts");
    writeFileSync(big, `export const rows = [${Array.from({ length: 20_000 }, (_, i) => `{ id: ${i}, name: "row ${i}" }`).join(",")}];\nexport { state } from ${JSON.stringify(join(FIX, "state.ts"))};\n`);
    let n = 0;
    const h = track(
      drive(
        js<{ count: number }, unknown>({
          runtime: builtins(),
          main: join(FIX, "timer-main.ts"),
          start: async () => (await import(`${big}?boot=${++n}`)).state,
          act: (s) => s.count,
        }),
        "server",
      ),
    );
    const opened = ok(await h.open());
    expect(opened.nextTimerNs).toBe(T + 1000n * MS);
    expect(ok(await h.act({})).result).toBe(0);
  });
});

describe("S4: Bun.randomUUIDv7 is strictly ascending within one millisecond", () => {
  test("5 ids at one virtual T sort in the order they were made, and replay from the seed", async () => {
    const make = () =>
      track(drive(js<null>({ runtime: builtins(), start: () => null, act: () => Array.from({ length: 5 }, () => Bun.randomUUIDv7()) }), "solo"));
    const h = make();
    ok(await h.open({ seed: 9n }));
    const ids = ok(await h.act({})).result as string[];
    expect([...ids].sort()).toEqual(ids);
    expect(new Set(ids).size).toBe(5);
    for (const id of ids) expect(id.replace(/-/g, "").slice(0, 12)).toBe(Number(T / MS).toString(16).padStart(12, "0"));
    // Still ascending across requests at the same T.
    const more = ok(await h.act({})).result as string[];
    expect(more[0]! > ids[4]!).toBe(true);
    ok(await h.open({ seed: 9n }));
    expect(ok(await h.act({})).result).toEqual(ids);
  });
});

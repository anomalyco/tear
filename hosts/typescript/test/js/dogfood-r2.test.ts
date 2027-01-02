/** Review round 2 of the js() dogfood fixes (review-bun-dogfood.md): B1, B2, SF1, SF2, N1, N2. */
import { afterEach, describe, expect, test } from "bun:test";
import { Effect } from "effect";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { JS_PRELOAD, JsPlatform, js, rawNet } from "../../src/js/index.ts";
import { effect, effectHost } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { createVirtualClock } from "../../src/system/index.ts";
import { hooksInstalled } from "../../src/system/hooks.ts";
import { Driver } from "../effect-system/helpers.ts";
import { MS, T, URLS, drive, failed, ok, spawnHost } from "./helpers.ts";

const require = createRequire(import.meta.url);
const dns = require("node:dns") as typeof import("node:dns");
const dnsPromises = require("node:dns/promises") as typeof import("node:dns/promises");
const fs = require("node:fs") as typeof import("node:fs");
const B = Bun as unknown as Record<string, any>;

let open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const h of open.reverse()) await h.close();
  open = [];
});
const track = <H extends { close(): Promise<unknown> }>(h: H) => (open.push(h), h);

describe("B1: out-of-turn refusal and effect() runtimes", () => {
  test("an escape a pure effectHost swallows in its own turn fails its request, not the idle js() host's", async () => {
    const server = track(drive(js<null, unknown>({ runtime: builtins(), start: () => null, act: () => "ok" }), "server"));
    const pure = track(
      new Driver(
        effectHost({
          layer: (tear) => tear.runtime,
          act: (a: string) =>
            Effect.sync(() => {
              try {
                if (a === "spawn") Bun.spawn(["ls"]);
                if (a === "connect") void Bun.connect({ hostname: "db.internal", port: 5432, socket: { data() {} } }).catch(() => {});
              } catch {
                return "caught";
              }
              return "done";
            }),
          observe: () => Effect.succeed(null),
        }),
        "pure",
      ),
    );
    ok(await server.open());
    ok(await pure.open());
    for (const a of ["spawn", "connect"]) {
      expect(failed(await pure.act(a)).error.kind).toBe("unhooked-traffic");
      expect(ok(await server.act({})).result).toBe("ok");
    }
    ok(await server.settle());
  });

  test("js({ runtime: effect({ patchBuiltins: true }) }): a swallowed out-of-turn fetch fails the next act", async () => {
    const h = track(
      drive(
        js<{ leak(): Promise<unknown> }, unknown>({
          runtime: effect({ patchBuiltins: true }),
          start: () => ({ leak: () => fetch("http://llm.tear.test/v1").catch(() => "swallowed") }),
          act: () => "ok",
        }),
        "solo",
      ),
    );
    ok(await h.open());
    ok(await h.act({}));
    expect(await h.host.appInstance!.leak()).toBe("swallowed");
    const r = failed(await h.act({}));
    expect(r.error.kind).toBe("unhooked-traffic");
    expect(r.error.message).toContain("outbound fetch to http://llm.tear.test/v1 while no turn is active");
    ok(await h.act({}));
  });

  test("js({ runtime: effect({ patchBuiltins: true }) }) without observe: a swallowed out-of-turn escape fails settle", async () => {
    const h = track(
      drive(
        js<{ leak(): unknown }, unknown>({
          runtime: effect({ patchBuiltins: true }),
          start: () => ({
            leak: () => {
              try {
                new WebSocket("ws://server.tear.test/ws");
              } catch {
                return "swallowed";
              }
            },
          }),
          act: () => "ok",
        }),
        "solo",
      ),
    );
    ok(await h.open());
    expect(h.host.appInstance!.leak()).toBe("swallowed");
    expect(failed(await h.settle()).error.message).toContain("outbound WebSocket");
  });
});

/** Every DNS way the app might try; each swallows its error. */
const DNS_WAYS: Record<string, () => unknown> = {
  "node:dns Resolver": () => new dns.Resolver().resolve4("llm.tear.test", () => {}),
  "node:dns/promises Resolver": () => new dnsPromises.Resolver().resolve4("llm.tear.test").catch(() => {}),
  "Bun.dns.lookup": () => B["dns"].lookup("llm.tear.test").catch(() => {}),
  "Bun.dns.resolve": () => B["dns"].resolve("llm.tear.test").catch(() => {}),
  "Bun.dns.prefetch": () => B["dns"].prefetch("llm.tear.test"),
};

function dnsHost() {
  return drive(
    js<{ leak(way: string): unknown }, string>({
      runtime: builtins(),
      start: () => ({ leak: (way) => swallow(DNS_WAYS[way]!) }),
      act: (_app, way) => swallow(DNS_WAYS[way]!),
    }),
    "solo",
  );
}

function swallow(fn: () => unknown): string {
  try {
    fn();
    return "escaped";
  } catch {
    return "caught";
  }
}

describe("B2: DNS resolvers and Bun.dns are guarded", () => {
  for (const way of Object.keys(DNS_WAYS)) {
    test(`${way} in a turn`, async () => {
      const h = track(dnsHost());
      ok(await h.open());
      const r = failed(await h.act(way));
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toStartWith(`solo: ${way}`);
    });

    test(`${way} between turns`, async () => {
      const h = track(dnsHost());
      ok(await h.open());
      expect(h.host.appInstance!.leak(way)).toBe("caught");
      const r = failed(await h.settle());
      expect(r.error.message).toStartWith(`solo: outbound ${way}`);
    });
  }

  test("outside a trial they're the real ones", async () => {
    const h = dnsHost();
    ok(await h.open());
    ok(await h.close());
    expect(() => new dns.Resolver()).not.toThrow();
    expect(() => B["dns"].prefetch("localhost")).not.toThrow();
  });
});

describe("SF1: stop", () => {
  test("an unhooked call stop makes keeps its kind", async () => {
    const h = drive(
      js<null, unknown>({
        runtime: builtins(),
        start: () => null,
        stop: async () => {
          await fetch("http://elsewhere.test/bye");
        },
      }),
      "solo",
    );
    ok(await h.open());
    const r = failed(await h.close());
    expect(r.error.kind).toBe("unhooked-traffic");
    expect(hooksInstalled()).toBe(false);
  });

  test.skipIf(process.platform === "win32")("an unhandled out-of-turn rejection before close is reported as itself, and stop still runs", async () => {
    const fifo = join(tmpdir(), "tear-r2-stop.fifo");
    const marker = join(tmpdir(), "tear-r2-stop.marker");
    fs.rmSync(fifo, { force: true });
    fs.rmSync(marker, { force: true });
    rawNet.spawnSync!(["mkfifo", fifo]);
    const writer = fs.openSync(fifo, fs.constants.O_RDWR);
    const h = spawnHost(join(import.meta.dir, "fixtures", "out-of-turn-host.ts"), [fifo, marker]);
    try {
      ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false }));
      ok(await h.send({ op: "act", node: "solo", nowNs: T, action: { arm: "fetch unhandled" }, schedules: {} }));
      fs.writeSync(writer, "x");
      await Bun.sleep(250);
      const r = failed(await h.send({ op: "close" }));
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain("while no turn is active");
      expect(fs.readFileSync(marker, "utf8")).toBe("stopped");
      expect(await h.exit()).toBe(0);
    } finally {
      fs.closeSync(writer);
      fs.rmSync(fifo, { force: true });
      fs.rmSync(marker, { force: true });
    }
  });

  test("an unref'd timer tear moved time past doesn't fire before stop", async () => {
    const fired: number[] = [];
    const box: { seen: number[] | null } = { seen: null };
    const h = drive(
      js<{ timer: { unref(): void } | null }, unknown>({
        runtime: builtins(),
        start: () => ({ timer: null }),
        act: (app) => {
          app.timer = setTimeout(() => fired.push(Date.now()), 10) as unknown as { unref(): void };
          app.timer.unref();
          return "armed";
        },
        observe: () => null,
        stop: (app) => {
          box.seen = [...fired];
          clearTimeout(app.timer as unknown as number);
        },
      }),
      "solo",
    );
    ok(await h.open());
    ok(await h.act({}));
    ok(await h.send({ op: "settle", node: "solo", nowNs: T + 50n * MS }));
    ok(await h.close());
    expect(box.seen).toEqual([]);
    expect(fired).toEqual([]);
  });
});

/** Bun's native clients: each would open its own socket. */
const CLIENTS: Record<string, () => unknown> = {
  "Bun.RedisClient": () => new B["RedisClient"]("redis://cache.internal:6379"),
  "Bun.redis": () => B["redis"].get("k"),
  "Bun.SQL": () => new B["SQL"]("postgres://db.internal:5432/app"),
  "Bun.sql": () => B["sql"]`select 1`,
  "Bun.postgres": () => B["postgres"]`select 1`,
  "Bun.S3Client": () => new B["S3Client"]({ bucket: "b", endpoint: "http://s3.internal" }),
  "Bun.s3": () => B["s3"].file("k"),
};

describe("SF2: Bun's native network clients fail as unhooked-traffic", () => {
  const originals = Object.fromEntries(["SQL", "sql", "postgres", "RedisClient", "redis", "S3Client", "s3"].map((k) => [k, B[k]]));
  for (const api of Object.keys(CLIENTS)) {
    test(`${api}`, async () => {
      const h = track(drive(js<null, string>({ runtime: builtins(), start: () => null, act: (_app, a) => swallow(CLIENTS[a]!) }), "solo"));
      ok(await h.open());
      const r = failed(await h.act(api));
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toStartWith(`solo: ${api}`);
    });
  }

  test("instanceof checks against the guarded client classes aren't escapes", async () => {
    // Bun.SQL has no prototype, so instanceof throws a TypeError on it even unguarded.
    const check = () =>
      ["RedisClient", "SQL", "S3Client"].map((k) => {
        try {
          return ({}) instanceof B[k];
        } catch (e) {
          return (e as Error).name;
        }
      });
    const unguarded = check();
    expect(unguarded[0]).toBe(false);
    expect(unguarded[2]).toBe(false);
    const h = track(drive(js<null, string>({ runtime: builtins(), start: () => null, act: check }), "solo"));
    ok(await h.open());
    expect(ok(await h.act("instanceof")).result).toEqual(unguarded);
    ok(await h.send({ op: "settle", node: "solo", nowNs: T + 50n * MS }));
  });

  test("restored after the trial", async () => {
    const h = drive(js({ runtime: builtins(), start: () => null }), "solo");
    ok(await h.open());
    ok(await h.close());
    for (const [k, v] of Object.entries(originals)) expect(B[k]).toBe(v);
  });
});

describe("N1: a direct JsPlatform.open that fails cleans up after itself", () => {
  test("hooks, env and the network target are released", async () => {
    const runtime = builtins();
    const clock = createVirtualClock(T);
    const p = new JsPlatform({
      runtime,
      env: () => ({ TEAR_N1_PROBE: "set" }),
      start: () => {
        throw new Error("start failed");
      },
    });
    runtime.install(7n, clock);
    const req = { op: "open" as const, seed: 7n, nowNs: T, nodes: ["solo"], urls: URLS, dataDir: "/tmp/opencode", bug: null, restart: false };
    await expect(p.open(req, runtime, clock)).rejects.toThrow("start failed");
    expect(process.env["TEAR_N1_PROBE"]).toBeUndefined();
    expect(hooksInstalled()).toBe(false);
  });
});

describe("N2: preload takes URLs", () => {
  test("a URL is its file path, before tear's preloads", () => {
    const url = new URL("./fixtures/user-preload/my-preload.ts", import.meta.url);
    const h = js({ runtime: builtins(), start: () => null, preload: [url, "./other.ts"] });
    expect(h.preload).toEqual([join(import.meta.dir, "fixtures", "user-preload", "my-preload.ts"), "./other.ts", ...JS_PRELOAD]);
  });
});

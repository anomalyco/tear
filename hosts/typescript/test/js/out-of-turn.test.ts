/**
 * While a trial is open, a node's code that runs between its turns (a leaked callback, a late
 * `import()` finishing after the reply) must never reach the real network: every way out fails
 * at once as `unhooked-traffic`, and the trial fails on the node's next request even when the app
 * swallows the error.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { join } from "node:path";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { SystemFailure } from "../../src/system/index.ts";
import { hooksInstalled } from "../../src/system/hooks.ts";
import { T, URLS, drive, failed, ok, spawnHost } from "./helpers.ts";

const realFetch = globalThis.fetch;

/** Each way out, called with no turn running; the app keeps the error (or swallows it). */
const WAYS: Record<string, () => Promise<unknown>> = {
  fetch: () => fetch("http://llm.tear.test/v1/chat"),
  "node:http request": async () => (await import("node:http")).request("http://llm.tear.test/v1/chat").end(),
  WebSocket: async () => new WebSocket("ws://server.tear.test/ws"),
  "Bun.connect": async () => Bun.connect({ hostname: "llm.tear.test", port: 80, socket: { data() {} } }),
  "undici fetch": async () => (await import("undici" as string)).fetch("http://127.0.0.1:1/"),
  "node-fetch": async () => (await import("node-fetch" as string)).default("http://127.0.0.1:1/"),
};

interface App {
  leak(way: string, swallow: boolean): Promise<unknown>;
}

function host() {
  return drive(
    js<App, string>({
      runtime: builtins(),
      start: () => ({
        leak: (way, swallow) => {
          const p = WAYS[way]!();
          return swallow ? p.catch(() => "swallowed") : p;
        },
      }),
      act: () => "ok",
      observe: () => "observed",
    }),
    "solo",
  );
}

let current: ReturnType<typeof host> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

describe("js(): traffic between turns fails loudly as unhooked-traffic", () => {
  for (const way of Object.keys(WAYS)) {
    test(`${way} after a turn fails at once, never reaching the network`, async () => {
      const h = (current = host());
      ok(await h.open());
      ok(await h.act("first"));
      const err = await h.host.appInstance!.leak(way, false).then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(SystemFailure);
      expect((err as SystemFailure).kind).toBe("unhooked-traffic");
      expect((err as SystemFailure).message).toContain("while no turn is active");
      // Reported on the node's next request too.
      const r = failed(await h.act("next"));
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toContain("while no turn is active");
      ok(await h.act("after"));
    });

    test(`${way} after a turn, swallowed by the app, fails the next settle`, async () => {
      const h = (current = host());
      ok(await h.open());
      ok(await h.act("first"));
      expect(await h.host.appInstance!.leak(way, true)).toBe("swallowed");
      const r = failed(await h.settle());
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toStartWith(`solo: `);
    });
  }

  test("a host without observe still fails its settle", async () => {
    const h = (current = drive(
      js<App, string>({
        runtime: builtins(),
        start: () => ({ leak: () => fetch("http://llm.tear.test/").catch(() => "swallowed") }),
        act: () => "ok",
      }),
      "solo",
    ));
    ok(await h.open());
    expect(await h.host.appInstance!.leak("fetch", true)).toBe("swallowed");
    expect(failed(await h.settle()).error.kind).toBe("unhooked-traffic");
  });

  test("outside a trial the network is the real one again", async () => {
    const h = host();
    ok(await h.open());
    ok(await h.close());
    expect(hooksInstalled()).toBe(false);
    expect(globalThis.fetch).toBe(realFetch);
  });
});

describe("js(): traffic between turns in a host process started with the preloads", () => {
  test.skipIf(process.platform === "win32")("a leaked callback's fetch, node:net, node:tls and node:dns fail the next request", async () => {
    const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
    const { rawNet } = await import("../../src/js/index.ts");
    const fifo = "/tmp/opencode/tear-out-of-turn.fifo";
    fs.rmSync(fifo, { force: true });
    rawNet.spawnSync!(["mkfifo", fifo]);
    const writer = fs.openSync(fifo, fs.constants.O_RDWR);
    const h = spawnHost(join(import.meta.dir, "fixtures", "out-of-turn-host.ts"), [fifo]);
    const act = (action: unknown) => h.send({ op: "act", node: "solo", nowNs: T, action, schedules: {} });
    try {
      expect((await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false })).ok).toBe(true);
      const results: Record<string, string> = {};
      for (const way of ["fetch", "node:net connect", "node:tls connect", "node:dns lookup"]) {
        expect((await act({ arm: way })).ok).toBe(true);
        fs.writeSync(writer, "x");
        // The callback fires in the host while no request runs (none is sent meanwhile).
        await Bun.sleep(250);
        const r = await act({});
        results[way] = r.ok ? "escaped" : `${r.error.kind}: ${r.error.message.split(" while")[0]}`;
        // The host is fine again afterwards.
        expect((await act({})).ok).toBe(true);
      }
      expect(results).toEqual({
        fetch: "unhooked-traffic: solo: outbound fetch to http://llm.tear.test/v1/chat",
        "node:net connect": "unhooked-traffic: solo: outbound node:net connect to redis.internal:6379",
        "node:tls connect": "unhooked-traffic: solo: outbound node:tls connect to api.example.com:443",
        "node:dns lookup": "unhooked-traffic: solo: outbound node:dns lookup to DNS llm.tear.test",
      });
      await h.send({ op: "close" });
      expect(await h.exit()).toBe(0);
    } finally {
      fs.closeSync(writer);
      fs.rmSync(fifo, { force: true });
    }
  });
});

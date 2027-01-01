/** `node:dns` `lookup("localhost")` under `js()`: answered in the process, while every other lookup stays refused. */
import { createRequire } from "node:module";
import { join } from "node:path";
import { describe, expect, test } from "bun:test";
import { builtins } from "../../src/builtins/index.ts";
import { js } from "../../src/js/index.ts";
import { T, URLS, drive, failed, msg, ok, spawnHost, spawnNodeHost } from "./helpers.ts";

const dns = createRequire(import.meta.url)("node:dns") as typeof import("node:dns");
const HOST = join(import.meta.dir, "fixtures", "localhost-host.ts");
const V4 = { address: "127.0.0.1", family: 4 };
const V6 = { address: "::1", family: 6 };

for (const engine of ["bun", "node"] as const) {
  describe(`node:dns lookup("localhost") on ${engine}`, () => {
    async function host() {
      const h = engine === "bun" ? spawnHost(HOST, [engine]) : spawnNodeHost(HOST, [engine]);
      const open = () => h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["server"], urls: URLS, dataDir: "/tmp/opencode/tear-localhost", bug: null, restart: false });
      return {
        open,
        opened: await open(),
        act: (probe: string) => h.send({ op: "act", node: "server", nowNs: T, action: probe, schedules: {} }),
        deliver: (m: ReturnType<typeof msg.request>) => h.send({ op: "turn", node: "server", nowNs: T, deliver: { ...m, seq: 1n }, schedules: {} }),
        close: () => h.send({ op: "close" }),
        exit: () => h.exit(),
      };
    }

    test("an app that looks it up to listen on it starts, and serves", async () => {
      const h = await host();
      ok(h.opened);
      const r = ok(await h.deliver(msg.request("client/0", "client", "server", "GET", "http://server.tear.test/")));
      expect(r.out).toMatchObject([{ kind: "response", status: 200, body: { text: "hi from 127.0.0.1" } }]);
      ok(await h.close());
      expect(await h.exit()).toBe(0);
    });

    test("every form answers with the loopback address, before any timer or I/O", async () => {
      const h = await host();
      ok(h.opened);
      const expected: Record<string, unknown> = {
        callback: ["127.0.0.1", 4],
        all: [[V4]],
        "upper case": ["127.0.0.1", 4],
        "family 4": ["127.0.0.1", 4],
        "family 6": ["::1", 6],
        "family IPv6": [[V6]],
        promises: V4,
        "promises all": [V4],
        promisify: V4,
        order: ["returned", "answer", "immediate"],
        "bad family": "ERR_INVALID_ARG_VALUE",
        "no callback": "ERR_INVALID_ARG_TYPE",
      };
      const results: Record<string, unknown> = {};
      for (const probe of Object.keys(expected)) results[probe] = ok(await h.act(probe)).result;
      expect(results).toEqual(expected);
      ok(await h.close());
      expect(await h.exit()).toBe(0);
    });

    test("other names, and resolvers that ask a DNS server for it, still fail the step", async () => {
      const h = await host();
      ok(h.opened);
      const messages: Record<string, string> = {};
      for (const probe of ["other name", "name under localhost", "resolver"]) {
        const r = failed(await h.act(probe));
        messages[probe] = `${r.error.kind}: ${r.error.message}`;
        await h.close();
        ok(await h.open());
      }
      expect(messages["other name"]).toStartWith("unhooked-traffic: server: node:dns lookup to DNS db.internal");
      expect(messages["name under localhost"]).toStartWith("unhooked-traffic: server: node:dns lookup to DNS localhost.example.com");
      expect(messages["resolver"]).toStartWith("unhooked-traffic: server: node:dns/promises resolve4 to DNS localhost");
      ok(await h.close());
      expect(await h.exit()).toBe(0);
    });
  });
}

test("between turns it's refused like any other lookup", async () => {
  const h = drive(js<{ leak(): void }, null>({ runtime: builtins(), start: () => ({ leak: () => dns.lookup("localhost", () => {}) }), act: () => null }), "solo");
  ok(await h.open());
  expect(() => h.host.appInstance!.leak()).toThrow("node:dns lookup to DNS localhost");
  expect(failed(await h.settle()).error.message).toStartWith("solo: outbound node:dns lookup to DNS localhost");
  await h.close();
});

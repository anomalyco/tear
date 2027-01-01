import { afterEach, describe, expect, test } from "bun:test";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { join } from "node:path";
import { T, URLS, drive, failed, ok, spawnHost } from "./helpers.ts";

/**
 * Each action reaches the outside world a way tear doesn't hook; the app swallows the error.
 * `node:net` is checked in a host process only: this test process links `node:net` (through the
 * channel code) before the wrappers exist, which a host started with the preloads never does.
 */
export const ESCAPES: Record<string, () => Promise<unknown> | unknown> = {
  "node:http request": async () => (await import("node:http")).request("http://example.com/x"),
  "node:http get": async () => (await import("node:http")).get({ hostname: "db.internal", port: 5432, path: "/" }),
  "node:http request over a peer's URL": async () => (await import("node:http")).request("http://u:p@server.tear.test/x", { hostname: "db.internal", port: "5432" }),
  "node:http request to a host that parses as a peer's": async () => (await import("node:http")).request({ hostname: "server.tear.test/x" }),
  "node:http request to an https URL": async () => (await import("node:http")).request("https://example.com/a"),
  "node:http request to a socket": async () => (await import("node:http")).request("http://server.tear.test/x", { socketPath: "/run/db.sock" }),
  "node:https request": async () => (await import("node:https")).request("https://api.example.com/v1"),
  "node:dgram createSocket": async () => (await import("node:dgram")).createSocket("udp4"),
  "node:child_process spawn": async () => (await import("node:child_process")).spawn("git", ["status"]),
  "node:child_process execSync": async () => (await import("node:child_process")).execSync("ls"),
  "Bun.connect": () => Bun.connect({ hostname: "localhost", port: 5432, socket: { data() {} } }),
  "Bun.listen": () => Bun.listen({ hostname: "0.0.0.0", port: 7000, socket: { data() {} } }),
  "Bun.spawn": () => Bun.spawn(["git", "status"]),
  "Bun.spawnSync": () => Bun.spawnSync(["ls"]),
  WebSocket: () => new WebSocket("ws://elsewhere.test/ws"),
  XMLHttpRequest: () =>
    new Promise((resolve, reject) => {
      const x = new (globalThis as unknown as { XMLHttpRequest: new () => { onerror: () => void; onload: () => void; status: number; open(m: string, u: string): void; send(): void } }).XMLHttpRequest();
      x.onerror = () => reject(new Error("xhr failed"));
      x.onload = () => resolve(x.status);
      x.open("GET", "http://elsewhere.test/data");
      x.send();
    }),
  "Bun.$": () => Bun.$`git status`,
  Worker: () => new Worker("./worker.js"),
};

const DESTINATIONS: Record<string, string> = {
  "node:http request": "http://example.com/x",
  "node:http get": "http://db.internal:5432/",
  "node:http request over a peer's URL": "http://db.internal:5432/x",
  "node:http request to a host that parses as a peer's": "http://server.tear.test%2Fx:80/",
  "node:http request to an https URL": "https://example.com/a",
  "node:http request to a socket": "unix:/run/db.sock",
  "node:https request": "https://api.example.com/v1",
  "node:net connect": "redis.internal:6379",
  "node:child_process spawn": "git status",
  "Bun.connect": "localhost:5432",
  "Bun.listen": "0.0.0.0:7000",
  "Bun.spawn": "git status",
  WebSocket: "ws://elsewhere.test/ws",
  "Bun.$": "git status",
  Worker: "./worker.js",
};

/** The API an escape names, where it isn't the case's own name. */
const NAMED: Record<string, string> = {
  XMLHttpRequest: "fetch",
  "node:http request over a peer's URL": "node:http request",
  "node:http request to a host that parses as a peer's": "node:http request",
  "node:http request to an https URL": "node:http request",
  "node:http request to a socket": "node:http request",
};

function host() {
  return drive(
    js<null, { api: string }>({
      runtime: builtins(),
      start: () => null,
      act: async (_app, a) => {
        try {
          await ESCAPES[a.api]!();
          return "escaped";
        } catch (err) {
          return `caught ${(err as Error).name}`;
        }
      },
    }),
    "solo",
  );
}

let current: ReturnType<typeof host> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

describe("js(): everything that escapes fails as unhooked-traffic", () => {
  for (const api of Object.keys(ESCAPES)) {
    test(`${api}`, async () => {
      const h = (current = host());
      ok(await h.open());
      const r = failed(await h.act({ api }));
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toStartWith(`solo: ${NAMED[api] ?? api}`);
      if (DESTINATIONS[api] !== undefined) expect(r.error.message).toContain(`to ${DESTINATIONS[api]} `);
    });
  }

  test("outside a trial the built-ins are themselves again", async () => {
    const { spawnSync } = await import("node:child_process");
    expect(spawnSync(process.execPath, ["-e", ""]).status).toBe(0);
    expect(Bun.spawnSync([process.execPath, "-e", ""]).exitCode).toBe(0);
  });
});

describe("js(): escapes in a host process started with the preloads", () => {
  test("node:net, node:tls and the rest fail as unhooked-traffic; fetch to a peer still works", async () => {
    const h = spawnHost(join(import.meta.dir, "fixtures", "escape-host.ts"));
    const opened = await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false });
    expect(opened.ok).toBe(true);
    const results: Record<string, string> = {};
    for (const api of [
      "node:net connect",
      "node:net createConnection",
      "node:net Socket.connect",
      "node:tls connect",
      "node:http request",
      "node:child_process spawn",
      "node:worker_threads Worker",
      "Bun.connect",
      "Bun.spawn",
      "WebSocket",
    ]) {
      const r = await h.send({ op: "act", node: "solo", nowNs: T, action: { api }, schedules: {} });
      results[api] = r.ok ? "escaped" : `${r.error.kind}: ${r.error.message.split(" escapes")[0]}`;
    }
    const peer = await h.send({ op: "act", node: "solo", nowNs: T, action: { api: "peer" }, schedules: {} });
    await h.send({ op: "close" });
    expect(await h.exit()).toBe(0);
    expect(results).toEqual({
      "node:net connect": "unhooked-traffic: solo: node:net connect to redis.internal:6379",
      "node:net createConnection": "unhooked-traffic: solo: node:net createConnection to db.internal:5432",
      "node:net Socket.connect": "unhooked-traffic: solo: node:net Socket.connect to cache.internal:11211",
      "node:worker_threads Worker": "unhooked-traffic: solo: node:worker_threads Worker to ./worker.js",
      "node:tls connect": "unhooked-traffic: solo: node:tls connect to api.example.com:443",
      "node:http request": "unhooked-traffic: solo: node:http request to http://example.com/x",
      "node:child_process spawn": "unhooked-traffic: solo: node:child_process spawn to git status",
      "Bun.connect": "unhooked-traffic: solo: Bun.connect to localhost:5432",
      "Bun.spawn": "unhooked-traffic: solo: Bun.spawn to git status",
      WebSocket: "unhooked-traffic: solo: WebSocket to ws://elsewhere.test/ws",
    });
    expect(peer.ok && peer.out.map((m) => `${m.kind} ${m.to}`)).toEqual(["request server"]);
  });
});

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fetchRefusedError, refusalOf } from "../../src/js/http-reset.ts";
import type { Message } from "../../src/system/index.ts";
import { NODE, NODE_IMPORTS, T, URLS, msg, ok, spawnHost, spawnNodeHost } from "./helpers.ts";

const FETCH_RESET = join(import.meta.dir, "fixtures", "fetch-reset.ts");
const WINDOWS_ERRNO = join(import.meta.dir, "fixtures", "windows-errno-preload.ts");
for (const [engine, bin, spawn] of [["node", NODE, spawnNodeHost], ["bun", process.execPath, spawnHost]] as const) {
  test(`${engine}: a fetch whose peer resets the connection fails with the engine's error code (#314)`, async () => {
    const native = JSON.parse(execFileSync(bin, [FETCH_RESET, "native"], { encoding: "utf8" })).seen;
    const h = spawn(FETCH_RESET);
    let seq = 0n;
    const deliver = (m: ReturnType<typeof msg.reset>) => h.send({ op: "turn", node: "client", nowNs: T, deliver: { ...m, seq: ++seq }, schedules: {} });
    try {
      ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["client"], urls: URLS, dataDir: "/tmp", bug: null, restart: false }));
      ok(await h.send({ op: "act", node: "client", nowNs: T, action: "start", schedules: {} }));
      ok(await deliver(msg.reset("client/0", "server", "client", "cut")));
      ok(await deliver(msg.streamHead("client/1", "server", "client", { "content-type": "text/plain" })));
      ok(await deliver(msg.chunk("client/1", "server", "client", "a")));
      ok(await deliver(msg.reset("client/1", "server", "client", "cut")));
      expect(ok(await h.send({ op: "act", node: "client", nowNs: T, action: "seen", schedules: {} })).result).toEqual(native);
      ok(await h.send({ op: "close" }));
    } finally {
      await h.exit();
    }
  });

  test(`${engine}: a request to a peer that isn't serving is refused, as on the engine (#314)`, async () => {
    const native = JSON.parse(execFileSync(bin, [FETCH_RESET, "native"], { encoding: "utf8" })).refused;
    const hosts = { client: spawn(FETCH_RESET), server: spawn(FETCH_RESET) };
    const seq = { client: 0n, server: 0n };
    const deliver = async (m: Message) => {
      const node = m.to as keyof typeof hosts;
      return ok(await hosts[node].send({ op: "turn", node, nowNs: T, deliver: { ...m, seq: ++seq[node] }, schedules: {} })).out;
    };
    try {
      for (const node of ["client", "server"] as const) {
        ok(await hosts[node].send({ op: "open", seed: 1n, nowNs: T, nodes: [node], urls: URLS, dataDir: "/tmp", bug: null, restart: false }));
      }
      const requests = ok(await hosts.client.send({ op: "act", node: "client", nowNs: T, action: "refused", schedules: {} })).out;
      expect(requests.map((m) => m.kind)).toEqual(["request", "request", "request", "request"]);
      for (const request of requests) for (const reset of await deliver(request)) await deliver(reset);
      expect(ok(await hosts.client.send({ op: "act", node: "client", nowNs: T, action: "seen", schedules: {} })).result).toEqual(native);
      for (const host of Object.values(hosts)) ok(await host.send({ op: "close" }));
    } finally {
      for (const host of Object.values(hosts)) await host.exit();
    }
  });

  test(`${engine}: a refused request has libuv's errno on Windows (#314)`, async () => {
    const h = engine === "bun"
      ? spawnHost(FETCH_RESET, [], undefined, [WINDOWS_ERRNO])
      : spawnNodeHost(FETCH_RESET, [], undefined, ["--import", pathToFileURL(WINDOWS_ERRNO).href, ...NODE_IMPORTS]);
    let seq = 0n;
    try {
      ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["client"], urls: URLS, dataDir: "/tmp", bug: null, restart: false }));
      const requests = ok(await h.send({ op: "act", node: "client", nowNs: T, action: "refused", schedules: {} })).out;
      for (const { conn } of requests) {
        const deliver = { conn, from: "server", to: "client", kind: "reset", reason: "server isn't serving", refused: true, seq: ++seq } as const;
        ok(await h.send({ op: "turn", node: "client", nowNs: T, deliver, schedules: {} }));
      }
      const refused = { code: "ECONNREFUSED", errno: -4078, syscall: "connect", address: "127.0.0.1", port: "PORT" };
      const fetched = engine === "bun" ? { code: "ECONNREFUSED", cause: null } : { cause: refused };
      expect(ok(await h.send({ op: "act", node: "client", nowNs: T, action: "seen", schedules: {} })).result).toMatchObject({
        "fetch GET": fetched,
        "fetch POST": fetched,
        "http GET": [refused, "close"],
        "http POST": [refused, "close"],
      });
      ok(await h.send({ op: "close" }));
    } finally {
      await h.exit();
    }
  });

  test(`${engine}: a serving peer whose body fails with the notServing text still reports a reset, not ECONNREFUSED`, async () => {
    const hosts = { client: spawn(FETCH_RESET), server: spawn(FETCH_RESET) };
    const seq = { client: 0n, server: 0n };
    const deliver = async (m: Message) => {
      const node = m.to as keyof typeof hosts;
      return ok(await hosts[node].send({ op: "turn", node, nowNs: T, deliver: { ...m, seq: ++seq[node] }, schedules: {} })).out;
    };
    try {
      for (const node of ["client", "server"] as const) {
        ok(await hosts[node].send({ op: "open", seed: 1n, nowNs: T, nodes: [node], urls: URLS, dataDir: "/tmp", bug: null, restart: false }));
      }
      ok(await hosts.server.send({ op: "act", node: "server", nowNs: T, action: "serve-spoof", schedules: {} }));
      const requests = ok(await hosts.client.send({ op: "act", node: "client", nowNs: T, action: "spoof-send", schedules: {} })).out;
      expect(requests.map((m) => m.kind)).toEqual(["request", "request"]);
      for (const request of requests) for (const reset of await deliver(request)) await deliver(reset);
      expect(ok(await hosts.server.send({ op: "act", node: "server", nowNs: T, action: "hits", schedules: {} })).result).toBe(2);
      const seen = ok(await hosts.client.send({ op: "act", node: "client", nowNs: T, action: "seen", schedules: {} })).result as {
        fetch: { code: string | null; cause: { code: string | null } | null };
        http: [{ code: string | null; message: string | null }, string];
      };
      if (engine === "bun") {
        expect(seen.fetch.code).toBe("ECONNRESET");
      } else {
        expect(seen.fetch.cause?.code).toBe("UND_ERR_SOCKET");
      }
      expect(seen.http[0]).toEqual({ code: "ECONNRESET", message: "socket hang up" });
      ok(await hosts.server.send({ op: "act", node: "server", nowNs: T, action: "stop-spoof", schedules: {} }));
      for (const host of Object.values(hosts)) ok(await host.send({ op: "close" }));
    } finally {
      for (const host of Object.values(hosts)) await host.exit();
    }
  });
}

test("fetchRefusedError uses protocol default ports and literal IP addresses", () => {
  const cases = [
    ["http://server.tear.test/x", "127.0.0.1", 80],
    ["https://server.tear.test/x", "127.0.0.1", 443],
    ["http://[::1]:8443/x", "::1", 8443],
    ["https://[::1]/x", "::1", 443],
    ["http://127.0.0.2:9000/x", "127.0.0.2", 9000],
    ["http://../x", "127.0.0.1", 80],
  ] as const;
  for (const [url, address, port] of cases) {
    const err = fetchRefusedError("refused", url, "node");
    const refusal = refusalOf(err) as (Error & { code: string; address: string; port: number }) | undefined;
    expect(refusal?.code).toBe("ECONNREFUSED");
    expect(refusal?.address).toBe(address);
    expect(refusal?.port).toBe(port);
    expect(refusal?.message).toBe(`connect ECONNREFUSED ${address}:${port}`);
  }
});

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { NODE, T, URLS, msg, ok, spawnHost, spawnNodeHost } from "./helpers.ts";

const FETCH_RESET = join(import.meta.dir, "fixtures", "fetch-reset.ts");
for (const [engine, bin, spawn] of [["node", NODE, spawnNodeHost], ["bun", process.execPath, spawnHost]] as const) {
  test(`${engine}: a fetch whose peer resets the connection fails with the engine's error code (#314)`, async () => {
    const native = JSON.parse(execFileSync(bin, [FETCH_RESET, "native"], { encoding: "utf8" }));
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
}

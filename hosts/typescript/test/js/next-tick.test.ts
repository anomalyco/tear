import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { NODE, ok, spawnHost, spawnNodeHost, T, URLS } from "./helpers.ts";

const fixture = join(import.meta.dir, "fixtures", "next-tick.ts");
for (const [engine, bin, spawn] of [["node", NODE, spawnNodeHost], ["bun", process.execPath, spawnHost]] as const) {
  test(`${engine}: nextTicks inside a virtual immediate run in native order (#327)`, async () => {
    const native = JSON.parse(execFileSync(bin, [fixture, "native"], { encoding: "utf8" }));
    expect(native).toEqual([
      "first", "tick", "second tick", "nested tick", "promise", "microtask", "promise from tick",
      "tick from promise", "late tick", "second", "tick first", "promise second", "nested immediate",
    ]);
    const h = spawn(fixture);
    try {
      ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["app"], urls: URLS, dataDir: "/tmp", bug: null, restart: false }));
      ok(await h.send({ op: "act", node: "app", nowNs: T, action: null, schedules: {} }));
      expect(ok(await h.send({ op: "settle", node: "app", nowNs: T })).result).toEqual(native);
      ok(await h.send({ op: "close" }));
    } finally {
      await h.exit();
    }
  });
}

import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { NODE, ok, spawnHost, spawnNodeHost, T, URLS } from "./helpers.ts";

const MS = 1_000_000n;
const fixture = join(import.meta.dir, "fixtures", "next-tick.ts");
for (const [engine, bin, spawn] of [["node", NODE, spawnNodeHost], ["bun", process.execPath, spawnHost]] as const) {
  for (const kind of ["immediate", "timeout 0", "timeout 10", "message"]) {
    test(`${engine}: nextTicks inside a virtual ${kind} callback run in native order (#327)`, async () => {
      const native = JSON.parse(execFileSync(bin, [fixture, "native", kind], { encoding: "utf8" }));
      expect(native).toEqual([
        "first", "tick", "second tick", "nested tick", "promise", "microtask", "promise from tick",
        "tick from promise", "late tick", "second", "tick first", "promise second", "nested callback",
      ]);
      const h = spawn(fixture);
      try {
        ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["app"], urls: URLS, dataDir: "/tmp", bug: null, restart: false }));
        ok(await h.send({ op: "act", node: "app", nowNs: T, action: kind, schedules: {} }));
        let now = T;
        if (kind === "timeout 10") {
          for (now of [T + 10n * MS, T + 20n * MS]) ok(await h.send({ op: "turn", node: "app", nowNs: now, timers: true, schedules: {} }));
        }
        expect(ok(await h.send({ op: "settle", node: "app", nowNs: now })).result).toEqual(native);
        ok(await h.send({ op: "close" }));
      } finally {
        await h.exit();
      }
    });
  }
}

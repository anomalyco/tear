import { describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { effect } from "../../src/effect/index.ts";
import "../../src/system/preload-builtins.ts";
import { createVirtualClock } from "../../src/system/contract.ts";
import { TEAR_EPOCH_NS } from "../../src/system/index.ts";

// Through `require`, never a static import: that's the module object the hooks wrap.
const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");
const T = TEAR_EPOCH_NS;
const MS = 1_000_000n;

describe("effect({ patchBuiltins: true }): purge (an evicted node)", () => {
  test("drops its unref'd timers: none fires once the node wakes past their due time", async () => {
    const rt = effect({ patchBuiltins: true });
    const clock = createVirtualClock(T);
    rt.install(1n, clock);
    try {
      const fired: string[] = [];
      const ran = await rt.run(
        "b",
        () => {
          setTimeout(() => fired.push("timeout"), 50).unref();
          const iv = setInterval(() => fired.push("interval"), 20);
          iv.unref();
          return "armed";
        },
        clock.nowNs(),
      );
      expect(ran).toEqual({ done: true, value: "armed" });
      rt.purge("b");
      clock.setNowNs(T + 100n * MS);
      expect(await rt.run("b", () => "woke", clock.nowNs())).toEqual({ done: true, value: "woke" });
      expect(fired).toEqual([]);
      // The node still runs timers of its own after the purge.
      const after = await rt.run("b", () => new Promise<string>((resolve) => setTimeout(() => resolve("fresh"), 0)), clock.nowNs());
      expect(after).toEqual({ done: true, value: "fresh" });
    } finally {
      rt.uninstall();
    }
  });

  test("drops the local I/O it had in flight: the evicted node is quiet", async () => {
    const rt = effect({ patchBuiltins: true });
    const clock = createVirtualClock(T);
    rt.install(1n, clock);
    try {
      await rt.run("b", () => "up", clock.nowNs());
      let read: Promise<unknown> | undefined;
      await rt.within("b", async () => {
        read = fs.promises.readFile(import.meta.path);
      });
      expect(rt.pendingLocalIo("b")).toBe(1);
      rt.purge("b");
      expect(rt.pendingLocalIo("b")).toBe(0);
      expect(rt.quiet("b").idle).toBe(true);
      await read;
    } finally {
      rt.uninstall();
    }
  });
});

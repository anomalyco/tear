/** Stage 3 builtins(): local file I/O drained before quiet, and unref'd timers. */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { js } from "../../src/js/index.ts";
import { type BuiltinsRuntime, builtins } from "../../src/builtins/index.ts";
import { MS, T, drive, json, ok } from "./helpers.ts";

const DIR = "/tmp/opencode/tear-3b-local-io";
const BIG = join(DIR, "big.bin");
const fsp = createRequire(import.meta.url)("node:fs/promises") as typeof import("node:fs/promises");

beforeAll(() => {
  mkdirSync(DIR, { recursive: true });
  writeFileSync(BIG, Buffer.alloc(64 * 1024 * 1024, 7));
});
afterAll(() => rmSync(DIR, { recursive: true, force: true }));

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

describe("builtins(): local file I/O is drained before the node is quiet", () => {
  function host(runtime: BuiltinsRuntime) {
    return track(
      drive(
        js<null, { kind: string }>({
          runtime,
          start: () => null,
          act: async (_app, a) => {
            if (a.kind === "fs") {
              // Several reads in a row, each on the thread pool: far more than two macrotasks.
              let size = 0;
              for (let i = 0; i < 4; i++) size += (await fsp.readFile(BIG)).length;
              void fetch(`http://server.tear.test/size/${size}`).catch(() => {});
            }
            if (a.kind === "bun-file") {
              const text = await Bun.file(BIG).arrayBuffer();
              await Bun.write(join(DIR, "copy.bin"), text);
              void fetch(`http://server.tear.test/copied/${(await Bun.file(join(DIR, "copy.bin")).bytes()).length}`).catch(() => {});
            }
            return "started";
          },
        }),
        "client",
      ),
    );
  }

  test("node:fs/promises: the request sent after the reads goes out in the same reply", async () => {
    const runtime = builtins();
    const h = host(runtime);
    ok(await h.open());
    const r = ok(await h.act({ kind: "fs" }));
    expect(r.result).toBe("started");
    expect(json(r.out).map((m: { url: string }) => m.url)).toEqual([`http://server.tear.test/size/${4 * 64 * 1024 * 1024}`]);
    expect(runtime.pendingLocalIo("client")).toBe(0);
  });

  test("Bun.file and Bun.write count as local I/O too", async () => {
    const runtime = builtins();
    const h = host(runtime);
    ok(await h.open());
    const r = ok(await h.act({ kind: "bun-file" }));
    expect(json(r.out).map((m: { url: string }) => m.url)).toEqual([`http://server.tear.test/copied/${64 * 1024 * 1024}`]);
  });
});

describe("builtins(): unref'd timers never make time move", () => {
  test("an unref'd interval doesn't pin nextTimerNs, a ref'd one does; ref() brings it back", async () => {
    const runtime = builtins();
    const fired: number[] = [];
    let cleanup: { unref(): unknown; ref(): unknown; hasRef(): boolean } | null = null;
    const h = track(
      drive(
        js<null, { kind: string }>({
          runtime,
          start: () => null,
          act: (_app, a) => {
            if (a.kind === "unref") {
              cleanup = setInterval(() => fired.push(Date.now()), 100) as unknown as typeof cleanup;
              cleanup!.unref();
              return cleanup!.hasRef();
            }
            if (a.kind === "ref") {
              cleanup!.ref();
              return cleanup!.hasRef();
            }
            if (a.kind === "work") setTimeout(() => fired.push(-Date.now()), 250);
            return fired.splice(0);
          },
        }),
        "client",
      ),
    );
    ok(await h.open());
    const u = ok(await h.act({ kind: "unref" }));
    expect(u.result).toBe(false);
    expect(u.nextTimerNs).toBeNull();
    // Time that moves for another reason fires the unref'd timer as it passes its due times.
    const w = ok(await h.act({ kind: "work" }));
    expect(w.nextTimerNs).toBe(T + 250n * MS);
    ok(await h.timers(T + 250n * MS));
    const ms = Number(T / MS);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([ms + 100, ms + 200, -(ms + 250)]);
    const r = ok(await h.act({ kind: "ref" }));
    expect(r.result).toBe(true);
    expect(r.nextTimerNs).toBe(T + 300n * MS);
  });
});

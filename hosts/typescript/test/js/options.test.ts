/** `js()`'s `engine`, `runtime`, `stop` and `preload` options, and `fs.close(fd, undefined)`. */
import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { JS_PRELOAD, js, rawNet } from "../../src/js/index.ts";
import { BuiltinsRuntime, builtins } from "../../src/builtins/index.ts";
import { effect } from "../../src/effect/index.ts";
import { appOpenedFds, hooksInstalled } from "../../src/system/hooks.ts";
import { MS, T, drive, failed, ok } from "./helpers.ts";

const realFetch = globalThis.fetch;
const fs = createRequire(import.meta.url)("node:fs") as typeof import("node:fs");

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = <H extends ReturnType<typeof drive>>(h: H): H => (open.push(h), h);

describe("js({ engine, runtime })", () => {
  test("runtime defaults to builtins() and engine to bun", () => {
    const h = js({ start: () => null });
    expect(h.runtime).toBeInstanceOf(BuiltinsRuntime);
    expect((h.runtime as BuiltinsRuntime).kind).toBe("builtins");
    expect(h.platform().runtime).toBe(h.runtime);
    expect(h.engine).toBe("bun");
  });

  test("a given runtime and engine are kept", () => {
    const runtime = effect({ patchBuiltins: true });
    const h = js({ engine: "node", runtime, start: () => null });
    expect(h.engine).toBe("node");
    expect(h.runtime).toBe(runtime);
    expect(js({ engine: "bun", start: () => null }).engine).toBe("bun");
  });

  test("an engine other than bun or node is refused", () => {
    for (const bad of ["deno", "", 1, null]) {
      expect(() => js({ engine: bad as unknown as "bun", start: () => null })).toThrow(/^js\(\{ engine \}\): engine must be "bun" or "node", got /);
    }
  });

  test("a host with no runtime runs its app on builtins()' clock", async () => {
    const h = track(drive(js<null, string>({ start: () => null, act: () => Date.now() }), "solo"));
    ok(await h.open());
    expect(ok(await h.act("now")).result).toBe(Number(T / MS));
    ok(await h.close());
  });
});

describe("js({ stop })", () => {
  test("stop gets the app on close, with the hooks still in place", async () => {
    const calls: unknown[] = [];
    const h = track(
      drive(
        js<{ id: number }>({
          runtime: builtins(),
          start: () => ({ id: 42 }),
          stop: (app, ctx) => {
            calls.push({ id: app.id, node: ctx.node, hooked: hooksInstalled(), now: Date.now() });
          },
        }),
        "solo",
      ),
    );
    ok(await h.open());
    expect(calls).toEqual([]);
    ok(await h.close());
    expect(calls).toEqual([{ id: 42, node: "solo", hooked: true, now: Number(T / MS) }]);
    // Once: the trial is over, so closing again stops nothing.
    expect(failed(await h.close()).error.kind).toBe("not-open");
    expect(calls.length).toBe(1);
  });

  test("a warm re-open stops the previous trial's app", async () => {
    let n = 0;
    const stopped: number[] = [];
    const h = track(drive(js<number>({ runtime: builtins(), start: () => ++n, stop: (app) => void stopped.push(app) }), "solo"));
    ok(await h.open());
    ok(await h.open());
    expect(stopped).toEqual([1]);
    ok(await h.close());
    expect(stopped).toEqual([1, 2]);
  });

  test("a stop that throws fails the close, and teardown still finishes", async () => {
    const h = drive(
      js<null>({
        runtime: builtins(),
        start: () => null,
        stop: async () => {
          throw new Error("db pool refused to close");
        },
      }),
      "solo",
    );
    ok(await h.open());
    const r = failed(await h.close());
    expect(r.error.message).toContain("db pool refused to close");
    expect(hooksInstalled()).toBe(false);
    expect(globalThis.fetch).toBe(realFetch);
    // The host is usable again.
    ok(await h.open());
    failed(await h.close());
    expect(hooksInstalled()).toBe(false);
  });

  test("an app that never started isn't stopped", async () => {
    const stopped: unknown[] = [];
    const h = drive(
      js<null>({
        runtime: builtins(),
        start: () => {
          throw new Error("boom");
        },
        stop: (app) => void stopped.push(app),
      }),
      "solo",
    );
    expect(failed(await h.open()).error.message).toContain("boom");
    expect(stopped).toEqual([]);
    expect(hooksInstalled()).toBe(false);
  });
});

const FIX = join(import.meta.dir, "fixtures", "user-preload");

describe("js({ preload })", () => {
  test("the host's preloads come before tear's, without repeats", () => {
    expect(js({ runtime: builtins(), start: () => null }).preload).toEqual([...JS_PRELOAD]);
    expect(js({ runtime: builtins(), start: () => null, preload: ["./my-preload.ts"] }).preload).toEqual([
      "./my-preload.ts",
      "@tear/host/preload",
      "@tear/host/js",
    ]);
    expect(
      js({ runtime: builtins(), start: () => null, preload: ["@tear/host/js", "./a.ts", "./a.ts", "@tear/host/preload", "./b.ts"] }).preload,
    ).toEqual(["./a.ts", "./b.ts", "@tear/host/preload", "@tear/host/js"]);
  });

  test("a host process started with them runs the host's preload first", async () => {
    const host = js({ runtime: builtins(), start: () => null, preload: ["./my-preload.ts"] });
    const pkg = dirname(dirname(import.meta.dir));
    const args = host.preload.flatMap((p) => ["--preload", p.startsWith(".") ? join(FIX, p) : Bun.resolveSync(p, pkg)]);
    const proc = rawNet.spawn!(["bun", ...args, join(FIX, "host.ts")], { stdout: "pipe", stderr: "pipe" }) as unknown as {
      stdout: ReadableStream<Uint8Array>;
      stderr: ReadableStream<Uint8Array>;
      exited: Promise<number>;
    };
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    expect(err).toBe("");
    expect(code).toBe(0);
    expect(JSON.parse(out.trim())).toEqual({ user: { ranBeforeTear: true }, tear: true });
  });
});

describe("fs.close(fd, undefined)", () => {
  test("settles within the turn and forgets the descriptor", async () => {
    const file = join(tmpdir(), "tear-fs-close-undefined.txt");
    fs.writeFileSync(file, "x");
    const h = track(
      drive(
        js<null, string>({
          runtime: builtins(),
          start: () => null,
          act: async () => {
            const fd = await new Promise<number>((resolve, reject) => fs.open(file, "r", (e, fd) => (e ? reject(e) : resolve(fd))));
            const held = appOpenedFds().includes(fd);
            const close = (cb?: (err: NodeJS.ErrnoException | null) => void) => fs.close(fd, cb);
            close();
            return { held, after: appOpenedFds().includes(fd) };
          },
        }),
        "solo",
      ),
    );
    ok(await h.open());
    const r = ok(await h.act("go"));
    expect(r.result).toEqual({ held: true, after: false });
    expect(r.pending).toBeUndefined();
    expect(appOpenedFds()).toEqual([]);
  });
});

describe("js({ maxTrials })", () => {
  test("is the host's maxTrials, and unset by default", () => {
    expect(js({ runtime: builtins(), start: () => null }).maxTrials).toBeUndefined();
    expect(js({ runtime: builtins(), start: () => null, maxTrials: 1 }).maxTrials).toBe(1);
    expect(js({ runtime: builtins(), start: () => null, maxTrials: 2 }).maxTrials).toBe(2);
  });

  test("anything but a whole number >= 1 is refused", () => {
    for (const bad of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 1e25, "2" as unknown as number]) {
      expect(() => js({ runtime: builtins(), start: () => null, maxTrials: bad })).toThrow(/maxTrials must be a whole number >= 1/);
    }
  });
});

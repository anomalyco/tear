/** The shared global hook table: builtins(), effect() and js() compose (review-sys-s2 SF4, S2 B2). */
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { createRequire } from "node:module";
import { Effect, Layer } from "effect";
import { js } from "../../src/js/index.ts";
import { effect, effectHost } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { type TimeHandler, hooksInstalled, installHooks, setTimeHandler, uninstallHooks } from "../../src/system/hooks.ts";
import { raw } from "../../src/system/index.ts";
import { Driver } from "../effect-system/helpers.ts";
import { MS, NODE, NODE_IMPORTS, T, drive, failed, json, ok } from "./helpers.ts";

let open: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  for (const h of open.reverse()) await h.close();
  open = [];
});
const track = <H extends { close(): Promise<unknown> }>(h: H) => (open.push(h), h);

const g = globalThis as unknown as Record<string, object>;
const SLOTS: [object, string][] = [
  [globalThis, "Date"],
  [globalThis, "setTimeout"],
  [globalThis, "setInterval"],
  [globalThis, "setImmediate"],
  [globalThis, "clearTimeout"],
  [globalThis, "MessageChannel"],
  [globalThis, "fetch"],
  [globalThis, "WebSocket"],
  [globalThis, "XMLHttpRequest"],
  [globalThis, "Worker"],
  [globalThis, "Blob"],
  [globalThis, "File"],
  [Blob.prototype, "constructor"],
  [globalThis, "Request"],
  [Request.prototype, "constructor"],
  [Math, "random"],
  [globalThis.crypto, "randomUUID"],
  [globalThis.crypto, "getRandomValues"],
  [globalThis.performance, "now"],
  [globalThis.performance, "timeOrigin"],
  [AbortSignal, "timeout"],
  [process, "hrtime"],
  [process, "pid"],
  [process, "kill"],
  [globalThis.crypto.subtle, "digest"],
  [globalThis.crypto.subtle, "generateKey"],
  [g["Bun"]!, "sleep"],
  [g["Bun"]!, "serve"],
  [g["Bun"]!, "nanoseconds"],
  [g["Bun"]!, "randomUUIDv7"],
  [g["Bun"]!, "write"],
  [g["Bun"]!, "file"],
  [g["Bun"]!, "$"],
];
const snapshot = () => SLOTS.map(([o, k]) => [k, Object.getOwnPropertyDescriptor(o, k)] as const);

type A = { kind: string };

/** A plain app reading the clock, a timer and fetch directly. */
function plainHost(runtime: ReturnType<typeof effect> | ReturnType<typeof builtins>) {
  const seen: unknown[] = [];
  return js<null, A>({
    runtime,
    start: () => null,
    act: (_app, a) => {
      if (a.kind === "clock") return Date.now();
      if (a.kind === "timer") setTimeout(() => seen.push(Date.now()), 30);
      if (a.kind === "fetch") void fetch("http://server.tear.test/x").catch((e: Error) => seen.push(e.name));
      if (a.kind === "seen") return seen.splice(0);
      return "ok";
    },
  });
}

describe("js() on each runtime, through the one table", () => {
  test("js({ runtime: effect() }): the watch wins over the platform, so a direct fetch is an escape", async () => {
    const h = track(drive(plainHost(effect()), "client"));
    ok(await h.open());
    const f = failed(await h.act({ kind: "fetch" }));
    expect(f.error.kind).toBe("unhooked-traffic");
    expect(f.error.message).toContain("fetch(http://server.tear.test/x) called directly");
    expect(failed(await h.act({ kind: "clock" })).error.kind).toBe("unhooked-time");
  });

  test("js({ runtime: effect({ patchBuiltins: true }) }): Date reads T, timers are virtual, fetch goes through the platform", async () => {
    const h = track(drive(plainHost(effect({ patchBuiltins: true })), "client"));
    ok(await h.open());
    expect(ok(await h.act({ kind: "clock" })).result).toBe(Number(T / MS));
    const t = ok(await h.act({ kind: "timer" }));
    expect(t.nextTimerNs).toBe(T + 30n * MS);
    ok(await h.timers(T + 30n * MS));
    expect(ok(await h.act({ kind: "seen" })).result).toEqual([Number(T / MS) + 30]);
    const f = ok(await h.act({ kind: "fetch" }));
    expect(json(f.out)[0]).toMatchObject({ kind: "request", from: "client", to: "server", url: "http://server.tear.test/x" });
  });

  test("js({ runtime: builtins() }): the same app, patched", async () => {
    const h = track(drive(plainHost(builtins()), "client"));
    ok(await h.open());
    expect(ok(await h.act({ kind: "clock" })).result).toBe(Number(T / MS));
    expect(json(ok(await h.act({ kind: "fetch" })).out)[0]).toMatchObject({ kind: "request", to: "server" });
  });
});

describe("holders share the table and the last one restores it", () => {
  test("a builtins() host and a mixed effectHost in one process: each sees its own node; closing both restores every descriptor", async () => {
    const before = snapshot();
    expect(hooksInstalled()).toBe(false);
    const p = track(drive(plainHost(builtins()), "client"));
    const mixed = new Driver(
      effectHost({
        runtime: effect({ patchBuiltins: true }),
        layer: (tear) => tear.runtime,
        act: () => Effect.sync(() => [Date.now(), typeof setTimeout(() => {}, 5)]),
        observe: () => Effect.succeed(null),
      }),
      "mixed",
    );
    track(mixed);
    ok(await p.open());
    ok(await mixed.open());
    expect(ok(await p.act({ kind: "clock" })).result).toBe(Number(T / MS));
    const m = ok(await mixed.act({}));
    expect(m.result).toEqual([Number(T / MS), "object"]);
    expect(m.nextTimerNs).toBe(T + 5n * MS);
    // The builtins node is unaffected by the mixed node's run.
    expect(ok(await p.act({ kind: "clock" })).result).toBe(Number(T / MS));
    ok(await p.close());
    expect(hooksInstalled()).toBe(true);
    expect(Date).not.toBe(raw.Date);
    await mixed.close();
    open = [];
    expect(hooksInstalled()).toBe(false);
    expect(snapshot()).toEqual(before);
    expect(Date).toBe(raw.Date);
    expect("XMLHttpRequest" in globalThis).toBe(false);
    expect(Math.abs(Date.now() - raw.dateNow())).toBeLessThan(1000);
  });

  test("Blob and File stay apart, though Bun gives them one prototype", async () => {
    const h = track(drive(plainHost(builtins()), "client"));
    const nodeBuffer = createRequire(import.meta.url)("node:buffer") as { Blob: typeof Blob; File: typeof File };
    const check = () => {
      for (const c of [{ Blob, File }, nodeBuffer]) {
        class Sub extends c.File {}
        const [blob, file, sub] = [new c.Blob(["x"]), new c.File(["x"], "f"), new Sub(["x"], "s")];
        expect([blob, file, sub].map((v) => [v instanceof c.Blob, v instanceof c.File, v instanceof Sub])).toEqual([[true, false, false], [true, true, false], [true, true, true]]);
        expect(new (blob.constructor as typeof Blob)(["y"]).size).toBe(1);
      }
    };
    ok(await h.open());
    check();
    ok(await h.close());
    check();
  });

  test("a Request's constructor is the global Request", async () => {
    const h = track(drive(plainHost(builtins()), "client"));
    const check = () => {
      const req = new Request("http://server.tear.test/x");
      expect([req.constructor === Request, req.clone().constructor === Request]).toEqual([true, true]);
    };
    ok(await h.open());
    check();
    ok(await h.close());
    check();
  });

  test("a real WebSocket made while hooked has WebSocket.prototype, so a spy there sees its calls", () => {
    const holder = {};
    installHooks(holder);
    const send = spyOn(WebSocket.prototype, "send").mockImplementation(() => {});
    try {
      const socket = new WebSocket("ws://127.0.0.1:1");
      expect(Object.getPrototypeOf(socket)).toBe(WebSocket.prototype);
      socket.send("x");
      expect(send).toHaveBeenCalledTimes(1);
      socket.close();
    } finally {
      send.mockRestore();
      uninstallHooks(holder);
    }
  });

  // In a process of its own, as what's frozen stays frozen.
  for (const [engine, argv] of [["Bun", ["bun"]], ["Node", [NODE, ...NODE_IMPORTS, "--input-type=module"]]] as const) {
    test(`what an app froze doesn't leave the other globals hooked, and a frozen WebSocket.prototype fails no trial (${engine})`, () => {
      const script = `
        const { installHooks, uninstallHooks } = await import(${JSON.stringify(new URL("../../src/system/hooks.ts", import.meta.url).href)});
        const { fetch: rawFetch, Date: rawDate, WebSocket: RawWebSocket } = globalThis;
        const trial = (frozen) => {
          installHooks(trial);
          const { prototype } = WebSocket;
          const seen = [fetch !== rawFetch, prototype.constructor === WebSocket];
          Object.freeze(frozen());
          try {
            uninstallHooks(trial);
          } catch (err) {
            seen.push(err.name);
          }
          return [...seen, fetch === rawFetch, Date === rawDate, prototype.constructor === RawWebSocket];
        };
        const socket = () => WebSocket.prototype;
        console.log(JSON.stringify([trial(socket), trial(socket), trial(() => Request.prototype)]));`;
      const { stdout, stderr } = Bun.spawnSync([...argv, "-e", script]);
      expect(stderr.toString()).toBe("");
      const restored = [true, true, true, true, true];
      expect(JSON.parse(stdout.toString())).toEqual([restored, restored, [true, true, "TypeError", true, true, true]]);
    });
  }

  test("with a runtime in charge, only a ring1 traffic policy lets a WebSocket out, and never from a run that's watched", () => {
    for (const [mode, trafficPolicy, thrown, kinds] of [
      ["patch", "ring1", "", []],
      ["patch", "escape", "SystemFailure", ["unhooked-traffic"]],
      ["watch", "ring1", "SystemFailure", ["unhooked-traffic"]],
    ] as const) {
      const holder = {};
      const escapes: string[] = [];
      installHooks(holder, { trafficPolicy });
      setTimeHandler({ mode, owner: holder, escape: ({ kind }) => void escapes.push(kind) } as Partial<TimeHandler> as TimeHandler);
      let name = "";
      try {
        new WebSocket("ws://127.0.0.1:1").close();
      } catch (err) {
        name = (err as Error).name;
      } finally {
        uninstallHooks(holder);
      }
      expect({ mode, trafficPolicy, name, escapes }).toEqual({ mode, trafficPolicy, name: thrown, escapes: [...kinds] });
    }
  });

  test("process.kill is hooked while a trial is open and the original comes back after", async () => {
    const before = Object.getOwnPropertyDescriptor(process, "kill");
    const original = process.kill;
    const p = track(drive(plainHost(builtins()), "client"));
    ok(await p.open());
    expect(process.kill).not.toBe(original);
    ok(await p.close());
    open = [];
    expect(hooksInstalled()).toBe(false);
    expect(process.kill).toBe(original);
    expect(Object.getOwnPropertyDescriptor(process, "kill")).toEqual(before);
  });

  test("a pure effect() node next to a builtins() host: watched in its runs, the patched globals outside them", async () => {
    const p = track(drive(plainHost(builtins()), "client"));
    const pure = track(
      new Driver(
        effectHost({
          layer: (tear) => tear.runtime.pipe(Layer.provideMerge(Layer.empty)),
          act: () => Effect.sync(() => Date.now()),
          observe: () => Effect.succeed(null),
        }),
        "pure",
      ),
    );
    ok(await p.open());
    ok(await pure.open());
    expect(failed(await pure.act({})).error.kind).toBe("unhooked-time");
    expect(ok(await p.act({ kind: "clock" })).result).toBe(Number(T / MS));
  });
});

/** What a host reports about an error the app threw: its type and message, and where it threw. */
import { afterEach, describe, expect, test } from "bun:test";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { thrownMessage, thrownStack } from "../../src/system/index.ts";
import { withoutCacheBuster } from "../../src/system/thrown.ts";
import { MS, T, drive, failed, ok } from "./helpers.ts";

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});
const track = (h: ReturnType<typeof drive>) => (open.push(h), h);

/** Frames of a reply's stack, checked: each `at …`, the first in this file. */
function frames(stack: string | undefined): string[] {
  expect(stack).toBeString();
  const lines = stack!.split("\n");
  for (const l of lines) expect(l.startsWith("at ")).toBe(true);
  expect(lines[0]).toContain("thrown.test.ts:");
  return lines;
}

describe("an app's error keeps its type, message and stack", () => {
  test("start() throwing a TypeError fails open with TypeError: and where it threw", async () => {
    const h = track(
      drive(
        js<null>({
          runtime: builtins(),
          start: () => {
            throw new TypeError("boom in start");
          },
        }),
        "app",
      ),
    );
    const r = failed(await h.open());
    expect(r.error.kind).toBe("defect");
    expect(r.error.message).toBe("TypeError: boom in start");
    frames(r.error.stack);
  });

  test("act() throwing, at once or later (a pending act's done entry)", async () => {
    const h = track(
      drive(
        js<null, { kind: "now" | "later" }>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, a) => {
            if (a.kind === "later") await new Promise((r) => setTimeout(r, 10));
            throw new RangeError(`bad ${a.kind}`);
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const now = failed(await h.act({ kind: "now" }));
    expect(now.error.message).toBe("RangeError: bad now");
    frames(now.error.stack);
    ok(await h.open());
    expect(ok(await h.act({ kind: "later" })).pending).toBe(true);
    const later = ok(await h.timers(T + 10n * MS));
    expect(later.done).toHaveLength(1);
    const done = later.done[0] as { error: string; stack?: string };
    expect(done.error).toBe("RangeError: bad later");
    frames(done.stack);
  });

  test("observe() and stop() throwing", async () => {
    const h = track(
      drive(
        js<null>({
          runtime: builtins(),
          start: () => null,
          observe: () => {
            throw new SyntaxError("bad observe");
          },
          stop: () => {
            throw new TypeError("bad stop");
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const settle = failed(await h.settle());
    expect(settle.error.message).toBe("SyntaxError: bad observe");
    frames(settle.error.stack);
    const close = failed(await h.close());
    expect(close.error).toMatchObject({ kind: "defect", message: "js(): stop on node app failed: TypeError: bad stop" });
    frames(close.error.stack);
  });

  test("a plain Error keeps its bare message; a thrown string has no stack; tear's own failures none", async () => {
    let what: unknown = new Error("plain");
    const h = track(
      drive(
        js<null, unknown>({
          runtime: builtins(),
          start: () => null,
          act: () => {
            throw what;
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const plain = failed(await h.act({}));
    expect(plain.error.message).toBe("plain");
    frames(plain.error.stack);
    what = "just a string";
    ok(await h.open());
    expect(failed(await h.act({})).error).toEqual({ kind: "defect", message: "just a string" });
    const noAct = track(drive(js({ runtime: builtins(), start: () => null }), "app"));
    ok(await noAct.open());
    expect(failed(await noAct.act({})).error).toEqual({ kind: "defect", message: "js(): host app has no act" });
  });

  test("a deep stack keeps eight frames, and a long frame is cut to 240 characters", async () => {
    // Not a tail call (`1 + …`), so every level keeps its frame.
    const deep = (n: number): number => {
      if (n === 0) throw new TypeError("deep");
      return 1 + deep(n - 1);
    };
    const h = track(drive(js<null>({ runtime: builtins(), start: () => (deep(50), null) }), "app"));
    const r = failed(await h.open());
    expect(frames(r.error.stack)).toHaveLength(8);

    const e = new Error("long");
    e.stack = `Error: long\n    at ${"f".repeat(300)} (/app/a.ts:1:1)\n    at g (/app/a.ts:2:2)`;
    const [long, short] = thrownStack(e)!.split("\n");
    expect(long!.length).toBe(240);
    expect(long!.endsWith("…")).toBe(true);
    expect(short).toBe("at g (/app/a.ts:2:2)");
  });

  test("tear's and the runtime's frames are left out while the app has some", () => {
    const e = new Error("x");
    e.stack = [
      "Error: x",
      "    at run (/repo/hosts/typescript/src/js/platform.ts:1:1)",
      "    at gate (/repo/hosts/cloudflare/src/platform.ts:1:1)",
      "    at page (/repo/hosts/browser/src/platform.ts:1:1)",
      "    at processTicksAndRejections (native:7:39)",
      "    at moduleEvaluation (internal:1:1)",
      "    at listOnTimeout (node:internal/timers:1:1)",
      "    at emit (node:events:1:1)",
      "    at handler (/app/server.ts:4:2)",
    ].join("\n");
    expect(thrownStack(e)).toBe("at handler (/app/server.ts:4:2)");
  });
});

describe("whatever is thrown, the host still replies", () => {
  const nasty = (): unknown[] => {
    const throwingToString = { toString: () => { throw new Error("no toString"); } };
    const throwingPrimitive = { [Symbol.toPrimitive]: () => { throw new Error("no primitive"); } };
    const getters = new Error("hidden");
    Object.defineProperty(getters, "message", { get: () => { throw new Error("no message"); } });
    Object.defineProperty(getters, "name", { get: () => { throw new Error("no name"); } });
    Object.defineProperty(getters, "stack", { get: () => { throw new Error("no stack"); } });
    return [Object.create(null), throwingToString, throwingPrimitive, getters];
  };

  test("unreadable values get a message and never throw", () => {
    const [bare, toStr, prim, getters] = nasty();
    expect(thrownMessage(bare)).toBe("{}");
    expect(thrownMessage(toStr)).toBe("{}");
    expect(thrownMessage(prim)).toBe("{}");
    expect(thrownMessage(getters)).toBe("Error");
    expect(thrownStack(getters)).toBeUndefined();
    const circular: Record<string, unknown> = { toString: () => { throw new Error("no"); } };
    circular["self"] = circular;
    expect(thrownMessage(circular)).toBe("[unstringifiable thrown value]");
  });

  test("a non-string message, an empty one, and a huge one", () => {
    const odd = new Error("x");
    (odd as unknown as { message: unknown }).message = 42;
    expect(thrownMessage(odd)).toBe("42");
    expect(thrownMessage(new TypeError())).toBe("TypeError");
    expect(thrownMessage(new Error())).toBe("Error");
    class NotFound extends Error {
      override name = "NotFound";
    }
    expect(thrownMessage(new NotFound())).toBe("NotFound");
    const huge = thrownMessage(new RangeError("x".repeat(2_000_000)));
    expect(huge.length).toBe(4096);
    expect(huge.startsWith("RangeError: xxx")).toBe(true);
    expect(huge.endsWith("…")).toBe(true);
    expect(thrownMessage("y".repeat(10_000))).toHaveLength(4096);
  });

  test("an act throwing them, at once or after going pending, fails cleanly and the next act runs", async () => {
    let what: unknown;
    const h = track(
      drive(
        js<null, { kind: "now" | "later" }>({
          runtime: builtins(),
          start: () => null,
          act: async (_app, a) => {
            if (a.kind === "later") await new Promise((r) => setTimeout(r, 10));
            throw what;
          },
        }),
        "app",
      ),
    );
    for (const v of nasty()) {
      what = v;
      ok(await h.open());
      const now = failed(await h.act({ kind: "now" }));
      expect(now.error.kind).toBe("defect");
      expect(now.error.message).toBeString();
      ok(await h.open());
      expect(ok(await h.act({ kind: "later" })).pending).toBe(true);
      const later = ok(await h.timers(T + 10n * MS));
      expect(later.done).toHaveLength(1);
      expect((later.done[0] as { error: unknown }).error).toBeString();
    }
  });
});

describe("a cut message or frame stays well-formed UTF-16", () => {
  const wellFormed = (s: string) => (s as string & { isWellFormed(): boolean }).isWellFormed();
  /** A lone surrogate, as JSON.stringify writes one (a pair is written as is). */
  const LONE = /\\ud[89a-f][0-9a-f]{2}/i;
  const EMOJI = "😀";

  test("a surrogate pair straddling the message cap is dropped whole, not split", () => {
    // The pair's high surrogate lands on the last kept code unit (index 4094).
    for (const err of [new Error("x".repeat(4094) + EMOJI + "!"), "x".repeat(4094) + EMOJI + "!", new TypeError("y".repeat(4094 - "TypeError: ".length) + EMOJI + "tail")]) {
      const m = thrownMessage(err);
      expect(wellFormed(m)).toBe(true);
      expect(JSON.stringify(m)).not.toMatch(LONE);
      expect(m.length).toBeLessThanOrEqual(4096);
      expect(m.endsWith("…")).toBe(true);
      expect(m.at(-2)).not.toBe("\ufffd");
    }
    expect(thrownMessage(new Error("x".repeat(4094) + EMOJI + "!"))).toBe("x".repeat(4094) + "…");
    // A pair that ends right before the cut is kept whole.
    expect(thrownMessage(new Error("x".repeat(4093) + EMOJI + "!!"))).toBe("x".repeat(4093) + EMOJI + "…");
  });

  test("every offset of a run of emoji across the message cap stays well-formed", () => {
    for (let pad = 4080; pad < 4100; pad++) {
      const m = thrownMessage(new Error("x".repeat(pad) + EMOJI.repeat(20)));
      expect(wellFormed(m)).toBe(true);
      expect(JSON.stringify(m)).not.toMatch(LONE);
    }
  });

  test("a surrogate pair straddling the frame cap is dropped whole, not split", () => {
    const e = new Error("boom");
    // `at ` plus 235 characters puts the pair's high surrogate on index 238, the last kept.
    const frame = `at ${"f".repeat(235)}${EMOJI} (/app/server.ts:4:2)`;
    e.stack = ["Error: boom", `    ${frame}`, "    at handler (/app/other.ts:1:1)"].join("\n");
    const stack = thrownStack(e)!;
    expect(wellFormed(stack)).toBe(true);
    expect(JSON.stringify(stack)).not.toMatch(LONE);
    const first = stack.split("\n")[0]!;
    expect(first).toBe(`at ${"f".repeat(235)}…`);
    for (let pad = 225; pad < 245; pad++) {
      e.stack = `Error: boom\n    at ${"g".repeat(pad)}${EMOJI.repeat(10)} (/app/a.ts:1:1)`;
      const s = thrownStack(e)!;
      expect(wellFormed(s)).toBe(true);
      expect(JSON.stringify(s)).not.toMatch(LONE);
      expect(s.length).toBeLessThanOrEqual(240);
    }
  });

  test("a lone surrogate the app's own message held becomes U+FFFD", () => {
    const m = thrownMessage(new Error("bad \ud83d here and \ude00 there"));
    expect(m).toBe("bad \ufffd here and \ufffd there");
    expect(JSON.stringify(m)).not.toMatch(LONE);
    const e = new Error("x");
    e.stack = "Error: x\n    at lone\ud800 (/app/a.ts:1:1)";
    expect(thrownStack(e)).toBe("at lone\ufffd (/app/a.ts:1:1)");
  });

  test("an act throwing a message with an emoji on the cap replies with a well-formed message", async () => {
    const h = track(
      drive(
        js<null>({
          runtime: builtins(),
          start: () => null,
          act: () => {
            throw new Error("x".repeat(4094) + EMOJI + "!");
          },
        }),
        "app",
      ),
    );
    ok(await h.open());
    const r = failed(await h.act({}));
    expect(wellFormed(r.error.message)).toBe(true);
    expect(r.error.message).toBe("x".repeat(4094) + "…");
  });
});

describe("a stack names the app's modules, not the host's cache-busters", () => {
  const withStack = (stack: string) => {
    const e = new Error("x");
    e.stack = stack;
    return e;
  };

  test("cloudflare()'s ?tear-isolate=<trial>.<isolate>.<gen> is left out of every frame", () => {
    const e = withStack(
      [
        "Error: x",
        "    at fetch (/app/worker.ts?tear-isolate=3.worker.0:15:11)",
        "    at alarm (file:///app/worker.ts?tear-isolate=12.Probe%2Fa.2:40:5)",
        "    at /app/worker.ts?tear-isolate=1.worker.0:2:1",
      ].join("\n"),
    );
    expect(thrownStack(e)).toBe(["at fetch (/app/worker.ts:15:11)", "at alarm (file:///app/worker.ts:40:5)", "at /app/worker.ts:2:1"].join("\n"));
  });

  test("a Node js() host's tear-isolate goes from any place in the query; the app's parameters and fragment stay", () => {
    const e = withStack(
      [
        "Error: x",
        "    at boom (file:///app/plugin.ts?v=1&tear-isolate=42#top:8:3)",
        "    at load (file:///app/main.ts?tear-isolate=7&mode=dev:3:1)",
        "    at run (file:///app/a.ts?x=1&tear-isolate=3&y=2:1:1)",
        "    at file:///app/b.ts?tear-isolate=9:2:2",
      ].join("\n"),
    );
    expect(thrownStack(e)).toBe(
      ["at boom (file:///app/plugin.ts?v=1#top:8:3)", "at load (file:///app/main.ts?mode=dev:3:1)", "at run (file:///app/a.ts?x=1&y=2:1:1)", "at file:///app/b.ts:2:2"].join("\n"),
    );
    expect(withoutCacheBuster("?v=1&tear-isolate=42#top:8:3")).toBe("?v=1#top:8:3");
  });

  test("the same throw in trials with different counters reports byte-identical stacks", () => {
    const at = (no: number, gen: number) => withStack(`Error: x\n    at boom (/app/worker.ts?tear-isolate=${no}.worker.${gen}:3:9)\n    at /app/worker.ts?tear-isolate=${no}.worker.${gen}:6:1`);
    const first = thrownStack(at(1, 0));
    expect(first).toBe("at boom (/app/worker.ts:3:9)\nat /app/worker.ts:6:1");
    for (const [no, gen] of [
      [2, 0],
      [17, 3],
      [100000, 12],
    ] as const) {
      expect(thrownStack(at(no, gen))).toBe(first);
    }
  });

  test("other query strings are the app's own and stay", () => {
    expect(thrownStack(withStack("Error: x\n    at f (/app/a.ts?v=2:1:1)"))).toBe("at f (/app/a.ts?v=2:1:1)");
  });

  test("the frame cap counts the frame without the cache-buster", () => {
    const name = "f".repeat(200);
    const frame = `at ${name} (/app/a.ts?tear-isolate=${"9".repeat(60)}.worker.0:1:1)`;
    expect(thrownStack(withStack(`Error: x\n    ${frame}`))).toBe(`at ${name} (/app/a.ts:1:1)`);
  });
});

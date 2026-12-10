/**
 * `cloudflare({ runtime: builtins() })`: the Worker's and the objects' `fetch` goes through the
 * switch as under `effect()`, and traffic outside the system fails as `unhooked-traffic`, never
 * reaching the OS network.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { BuiltinsRuntime, builtins } from "@tear/host/builtins";
import { cloudflare } from "../src/index.ts";
import { seen } from "./fixtures/builtins-runtime/seen.ts";
import { MS, Rig, T0, fixtureHost } from "./helpers.ts";

// No runtime: cloudflare() runs on builtins() by default.
const plainHost = (wrangler = "wrangler.toml") => cloudflare({ wrangler: new URL(`./fixtures/builtins-runtime/${wrangler}`, import.meta.url) });

let rig: Rig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

const failure = (replies: { ok: boolean }[]) => {
  const failed = replies.find((r) => !r.ok) as { ok: false; error: { kind: string; message: string } } | undefined;
  return failed?.error;
};

describe("cloudflare({ runtime: builtins() })", () => {
  test("is the runtime when none is given", () => {
    const host = plainHost();
    expect(host.runtime).toBeInstanceOf(BuiltinsRuntime);
    expect((host.runtime as BuiltinsRuntime).kind).toBe("builtins");
    expect(cloudflare({ wrangler: new URL("./fixtures/builtins-runtime/wrangler.toml", import.meta.url), runtime: builtins() }).runtime).toBeInstanceOf(BuiltinsRuntime);
  });

  test("an object's fetch to a fake service is a message through the switch", async () => {
    rig = new Rig(fixtureHost({ runtime: builtins() }));
    await rig.open();
    const c = rig.send("/probe/p/fetch?tag=A");
    await rig.run();
    expect(rig.payments).toEqual([expect.objectContaining({ from: "do:Probe/p", to: "payments", kind: "request", method: "POST", url: "http://payments.tear.test/charge" })]);
    rig.pay(rig.payments[0]!);
    await rig.run();
    expect(rig.response(c)).toEqual({ status: 200, text: "ok" });
  });

  test("the Worker's own fetch (unawaited, background) goes through the switch too", async () => {
    rig = new Rig(fixtureHost({ runtime: builtins() }));
    await rig.open();
    rig.send("/bg/fetch", "GET");
    await rig.run();
    expect(rig.payments).toEqual([expect.objectContaining({ from: "worker", to: "payments", kind: "request", url: "http://payments.tear.test/background" })]);
  });

  for (const [what, url] of [
    ["an address outside open.urls", "http://evil.test"],
    ["a real local socket", "http://127.0.0.1:1"],
  ] as const) {
    test(`an object's fetch to ${what} fails as unhooked-traffic, never reaching the OS`, async () => {
      rig = new Rig(fixtureHost({ runtime: builtins(), env: () => ({ PAYMENTS_URL: url }) }));
      await rig.open();
      rig.send("/probe/p/fetch?tag=A");
      const replies = await rig.run();
      expect(failure(replies)).toEqual({
        kind: "unhooked-traffic",
        message: `do:Probe/p sent a request to ${url}/charge, which isn't a node or fake service of the system (open.urls)`,
      });
      expect(rig.payments).toEqual([]);
    });
  }

  test("the Worker's fetch outside the system fails as unhooked-traffic", async () => {
    rig = new Rig(fixtureHost({ runtime: builtins(), env: () => ({ PAYMENTS_URL: "http://127.0.0.1:1" }) }));
    await rig.open();
    rig.send("/bg/fetch", "GET");
    const replies = await rig.run();
    expect(failure(replies)).toEqual({
      kind: "unhooked-traffic",
      message: "worker sent a request to http://127.0.0.1:1/background, which isn't a node or fake service of the system (open.urls)",
    });
  });

  test("after the object is evicted, its new instance's fetch still goes through the switch", async () => {
    rig = new Rig(fixtureHost({ runtime: builtins() }));
    await rig.open();
    rig.send("/probe/p/enter?tag=A");
    await rig.run();
    expect((await rig.evict("do:Probe/p")).ok).toBe(true);
    rig.send("/probe/p/fetch?tag=B");
    await rig.run();
    expect(rig.payments).toEqual([expect.objectContaining({ from: "do:Probe/p", to: "payments", url: "http://payments.tear.test/charge" })]);
  });

  for (const which of ["caught", "awaited"] as const) {
    test(`a fetch outside the system at the module's top level (${which}) fails open as unhooked-traffic`, async () => {
      rig = new Rig(plainHost(`toplevel-${which}.toml`));
      let error: unknown;
      try {
        await rig.open();
      } catch (err) {
        error = err;
      }
      expect(String(error)).toContain("open failed: worker sent a request to http://127.0.0.1:1/top-level, which isn't a node or fake service of the system (open.urls)");
      expect(rig.replies.at(-1)).toMatchObject({ ok: false, error: { kind: "unhooked-traffic" } });
      rig = null;
    });
  }

  test("a process the object starts fails the request as unhooked-traffic, though the object caught the error", async () => {
    rig = new Rig(plainHost());
    await rig.open();
    rig.send("/t/a/escape", "GET");
    const replies = await rig.run();
    expect(failure(replies)).toMatchObject({ kind: "unhooked-traffic" });
    expect(failure(replies)!.message).toStartWith("do:Timers/a: Bun.spawn");
  });

  test("resetting a class's isolate purges its objects' timers; without the reset they fire", async () => {
    for (const reset of [false, true]) {
      seen.length = 0;
      rig = new Rig(plainHost());
      await rig.open();
      const c = rig.send("/t/a/arm", "GET");
      await rig.run();
      expect(rig.response(c)!.text).toBe("armed");
      if (reset) expect((await rig.act("worker", { kind: "reset-isolate", isolate: "Timers" })).ok).toBe(true);
      const turn = await rig.timers("do:Timers/a", T0 + 2_000n * MS);
      expect(turn.ok).toBe(true);
      expect(seen).toEqual(reset ? [] : ["fired"]);
      await rig.close();
      rig = null;
    }
  });
});

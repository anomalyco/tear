/**
 * Which evictions keep an object's hibernatable WebSockets: those of an object that could have
 * hibernated. What counts as busy was measured on workerd 1.20261216.1, left alone for 15 s.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { builtins } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import { cloudflare } from "../src/index.ts";
import { Rig, T0 } from "./helpers.ts";

const OBJECT = "do:Room/a";
const BUSY = ["timer", "interval", "signal", "waitUntil", "handler", "fetch", "reading", "blocked", "alarm never done", "stub socket", "/live", "/request"];
const IDLE = ["nothing", "cleared timer", "done waitUntil", "own promise", "unread", "unread, nothing sent", "partly read", "later alarm"];

let rig: Rig;
afterEach(async () => {
  await rig?.close();
});

describe.each(["builtins", "effect"])("on the %s runtime", (name) => {
  async function open() {
    const wrangler = new URL("./fixtures/evict/wrangler.toml", import.meta.url);
    rig = new Rig(cloudflare({ wrangler, runtime: name === "builtins" ? builtins() : effect({ patchBuiltins: true }), env: ({ urls }) => ({ PAYMENTS_URL: urls["payments"] }) }));
    await rig.open();
    const ws = rig.wsOpen("/");
    await rig.run();
    return ws;
  }

  /** Opens a socket, gives the object `work` and evicts it; the client says "hi", and the next instance is evicted idle. */
  async function evictDuring(work: string) {
    const ws = await open();
    if (work === "/live") rig.wsOpen(work);
    else if (work === "/request") rig.send(work);
    else rig.wsSend(ws, work);
    await rig.run();
    for (const { conn, from } of rig.payments) {
      if (work === "fetch") break;
      rig.sendFrom({ conn, from: "payments", to: from, kind: "response", status: 200, headers: {}, stream: true });
      if (work !== "unread, nothing sent") rig.sendFrom({ conn, from: "payments", to: from, kind: "chunk", body: { text: "part" } });
    }
    if (work === "alarm never done") await rig.timers(OBJECT, T0);
    await rig.run();
    const evicted = await rig.evict(OBJECT);
    await rig.run();
    rig.wsSend(ws, "hi");
    const replies = await rig.run();
    expect(replies.filter((r) => !r.ok)).toEqual([]);
    const sockets = rig.platform.inspect(OBJECT)!.sockets.length;
    rig.wsOpen("/");
    await rig.run();
    expect(await rig.evict(OBJECT)).toHaveProperty("result");
    return { kept: "result" in evicted, frames: rig.frames(ws).slice(1).filter((f) => f !== "nothing 1"), sockets };
  }

  test.each(IDLE)("an idle object keeps them (%s)", async (work) => {
    expect(await evictDuring(work)).toEqual({ kept: true, frames: ["hi 1"], sockets: 1 });
  });

  test.each(BUSY)("a busy object's end with 1006 (%s)", async (work) => {
    expect(await evictDuring(work)).toEqual({ kept: false, frames: ["close:1006:Connection ended"], sockets: 0 });
  });

  test("a handler still running after ctx.abort() doesn't make the next instance busy", async () => {
    const ws = await open();
    rig.wsSend(ws, "abort");
    await rig.run();
    rig.wsOpen("/");
    await rig.run();
    expect(await rig.evict(OBJECT)).toHaveProperty("result");
  });
});

/**
 * A `blockConcurrencyWhile` callback that throws resets the object, as workerd does: its handler
 * never resumes (not even in a `catch`), every request in progress or queued fails with the error,
 * WebSockets close with 1006, storage and the alarm stay, and a fired alarm backs off (as a retry
 * only if `alarm()` had started).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { effect } from "@tear/host/effect";
import { Effect, Layer } from "effect";
import { cloudflare } from "../src/index.ts";
import type { DurableObjectState } from "../src/state.ts";
import { efx } from "./fixtures/efx.ts";
import { MS, Rig, T0, T0_MS, WRANGLER, fixtureHost } from "./helpers.ts";

const WORKER = `
const trace: string[] = ((globalThis as any).bcwTrace ??= []);
const pay = () => fetch("http://payments.tear.test/charge", { method: "POST" });
const boom = async () => { await pay(); throw new Error("boom"); };
const now = async () => { throw new Error("boom"); };

export class Obj {
  mem = 0;
  constructor(readonly state: any) {}
  async alarm(info: any) {
    trace.push("alarm:" + info.retryCount);
    if (await this.state.storage.get("alarm-ok")) return;
    if (await this.state.storage.get("alarm-txn")) {
      await this.state.storage.transaction(async (txn: any) => { await txn.setAlarm(${T0_MS + 9_000}); await this.state.blockConcurrencyWhile(now); });
    }
    try { await this.state.blockConcurrencyWhile(now); } catch { trace.push("alarm caught"); }
  }
  async webSocketMessage(ws: any, msg: string) {
    if (msg === "boom") await this.state.blockConcurrencyWhile(now);
    ws.send("echo " + msg);
  }
  webSocketError() { trace.push("webSocketError"); }
  webSocketClose() { trace.push("webSocketClose"); }
  async fetch(req: Request) {
    const { state } = this, s = state.storage;
    const url = new URL(req.url);
    this.mem += 1;
    switch (url.pathname) {
      case "/mem": return Response.json({ mem: this.mem, keys: [...(await s.list()).keys()], alarm: await s.getAlarm() });
      case "/ok": return new Response("ok " + (await state.blockConcurrencyWhile(async () => { await pay(); return 7; })));
      case "/held":
        await s.put("before", 1);
        await s.setAlarm(${T0_MS + 3_600_000});
        try { await state.blockConcurrencyWhile(boom); } catch { trace.push("caught"); await s.put("after", 1); } finally { trace.push("finally"); }
        return new Response("survived");
      case "/gate": await state.blockConcurrencyWhile(boom); break;
      case "/wait": await pay(); trace.push("wait resumed"); return new Response("waited");
      case "/unawaited": state.blockConcurrencyWhile(now).catch(() => trace.push("caught")); return new Response("answered");
      case "/sync":
        state.blockConcurrencyWhile(() => { throw new Error("boom"); }).catch(() => trace.push("caught"));
        s.sql.exec("create table t (a)");
        trace.push("same turn");
        await s.get("x");
        trace.push("later turn");
        return new Response("survived");
      case "/unconfirmed": await state.blockConcurrencyWhile(() => { s.put("lost", 1); throw new Error("boom"); }); break;
      case "/value": await state.blockConcurrencyWhile(async () => { throw url.searchParams.has("null") ? null : "text"; }); break;
      case "/evicted": await state.blockConcurrencyWhile(async () => { throw new Error("evicted"); }); break;
      case "/two": state.blockConcurrencyWhile(async () => { throw new Error("first"); }).catch(() => {}); await state.blockConcurrencyWhile(now); break;
      case "/own-throw": state.blockConcurrencyWhile(() => { throw new Error("boom"); }).catch(() => {}); throw new Error("mine");
      case "/own-abort": state.blockConcurrencyWhile(() => { throw new Error("boom"); }).catch(() => {}); state.abort("why"); break;
      case "/nested":
        await state.blockConcurrencyWhile(async () => { try { await state.blockConcurrencyWhile(now); } catch { trace.push("caught"); } });
        return new Response("survived");
      case "/txn":
        await s.transaction(async (txn: any) => { await txn.put("tx", 1); try { await state.blockConcurrencyWhile(now); } catch { trace.push("caught"); } });
        return new Response("survived");
      case "/arm":
        for (const how of ["ok", "txn"]) if (url.searchParams.has(how)) await s.put("alarm-" + how, 1);
        await s.setAlarm(Number(url.searchParams.get("at")));
        return new Response("armed");
      case "/ws": {
        const pair = new (globalThis as any).WebSocketPair();
        state.acceptWebSocket(pair[1]);
        return new Response(null, { status: 101, webSocket: pair[0] } as any);
      }
    }
    return new Response("unreached");
  }
}

/** Its constructor fails while \`bcwFail\` is set: "async" after storage, "sync" at the call, or "txn" in a transaction that moved the alarm. */
export class Ctor {
  constructor(readonly state: any) {
    const fail = (globalThis as any).bcwFail;
    trace.push("ctor");
    if (fail === "sync") void state.blockConcurrencyWhile(() => { throw new Error("ctor boom"); });
    if (fail === "async") void state.blockConcurrencyWhile(async () => { await state.storage.get("x"); throw new Error("ctor boom"); });
    if (fail === "txn") void state.blockConcurrencyWhile(() => state.storage.transaction(async (txn: any) => {
      await txn.setAlarm(${T0_MS + 9_000_000});
      await txn.get("x");
      throw new Error("ctor boom");
    }));
  }
  alarm(info: any) {
    trace.push("alarm:" + info.retryCount + ":" + info.isRetry);
    if ((globalThis as any).bcwAlarmFail) throw new Error("alarm boom");
  }
  webSocketMessage(ws: any, msg: string) { ws.send("echo " + msg); }
  async fetch(req: Request) {
    const url = new URL(req.url);
    if (url.pathname === "/arm") await this.state.storage.setAlarm(Number(url.searchParams.get("at")));
    if (url.pathname === "/ws") {
      const pair = new (globalThis as any).WebSocketPair();
      this.state.acceptWebSocket(pair[1]);
      return new Response(null, { status: 101, webSocket: pair[0] } as any);
    }
    return new Response("up");
  }
}

export default {
  fetch(req: Request, env: any) {
    return (new URL(req.url).searchParams.has("ctor") ? env.CTOR : env.OBJ).getByName("a").fetch(req);
  },
};
`;

const OBJ = "do:Obj/a";
const CTOR = "do:Ctor/a";
const g = globalThis as unknown as { bcwTrace?: string[]; bcwFail?: "sync" | "async" | "txn" | undefined; bcwAlarmFail?: boolean };

let dir: string;
let rig: Rig;
beforeEach(async () => {
  g.bcwTrace = [];
  g.bcwFail = undefined;
  dir = mkdtempSync(join(tmpdir(), "tear-cf-bcw-"));
  writeFileSync(join(dir, "worker.ts"), WORKER);
  const binding = (name: string, cls: string) => `[[durable_objects.bindings]]\nname = "${name}"\nclass_name = "${cls}"\n`;
  writeFileSync(join(dir, "wrangler.toml"), `main = "./worker.ts"\n${binding("OBJ", "Obj")}${binding("CTOR", "Ctor")}`);
  rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.toml") }));
  await rig.open();
});
afterEach(async () => {
  await rig.close();
  rmSync(dir, { recursive: true, force: true });
  delete g.bcwTrace;
  delete g.bcwFail;
  delete g.bcwAlarmFail;
});

const trace = () => g.bcwTrace!;

async function call(path: string): Promise<{ status: number; text: string } | null> {
  const c = rig.send(path);
  const replies = await rig.run();
  expect(replies.filter((r) => !r.ok)).toEqual([]);
  return rig.response(c);
}
const mem = async () => JSON.parse((await call("/mem"))!.text);
const events = () => rig.replies.flatMap((r) => r.events ?? []).map((e) => e.name);

describe("a throw in blockConcurrencyWhile", () => {
  test("resets the object: the handler never resumes, memory goes, storage and the alarm stay", async () => {
    expect((await mem()).mem).toBe(1);
    const held = rig.send("/held");
    await rig.run();
    rig.pay(rig.payments[0]!);
    await rig.run();
    expect(rig.response(held)).toEqual({ status: 500, text: "boom" });
    expect(trace()).toEqual([]);
    expect(rig.platform.inspect(OBJ)).toMatchObject({ instantiated: false, starts: 1, gate: { storage: 0, blocks: 0, transactions: 0 } });
    expect(await mem()).toEqual({ mem: 1, keys: ["before"], alarm: T0_MS + 3_600_000 });
    expect(rig.platform.inspect(OBJ)!.starts).toBe(2);
    expect(events()).toContain("aborted");
  });

  test("fails the requests in progress and those queued at the gate with the same error", async () => {
    const waiting = rig.send("/wait");
    await rig.run();
    const held = rig.send("/held");
    const queued = rig.send("/mem");
    await rig.run();
    expect(rig.platform.inspect(OBJ)!.queued).toHaveLength(1);
    rig.pay(rig.payments[1]!);
    await rig.run();
    for (const c of [waiting, held, queued]) expect(rig.response(c)).toEqual({ status: 500, text: "boom" });
    expect(trace()).toEqual([]);
  });

  test("fails a request that answered in the same turn without awaiting it", async () => {
    expect(await call("/unawaited")).toEqual({ status: 500, text: "boom" });
    expect(trace()).toEqual([]);
  });

  test("a synchronous throw lets the handler go on until it waits for more than storage, and what its SQL wrote stays", async () => {
    expect(await call("/sync")).toEqual({ status: 500, text: "boom" });
    expect(trace()).toEqual(["same turn", "later turn"]);
    expect(rig.platform.storageFile(OBJ).sql`select name from sqlite_master where name = 't'`).toEqual([{ name: "t" }]);
  });

  test("drops a write still unconfirmed when the callback throws", async () => {
    expect(await call("/unconfirmed")).toEqual({ status: 500, text: "boom" });
    expect((await mem()).keys).toEqual([]);
  });

  test("reports thrown values that aren't errors, and the first of two throws", async () => {
    expect(await call("/value")).toEqual({ status: 500, text: "text" });
    expect(await call("/value?null")).toEqual({ status: 500, text: "null" });
    expect(await call("/two")).toEqual({ status: 500, text: "first" });
  });

  test("the handler's own throw or ctx.abort in the same turn is what its caller sees", async () => {
    expect(await call("/own-throw")).toEqual({ status: 500, text: "mine" });
    expect((await mem()).mem).toBe(1);
    expect(await call("/own-abort")).toEqual({ status: 500, text: "why" });
    expect((await mem()).mem).toBe(1);
  });

  test("resets from a nested call and from inside a transaction, which rolls back", async () => {
    expect(await call("/nested")).toEqual({ status: 500, text: "boom" });
    expect(await call("/txn")).toEqual({ status: 500, text: "boom" });
    expect(trace()).toEqual([]);
    expect(await mem()).toMatchObject({ mem: 1, keys: [] });
  });

  test("a callback that succeeds returns its value and keeps the instance", async () => {
    const ok = rig.send("/ok");
    await rig.run();
    rig.pay(rig.payments[0]!);
    await rig.run();
    expect(rig.response(ok)).toEqual({ status: 200, text: "ok 7" });
    expect((await mem()).mem).toBe(2);
  });
});

describe("its WebSockets", () => {
  test("close with 1006, without webSocketError or webSocketClose, when a message handler's callback throws", async () => {
    const ws = rig.wsOpen("/ws");
    await rig.run();
    rig.wsSend(ws, "hi");
    rig.wsSend(ws, "boom");
    rig.wsSend(ws, "next");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(rig.frames(ws).slice(1)).toEqual(["echo hi", "close:1006:Connection ended"]);
    expect(trace()).toEqual([]);
  });

  test("close also when the error's message is 'evicted'", async () => {
    const ws = rig.wsOpen("/ws");
    await rig.run();
    expect(await call("/evicted")).toEqual({ status: 500, text: "evicted" });
    expect(rig.frames(ws).at(-1)).toBe("close:1006:Connection ended");
    expect(events()).not.toContain("evicted");
  });
});

describe("its alarm", () => {
  const at = T0 + 1000n * MS;

  test("backs off when alarm() had started, and counts the retry", async () => {
    await call(`/arm?at=${T0_MS + 1000}`);
    expect((await rig.timers(OBJ, at)).ok).toBe(true);
    expect(rig.platform.nextTimerNs(OBJ)).toBe(at + 2000n * MS);
    expect((await rig.timers(OBJ, at + 2000n * MS)).ok).toBe(true);
    expect(rig.platform.nextTimerNs(OBJ)).toBe(at + 6000n * MS);
    expect(trace()).toEqual(["alarm:0", "alarm:1"]);
    expect(events().filter((n) => n === "alarm.failed")).toHaveLength(2);
  });

  test("backs off when alarm() had moved it in a transaction that rolls back", async () => {
    await call(`/arm?txn&at=${T0_MS + 1000}`);
    expect((await rig.timers(OBJ, at)).ok).toBe(true);
    expect(trace()).toEqual(["alarm:0"]);
    expect(rig.platform.nextTimerNs(OBJ)).toBe(at + 2000n * MS);
  });

  test("backs off, but not as a retry, when it still waited at the gate", async () => {
    await call(`/arm?ok&at=${T0_MS + 1000}`);
    rig.send("/gate");
    await rig.run();
    expect((await rig.timers(OBJ, at)).ok).toBe(true);
    expect(rig.platform.inspect(OBJ)!.queued).toEqual(["alarm do:Obj/*"]);
    rig.pay(rig.payments[0]!);
    await rig.run();
    expect(rig.platform.nextTimerNs(OBJ)).toBe(at + 2000n * MS);
    expect((await rig.timers(OBJ, at + 2000n * MS)).ok).toBe(true);
    expect(trace()).toEqual(["alarm:0"]);
    expect(rig.platform.nextTimerNs(OBJ)).toBeNull();
  });
});

describe("in the constructor", () => {
  for (const how of ["async", "sync"] as const) {
    test(`fails the request that woke the object, and the next one gets a new instance (${how})`, async () => {
      g.bcwFail = how;
      expect(await call("/x?ctor")).toEqual({ status: 500, text: "ctor boom" });
      expect(await call("/x?ctor")).toEqual({ status: 500, text: "ctor boom" });
      expect(rig.platform.inspect(CTOR)).toMatchObject({ instantiated: false, starts: 2 });
      g.bcwFail = undefined;
      expect(await call("/x?ctor")).toEqual({ status: 200, text: "up" });
      expect(rig.platform.inspect(CTOR)!.starts).toBe(3);
    });

    test(`backs off the alarm that woke the object, not as a retry (${how})`, async () => {
      const at = T0 + 1000n * MS;
      await call(`/arm?ctor&at=${T0_MS + 1000}`);
      await rig.evict(CTOR);
      g.bcwFail = how;
      expect((await rig.timers(CTOR, at)).ok).toBe(true);
      expect(rig.platform.nextTimerNs(CTOR)).toBe(at + 2000n * MS);
      g.bcwFail = undefined;
      expect((await rig.timers(CTOR, at + 2000n * MS)).ok).toBe(true);
      expect(trace().filter((x) => x !== "ctor")).toEqual(["alarm:0:false"]);
      expect(rig.platform.nextTimerNs(CTOR)).toBeNull();
    });

    test(`closes the hibernated socket whose message woke the object (${how})`, async () => {
      const ws = rig.wsOpen("/ws?ctor");
      await rig.run();
      await rig.evict(CTOR);
      g.bcwFail = how;
      rig.wsSend(ws, "hi");
      expect((await rig.run()).every((r) => r.ok)).toBe(true);
      expect(rig.frames(ws).at(-1)).toBe("close:1006:Connection ended");
    });
  }

  /** Fires the constructor's alarm at each time it's due, `n` times; returns the seconds between them. */
  const waits = async (n: number, each: (i: number) => void = () => {}) => {
    const out: number[] = [];
    let now = rig.platform.nextTimerNs(CTOR)!;
    for (let i = 0; i < n; i++) {
      each(i);
      expect((await rig.timers(CTOR, now)).ok).toBe(true);
      const next = rig.platform.nextTimerNs(CTOR)!;
      out.push(Number((next - now) / (1000n * MS)));
      now = next;
    }
    return out;
  };

  test("keeps doubling its alarm's wait, up to 1024 s and past the limit on retries, while it fails", async () => {
    await call(`/arm?ctor&at=${T0_MS + 1000}`);
    await rig.evict(CTOR);
    g.bcwFail = "async";
    expect(await waits(11)).toEqual([2, 4, 8, 16, 32, 64, 128, 256, 512, 1024, 1024]);
    g.bcwFail = undefined;
    expect((await rig.timers(CTOR, rig.platform.nextTimerNs(CTOR)!)).ok).toBe(true);
    expect(trace().at(-1)).toBe("alarm:0:false");
    expect(rig.platform.nextTimerNs(CTOR)).toBeNull();
  });

  // Recorded from workerd 1.20261216.1: "c" is a constructor that fails, "a" an alarm() that throws.
  for (const [order, expected, counts] of [
    ["cca", [2, 4, 2], ["alarm:0:false"]],
    ["aac", [2, 4, 8], ["alarm:0:false", "alarm:1:true"]],
    ["aca", [2, 4, 2], ["alarm:0:false", "alarm:1:true"]],
  ] as const) {
    test(`only an alarm() that threw after a constructor failure starts the wait over (${order})`, async () => {
      await call(`/arm?ctor&at=${T0_MS + 1000}`);
      await rig.evict(CTOR);
      const got = await waits(order.length, (i) => {
        g.bcwFail = order[i] === "c" ? "async" : undefined;
        g.bcwAlarmFail = order[i] === "a";
        if (order[i] === "c") rig.platform.evict(CTOR);
      });
      expect(got).toEqual([...expected]);
      expect(trace().filter((x) => x !== "ctor")).toEqual([...counts]);
    });
  }

  test("backs off the alarm when the transaction that moved it is what failed", async () => {
    await call(`/arm?ctor&at=${T0_MS + 1000}`);
    await rig.evict(CTOR);
    g.bcwFail = "txn";
    expect(await waits(3)).toEqual([2, 4, 8]);
  });

  test("a failure after the alarm it kept waiting has run leaves a later alarm alone", async () => {
    const at = T0 + 1000n * MS;
    await call(`/arm?ok&at=${T0_MS + 1000}`);
    await rig.evict(OBJ);
    expect((await rig.timers(OBJ, at)).ok).toBe(true);
    await call(`/arm?at=${T0_MS + 1000}`);
    expect(await call("/evicted")).toEqual({ status: 500, text: "evicted" });
    expect(rig.platform.nextTimerNs(OBJ)).toBe(at);
  });

  /** The Efx fixture with a layer that also runs `build`. */
  const withLayer = async (build: (state: DurableObjectState) => Promise<unknown>) => {
    await rig.close();
    const layer: typeof efx.layer = (tear, state, env) =>
      Layer.mergeAll(efx.layer(tear, state, env), Layer.effectDiscard(Effect.promise(() => build(state))));
    rig = new Rig(fixtureHost({ wrangler: WRANGLER, runtime: effect(), durableObjects: { Efx: { ...efx, layer } } }));
    await rig.open();
  };
  const EFX = "do:Efx/a";

  test("backs off the alarm when an Effect layer moved it in a transaction and then threw", async () => {
    let fail = false;
    await withLayer(async (state) => {
      if (!fail) return state.storage.setAlarm(T0_MS + 1000);
      await state.storage.transaction(async (txn) => {
        await txn.setAlarm(T0_MS + 9_000_000);
        await state.blockConcurrencyWhile(async () => { throw new Error("layer boom"); });
      });
    });
    await call("/efx/a/incr");
    await rig.evict(EFX);
    fail = true;
    const at = T0 + 1000n * MS;
    expect((await rig.timers(EFX, at)).ok).toBe(true);
    expect(rig.platform.nextTimerNs(EFX)).toBe(at + 2000n * MS);
    expect((await rig.timers(EFX, at + 2000n * MS)).ok).toBe(true);
    expect(rig.platform.nextTimerNs(EFX)).toBe(at + 6000n * MS);
  });

  test("drops a write an Effect layer's callback left unconfirmed", async () => {
    let fail = true;
    await withLayer(async (state) => {
      if (fail) await state.blockConcurrencyWhile(() => { void state.storage.put("lost", 1); throw new Error("layer boom"); });
    });
    expect(await call("/efx/a/incr")).toEqual({ status: 500, text: "layer boom" });
    expect([...rig.platform.storageFile(EFX).list().keys()]).toEqual([]);
    fail = false;
    expect(JSON.parse((await call("/efx/a/incr"))!.text)).toMatchObject({ n: 1 });
  });

  test("fails the request when an Effect layer awaits the callback", async () => {
    let fail = true;
    await withLayer((state) => state.blockConcurrencyWhile(async () => {
      await state.storage.get("x");
      if (fail) throw new Error("layer boom");
    }));
    expect(await call("/efx/a/incr")).toEqual({ status: 500, text: "layer boom" });
    fail = false;
    expect(JSON.parse((await call("/efx/a/incr"))!.text)).toMatchObject({ n: 1 });
  });
});

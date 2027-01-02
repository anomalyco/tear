/**
 * Planted-bug regression tests for Cloudflare audit issues T68–T75:
 * - T68: KV string TTL concatenation, validation, cacheTtl, invalid cursor, nextTimerNs expiry
 * - T69: Queues max_batch_timeout, delayed persistence across restart, v8 structured clone, delaySeconds validation
 * - T70: DO storage structured clone, key-sorted get(keys) + 128-key cap, sync(), startKey/endKey, in-txn ctx.storage
 * - T71: idFromString(idFromName(n)) round-trip, 64-hex validation, jurisdiction, persistent unique counter, Workers RPC
 * - T72: request.cf, caches.default on virtual clock T, scheduled() WorkerAction, passThroughOnException()
 * - T73: env() inside worker node context, Request.signal abort on cut, compatibility_flags, [[services]], typed vars
 * - T74: WebSocketRequestResponsePair auto-response without waking DO, socket url/tags, close code validation, webSocketError
 * - T75: alarm fractional ms truncation
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deserializeStructured, serializeStructured } from "../src/codec.ts";
import { KvStore } from "../src/kv.ts";
import { CloudflarePlatform, cloudflare } from "../src/platform.ts";
import { DoStore } from "../src/storage.ts";
import { WebSocketRequestResponsePair } from "../src/websocket.ts";
import { parseToml, wranglerConfig } from "../src/wrangler.ts";
import { MS, Rig, T0, T0_MS } from "./helpers.ts";

function makeTempWorker(source: string, tomlExtra = ""): { dir: string; tomlPath: string } {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-audit-"));
  const workerPath = join(dir, "worker.ts");
  const tomlPath = join(dir, "wrangler.toml");
  writeFileSync(workerPath, source, "utf8");
  writeFileSync(tomlPath, `main = "./worker.ts"\n${tomlExtra}`, "utf8");
  return { dir, tomlPath };
}

describe("T68: KV semantics", () => {
  test("string expirationTtl does not concatenate onto timestamp; invalid TTL/cacheTtl/cursor fail cleanly; nextTimerNs exposes KV expiry", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-kv-t68-"));
    try {
      let now = T0;
      const store = new KvStore("KV", join(dir, "kv.sqlite"));
      const kv = store.namespace({
        node: "worker",
        nowNs: () => now,
        io: (_l, f) => Promise.resolve().then(f),
        choose: () => 0,
      });

      // String expirationTtl coerced numerically (not string-concatenated to year ~7570!).
      await kv.put("s", "v", { expirationTtl: "60" as unknown as number });
      expect(store.nextExpirationNs(now)).toBe(T0 + 60_000n * MS);
      now = T0 + 61_000n * MS;
      expect(await kv.get("s")).toBeNull();

      // Non-integer expirationTtl/expiration throws workerd-shaped 400 error (not RangeError: Not an integer).
      await expect(kv.put("f", "v", { expirationTtl: 60.5 })).rejects.toThrow("KV PUT failed: 400 Invalid expiration_ttl");
      await expect(kv.put("e", "v", { expiration: Number(now / 1_000_000_000n) + 60.5 })).rejects.toThrow("KV PUT failed: 400 Invalid expiration");

      // cacheTtl validation
      await expect(kv.get("s", { cacheTtl: 10 })).rejects.toThrow("KV GET failed: 400 Invalid cache_ttl");

      // Malformed list cursor throws workerd-shaped 400 error (not raw DOMException).
      await expect(kv.list({ cursor: "!!!not-base64!!!" })).rejects.toThrow("KV GET failed: 400 Invalid cursor.");
      store.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("platform.nextTimerNs(worker) advertises earliest KV expiration", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `export default {
        async fetch(req: Request, env: any) {
          await env.KV.put("k", "val", { expirationTtl: 60 });
          return new Response("ok");
        }
      };`,
      `[[kv_namespaces]]\nbinding = "KV"\n`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open();
      rig.send("/put");
      await rig.run();
      expect(rig.platform.nextTimerNs("worker")).toBe(T0 + 60_000n * MS);
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T69: Queues semantics", () => {
  test("max_batch_timeout coalesces messages; delayed sends survive restart; v8 structured clone preserves types; invalid delaySeconds rejected", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `const delivered: any[] = [];
      export default {
        async fetch(req: Request, env: any) {
          const url = new URL(req.url);
          if (url.pathname === "/send") {
            const name = url.searchParams.get("name");
            await env.Q.send({ name, when: new Date(1767225600000), big: 9007199254740993n, set: new Set([1, 2]), bytes: new Uint8Array([9, 8]) });
            return new Response("ok");
          }
          if (url.pathname === "/delay") {
            await env.Q.send("delayed-msg", { delaySeconds: 10 });
            return new Response("ok");
          }
          if (url.pathname === "/bad-delay") {
            try {
              await env.Q.send("x", { delaySeconds: -1 });
              return new Response("unexpected-ok");
            } catch (e: any) {
              return new Response("err:" + e.message, { status: 400 });
            }
          }
          if (url.pathname === "/seen") return Response.json(delivered);
          return new Response("404", { status: 404 });
        },
        async queue(batch: any) {
          delivered.push(batch.messages.map((m: any) => ({
            isDate: m.body?.when instanceof Date,
            big: typeof m.body?.big === "bigint" ? m.body.big.toString() : null,
            setSize: m.body?.set instanceof Set ? m.body.set.size : null,
            bytes: m.body?.bytes instanceof Uint8Array ? [...m.body.bytes] : null,
            raw: typeof m.body === "string" ? m.body : m.body?.name,
          })));
        },
      };`,
      `[[queues.producers]]
binding = "Q"
queue = "jobs"
[[queues.consumers]]
queue = "jobs"
max_batch_size = 2
max_batch_timeout = 5
`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open();
      // Reject negative delaySeconds
      const bad = rig.send("/bad-delay");
      await rig.run();
      expect(rig.response(bad)!.status).toBe(400);
      expect(rig.response(bad)!.text).toContain("delaySeconds");

      // Send 1st message: held in batch buffer until max_batch_timeout (5s) or 2nd message arrives.
      rig.send("/send?name=a");
      await rig.run();
      expect(rig.platform.nextTimerNs("worker")).toBe(T0 + 5_000n * MS);

      // Send 2nd message 100ms later: fills max_batch_size=2 and delivers both in ONE batch with v8 structured clone!
      rig.T = T0 + 100n * MS;
      rig.send("/send?name=b");
      await rig.run();
      const seen = rig.send("/seen");
      await rig.run();
      const batches = JSON.parse(rig.response(seen)!.text);
      expect(batches).toHaveLength(1);
      expect(batches[0]).toEqual([
        { isDate: true, big: "9007199254740993", setSize: 2, bytes: [9, 8], raw: "a" },
        { isDate: true, big: "9007199254740993", setSize: 2, bytes: [9, 8], raw: "b" },
      ]);

      // Delayed send survives host restart!
      rig.send("/delay");
      await rig.run();
      const due = T0 + 10_100n * MS;
      expect(rig.platform.nextTimerNs("worker")).toBe(due);
      const savedDir = rig.dataDir;
      await rig.close();
      await rig.open(1n, savedDir, true);
      expect(rig.platform.nextTimerNs("worker")).toBe(due);
      // At `due`, the delayed message enters the partial batch buffer (max_batch_timeout = 5s).
      await rig.timers("worker", due);
      await rig.run();
      expect(rig.platform.nextTimerNs("worker")).toBe(due + 5_000n * MS);
      // Advancing to `due + 5s` flushes the partial batch on max_batch_timeout!
      await rig.timers("worker", due + 5_000n * MS);
      await rig.run();
      const seen2 = rig.send("/seen");
      await rig.run();
      expect(JSON.parse(rig.response(seen2)!.text)).toEqual([[{ isDate: false, big: null, setSize: null, bytes: null, raw: "delayed-msg" }]]);
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("max_batch_size <= 0 is rejected by wranglerConfig", () => {
    expect(() =>
      wranglerConfig(parseToml('main = "w.ts"\n[[queues.consumers]]\nqueue = "q"\nmax_batch_size = 0'), "/"),
    ).toThrow(/max_batch_size must be a positive integer/);
  });
});

describe("T70: DO storage semantics", () => {
  test("structured clone, key-sorted get(keys) + 128 cap, sync(), startKey/endKey, and in-transaction ctx.storage without deadlock", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `export class Box {
        state: any;
        constructor(state: any) { this.state = state; }
        async fetch(req: Request) {
          const url = new URL(req.url);
          const s = this.state.storage;
          if (url.pathname === "/types") {
            const cyc: any = { a: 1 };
            cyc.self = cyc;
            await s.put("v", {
              u8: new Uint8Array([1, 2, 3]),
              d: new Date(1767225600000),
              m: new Map([["k", 42]]),
              set: new Set(["x"]),
              big: 123456789012345678901n,
              nan: NaN,
              inf: Infinity,
              negZero: -0,
              cyc,
            });
            await s.sync();
            const got = await s.get("v");
            return Response.json({
              u8: got.u8 instanceof Uint8Array && got.u8.length === 3,
              d: got.d instanceof Date && got.d.getTime() === 1767225600000,
              m: got.m instanceof Map && got.m.get("k") === 42,
              set: got.set instanceof Set && got.set.has("x"),
              big: got.big === 123456789012345678901n,
              nan: Number.isNaN(got.nan),
              inf: got.inf === Infinity,
              negZero: Object.is(got.negZero, -0),
              cyc: got.cyc.self === got.cyc,
            });
          }
          if (url.pathname === "/order") {
            await s.put({ z: 1, a: 2, m: 3 });
            const got = await s.get(["z", "a", "m"]);
            const listed = await s.list({ startKey: "a", endKey: "z" });
            let capErr = "";
            try { await s.get(Array.from({ length: 129 }, (_, i) => "k" + i)); } catch (e: any) { capErr = e.message; }
            return Response.json({ getKeys: [...got.keys()], listKeys: [...listed.keys()], capErr });
          }
          if (url.pathname === "/txn-outer") {
            // Calling ctx.storage.put() and nested ctx.storage.transaction() inside transaction() must NOT deadlock!
            await s.transaction(async () => {
              await s.put("outer", 10);
              await s.transaction(async () => {
                await s.put("nested", 20);
              });
            });
            return Response.json({ outer: await s.get("outer"), nested: await s.get("nested") });
          }
          if (url.pathname === "/txn-timer") {
            // A write from a timer set inside transaction() waits for it: the rollback doesn't undo the write.
            let late: Promise<void> | undefined;
            await s.transaction(async (txn: any) => {
              setTimeout(() => { late = s.put("late", 30); }, 0);
              await new Promise<void>((resolve) => setTimeout(resolve, 0));
              await txn.put("undone", 40);
              txn.rollback();
            });
            await late;
            return Response.json({ late: await s.get("late"), undone: (await s.get("undone")) ?? null });
          }
          return new Response("404", { status: 404 });
        }
      }
      export default {
        fetch(req: Request, env: any) {
          return env.BOX.getByName("one").fetch(req);
        }
      };`,
      `[[durable_objects.bindings]]\nname = "BOX"\nclass_name = "Box"\n`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open();
      const c1 = rig.send("/types");
      await rig.run();
      expect(JSON.parse(rig.response(c1)!.text)).toEqual({
        u8: true, d: true, m: true, set: true, big: true, nan: true, inf: true, negZero: true, cyc: true,
      });

      const c2 = rig.send("/order");
      await rig.run();
      expect(JSON.parse(rig.response(c2)!.text)).toEqual({
        getKeys: ["a", "m", "z"],
        listKeys: ["a", "m", "v"],
        capErr: "Cannot get more than 128 keys at once (got 129).",
      });

      const c3 = rig.send("/txn-outer");
      await rig.run();
      expect(JSON.parse(rig.response(c3)!.text)).toEqual({ outer: 10, nested: 20 });

      const c4 = rig.send("/txn-timer");
      await rig.run();
      expect(JSON.parse(rig.response(c4)!.text)).toEqual({ late: 30, undone: null });
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T71: Durable Object IDs & Workers RPC", () => {
  test("idFromString(idFromName(n)) hits the same object, validates 64-hex, supports jurisdiction, persists unique counter across restart, and supports Workers RPC", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `export class Calc {
        state: any;
        constructor(state: any) { this.state = state; }
        async add(a: number, b: number) {
          const prev = (await this.state.storage.get("sum")) ?? 0;
          const next = prev + a + b;
          await this.state.storage.put("sum", next);
          return next;
        }
        async fetch(req: Request) {
          const url = new URL(req.url);
          if (url.pathname === "/put") {
            await this.state.storage.put("v", url.searchParams.get("v"));
            return new Response("ok");
          }
          if (url.pathname === "/get") {
            return Response.json({ v: await this.state.storage.get("v"), jurisdiction: this.state.id.jurisdiction ?? null });
          }
          return new Response("404", { status: 404 });
        }
      }
      export default {
        async fetch(req: Request, env: any) {
          const url = new URL(req.url);
          if (url.pathname === "/roundtrip") {
            const byName = env.CALC.idFromName("alpha");
            await env.CALC.get(byName).fetch("http://do/put?v=hello");
            const byStr = env.CALC.idFromString(byName.toString().toUpperCase());
            const got = await (await env.CALC.get(byStr).fetch("http://do/get")).json();
            return Response.json({ sameHex: byName.toString() === byStr.toString(), got });
          }
          if (url.pathname === "/bad-id") {
            try { env.CALC.idFromString("not-hex"); return new Response("ok"); } catch (e: any) { return new Response(e.message, { status: 400 }); }
          }
          if (url.pathname === "/unique") {
            const id = env.CALC.jurisdiction("eu").newUniqueId();
            return Response.json({ id: id.toString(), jurisdiction: id.jurisdiction });
          }
          if (url.pathname === "/rpc") {
            const stub = env.CALC.getByName("rpc-do");
            const r1 = await stub.add(2, 3);
            const r2 = await stub.add(10, 5);
            return Response.json({ r1, r2 });
          }
          return new Response("404", { status: 404 });
        }
      };`,
      `[[durable_objects.bindings]]\nname = "CALC"\nclass_name = "Calc"\n`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open(7n);
      const c1 = rig.send("/roundtrip");
      await rig.run();
      expect(JSON.parse(rig.response(c1)!.text)).toEqual({ sameHex: true, got: { v: "hello", jurisdiction: null } });

      const c2 = rig.send("/bad-id");
      await rig.run();
      expect(rig.response(c2)!.status).toBe(400);
      expect(rig.response(c2)!.text).toContain("64 hex");

      const u1 = rig.send("/unique");
      await rig.run();
      const j1 = JSON.parse(rig.response(u1)!.text);
      expect(j1.jurisdiction).toBe("eu");
      expect(j1.id).toMatch(/^[0-9a-f]{64}$/);

      // Restart: newUniqueId() MUST NOT reuse the previous ID!
      const savedDir = rig.dataDir;
      await rig.close();
      await rig.open(7n, savedDir, true);
      const u2 = rig.send("/unique");
      await rig.run();
      const j2 = JSON.parse(rig.response(u2)!.text);
      expect(j2.id).not.toBe(j1.id);

      // Workers RPC
      const rpc = rig.send("/rpc");
      await rig.run();
      expect(JSON.parse(rig.response(rpc)!.text)).toEqual({ r1: 5, r2: 20 });
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T72 & T73: fetch surface (request.cf, caches.default, scheduled, passThroughOnException) + wrangler/env", () => {
  test("request.cf, caches.default (TTL on virtual T), scheduled(), passThroughOnException(), env() in virtual node context, typed vars, compatibility_flags & [[services]]", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `let cronHits: any[] = [];
      export default {
        async fetch(req: any, env: any, ctx: any) {
          const url = new URL(req.url);
          if (url.pathname === "/cf") return Response.json({ colo: req.cf?.colo, count: env.COUNT, flag: env.FLAG, bootNow: env.BOOT_NOW });
          if (url.pathname === "/cache") {
            const key = "https://cache.test/item";
            const hit = await (globalThis as any).caches.default.match(key);
            if (hit) return new Response("hit:" + await hit.text());
            await (globalThis as any).caches.default.put(key, new Response("fresh", { headers: { "cache-control": "max-age=10" } }));
            return new Response("miss");
          }
          if (url.pathname === "/passthrough") {
            ctx.passThroughOnException();
            throw new Error("boom");
          }
          if (url.pathname === "/cron-hits") return Response.json(cronHits);
          if (url.pathname === "/svc") {
            const r = await env.BACKEND.fetch("http://backend/ping");
            return new Response("svc:" + await r.text());
          }
          return new Response("404", { status: 404 });
        },
        async scheduled(event: any) {
          cronHits.push({ cron: event.cron, scheduledTime: event.scheduledTime });
        },
      };`,
      `compatibility_date = "2026-07-30"
compatibility_flags = ["nodejs_compat"]
[vars]
COUNT = 3
FLAG = true
[[services]]
binding = "BACKEND"
service = "payments"
`,
    );
    const host = cloudflare({
      wrangler: tomlPath,
      // T73: Date.now() inside env() MUST read virtual clock T0, not real wall clock!
      env: () => ({ BOOT_NOW: Date.now() }),
    });
    expect(host.adapter.wrangler.compatibilityFlags).toEqual(["nodejs_compat"]);
    expect(host.adapter.wrangler.vars).toEqual({ COUNT: 3, FLAG: true });
    expect(host.adapter.wrangler.services).toEqual([{ binding: "BACKEND", service: "payments", environment: null }]);

    const rig = new Rig(host);
    try {
      await rig.open();
      // request.cf + typed vars + virtual Date.now() in env()
      const c1 = rig.send("/cf");
      await rig.run();
      expect(JSON.parse(rig.response(c1)!.text)).toEqual({ colo: "SJC", count: 3, flag: true, bootNow: T0_MS });

      // caches.default obeys virtual clock TTL
      const m1 = rig.send("/cache");
      await rig.run();
      expect(rig.response(m1)!.text).toBe("miss");
      const m2 = rig.send("/cache");
      await rig.run();
      expect(rig.response(m2)!.text).toBe("hit:fresh");
      rig.T = T0 + 11_000n * MS;
      const m3 = rig.send("/cache");
      await rig.run();
      expect(rig.response(m3)!.text).toBe("miss");

      // passThroughOnException returns 502 instead of 500/defect
      const pt = rig.send("/passthrough");
      await rig.run();
      expect(rig.response(pt)!.status).toBe(502);

      // scheduled() WorkerAction
      const sched = await rig.act("worker", { kind: "scheduled", cron: "*/5 * * * *" });
      expect(sched.ok && "result" in sched && sched.result).toMatchObject({ scheduled: "*/5 * * * *" });
      const hits = rig.send("/cron-hits");
      await rig.run();
      expect(JSON.parse(rig.response(hits)!.text)).toEqual([{ cron: "*/5 * * * *", scheduledTime: T0_MS + 11_000 }]);

      // [[services]] binding routes through switch to peer "payments"
      const svc = rig.send("/svc");
      await rig.run();
      expect(rig.payments).toHaveLength(1);
      rig.pay(rig.payments[0]!, 200, "pong");
      await rig.run();
      expect(rig.response(svc)!.text).toBe("svc:pong");
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("T73: Request.signal aborts when the client disconnects / connection resets", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `let aborted = false;
      export default {
        async fetch(req: Request, env: any) {
          const url = new URL(req.url);
          if (url.pathname === "/hang") {
            req.signal.addEventListener("abort", () => { aborted = true; });
            await fetch(env.PAYMENTS_URL + "/slow");
            return new Response("done");
          }
          if (url.pathname === "/aborted") return Response.json({ aborted });
          return new Response("404", { status: 404 });
        }
      };`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath, env: ({ urls }) => ({ PAYMENTS_URL: urls["payments"] }) }));
    try {
      await rig.open();
      const conn = rig.send("/hang");
      await rig.run();
      expect(rig.payments).toHaveLength(1);
      // Client resets the connection while the Worker is awaiting upstream payment!
      rig.queue.push({ conn, from: "client", to: "worker", kind: "reset", reason: "client-cut", seq: 999n });
      await rig.run();
      const check = rig.send("/aborted");
      await rig.run();
      expect(JSON.parse(rig.response(check)!.text)).toEqual({ aborted: true });
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("T74 & T75: WebSocket hibernation auto-response, error propagation, close code validation & alarm truncation", () => {
  test("auto-response replies without waking hibernated DO; webSocketError isn't given webSocketMessage throws; invalid close code throws; alarm truncates fractional ms", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `const errors: string[] = [];
      export class Room {
        state: any;
        constructor(state: any) { this.state = state; }
        async fetch(req: Request) {
          const url = new URL(req.url);
          if (url.pathname === "/ws") {
            const pair = new (globalThis as any).WebSocketPair();
            this.state.acceptWebSocket(pair[1], ["chat"]);
            this.state.setWebSocketAutoResponse(new (globalThis as any).WebSocketRequestResponsePair("ping", "pong"));
            return new Response(null, { status: 101, webSocket: pair[0] } as any);
          }
          if (url.pathname === "/info") {
            const ws = this.state.getWebSockets("chat")[0];
            const pair = this.state.getWebSocketAutoResponse();
            let badClose = "";
            try { ws.close(1006); } catch (e: any) { badClose = e.message; }
            return Response.json({ url: ws?.url, tags: ws?.tags, auto: pair ? [pair.request, pair.response] : null, badClose, errors });
          }
          if (url.pathname === "/alarm-frac") {
            await this.state.storage.setAlarm(Number(url.searchParams.get("at")));
            return Response.json({ alarm: await this.state.storage.getAlarm() });
          }
          return new Response("404", { status: 404 });
        }
        async alarm() {}
        async webSocketMessage(_ws: any, msg: string) {
          if (msg === "boom") throw new Error("ws-boom");
        }
        async webSocketError(_ws: any, err: unknown) {
          errors.push(err instanceof Error ? err.message : String(err));
        }
      }
      export default {
        fetch(req: Request, env: any) {
          return env.ROOM.getByName("r").fetch(req);
        }
      };`,
      `[[durable_objects.bindings]]\nname = "ROOM"\nclass_name = "Room"\n`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open();
      const ws = rig.wsOpen("/ws");
      await rig.run();
      expect(rig.frames(ws)).toEqual(["ws-accept"]);

      // Evict the DO, then send "ping": auto-response replies "pong" WITHOUT waking the DO!
      await rig.evict("do:Room/r");
      expect(rig.platform.inspect("do:Room/r")!.instantiated).toBe(false);
      rig.wsSend(ws, "ping");
      await rig.run();
      expect(rig.frames(ws).at(-1)).toBe("pong");
      expect(rig.platform.inspect("do:Room/r")!.instantiated).toBe(false);

      // Sending "boom" wakes the DO and throws in webSocketMessage: webSocketError doesn't hear of it.
      rig.wsSend(ws, "boom");
      await rig.run();
      expect(rig.platform.inspect("do:Room/r")!.instantiated).toBe(true);

      const info = rig.send("/info");
      await rig.run();
      const parsed = JSON.parse(rig.response(info)!.text);
      expect(parsed.url).toContain("/ws");
      expect(parsed.tags).toEqual(["chat"]);
      expect(parsed.auto).toEqual(["ping", "pong"]);
      expect(parsed.badClose).toContain("Invalid WebSocket close code: 1006");
      expect(parsed.errors).toEqual([]);

      // T75: setAlarm truncates fractional ms (T0_MS + 1000.9 -> T0_MS + 1000, not +1001).
      const af = rig.send(`/alarm-frac?at=${T0_MS + 1000.9}`);
      await rig.run();
      expect(JSON.parse(rig.response(af)!.text)).toEqual({ alarm: T0_MS + 1000 });
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Carbon review regressions (#2, #4, #5, #6, #9)", () => {
  test("regression #2: codec preserves DAG shared references, __proto__ own property, sparse arrays, and rejects WeakMap/WeakSet/Promise", () => {
    const s = { x: 42 };
    const dag = deserializeStructured(serializeStructured({ a: s, b: s })) as { a: { x: number }; b: { x: number } };
    expect(dag.a).toBe(dag.b);
    expect(dag.b.x).toBe(42);

    const protoObj: Record<string, unknown> = {};
    Object.defineProperty(protoObj, "__proto__", { value: { polluted: true }, enumerable: true, writable: true, configurable: true });
    const decodedProto = deserializeStructured(serializeStructured(protoObj)) as Record<string, unknown>;
    expect(Object.hasOwn(decodedProto, "__proto__")).toBe(true);
    expect(decodedProto["__proto__"]).toEqual({ polluted: true });
    expect((decodedProto as { polluted?: unknown }).polluted).toBeUndefined();

    // Sparse array hole preserves undefined (not null)
    const sparse = new Array(3);
    sparse[0] = "a";
    sparse[2] = "c";
    const decodedSparse = deserializeStructured(serializeStructured(sparse)) as unknown[];
    expect(decodedSparse).toEqual(["a", undefined, "c"]);
    expect(decodedSparse[1]).toBeUndefined();

    // Non-cloneable objects throw DataCloneError
    expect(() => serializeStructured(new WeakMap())).toThrow(/cannot be cloned/);
    expect(() => serializeStructured(new WeakSet())).toThrow(/cannot be cloned/);
    expect(() => serializeStructured(Promise.resolve(1))).toThrow(/cannot be cloned/);
  });

  test("regression #4: ctx.abort() followed by late peer ws-close does not fail; ws.protocol persists across hibernation; a throw in webSocketMessage leaves the socket open", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `export class Chat {
        state: any;
        constructor(state: any) { this.state = state; }
        async fetch(req: Request) {
          const url = new URL(req.url);
          if (url.pathname === "/ws") {
            const pair = new (globalThis as any).WebSocketPair();
            this.state.acceptWebSocket(pair[1], ["t"]);
            return new Response(null, { status: 101, headers: { "sec-websocket-protocol": "chat.v1" }, webSocket: pair[0] } as any);
          }
          if (url.pathname === "/proto") {
            const ws = this.state.getWebSockets("t")[0];
            return Response.json({ protocol: ws?.protocol ?? null });
          }
          if (url.pathname === "/abort") {
            this.state.abort("boom");
          }
          return new Response("404", { status: 404 });
        }
        webSocketMessage(ws: any, msg: string) {
          if (msg === "throw") throw new Error("unhandled-ws");
          if (msg === "reject") return Promise.reject(new Error("unhandled-ws"));
          ws.send(msg);
        }
      }
      export default {
        fetch(req: Request, env: any) {
          return env.CHAT.getByName("c").fetch(req);
        }
      };`,
      `[[durable_objects.bindings]]\nname = "CHAT"\nclass_name = "Chat"\n`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open();
      const ws = rig.wsOpen("/ws");
      await rig.run();
      await rig.evict("do:Chat/c");
      const p = rig.send("/proto");
      await rig.run();
      expect(JSON.parse(rig.response(p)!.text)).toEqual({ protocol: "chat.v1" });

      // A throw or a rejection in webSocketMessage is only recorded: the next message gets through.
      for (const msg of ["throw", "reject", "hi"]) rig.wsSend(ws, msg);
      const failed = (await rig.run()).flatMap((r) => r.events).map((e) => [e.name, e.data]);
      expect(failed).toEqual(Array(2).fill(["webSocketMessage.failed", "Error: unhandled-ws"]));
      expect(rig.frames(ws)).toEqual(["ws-accept", "hi"]);

      // Open a fresh socket, abort the DO, then send a late peer ws-close: must NOT throw protocol error!
      const ws2 = rig.wsOpen("/ws");
      await rig.run();
      rig.send("/abort");
      await rig.run();
      expect(rig.frames(ws2).at(-1)).toBe("close:1006:Connection ended");
      rig.wsClose(ws2, 1000, "late-peer-close");
      const replies = await rig.run();
      expect(replies.every((r) => r.ok)).toBe(true);
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regression #5: cross-class ns.get / idFromString rejected, unnamed stub.name is undefined, and reserved RPC methods rejected", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `export class Alpha {
        async fetch() { return new Response("a"); }
        async alarm() {}
      }
      export class Beta {
        async fetch() { return new Response("b"); }
      }
      export default {
        async fetch(req: Request, env: any) {
          const url = new URL(req.url);
          if (url.pathname === "/check") {
            const aId = env.ALPHA.newUniqueId();
            const aStub = env.ALPHA.get(aId);
            let crossGet = "";
            try { env.BETA.get(aId); } catch (e: any) { crossGet = e.message; }
            let crossStr = "";
            try { env.BETA.idFromString(aId.toString()); } catch (e: any) { crossStr = e.message; }
            let reservedRpc = "";
            try { await (aStub as any).alarm(); } catch (e: any) { reservedRpc = e.message; }
            return Response.json({
              unnamedStubNameType: typeof aStub.name,
              crossGet,
              crossStr,
              reservedRpc,
            });
          }
          return new Response("404", { status: 404 });
        }
      };`,
      `[[durable_objects.bindings]]
name = "ALPHA"
class_name = "Alpha"
[[durable_objects.bindings]]
name = "BETA"
class_name = "Beta"
`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open();
      const c = rig.send("/check");
      await rig.run();
      const res = JSON.parse(rig.response(c)!.text);
      expect(res.unnamedStubNameType).toBe("undefined");
      expect(res.crossGet).toContain("requires an ID created for class Beta");
      expect(res.crossStr).toContain("belongs to a different class (Alpha)");
      expect(res.reservedRpc).toContain("reserved lifecycle method 'alarm'");
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regression #6: pendingBatches (max_batch_timeout) survives env.restart", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `const got: string[] = [];
      export default {
        async fetch(req: Request, env: any) {
          const url = new URL(req.url);
          if (url.pathname === "/send") { await env.Q.send("m1"); return new Response("ok"); }
          if (url.pathname === "/got") return Response.json(got);
          return new Response("404", { status: 404 });
        },
        async queue(batch: any) {
          for (const m of batch.messages) got.push(m.body);
        }
      };`,
      `[[queues.producers]]
binding = "Q"
queue = "jobs"
[[queues.consumers]]
queue = "jobs"
max_batch_size = 5
max_batch_timeout = 4
`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open();
      rig.send("/send");
      await rig.run();
      const due = T0 + 4_000n * MS;
      expect(rig.platform.nextTimerNs("worker")).toBe(due);

      // Restart while m1 is sitting in pendingBatches!
      const savedDir = rig.dataDir;
      await rig.close();
      await rig.open(1n, savedDir, true);
      expect(rig.platform.nextTimerNs("worker")).toBe(due);
      await rig.timers("worker", due);
      await rig.run();
      const g = rig.send("/got");
      await rig.run();
      expect(JSON.parse(rig.response(g)!.text)).toEqual(["m1"]);
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("regression #9: storage.get(keys) sorts by UTF-8 bytes matching list(), and nested transaction() uses SAVEPOINT rollback", async () => {
    const { dir, tomlPath } = makeTempWorker(
      `export class Sp {
        state: any;
        constructor(state: any) { this.state = state; }
        async fetch(req: Request) {
          const s = this.state.storage;
          const url = new URL(req.url);
          if (url.pathname === "/utf8") {
            // UTF-16 code unit order puts U+10000 (0xD800 0xDC00) BEFORE U+FFFF (0xFFFF),
            // whereas UTF-8 byte order puts U+FFFF (EF BF BF) BEFORE U+10000 (F0 90 80 80)!
            const kBmp = "\uffff";
            const kAst = "\u{10000}";
            await s.put({ [kAst]: 1, [kBmp]: 2 });
            const got = await s.get([kAst, kBmp]);
            const listed = await s.list();
            return Response.json({ getKeys: [...got.keys()], listKeys: [...listed.keys()] });
          }
          if (url.pathname === "/savepoint") {
            await s.transaction(async () => {
              await s.put("outer", "kept");
              try {
                await s.transaction(async () => {
                  await s.put("inner", "rolled-back");
                  throw new Error("inner-fail");
                });
              } catch {
                // swallow inner failure; outer must commit!
              }
            });
            return Response.json({ outer: await s.get("outer"), inner: (await s.get("inner")) ?? null });
          }
          return new Response("404", { status: 404 });
        }
      }
      export default {
        fetch(req: Request, env: any) { return env.SP.getByName("x").fetch(req); }
      };`,
      `[[durable_objects.bindings]]\nname = "SP"\nclass_name = "Sp"\n`,
    );
    const rig = new Rig(cloudflare({ wrangler: tomlPath }));
    try {
      await rig.open();
      const u = rig.send("/utf8");
      await rig.run();
      const uRes = JSON.parse(rig.response(u)!.text);
      expect(uRes.getKeys).toEqual(["\uffff", "\u{10000}"]);
      expect(uRes.getKeys).toEqual(uRes.listKeys);

      const sp = rig.send("/savepoint");
      await rig.run();
      expect(JSON.parse(rig.response(sp)!.text)).toEqual({ outer: "kept", inner: null });
    } finally {
      await rig.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

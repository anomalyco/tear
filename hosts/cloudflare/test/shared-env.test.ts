/**
 * The objects of a class share one `env`, as they share their module: workerd 1.20261216.1 shows a
 * change one makes to the others. A binding the class keeps from it works for whichever object uses it.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtins } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import { Effect, Layer } from "effect";
import { type CloudflareOptions, cloudflare } from "../src/index.ts";
import { MS, Rig } from "./helpers.ts";

const dirs: string[] = [];
const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const RUNTIMES = [["builtins()", () => builtins()], ["effect({ patchBuiltins: true })", () => effect({ patchBuiltins: true })]] as const;

const CONFIG = {
  main: "worker.js",
  vars: { GREETING: "hello" },
  durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] },
  kv_namespaces: [{ binding: "KV", id: "kv" }],
};

/** A host for a Worker with this source, on a wrangler config of `CONFIG` and `more`. */
function rigFor(source: string, more: object = {}, options: CloudflareOptions = {}): Rig {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-shared-env-"));
  dirs.push(dir);
  writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ ...CONFIG, ...more }));
  writeFileSync(join(dir, "worker.js"), source);
  const rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), runtime: effect({ patchBuiltins: true }), ...options, env: ({ urls }) => ({ PAYMENTS_URL: urls["payments"] }) }));
  rigs.push(rig);
  return rig;
}

async function get(rig: Rig, path: string): Promise<string> {
  const c = rig.send(path, "GET");
  for (const r of await rig.run()) if (!r.ok) throw new Error(r.error.message);
  return rig.response(c)!.text;
}

/** `/<object>/<method>` calls that method of a `Room`, whose class keeps the first object's bindings; `/<name>` calls `routes[name]`. */
const worker = (room: string, routes = "") => `
let kept;
export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    kept ??= { kv: env.KV, api: env.API, rooms: env.ROOM, jobs: env.JOBS };
  }
  ${room}
}
const routes = { ${routes} };
export default {
  async fetch(request, env) {
    const [, name, method] = new URL(request.url).pathname.split("/");
    if (name === "to") return env.ROOM.getByName(method).fetch(request);
    const out = method === undefined ? await routes[name](env) : await env.ROOM.getByName(name)[method]();
    return new Response(typeof out === "string" ? out : JSON.stringify(out));
  },
};`;

describe("env", () => {
  test("a change lasts as long as the isolate: objects of a class share it, eviction keeps it, a reset doesn't", async () => {
    const rig = rigFor(
      worker(
        `write() { this.env.GREETING = "changed"; return "ok"; }
         read() { return this.env.GREETING; }`,
        `write: (env) => { env.GREETING = "worker's"; return "ok"; }, read: (env) => env.GREETING`,
      ),
    );
    await rig.open();
    await get(rig, "/a/write");
    expect(await get(rig, "/b/read")).toBe("changed");
    await rig.evict("do:Room/a");
    await rig.evict("do:Room/b");
    expect(await get(rig, "/b/read")).toBe("changed");
    // The Worker has an isolate of its own in tear. On workerd it can share the objects', and see the change.
    expect(await get(rig, "/read")).toBe("hello");
    await get(rig, "/write");
    await rig.evict("worker");
    expect(await get(rig, "/read")).toBe("worker's");
    for (const isolate of ["Room", "worker"]) await rig.act("worker", { kind: "reset-isolate", isolate });
    expect(await get(rig, "/b/read")).toBe("hello");
    expect(await get(rig, "/read")).toBe("hello");
  });

  test("a change outlives the Worker's background work being cut", async () => {
    const rig = rigFor(worker("", `write: (env) => { env.GREETING = "changed"; void fetch(env.PAYMENTS_URL); return "ok"; }, read: (env) => env.GREETING`));
    await rig.open();
    let cut = false;
    for (let seed = 1n; seed <= 20n && !cut; seed++) {
      rig.send("/write", "GET");
      cut = (await rig.next({ strategy: "random", seed })).events.some((e) => e.name === "background.cut");
      await rig.run();
    }
    expect(cut).toBe(true);
    expect(await get(rig, "/read")).toBe("changed");
  });

  test("the next trial starts from the config again", async () => {
    const rig = rigFor(worker("", `write: (env) => { env.GREETING = "changed"; return "ok"; }, read: (env) => env.GREETING`));
    await rig.open();
    await get(rig, "/write");
    await rig.close();
    await rig.open();
    expect(await get(rig, "/read")).toBe("hello");
  });

  for (const [name, runtime] of RUNTIMES) {
    test(`a promise made at the top of the file works for the object that resolves it, on ${name}`, async () => {
      const rig = rigFor(
        worker(`async ready() { const { name } = this.ctx.id; resolve[name](); await sent[name]; return "done"; }`) +
          `\nconst resolve = {}, sent = {};
          for (const name of ["a", "b"]) sent[name] = new Promise((ok) => { resolve[name] = ok; }).then(() => kept.jobs.send(name));`,
        { queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] } },
        { runtime: runtime() },
      );
      await rig.open();
      for (const name of ["a", "b"]) rig.send(`/${name}/ready`, "GET");
      const out = (await rig.run()).flatMap((r) => r.out);
      expect(out.filter((m) => m.kind === "enqueue").map((m) => m.from)).toEqual(["do:Room/a", "do:Room/b"]);
    });
  }

  test("on builtins(), an interval repeats, and --schedule reorders crypto's callbacks but not immediates", async () => {
    const rig = rigFor(
      worker(`
        async ticks() { let n = 0; await new Promise((done) => { const id = setInterval(() => { if (++n === 3) { clearInterval(id); done(); } }, 0); }); return "3 ticks"; }
        async order() {
          const got = [];
          for (const m of ["a", "b", "c"]) { crypto.randomBytes(8, () => got.push(m)); setImmediate(() => got.push(m.toUpperCase())); }
          while (got.length < 6) await new Promise((next) => setImmediate(next));
          return got.join("");
        }`) + '\nimport crypto from "node:crypto";',
      { compatibility_flags: ["nodejs_compat"] },
      { runtime: builtins() },
    );
    await rig.open();
    const ticks = rig.send("/a/ticks", "GET");
    await rig.run();
    for (let i = 0; i < 3; i++) await rig.timers("do:Room/a", rig.T + MS);
    await rig.run();
    expect(rig.response(ticks)?.text).toBe("3 ticks");
    const callbacks = new Set<string>();
    const immediates = new Set<string>();
    for (let seed = 1n; seed <= 20n; seed++) {
      const c = rig.send("/a/order", "GET");
      while (rig.queue.length > 0) {
        const m = rig.queue.shift()!;
        await rig.handle({ op: "turn", node: m.to, nowNs: rig.T, deliver: m, schedules: { runtime: { strategy: "random", seed } } });
      }
      const { text } = rig.response(c)!;
      callbacks.add(text.replace(/[A-Z]/g, ""));
      immediates.add(text.replace(/[a-z]/g, ""));
    }
    expect(callbacks.size).toBeGreaterThan(1);
    expect([...immediates]).toEqual(["ABC"]);
  });

  for (const [name, runtime] of RUNTIMES) {
    for (const later of ["setTimeout(use, 5)", "setInterval(use, 5)", "setImmediate(use)", 'AbortSignal.timeout(5).addEventListener("abort", use)', "ch.port1.onmessage = use; ch.port2.postMessage(1)"]) {
      test(`${later} works for the object that calls it, after waiting for a promise of another's, on ${name}`, async () => {
        const rig = rigFor(
          worker(`
            async go() {
              cached ??= this.env.API.fetch("http://api/init").then((res) => res.text());
              await cached;
              const ch = new MessageChannel();
              await new Promise((done) => {
                const use = () => { ch.port1.close(); this.env.JOBS.send("job"); kept.jobs.send("job"); this.env.API.fetch("http://api/late"); done(); };
                ${later};
              });
              return "done";
            }`) + "\nlet cached;",
          { services: [{ binding: "API", service: "payments" }], queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] } },
          { runtime: runtime() },
        );
        await rig.open();
        rig.send("/a/go", "GET");
        rig.send("/b/go", "GET");
        await rig.run();
        expect(rig.payments.map((m) => m.from)).toEqual(["do:Room/a"]);
        rig.pay(rig.payments[0]!);
        const out = (await rig.run()).flatMap((r) => r.out);
        for (const node of ["do:Room/a", "do:Room/b"]) out.push(...(await rig.timers(node, rig.T + 5n * MS)).out);
        expect(out.filter((m) => m.kind === "enqueue").map((m) => m.from).sort()).toEqual(["do:Room/a", "do:Room/a", "do:Room/b", "do:Room/b"]);
        expect(rig.payments.map((m) => m.from).sort()).toEqual(["do:Room/a", "do:Room/b"]);
      });
    }

    test(`a binding the class keeps works for each object while another is held or restarted, on ${name}`, async () => {
      const rig = rigFor(
        worker(`
          hold() { return this.ctx.blockConcurrencyWhile(async () => { await kept.kv.put("held", "yes"); return (await fetch(this.env.PAYMENTS_URL)).text(); }); }
          async use() { await kept.kv.put(this.ctx.id.name, "used"); return kept.kv.get(this.ctx.id.name); }
          call() { return kept.rooms.getByName("c").use(); }
          async pay() { return (await kept.api.fetch("http://api/charge")).text(); }
          async send() { await kept.jobs.send("job"); return "sent"; }`),
        { services: [{ binding: "API", service: "payments" }], queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] } },
        { runtime: runtime() },
      );
      await rig.open();
      const held = rig.send("/a/hold", "GET");
      await rig.run();
      expect(rig.payments.length).toBe(1);
      const waiting = rig.send("/a/use", "GET");
      expect(await get(rig, "/b/use")).toBe("used");
      expect(await get(rig, "/b/call")).toBe("used");
      const paid = rig.send("/b/pay", "GET");
      await rig.run();
      expect(rig.payments.map((m) => m.from)).toEqual(["do:Room/a", "do:Room/b"]);
      for (const m of [...rig.payments]) rig.pay(m);
      await rig.run();
      expect(rig.response(paid)!.text).toBe("ok");
      expect(rig.response(held)!.text).toBe("ok");
      expect(rig.response(waiting)!.text).toBe("used");
      const sent = rig.send("/b/send", "GET");
      const out = [...(await rig.next()).out, ...(await rig.next()).out];
      expect(out.filter((m) => m.kind === "enqueue").map((m) => m.from)).toEqual(["do:Room/b"]);
      rig.queue = rig.queue.filter((m) => m.kind !== "enqueue");
      await rig.run();
      expect(rig.response(sent)!.text).toBe("sent");
      // The first object to run is the one the binding was made for.
      await rig.evict("do:Room/a");
      expect(await get(rig, "/b/call")).toBe("used");
      expect(await get(rig, "/a/call")).toBe("used");
    });

    test(`a KV binding the class keeps knows which object wrote and which reads, on ${name}`, async () => {
      const rig = rigFor(
        worker(`
          async put() { await kept.kv.put("k", this.ctx.id.name); return "ok"; }
          get() { return kept.kv.get("k"); }`),
        {},
        { runtime: runtime() },
      );
      await rig.open();
      /** How many times a read of the key could have given an older value: once for another object's write. */
      const choices = async (path: string) => {
        rig.send(path, "GET");
        const replies = await rig.run();
        return replies.flatMap((r) => r.decisions.platform.decisions).length;
      };
      expect(await choices("/a/put")).toBe(0);
      expect(await choices("/a/get")).toBe(0);
      expect(await choices("/b/get")).toBe(1);
      expect(await choices("/b/put")).toBe(0);
      expect(await choices("/b/get")).toBe(0);
      expect(await choices("/a/get")).toBe(1);
    });
  }

  for (const [name, runtime] of [...RUNTIMES, ["effect()", () => effect()] as const]) {
    for (const coalesce of [true, false]) {
      test(`an object's own KV and queue operations are its own while a request waits for it, on ${name}, coalesce: ${coalesce}`, async () => {
        const rig = rigFor(
          `export class Room {
            constructor(ctx, env) { this.ctx = ctx; this.env = env; }
            fetch(request) {
              if (request.url.endsWith("/get")) return this.env.KV.get("k").then((v) => new Response(v));
              return this.ctx.blockConcurrencyWhile(async () => {
                await this.env.API.fetch("http://api/");
                await this.env.JOBS.send("job");
                await this.env.KV.put("k", this.ctx.id.name);
                return new Response("ok");
              });
            }
          }
          export default { fetch: (request, env) => env.ROOM.getByName(new URL(request.url).pathname.split("/")[1]).fetch(request) };`,
          { queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] }, services: [{ binding: "API", service: "payments" }] },
          { runtime: runtime(), coalesce },
        );
        await rig.open();
        await get(rig, "/a/get");
        rig.send("/b/hold", "GET");
        await rig.run();
        rig.send("/b/get", "GET");
        await rig.run();
        rig.pay(rig.payments[0]!);
        const { out } = await rig.next();
        expect(out.filter((m) => m.kind === "enqueue").map((m) => m.from)).toEqual(["do:Room/b"]);
        rig.queue = rig.queue.filter((m) => m.kind !== "enqueue");
        await rig.run();
        // A read has a choice only when another object wrote the value.
        const choices = async (path: string) => {
          rig.send(path, "GET");
          return (await rig.run()).flatMap((r) => r.decisions.platform.decisions.filter((c) => c.runnable.length > 1)).length;
        };
        expect(await choices("/b/get")).toBe(0);
        expect(await choices("/a/get")).toBe(1);
      });
    }

    test(`what an evicted object's code still does is its own, on ${name}`, async () => {
      const rig = rigFor(
        `export class Room {
          constructor(ctx, env) { this.env = env; }
          fetch(request) {
            const { JOBS } = this.env;
            request.signal.addEventListener("abort", () => JOBS.send("0"));
            return new Response(new ReadableStream({ start: (c) => c.enqueue(new Uint8Array(1)), async cancel() { await JOBS.send("1"); await JOBS.send("2"); } }));
          }
        }
        export default { fetch: (request, env) => env.ROOM.getByName(new URL(request.url).pathname).fetch(request), queue() {} };`,
        { queues: { producers: [{ binding: "JOBS", queue: "jobs" }], consumers: [{ queue: "jobs" }] } },
        { runtime: runtime() },
      );
      await rig.open();
      for (const path of ["/a", "/b"]) rig.send(path, "GET");
      await rig.run();
      const replies = [await rig.act("worker", { kind: "reset-isolate", isolate: "Room" }), ...(await rig.run())];
      expect(replies.flatMap((r) => r.out).filter((m) => m.kind === "enqueue").map((m) => m.from)).toEqual(["do:Room//a", "do:Room//a", "do:Room//b", "do:Room//b", "do:Room//a", "do:Room//b"]);
    });
  }

  test("classes wired as Effect share it too, and a kept binding works for each object", async () => {
    let kept: { API: { fetch(url: string): Promise<Response> }; NOTE?: string } | undefined;
    const rig = rigFor(worker(""), { services: [{ binding: "API", service: "payments" }] }, {
      runtime: effect(),
      durableObjects: {
        Room: {
          layer: (_tear, state, env) => {
            kept ??= env;
            env.NOTE = `${env.NOTE ?? ""}${state.id.name}`;
            return Layer.empty as Layer.Layer<any>;
          },
          fetch: () => Effect.promise(async () => new Response(`${await (await kept!.API.fetch("http://api/")).text()} ${kept!.NOTE}`)),
        },
      },
    });
    await rig.open();
    const calls = ["/a", "/b"].map((name) => rig.send(`/to${name}`, "GET"));
    await rig.run();
    expect(rig.payments.map((m) => m.from)).toEqual(["do:Room/a", "do:Room/b"]);
    for (const m of [...rig.payments]) rig.pay(m);
    await rig.run();
    expect(calls.map((c) => rig.response(c)!.text)).toEqual(["ok ab", "ok ab"]);
  });
});

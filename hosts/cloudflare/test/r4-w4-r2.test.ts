/**
 * R2 isn't emulated: the config records the declared `r2_buckets`, and a trial opens only when the
 * `env` option supplies every one of them.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { builtins, globalsInstalled } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import { type CloudflareContext, type CloudflareOptions, cloudflare, loadWrangler, parseToml, TomlError, wranglerConfig } from "../src/index.ts";
import { Rig, URLS } from "./helpers.ts";

const dirs: string[] = [];
const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-r2-"));
  dirs.push(dir);
  return dir;
}

/** Writes `text` to a config file called `name`, and returns its path. */
function config(name: string, text: string): string {
  const path = join(tempDir(), name);
  writeFileSync(path, text);
  return path;
}

describe("r2_buckets in the config", () => {
  const BUCKETS = [
    { binding: "BUCKET", bucketName: "my-bucket" },
    { binding: "ASSETS", bucketName: null },
  ];

  test.each([
    ["wrangler.toml", 'main = "w.ts"\n[[r2_buckets]]\nbinding = "BUCKET"\nbucket_name = "my-bucket"\n[[r2_buckets]]\nbinding = "ASSETS"\n'],
    ["wrangler.toml", 'main = "w.ts"\nr2_buckets = [{ binding = "BUCKET", bucket_name = "my-bucket" }, { binding = "ASSETS" }]\n'],
    ["wrangler.jsonc", '{\n  "main": "w.ts",\n  // Two buckets.\n  "r2_buckets": [\n    { "binding": "BUCKET", "bucket_name": "my-bucket" },\n    { "binding": "ASSETS" },\n  ],\n}'],
  ])("are recorded from %s: %j", (name, text) => {
    expect(loadWrangler(config(name, text)).r2Buckets).toEqual(BUCKETS);
  });

  test("are none when there are none", () => {
    expect(wranglerConfig(parseToml('main = "w.ts"'), "/").r2Buckets).toEqual([]);
    expect(wranglerConfig({ main: "w.ts", r2_buckets: [] }, "/").r2Buckets).toEqual([]);
  });

  test("are the top level's, as KV's and D1's are: env.<name> isn't read", () => {
    const top = 'main = "w.ts"\n[[kv_namespaces]]\nbinding = "KV"\n[[d1_databases]]\nbinding = "DB"\n[[r2_buckets]]\nbinding = "BUCKET"\n';
    const staging = '[[env.staging.kv_namespaces]]\nbinding = "KV2"\n[[env.staging.d1_databases]]\nbinding = "DB2"\n[[env.staging.r2_buckets]]\nbinding = "BUCKET2"\n';
    const names = (text: string) => {
      const c = wranglerConfig(parseToml(text), "/");
      return [c.kvNamespaces, c.d1Databases, c.r2Buckets].map((bindings) => bindings.map((b) => b.binding));
    };
    expect(names(top + staging)).toEqual([["KV"], ["DB"], ["BUCKET"]]);
    expect(names('main = "w.ts"\n' + staging)).toEqual([[], [], []]);
    const json = { main: "w.ts", r2_buckets: [{ binding: "BUCKET" }], env: { staging: { r2_buckets: [{ binding: "BUCKET2" }] } } };
    expect(loadWrangler(config("wrangler.json", JSON.stringify(json))).r2Buckets).toEqual([{ binding: "BUCKET", bucketName: null }]);
  });

  test("an empty binding name is accepted, matching Wrangler and workerd", () => {
    expect(wranglerConfig(parseToml('main = "w.ts"\n[[r2_buckets]]\nbinding = ""\n'), "/").r2Buckets).toEqual([{ binding: "", bucketName: null }]);
  });

  test.each([
    ['r2_buckets = "BUCKET"', "r2_buckets must be an array of tables"],
    ['r2_buckets = ["BUCKET"]', "r2_buckets must be an array of tables"],
    ['[r2_buckets]\nbinding = "BUCKET"', "r2_buckets must be an array of tables"],
    ['[[r2_buckets]]\nbucket_name = "my-bucket"', "each r2_buckets entry needs binding"],
    ["[[r2_buckets]]\nbinding = 1", "each r2_buckets entry needs binding"],
    ['[[r2_buckets]]\nbinding = "A"\n[[r2_buckets]]\nbinding = "A"', "binding A is declared twice"],
    ['[[kv_namespaces]]\nbinding = "A"\n[[r2_buckets]]\nbinding = "A"', "binding A is declared twice"],
    ['[vars]\nA = "text"\n[[r2_buckets]]\nbinding = "A"', "binding A is declared twice"],
  ])("are checked: %j", (text, message) => {
    const load = () => wranglerConfig(parseToml(`main = "w.ts"\n${text}`), "/");
    expect(load).toThrow(TomlError);
    expect(load).toThrow(message);
  });
});

describe("a trial of a Worker with r2_buckets", () => {
  const RUNTIMES = [["builtins()", () => builtins()], ["effect({ patchBuiltins: true })", () => effect({ patchBuiltins: true })]] as const;
  const BUCKET = [{ binding: "BUCKET", bucket_name: "my-bucket" }];

  /** `PUT /<key>` and `GET /<key>` use the bucket in the Worker, and `/object/<key>` in a Durable Object. */
  const WORKER = `
    async function run(request, env) {
      const key = new URL(request.url).pathname.split("/").at(-1);
      if (request.method === "PUT") {
        await env.BUCKET.put(key, await request.text());
        return new Response("stored");
      }
      const object = await env.BUCKET.get(key);
      return object === null ? new Response("none", { status: 404 }) : new Response(await object.text());
    }
    export class Room { constructor(state, env) { this.env = env; } fetch(request) { return run(request, this.env); } }
    export default { fetch: (request, env) => new URL(request.url).pathname.startsWith("/object/") ? env.ROOM.getByName("a").fetch(request) : run(request, env) };`;

  /** A stand-in with the part of R2 the Worker uses. Its objects are files, so a restarted host still has them. */
  function bucket({ dataDir }: CloudflareContext) {
    const dir = join(dataDir, "r2");
    mkdirSync(dir, { recursive: true });
    return {
      put: async (key: string, text: string) => writeFileSync(join(dir, key), text),
      get: async (key: string) => (existsSync(join(dir, key)) ? { text: async () => readFileSync(join(dir, key), "utf8") } : null),
    };
  }

  function rigFor(r2_buckets: object[], options: CloudflareOptions = {}): Rig {
    const dir = tempDir();
    writeFileSync(join(dir, "worker.js"), WORKER);
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ main: "worker.js", durable_objects: { bindings: [{ name: "ROOM", class_name: "Room" }] }, r2_buckets }));
    const rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), ...options }));
    rigs.push(rig);
    return rig;
  }

  const open = (rig: Rig, dataDir = tempDir(), restart = false) =>
    rig.handle({ op: "open", seed: 1n, nowNs: rig.T, nodes: ["worker"], urls: URLS, dataDir, bug: null, restart });

  const refused = (binding: string, problem: string) => ({
    ok: false,
    error: { kind: "defect", message: `r2_buckets binding ${binding} ${problem}: tear doesn't emulate R2, so supply a stand-in for it through the env option` },
  });
  const missing = (binding: string) => refused(binding, "is missing");
  const notObject = (binding: string) => refused(binding, "must be an object");
  const NOT_OBJECTS = [null, "text", "", 123, 0, Number.NaN, true, false, Symbol("bucket"), 1n];

  async function request(rig: Rig, method: string, path: string, body?: string) {
    const conn = rig.send(path, method, body);
    for (const reply of await rig.run()) if (!reply.ok) throw new Error(reply.error.message);
    return rig.response(conn);
  }

  for (const [name, runtime] of RUNTIMES) {
    test(`doesn't open without a stand-in, and leaves nothing installed, on ${name}`, async () => {
      const nonEnum = {};
      Object.defineProperty(nonEnum, "BUCKET", { value: {}, enumerable: false });
      for (const env of [
        undefined,
        () => ({}),
        () => ({ bucket: {}, PAYMENTS_URL: "" }),
        () => ({ BUCKET: undefined }),
        () => Object.create({ BUCKET: {} }),
        () => nonEnum,
      ]) {
        const rig = rigFor(BUCKET, { runtime: runtime(), ...(env === undefined ? {} : { env }) });
        expect(await open(rig)).toMatchObject(missing("BUCKET"));
        expect(globalsInstalled()).toBe(false);
        expect("WebSocketPair" in globalThis).toBe(false);
      }
    });

    test(`doesn't open with a stand-in that isn't an object, and leaves nothing installed, on ${name}`, async () => {
      for (const value of NOT_OBJECTS) {
        const rig = rigFor(BUCKET, { runtime: runtime(), env: () => ({ BUCKET: value }) });
        expect([value, await open(rig)]).toMatchObject([value, notObject("BUCKET")]);
        expect(globalsInstalled()).toBe(false);
        expect("WebSocketPair" in globalThis).toBe(false);
      }
    });

    test(`takes a function with R2's methods as a stand-in, on ${name}`, async () => {
      const rig = rigFor(BUCKET, { runtime: runtime(), env: (ctx) => ({ BUCKET: Object.assign(() => {}, bucket(ctx)) }) });
      expect(await open(rig)).toMatchObject({ ok: true });
      expect(await request(rig, "PUT", "/a.txt", "hello")).toEqual({ status: 200, text: "stored" });
      expect(await request(rig, "GET", "/object/a.txt")).toEqual({ status: 200, text: "hello" });
    });

    test(`uses the stand-in in the Worker and its objects, before and after a restart, on ${name}`, async () => {
      let supply = true;
      let broken: { readonly value: unknown } | null = null;
      const rig = rigFor(BUCKET, { runtime: runtime(), env: (ctx) => (broken !== null ? { BUCKET: broken.value } : supply ? { BUCKET: bucket(ctx) } : {}) });
      const dataDir = tempDir();
      expect(await open(rig, dataDir)).toMatchObject({ ok: true });
      expect(await request(rig, "GET", "/a.txt")).toEqual({ status: 404, text: "none" });
      expect(await request(rig, "PUT", "/a.txt", "hello")).toEqual({ status: 200, text: "stored" });
      expect(await request(rig, "GET", "/object/a.txt")).toEqual({ status: 200, text: "hello" });
      expect(await request(rig, "PUT", "/object/b.txt", "from the object")).toEqual({ status: 200, text: "stored" });
      await rig.close();

      // A restart calls env(ctx) again, and checks it again.
      supply = false;
      expect(await open(rig, dataDir, true)).toMatchObject(missing("BUCKET"));
      expect(globalsInstalled()).toBe(false);
      for (const value of NOT_OBJECTS) {
        broken = { value };
        expect([value, await open(rig, dataDir, true)]).toMatchObject([value, notObject("BUCKET")]);
        expect(globalsInstalled()).toBe(false);
        expect("WebSocketPair" in globalThis).toBe(false);
      }
      broken = null;
      supply = true;
      expect(await open(rig, dataDir, true)).toMatchObject({ ok: true });
      expect(await request(rig, "GET", "/b.txt")).toEqual({ status: 200, text: "from the object" });
      expect(await request(rig, "GET", "/object/a.txt")).toEqual({ status: 200, text: "hello" });
    });
  }

  test("names the one binding of two that is missing or isn't an object", async () => {
    const two = [...BUCKET, { binding: "ASSETS" }];
    expect(await open(rigFor(two, { env: () => ({ BUCKET: {} }) }))).toMatchObject(missing("ASSETS"));
    expect(await open(rigFor(two, { env: () => ({ ASSETS: {} }) }))).toMatchObject(missing("BUCKET"));
    expect(await open(rigFor(two, { env: () => ({ BUCKET: {}, ASSETS: null }) }))).toMatchObject(notObject("ASSETS"));
    expect(await open(rigFor(two, { env: () => ({ BUCKET: "text" }) }))).toMatchObject(notObject("BUCKET"));
    expect(await open(rigFor(two, { env: () => ({ ASSETS: {}, BUCKET: {} }) }))).toMatchObject({ ok: true });
  });

  test.each(["toString", "constructor", "hasOwnProperty"])("isn't supplied with a binding named %s by every object having one", async (binding) => {
    expect(await open(rigFor([{ binding }], { env: () => ({}) }))).toMatchObject(missing(binding));
    expect(await open(rigFor([{ binding }], { env: () => ({ [binding]: {} }) }))).toMatchObject({ ok: true });
  });

  test("snapshots env getters once for both R2 and non-R2 Workers", async () => {
    let r2Reads = 0;
    const r2Rig = rigFor(BUCKET, {
      env: (ctx) => ({
        get BUCKET() {
          return ++r2Reads === 1 ? bucket(ctx) : undefined;
        },
      }),
    });
    expect(await open(r2Rig)).toMatchObject({ ok: true });
    expect(r2Reads).toBe(1);
    expect(await request(r2Rig, "PUT", "/k.txt", "once")).toEqual({ status: 200, text: "stored" });
    expect(await request(r2Rig, "GET", "/k.txt")).toEqual({ status: 200, text: "once" });
    expect(await request(r2Rig, "GET", "/object/k.txt")).toEqual({ status: 200, text: "once" });
    expect(r2Reads).toBe(1);

    let plainReads = 0;
    const dir = tempDir();
    writeFileSync(join(dir, "worker.js"), `export default { fetch(_req, env) { return new Response(String(env.TOKEN)); } };\n`);
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ main: "worker.js" }));
    const plainRig = new Rig(
      cloudflare({
        wrangler: join(dir, "wrangler.json"),
        env: () => ({
          get TOKEN() {
            return ++plainReads === 1 ? "ok" : "second";
          },
        }),
      }),
    );
    rigs.push(plainRig);
    expect(await open(plainRig)).toMatchObject({ ok: true });
    expect(plainReads).toBe(1);
    expect(await request(plainRig, "GET", "/")).toEqual({ status: 200, text: "ok" });
    expect(plainReads).toBe(1);

    // A one-shot `then` getter must not be read twice by Promise assimilation on either runtime.
    for (const [, makeRuntime] of RUNTIMES) {
      let thenR2Reads = 0;
      const thenDir = tempDir();
      writeFileSync(
        join(thenDir, "worker.js"),
        `export default { async fetch(_req, env) { const o = await env.then.get("k"); return new Response(await o.text()); } };\n`,
      );
      writeFileSync(join(thenDir, "wrangler.json"), JSON.stringify({ main: "worker.js", r2_buckets: [{ binding: "then" }] }));
      const thenR2Rig = new Rig(
        cloudflare({
          wrangler: join(thenDir, "wrangler.json"),
          runtime: makeRuntime(),
          env: () => ({
            get then() {
              return ++thenR2Reads === 1 ? { get: async () => ({ text: async () => "then-ok" }) } : undefined;
            },
          }),
        }),
      );
      rigs.push(thenR2Rig);
      expect(await open(thenR2Rig)).toMatchObject({ ok: true });
      expect(thenR2Reads).toBe(1);
      expect(await request(thenR2Rig, "GET", "/")).toEqual({ status: 200, text: "then-ok" });

      let thenPlainReads = 0;
      const thenPlainDir = tempDir();
      writeFileSync(join(thenPlainDir, "worker.js"), `export default { fetch(_req, env) { return new Response(String(env.then)); } };\n`);
      writeFileSync(join(thenPlainDir, "wrangler.json"), JSON.stringify({ main: "worker.js" }));
      const thenPlainRig = new Rig(
        cloudflare({
          wrangler: join(thenPlainDir, "wrangler.json"),
          runtime: makeRuntime(),
          env: () => ({
            get then() {
              return ++thenPlainReads === 1 ? "plain-then" : "second";
            },
          }),
        }),
      );
      rigs.push(thenPlainRig);
      expect(await open(thenPlainRig)).toMatchObject({ ok: true });
      expect(thenPlainReads).toBe(1);
      expect(await request(thenPlainRig, "GET", "/")).toEqual({ status: 200, text: "plain-then" });
    }
  });

  test("an earlier env getter that deletes or hides a later R2 binding fails validation", async () => {
    const deletingRig = rigFor(BUCKET, {
      env: () => {
        const obj = Object.create({ BUCKET: {} }) as Record<string, unknown>;
        Object.defineProperty(obj, "FIRST", {
          enumerable: true,
          get() {
            delete obj["BUCKET"];
            return 1;
          },
        });
        obj["BUCKET"] = {};
        return obj;
      },
    });
    expect(await open(deletingRig)).toMatchObject(missing("BUCKET"));

    const hidingRig = rigFor(BUCKET, {
      env: () => {
        const obj: Record<string, unknown> = {};
        Object.defineProperty(obj, "FIRST", {
          enumerable: true,
          get() {
            Object.defineProperty(obj, "BUCKET", { enumerable: false });
            return 1;
          },
        });
        obj["BUCKET"] = {};
        return obj;
      },
    });
    expect(await open(hidingRig)).toMatchObject(missing("BUCKET"));
  });

  test("an explicit __proto__ stand-in works without mutating env's prototype", async () => {
    const dir = tempDir();
    writeFileSync(
      join(dir, "worker.js"),
      `export default {
        async fetch(_req, env) {
          const own = Object.hasOwn(env, "__proto__");
          const protoOk = Object.getPrototypeOf(env) === Object.prototype;
          const obj = await env["__proto__"].get("k");
          return new Response(JSON.stringify({ own, protoOk, text: await obj.text() }));
        },
      };\n`,
    );
    writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ main: "worker.js", r2_buckets: [{ binding: "__proto__" }] }));
    const missingRig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), env: () => ({}) }));
    rigs.push(missingRig);
    expect(await open(missingRig)).toMatchObject(missing("__proto__"));

    const nullProtoBucket = Object.assign(Object.create(null), {
      get: async () => ({ text: async () => "safe" }),
    });
    const okRig = new Rig(
      cloudflare({
        wrangler: join(dir, "wrangler.json"),
        env: () => Object.defineProperty({}, "__proto__", { value: nullProtoBucket, enumerable: true }),
      }),
    );
    rigs.push(okRig);
    expect(await open(okRig)).toMatchObject({ ok: true });
    expect(await request(okRig, "GET", "/")).toEqual({ status: 200, text: JSON.stringify({ own: true, protoOk: true, text: "safe" }) });
  });

  test("an R2 stand-in that is missing or isn't an object fails before the Worker module is evaluated", async () => {
    const key = "__tearR2TopLevelSideEffect";
    const g = globalThis as Record<string, unknown>;
    delete g[key];
    try {
      const dir = tempDir();
      writeFileSync(
        join(dir, "worker.js"),
        `globalThis[${JSON.stringify(key)}] = (globalThis[${JSON.stringify(key)}] ?? 0) + 1;\nexport default { fetch() { return new Response("ok"); } };\n`,
      );
      writeFileSync(join(dir, "wrangler.json"), JSON.stringify({ main: "worker.js", r2_buckets: BUCKET }));
      const failRig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json") }));
      rigs.push(failRig);
      expect(await open(failRig)).toMatchObject(missing("BUCKET"));
      expect(g[key]).toBeUndefined();
      for (const [, runtime] of RUNTIMES) {
        for (const value of NOT_OBJECTS) {
          const rig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), runtime: runtime(), env: () => ({ BUCKET: value }) }));
          rigs.push(rig);
          expect([value, await open(rig)]).toMatchObject([value, notObject("BUCKET")]);
          expect(g[key]).toBeUndefined();
        }
      }

      const okRig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.json"), env: () => ({ BUCKET: {} }) }));
      rigs.push(okRig);
      expect(await open(okRig)).toMatchObject({ ok: true });
      expect(g[key]).toBe(1);
    } finally {
      delete g[key];
    }
  });

  test("a var with the binding's name is rejected as a duplicate binding even when a stand-in is supplied", async () => {
    const dir = tempDir();
    writeFileSync(join(dir, "worker.js"), WORKER);
    writeFileSync(join(dir, "wrangler.toml"), 'main = "worker.js"\n[vars]\nBUCKET = "text"\n[[r2_buckets]]\nbinding = "BUCKET"\n');
    const tomlRig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.toml"), env: () => ({ BUCKET: {} }) }));
    rigs.push(tomlRig);
    const tomlReply = await open(tomlRig);
    expect(tomlReply).toMatchObject({ ok: false, error: { kind: "defect" } });
    if (!tomlReply.ok) expect(tomlReply.error.message).toContain("binding BUCKET is declared twice");

    writeFileSync(join(dir, "wrangler.jsonc"), '{\n  "main": "worker.js",\n  "vars": { "BUCKET": "text" },\n  "r2_buckets": [{ "binding": "BUCKET" }]\n}\n');
    const jsonRig = new Rig(cloudflare({ wrangler: join(dir, "wrangler.jsonc"), env: () => ({ BUCKET: {} }) }));
    rigs.push(jsonRig);
    const jsonReply = await open(jsonRig);
    expect(jsonReply).toMatchObject({ ok: false, error: { kind: "defect" } });
    if (!jsonReply.ok) expect(jsonReply.error.message).toContain("binding BUCKET is declared twice");
  });
});

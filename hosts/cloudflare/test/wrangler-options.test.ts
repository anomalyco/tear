/**
 * `cloudflare()` option and config loading regressions: an explicit `main` supplies or overrides
 * wrangler's, duplicate binding names are refused across the file and options, and config errors
 * surface at open as trial defects instead of during host construction.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { globalsInstalled } from "@tear/host/builtins";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { cloudflare, type CloudflareOptions, loadWrangler, parseToml, wranglerConfig } from "../src/index.ts";
import { Rig, URLS, fixtureHost } from "./helpers.ts";

const dirs: string[] = [];
const rigs: Rig[] = [];

afterEach(async () => {
  for (const rig of rigs.splice(0)) await rig.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "tear-cf-wrangler-options-"));
  dirs.push(dir);
  return dir;
}

function writeWorker(path: string, text: string): void {
  writeFileSync(path, `export default { fetch() { return new Response(${JSON.stringify(text)}); } };\n`);
}

function writeBoxWorker(path: string): void {
  writeFileSync(
    path,
    [
      `export class Box { fetch() { return new Response("box"); } }`,
      `export class Other { fetch() { return new Response("other"); } }`,
      `export default { fetch() { return new Response("ok"); } };`,
      "",
    ].join("\n"),
  );
}

function rigFor(opts: CloudflareOptions): Rig {
  const rig = new Rig(cloudflare(opts));
  rigs.push(rig);
  return rig;
}

async function openReply(opts: CloudflareOptions) {
  const rig = rigFor(opts);
  return rig.handle({
    op: "open",
    seed: 1n,
    nowNs: rig.T,
    nodes: ["worker"],
    urls: URLS,
    dataDir: tempDir(),
    bug: null,
    restart: false,
  });
}

describe("cloudflare() wrangler overrides", () => {
  test("main supplies the entry module for a wrangler.toml without main", async () => {
    const dir = tempDir();
    const toml = join(dir, "no-main.toml");
    const worker = join(dir, "worker.ts");
    writeFileSync(toml, 'name = "no-main"\n');
    writeWorker(worker, "from-main");
    const rig = rigFor({ wrangler: toml, main: worker });
    await rig.open();
    const conn = rig.send("/", "GET");
    await rig.run();
    expect(rig.response(conn)).toEqual({ status: 200, text: "from-main" });
  });

  test("main overrides a main already declared in wrangler.toml", async () => {
    const dir = tempDir();
    const toml = join(dir, "wrangler.toml");
    const tomlWorker = join(dir, "toml-worker.ts");
    const worker = join(dir, "worker.ts");
    writeFileSync(toml, 'main = "./toml-worker.ts"\n');
    writeWorker(tomlWorker, "from-toml");
    writeWorker(worker, "from-main");
    const rig = rigFor({ wrangler: toml, main: worker });
    await rig.open();
    const conn = rig.send("/", "GET");
    await rig.run();
    expect(rig.response(conn)).toEqual({ status: 200, text: "from-main" });
  });

  test("a relative main option resolves from the working directory", async () => {
    const dir = tempDir();
    const toml = join(dir, "no-main.toml");
    const worker = join(dir, "worker.ts");
    writeFileSync(toml, 'name = "no-main"\n');
    writeWorker(worker, "from-relative-cwd");
    const rig = rigFor({ wrangler: toml, main: relative(process.cwd(), worker) });
    await rig.open();
    const conn = rig.send("/", "GET");
    await rig.run();
    expect(rig.response(conn)).toEqual({ status: 200, text: "from-relative-cwd" });
  });

  test("a relative WranglerOptions.main resolves from the wrangler file's directory", () => {
    const dir = tempDir();
    const toml = join(dir, "wrangler.toml");
    const worker = join(dir, "worker.ts");
    writeFileSync(toml, 'name = "no-main"\n');
    writeWorker(worker, "from-toml-dir");
    expect(loadWrangler(toml, { main: "./worker.ts" }).main).toBe(worker);
  });

  test("rejects an empty or whitespace-only main option as a defect before resolving", async () => {
    for (const main of ["", "   ", "\t\n"]) {
      const reply = await openReply({ main });
      expect(reply).toMatchObject({ ok: false, error: { kind: "defect" } });
      if (!reply.ok) expect(reply.error.message).toMatch(/needs main/);
    }
  });

  test("rejects a non-string main option as a defect before resolving", async () => {
    for (const main of [42, null, {}, ["worker.ts"]]) {
      const reply = await openReply({ main: main as unknown as string });
      expect(reply).toMatchObject({ ok: false, error: { kind: "defect" } });
      if (!reply.ok) expect(reply.error.message).toMatch(/needs main/);
    }
  });

  test("rejects an empty or whitespace-only main in wrangler.toml", async () => {
    for (const main of ["", "   ", "\t\n"]) {
      const tomlText = `main = ${JSON.stringify(main)}\n`;
      expect(() => wranglerConfig(parseToml(tomlText), "/tmp")).toThrow(/needs main/);

      const dir = tempDir();
      const toml = join(dir, "wrangler.toml");
      writeFileSync(toml, tomlText);
      const reply = await openReply({ wrangler: toml });
      expect(reply).toMatchObject({ ok: false, error: { kind: "defect" } });
      if (!reply.ok) expect(reply.error.message).toMatch(/needs main/);
    }
  });

  test("neither wrangler's main nor the main option fails open as a clear defect", async () => {
    const dir = tempDir();
    const toml = join(dir, "no-main.toml");
    writeFileSync(toml, 'name = "no-main"\n');
    const reply = await openReply({ wrangler: toml });
    expect(reply).toMatchObject({ ok: false, error: { kind: "defect" } });
    if (!reply.ok) expect(reply.error.message).toMatch(/needs main/);
  });

  test("a failed config open releases the runtime hooks and leaves the warm host reusable", async () => {
    const dir = tempDir();
    const toml = join(dir, "no-main.toml");
    writeFileSync(toml, 'name = "no-main"\n');
    const rig = rigFor({ wrangler: toml });
    for (let attempt = 0; attempt < 2; attempt++) {
      const reply = await rig.handle({
        op: "open",
        seed: 1n,
        nowNs: rig.T,
        nodes: ["worker"],
        urls: URLS,
        dataDir: tempDir(),
        bug: null,
        restart: false,
      });
      expect(reply).toMatchObject({ ok: false, error: { kind: "defect" } });
      expect(globalsInstalled()).toBe(false);
    }
  });
});

describe("cloudflare() duplicate binding names", () => {
  const cases: {
    name: string;
    toml: (dir: string) => string;
    opts: (dir: string, toml: string) => CloudflareOptions;
    duplicate: string;
  }[] = [
    {
      name: "a Durable Object binding repeated between wrangler.toml and bindings",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n[[durable_objects.bindings]]\nname = "BOX"\nclass_name = "Box"\n';
      },
      opts: (_dir, toml) => ({ wrangler: toml, bindings: [{ name: "BOX", className: "Other" }] }),
      duplicate: "BOX",
    },
    {
      name: "a bindings option colliding with a KV namespace in wrangler.toml",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n[[kv_namespaces]]\nbinding = "KV"\n';
      },
      opts: (_dir, toml) => ({ wrangler: toml, bindings: [{ name: "KV", className: "Box" }] }),
      duplicate: "KV",
    },
    {
      name: "a binding name repeated within the bindings option",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n';
      },
      opts: (_dir, toml) => ({
        wrangler: toml,
        bindings: [
          { name: "BOX", className: "Box" },
          { name: "BOX", className: "Other" },
        ],
      }),
      duplicate: "BOX",
    },
    {
      name: "a bindings option colliding with a D1 database in wrangler.toml",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n[[d1_databases]]\nbinding = "DB"\n';
      },
      opts: (_dir, toml) => ({ wrangler: toml, bindings: [{ name: "DB", className: "Box" }] }),
      duplicate: "DB",
    },
    {
      name: "a bindings option colliding with a queue producer in wrangler.toml",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n[[queues.producers]]\nbinding = "JOBS"\nqueue = "jobs"\n';
      },
      opts: (_dir, toml) => ({ wrangler: toml, bindings: [{ name: "JOBS", className: "Box" }] }),
      duplicate: "JOBS",
    },
    {
      name: "a bindings option colliding with a service binding in wrangler.toml",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n[[services]]\nbinding = "API"\nservice = "payments"\n';
      },
      opts: (_dir, toml) => ({ wrangler: toml, bindings: [{ name: "API", className: "Box" }] }),
      duplicate: "API",
    },
  ];

  for (const c of cases) {
    test(`refuses ${c.name}`, async () => {
      const dir = tempDir();
      const toml = join(dir, "wrangler.toml");
      writeFileSync(toml, c.toml(dir));
      const reply = await openReply(c.opts(dir, toml));
      expect(reply).toMatchObject({ ok: false, error: { kind: "defect" } });
      if (!reply.ok) expect(reply.error.message).toContain(`binding ${c.duplicate} is declared twice`);
    });
  }

  test("wranglerConfig refuses duplicate binding names within each binding section", () => {
    const sections: readonly { body: string; name: string }[] = [
      {
        name: "A",
        body: '[[durable_objects.bindings]]\nname = "A"\nclass_name = "A"\n[[durable_objects.bindings]]\nname = "A"\nclass_name = "A"\n',
      },
      { name: "KV", body: '[[kv_namespaces]]\nbinding = "KV"\n[[kv_namespaces]]\nbinding = "KV"\n' },
      { name: "DB", body: '[[d1_databases]]\nbinding = "DB"\n[[d1_databases]]\nbinding = "DB"\n' },
      { name: "JOBS", body: '[[queues.producers]]\nbinding = "JOBS"\nqueue = "jobs"\n[[queues.producers]]\nbinding = "JOBS"\nqueue = "jobs"\n' },
      { name: "API", body: '[[services]]\nbinding = "API"\nservice = "payments"\n[[services]]\nbinding = "API"\nservice = "payments"\n' },
    ];
    for (const { body, name } of sections) {
      expect(() => wranglerConfig(parseToml(`main = "w.ts"\n${body}`), "/")).toThrow(`binding ${name} is declared twice`);
    }
  });
});

describe("cloudflare() dynamic patterns and open defects", () => {
  test("a valid config still lists its dynamic patterns at construction, including option bindings", () => {
    expect(fixtureHost().dynamic).toEqual(["do:Counter/*", "do:Probe/*", "do:Gated/*", "do:Echo/*", "do:Efx/*"]);

    const dir = tempDir();
    writeBoxWorker(join(dir, "worker.ts"));
    const toml = join(dir, "wrangler.toml");
    writeFileSync(toml, 'main = "./worker.ts"\n[[durable_objects.bindings]]\nname = "BOX"\nclass_name = "Box"\n');
    const host = cloudflare({ wrangler: toml, bindings: [{ name: "OTHER", className: "Other" }] });
    expect(host.dynamic).toEqual(["do:Box/*", "do:Other/*"]);
  });

  test("a missing main file fails open as a defect, and the warm host opens again once the file exists", async () => {
    const dir = tempDir();
    const worker = join(dir, "missing.ts");
    const rig = rigFor({ main: worker });
    const failed = await rig.handle({
      op: "open",
      seed: 1n,
      nowNs: rig.T,
      nodes: ["worker"],
      urls: URLS,
      dataDir: tempDir(),
      bug: null,
      restart: false,
    });
    expect(failed).toMatchObject({ ok: false, error: { kind: "defect" } });
    if (!failed.ok) expect(failed.error.message).toContain("missing.ts");

    writeWorker(worker, "reused");
    await rig.open();
    const conn = rig.send("/", "GET");
    await rig.run();
    expect(rig.response(conn)).toEqual({ status: 200, text: "reused" });
  });
});

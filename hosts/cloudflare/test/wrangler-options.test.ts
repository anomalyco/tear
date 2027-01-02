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
import { cloudflare, type CloudflareOptions, type JsonValue, loadWrangler, parseToml, TomlError, wranglerConfig } from "../src/index.ts";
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

  test("wrangler.jsonc and wrangler.json are read like wrangler.toml, with comments and trailing commas", async () => {
    const dir = tempDir();
    writeBoxWorker(join(dir, "worker.ts"));
    const jsonc = join(dir, "wrangler.jsonc");
    writeFileSync(
      jsonc,
      `{
        // The Worker's entry module.
        "name": "box", "main": "./worker.ts",
        "vars": { "GREETING": "hi // there" }, /* one object */
        "durable_objects": { "bindings": [{ "name": "BOX", "class_name": "Box" }] },
        "queues": { "consumers": [{ "queue": "jobs", "max_retries": 2 }], },
      }`,
    );
    expect(loadWrangler(jsonc)).toMatchObject({
      name: "box",
      main: join(dir, "worker.ts"),
      vars: { GREETING: "hi // there" },
      durableObjects: [{ name: "BOX", className: "Box" }],
      queueConsumers: [{ queue: "jobs", maxRetries: 2, maxBatchSize: 10 }],
    });
    const rig = rigFor({ wrangler: jsonc });
    await rig.open();
    const conn = rig.send("/", "GET");
    await rig.run();
    expect(rig.response(conn)).toEqual({ status: 200, text: "ok" });

    const json = join(dir, "wrangler.json");
    writeFileSync(json, '{ "main": "./worker.ts" }');
    expect(loadWrangler(json).main).toBe(join(dir, "worker.ts"));
    writeFileSync(json, '{ "name": "box" }');
    expect(() => loadWrangler(json)).toThrow(/^wrangler\.json: needs main/);
    writeFileSync(json, '{ "main": ');
    expect(() => loadWrangler(json)).toThrow(/^wrangler\.json: /);
    writeFileSync(json, "[]");
    expect(() => loadWrangler(json)).toThrow("wrangler.json: must be an object");
    writeFileSync(json, '{ "main": "./worker.ts", "vars": null }');
    expect(() => loadWrangler(json)).toThrow("wrangler.json line 1: vars can't be null");
    writeFileSync(json, '{ "main": "./worker.ts", "vars": { "A": null } }');
    expect(loadWrangler(json).vars).toEqual({ A: null });
  });

  // As Wrangler 4.176.1: a setting can be left out but not null, and only values inside vars can be null.
  test.each([
    [{ name: null }, "name can't be null"],
    [{ main: null }, "main can't be null"],
    [{ compatibility_date: null }, "compatibility_date can't be null"],
    [{ compatibility_flags: null }, "compatibility_flags must be an array of strings"],
    [{ compatibility_flags: [null] }, "compatibility_flags must be an array of strings"],
    [{ durable_objects: null }, "durable_objects can't be null"],
    [{ durable_objects: { bindings: null } }, "durable_objects.bindings can't be null"],
    [{ durable_objects: { bindings: [null] } }, "each durable_objects binding needs name and class_name"],
    [{ durable_objects: { bindings: [{ name: "BOX", class_name: "Box", script_name: null }] } }, "binding BOX: script_name can't be null"],
    [{ kv_namespaces: null }, "kv_namespaces must be an array of tables"],
    [{ kv_namespaces: [null] }, "kv_namespaces must be an array of tables"],
    [{ kv_namespaces: [{ binding: "KV", id: null }] }, "kv_namespaces entry id can't be null"],
    [{ d1_databases: [null] }, "d1_databases must be an array of tables"],
    [{ d1_databases: [{ binding: "DB", database_name: null }] }, "d1_databases entry database_name can't be null"],
    [{ services: [null] }, "services must be an array of tables"],
    [{ workflows: [null] }, "workflows must be an array of tables"],
    [{ r2_buckets: [null] }, "r2_buckets must be an array of tables"],
    [{ r2_buckets: [{ binding: "BUCKET", bucket_name: null }] }, "r2_buckets entry bucket_name can't be null"],
    [{ queues: null }, "queues can't be null"],
    [{ queues: { producers: null } }, "queues.producers must be an array of tables"],
    [{ queues: { producers: [null] } }, "queues.producers must be an array of tables"],
    [{ queues: { consumers: [null] } }, "queues.consumers must be an array of tables"],
    [{ queues: { consumers: [{ queue: "jobs", max_retries: null }] } }, "queues.consumers max_retries can't be null"],
  ])("a null setting is refused by name: %j", (setting, message) => {
    const json = join(tempDir(), "wrangler.json");
    writeFileSync(json, JSON.stringify({ main: "./worker.ts", ...setting }));
    expect(() => loadWrangler(json)).toThrow(new Error(`wrangler.json line 1: ${message}`));
  });

  test("a null main is refused even when the main option replaces it", () => {
    const json = join(tempDir(), "wrangler.json");
    writeFileSync(json, '{ "main": null }');
    expect(() => loadWrangler(json, { main: "./worker.ts" })).toThrow("wrangler.json line 1: main can't be null");
  });

  test("the same config gives the same result in TOML, JSON, and JSON with comments and Windows line endings", () => {
    const dir = tempDir();
    const toml = join(dir, "wrangler.toml");
    writeFileSync(
      toml,
      `name = "box"
main = "./worker.ts"
compatibility_date = "2026-12-01"
compatibility_flags = ["nodejs_compat"]
[vars]
GREETING = "hi"
LIMITS = { max = 3, names = ["a", "b"] }
[[durable_objects.bindings]]
name = "BOX"
class_name = "Box"
[[kv_namespaces]]
binding = "KV"
id = "kv-id"
[[d1_databases]]
binding = "DB"
database_name = "db"
database_id = "db-id"
[[r2_buckets]]
binding = "BUCKET"
bucket_name = "bucket"
[[queues.producers]]
binding = "JOBS"
queue = "jobs"
[[queues.consumers]]
queue = "jobs"
max_batch_size = 5
max_batch_timeout = 1
max_retries = 2
retry_delay = 3
dead_letter_queue = "dead"
[[services]]
binding = "API"
service = "api"
environment = "staging"
[[workflows]]
binding = "SIGNUP"
name = "signup"
class_name = "Signup"
`,
    );
    const config = {
      name: "box",
      main: "./worker.ts",
      compatibility_date: "2026-12-01",
      compatibility_flags: ["nodejs_compat"],
      vars: { GREETING: "hi", LIMITS: { max: 3, names: ["a", "b"] } },
      durable_objects: { bindings: [{ name: "BOX", class_name: "Box" }] },
      kv_namespaces: [{ binding: "KV", id: "kv-id" }],
      d1_databases: [{ binding: "DB", database_name: "db", database_id: "db-id" }],
      r2_buckets: [{ binding: "BUCKET", bucket_name: "bucket" }],
      queues: {
        producers: [{ binding: "JOBS", queue: "jobs" }],
        consumers: [{ queue: "jobs", max_batch_size: 5, max_batch_timeout: 1, max_retries: 2, retry_delay: 3, dead_letter_queue: "dead" }],
      },
      services: [{ binding: "API", service: "api", environment: "staging" }],
      workflows: [{ binding: "SIGNUP", name: "signup", class_name: "Signup" }],
    };
    const json = join(dir, "wrangler.json");
    writeFileSync(json, JSON.stringify(config));
    const jsonc = join(dir, "wrangler.jsonc");
    const text = JSON.stringify(config, null, 2).replace("{", '{\n  // a "quote\n  /* two\n  lines " */');
    writeFileSync(jsonc, text.replaceAll("\n", "\r\n"));
    expect(loadWrangler(json)).toEqual(loadWrangler(toml));
    expect(loadWrangler(jsonc)).toEqual(loadWrangler(toml));
  });

  test("comment marks and commas inside a JSON string are kept, and a stray comma is an error", () => {
    const json = join(tempDir(), "wrangler.jsonc");
    const vars = { URL: "https://a.b//c", GLOB: "/* x */", LIST: "[1,]", QUOTE: '\\" // still text' };
    writeFileSync(json, `{ "main": "./worker.ts", "vars": ${JSON.stringify(vars)}, // end\n }`);
    expect(loadWrangler(json).vars).toEqual(vars);
    for (const flags of ["[,]", '["a",,]']) {
      writeFileSync(json, `{ "main": "./worker.ts", "compatibility_flags": ${flags} }`);
      expect(() => loadWrangler(json)).toThrow(/^wrangler\.jsonc: /);
    }
  });

  function loadJsonc(text: string) {
    const jsonc = join(tempDir(), "wrangler.jsonc");
    writeFileSync(jsonc, text);
    return loadWrangler(jsonc);
  }

  /** Loads `value`, as it's written, as the variable `V`. */
  const loadVar = (value: string) => loadJsonc(`{ "main": "./worker.ts", "vars": { "V": ${value} } }`).vars["V"];

  test.each<[string, JsonValue]>([
    ["[1, ]", [1]],
    ["[1 /* a */ , // b, ]\r\n /* c,\n ] */ ]", [1]],
    ["[1, // a\r\t]", [1]],
    ['[[1,], { "a": {}, }, ]', [[1], { a: {} }]],
    ["[/*/ [ */ 1 /***/,//,\n2]", [1, 2]],
    ['["\\\\",] // "\n', ["\\"]],
    ['["\\", // ,]", /* " */]', ['", // ,]']],
    ['"/* \\" */ //"', '/* " */ //'],
    ['["\u{1f600}", /* \u{1f600} */]', ["\u{1f600}"]],
  ])("comments and a trailing comma are left out: %j", (value, expected) => {
    expect(loadVar(value)).toEqual(expected);
  });

  test.each([
    ...["[,]", "[/* a */,]", "[1,,]", "[1, /* a */ ,]", "[,1]", "{,}", '{"a":,}', '{"a": /* a */ ,}', '{"a":1,,}', '{"a",}'],
    ...["[1/**/2]", "1 / 2\n", "1 /* a", "1 /*/", '"a', '"a\\"', '"/*\\\u2028*/"'],
  ])("a comma with no value before it, or anything else JSON doesn't have, is an error: %j", (value) => {
    expect(() => loadVar(value)).toThrow(/^wrangler\.jsonc: /);
  });

  test("a JSON config can start with one byte order mark, and comments can surround it", () => {
    const config = '{ "main": "./worker.ts" }';
    expect(loadJsonc(`\uFEFF/* a */${config} // b`).main).toEndWith("worker.ts");
    for (const text of ["", "// a", `\uFEFF\uFEFF${config}`, `,${config}`, `${config},`, `${config} /* a`, `${config} /*/`]) expect(() => loadJsonc(text)).toThrow(/^wrangler\.jsonc: /);
  });

  test("a very long string is kept", () => {
    expect(loadVar(`"${"a".repeat(2_000_000)}", // a\n`)).toHaveLength(2_000_000);
  });

  // Regular expressions took seconds on the comment here, and on the string on Node: node-import.test.ts checks it there.
  test("a comment or string that never ends is refused at once, however long it is", () => {
    for (const value of ["/* ".repeat(200_000), '"' + '\\"'.repeat(50_000), `[1${" ".repeat(50_000)},,${" ".repeat(50_000)}]`]) {
      const start = performance.now();
      expect(() => loadVar(value)).toThrow(/^wrangler\.jsonc: /);
      expect(performance.now() - start).toBeLessThan(1000);
    }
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

describe("a config error's line", () => {
  /** What loading `text` from a file called `name` throws. */
  function failure(name: string, text: string): string {
    const path = join(tempDir(), name);
    writeFileSync(path, text);
    try {
      loadWrangler(path);
    } catch (err) {
      return (err as Error).message;
    }
    throw new Error("it loaded");
  }

  /** The number of the line with the comment `HERE`. */
  const here = (text: string) => text.split("\n").findIndex((l) => l.includes("HERE")) + 1;

  test.each([
    ['[[r2_buckets]]\nbinding = "A"\n\n[[r2_buckets]] # HERE\nbucket_name = "b"', "each r2_buckets entry needs binding"],
    ['[[r2_buckets]]\nbucket_name = "b"\nbinding = 1 # HERE', "each r2_buckets entry needs binding"],
    ['r2_buckets = "b" # HERE', "r2_buckets must be an array of tables"],
    ['kv_namespaces = [\n  { binding = "A" },\n  { id = "b" }, # HERE\n]', "each kv_namespaces entry needs binding"],
    ['[[kv_namespaces]]\nbinding = "A"\n[[r2_buckets]]\nbucket_name = "b"\nbinding = "A" # HERE', "binding A is declared twice"],
    ['[[queues.consumers]]\nqueue = "q"\nmax_batch_size = 0 # HERE', "queues.consumers max_batch_size must be a positive integer, got 0"],
    ['[[queues.consumers]]\nmax_batch_timeout = -1 # HERE\nqueue = "q"', "queues.consumers max_batch_timeout must be non-negative, got -1"],
    ['[queues]\nconsumers = [] \nproducers = 1 # HERE', "queues.producers must be an array of tables"],
    ['queues.consumers = []\nqueues.producers = 1 # HERE', "queues.producers must be an array of tables"],
    ['[durable_objects]\nbindings = 1 # HERE', "durable_objects.bindings must be an array"],
    ['[durable_objects]\nbindings = [ # HERE\n  1,\n]', "each durable_objects binding needs name and class_name"],
    ['[[durable_objects.bindings]] # HERE\nname = "A"', "each durable_objects binding needs name and class_name"],
    ['[[durable_objects.bindings]]\nname = "A"\nclass_name = 123 # HERE', "each durable_objects binding needs name and class_name"],
    ['[[durable_objects.bindings]]\nname = "A"\nclass_name = "A"\nscript_name = "b" # HERE', "binding A: classes from another script aren't supported"],
    ['[vars]\nBUCKET = "x"\n[[r2_buckets]]\nbinding = "BUCKET" # HERE', "binding BUCKET is declared twice"],
    ['[vars]\nTEXT = """\n[[r2_buckets]]\n"""\n[[services]] # HERE\nbinding = "A"', "each services entry needs service"],
    ['compatibility_flags = [1] # HERE', "compatibility_flags must be an array of strings"],
  ])("is the setting's in wrangler.toml, or its table's when it's missing: %j", (text, message) => {
    const toml = `# A Worker.\nmain = "w.ts"\n${text}\n`;
    expect(failure("wrangler.toml", toml)).toBe(`wrangler.toml line ${here(toml)}: ${message}`);
  });

  test.each([
    ['"r2_buckets": [\n  { "binding": "A" },\n  { // HERE\n    "bucket_name": "b"\n  },\n]', "each r2_buckets entry needs binding"],
    ['"r2_buckets": [{\n  "bucket_name": "b",\n  "binding": 1, // HERE\n}]', "each r2_buckets entry needs binding"],
    ['"r2_buckets": [{\n  "binding": "A",\n  "bucket_name": null // HERE\n}]', "r2_buckets entry bucket_name can't be null"],
    ['"r2_buckets": // HERE\n  "b"', "r2_buckets must be an array of tables"],
    ['"kv_namespaces": [{ "binding": "A" }],\n"r2_buckets": [{ "binding": "A" }] // HERE', "binding A is declared twice"],
    ['"queues": {\n  "consumers": [\n    { "queue": "q" },\n    { "queue": "q",\n      "max_batch_size": 0 } // HERE\n  ]\n}', "queues.consumers max_batch_size must be a positive integer, got 0"],
    ['"durable_objects": {\n  "bindings": [\n    { "class_name": "A" } // HERE\n  ]\n}', "each durable_objects binding needs name and class_name"],
    ['"durable_objects": {\n  "bindings": [\n    {\n      "class_name": "A",\n      "name": 123 // HERE\n    }\n  ]\n}', "each durable_objects binding needs name and class_name"],
    // What only looks like a key, a table or the end of one.
    ['"vars": { "A": "{ \\"vars\\": [", "B": ["}", [], {}, 1], "C\\"": {} },\n/* "workflows": [\n */ "workflows": [1] // HERE', "workflows must be an array of tables"],
    ['"compatibility\\u005fflags": 1 // HERE', "compatibility_flags must be an array of strings"],
    // The last of a repeated key is the one read.
    ['"services": [{ "binding": "A" }],\n"services": "a",\n"services": [\n  { "binding": "A" } // HERE\n]', "each services entry needs service"],
    ['"services": [{ "service": "a", "binding": 1 }],\n"services": [{}] // HERE', "each services entry needs binding"],
  ])("is the setting's in wrangler.jsonc, or its table's when it's missing: %j", (text, message) => {
    const jsonc = `/* A\n   Worker. */ {\n"main": "w.ts",\n${text}\n}\n`;
    const expected = `wrangler.jsonc line ${here(jsonc)}: ${message}`;
    expect(failure("wrangler.jsonc", jsonc)).toBe(expected);
    expect(failure("wrangler.jsonc", `\uFEFF${jsonc.replaceAll("\n", "\r\n")}`)).toBe(expected);
    expect(failure("wrangler.jsonc", jsonc.replaceAll("\n", "\r"))).toBe(expected);
  });

  /** The sections that name bindings, in the order `wranglerConfig` reads them: the key of the name, and what else an entry needs. */
  const SECTIONS: Record<string, { key: string; rest: Record<string, string> }> = {
    "durable_objects.bindings": { key: "name", rest: { class_name: "Box" } },
    vars: { key: "", rest: {} },
    kv_namespaces: { key: "binding", rest: {} },
    d1_databases: { key: "binding", rest: {} },
    r2_buckets: { key: "binding", rest: {} },
    "queues.producers": { key: "binding", rest: { queue: "jobs" } },
    services: { key: "binding", rest: { service: "api" } },
    workflows: { key: "binding", rest: {} },
  };
  /** A section, the name it gives a binding, and the comment after the name. */
  type Entry = readonly [section: string, binding: string, comment?: string];

  /** A wrangler.toml with `entries` in that order, each name on a line of its own. */
  function tomlOf(entries: readonly Entry[]): string {
    const blocks = entries.map(([section, binding, comment = ""]) => {
      const { key, rest } = SECTIONS[section]!;
      if (section === "vars") return `[vars]\n${JSON.stringify(binding)} = "text" # ${comment}\n`;
      return `[[${section}]]\n${Object.entries(rest).map(([k, v]) => `${k} = "${v}"\n`).join("")}${key} = "${binding}" # ${comment}\n`;
    });
    return `main = "w.ts"\n${blocks.join("")}`;
  }

  /** The same as a wrangler.jsonc. A section's entries are together, where its first is. */
  function jsoncOf(entries: readonly Entry[]): string {
    const sections = [...new Set(entries.map(([section]) => section))].map((section) => {
      const { key, rest } = SECTIONS[section]!;
      const own = entries.filter(([s]) => s === section);
      if (section === "vars") return `"vars": {\n${own.map(([, binding, comment = ""]) => `${JSON.stringify(binding)}: "text", // ${comment}\n`).join("")}}`;
      const tables = own.map(([, binding, comment = ""]) => `{\n${Object.entries(rest).map(([k, v]) => `"${k}": "${v}",\n`).join("")}"${key}": "${binding}", // ${comment}\n}`);
      const [outer, inner] = section.split(".");
      return inner === undefined ? `"${outer}": [${tables.join(", ")}]` : `"${outer}": { "${inner}": [${tables.join(", ")}] }`;
    });
    return `{\n"main": "w.ts",\n${sections.join(",\n")}\n}\n`;
  }

  const FORMATS = [
    ["wrangler.toml", tomlOf],
    ["wrangler.jsonc", jsoncOf],
  ] as const;
  const names = Object.keys(SECTIONS);
  /** Every two sections in both orders, and each one twice. Two vars can't have the same name. */
  const pairs = names.flatMap((a) => names.map((b) => [a, b] as const)).filter(([a, b]) => a !== "vars" || b !== "vars");

  for (const [file, text] of FORMATS) {
    test(`is the later one's for a name declared twice, whatever order ${file} has its sections in`, () => {
      expect(pairs).toHaveLength(63);
      for (const [first, second] of pairs) {
        const config = text([[first, "A"], ["r2_buckets", "B"], [second, "A", "HERE"]]);
        expect([first, second, failure(file, config)]).toEqual([first, second, `${file} line ${here(config)}: binding A is declared twice`]);
      }
    });

    test(`is the earliest repeat's in ${file} when names are repeated more than once`, () => {
      // B is the first to be repeated, by a section that is read after the one that repeats A.
      const two = text([["services", "A"], ["workflows", "B"], ["r2_buckets", "B", "HERE"], ["kv_namespaces", "A"]]);
      expect(failure(file, two)).toBe(`${file} line ${here(two)}: binding B is declared twice`);
      const thrice = text([["workflows", "A"], ["r2_buckets", "A", "HERE"], ["durable_objects.bindings", "A"]]);
      expect(failure(file, thrice)).toBe(`${file} line ${here(thrice)}: binding A is declared twice`);
    });

    test(`accepts an empty binding name in every section in ${file}, and reports a repeated empty name at the later line`, () => {
      for (const section of names) {
        const path = join(tempDir(), file);
        writeFileSync(path, text([[section, ""]]));
        expect(() => loadWrangler(path)).not.toThrow();
      }
      for (const [first, second] of pairs) {
        const config = text([[first, ""], [second, "", "HERE"]]);
        expect([first, second, failure(file, config)]).toEqual([first, second, `${file} line ${here(config)}: binding  is declared twice`]);
      }
    });
  }

  test("is the one line of a name declared twice on it, and the later one's when a name is a key every object has", () => {
    const entry = '[{ "binding": "A" }]';
    expect(failure("wrangler.json", `{ "main": "w.ts", "r2_buckets": ${entry}, "kv_namespaces": ${entry} }`)).toBe("wrangler.json line 1: binding A is declared twice");
    expect(failure("wrangler.toml", 'main = "w.ts"\nr2_buckets = [{ binding = "A" }, { binding = "A" }]\n')).toBe("wrangler.toml line 2: binding A is declared twice");
    for (const name of ["__proto__", "constructor", "toString"]) {
      const jsonc = jsoncOf([["r2_buckets", name], ["vars", name, "HERE"]]);
      expect(failure("wrangler.jsonc", jsonc)).toBe(`wrangler.jsonc line ${here(jsonc)}: binding ${name} is declared twice`);
      const toml = tomlOf([["r2_buckets", name], ["vars", name, "HERE"]]);
      expect(failure("wrangler.toml", toml)).toBe(`wrangler.toml line ${here(toml)}: binding ${name} is declared twice`);
      const tomlReversed = tomlOf([["vars", name], ["r2_buckets", name, "HERE"]]);
      expect(failure("wrangler.toml", tomlReversed)).toBe(`wrangler.toml line ${here(tomlReversed)}: binding ${name} is declared twice`);
      expect(() => wranglerConfig(parseToml(tomlOf([["r2_buckets", name]])), "/")).not.toThrow();
    }
  });

  test("is left out for a repeated name in an object that no file was read from", () => {
    const a = [{ binding: "A" }];
    const b = [{ binding: "B" }];
    const load = (config: Record<string, JsonValue>) => () => wranglerConfig({ main: "w.ts", ...config }, "/");
    expect(load({ r2_buckets: a, kv_namespaces: a })).toThrow(new TomlError("binding A is declared twice", null));
    // Without lines, the first repeat is in the order the sections are read.
    expect(load({ workflows: [...b, ...b], r2_buckets: a, kv_namespaces: a })).toThrow(new TomlError("binding A is declared twice", null));
    expect(wranglerConfig({ main: "w.ts", r2_buckets: [{ binding: "" }] }, "/").r2Buckets).toEqual([{ binding: "", bucketName: null }]);
    expect(load({ vars: { "": "text" }, r2_buckets: [{ binding: "" }] })).toThrow(new TomlError("binding  is declared twice", null));
    // A line that is known is given, though it's the only one.
    const parsed = parseToml('main = "w.ts"\n[[kv_namespaces]]\nbinding = "A"\n');
    expect(load({ ...parsed, r2_buckets: a })).toThrow(new TomlError("binding A is declared twice", 3));
  });

  test("is left out when nothing in the file is at fault, or there is no file", () => {
    expect(failure("wrangler.toml", '\nname = "a"\n')).toBe('wrangler.toml: needs main = "<entry module>"');
    expect(failure("wrangler.jsonc", '\n{\n  "name": "a"\n}')).toBe('wrangler.jsonc: needs main = "<entry module>"');
    expect(failure("wrangler.toml", '\nname = "a"\nmain = ""\n')).toBe('wrangler.toml line 3: needs main = "<entry module>"');
    const dir = tempDir();
    const toml = join(dir, "wrangler.toml");
    writeFileSync(toml, 'name = "a"\nmain = "w.ts"\n');
    expect(() => loadWrangler(toml, { main: "   " })).toThrow('wrangler.toml: needs main = "<entry module>"');
    expect(() => wranglerConfig({ main: "w.ts", r2_buckets: [{}] }, "/")).toThrow(new TomlError("each r2_buckets entry needs binding", null));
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
      name: "a bindings option colliding with an R2 bucket in wrangler.toml",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n[[r2_buckets]]\nbinding = "BUCKET"\n';
      },
      opts: (_dir, toml) => ({ wrangler: toml, bindings: [{ name: "BUCKET", className: "Box" }] }),
      duplicate: "BUCKET",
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
    {
      name: "a bindings option colliding with a var in wrangler.toml",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n[vars]\nBOX = "v"\n';
      },
      opts: (_dir, toml) => ({ wrangler: toml, bindings: [{ name: "BOX", className: "Box" }] }),
      duplicate: "BOX",
    },
    {
      name: "a bindings option colliding with a Workflow in wrangler.toml",
      toml: (dir) => {
        writeBoxWorker(join(dir, "worker.ts"));
        return 'main = "./worker.ts"\n[[workflows]]\nbinding = "SIGNUP"\n';
      },
      opts: (_dir, toml) => ({ wrangler: toml, bindings: [{ name: "SIGNUP", className: "Box" }] }),
      duplicate: "SIGNUP",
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
      { name: "BUCKET", body: '[[r2_buckets]]\nbinding = "BUCKET"\n[[r2_buckets]]\nbinding = "BUCKET"\n' },
      { name: "JOBS", body: '[[queues.producers]]\nbinding = "JOBS"\nqueue = "jobs"\n[[queues.producers]]\nbinding = "JOBS"\nqueue = "jobs"\n' },
      { name: "API", body: '[[services]]\nbinding = "API"\nservice = "payments"\n[[services]]\nbinding = "API"\nservice = "payments"\n' },
      { name: "SIGNUP", body: '[[workflows]]\nbinding = "SIGNUP"\n[[workflows]]\nbinding = "SIGNUP"\n' },
    ];
    for (const { body, name } of sections) {
      expect(() => wranglerConfig(parseToml(`main = "w.ts"\n${body}`), "/")).toThrow(`binding ${name} is declared twice`);
    }
  });

  test("same-line duplicates and numeric inline vars keys report the earliest repeat by source offset", () => {
    const dir = tempDir();
    const json = join(dir, "wrangler.json");
    writeFileSync(json, '{"main":"w.ts","vars":{"B":1,"A":2},"r2_buckets":[{"binding":"B"}],"kv_namespaces":[{"binding":"A"}]}');
    expect(() => loadWrangler(json)).toThrow("wrangler.json line 1: binding B is declared twice");

    const toml = join(dir, "wrangler.toml");
    writeFileSync(toml, 'main = "w.ts"\nvars = { "B" = 1, "0" = 2 }\nkv_namespaces = [{ binding = "B" }, { binding = "0" }]\n');
    expect(() => loadWrangler(toml)).toThrow("wrangler.toml line 3: binding B is declared twice");
  });

  test("CRLF multiline TOML strings trim the opening CRLF for empty and duplicate binding names", () => {
    for (const q of ['"""', "'''"]) {
      expect(wranglerConfig(parseToml(`main = "w.ts"\r\n[[r2_buckets]]\r\nbinding = ${q}\r\n${q}\r\n`), "/").r2Buckets).toEqual([
        { binding: "", bucketName: null },
      ]);
      expect(() =>
        wranglerConfig(parseToml(`main = "w.ts"\r\n[[kv_namespaces]]\r\nbinding = ""\r\n[[r2_buckets]]\r\nbinding = ${q}\r\n${q}\r\n`), "/"),
      ).toThrow("wrangler.toml line 5: binding  is declared twice");
      expect(() =>
        wranglerConfig(parseToml(`main = "w.ts"\r\n[[kv_namespaces]]\r\nbinding = "A"\r\n[[r2_buckets]]\r\nbinding = ${q}\r\nA${q}\r\n`), "/"),
      ).toThrow("wrangler.toml line 5: binding A is declared twice");
    }
  });

  test("reads a Durable Object binding name getter only once", () => {
    let reads = 0;
    const entry = {
      get name() {
        return ++reads === 1 ? "BOX" : "OTHER";
      },
      class_name: "Box",
    };
    const cfg = wranglerConfig(
      { main: "w.ts", durable_objects: { bindings: [entry] }, vars: { OTHER: "ok" } } as unknown as Record<string, JsonValue>,
      "/",
    );
    expect(reads).toBe(1);
    expect(cfg.durableObjects).toEqual([{ name: "BOX", className: "Box" }]);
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

import { describe, expect, test } from "bun:test";
import { fileURLToPath } from "node:url";
import { TomlError, loadWrangler, parseToml, wranglerConfig } from "../src/index.ts";
import { WRANGLER } from "./helpers.ts";

describe("parseToml", () => {
  test("tables, arrays of tables, inline tables, multi-line arrays and comments", () => {
    const t = parseToml(`
# comment
name = "app" # trailing
n = 1_000
ok = true
list = [
  "a", # one
  'b',
]
[a.b]
c = { d = 1, "e f" = [1, 2] }
[[things]]
x = 1
[[things]]
x = 2
`);
    expect(t).toEqual({ name: "app", n: 1000, ok: true, list: ["a", "b"], a: { b: { c: { d: 1, "e f": [1, 2] } } }, things: [{ x: 1 }, { x: 2 }] });
  });

  test("escapes and multi-line strings", () => {
    expect(parseToml('s = "a\\tb\\u0041"\nm = """\nline\n"""')).toEqual({ s: "a\tbA", m: "line\n" });
  });

  test("errors name the line", () => {
    expect(() => parseToml('a = 1\nb = "unterminated')).toThrow(TomlError);
    expect(() => parseToml("a = 1\na = 2")).toThrow(/line 2: duplicate key a/);
  });
});

describe("wrangler.toml", () => {
  test("main resolves next to the file; inline and [[...]] bindings both count; vars become strings", () => {
    const cfg = loadWrangler(fileURLToPath(WRANGLER));
    expect(cfg.main).toBe(fileURLToPath(new URL("./fixtures/worker.ts", import.meta.url)));
    expect(cfg.durableObjects).toEqual([
      { name: "COUNTER", className: "Counter" },
      { name: "PROBE", className: "Probe" },
      { name: "GATED", className: "Gated" },
      { name: "LIVE", className: "Echo" },
      { name: "EFX", className: "Efx" },
    ]);
    expect(cfg.vars).toEqual({ GREETING: "hi" });
  });

  test("KV, D1 and queue bindings, with the consumers' defaults", () => {
    const cfg = loadWrangler(fileURLToPath(WRANGLER));
    expect(cfg.kvNamespaces).toEqual([{ binding: "KV", id: "kv-1" }]);
    expect(cfg.d1Databases).toEqual([{ binding: "DB", databaseName: "fixture-db", databaseId: "db-1" }]);
    expect(cfg.queueProducers).toEqual([
      { binding: "JOBS", queue: "jobs" },
      { binding: "DEAD", queue: "jobs-dead" },
    ]);
    expect(cfg.queueConsumers).toEqual([
      { queue: "jobs", maxBatchSize: 2, maxBatchTimeout: 0, maxRetries: 2, deadLetterQueue: "jobs-dead", retryDelay: 0 },
      { queue: "jobs-dead", maxBatchSize: 10, maxBatchTimeout: 0, maxRetries: 3, deadLetterQueue: null, retryDelay: 0 },
    ]);
    expect(cfg.compatibilityDate).toBe("2026-07-30");
    expect(() => wranglerConfig(parseToml('main = "w.ts"\nkv_namespaces = [{ binding = "A" }]\n[[d1_databases]]\nbinding = "A"'), "/")).toThrow(/binding A is declared twice/);
  });

  test("a wrangler file without main, or with another script's class, is refused", () => {
    expect(() => wranglerConfig(parseToml('name = "x"'), "/")).toThrow(/needs main/);
    expect(() =>
      wranglerConfig(parseToml('main = "w.ts"\n[[durable_objects.bindings]]\nname = "A"\nclass_name = "A"\nscript_name = "other"'), "/"),
    ).toThrow(/another script/);
  });
});

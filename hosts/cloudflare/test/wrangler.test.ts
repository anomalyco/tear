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

  test("Object.prototype key names work in tables, inline tables, dotted keys, subtables, and arrays of tables without mutating prototypes", () => {
    const protoKeys = ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"] as const;
    const varsToml = [
      "[vars]",
      'toString = "str"',
      'constructor = "ctor"',
      '__proto__ = "proto"',
      'valueOf = "val"',
      'hasOwnProperty = "own"',
      'inline = { toString = "is", constructor = "ic", __proto__ = "ip", valueOf = "iv", hasOwnProperty = "io" }',
    ].join("\n");
    const parsed = parseToml(varsToml);
    const vars = parsed["vars"] as Record<string, unknown>;
    const inline = vars["inline"] as Record<string, unknown>;

    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(vars)).toBe(Object.prototype);
    expect(Object.getPrototypeOf(inline)).toBe(Object.prototype);
    for (const k of protoKeys) {
      expect(Object.hasOwn(vars, k)).toBe(true);
      expect(Object.hasOwn(inline, k)).toBe(true);
      expect(Object.getOwnPropertyDescriptor(vars, k)).toMatchObject({ writable: true, enumerable: true, configurable: true });
    }
    expect(vars["toString"]).toBe("str");
    expect(vars["constructor"]).toBe("ctor");
    expect(vars["__proto__"]).toBe("proto");
    expect(vars["valueOf"]).toBe("val");
    expect(vars["hasOwnProperty"]).toBe("own");
    expect(inline["toString"]).toBe("is");
    expect(inline["constructor"]).toBe("ic");
    expect(inline["__proto__"]).toBe("ip");
    expect(inline["valueOf"]).toBe("iv");
    expect(inline["hasOwnProperty"]).toBe("io");

    // Subtable [vars.toString]
    const sub = parseToml("[vars.toString]\na = 1\n");
    const subVars = sub["vars"] as Record<string, unknown>;
    expect(Object.hasOwn(subVars, "toString")).toBe(true);
    expect(subVars["toString"]).toEqual({ a: 1 });

    // Dotted key vars.constructor.a = 1 (and sibling key)
    const dotted = parseToml("vars.constructor.a = 1\nvars.constructor.b = 2\n");
    const dottedVars = dotted["vars"] as Record<string, unknown>;
    expect(Object.hasOwn(dottedVars, "constructor")).toBe(true);
    expect(dottedVars["constructor"]).toEqual({ a: 1, b: 2 });

    // Array of tables [[vars.toString]]
    const aot = parseToml("[[vars.toString]]\nx = 1\n[[vars.toString]]\nx = 2\n");
    const aotVars = aot["vars"] as Record<string, unknown>;
    expect(Object.hasOwn(aotVars, "toString")).toBe(true);
    expect(aotVars["toString"]).toEqual([{ x: 1 }, { x: 2 }]);

    // __proto__ as table header, dotted prefix, and array of tables must not pollute Object.prototype
    const protoTable = parseToml('[__proto__]\npolluted = "table"\n');
    expect(Object.getPrototypeOf(protoTable)).toBe(Object.prototype);
    expect(Object.hasOwn(protoTable, "__proto__")).toBe(true);
    expect(protoTable["__proto__"]).toEqual({ polluted: "table" });

    const protoDotted = parseToml('vars.__proto__.polluted = "dotted"\n');
    const protoDottedVars = protoDotted["vars"] as Record<string, unknown>;
    expect(Object.getPrototypeOf(protoDottedVars)).toBe(Object.prototype);
    expect(Object.hasOwn(protoDottedVars, "__proto__")).toBe(true);
    expect(protoDottedVars["__proto__"]).toEqual({ polluted: "dotted" });

    const protoAot = parseToml("[[__proto__]]\nx = 1\n[[__proto__]]\nx = 2\n");
    expect(Object.getPrototypeOf(protoAot)).toBe(Object.prototype);
    expect(Object.hasOwn(protoAot, "__proto__")).toBe(true);
    expect(protoAot["__proto__"]).toEqual([{ x: 1 }, { x: 2 }]);

    expect(Object.hasOwn(Object.prototype, "polluted")).toBe(false);
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });

  test("duplicate Object.prototype keys and type conflicts are still rejected", () => {
    expect(() => parseToml('[vars]\ntoString = "a"\ntoString = "b"\n')).toThrow(/line 3: duplicate key toString/);
    expect(() => parseToml('[vars]\nconstructor = "a"\nconstructor = "b"\n')).toThrow(/line 3: duplicate key constructor/);
    expect(() => parseToml('[vars]\n__proto__ = "a"\n__proto__ = "b"\n')).toThrow(/line 3: duplicate key __proto__/);
    expect(() => parseToml('[vars]\nvalueOf = "a"\nvalueOf = "b"\n')).toThrow(/line 3: duplicate key valueOf/);
    expect(() => parseToml('[vars]\nhasOwnProperty = "a"\nhasOwnProperty = "b"\n')).toThrow(/line 3: duplicate key hasOwnProperty/);
    expect(() => parseToml('vars.toString = "x"\n[vars.toString]\na = 1\n')).toThrow(/toString is not a table/);
    expect(() => parseToml('vars.toString = "x"\n[[vars.toString]]\na = 1\n')).toThrow(/toString is not an array of tables/);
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

  test("Object.prototype key names in [vars] match JSON config and detect duplicate bindings without prototype pollution", () => {
    const protoKeys = ["toString", "constructor", "__proto__", "valueOf", "hasOwnProperty"] as const;
    const tomlCfg = wranglerConfig(
      parseToml(
        [
          'main = "w.ts"',
          "[vars]",
          'toString = "s"',
          'constructor = "c"',
          '__proto__ = "p"',
          'valueOf = "v"',
          'hasOwnProperty = "h"',
        ].join("\n"),
      ),
      "/",
    );
    const jsonCfg = wranglerConfig(
      JSON.parse('{"main":"w.ts","vars":{"toString":"s","constructor":"c","__proto__":"p","valueOf":"v","hasOwnProperty":"h"}}'),
      "/",
    );

    expect(tomlCfg).toEqual(jsonCfg);
    expect(Object.getPrototypeOf(tomlCfg.vars)).toBe(Object.prototype);
    expect(Object.keys(tomlCfg.vars)).toEqual([...protoKeys]);
    for (const k of protoKeys) {
      expect(Object.hasOwn(tomlCfg.vars, k)).toBe(true);
      expect(tomlCfg.vars[k]).toBe(jsonCfg.vars[k]);
    }

    for (const k of protoKeys) {
      expect(() =>
        wranglerConfig(parseToml(`main = "w.ts"\n[[kv_namespaces]]\nbinding = "${k}"\n[vars]\n${k} = "v"\n`), "/"),
      ).toThrow(new RegExp(`line 5: binding ${k} is declared twice`));
    }
  });
});

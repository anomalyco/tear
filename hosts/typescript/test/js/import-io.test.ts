/** The dynamic-import rewriter: only runtime `import(...)` calls are rewritten. */
import { describe, expect, test } from "bun:test";
import { rewriteDynamicImports } from "../../src/js/import-io.ts";

const H = 'globalThis[Symbol.for("@tear/host/js/import-io/track")](import.meta.url)';

const cases: [string, string, string][] = [
  ["single-quoted string", `const s = 'import("x")';`, `const s = 'import("x")';`],
  ["double-quoted string", 'const s = "import(\\"x\\")";', 'const s = "import(\\"x\\")";'],
  ["line comment", `// import("x")\nconst a = 1;`, `// import("x")\nconst a = 1;`],
  ["block comment", `/* import("x") */ const a = 1;`, `/* import("x") */ const a = 1;`],
  ["regex", `const r = /import\\("x"\\)/;`, `const r = /import\\("x"\\)/;`],
  ["template text", "const s = `import(\"x\")`;", "const s = `import(\"x\")`;"],
  ["template interpolation", 'const s = `${import("x")}`;', `const s = \`\${${H}("x")}\`;`],
  ["property call", `const r = obj.import(x);`, `const r = obj.import(x);`],
  ["optional property call", `const r = obj?.import(x);`, `const r = obj?.import(x);`],
  ["method named import", `class A { import(x) { return x; } }`, `class A { import(x) { return x; } }`],
  ["object method named import", `const o = { import(x) { return x; } };`, `const o = { import(x) { return x; } };`],
  ["typeof import type", `type X = typeof import("x");`, `type X = typeof import("x");`],
  ["import type member", `type X = import("x").T;`, `type X = import("x").T;`],
  ["import type in generic call", `const d = await call<import("node:fs").Dir>((cb) => cb());`, `const d = await call<import("node:fs").Dir>((cb) => cb());`],
  ["import type in generic union", `const d = await call<A | import("x").T>((cb) => cb());`, `const d = await call<A | import("x").T>((cb) => cb());`],
  ["typeof import type argument", `const d = await call<typeof import("x")>("x");`, `const d = await call<typeof import("x")>("x");`],
  ["second type argument", `const d = call<string, import("x").T>(cb);`, `const d = call<string, import("x").T>(cb);`],
  ["function type argument", `const d = call<() => import("x").T>(cb);`, `const d = call<() => import("x").T>(cb);`],
  ["commented type argument after a URL", `const u = "http://a", d = call</* t */ import(/* c */ "x").T>(cb);`, `const u = "http://a", d = call</* t */ import(/* c */ "x").T>(cb);`],
  ["type argument and call on one line", `const d = call<typeof import("x")>(await import("x"));`, `const d = call<typeof import("x")>(await ${H}("x"));`],
  ["property call with a literal", `const r = obj.import("x");`, `const r = obj.import("x");`],
  ["template path", "const p = import(`./${n}.ts`);", `const p = ${H}(\`./\${n}.ts\`);`],
  ["import.meta", `const u = import.meta.url;`, `const u = import.meta.url;`],
  ["nullish specifier", `const p = import(a ?? b);`, `const p = ${H}(a ?? b);`],
  ["conditional specifier", `const p = import(cond ? a : b);`, `const p = ${H}(cond ? a : b);`],
  ["options argument", `const p = import("x", { with: { type: "json" } });`, `const p = ${H}("x", { with: { type: "json" } });`],
  ["leading comment inside parens", `const p = import(/* hi */ "x");`, `const p = ${H}(/* hi */ "x");`],
  ["non-literal specifier", `const p = import(spec);`, `const p = ${H}(spec);`],
  ["two imports on one line", `const p = [import("a"), import("b")];`, `const p = [${H}("a"), ${H}("b")];`],
  ["nested imports", `const p = import(import("x"));`, `const p = ${H}(${H}("x"));`],
  ["logical or before import", `const p = a || import("x");`, `const p = a || ${H}("x");`],
  ["logical and before import", `const p = a && import("x");`, `const p = a && ${H}("x");`],
  ["spread import", `f(...import("x"));`, `f(...${H}("x"));`],
  ["single pipe before import", `const p = a | import("x");`, `const p = a | ${H}("x");`],
  ["single ampersand before import", `const p = a & import("x");`, `const p = a & ${H}("x");`],
  ["single less-than before import", `const p = a < import("x");`, `const p = a < ${H}("x");`],
  ["comment ending in a full stop", `// Load it lazily.\nconst p = import("x");`, `// Load it lazily.\nconst p = ${H}("x");`],
  ["comment ending in a pipe before import", `// a |\nconst p = import("x");`, `// a |\nconst p = ${H}("x");`],
];

describe("rewriteDynamicImports", () => {
  for (const [name, input, expected] of cases) {
    test(name, () => {
      expect(rewriteDynamicImports(input, "ts")).toBe(expected);
    });
  }
});

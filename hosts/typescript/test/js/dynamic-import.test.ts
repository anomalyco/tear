/** `js()` on Bun: a lazy `import()` in the app's modules counts as local I/O, so a turn waits for it. */
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { js } from "../../src/js/index.ts";
import { type BuiltinsRuntime, builtins } from "../../src/builtins/index.ts";
import { MS, drive, failed, ok } from "./helpers.ts";

const roots: string[] = [];
const open: { close(): Promise<unknown> }[] = [];

afterEach(async () => {
  for (const h of open.reverse()) await h.close();
  open.length = 0;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A generated package of `modules` ESM files, each about `kb` KB, in `root/node_modules`. */
function makePackage(root: string, name: string, modules: number, kb: number): void {
  const base = join(root, "node_modules", name);
  mkdirSync(base, { recursive: true });
  writeFileSync(join(base, "package.json"), JSON.stringify({ name, version: "1.0.0", type: "module", main: "index.js" }));
  const body = (offset: number): string => {
    const lines: string[] = [];
    let bytes = 0;
    let i = offset;
    while (bytes < kb * 1024) {
      const line = `export const v${i}=${i};\n`;
      lines.push(line);
      bytes += line.length;
      i++;
    }
    lines.push(`export default ${i};\n`);
    return lines.join("");
  };
  for (let i = 0; i < modules; i++) {
    const dep = i + 1 < modules ? `import next from "./m${i + 1}.js";\nconst nv = next;\n` : "const nv = 0;\n";
    writeFileSync(join(base, `m${i}.js`), dep + body(i * 1_000_000));
  }
  writeFileSync(join(base, "index.js"), 'export * from "./m0.js";\nexport { default } from "./m0.js";\n');
}

interface App {
  big(): Promise<number>;
  nested(): Promise<number>;
  throws(): Promise<string>;
  missing(): Promise<unknown>;
  timer(): Promise<string>;
  later(): Promise<string>;
  release(): void;
}

/** A generated app module whose methods import lazily, with a large package in `node_modules`. */
function lazyApp(): { runtime: BuiltinsRuntime; host: ReturnType<typeof drive>; root: string } {
  const root = mkdtempSync(join(tmpdir(), "tear-lazy-import-"));
  roots.push(root);
  makePackage(root, "bigpkg", 3, 200);
  writeFileSync(join(root, "lazy.ts"), 'export async function load(): Promise<number> { return (await import("bigpkg")).default; }\n');
  writeFileSync(join(root, "throws.ts"), 'throw new Error("boom on load");\n');
  writeFileSync(join(root, "timer.ts"), 'await new Promise((r) => setTimeout(r, 1000));\nexport default "timer";\n');
  writeFileSync(join(root, "later.ts"), 'await new Promise<void>((r) => { (globalThis as any).__tearLater = r; });\nexport default "later";\n');
  writeFileSync(
    join(root, "app.ts"),
    [
      'export async function big(): Promise<number> { return (await import("bigpkg")).default; }',
      'export async function nested(): Promise<number> { const lazy = await import("./lazy.ts"); return lazy.load(); }',
      'export async function throws(): Promise<string> {',
      "  try {",
      '    await import("./throws.ts");',
      '    return "no error";',
      "  } catch (err) {",
      "    return err instanceof Error ? err.message : String(err);",
      "  }",
      "}",
      'export async function missing(): Promise<unknown> { return await import("./no-such-module.ts"); }',
      'export async function timer(): Promise<string> { return (await import("./timer.ts")).default; }',
      'export async function later(): Promise<string> { return (await import("./later.ts")).default; }',
      'export function release(): void { (globalThis as any).__tearLater?.(); }',
      "",
    ].join("\n"),
  );
  const runtime = builtins();
  const appPath = join(root, "app.ts");
  const host = drive(
    js<App, { kind: keyof App }>({
      runtime,
      start: async () => await import(appPath),
      act: (app, action) => app[action.kind](),
      observe: () => ({}),
    }),
    "app",
  );
  open.push(host);
  return { runtime, host, root };
}

describe("js(): a lazy import() is local I/O on Bun", () => {
  test("a large package in node_modules imported during an act finishes in that act", async () => {
    const { runtime, host } = lazyApp();
    ok(await host.open());
    const r = ok(await host.act({ kind: "big" }));
    expect(r.pending).toBeUndefined();
    expect(r.result).toBeGreaterThan(0);
    expect(runtime.pendingLocalIo("app")).toBe(0);
    // Already loaded: the next import resolves without loading again.
    expect(ok(await host.act({ kind: "big" })).result).toBe(r.result);
  });

  test("a failed import leaves no local I/O behind and the node keeps working", async () => {
    const { runtime, host } = lazyApp();
    ok(await host.open());
    expect(ok(await host.act({ kind: "throws" })).result).toBe("boom on load");
    expect(runtime.pendingLocalIo("app")).toBe(0);
    const r = failed(await host.act({ kind: "missing" }));
    expect(r.error.kind).toBe("defect");
    expect(r.error.message).toContain("no-such-module.ts");
    expect(runtime.pendingLocalIo("app")).toBe(0);
    const after = ok(await host.act({ kind: "big" }));
    expect(after.pending).toBeUndefined();
    expect(after.result).toBeGreaterThan(0);
  });

  test("an import inside a lazily imported module is counted too", async () => {
    const { runtime, host } = lazyApp();
    ok(await host.open());
    const r = ok(await host.act({ kind: "nested" }));
    expect(r.pending).toBeUndefined();
    expect(r.result).toBeGreaterThan(0);
    expect(runtime.pendingLocalIo("app")).toBe(0);
  });

  test("a lazy module whose top-level await waits on a later act goes pending, then completes", async () => {
    const { runtime, host } = lazyApp();
    ok(await host.open());
    expect(ok(await host.act({ kind: "later" })).pending).toBe(true);
    expect(runtime.pendingLocalIo("app")).toBe(0);
    const released = ok(await host.act({ kind: "release" }));
    expect(released.done).toEqual([{ id: 2, result: "later" }]);
    expect(runtime.pendingLocalIo("app")).toBe(0);
  });

  test("a lazy module whose top-level await waits on a virtual timer goes pending, then completes", async () => {
    const { runtime, host } = lazyApp();
    ok(await host.open());
    expect(ok(await host.act({ kind: "timer" })).pending).toBe(true);
    expect(runtime.pendingLocalIo("app")).toBe(0);
    const fired = ok(await host.timers(host.now + 1000n * MS));
    expect(fired.done).toEqual([{ id: 2, result: "timer" }]);
    expect(runtime.pendingLocalIo("app")).toBe(0);
  });
});

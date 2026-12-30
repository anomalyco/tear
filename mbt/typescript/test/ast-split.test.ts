import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { analyzeComponentSource, extractBrowserSlice, extractHostSlice } from "../src/ast-split.ts";
import { componentEntry, describeComponent, isComponentFile, normalizeBuild } from "../src/component.ts";

const SRC = join(import.meta.dir, "..", "src");
const MBT = join(SRC, "index.ts");
const absSlash = (p: string) => resolve(p).replaceAll("\\", "/");
const fileUrl = (p: string) => pathToFileURL(resolve(p)).href;

describe("ast-split", () => {
  test("handles import * as, default imports, multiline imports, import type, and CSS side-effect imports", () => {
    const src = `
import * as React from "react";
import DefaultWidget from "./widgets/DefaultWidget";
import {
  choice,
  host,
  test,
  type Choice,
} from "@tear/mbt";
import {
  browser,
  type MountContext,
} from "@tear/browser";
import type { SharedShape } from "./shared.types";
import "./styles.css";
import "@/theme.css";

type Store = { count: number };
type Act = { ui: "inc" };

const helperForTest = (n: number) => n + 1;
const helperForMount = (label: string) => label.toUpperCase();

const counter = host<Store, Act, { count: number }, { count: number }>({
  open: () => ({ count: 0 }),
  act: (app) => ({ count: helperForTest(app.count) }),
});

export const counterTest = test<Act, Store, { counter: typeof counter }, ["notes"]>({
  id: "counter",
  services: ["notes"],
  hosts: { counter },
  state: () => ({ count: 0 }),
  choices: (): Choice<Act>[] => [choice({ ui: "inc" })],
});

export function mount(root: HTMLElement, ctx: MountContext) {
  const title = helperForMount(ctx.bug ?? "ok");
  return React.createElement(DefaultWidget, { title, root });
}

export default test({
  id: "counter-page",
  services: ["notes"],
  hosts: { ui: browser({}) },
  horizonMs: 0,
  choices: () => [],
});
`;
    const filePath = "/proj/tests/widget.tear.tsx";

    const analysis = analyzeComponentSource(src, filePath);
    expect(analysis).toEqual({ hasMount: true, hasTestDefault: true });

    // Browser slice: mount + helperForMount + React + DefaultWidget (absolute!) + CSS; no test,
    // host, @tear/mbt runtime value, or @tear/browser runtime value.
    const bSlice = extractBrowserSlice(src, filePath);
    expect(bSlice.code).toContain("export function mount");
    expect(bSlice.code).toContain("helperForMount");
    expect(bSlice.code).toContain('import * as React from "react";');
    expect(bSlice.code).toContain(`import DefaultWidget from "${absSlash("/proj/tests/widgets/DefaultWidget")}";`);
    expect(bSlice.code).toContain(`import "${absSlash("/proj/tests/styles.css")}";`);
    expect(bSlice.code).toContain('import "@/theme.css";');
    expect(bSlice.code).toContain('import type { MountContext } from "@tear/browser";');
    expect(bSlice.code).not.toContain("browser,");
    expect(bSlice.code).not.toContain("@tear/mbt");
    expect(bSlice.code).not.toContain("export const counterTest");
    expect(bSlice.code).not.toContain("export default test");
    expect(bSlice.code).not.toContain("helperForTest");

    // Host slice: the default test and its host, and only what they reach; no mount or UI imports.
    // A named test the page doesn't reference is not part of the page's host entry.
    const hSlice = extractHostSlice(src, filePath);
    expect(hSlice.code).not.toContain("export const counterTest");
    expect(hSlice.code).toContain("export default test");
    expect(hSlice.code).not.toContain("helperForTest");
    expect(hSlice.code).not.toContain("SharedShape");
    expect(hSlice.code).toContain('from "@tear/mbt"');
    expect(hSlice.code).toContain('from "@tear/browser"');
    expect(hSlice.code).not.toContain("DefaultWidget");
    expect(hSlice.code).not.toContain("React");
    expect(hSlice.code).not.toContain("styles.css");
    expect(hSlice.code).not.toContain("function mount");
    expect(hSlice.code).not.toContain("helperForMount");
  });

  test("handles re-exported mount from a sibling file and rewrites relative specifier", () => {
    const src = `
import { host, test } from "@tear/mbt";
export { mount } from "./editor.mount.tsx";

const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "reexp", hosts: { app }, choices: () => [] });
`;
    const filePath = "/proj/tests/reexp.tear.tsx";
    const analysis = analyzeComponentSource(src, filePath);
    expect(analysis.hasMount).toBe(true);

    const bSlice = extractBrowserSlice(src, filePath);
    expect(bSlice.code).toContain(`export { mount } from "${absSlash("/proj/tests/editor.mount.tsx")}";`);
    expect(bSlice.code).not.toContain("@tear/mbt");

    const hSlice = extractHostSlice(src, filePath);
    expect(hSlice.code).toContain('from "@tear/mbt"');
    expect(hSlice.code).toContain("export default test");
    expect(hSlice.code).not.toContain("export { mount }");
  });

  test("rejects mount() using a runtime value from @tear/*", () => {
    const src = `
import { choice, host, test } from "@tear/mbt";
export function mount() {
  return choice("bad");
}
const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "x", hosts: { app }, choices: () => [] });
`;
    expect(() => extractBrowserSlice(src, "/proj/bad.tear.tsx")).toThrow(
      /mount\(\) cannot use runtime value "choice" from "@tear\/mbt"/,
    );
  });

  test("isComponentFile and build specs", () => {
    expect(isComponentFile("/proj/a.tear.tsx")).toBe(true);
    expect(isComponentFile("/proj/a.tear.jsx")).toBe(true);
    expect(isComponentFile("/proj/a.tear.ts")).toBe(false);

    expect(normalizeBuild(undefined, "/proj")).toEqual({ kind: "bun" });
    const viteSpec = normalizeBuild("vite", "/proj");
    expect(viteSpec.kind).toBe("vite");
    const viteOptsSpec = normalizeBuild(
      { vite: { config: "vite.tear.config.ts", excludePlugins: ["vite-plugin-pwa", "@sentry/vite-plugin"] } },
      "/proj",
    );
    expect(viteOptsSpec.kind).toBe("vite");
    if (viteOptsSpec.kind === "vite") {
      expect(viteOptsSpec.config).toBe(resolve("/proj", "vite.tear.config.ts"));
      expect(viteOptsSpec.excludePlugins).toEqual(["vite-plugin-pwa", "@sentry/vite-plugin"]);
    }
    expect(() => normalizeBuild({ vite: { configFile: "vite.tear.ts" } as never }, "/proj")).toThrow(
      /unknown option "configFile"/,
    );
    expect(() => normalizeBuild({ vite: { excludePlugin: ["x"] } as never }, "/proj")).toThrow(
      /unknown option "excludePlugin"/,
    );
    expect(() => normalizeBuild({ vite: {}, command: "echo hi" } as never, "/proj")).toThrow(
      /either vite or command/,
    );
    expect(normalizeBuild(["bun", "build.ts"], "/proj")).toEqual({ kind: "command", argv: ["bun", "build.ts"] });
    expect(normalizeBuild({ command: "npm run bundle", cwd: "sub" }, "/proj")).toEqual({
      kind: "command",
      shell: "npm run bundle",
      cwd: resolve("/proj", "sub"),
    });
  });

  test("componentEntry generates mount-entry, host-entry, entry.ts with __TEAR_MOUNT_CTX__, and index.html", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tear-comp-entry-"));
    try {
      writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "entry-test", private: true }));
      mkdirSync(join(tmp, "tests"), { recursive: true });
      const file = join(tmp, "tests/a.tear.tsx");
      const src = `
import { host, test } from ${JSON.stringify(MBT)};
const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "a", hosts: { app }, choices: () => [] });
export function mount(root: HTMLElement) { root.textContent = ""; }
`;
      writeFileSync(file, src);
      const entry = await componentEntry(file, src);
      expect(entry.root).toBe(tmp);
      expect(existsSync(entry.entryHtml)).toBe(true);
      expect(existsSync(entry.entryJs)).toBe(true);
      expect(existsSync(entry.mountEntry)).toBe(true);
      expect(existsSync(entry.hostEntry)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  test("lexical value & type shadowing and TS AST edge cases avoid false positives", () => {
    const src = `
import { choice, host, test } from "@tear/mbt";
import { browser, type MountContext } from "@tear/browser";
import Widget from "./Widget";

type Box<Widget> = { [K in keyof Widget]: Widget[K] };
type Unwrap<T> = T extends Array<infer Widget> ? Widget : never;
type Pair = [browser: string, choice: number];
function isString(browser: unknown): browser is string { return typeof browser === "string"; }

const app = host<number, number, number, number>({
  open: () => {
    const Widget = 1;
    let url = import.meta.url;
    try { return Widget + url.length; } catch (browser) { return Number(browser); }
  },
  act: (n) => n,
});

export default test({ id: "shadow", hosts: { app }, choices: () => [choice(1)] });

export function mount(root: HTMLElement, ctx: MountContext) {
  const browser = "local";
  const fn = (choice: string) => choice + browser;
  for (const test of ["a"]) {
    root.textContent = fn(test) + (ctx.bug ?? "") + String(isString("x"));
  }
}
`;
    const bSlice = extractBrowserSlice(src, "/proj/shadow.tear.tsx");
    expect(bSlice.code).toContain("export function mount");
    expect(bSlice.code).not.toContain("@tear/mbt");
    expect(bSlice.code).not.toContain("Widget");

    const hSlice = extractHostSlice(src, "/proj/shadow.tear.tsx");
    expect(hSlice.code).toContain("export default test");
    expect(hSlice.code).not.toContain("./Widget");
    expect(hSlice.code).not.toContain("function mount");
  });

  test("ignores export type mount, filters multi-specifier exports, and keeps the default test", () => {
    const typeOnlyMount = `
import { host, test } from "@tear/mbt";
export type mount = () => void;
const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "t", hosts: { app }, choices: () => [] });
`;
    expect(analyzeComponentSource(typeOnlyMount, "/proj/t.tear.tsx").hasMount).toBe(false);

    const multi = `
import { host, test } from "@tear/mbt";
function mount(root: HTMLElement) { return root; }
const other = 42;
export { mount, other };

const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "inline", hosts: { app }, choices: () => [] });
`;
    const analysis = analyzeComponentSource(multi, "/proj/inline.tear.tsx");
    expect(analysis.hasMount).toBe(true);
    expect(analysis.hasTestDefault).toBe(true);

    const bSlice = extractBrowserSlice(multi, "/proj/inline.tear.tsx");
    expect(bSlice.code).toContain("export { mount };");
    expect(bSlice.code).not.toContain("other");

    const hSlice = extractHostSlice(multi, "/proj/inline.tear.tsx");
    expect(hSlice.code).toContain("export default test");
    expect(hSlice.code).not.toContain("function mount");
  });

  test("keeps method, accessor, and parameter decorator definitions and imports in the browser slice", () => {
    const src = `
import { host, test } from "@tear/mbt";
import { traced } from "./dec";
import { paramDec } from "./param-dec";
function localDec(target: unknown) { return target; }
export class Widget {
  @traced
  method(@paramDec arg: string) { return arg; }
  @localDec
  get value() { return 2; }
}
export function mount(root: HTMLElement) {
  const w = new Widget();
  return String(w.method("x")) + String(w.value) + root.textContent;
}
const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "dec", hosts: { app }, choices: () => [] });
`;
    const bSlice = extractBrowserSlice(src, "/proj/dec.tear.tsx");
    expect(bSlice.code).toContain(`import { traced } from "${absSlash("/proj/dec")}";`);
    expect(bSlice.code).toContain(`import { paramDec } from "${absSlash("/proj/param-dec")}";`);
    expect(bSlice.code).toContain("function localDec(target: unknown) { return target; }");
    expect(bSlice.code).toContain("@traced");
    expect(bSlice.code).toContain("@paramDec arg: string");
    expect(bSlice.code).toContain("@localDec");

    const hSlice = extractHostSlice(src, "/proj/dec.tear.tsx");
    expect(hSlice.code).not.toContain("Widget");
    expect(hSlice.code).not.toContain("traced");
  });

  test("rejects export * mount with a named re-export error, scoped to the mount path", () => {
    const src = `
import { host, test } from "@tear/mbt";
export * from "./impl";
const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "star", hosts: { app }, choices: () => [] });
`;
    const filePath = "/proj/star.tear.tsx";
    expect(() => analyzeComponentSource(src, filePath)).toThrow(
      /export \* from "\.\/impl" cannot be split to find mount; use a named re-export/,
    );
    expect(() => extractBrowserSlice(src, filePath)).toThrow(
      /export \* from "\.\/impl" cannot be split to find mount; use a named re-export/,
    );
    // The host slice alone does not need mount, so it is not rejected there.
    expect(extractHostSlice(src, filePath).code).toContain("export default test");

    const localMount = `
import { host, test } from "@tear/mbt";
export * from "./other";
export function mount(root: HTMLElement) { return root; }
const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "star-local", hosts: { app }, choices: () => [] });
`;
    expect(analyzeComponentSource(localMount, "/proj/star-local.tear.tsx").hasMount).toBe(true);
    expect(extractBrowserSlice(localMount, "/proj/star-local.tear.tsx").code).toContain("export function mount");
  });

  test("splits multi-declarator statements per declarator in both slices", () => {
    const src = `
import { host, test } from "@tear/mbt";
import { secret } from "./secret";
const domOnly = "dom", hostOnly = secret();
let domLet = "L", hostLet = "H";
export const exportedDom = "ED", exportedHost = "EH";
const sharedValues = { domPart: "D", hostPart: "H" };
const { domPart, hostPart } = sharedValues;
export function mount(root: HTMLElement) {
  return domOnly + domLet + exportedDom + domPart + root.textContent;
}
const app = host({ open: () => hostOnly + hostLet + exportedHost + hostPart, act: () => 0 });
export default test({ id: "multi", hosts: { app }, choices: () => [] });
`;
    const filePath = "/proj/multi.tear.tsx";

    const bSlice = extractBrowserSlice(src, filePath);
    expect(bSlice.code).toContain('const domOnly = "dom";');
    expect(bSlice.code).toContain('let domLet = "L";');
    expect(bSlice.code).toContain('export const exportedDom = "ED";');
    expect(bSlice.code).toContain("const { domPart, hostPart } = sharedValues;");
    expect(bSlice.code).not.toContain("hostOnly");
    expect(bSlice.code).not.toContain("hostLet");
    expect(bSlice.code).not.toContain("exportedHost");
    expect(bSlice.code).not.toContain("secret");

    const hSlice = extractHostSlice(src, filePath);
    expect(hSlice.code).toContain(`from "${fileUrl("/proj/secret")}"`);
    expect(hSlice.code).toContain("const hostOnly = secret();");
    expect(hSlice.code).toContain('let hostLet = "H";');
    expect(hSlice.code).toContain('export const exportedHost = "EH";');
    expect(hSlice.code).toContain("const { domPart, hostPart } = sharedValues;");
    expect(hSlice.code).not.toContain("domOnly");
    expect(hSlice.code).not.toContain("domLet");
    expect(hSlice.code).not.toContain("exportedDom");
  });

  test("preserves using and await using declarations in both slices", () => {
    const src = `
import { host, test } from "@tear/mbt";
import { acquire, acquireAsync } from "./acquire";
using res = acquire();
await using asyncRes = acquireAsync();
export function mount(root: HTMLElement) {
  return res.value + asyncRes.value + root.textContent;
}
const app = host({ open: () => res.value + asyncRes.value, act: () => 0 });
export default test({ id: "using", hosts: { app }, choices: () => [] });
`;
    const filePath = "/proj/using.tear.tsx";

    const bSlice = extractBrowserSlice(src, filePath);
    expect(bSlice.code).toContain("using res = acquire();");
    expect(bSlice.code).toContain("await using asyncRes = acquireAsync();");
    expect(bSlice.code).not.toContain("var res");
    expect(bSlice.code).not.toContain("const asyncRes");

    const hSlice = extractHostSlice(src, filePath);
    expect(hSlice.code).toContain("using res = acquire();");
    expect(hSlice.code).toContain("await using asyncRes = acquireAsync();");
    expect(hSlice.code).not.toContain("var res");
    expect(hSlice.code).not.toContain("const asyncRes");
  });

  test("preserves using next to a split plain multi-declarator statement", () => {
    const src = `
import { host, test } from "@tear/mbt";
import { acquire } from "./acquire";
using res = acquire();
const domOnly = "dom", hostOnly = "host";
export function mount(root: HTMLElement) {
  return res.value + domOnly + root.textContent;
}
const app = host({ open: () => res.value + hostOnly, act: () => 0 });
export default test({ id: "using-multi", hosts: { app }, choices: () => [] });
`;
    const filePath = "/proj/using-multi.tear.tsx";

    const bSlice = extractBrowserSlice(src, filePath);
    expect(bSlice.code).toContain("using res = acquire();");
    expect(bSlice.code).toContain('const domOnly = "dom";');
    expect(bSlice.code).not.toContain("var res");
    expect(bSlice.code).not.toContain("hostOnly");

    const hSlice = extractHostSlice(src, filePath);
    expect(hSlice.code).toContain("using res = acquire();");
    expect(hSlice.code).toContain('const hostOnly = "host";');
    expect(hSlice.code).not.toContain("var res");
    expect(hSlice.code).not.toContain("domOnly");
  });

  test("keeps external references after a block scoped using shadow in both slices", () => {
    const src = `
import { host, test } from "@tear/mbt";
import { thing } from "./thing";
import { acquireThing, acquireMany } from "./acquire";
function helper(): string {
  { using thing = acquireThing(); void thing; }
  for (using thing of acquireMany()) { void thing; }
  return String(thing);
}
function hostHelper(): string {
  { using thing = acquireThing(); void thing; }
  for (using thing of acquireMany()) { void thing; }
  return String(thing);
}
export function mount(root: HTMLElement) {
  return helper() + root.textContent;
}
const app = host({ open: () => hostHelper(), act: () => 0 });
export default test({ id: "using-scope", hosts: { app }, choices: () => [] });
`;
    const filePath = "/proj/using-scope.tear.tsx";

    const bSlice = extractBrowserSlice(src, filePath);
    expect(bSlice.code).toContain(`import { thing } from "${absSlash("/proj/thing")}";`);
    expect(bSlice.code).toContain("using thing = acquireThing();");
    expect(bSlice.code).toContain("for (using thing of acquireMany())");

    const hSlice = extractHostSlice(src, filePath);
    expect(hSlice.code).toContain(`import { thing } from "${fileUrl("/proj/thing")}";`);
    expect(hSlice.code).toContain("using thing = acquireThing();");
    expect(hSlice.code).toContain("for (using thing of acquireMany())");
  });

  test("does not keep an external name only shadowed by using declarations", () => {
    const src = `
import { host, test } from "@tear/mbt";
import { thing } from "./thing";
import { acquireThing } from "./acquire";
function helper(): string {
  using thing = acquireThing();
  return String(thing.value);
}
function nestedHelper(): string {
  { using thing = acquireThing(); return String(thing.value); }
}
export function mount(root: HTMLElement) {
  return helper() + nestedHelper() + root.textContent;
}
const app = host({ open: () => helper() + nestedHelper(), act: () => 0 });
export default test({ id: "using-shadow", hosts: { app }, choices: () => [] });
`;
    const bSlice = extractBrowserSlice(src, "/proj/using-shadow.tear.tsx");
    expect(bSlice.code).not.toContain(`from "${absSlash("/proj/thing")}"`);
    expect(bSlice.code).toContain("using thing = acquireThing();");
  });

  test("host-entry.ts isolates Bun discovery from DOM-only module top-level code in mount() imports", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "tear-host-dom-"));
    try {
      writeFileSync(join(tmp, "package.json"), JSON.stringify({ name: "dom-iso", private: true }));
      // A module that throws in Bun if imported (touches document.createElement at top level).
      writeFileSync(
        join(tmp, "DomWidget.tsx"),
        `const el = document.createElement("div"); export function DomWidget() { return el; }\n`,
      );
      const file = join(tmp, "dom.tear.tsx");
      writeFileSync(
        file,
        `
import { host, test } from ${JSON.stringify(MBT)};
import { DomWidget } from "./DomWidget.tsx";
import "./nonexistent.scss";

export function mount() {
  return DomWidget();
}

const page = { kind: "tear-browser-host", serve: async () => {} };
export default test({ id: "dom-iso", hosts: { page }, choices: () => [] });
`,
      );
      const hSlice = extractHostSlice(await Bun.file(file).text(), file);
      expect(hSlice.code).not.toContain("DomWidget");
      expect(hSlice.code).not.toContain("nonexistent.scss");

      const decl = await describeComponent(file);
      expect(decl.test.id).toBe("dom-iso");
      expect(existsSync(decl.component.hostEntry)).toBe(true);
      expect(readdirSync(join(tmp, "node_modules", ".cache", "tear"))).not.toHaveLength(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

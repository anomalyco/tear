import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  browser,
  componentBuild,
  StaticSite,
  wrapComponentInitScript,
  type BrowserContext,
  type MountContext,
} from "../src/index.ts";
import { harness } from "./helpers.ts";

const savedEnv: Record<string, string | undefined> = {};
function setEnv(k: string, v: string | undefined) {
  if (!(k in savedEnv)) savedEnv[k] = process.env[k];
  if (v === undefined) delete process.env[k];
  else process.env[k] = v;
}

afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  for (const k of Object.keys(savedEnv)) delete savedEnv[k];
});

describe("componentBuild & StaticSite", () => {
  test("serves root index.html directly (Bun.build layout)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-static-root-"));
    try {
      writeFileSync(join(dir, "index.html"), "<!doctype html><div id='root'>bun</div>");
      writeFileSync(join(dir, "chunk.js"), "console.log(1);");
      const site = new StaticSite(componentBuild(dir));
      const rootRes = site.lookup("/");
      expect(rootRes.status).toBe(200);
      expect(rootRes.contentType).toContain("text/html");
      expect(new TextDecoder().decode(rootRes.body as Uint8Array)).toContain("bun");

      const jsRes = site.lookup("/chunk.js");
      expect(jsRes.status).toBe(200);
      expect(jsRes.contentType).toContain("javascript");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("serves Vite-mirrored nested index.html at /", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-static-vite-"));
    try {
      const nested = join(dir, "node_modules/.cache/tear/abc123");
      mkdirSync(nested, { recursive: true });
      mkdirSync(join(dir, "assets"), { recursive: true });
      writeFileSync(
        join(nested, "index.html"),
        '<!doctype html><script type="module" src="/assets/app.js"></script>',
      );
      writeFileSync(join(dir, "assets/app.js"), "export const ok = true;");

      const site = new StaticSite(componentBuild(dir));
      const rootRes = site.lookup("/");
      expect(rootRes.status).toBe(200);
      expect(String(rootRes.body)).toContain("/assets/app.js");

      const assetRes = site.lookup("/assets/app.js");
      expect(assetRes.status).toBe(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("synthesizes HTML shell for JS+CSS-only output (esbuild layout)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-static-esbuild-"));
    try {
      writeFileSync(join(dir, "entry.js"), "console.log('hi');");
      writeFileSync(join(dir, "entry.css"), "body { color: red; }");

      const site = new StaticSite(componentBuild(dir));
      const rootRes = site.lookup("/");
      expect(rootRes.status).toBe(200);
      const html = String(rootRes.body);
      expect(html).toContain('<div id="root"></div>');
      expect(html).toContain('<link rel="stylesheet" href="/entry.css">');
      expect(html).toContain('<script type="module" src="/entry.js"></script>');

      expect(site.lookup("/entry.js").status).toBe(200);
      expect(site.lookup("/entry.css").status).toBe(200);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("prefers root entry.js over code-split chunks, ignores index.html/ dir, and percent-encodes paths", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-static-chunks-"));
    try {
      mkdirSync(join(dir, "index.html"), { recursive: true }); // directory, not a file!
      mkdirSync(join(dir, "chunks"), { recursive: true });
      writeFileSync(join(dir, "entry.js"), "import './chunks/c 1.js';");
      writeFileSync(join(dir, "chunks/c 1.js"), "export const x = 1;");
      writeFileSync(join(dir, "my style#1.css"), "body {}");

      const site = new StaticSite(componentBuild(dir));
      const rootRes = site.lookup("/");
      expect(rootRes.status).toBe(200);
      const html = String(rootRes.body);
      expect(html).toContain('<script type="module" src="/entry.js"></script>');
      expect(html).not.toContain("chunks/c");
      expect(html).toContain('<link rel="stylesheet" href="/my%20style%231.css">');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("throws a clear error when TEAR_OUT has neither index.html nor scripts", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-static-empty-"));
    try {
      expect(() => componentBuild(dir)).toThrow(/no index\.html and no \.js\/\.mjs scripts/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("browser() component validation & MountContext", () => {
  test("constructs without html/dir/files outside a page role, and fails when the page opens", async () => {
    setEnv("TEAR_COMPONENT_OUT", undefined);
    setEnv("TEAR_ROLE", undefined);
    setEnv("TEAR_COMPONENT", undefined);

    // The driver and system-host roles import the host only to read its metadata.
    const h = browser({
      act: async () => {},
      observe: async () => ({}),
    });
    expect(h.ring2Only).toBe(true);
    await expect(harness(h).open()).rejects.toThrow(/browser\(\) needs html, dir or files/);
  });

  test("allows omitted html/dir/files during component discovery and records the build", () => {
    setEnv("TEAR_COMPONENT_OUT", undefined);
    setEnv("TEAR_ROLE", "discover");
    setEnv("TEAR_COMPONENT", "1");

    const h = browser({
      build: "vite",
      act: async () => {},
      observe: async () => ({}),
    });
    expect(h.build).toBe("vite");

    const hViteOpts = browser({
      build: { vite: { config: "./vite.tear.config.ts", excludePlugins: ["vite-plugin-pwa"] } },
      act: async () => {},
      observe: async () => ({}),
    });
    expect(hViteOpts.build).toEqual({
      vite: { config: "./vite.tear.config.ts", excludePlugins: ["vite-plugin-pwa"] },
    });
  });

  test("serves TEAR_COMPONENT_OUT when set in component host process", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-host-comp-"));
    try {
      writeFileSync(join(dir, "index.html"), "<!doctype html><div id='root'></div>");
      setEnv("TEAR_COMPONENT_OUT", dir);
      setEnv("TEAR_ROLE", "host");

      const h = browser({
        build: ["bun", "scripts/build.ts"],
        act: async () => {},
        observe: async () => ({}),
      });
      expect(h.build).toEqual(["bun", "scripts/build.ts"]);
      expect(h.ring2Only).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("wrapComponentInitScript injects typed MountContext before user initScript", () => {
    const ctx: BrowserContext = {
      node: "ui",
      appUrl: "http://ui.tear.localhost/",
      urls: { search: "http://search.tear.test" },
      dataDir: "/tmp/d",
      sharedDir: "/tmp/s",
      bug: "stale-response",
      seed: 1n,
      restart: false,
      nowNs: () => 0n,
      emit: () => {},
      frame: async () => {},
    };
    const mountCtx: MountContext = { urls: ctx.urls, bug: ctx.bug };
    expect(mountCtx.urls["search"]).toBe("http://search.tear.test");
    expect(mountCtx.bug).toBe("stale-response");

    const scriptOnly = wrapComponentInitScript()(ctx);
    expect(scriptOnly).toContain("globalThis.__TEAR_MOUNT_CTX__ = ");
    expect(scriptOnly).toContain('"search":"http://search.tear.test"');
    expect(scriptOnly).toContain('"bug":"stale-response"');

    const withUser = wrapComponentInitScript("window.CUSTOM = 1;")(ctx);
    expect(withUser.indexOf("__TEAR_MOUNT_CTX__")).toBeLessThan(withUser.indexOf("window.CUSTOM = 1;"));

    const withFn = wrapComponentInitScript((c) => `window.NODE = ${JSON.stringify(c.node)};`)(ctx);
    expect(withFn).toContain('window.NODE = "ui";');

    const unsafeCtx: BrowserContext = { ...ctx, bug: "</script>\u2028\u2029" };
    const escaped = wrapComponentInitScript()(unsafeCtx);
    expect(escaped).not.toContain("</script>");
    expect(escaped).not.toContain("\u2028");
    expect(escaped).not.toContain("\u2029");
    expect(escaped).toContain("\\u003c/script\\u003e\\u2028\\u2029");
  });
});

/** StaticSite: what the page's own origin serves (no browser needed). */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StaticSite, mimeOf } from "../src/index.ts";

const root = mkdtempSync(join(tmpdir(), "tear-browser-static-"));
const site = join(root, "site");
mkdirSync(join(site, "docs"), { recursive: true });
writeFileSync(join(site, "index.html"), "<p>home</p>");
writeFileSync(join(site, "app.js"), "1");
writeFileSync(join(site, "docs", "index.html"), "<p>docs</p>");
writeFileSync(join(root, "secret.txt"), "secret");
symlinkSync(join(root, "secret.txt"), join(site, "leak.txt"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const text = (b: string | Uint8Array) => (typeof b === "string" ? b : new TextDecoder().decode(b));

describe("StaticSite", () => {
  test("serves a directory with MIME types and index.html for directories", () => {
    const s = new StaticSite({ dir: site });
    expect(s.lookup("/")).toMatchObject({ status: 200, contentType: "text/html; charset=utf-8" });
    expect(text(s.lookup("/").body)).toBe("<p>home</p>");
    expect(s.lookup("/app.js").contentType).toBe("text/javascript; charset=utf-8");
    expect(text(s.lookup("/docs").body)).toBe("<p>docs</p>");
    expect(text(s.lookup("/docs/").body)).toBe("<p>docs</p>");
    expect(s.lookup("/missing").status).toBe(404);
  });

  test("never serves outside the directory, by .. or by symlink", () => {
    const s = new StaticSite({ dir: site });
    expect(s.lookup("/../secret.txt").status).toBe(404);
    expect(s.lookup("/%2e%2e/secret.txt").status).toBe(404);
    expect(s.lookup("/leak.txt").status).toBe(404);
  });

  test("spa serves index.html for unknown paths without an extension only", () => {
    const s = new StaticSite({ dir: site, spa: true });
    expect(text(s.lookup("/chats/42").body)).toBe("<p>home</p>");
    expect(s.lookup("/missing.png").status).toBe(404);
    expect(new StaticSite({ dir: site }).lookup("/chats/42").status).toBe(404);
  });

  test("inline html and in-memory files", () => {
    const s = new StaticSite({ html: "<p>inline</p>", files: { "/a/b.json": "{}", "c.wasm": new Uint8Array([0, 97]) } });
    expect(text(s.lookup("/index.html").body)).toBe("<p>inline</p>");
    expect(s.lookup("/a/b.json").contentType).toBe("application/json; charset=utf-8");
    expect(s.lookup("/c.wasm")).toMatchObject({ status: 200, contentType: "application/wasm" });
    expect(mimeOf("x.unknown")).toBe("application/octet-stream");
    expect(() => new StaticSite({})).toThrow("needs html, dir or files");
  });

  test("no headers by default; crossOriginIsolated sends COOP/COEP on every response", () => {
    expect(new StaticSite({ dir: site }).lookup("/").headers).toBeUndefined();
    const isolated = new StaticSite({ dir: site, crossOriginIsolated: true });
    const coopCoep = {
      "Cross-Origin-Opener-Policy": "same-origin",
      "Cross-Origin-Embedder-Policy": "require-corp",
    };
    // Documents, scripts (a worker script on a COEP page needs the header itself) and 404s alike.
    expect(isolated.lookup("/").headers).toEqual(coopCoep);
    expect(isolated.lookup("/app.js").headers).toEqual(coopCoep);
    expect(isolated.lookup("/missing").headers).toEqual(coopCoep);
  });

  test("headers are sent with every response and win over the isolation defaults", () => {
    const s = new StaticSite({
      dir: site,
      crossOriginIsolated: true,
      headers: { "x-app": "1", "cross-origin-embedder-policy": "credentialless" },
    });
    expect(s.lookup("/app.js").headers).toEqual({
      "Cross-Origin-Opener-Policy": "same-origin",
      "cross-origin-embedder-policy": "credentialless",
      "x-app": "1",
    });
    expect(new StaticSite({ dir: site, headers: { "x-app": "1" } }).lookup("/").headers).toEqual({ "x-app": "1" });
  });
});

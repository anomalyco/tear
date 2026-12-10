/** Importing @tear/browser starts nothing and loads no Playwright: host files stay cheap to read. */
import { describe, expect, test } from "bun:test";

describe("import", () => {
  test("importing @tear/browser and calling browser() loads no Playwright and launches nothing", () => {
    const script = `
      const { browser } = await import(${JSON.stringify(new URL("../src/index.ts", import.meta.url).href)});
      browser({ html: "<p>hi</p>" });
      const loaded = Object.keys(require.cache).filter((k) => k.includes("playwright"));
      console.log(JSON.stringify(loaded));`;
    const r = Bun.spawnSync(["bun", "-e", script], { stdout: "pipe", stderr: "pipe" });
    expect(r.stderr.toString()).toBe("");
    expect(JSON.parse(r.stdout.toString())).toEqual([]);
  });
});

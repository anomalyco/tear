/** Built-in frame-series recording into ctx.recordDir: screenshots at boot, after act and at observe. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pngSize } from "@tear/host/record";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness } from "./helpers.ts";

const dirs: string[] = [];
afterAll(async () => {
  await closeSharedBrowser();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

const PAGE = `<!doctype html><style>body{font:24px sans-serif;margin:20px}</style><h1 id="n">count 0</h1><script>
let n = 0;
window.bump = () => { n += 1; document.getElementById("n").textContent = "count " + n; };
</script>`;

const host = browser<void, "bump" | "noop", string>({
  html: PAGE,
  viewport: { width: 320, height: 200 },
  act: async (page, a) => {
    if (a === "bump") await page.click("#n").then(() => page.evaluate(() => (globalThis as unknown as { bump(): void }).bump()));
  },
  observe: (page) => page.textContent("#n").then((t) => t ?? ""),
});

interface Line {
  seq: number;
  tNs: string;
  file: string;
  w: number;
  h: number;
  label?: string;
}

const lines = (dir: string): Line[] =>
  readFileSync(join(dir, "frames.jsonl"), "utf8")
    .split("\n")
    .filter((l) => l !== "")
    .map((l) => JSON.parse(l) as Line);

describe("frame-series recording", () => {
  test("PNG frames at boot, after act and at observe, identical ones dropped, continued across env.restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-browser-rec-"));
    dirs.push(dir);
    const h = harness(host);
    await h.open({ recordDir: dir });
    expect(await h.observe<unknown>()).toBe("count 0"); // the same picture as boot: dropped
    await h.act("bump", EPOCH + 100n * MS);
    expect(await h.observe<unknown>()).toBe("count 1"); // the same as after the act: dropped
    await h.act("noop", EPOCH + 200n * MS); // nothing changed on screen: dropped
    await h.act("bump", EPOCH + 300n * MS);
    await h.close();

    let ls = lines(dir);
    expect(ls.map((l) => l.label)).toEqual(["boot", 'act "bump"', 'act "bump"']);
    expect(ls.map((l) => l.tNs)).toEqual([EPOCH, EPOCH + 100n * MS, EPOCH + 300n * MS].map(String));
    for (const l of ls) {
      const png = new Uint8Array(readFileSync(join(dir, l.file)));
      expect(pngSize(png)).toEqual({ width: 320, height: 200 });
      expect([l.w, l.h]).toEqual([320, 200]);
    }
    const artifacts = JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8")) as { node: string; kind: string; path: string; meta: { frames: number } }[];
    expect(artifacts).toEqual([expect.objectContaining({ node: "web", kind: "frame-series", path: "frames.jsonl", meta: expect.objectContaining({ frames: 3 }) })]);

    // env.restart: the next process (here, the next open) continues the series.
    await h.open({ recordDir: dir, restart: true });
    await h.close();
    ls = lines(dir);
    expect(ls.map((l) => l.seq)).toEqual([0, 1, 2, 3]);
    expect(ls[3]!.label).toBe("boot");
    expect(readdirSync(join(dir, "frames")).sort()).toEqual(["0000.png", "0001.png", "0002.png", "0003.png"]);
  });

  test("without a recordDir nothing is recorded and no screenshot is taken", async () => {
    const h = harness(host);
    await h.open();
    const page = host.platform().page!;
    let shots = 0;
    const real = page.screenshot.bind(page);
    page.screenshot = ((...args: Parameters<typeof real>) => {
      shots += 1;
      return real(...args);
    }) as typeof page.screenshot;
    await h.act("bump", EPOCH + 100n * MS);
    expect(await h.observe<unknown>()).toBe("count 1");
    await h.close();
    expect(shots).toBe(0);
  });

  test("record: false turns it off even under --record", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-browser-rec-off-"));
    dirs.push(dir);
    const off = browser({ html: PAGE, record: false });
    const h = harness(off);
    await h.open({ recordDir: dir });
    await h.close();
    expect(existsSync(join(dir, "frames.jsonl"))).toBe(false);
  });
});

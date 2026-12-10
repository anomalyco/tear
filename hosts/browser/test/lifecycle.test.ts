/**
 * One Chromium per host process: trials reuse it, each in a fresh browser context (its own
 * localStorage, cookies and DOM), and closing it leaves no Chromium process behind.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, browserLaunches, browserRunning, closeSharedBrowser } from "../src/index.ts";
import { DATA_DIR, chromiumProcesses, chromiumTree, harness, waitFor } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const PAGE = `<!doctype html><div id="mark"></div><script>
window.seen = { stored: localStorage.getItem("k"), cookie: document.cookie, marked: document.getElementById("mark").textContent };
localStorage.setItem("k", "v");
document.cookie = "c=1; path=/";
document.getElementById("mark").textContent = "touched";
</script>`;

interface Seen {
  stored: string | null;
  cookie: string;
  marked: string;
}

const host = browser<void, null, Seen>({ html: PAGE, observe: (page) => page.evaluate(() => (globalThis as unknown as { seen: Seen }).seen) });

describe("single-browser lifecycle", () => {
  test("three trials reuse one Chromium, each isolated; closing it leaves no process behind", async () => {
    await closeSharedBrowser();
    const launchesBefore = browserLaunches();
    const h = harness(host);
    for (let trial = 0; trial < 3; trial++) {
      await h.open({ seed: BigInt(trial) });
      expect(await h.observe<unknown>()).toEqual({ stored: null, cookie: "", marked: "" });
      expect(chromiumProcesses().length).toBe(1);
      await h.close();
    }
    expect(browserLaunches() - launchesBefore).toBe(1);
    expect(browserRunning()).toBe(true);
    expect(chromiumTree().length).toBeGreaterThan(0);
    await closeSharedBrowser();
    expect(browserRunning()).toBe(false);
    expect(await waitFor(() => chromiumTree().length === 0)).toBe(true);
  });

  test("a serving host closes Chromium when tear hangs up", async () => {
    // serve() over an empty channel: stdin is closed for the test process's child, so run it in a subprocess.
    const script = `
      import { browser } from "${new URL("../src/index.ts", import.meta.url).href}";
      const host = browser({ html: "<p>hi</p>" });
      await host.serve();`;
    const open = JSON.stringify({ v: 4, id: 1, op: "open", seed: "1", nowNs: "1767225600000000000", nodes: ["web"], urls: {}, dataDir: DATA_DIR, bug: null, restart: false });
    const proc = Bun.spawn(["bun", "-e", script], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
    proc.stdin.write(open + "\n");
    await proc.stdin.flush();
    const reader = proc.stdout.getReader();
    const first = await reader.read();
    const reply = JSON.parse(new TextDecoder().decode(first.value).split("\n")[0]!) as { ok: boolean };
    expect(reply.ok).toBe(true);
    const ps = () => chromiumProcesses(proc.pid).length;
    expect(ps()).toBe(1);
    proc.stdin.end();
    expect(await proc.exited).toBe(0);
    expect(ps()).toBe(0);
  });
});

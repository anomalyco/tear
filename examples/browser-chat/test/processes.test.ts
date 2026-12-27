import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import {
  chromiumInProfileRoot,
  commandExecutable,
  expandDescendants,
  findProfileProcesses,
  hasProfileDirArg,
  launchHeadlessChromium,
  makeProfileRoot,
  parsePsRows,
  type LaunchedBrowser,
  type ProcessRow,
} from "./processes.ts";

describe("process profile-dir marker matching", () => {
  test("parsePsRows parses pid, ppid and full command line", () => {
    const out = [
      "  101     1 /opt/chrome-headless-shell --remote-debugging-pipe",
      "  102   101 /opt/chrome-headless-shell --type=renderer --lang=en-US",
      "bad line",
      "",
    ].join("\n");
    expect(parsePsRows(out)).toEqual([
      { pid: 101, ppid: 1, args: "/opt/chrome-headless-shell --remote-debugging-pipe" },
      { pid: 102, ppid: 101, args: "/opt/chrome-headless-shell --type=renderer --lang=en-US" },
    ]);
  });

  test("commandExecutable extracts the binary path before option flags", () => {
    expect(commandExecutable("/opt/chrome-headless-shell --headless --user-data-dir=/tmp/x")).toBe("/opt/chrome-headless-shell");
    expect(commandExecutable("/Users/my user/chrome-headless-shell --remote-debugging-pipe")).toBe("/Users/my user/chrome-headless-shell");
    expect(commandExecutable("/Users/A - B/chrome-headless-shell --headless")).toBe("/Users/A - B/chrome-headless-shell");
    expect(commandExecutable("bun -e 'chrome-headless-shell --user-data-dir=/tmp/x'")).toBe("bun");
  });

  test("hasProfileDirArg matches --user-data-dir under profileRoot with strict path boundaries", () => {
    const root = "/tmp/tear-bc-abc123";
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --no-sandbox --user-data-dir=${root}/playwright_chromiumdev_profile-xyz --remote-debugging-pipe`, root)).toBe(true);
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --user-data-dir=${root}`, root)).toBe(true);
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --user-data-dir ${root}/profile --headless`, root)).toBe(true);
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --user-data-dir=${root}/profile`, `${root}/`)).toBe(true);
    // Reject prefix collisions, unrelated parents, other flags, and empty/root paths.
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --user-data-dir=${root}-other/profile`, root)).toBe(false);
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --user-data-dir=/var/other${root}/profile`, root)).toBe(false);
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --other-flag=${root}/profile`, root)).toBe(false);
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --remote-debugging-port=0 about:blank`, root)).toBe(false);
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --user-data-dir=${root}/profile`, "")).toBe(false);
    expect(hasProfileDirArg(`/bin/chrome-headless-shell --user-data-dir=${root}/profile`, "/")).toBe(false);
  });

  test("expandDescendants includes child processes of a matched parent only", () => {
    const rows: ProcessRow[] = [
      { pid: 10, ppid: 1, args: "chrome-headless-shell --mine" },
      { pid: 11, ppid: 10, args: "chrome-headless-shell --type=zygote" },
      { pid: 12, ppid: 11, args: "chrome-headless-shell --type=renderer" },
      { pid: 20, ppid: 1, args: "chrome-headless-shell --unrelated" },
      { pid: 21, ppid: 20, args: "chrome-headless-shell --type=renderer" },
    ];
    expect(expandDescendants(rows, new Set([10]))).toEqual([10, 11, 12]);
  });

  test.each(["linux", "darwin"] as const)(
    "%s path isolates marked Chromium (and its children) from unrelated concurrent Chromium",
    (platform) => {
      const root = "/tmp/tear-bc-run1";
      const rows: ProcessRow[] = [
        { pid: 100, ppid: 1, args: `bun test --filter ${root}` },
        { pid: 200, ppid: 1, args: `/bin/chrome-headless-shell --user-data-dir=${root}/playwright_chromiumdev_profile-a --remote-debugging-pipe` },
        { pid: 201, ppid: 200, args: "/bin/chrome_crashpad_handler --monitor-self" },
        { pid: 202, ppid: 200, args: "/bin/chrome-headless-shell --type=renderer" },
        { pid: 203, ppid: 201, args: "/bin/headless_shell --type=utility" },
        { pid: 300, ppid: 1, args: "/bin/chrome-headless-shell --user-data-dir=/tmp/tear-bc-other/playwright_chromiumdev_profile-b --remote-debugging-pipe" },
        { pid: 301, ppid: 300, args: "/bin/chrome-headless-shell --type=gpu-process" },
        { pid: 400, ppid: 1, args: `/usr/bin/node script.js --user-data-dir=${root}/playwright_chromiumdev_profile-a` },
        { pid: 401, ppid: 1, args: `/usr/bin/node /tmp/headless_shell_probe.js --user-data-dir=${root}/playwright_chromiumdev_profile-a` },
        { pid: 402, ppid: 1, args: `/Users/A - B/chrome-headless-shell --user-data-dir=${root}/playwright_chromiumdev_profile-c --headless` },
      ];
      const found = findProfileProcesses(root, {
        platform,
        selfPid: 100,
        listRows: () => rows,
      });
      expect(found).toEqual([200, 202, 203, 402]);
    },
  );

  test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
    "live check catches a running chrome-headless-shell after startup and ignores a concurrent unmarked one",
    async () => {
      const prevTmpDir = process.env["TMPDIR"];
      const markedRoot = makeProfileRoot("tear-bc-live-a-");
      const unrelatedRoot = makeProfileRoot("tear-bc-live-b-");
      let marked: LaunchedBrowser | null = null;
      let unrelated: LaunchedBrowser | null = null;

      try {
        // Launch both concurrently to verify TMPDIR serialization isolates each profile and restores env.
        [marked, unrelated] = await Promise.all([
          launchHeadlessChromium(markedRoot),
          launchHeadlessChromium(unrelatedRoot),
        ]);
        expect(process.env["TMPDIR"]).toBe(prevTmpDir);

        // Open and evaluate a real page in both browsers so startup (and Linux env-wiping) has completed.
        const [p1, p2] = await Promise.all([marked.newPage(), unrelated.newPage()]);
        await Promise.all([p1.setContent("<h1>marked</h1>"), p2.setContent("<h1>unrelated</h1>")]);
        expect(await p1.evaluate(() => 1 + 1)).toBe(2);
        expect(await p2.evaluate(() => 2 + 2)).toBe(4);

        const markedPids = chromiumInProfileRoot(markedRoot);
        const unrelatedPids = chromiumInProfileRoot(unrelatedRoot);
        expect(markedPids.length).toBeGreaterThan(0);
        expect(unrelatedPids.length).toBeGreaterThan(0);
        expect(markedPids.filter((pid) => unrelatedPids.includes(pid))).toEqual([]);

        await marked.close();
        marked = null;

        let remaining: number[] = [];
        for (let i = 0; i < 100; i++) {
          remaining = chromiumInProfileRoot(markedRoot);
          if (remaining.length === 0) break;
          await Bun.sleep(50);
        }
        // Marked Chromium is gone while the unrelated concurrent Chromium is still running.
        expect(remaining).toEqual([]);
        expect(chromiumInProfileRoot(unrelatedRoot).length).toBeGreaterThan(0);
      } finally {
        await Promise.allSettled([marked?.close(), unrelated?.close()]);
        rmSync(markedRoot, { recursive: true, force: true });
        rmSync(unrelatedRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );
});

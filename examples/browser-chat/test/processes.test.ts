import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  CHROMIUM_MARKER_ENV,
  expandDescendants,
  findMarkedProcesses,
  hasLinuxEnvMarker,
  makeMarkerValue,
  parseMacPsEnvMatches,
  parsePsRows,
  type ProcessRow,
} from "./processes.ts";

describe("process env-marker matching", () => {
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

  test("hasLinuxEnvMarker matches exact NUL-separated KEY=VALUE entries only", () => {
    const marker = `${CHROMIUM_MARKER_ENV}=browser-chat-42-abc`;
    expect(hasLinuxEnvMarker(`PATH=/usr/bin\0${marker}\0TZ=UTC\0`, marker)).toBe(true);
    expect(hasLinuxEnvMarker(`${marker}`, marker)).toBe(true);
    expect(hasLinuxEnvMarker(`PATH=/usr/bin\0${marker}-extra\0`, marker)).toBe(false);
    expect(hasLinuxEnvMarker(`OTHER=${marker}\0`, marker)).toBe(false);
    expect(hasLinuxEnvMarker("", marker)).toBe(false);
    expect(hasLinuxEnvMarker(`${marker}\0`, "")).toBe(false);
  });

  test("parseMacPsEnvMatches matches exact space-delimited env tokens only", () => {
    const marker = `${CHROMIUM_MARKER_ENV}=browser-chat-42-abc`;
    const out = [
      `  201 /opt/chrome-headless-shell --remote-debugging-pipe PATH=/usr/bin ${marker} TZ=UTC`,
      `  202 /opt/chrome-headless-shell --remote-debugging-pipe PATH=/usr/bin ${marker}-extra TZ=UTC`,
      `  203 /opt/chrome-headless-shell --remote-debugging-pipe PATH=/usr/bin OTHER=${marker}`,
      `  204 /opt/chrome-headless-shell --remote-debugging-port=0 about:blank PATH=/usr/bin`,
    ].join("\n");
    expect([...parseMacPsEnvMatches(out, marker)]).toEqual([201]);
  });

  test("expandDescendants includes child Chromium processes of a matched parent only", () => {
    const candidates: ProcessRow[] = [
      { pid: 10, ppid: 1, args: "chrome-headless-shell --mine" },
      { pid: 11, ppid: 10, args: "chrome-headless-shell --type=zygote" },
      { pid: 12, ppid: 11, args: "chrome-headless-shell --type=renderer" },
      { pid: 20, ppid: 1, args: "chrome-headless-shell --unrelated" },
      { pid: 21, ppid: 20, args: "chrome-headless-shell --type=renderer" },
    ];
    expect(expandDescendants(candidates, new Set([10]))).toEqual([10, 11, 12]);
  });

  test("Linux path isolates marked Chromium (and its sandboxed children) from unrelated concurrent Chromium", () => {
    const marker = `${CHROMIUM_MARKER_ENV}=tok-linux`;
    const rows: ProcessRow[] = [
      { pid: 100, ppid: 1, args: "bun test" },
      { pid: 200, ppid: 1, args: "/bin/chrome-headless-shell --remote-debugging-pipe" },
      { pid: 201, ppid: 200, args: "/bin/chrome-headless-shell --type=renderer" },
      { pid: 300, ppid: 1, args: "/bin/chrome-headless-shell --remote-debugging-port=0 about:blank" },
      { pid: 301, ppid: 300, args: "/bin/chrome-headless-shell --type=gpu-process" },
      { pid: 400, ppid: 1, args: "/usr/bin/node unrelated.js" },
    ];
    const envs: Record<number, string | null> = {
      200: `PATH=/usr/bin\0${marker}\0`,
      // Simulates PR_SET_DUMPABLE=0 / EACCES on a sandboxed renderer child of 200.
      201: null,
      300: `PATH=/usr/bin\0${CHROMIUM_MARKER_ENV}=other-run\0`,
      301: `PATH=/usr/bin\0`,
      400: `PATH=/usr/bin\0${marker}\0`,
    };
    const found = findMarkedProcesses(marker, {
      platform: "linux",
      selfPid: 100,
      listRows: () => rows,
      readLinuxEnviron: (pid) => envs[pid] ?? null,
    });
    expect(found).toEqual([200, 201]);
  });

  test("macOS path isolates marked Chromium from unrelated concurrent Chromium", () => {
    const marker = `${CHROMIUM_MARKER_ENV}=tok-macos`;
    const rows: ProcessRow[] = [
      { pid: 100, ppid: 1, args: "bun test" },
      { pid: 500, ppid: 1, args: "/Applications/headless_shell --remote-debugging-pipe" },
      { pid: 501, ppid: 500, args: "/Applications/headless_shell --type=renderer" },
      { pid: 600, ppid: 1, args: "/Applications/chrome-headless-shell --remote-debugging-port=0" },
    ];
    let queried: readonly number[] = [];
    const found = findMarkedProcesses(marker, {
      platform: "darwin",
      selfPid: 100,
      listRows: () => rows,
      readMacEnvMatches: (pids, m) => {
        queried = pids;
        expect(m).toBe(marker);
        return new Set([500]);
      },
    });
    expect(queried).toEqual([500, 501, 600]);
    expect(found).toEqual([500, 501]);
  });

  test.skipIf(process.platform !== "linux" && process.platform !== "darwin")(
    "live OS check catches a marked subprocess and ignores a concurrent unmarked one",
    async () => {
      const markerValue = makeMarkerValue();
      const marker = `${CHROMIUM_MARKER_ENV}=${markerValue}`;
      const sentinel = `tear-proc-check-${randomUUID()}`;
      const commandPattern = new RegExp(sentinel);

      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(process.env)) {
        if (v !== undefined && k !== CHROMIUM_MARKER_ENV) cleanEnv[k] = v;
      }

      // Use the current non-SIP runtime binary (macOS SIP hides env of /bin/sleep from `ps -E`).
      const marked = Bun.spawn([process.execPath, "-e", "await Bun.sleep(15_000)", sentinel], {
        env: { ...cleanEnv, [CHROMIUM_MARKER_ENV]: markerValue },
        stdout: "ignore",
        stderr: "ignore",
      });
      const unmarked = Bun.spawn([process.execPath, "-e", "await Bun.sleep(15_000)", sentinel], {
        env: cleanEnv,
        stdout: "ignore",
        stderr: "ignore",
      });

      try {
        // Wait briefly for both children to finish exec so ps/proc shows their command line and env.
        let found: number[] = [];
        for (let i = 0; i < 40; i++) {
          found = findMarkedProcesses(marker, { commandPattern });
          if (found.includes(marked.pid)) break;
          await Bun.sleep(25);
        }
        expect(found).toEqual([marked.pid]);

        marked.kill("SIGKILL");
        await marked.exited;

        // With the marked child gone and the unrelated concurrent child still alive, nothing is left.
        expect(findMarkedProcesses(marker, { commandPattern })).toEqual([]);
      } finally {
        marked.kill("SIGKILL");
        unmarked.kill("SIGKILL");
        await Promise.all([marked.exited, unmarked.exited]);
      }
    },
  );
});

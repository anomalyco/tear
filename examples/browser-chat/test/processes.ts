/**
 * Finds live headless Chromium processes started by this test suite via a unique environment
 * marker passed to `tear` (so unrelated Chromium processes — whether already open or started
 * concurrently while tests run — are never counted as leftovers).
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";

export const CHROMIUM_MARKER_ENV = "TEAR_BROWSER_CHAT_MARKER";
export const CHROMIUM_CMD_RE = /chrome-headless-shell|headless_shell/;

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

export interface FindMarkedOptions {
  readonly commandPattern?: RegExp;
  readonly selfPid?: number;
  readonly platform?: NodeJS.Platform;
  readonly listRows?: () => ProcessRow[];
  readonly readLinuxEnviron?: (pid: number) => string | null;
  readonly readMacEnvMatches?: (pids: readonly number[], marker: string) => ReadonlySet<number>;
}

/** Unique value for `CHROMIUM_MARKER_ENV` scoped to one test-file run. */
export function makeMarkerValue(): string {
  return `browser-chat-${process.pid}-${randomUUID()}`;
}

/** Parses `ps -A -ww -o pid=,ppid=,args=` output into process rows. */
export function parsePsRows(output: string): ProcessRow[] {
  const rows: ProcessRow[] = [];
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m !== null) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! });
  }
  return rows;
}

/** Whether a NUL-delimited Linux `/proc/<pid>/environ` buffer has an exact `KEY=VALUE` entry. */
export function hasLinuxEnvMarker(environ: string, marker: string): boolean {
  if (marker === "") return false;
  return environ.split("\0").includes(marker);
}

/** Parses macOS `ps -Eww -p <pids> -o pid=,args=` output and returns PIDs carrying `marker`. */
export function parseMacPsEnvMatches(output: string, marker: string): Set<number> {
  const matched = new Set<number>();
  if (marker === "") return matched;
  for (const line of output.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (m === null) continue;
    if (m[2]!.split(/\s+/).includes(marker)) matched.add(Number(m[1]));
  }
  return matched;
}

/** Expands `matched` to include candidate descendants (e.g. sandboxed children with unreadable `/proc/<pid>/environ`). */
export function expandDescendants(candidates: readonly ProcessRow[], matched: ReadonlySet<number>): number[] {
  const all = new Set(matched);
  let grew = true;
  while (grew) {
    grew = false;
    for (const c of candidates) {
      if (!all.has(c.pid) && all.has(c.ppid)) {
        all.add(c.pid);
        grew = true;
      }
    }
  }
  return [...all].sort((a, b) => a - b);
}

function defaultListRows(): ProcessRow[] {
  const ps = Bun.spawnSync(["ps", "-A", "-ww", "-o", "pid=,ppid=,args="], { stdout: "pipe", stderr: "pipe" });
  if (ps.exitCode !== 0) {
    throw new Error(`ps failed with exit ${ps.exitCode}: ${ps.stderr.toString().trim()}`);
  }
  return parsePsRows(ps.stdout.toString());
}

function defaultReadLinuxEnviron(pid: number): string | null {
  try {
    return readFileSync(`/proc/${pid}/environ`, "utf8");
  } catch {
    return null;
  }
}

function defaultReadMacEnvMatches(pids: readonly number[], marker: string): Set<number> {
  if (pids.length === 0) return new Set();
  const ps = Bun.spawnSync(["ps", "-Eww", "-p", pids.join(","), "-o", "pid=,args="], { stdout: "pipe", stderr: "pipe" });
  if (ps.exitCode !== 0) {
    const stderr = ps.stderr.toString().trim();
    // On macOS, `ps -p <pids>` exits 1 with empty stderr when every listed PID has already exited.
    if (stderr !== "") throw new Error(`ps -Eww failed with exit ${ps.exitCode}: ${stderr}`);
    return new Set();
  }
  return parseMacPsEnvMatches(ps.stdout.toString(), marker);
}

/**
 * Returns sorted PIDs of live processes matching `commandPattern` whose environment contains
 * `marker` (`KEY=VALUE`), plus any matching descendants of those processes.
 */
export function findMarkedProcesses(marker: string, opts: FindMarkedOptions = {}): number[] {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin") return [];

  const commandPattern = opts.commandPattern ?? CHROMIUM_CMD_RE;
  const selfPid = opts.selfPid ?? process.pid;
  const listRows = opts.listRows ?? defaultListRows;

  const candidates = listRows().filter((r) => r.pid !== selfPid && commandPattern.test(r.args));
  if (candidates.length === 0) return [];

  let matched: Set<number>;
  if (platform === "linux") {
    const readEnv = opts.readLinuxEnviron ?? defaultReadLinuxEnviron;
    matched = new Set<number>();
    for (const c of candidates) {
      const env = readEnv(c.pid);
      if (env !== null && hasLinuxEnvMarker(env, marker)) matched.add(c.pid);
    }
  } else {
    const readMac = opts.readMacEnvMatches ?? defaultReadMacEnvMatches;
    matched = new Set(readMac(candidates.map((c) => c.pid), marker));
  }

  return expandDescendants(candidates, matched);
}

/** Headless Chromium processes carrying `marker` (`KEY=VALUE`) that are still running. */
export function chromiumWithMarker(marker: string): number[] {
  return findMarkedProcesses(marker);
}

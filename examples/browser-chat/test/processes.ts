/**
 * Finds live headless Chromium processes started by this test suite by scoping `TMPDIR` to a
 * unique per-run directory so Playwright launches `chrome-headless-shell` with
 * `--user-data-dir=<profileRoot>/playwright_chromiumdev_profile-...`.
 *
 * Matching `--user-data-dir` in `ps` (`cmdline`) instead of reading `/proc/<pid>/environ` works
 * on both Linux and macOS even though `chrome-headless-shell` wipes its environment right after
 * startup on Linux, while still ignoring unrelated Chromium processes (pre-existing or concurrent).
 */
import { mkdtempSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const CHROMIUM_CMD_RE = /(?:^|\/)(?:chrome-headless-shell|headless_shell)(?:\.exe)?$/;

export interface ProcessRow {
  readonly pid: number;
  readonly ppid: number;
  readonly args: string;
}

export interface FindProfileOptions {
  readonly commandPattern?: RegExp;
  readonly selfPid?: number;
  readonly platform?: NodeJS.Platform;
  readonly listRows?: () => ProcessRow[];
}

export interface LaunchedBrowser {
  newPage(): Promise<{
    setContent(html: string): Promise<void>;
    evaluate<T>(fn: () => T): Promise<T>;
  }>;
  close(): Promise<void>;
}

/** Creates a short, unique directory for one test run's Chromium `--user-data-dir` profiles. */
export function makeProfileRoot(prefix = "tear-bc-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** Environment overrides that direct Playwright's `--user-data-dir` profiles into `profileRoot`. */
export function profileEnv(profileRoot: string, base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined) env[k] = v;
  }
  env["TMPDIR"] = profileRoot;
  env["TMP"] = profileRoot;
  env["TEMP"] = profileRoot;
  return env;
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

/** Executable portion of a `ps` `args` column (everything before the first `-flag` option). */
export function commandExecutable(args: string): string {
  const idx = args.search(/\s+-\S/);
  return idx === -1 ? args : args.slice(0, idx);
}

function normalizeRoot(dir: string): string {
  const trimmed = dir.replace(/\/+$/, "");
  return trimmed === "" ? dir : trimmed;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function candidateRoots(profileRoot: string): string[] {
  if (profileRoot === "") return [];
  const norm = normalizeRoot(profileRoot);
  if (norm === "" || norm === "/") return [];
  const roots = [norm];
  try {
    const real = normalizeRoot(realpathSync(norm));
    if (real !== "" && real !== "/" && !roots.includes(real)) roots.push(real);
  } catch {
    // Synthetic path in unit tests, or already removed.
  }
  return roots;
}

/**
 * Whether a command line carries `--user-data-dir=<path>` (or `--user-data-dir <path>`) pointing
 * to `profileRoot` or a subdirectory inside it.
 */
export function hasProfileDirArg(args: string, profileRoot: string): boolean {
  const roots = candidateRoots(profileRoot);
  if (roots.length === 0) return false;
  for (const root of roots) {
    const re = new RegExp(`(?:^|\\s)--user-data-dir(?:=|\\s+)${escapeRegExp(root)}(?:/|\\s|$)`);
    if (re.test(args)) return true;
  }
  return false;
}

/** Expands `matched` to include every descendant PID present in `rows`. */
export function expandDescendants(rows: readonly ProcessRow[], matched: ReadonlySet<number>): number[] {
  const all = new Set(matched);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) {
      if (!all.has(r.pid) && all.has(r.ppid)) {
        all.add(r.pid);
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

/**
 * Returns sorted PIDs of live processes whose executable matches `commandPattern` and whose
 * command line carries a `--user-data-dir` under `profileRoot`, plus any matching descendants of
 * those processes (such as renderer, GPU, utility, or zygote children).
 */
export function findProfileProcesses(profileRoot: string, opts: FindProfileOptions = {}): number[] {
  const platform = opts.platform ?? process.platform;
  if (platform !== "linux" && platform !== "darwin") return [];

  const commandPattern = opts.commandPattern ?? CHROMIUM_CMD_RE;
  const selfPid = opts.selfPid ?? process.pid;
  const listRows = opts.listRows ?? defaultListRows;

  const rows = listRows().filter((r) => r.pid !== selfPid);
  const candidatePids = new Set<number>();
  const matched = new Set<number>();
  for (const r of rows) {
    if (!commandPattern.test(commandExecutable(r.args))) continue;
    candidatePids.add(r.pid);
    if (hasProfileDirArg(r.args, profileRoot)) matched.add(r.pid);
  }
  if (matched.size === 0) return [];

  return expandDescendants(rows, matched).filter((pid) => candidatePids.has(pid));
}

/** Headless Chromium processes whose `--user-data-dir` lives under `profileRoot` (plus Chromium children). */
export function chromiumInProfileRoot(profileRoot: string): number[] {
  return findProfileProcesses(profileRoot);
}

let launchQueue: Promise<void> = Promise.resolve();

/**
 * Launches the real `chrome-headless-shell` via `@anomaly/tear-browser`'s `playwright-core` with
 * its Playwright profile directory created under `profileRoot`. Serialized because Playwright
 * reads `os.tmpdir()` (`TMPDIR`/`TMP`/`TEMP`) from the launching process during `launch()`.
 */
export async function launchHeadlessChromium(profileRoot: string): Promise<LaunchedBrowser> {
  const req = createRequire(import.meta.url);
  const tearBrowserEntry = req.resolve("@anomaly/tear-browser");
  const pwReq = createRequire(tearBrowserEntry);
  const pw = pwReq("playwright-core") as {
    chromium: {
      launch(opts: {
        headless: boolean;
        env: Record<string, string>;
        handleSIGINT: boolean;
        handleSIGTERM: boolean;
        handleSIGHUP: boolean;
      }): Promise<LaunchedBrowser>;
    };
  };

  let release!: () => void;
  const prevTurn = launchQueue;
  launchQueue = new Promise<void>((resolve) => {
    release = resolve;
  });
  await prevTurn;

  const prev = { TMPDIR: process.env["TMPDIR"], TMP: process.env["TMP"], TEMP: process.env["TEMP"] };
  process.env["TMPDIR"] = profileRoot;
  process.env["TMP"] = profileRoot;
  process.env["TEMP"] = profileRoot;
  try {
    return await pw.chromium.launch({
      headless: true,
      env: profileEnv(profileRoot),
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    release();
  }
}

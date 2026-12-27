import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Writer } from "../core/codec.ts";
import { type FailureDbEntry } from "../core/run.ts";
import { core, receive, send } from "../core/wasm.ts";

export { type FailureDbEntry };

const ROOT_MARKERS = [".git", "Cargo.toml", "package.json", "Package.swift"] as const;

export function detectWorkspaceRoot(startDir: string = process.cwd()): string {
  let cur = resolve(startDir);
  while (true) {
    for (const marker of ROOT_MARKERS) {
      if (existsSync(join(cur, marker))) return cur;
    }
    const parent = dirname(cur);
    if (parent === cur) return resolve(startDir);
    cur = parent;
  }
}

/** The failure directory (§8.1.2): `PBT_FAILURE_DIR`, then the option, then `.tear-failures/`; `none` disables it. Blank values are ignored. */
export function resolveFailureDir(overrideDir?: string, envDir?: string): string | null {
  for (const raw of [envDir, overrideDir]) {
    if (raw === undefined) continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    if (trimmed.toLowerCase() === "none") return null;
    return resolve(trimmed);
  }
  return join(detectWorkspaceRoot(), ".tear-failures");
}

/** The failure file name for a test id (§8.1.2). */
export function sanitizeTestId(testId: string): string {
  const w = new Writer().str(testId);
  send(w.bytes());
  core.sanitize_test_id(w.length);
  return receive().msg.str() + ".jsonl";
}

/**
 * One test's failure file. The core decides what it holds (merging new failures, pruning fixed
 * ones); this reads and writes it.
 */
export class FailureFile {
  readonly path: string | null;

  constructor(testId: string, dir: string | null) {
    this.path = dir !== null ? join(dir, sanitizeTestId(testId)) : null;
  }

  /**
   * The saved entries, or `null` when failures aren't saved. A missing file holds none, and
   * lines that aren't whole entries (a merge conflict, a truncated write) are skipped. Any
   * other read error (a permission or directory problem) also holds none, but warns on
   * `console.warn`.
   */
  load(): FailureDbEntry[] | null {
    if (this.path === null) return null;
    try {
      return readEntries(this.path);
    } catch (err) {
      warnIo("read saved failures from", this.path, err);
      return [];
    }
  }

  /**
   * Reads and updates one shared file under a short, interprocess lock. Unlike load(), a read
   * error here stops the update: a failed read must never be treated as an empty database.
   */
  update(change: (entries: FailureDbEntry[]) => readonly FailureDbEntry[]): string | null {
    if (this.path === null) return null;
    try {
      return withFailureLock(this.path, () => this.save(change(readEntries(this.path!))));
    } catch (err) {
      warnIo("update saved failures at", this.path, err);
      return null;
    }
  }

  /**
   * Replaces the saved entries (none: removes the file) in §8.1.3 order, sorted by origin then
   * test id (distinct test ids can share a file); returns
   * the file's path, or `null` when they couldn't be written or removed (a read-only file system,
   * say), so the failure is still reported. A failed write or removal warns, so an unwritable
   * database isn't silent.
   */
  save(entries: readonly FailureDbEntry[]): string | null {
    if (this.path === null) return null;
    if (entries.length === 0) {
      try {
        unlinkSync(this.path);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
          warnIo("remove saved failures at", this.path, err);
          return null;
        }
      }
      return this.path;
    }
    const sorted = [...entries].sort(
      (a, b) => compareOrigin(a.origin, b.origin) || compareText(a.testId, b.testId) ||
        compareScope(a.testFile, b.testFile) || compareScope(a.describePath, b.describePath),
    );
    const lines = sorted.map((e) =>
      JSON.stringify({
        v: 1,
        testId: e.testId,
        origin: { property: e.origin.property, operator: e.origin.operator, verdict: e.origin.verdict },
        token: e.token,
        flaky: e.flaky,
        recordedAt: e.recordedAt,
        ...(e.testFile === undefined ? {} : { testFile: e.testFile }),
        ...(e.describePath === undefined ? {} : { describePath: e.describePath }),
      }),
    );
    const tmpPath = this.path + ".tmp-" + String(process.pid) + "-" + randomBytes(6).toString("hex");
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      writeFileSync(tmpPath, lines.join("\n") + "\n", "utf8");
      renameSync(tmpPath, this.path);
    } catch (err) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Never written.
      }
      warnIo("save failures to", this.path, err);
      return null;
    }
    return this.path;
  }
}

/** ENOENT is the only read error that means an empty database. */
function readEntries(path: string): FailureDbEntry[] {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const entries: FailureDbEntry[] = [];
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (isEntry(parsed)) entries.push(parsed);
  }
  return entries;
}

/**
 * Install a nonempty owner directory atomically. An exact owner marker can be removed when its
 * process is confirmed dead on this machine; an empty directory can be removed, but a new owner's
 * nonempty replacement cannot. Never steal a lock on elapsed time alone.
 */
function withFailureLock<T>(path: string, work: () => T): T {
  mkdirSync(dirname(path), { recursive: true });
  const lock = path + ".lock";
  const host = createHash("sha256").update(hostname()).digest("hex");
  const nonce = randomBytes(8).toString("hex");
  const marker = host.slice(0, 16) + "-" + process.pid + "-" + nonce;
  // The staging name need not repeat the test ID or the marker it contains.
  const staged = join(dirname(lock), ".lock-" + process.pid + "-" + nonce);
  mkdirSync(staged);
  const sleep = new Int32Array(new SharedArrayBuffer(4));
  let acquired = false;
  try {
    writeFileSync(join(staged, marker), "");
    // Bound waiting even if the PID belongs to another machine or has been reused.
    for (let attempt = 0; attempt < LOCK_ATTEMPTS; attempt++) {
      try {
        renameSync(staged, lock);
        acquired = true;
        break;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && !isSharingViolation(code)) throw err;
      }
      // The owner may have released the lock since rename failed; retry in that case.
      reapFailureLock(lock, host);
      Atomics.wait(sleep, 0, 0, 10);
    }
    if (!acquired) throw new Error("timed out waiting for lock " + lock + " (another worker may be saving failures)");
    return work();
  } finally {
    if (acquired) {
      try {
        // A transient failure to release our own marker must not strand a live-PID lock.
        retrySharingViolation(() => unlinkSync(join(lock, marker)), sleep);
        retrySharingViolation(() => removeEmptyLock(lock), sleep);
      } catch (err) {
        warnIo("release saved-failure lock at", lock, err);
      }
    } else {
      // Only our uniquely named staging directory can be removed recursively.
      rmSync(staged, { recursive: true, force: true, maxRetries: 3, retryDelay: 10 });
    }
  }
}

const LOCK_ATTEMPTS = 500;

function isSharingViolation(code: string | undefined): boolean {
  return code === "EBUSY" || code === "EPERM" || code === "EACCES";
}

function retrySharingViolation(work: () => void, sleep: Int32Array<SharedArrayBuffer>): void {
  for (let attempt = 1; ; attempt++) {
    try {
      work();
      return;
    } catch (err) {
      if (attempt >= LOCK_ATTEMPTS || !isSharingViolation((err as NodeJS.ErrnoException).code)) throw err;
      Atomics.wait(sleep, 0, 0, 10);
    }
  }
}

function reapFailureLock(lock: string, host: string): void {
  try {
    const names = readdirSync(lock);
    if (names.length === 0) {
      removeEmptyLock(lock);
      return;
    }
    if (names.length !== 1) return;
    const marker = names[0]!;
    const match = /^([0-9a-f]+)-(\d+)-[0-9a-f]{16}$/.exec(marker);
    // Also recognize a crashed writer from the original full-host-hash format.
    if (match === null || (match[1] !== host.slice(0, 16) && match[1] !== host)) return;
    const pid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid <= 0) return;
    try {
      process.kill(pid, 0);
      return;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ESRCH") return;
    }
    unlinkSync(join(lock, marker));
    removeEmptyLock(lock);
  } catch (err) {
    // Another worker removed the exact marker, or Windows is temporarily holding a handle.
    // Return to the bounded acquire loop; the next attempt inspects the current owner anew.
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && !isSharingViolation(code)) throw err;
  }
}

function removeEmptyLock(lock: string): void {
  try {
    rmdirSync(lock);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ENOTEMPTY" && code !== "EEXIST") throw err;
    // A contender can already have installed its nonempty owner directory.
  }
}

/** Legacy scope sorts before an explicitly unknown file, then strings in UTF-8 order. */
function compareScope(a: string | null | undefined, b: string | null | undefined): number {
  if (a === b) return 0;
  if (a === undefined || b === undefined) return a === undefined ? -1 : 1;
  if (a === null || b === null) return a === null ? -1 : 1;
  return compareText(a, b);
}

/** The §8.1.3 line order: origin's property, operator and verdict, then test id, in UTF-8 byte order. */
function compareOrigin(a: FailureDbEntry["origin"], b: FailureDbEntry["origin"]): number {
  return (
    compareText(a.property, b.property) ||
    compareText(a.operator, b.operator) ||
    compareText(a.verdict, b.verdict)
  );
}

/**
 * UTF-8 byte order, which is Unicode scalar order and matches tear-pbt-core and the Python
 * reference. JavaScript's `<` compares UTF-16 code units, which puts astral characters
 * (surrogates `0xD800..0xDBFF`) before BMP `U+E000..U+FFFF`.
 */
function compareText(a: string, b: string): number {
  if (a === b) return 0;
  const ai = a[Symbol.iterator]();
  const bi = b[Symbol.iterator]();
  for (;;) {
    const x = ai.next();
    const y = bi.next();
    if (x.done) return y.done ? 0 : -1;
    if (y.done) return 1;
    const xc = x.value.codePointAt(0)!;
    const yc = y.value.codePointAt(0)!;
    if (xc !== yc) return xc < yc ? -1 : 1;
  }
}

/** Reports a failure-database I/O error without failing the property run (which is still reported). */
function warnIo(action: string, path: string, err: unknown): void {
  const reason = err instanceof Error ? err.message : String(err);
  console.warn(`tear: could not ${action} ${path}: ${reason}`);
}

function isEntry(v: unknown): v is FailureDbEntry {
  if (typeof v !== "object" || v === null) return false;
  const e = v as Record<string, unknown>;
  const o = e.origin as Record<string, unknown> | null | undefined;
  return (
    e.v === 1 &&
    typeof e.testId === "string" &&
    typeof e.token === "string" &&
    typeof e.flaky === "boolean" &&
    typeof e.recordedAt === "string" &&
    (e.testFile === undefined || e.testFile === null || typeof e.testFile === "string") &&
    (e.describePath === undefined || typeof e.describePath === "string") &&
    typeof o === "object" &&
    o !== null &&
    typeof o.property === "string" &&
    typeof o.operator === "string" &&
    typeof o.verdict === "string"
  );
}

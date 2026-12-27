import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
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
    let text: string;
    try {
      text = readFileSync(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") warnIo("read saved failures from", this.path, err);
      return [];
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
      (a, b) => compareOrigin(a.origin, b.origin) || compareText(a.testId, b.testId),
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
    typeof o === "object" &&
    o !== null &&
    typeof o.property === "string" &&
    typeof o.operator === "string" &&
    typeof o.verdict === "string"
  );
}

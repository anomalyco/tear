import { decodeToken } from "../core/token.ts";
import { core, u64 } from "../core/wasm.ts";
import { type FailureDbEntry } from "../core/run.ts";
import { type FailureFile } from "./failure-db.ts";
import { normalizeIdentityFile } from "./identity.ts";

/** Context an adapter supplies for the saved-failure database. */
export interface FailureRunContext {
  readonly owner: object;
  /** The file for a run whose replay token names none (a `node:test` wrapper that hides it). */
  readonly testFile?: string;
  readonly describePath?: string;
  readonly ambiguousScope?: boolean;
  /** Sibling registrations may match an old entry that has no describe path. */
  readonly sharesLegacyScope?: () => boolean;
  readonly describePathUnavailable?: boolean;
}

interface FailureScope {
  readonly testFile: string | null;
  readonly describePath?: string;
}

const seen = new Map<string, object>();

function baseKey(e: FailureDbEntry): string {
  return JSON.stringify([
    e.v,
    e.testId,
    e.origin.property,
    e.origin.operator,
    e.origin.verdict,
    e.token,
    e.flaky,
    e.recordedAt,
  ]);
}

function entryKey(e: FailureDbEntry): string {
  return JSON.stringify([baseKey(e), e.testFile === undefined ? [] : [e.testFile], e.describePath ?? null]);
}

/** Only used when another process added a same-origin scoped entry after our core's load.
 * Compare the decoded tape's atom count and the core's own per-atom simplicity ranks (§6.1). */
function simplerToken(newToken: string, oldToken: string): boolean {
  if (newToken === oldToken) return false;
  let newer;
  try {
    newer = decodeToken(newToken).tape.atoms;
  } catch {
    return false;
  }
  let older;
  try {
    older = decodeToken(oldToken).tape.atoms;
  } catch {
    return true;
  }
  if (newer.length !== older.length) return newer.length < older.length;
  for (let i = 0; i < newer.length; i++) {
    const a = newer[i]!;
    const b = older[i]!;
    const x = u64(core.rank_of(a.value, a.width, a.shrinkToward));
    const y = u64(core.rank_of(b.value, b.width, b.shrinkToward));
    if (x !== y) return x < y;
  }
  return false;
}

function legacyFile(e: FailureDbEntry): string | null {
  try {
    return decodeToken(e.token).identity?.file ?? null;
  } catch {
    return null;
  }
}

/** Derives the describe path from the full test name a runner reports. */
export function describePathOf(
  fullName: unknown,
  testName: string,
  separator: string,
): string | undefined {
  if (typeof fullName !== "string" || fullName === "" || fullName === testName) return undefined;
  const suffix = separator + testName;
  return fullName.endsWith(suffix) ? fullName.slice(0, -suffix.length) : fullName;
}

/** Reads the full name of the running Vitest, Jest or Bun test, when the runner exposes it. */
export function expectDescribePath(
  expect: unknown,
  testName: string,
  separator: string,
): string | undefined {
  const expectLike = expect as
    | { getState?: () => { currentTestName?: unknown } }
    | null
    | undefined;
  try {
    return describePathOf(expectLike?.getState?.().currentTestName, testName, separator);
  } catch {
    return undefined;
  }
}

/**
 * The part of a shared failure file that one property owns. Entries keep the existing file name
 * and test id; new entries also record the test file and describe path.
 */
export class ScopedFailureFile {
  private readonly scope: FailureScope;
  private readonly key: string;
  private visible: FailureDbEntry[] = [];
  private checkedDuplicate = false;
  private warnedUnattributableScope = false;
  private removedLegacy: FailureDbEntry[] = [];

  private readonly file: FailureFile;
  private readonly testId: string;
  private readonly context: FailureRunContext | undefined;
  private readonly owner: object;

  constructor(
    file: FailureFile,
    testId: string,
    testFile: string | null,
    context: FailureRunContext | undefined,
    owner: object,
  ) {
    this.file = file;
    this.testId = testId;
    this.context = context;
    this.owner = owner;
    const fallback = context?.testFile;
    this.scope = {
      testFile: testFile ?? (fallback === undefined ? null : normalizeIdentityFile(fallback)),
      ...(context?.describePath === undefined ? {} : { describePath: context.describePath }),
    };
    this.key = JSON.stringify([
      file.path,
      testId,
      this.scope.testFile,
      this.scope.describePath ?? null,
    ]);
  }

  private owns(e: FailureDbEntry): boolean {
    if (e.testId !== this.testId) return false;
    if (e.testFile !== undefined) {
      return (
        e.testFile === this.scope.testFile &&
        (e.describePath ?? null) === (this.scope.describePath ?? null)
      );
    }
    // Legacy entries: the token may name the file; otherwise every property with this name
    // replays the entry, as before.
    const file = legacyFile(e);
    return file === null || file === this.scope.testFile;
  }

  private canRemove(e: FailureDbEntry): boolean {
    return this.owns(e) && !(e.testFile === undefined && this.context?.sharesLegacyScope?.());
  }

  /** A newer runner saved a known describe path which this older runner cannot identify. */
  private unattributable(e: FailureDbEntry): boolean {
    return this.context?.describePathUnavailable === true &&
      this.scope.describePath === undefined && this.scope.testFile !== null &&
      e.testId === this.testId && e.testFile === this.scope.testFile && e.describePath !== undefined;
  }

  load(): FailureDbEntry[] | null {
    const all = this.file.load();
    if (all === null) return null;
    this.warnOnDuplicate();
    this.visible = all.filter((e) => this.owns(e) || this.unattributable(e));
    if (!this.warnedUnattributableScope && this.visible.some((e) => this.unattributable(e))) {
      this.warnedUnattributableScope = true;
      console.warn(
        "tear: this runner cannot identify the describe path of '" + this.testId + "' in " +
        this.scope.testFile + "; saved failures from known describe paths are replayed and retained.",
      );
    }
    return [...this.visible];
  }

  save(entries: readonly FailureDbEntry[]): string | null {
    // Work out the core's delta relative to the snapshot it received. Unchanged entries are
    // no-ops: another worker may have pruned them, so writing the whole snapshot resurrects them.
    const remaining = [...this.visible];
    const updates: FailureDbEntry[] = [];
    for (const e of entries) {
      const key = baseKey(e);
      const index = remaining.findIndex((old) => baseKey(old) === key);
      if (index >= 0) {
        remaining.splice(index, 1);
        continue;
      }
      updates.push({
        ...e,
        testFile: this.scope.testFile,
        ...(this.scope.describePath === undefined
          ? {}
          : { describePath: this.scope.describePath }),
      });
    }
    // A passing replay proves nothing about another indistinguishable registration.
    if (updates.length === 0 && (this.context?.ambiguousScope || remaining.every((e) => !this.canRemove(e)))) {
      return this.file.path;
    }
    const removed: FailureDbEntry[] = [];
    const saved = this.file.update((latest) => {
      if (this.context?.ambiguousScope) {
        for (const e of updates) {
          const duplicate = latest.some((old) =>
            (this.owns(old) || this.unattributable(old)) && old.origin.property === e.origin.property &&
            old.origin.operator === e.origin.operator && old.origin.verdict === e.origin.verdict &&
            old.token === e.token && old.flaky === e.flaky
          );
          if (!duplicate) latest.push(e);
        }
        return latest;
      }
      const observed = [...remaining];
      const kept = latest.filter((e) => {
        if (!this.canRemove(e)) return true;
        const index = observed.findIndex((old) => entryKey(old) === entryKey(e));
        if (index < 0) return true;
        observed.splice(index, 1);
        removed.push(e);
        return false;
      });
      for (const e of updates) {
        // The old runner can replay a known-scoped witness, but cannot claim or replace it.
        // An identical witness already persisted under that path does not need an unscoped copy.
        if (kept.some((old) => this.unattributable(old) && old.origin.property === e.origin.property &&
          old.origin.operator === e.origin.operator && old.origin.verdict === e.origin.verdict &&
          old.token === e.token && old.flaky === e.flaky)) continue;
        // A concurrent new witness for the same scoped origin was not replayed by this run.
        // Keep the simpler tape, as the core does for non-stale origins, or replace if flaky.
        const index = kept.findIndex((old) =>
          old.testFile !== undefined && this.owns(old) &&
          old.origin.property === e.origin.property &&
          old.origin.operator === e.origin.operator &&
          old.origin.verdict === e.origin.verdict
        );
        if (index < 0) kept.push(e);
        else if (e.flaky || simplerToken(e.token, kept[index]!.token)) kept[index] = e;
      }
      return kept;
    });
    if (saved !== null) {
      this.removedLegacy.push(...removed.filter((e) => e.testFile === undefined));
    }
    return saved;
  }

  /** A full pass pruned legacy entries: say which ones, so none disappears silently. */
  finish(passed: boolean): void {
    if (!passed) return;
    for (const e of this.removedLegacy) {
      console.warn(
        "tear: removed legacy saved failure for '" +
          e.testId +
          "' from " +
          String(this.file.path) +
          ": it no longer fails; origin=" + JSON.stringify(e.origin) + "; token=" + e.token,
      );
    }
    this.removedLegacy = [];
  }

  private warnOnDuplicate(): void {
    if (this.checkedDuplicate || this.file.path === null) return;
    this.checkedDuplicate = true;
    const owner = this.context?.owner ?? this.owner;
    const first = seen.get(this.key);
    if (this.context?.ambiguousScope) {
      // Registration metadata detects ambiguity before the first execution, not only after
      // seeing a different owner at runtime.
      if (first === owner) return;
      if (first === undefined) seen.set(this.key, owner);
      console.warn(
        "tear: duplicate property '" + this.testId + "' in " + String(this.scope.testFile) +
        "; this runner cannot distinguish the registrations. Saved failures are retained until you rename a property or use a distinct testId.",
      );
      return;
    }
    if (first === undefined) {
      seen.set(this.key, owner);
      return;
    }
    if (first === owner) return;
    const location =
      (this.scope.testFile === null ? "standalone run" : this.scope.testFile) +
      (this.scope.describePath === undefined ? "" : " > " + this.scope.describePath);
    console.warn(
      "tear: duplicate property '" +
        this.testId +
        "' in " +
        location +
        "; these properties share saved failures. Rename one of them or use a distinct testId.",
    );
  }
}

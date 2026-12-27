import { decodeToken } from "../core/token.ts";
import { type FailureDbEntry } from "../core/run.ts";
import { type FailureFile } from "./failure-db.ts";
import { normalizeIdentityFile } from "./identity.ts";

/** Context an adapter supplies for the saved-failure database. */
export interface FailureRunContext {
  readonly owner: object;
  /** Fallback file for adapters that don't put the file in replay tokens (node:test). */
  readonly testFile?: string;
  readonly describePath?: string;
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
  private hidden: FailureDbEntry[] = [];
  private visible: FailureDbEntry[] = [];
  private checkedDuplicate = false;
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

  load(): FailureDbEntry[] | null {
    const all = this.file.load();
    if (all === null) return null;
    this.warnOnDuplicate();
    this.hidden = [];
    this.visible = [];
    for (const e of all) {
      if (this.owns(e)) this.visible.push(e);
      else this.hidden.push(e);
    }
    return [...this.visible];
  }

  save(entries: readonly FailureDbEntry[]): string | null {
    const remaining = [...this.visible];
    const mine = entries.map((e): FailureDbEntry => {
      const key = baseKey(e);
      const index = remaining.findIndex((old) => baseKey(old) === key);
      if (index >= 0) {
        const old = remaining.splice(index, 1)[0]!;
        return old;
      }
      return {
        ...e,
        testFile: this.scope.testFile,
        ...(this.scope.describePath === undefined
          ? {}
          : { describePath: this.scope.describePath }),
      };
    });
    const saved = this.file.save([...this.hidden, ...mine]);
    if (saved !== null) {
      this.removedLegacy.push(...remaining.filter((e) => e.testFile === undefined));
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
          ": it no longer fails",
      );
    }
    this.removedLegacy = [];
  }

  private warnOnDuplicate(): void {
    if (this.checkedDuplicate || this.file.path === null) return;
    this.checkedDuplicate = true;
    const owner = this.context?.owner ?? this.owner;
    const first = seen.get(this.key);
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

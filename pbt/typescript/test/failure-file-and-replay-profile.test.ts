import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, spyOn, test } from "bun:test";
import { encodeToken } from "../src/core/token.ts";
import { ChoiceAtom } from "../src/engine/atom.ts";
import { type FailureDbEntry } from "../src/engine/failure-db.ts";
import { PlainTape } from "../src/engine/tape.ts";
import { FailureFile, PropertyFailureError, gen, property, resolveFailureDir } from "../src/index.ts";

const entry: FailureDbEntry = {
  v: 1,
  testId: "resilient",
  origin: { property: "default", operator: "assertion", verdict: "assertionFailed" },
  token: encodeToken(1n, new PlainTape([new ChoiceAtom(5n, 100n, 0n)])),
  flaky: false,
  recordedAt: "2026-01-01T00:00:00.000Z",
};

/** §8.1.3 order: origin's property, operator and verdict, then test id, as UTF-8 bytes. */
function compareOrigin(a: FailureDbEntry, b: FailureDbEntry): number {
  return (
    text(a.origin.property, b.origin.property) ||
    text(a.origin.operator, b.origin.operator) ||
    text(a.origin.verdict, b.origin.verdict) ||
    text(a.testId, b.testId)
  );
}

/** UTF-8 byte order (Unicode scalar order), matching tear-pbt-core, not UTF-16 code units. */
function text(x: string, y: string): number {
  if (x === y) return 0;
  const xi = x[Symbol.iterator]();
  const yi = y[Symbol.iterator]();
  for (;;) {
    const a = xi.next();
    const b = yi.next();
    if (a.done) return b.done ? 0 : -1;
    if (b.done) return 1;
    const ac = a.value.codePointAt(0)!;
    const bc = b.value.codePointAt(0)!;
    if (ac !== bc) return ac < bc ? -1 : 1;
  }
}

const byTestId = (a: FailureDbEntry, b: FailureDbEntry): number => text(a.testId, b.testId);

/**
 * Guard for the D32 ordering rule: sanitize_test_id maps distinct ids onto one file, so entries
 * that share an origin must be written in test-id order (§8.1.3). Before the fix the file was
 * sorted by origin alone and kept whatever order the entries arrived in.
 */
function checkSharedFileOrder(): void {
  const ids = gen.constantFrom("b", "a", "c", "aa", "B");
  const sharedEntry = gen.record({
    v: gen.constant(1 as const),
    testId: ids,
    origin: gen.constant({
      property: "p",
      operator: "o",
      verdict: "assertionFailed",
    } as const),
    token: gen.constant("tpbt1_shared"),
    flaky: gen.bool(),
    recordedAt: gen.constant(""),
  });
  property(gen.array(sharedEntry, { minLength: 1, maxLength: 6 }), (entries) => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-shared-order-"));
    try {
      const file = new FailureFile("shared-order", dir);
      expect(file.save(entries)).toBe(file.path!);
      const loaded = file.load()!;
      const expected = [...entries].sort(byTestId);
      expect(loaded.map((e) => e.testId)).toEqual(expected.map((e) => e.testId));
      for (let i = 1; i < loaded.length; i++) {
        expect(compareOrigin(loaded[i - 1]!, loaded[i]!) <= 0).toBe(true);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }).check({ seed: 5n, maxRuns: 20, failureDir: "none" });
}

describe("FailureFile degrades like the Rust and Swift stores", () => {
  test("load skips lines that aren't whole entries", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-db-resilience-"));
    try {
      const file = new FailureFile("resilient", dir);
      const partial = { ...entry, recordedAt: undefined };
      const badOrigin = { ...entry, origin: { property: 1, operator: "assertion", verdict: "x" } };
      writeFileSync(
        file.path!,
        ["<<<<<<< HEAD", JSON.stringify(entry), '{"v":1,"testId":"resilient","tok', JSON.stringify(partial), JSON.stringify(badOrigin), "null", ">>>>>>> other", ""].join("\n"),
      );
      expect(file.load()).toEqual([entry]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("load warns for a file it can't read, but not for a missing one", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-db-resilience-"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(new FailureFile("absent", dir).load()).toEqual([]);
      expect(warn).not.toHaveBeenCalled();

      const file = new FailureFile("unreadable", dir);
      mkdirSync(file.path!); // A directory where the file should be (EISDIR).
      expect(file.load()).toEqual([]);
      expect(warn.mock.calls).toHaveLength(1);
      expect(String(warn.mock.calls[0]![0])).toContain(file.path!);
      expect(String(warn.mock.calls[0]![0])).toContain("could not read saved failures");
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("save returns null and warns when the directory can't be written", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-db-resilience-"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      // A file where the directory should be: mkdir fails as on a read-only file system.
      const blocked = join(dir, "blocked");
      writeFileSync(blocked, "");
      const file = new FailureFile("resilient", join(blocked, "failures"));
      expect(file.save([entry])).toBeNull();
      expect(warn.mock.calls).toHaveLength(1);
      expect(String(warn.mock.calls[0]![0])).toContain(file.path!);
      expect(String(warn.mock.calls[0]![0])).toContain("could not save failures");
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("an unwritable failure directory still reports the property failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-db-resilience-"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const blocked = join(dir, "blocked");
      writeFileSync(blocked, "");
      let caught: unknown;
      try {
        property(gen.int({ min: 0, max: 100 }), (x) => {
          if (x >= 10) throw new Error("too big");
        }).check({ testId: "resilient", seed: 3n, failureDir: join(blocked, "failures") });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(PropertyFailureError);
      expect((caught as PropertyFailureError).minimalArgs).toEqual([10]);
      expect(readFileSync(blocked, "utf8")).toBe("");
      expect(warn.mock.calls.length).toBeGreaterThanOrEqual(2); // the failed read and write both warn
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("FailureFile removes and orders what it writes", () => {
  test("save([]) removes the file, and warns and returns null when it can't", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-db-resilience-"));
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      const file = new FailureFile("removed", dir);
      expect(file.save([entry])).toBe(file.path);
      expect(existsSync(file.path!)).toBe(true);
      expect(file.save([])).toBe(file.path);
      expect(existsSync(file.path!)).toBe(false);
      expect(warn).not.toHaveBeenCalled();

      // A directory where the file should be: unlink fails with EISDIR, not ENOENT.
      const undeletable = new FailureFile("undeletable", dir);
      mkdirSync(undeletable.path!);
      expect(undeletable.save([])).toBeNull();
      expect(warn.mock.calls).toHaveLength(1);
      expect(String(warn.mock.calls[0]![0])).toContain(undeletable.path!);
      expect(String(warn.mock.calls[0]![0])).toContain("could not remove saved failures");
    } finally {
      warn.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("save writes entries sorted by origin (§8.1.3)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-db-resilience-"));
    try {
      const file = new FailureFile("sorted", dir);
      const withOrigin = (
        property: string,
        operator: string,
        verdict: FailureDbEntry["origin"]["verdict"],
        seed: bigint,
      ): FailureDbEntry => ({
        ...entry,
        testId: "sorted",
        origin: { property, operator, verdict },
        token: encodeToken(seed, new PlainTape([new ChoiceAtom(1n, 10n, 0n)])),
      });
      const aFirstDefect = withOrigin("a", "first", "defect", 1n);
      const aFirstAssertion = withOrigin("a", "first", "assertionFailed", 2n);
      const aSecond = withOrigin("a", "second", "defect", 3n);
      const bSecond = withOrigin("b", "second", "assertionFailed", 4n);

      expect(file.save([bSecond, aSecond, aFirstDefect, aFirstAssertion])).toBe(file.path);
      const written = readFileSync(file.path!, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as FailureDbEntry);
      expect(written.map((e) => [e.origin.property, e.origin.operator, e.origin.verdict])).toEqual([
        ["a", "first", "assertionFailed"],
        ["a", "first", "defect"],
        ["a", "second", "defect"],
        ["b", "second", "assertionFailed"],
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("save orders non-ASCII test ids by UTF-8 bytes, not UTF-16 code units (§8.1.3)", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-db-unicode-"));
    try {
      const file = new FailureFile("unicode-order", dir);
      const withId = (testId: string): FailureDbEntry => ({
        ...entry,
        testId,
        origin: { property: "default", operator: "assertion", verdict: "assertionFailed" },
      });
      // U+E000 (UTF-8 EE 80 80) sorts before U+10000 (F0 90 80 80) by scalar, but its UTF-16
      // code unit 0xE000 sorts after the astral character's leading surrogate 0xD800.
      const astral = "\u{10000}";
      const bmp = "\u{E000}";
      // NFC "é" (C3 A9) sorts after its NFD spelling "e" + U+0301 (65 CC 81).
      const composed = "\u{00E9}";
      const decomposed = "e\u{0301}";

      expect(file.save([withId(astral), withId(bmp), withId(composed), withId(decomposed)])).toBe(file.path);
      const written = readFileSync(file.path!, "utf8")
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line) as FailureDbEntry);
      expect(written.map((e) => e.testId)).toEqual([decomposed, composed, bmp, astral]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the saved failure order is a total order on origin", () => {
  test("save writes any list in §8.1.3 UTF-8 byte order and load round-trips the same entries", () => {
    const originText = gen.string({ maxLength: 6, charset: "unicode" });
    const entryGen = gen.record({
      v: gen.constant(1 as const),
      testId: gen.string({ maxLength: 6, charset: "alphanumeric" }),
      origin: gen.record({
        property: originText,
        operator: originText,
        verdict: gen.constantFrom("assertionFailed", "defect"),
      }),
      token: gen.string({ maxLength: 12, charset: "ascii_printable" }),
      flaky: gen.bool(),
      recordedAt: gen.string({ maxLength: 8, charset: "ascii_printable" }),
    });
    property(gen.array(entryGen, { minLength: 0, maxLength: 8 }), (entries) => {
      const dir = mkdtempSync(join(tmpdir(), "tear-pbt-order-"));
      try {
        const file = new FailureFile("order-property", dir);
        expect(file.save(entries)).toBe(file.path!);
        if (entries.length === 0) {
          expect(existsSync(file.path!)).toBe(false);
          expect(file.load()).toEqual([]);
          return;
        }

        const loaded = file.load()!;
        const expected = [...entries].sort(compareOrigin);
        expect(loaded).toEqual(expected);
        for (let i = 1; i < loaded.length; i++) {
          expect(compareOrigin(loaded[i - 1]!, loaded[i]!) <= 0).toBe(true);
        }
        // Save and load preserve the same entries, whatever order they arrived in.
        const canonical = (list: readonly FailureDbEntry[]): string[] =>
          list.map((e) => JSON.stringify(e)).sort();
        expect(canonical(loaded)).toEqual(canonical(entries));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }).check({ seed: 77n, maxRuns: 30, failureDir: "none" });
  });
});

describe("a shared failure file keeps every test id (§8.1.3)", () => {
  test("save orders entries by origin, then test id", () => {
    checkSharedFileOrder();
  });
});

describe('failureDir "none" makes a run hermetic', () => {
  test("a failing property saves nothing and reports no saved path", () => {
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      let error: unknown;
      try {
        property(gen.int({ min: 0, max: 3 }), () => {
          throw new Error("boom");
        }).check({ seed: 9n, maxRuns: 3, maxShrinkTrials: 5, failureDir: "none", env: {} });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(PropertyFailureError);
      const failure = error as PropertyFailureError;
      // The report still has the failure and its token; only the disk write is gone.
      expect(failure.token).not.toBeNull();
      expect(failure.details.savedPath ?? null).toBeNull();
      expect(failure.message).not.toContain("Saved to");
      expect(warn).not.toHaveBeenCalled();

      // "none" resolves to no directory, and a FailureFile with none never opens a path.
      expect(resolveFailureDir("none")).toBeNull();
      const file = new FailureFile("hermetic", null);
      expect(file.path).toBeNull();
      expect(file.save([entry])).toBeNull();
      expect(warn).not.toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("resolveFailureDir trims and ignores blank values (§8.1.2)", () => {
  test("a blank env value falls through to the override", () => {
    expect(resolveFailureDir("/tmp/override", "")).toBe(resolve("/tmp/override"));
    expect(resolveFailureDir(" /tmp/override ", "   ")).toBe(resolve("/tmp/override"));
    expect(resolveFailureDir("none", "")).toBeNull();
    expect(resolveFailureDir("/tmp/override", " none ")).toBeNull();
    expect(resolveFailureDir("none", "/tmp/envdir")).toBe(resolve("/tmp/envdir"));
  });
});

describe("the replay profile needs a token (§5.1)", () => {
  test("profile 'replay' without PBT_REPLAY is a usage error, not an exploration", () => {
    let calls = 0;
    const run = (env: Record<string, string>, profile?: string) =>
      property(gen.int({ min: 0, max: 100 }), () => {
        calls += 1;
      }).check({ testId: "replay-needs-token", seed: 1n, failureDir: "none", env, ...(profile ? { profile } : {}) });
    expect(() => run({}, "replay")).toThrow("profile 'replay' requires PBT_REPLAY");
    expect(() => run({ PBT_PROFILE: "replay" })).toThrow("profile 'replay' requires PBT_REPLAY");
    expect(calls).toBe(0);
  });
});

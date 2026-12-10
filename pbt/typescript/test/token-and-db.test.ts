import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { TokenDecodeError, decodeToken, encodeToken } from "../src/core/token.ts";
import { ChoiceAtom, SpanKind } from "../src/engine/atom.ts";
import { FailureFile, type FailureDbEntry, sanitizeTestId } from "../src/engine/failure-db.ts";
import { PlainTape } from "../src/engine/tape.ts";
import { gen, property } from "../src/index.ts";

describe("tpbt1_ replay tokens", () => {
  test("round-trips plain tapes and strictly rejects malformed tokens", () => {
    const tape = new PlainTape(
      [new ChoiceAtom(17n, 62n, 0n), new ChoiceAtom(0n, 2n, 0n)],
      [{ kind: SpanKind.Arg, start: 0, end: 2 }],
    );
    const tok = encodeToken(42n, tape);
    expect(tok.startsWith("tpbt1_")).toBe(true);

    const decoded = decodeToken(tok);
    expect(decoded.seed).toBe(42n);
    expect(decoded.tape.toJSON()).toEqual(tape.toJSON());
    expect(encodeToken(decoded.seed, decoded.tape)).toBe(tok);

    expect(() => decodeToken("wrong_prefix")).toThrow(TokenDecodeError);
    expect(() => decodeToken(tok + "=")).toThrow(TokenDecodeError);
    // Flip last character -> CRC mismatch or trailing bit violation
    const flipped = tok.slice(0, -1) + (tok.endsWith("A") ? "B" : "A");
    expect(() => decodeToken(flipped)).toThrow(TokenDecodeError);
  });

  test("says a cut-off token is probably truncated", () => {
    const atoms = Array.from({ length: 20 }, (_, i) => new ChoiceAtom(BigInt(i), 100n, 0n));
    const tok = encodeToken(7n, new PlainTape(atoms, []));
    const cut = tok.slice(0, -8);
    expect(() => decodeToken(cut)).toThrow(
      "CRC-32C checksum mismatch: the token is probably truncated or corrupted (" +
        String(cut.length - 6) +
        " characters after tpbt1_",
    );
    expect(() => decodeToken(tok.slice(0, 6 + 13))).toThrow("probably truncated");
    expect(() => decodeToken(tok.slice(0, 6 + 8))).toThrow("probably truncated");
  });
});

describe("FailureDatabase & sanitizeTestId", () => {
  test("sanitizes special characters and truncates >100-byte IDs with CRC-32C suffix", () => {
    expect(sanitizeTestId("SQL prefix: bound / check!")).toBe("SQL_prefix_bound_check.jsonl");
    expect(sanitizeTestId("___...")).toMatch(/^test-[0-9a-f]{8}\.jsonl$/);
    expect(sanitizeTestId("🎉")).not.toBe(sanitizeTestId("🚀"));

    const longId = "suite/" + "a".repeat(130);
    const sanitized = sanitizeTestId(longId);
    expect(sanitized.endsWith(".jsonl")).toBe(true);
    const stem = sanitized.slice(0, -".jsonl".length);
    expect(stem.length).toBe(84 + 1 + 8);
  });

  test("reads and writes the failure file the core decides on", () => {
    const tmpDir = mkdtempSync("/tmp/opencode/tear-pbt-db-test-");
    try {
      const file = new FailureFile("math-suite", tmpDir);
      expect(file.load()).toEqual([]);
      const entry: FailureDbEntry = {
        v: 1,
        testId: "math-suite",
        origin: { property: "P_A", operator: "assertion", verdict: "assertionFailed" },
        token: encodeToken(1n, new PlainTape([new ChoiceAtom(5n, 100n, 0n)])),
        flaky: false,
        recordedAt: "2026-01-01T00:00:00.000Z",
      };
      expect(file.save([entry])).toBe(file.path);
      expect(readFileSync(file.path!, "utf8")).toBe(JSON.stringify(entry) + "\n");
      expect(file.load()).toEqual([entry]);
      file.save([]);
      expect(existsSync(file.path!)).toBe(false);
      expect(new FailureFile("math-suite", null).load()).toBeNull();
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("keeps the simplest witness per origin and prunes it once fixed", () => {
    const tmpDir = mkdtempSync("/tmp/opencode/tear-pbt-db-test-");
    try {
      const file = new FailureFile("db-lifecycle", tmpDir);
      const run = (bound: number, seed: bigint): unknown =>
        property(gen.int({ min: 0, max: 1000 }), (x) => {
          if (x >= bound) throw new Error("x=" + String(x));
        }).check({ testId: "db-lifecycle", seed, failureDir: tmpDir });
      expect(() => run(42, 7n)).toThrow("x=42");
      expect(file.load()!.map((e) => decodeToken(e.token).tape.atoms[0]!.value)).toEqual([42n]);
      // The saved 42 replays first and fails again; the run shrinks it and keeps 30.
      expect(() => run(30, 99n)).toThrow("x=30");
      expect(file.load()!.map((e) => decodeToken(e.token).tape.atoms[0]!.value)).toEqual([30n]);
      // Fixed: the saved case passes, the run passes, and the file goes.
      run(2000, 1n);
      expect(existsSync(file.path!)).toBe(false);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

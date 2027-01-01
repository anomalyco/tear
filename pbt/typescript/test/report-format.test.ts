import { describe, expect, test } from "bun:test";
import {
  DEFAULT_MAX_VALUE_CHARS,
  PropertyFailureError,
  UsageError,
  formatFailureReport,
  formatValue,
  gen,
  parseMaxValueChars,
  property,
  sample,
  truncateValueText,
} from "../src/index.ts";
import { formatEnvCommand, formatFailureReportForPlatform } from "../src/engine/report.ts";

const failure = (run: () => void): PropertyFailureError => {
  try {
    run();
  } catch (err) {
    if (err instanceof PropertyFailureError) return err;
    throw err;
  }
  throw new Error("expected the property to fail");
};

describe("counterexample printing (§12.2)", () => {
  test("prints nested values at full depth", () => {
    const deep = { a: [{ b: [{ c: [{ d: [["leaf"]] }] }] }] };
    expect(formatValue(deep)).toBe('{ a: [{ b: [{ c: [{ d: [["leaf"]] }] }] }] }');
    expect(formatValue(deep)).not.toContain("[Object]");
  });

  test("prints cycles as [Circular] instead of recursing forever", () => {
    const node: { name: string; self?: unknown } = { name: "n" };
    node.self = node;
    expect(formatValue(node)).toBe('{ name: "n", self: [Circular] }');
    const shared = { x: 1 };
    expect(formatValue([shared, shared])).toBe("[{ x: 1 }, { x: 1 }]");
  });

  test("truncates long values with a count of what was cut", () => {
    expect(truncateValueText("abcdef", 4)).toBe("abcd… (2 more characters)");
    expect(truncateValueText("abcde", 4)).toBe("abcd… (1 more character)");
    expect(truncateValueText("abcd", 4)).toBe("abcd");
    expect(truncateValueText("abcdef", 0)).toBe("abcdef");
    expect(truncateValueText("😀😀😀", 2)).toBe("😀😀… (1 more character)");
  });

  test("parses PBT_MAX_VALUE_CHARS", () => {
    expect(parseMaxValueChars(undefined)).toBeUndefined();
    expect(parseMaxValueChars("  ")).toBeUndefined();
    expect(parseMaxValueChars(" 250 ")).toBe(250);
    expect(parseMaxValueChars("0")).toBe(0);
    expect(() => parseMaxValueChars("-1")).toThrow("PBT_MAX_VALUE_CHARS");
    expect(() => parseMaxValueChars("1e3")).toThrow("PBT_MAX_VALUE_CHARS");
  });

  test("rejects invalid maxValueChars options like PBT_MAX_VALUE_CHARS", () => {
    let ran = 0;
    const prop = property(gen.bool(), () => {
      ran += 1;
    });
    const badValues: unknown[] = [1.5, Number.NaN, -1, Number.POSITIVE_INFINITY, "3"];
    for (const bad of badValues) {
      expect(() =>
        prop.check({
          seed: 1n,
          maxRuns: 1,
          failureDir: "none",
          env: {},
          maxValueChars: bad as number,
        }),
      ).toThrow(RangeError);
    }
    expect(ran).toBe(0);
    expect(prop.check({ seed: 1n, maxRuns: 1, failureDir: "none", env: {}, maxValueChars: 0 }).runs).toBe(1);
    expect(prop.check({ seed: 1n, maxRuns: 1, failureDir: "none", env: {}, maxValueChars: 5 }).runs).toBe(1);
  });

  test("PBT_MAX_VALUE_CHARS comes from the run's env, never process.env", () => {
    const previous = process.env.PBT_MAX_VALUE_CHARS;
    try {
      process.env.PBT_MAX_VALUE_CHARS = "2";
      const value = "a".repeat(20);
      const prop = property(gen.constant(value), () => {
        throw new Error("boom");
      });
      const isolated = failure(() =>
        prop.check({ seed: 1n, maxRuns: 1, failureDir: "none", env: {} }),
      );
      expect(isolated.message).toContain(JSON.stringify(value));
      expect(isolated.message).not.toContain("more character");

      const fromEnv = failure(() =>
        prop.check({
          seed: 1n,
          maxRuns: 1,
          failureDir: "none",
          env: { PBT_MAX_VALUE_CHARS: "2" },
        }),
      );
      expect(fromEnv.message).toContain('"a… (20 more characters)');

      const fromOption = failure(() =>
        prop.check({
          seed: 1n,
          maxRuns: 1,
          failureDir: "none",
          env: {},
          maxValueChars: 2,
        }),
      );
      expect(fromOption.message).toContain('"a… (20 more characters)');
    } finally {
      if (previous === undefined) delete process.env.PBT_MAX_VALUE_CHARS;
      else process.env.PBT_MAX_VALUE_CHARS = previous;
    }
  });

  test("prints Dates, URLs, RegExps and Errors as readable values", () => {
    expect(formatValue(new Date("2020-01-01T00:00:00.000Z"))).toBe("2020-01-01T00:00:00.000Z");
    expect(formatValue(new Date(NaN))).toBe("Invalid Date");
    expect(formatValue(new URL("https://example.com/a?b=c"))).toBe('URL("https://example.com/a?b=c")');
    expect(formatValue(new RegExp("a/b", "gi"))).toBe("/a\\/b/gi");
    expect(formatValue(new TypeError("boom"))).toBe("TypeError: boom");
  });

  test("prints every TypedArray and DataView", () => {
    expect(formatValue(new Int32Array([1, -2]))).toBe("Int32Array [1, -2]");
    expect(formatValue(new Float64Array([1.5, -0, NaN]))).toBe("Float64Array [1.5, -0.0, NaN]");
    expect(formatValue(new BigInt64Array([1n, -2n]))).toBe("BigInt64Array [1n, -2n]");
    expect(formatValue(new Uint8ClampedArray([0, 255]))).toBe("Uint8ClampedArray [0, 255]");
    expect(formatValue(new DataView(Uint8Array.from([0, 255]).buffer))).toBe("DataView [0x00, 0xff]");
  });

  test("the failure report shows Dates and URLs instead of {}", () => {
    const prop = property(
      gen.constant(new Date("2020-01-01T00:00:00.000Z")),
      gen.constant(new URL("https://example.com/a")),
      () => {
        throw new Error("always fails");
      },
    );
    const err = failure(() => prop.check({ seed: 1n, failureDir: "none" }));
    expect(err.message).toContain("2020-01-01T00:00:00.000Z");
    expect(err.message).toContain('URL("https://example.com/a")');
    expect(err.message).not.toContain("{}");
  });

  test("the failure report shows nested data and honours maxValueChars", () => {
    const nested = gen.record({ hunks: gen.array(gen.record({ ops: gen.array(gen.tuple(gen.constant("+"), gen.string({ minLength: 1, maxLength: 3 })), { minLength: 1, maxLength: 2 }) }), { minLength: 1, maxLength: 2 }) });
    const prop = property(nested, () => {
      throw new Error("always fails");
    });
    const full = failure(() => prop.check({ seed: 3n, failureDir: "none" }));
    expect(full.message).toContain('{ hunks: [{ ops: [["+", "a"]] }] }');
    expect(full.message).not.toContain("[Object]");
    const cut = failure(() => prop.check({ seed: 3n, failureDir: "none", maxValueChars: 10 }));
    expect(cut.message).toContain("{ hunks: [… (24 more characters)");
    expect(DEFAULT_MAX_VALUE_CHARS).toBe(10_000);
  });
});

describe("thrown values without a string message", () => {
  const checkFails = (thrown: unknown): PropertyFailureError => {
    const prop = property(gen.constant(7), () => {
      throw thrown;
    });
    const err = failure(() => prop.check({ seed: 123n, maxRuns: 1, failureDir: "none", env: {} }));
    expect(err.message).toContain("Minimal counterexample:\n    7\n");
    expect(err.message).toContain(
      process.platform === "win32" ? "$env:PBT_REPLAY='tpbt2_" : "PBT_REPLAY=tpbt2_",
    );
    return err;
  };

  test("a null-prototype object still reports the failure", () => {
    const err = checkFails(Object.assign(Object.create(null), { code: 1 }));
    expect(err.message).toContain("Error:   { code: 1 }");
  });

  test("an Error with an undefined message still reports the failure", () => {
    const err = checkFails(Object.assign(new Error("x"), { message: undefined }));
    expect(err.message).toContain("Error:   Error\n");
  });

  test("a value that can't be printed still reports the failure", () => {
    const err = checkFails(Object.assign(new Error("x"), { message: Symbol("m") }));
    expect(err.message).toContain("Error:   [unprintable]");
  });

  const trap = (): never => {
    throw new Error("trap");
  };
  const caught = (run: () => unknown): unknown => {
    try {
      run();
    } catch (error) {
      return error;
    }
    throw new Error("expected an error");
  };
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  test.each([
    ["a proxy whose getPrototypeOf trap throws", new Proxy({}, { getPrototypeOf: trap })],
    ["a proxied Error whose getPrototypeOf trap throws", new Proxy(new Error("x"), { getPrototypeOf: trap })],
    ["a proxy whose has trap throws", new Proxy({}, { has: trap })],
    ["a revoked proxy", revoked.proxy],
    ["an object whose failureOrigin getter throws", Object.defineProperty({}, "failureOrigin", { get: trap })],
  ])("%s still reports the failure", async (_name, thrown) => {
    const opts = { seed: 123n, maxRuns: 1, failureDir: "none", env: {} } as const;
    const sync = checkFails(thrown);

    const prop = property(gen.constant(7), async () => {
      throw thrown;
    });
    const err = await prop.check(opts).then(
      () => null,
      (error: unknown) => error as PropertyFailureError,
    );
    expect(err).toBeInstanceOf(PropertyFailureError);
    expect(err!.minimalArgs).toEqual([7]);
    expect(err!.message).toContain("Minimal counterexample:\n    7\n");
    expect(err!.token).toBe(sync.token);

    const broken = gen.constant(7).map((): number => {
      throw thrown;
    });
    const generatorError = caught(() => property(broken, () => {}).check(opts)) as Error;
    expect(generatorError.message).toStartWith("Generator threw: ");
    expect(generatorError.message).toContain(
      process.platform === "win32" ? "$env:PBT_SEED='123';" : "PBT_SEED=123 ",
    );
    expect(caught(() => sample(broken, { seed: 1, count: 1 })) === thrown).toBe(true);
  });

  test("a value that can't be inspected is left out as the cause, any other is kept", () => {
    const callable = Proxy.revocable(() => {}, {});
    callable.revoke();
    for (const thrown of [
      revoked.proxy,
      callable.proxy,
      new Proxy(() => {}, { getPrototypeOf: trap }),
      new Error("outer", { cause: revoked.proxy }),
      new AggregateError([new Error("inner"), revoked.proxy]),
      new AggregateError([new Error("inner", { cause: revoked.proxy })]),
      Object.defineProperty(new Error("outer"), "errors", { get: trap }),
    ]) {
      expect("cause" in checkFails(thrown)).toBe(false);
    }

    const circular = new AggregateError([], "circular");
    circular.errors.push(circular);
    circular.cause = circular;
    for (const thrown of [
      circular,
      new Error("outer", { cause: new Error("inner") }),
      new AggregateError([new Error("inner"), "text"]),
      () => {},
      "text",
      { code: 1, errors: 2 },
    ]) {
      expect(checkFails(thrown).cause).toBe(thrown);
    }
  });

  test("a UsageError whose message can't be read still ends the run", () => {
    const thrown = new Proxy(new UsageError("x"), {
      get: (target, key) => (key === "message" ? trap() : Reflect.get(target, key)),
    });
    const prop = property(gen.constant(7), () => {
      throw thrown;
    });
    expect(caught(() => prop.check({ seed: 123n, failureDir: "none", env: {} })) === thrown).toBe(true);
  });
});

describe("platform-specific replay command formatting", () => {
  const baseDetails = {
    testName: "it's failing",
    propertyId: "default",
    propertyTitle: "it's failing",
    verdictLabel: "AssertionFailed",
    seed: 42n,
  };

  test("formatFailureReport uses POSIX syntax on linux/darwin and PowerShell syntax on win32", () => {
    const tokenReportLinux = formatFailureReportForPlatform(
      { ...baseDetails, token: "tpbt2_abc-123", testCommand: "bun test './a.test.ts' -t='it'\\''s$'" },
      "linux",
    );
    const tokenReportDarwin = formatFailureReportForPlatform(
      { ...baseDetails, token: "tpbt2_abc-123", testCommand: "bun test './a.test.ts' -t='it'\\''s$'" },
      "darwin",
    );
    const tokenReportWin = formatFailureReportForPlatform(
      { ...baseDetails, token: "tpbt2_abc-123", testCommand: "bun test './a.test.ts' -t='it''s$'" },
      "win32",
    );

    expect(tokenReportLinux).toContain(
      "  Replay natively:  PBT_REPLAY=tpbt2_abc-123 bun test './a.test.ts' -t='it'\\''s$'",
    );
    expect(tokenReportDarwin).toBe(tokenReportLinux);
    expect(tokenReportWin).toContain(
      "  Replay natively:  $env:PBT_REPLAY='tpbt2_abc-123'; bun test './a.test.ts' -t='it''s$'",
    );

    // Non-standard token strings stay verbatim on POSIX and are PowerShell-quoted on win32.
    const rawTokenDetails = { ...baseDetails, token: "raw token", testCommand: "bun test" };
    expect(formatFailureReportForPlatform(rawTokenDetails, "linux")).toContain(
      "  Replay natively:  PBT_REPLAY=raw token bun test",
    );
    expect(formatFailureReportForPlatform(rawTokenDetails, "win32")).toContain(
      "  Replay natively:  $env:PBT_REPLAY='raw token'; bun test",
    );

    const seedReportLinux = formatFailureReportForPlatform(
      { ...baseDetails, token: null, testCommand: "bun test" },
      "linux",
    );
    const seedReportWin = formatFailureReportForPlatform(
      { ...baseDetails, token: null, testCommand: "bun test" },
      "win32",
    );

    expect(seedReportLinux).toContain("  Replay seed:      PBT_SEED=42 bun test");
    expect(seedReportWin).toContain("  Replay seed:      $env:PBT_SEED='42'; bun test");

    // Public formatFailureReport keeps its 1-argument signature so Array.prototype.map works.
    const mapped = [
      { ...baseDetails, token: "tpbt2_abc-123", testCommand: "bun test" },
      { ...baseDetails, token: null, testCommand: "bun test" },
    ].map(formatFailureReport);
    expect(mapped[0]).toContain(
      process.platform === "win32"
        ? "  Replay natively:  $env:PBT_REPLAY='tpbt2_abc-123'; bun test"
        : "  Replay natively:  PBT_REPLAY=tpbt2_abc-123 bun test",
    );
    expect(mapped[1]).toContain(
      process.platform === "win32"
        ? "  Replay seed:      $env:PBT_SEED='42'; bun test"
        : "  Replay seed:      PBT_SEED=42 bun test",
    );
  });

  test("formatEnvCommand quotes spaces and single quotes for both POSIX and PowerShell", () => {
    expect(formatEnvCommand("PBT_REPLAY", "tpbt2_tok", "bun test", "linux")).toBe(
      "PBT_REPLAY=tpbt2_tok bun test",
    );
    expect(formatEnvCommand("PBT_REPLAY", "tpbt2_tok", "bun test", "win32")).toBe(
      "$env:PBT_REPLAY='tpbt2_tok'; bun test",
    );
    expect(
      formatEnvCommand(
        "NODE_OPTIONS",
        "--experimental-vm-modules --title=it's",
        "npx jest",
        "linux",
      ),
    ).toBe("NODE_OPTIONS='--experimental-vm-modules --title=it'\\''s' npx jest");
    expect(
      formatEnvCommand(
        "NODE_OPTIONS",
        "--experimental-vm-modules --title=it's",
        "npx jest",
        "win32",
      ),
    ).toBe("$env:NODE_OPTIONS='--experimental-vm-modules --title=it''s'; npx jest");
  });
});

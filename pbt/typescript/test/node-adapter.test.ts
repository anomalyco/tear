import { describe, expect, test } from "bun:test";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  type HostTestFn,
  PropertyFailureError,
  createPropTest,
  gen,
  property,
} from "@tear/pbt";
import {
  createNodePropTest,
  nodeLoadingFlags,
  type NodeTestFn,
  type NodeTestOptions,
} from "@tear/pbt/node";
import {
  nodeLoadingFlagsForPlatform,
  nodeReplayCommandForPlatform,
} from "../src/adapters/node/replay.ts";
import { replayCommandPath } from "../src/adapters/shared.ts";

type Registration = {
  readonly name: string;
  readonly fn: () => Promise<void>;
  readonly options?: NodeTestOptions;
};

type HostRegistration = { readonly name: string; readonly fn: () => Promise<void>; readonly timeout?: number };

function captureHost(): {
  readonly host: HostTestFn;
  readonly registered: HostRegistration[];
} {
  const registered: HostRegistration[] = [];
  const host = Object.assign(
    (name: string, fn: () => Promise<void>, timeout?: number) => {
      registered.push({ name, fn, timeout });
    },
    {
      skip: () => {},
      only: () => {},
      todo: () => {},
    },
  );
  return { host, registered };
}

/** A `node:test`-shaped mock: `test(name, options?, fn?)`, plus skip, only and todo. */
function captureNodeTest(): {
  readonly test: NodeTestFn;
  readonly registered: Registration[];
  readonly skipped: Registration[];
  readonly only: Registration[];
  readonly todo: string[];
} {
  const registered: Registration[] = [];
  const skipped: Registration[] = [];
  const only: Registration[] = [];
  const todo: string[] = [];
  const registrar =
    (bucket: Registration[]) =>
    (name: string, optionsOrFn?: NodeTestOptions | (() => Promise<void>), fn?: () => Promise<void>): void => {
      if (typeof optionsOrFn === "function") bucket.push({ name, fn: optionsOrFn });
      else bucket.push({ name, options: optionsOrFn, fn: fn! });
    };
  const testFn = Object.assign(registrar(registered), {
    skip: registrar(skipped),
    only: registrar(only),
    todo: (name: string) => {
      todo.push(name);
    },
  });
  return { test: testFn as NodeTestFn, registered, skipped, only, todo };
}

describe("@tear/pbt/node adapter and the public createPropTest", () => {
  test("createPropTest is exported from @tear/pbt and wraps any host test function", async () => {
    const { host, registered } = captureHost();
    const propTest = createPropTest(() => host, "my-runner");

    propTest(
      "public-createPropTest",
      { seed: 7n, maxRuns: 5, failureDir: "none", timeout: 1234 },
      property(gen.int({ min: 0, max: 10 }), () => {}),
    );

    expect(registered).toHaveLength(1);
    expect(registered[0]!.name).toBe("public-createPropTest");
    expect(registered[0]!.timeout).toBe(1234);
    await registered[0]!.fn();
  });

  test("createPropTest uses the default command in a failure report", async () => {
    const { host, registered } = captureHost();
    const propTest = createPropTest(() => host, "my-runner");
    propTest(
      "default-command",
      { seed: 8n, maxRuns: 10, failureDir: "none" },
      property(gen.int({ min: 0, max: 100 }), (x) => {
        expect(x).toBeLessThan(5);
      }),
    );

    const error = await registered[0]!.fn().then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(PropertyFailureError);
    expect((error as PropertyFailureError).message).toContain("my-runner");
  });

  test("createNodePropTest forwards node:test options on normal, skip and only registrations", async () => {
    const { test: nodeTest, registered, skipped, only, todo } = captureNodeTest();
    const propTest = createNodePropTest(nodeTest);

    propTest("runs", { timeout: 1_500 }, property(gen.bool(), () => {}));
    propTest.skip("is skipped", { timeout: 2_500 }, property(gen.bool(), () => {}));
    propTest.only("is focused", { timeout: 3_500 }, property(gen.bool(), () => {}));
    propTest.todo("is a todo");

    expect(registered.map((r) => r.name)).toEqual(["runs"]);
    expect(registered[0]!.options).toEqual({ timeout: 1_500 });
    expect(skipped.map((r) => r.name)).toEqual(["is skipped"]);
    expect(skipped[0]!.options).toEqual({ timeout: 2_500 });
    expect(only.map((r) => r.name)).toEqual(["is focused"]);
    expect(only[0]!.options).toEqual({ timeout: 3_500 });
    expect(todo).toEqual(["is a todo"]);

    await registered[0]!.fn();
    await only[0]!.fn();
  });

  test("createNodePropTest passes no options object when no timeout is set", () => {
    const { test: nodeTest, registered, skipped } = captureNodeTest();
    const propTest = createNodePropTest(nodeTest);

    propTest("plain", property(gen.bool(), () => {}));
    propTest.skip("skipped", property(gen.bool(), () => {}));

    expect(registered[0]!.name).toBe("plain");
    expect(registered[0]!.options).toBeUndefined();
    expect(skipped[0]!.name).toBe("skipped");
    expect(skipped[0]!.options).toBeUndefined();
  });

  test("createNodePropTest runs a failing property and scopes the replay command to it", async () => {
    const { test: nodeTest, registered } = captureNodeTest();
    const propTest = createNodePropTest(nodeTest);
    propTest(
      "shrunk-node-failure",
      { seed: 12n, maxRuns: 30, failureDir: "none" },
      property(gen.int({ min: 0, max: 500 }), (x) => {
        expect(x).toBeLessThan(25);
      }),
    );

    const error = await registered[0]!.fn().then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(PropertyFailureError);
    const failure = error as PropertyFailureError;
    expect(failure.minimalArgs).toEqual([25]);
    expect(failure.message).toContain("node --test --test-name-pattern='shrunk-node-failure$'");
    expect(failure.message).toContain(
      process.platform === "win32" ? "$env:PBT_REPLAY='tpbt2_" : "PBT_REPLAY=tpbt2_",
    );
  });
});

describe("node replay commands name the file and its loader flags", () => {
  /** Registers one always-failing property and returns the command its failure prints. */
  async function replayCommand(
    replay: Parameters<typeof createNodePropTest>[1],
  ): Promise<string> {
    const { test: nodeTest, registered } = captureNodeTest();
    const propTest = createNodePropTest(nodeTest, replay);
    propTest(
      "named",
      { seed: 7n, maxRuns: 1, failureDir: "none" },
      property(gen.bool(), () => {
        throw new Error("always fails");
      }),
    );
    const error = await registered[0]!.fn().then(
      () => null,
      (err: unknown) => err,
    );
    expect(error).toBeInstanceOf(PropertyFailureError);
    return (error as PropertyFailureError).details.testCommand;
  }

  test("the replay command names the file and repeats the loader and type flags", async () => {
    const file = path.join(process.cwd(), "checks", "rates.node.ts");
    const command = await replayCommand({
      testFile: () => file,
      execArgv: () => [
        "--inspect",
        "--import=tsx",
        "--import",
        "tsx",
        "--experimental-transform-types",
        "--test-concurrency=0",
        "--import",
        "tsx",
      ],
    });
    expect(command).toBe(
      "node --import 'tsx' --experimental-transform-types --test " +
        "--test-name-pattern='named$' 'checks/rates.node.ts'",
    );
  });

  test("mixed preloads, imports, conditions and loaders retain their values in order", async () => {
    const command = await replayCommand({
      testFile: () => "example.ts",
      execArgv: () => [
        "-r", "./first.cjs",
        "--require=./second file.cjs",
        "--require", "./third.cjs",
        "-r", "./last.cjs",
        "--import=./one.mjs",
        "--import", "./two.mjs",
        "-C", "dev",
        "--conditions=test",
        "--conditions", "worker",
        "--experimental-loader=./hook.mjs",
        "--experimental-loader", "./other.mjs",
        "--loader=./a.mjs",
        "--loader", "./b.mjs",
      ],
    });
    expect(command).toBe(
      "node --require './first.cjs' --require './second file.cjs' " +
        "--require './third.cjs' --require './last.cjs' --import './one.mjs' --import './two.mjs' " +
        "--conditions 'dev' --conditions 'test' --conditions 'worker' " +
        "--loader './hook.mjs' --loader './other.mjs' --loader './a.mjs' --loader './b.mjs' " +
        "--test --test-name-pattern='named$' 'example.ts'",
    );
  });

  test("flags that turn an option on or off are printed as what they add up to", () => {
    const [transform, strip] = ["--experimental-transform-types", "--experimental-strip-types"];
    const [noTransform, noStrip] = [
      "--no-experimental-transform-types",
      "--no-experimental-strip-types",
    ];
    const cases: [given: string[], printed: string[]][] = [
      [["--strip-types"], [strip]],
      [["--no-strip-types"], [noStrip]],
      [["--strip-types", "--import", "tsx", "--no-strip-types"], ["--import 'tsx'", noStrip]],
      // What an isolated child gets for `node --no-experimental-strip-types --test`.
      [["--no-strip-types", noStrip], [noStrip]],
      // Transforming types turns stripping on, but doesn't keep it on.
      [["--no-strip-types", transform], [transform]],
      [[transform, "--strip-types"], [transform]],
      [[transform, "--no-strip-types"], [transform, noStrip]],
      [["--no-strip-types", transform, noTransform], [noTransform, strip]],
      [[noTransform], [noTransform]],
      [
        ["--no-experimental-detect-module", "--experimental-detect-module"],
        ["--experimental-detect-module"],
      ],
      [["--experimental-import-text"], ["--experimental-import-text"]],
      [
        ["--experimental-import-text", "--no_experimental_import_text"],
        ["--no-experimental-import-text"],
      ],
      // What an isolated child gets for `node --no-require-module --test`.
      [
        ["--no-require-module", "--no-experimental-require-module"],
        ["--no-experimental-require-module"],
      ],
      [["--no-require-module", "--require-module"], ["--experimental-require-module"]],
      [
        ["--preserve-symlinks-main", "--no-preserve-symlinks", "--preserve-symlinks"],
        ["--preserve-symlinks", "--preserve-symlinks-main"],
      ],
    ];
    for (const [given, printed] of cases) expect(nodeLoadingFlags(given)).toEqual(printed);
  });

  test("only the last package map is printed, as node uses only that one", () => {
    const argv = [
      // What an isolated child gets for these two and `--test`.
      "--experimental-package-map=./it's.json",
      "--experimental-package-map",
      "./other.json",
      "--experimental_package_map",
      "./it's.json",
    ];
    expect(nodeLoadingFlags(argv)).toEqual([
      process.platform === "win32"
        ? "--experimental-package-map './it''s.json'"
        : "--experimental-package-map './it'\\''s.json'",
    ]);
    expect(nodeLoadingFlagsForPlatform(argv, "linux")).toEqual([
      "--experimental-package-map './it'\\''s.json'",
    ]);
    expect(nodeLoadingFlagsForPlatform(argv, "win32")).toEqual([
      "--experimental-package-map './it''s.json'",
    ]);
  });

  test("underscores in the name of a long option are read as dashes", () => {
    expect(
      nodeLoadingFlags([
        "--experimental_loader=./my_hook.mjs",
        "--no-strip-types",
        "--strip_types",
        "--no_experimental_detect_module",
      ]),
    ).toEqual([
      "--loader './my_hook.mjs'",
      "--experimental-strip-types",
      "--no-experimental-detect-module",
    ]);
  });

  test("non-option values whose suffix matches a type flag are ignored", () => {
    expect(
      nodeLoadingFlags([
        "--test",
        "--test-name-pattern",
        ".*experimental-transform-types",
        ".*experimental-strip-types",
        "xxxxxexperimental-detect-module",
      ]),
    ).toEqual([]);
  });

  test("boolean flags with =value toggle as node parses them", () => {
    expect(
      nodeLoadingFlags([
        "--experimental-import-text=false",
        "--no-experimental-import-text=1",
        "--experimental-transform-types=1",
        "--no-strip-types=0",
      ]),
    ).toEqual([
      "--experimental-transform-types",
      "--no-experimental-strip-types",
      "--no-experimental-import-text",
    ]);
  });

  test("dash-prefixed option values are joined with = while empty values stay separate", () => {
    expect(
      nodeLoadingFlags([
        "--conditions=--experimental-import-text",
        "--conditions=-",
        "--conditions",
        "",
        "--experimental-package-map=-dash.json",
      ]),
    ).toEqual([
      "--conditions='--experimental-import-text'",
      "--conditions='-'",
      "--conditions ''",
      "--experimental-package-map='-dash.json'",
    ]);
  });

  test("loader runs carry effective test isolation when --test-isolation=none appeared", () => {
    expect(nodeLoadingFlags(["--test", "--test-isolation=none"])).toEqual([]);
    expect(nodeLoadingFlags(["--loader", "./hook.mjs", "--test", "--test-isolation=none"])).toEqual(
      ["--loader './hook.mjs'", "--experimental-test-isolation=none"],
    );
    expect(
      nodeLoadingFlags(["--experimental_test_isolation", "none", "--loader", "./hook.mjs"]),
    ).toEqual(["--loader './hook.mjs'", "--experimental-test-isolation=process"]);
    expect(
      nodeLoadingFlags([
        "--test-isolation=none",
        "--loader",
        "./hook.mjs",
        "--test",
        "--test-isolation=process",
      ]),
    ).toEqual(["--loader './hook.mjs'", "--experimental-test-isolation=process"]);
    expect(
      nodeLoadingFlags(["--loader", "./hook.mjs", "--test", "--test-isolation=process"]),
    ).toEqual(["--loader './hook.mjs'"]);
  });

  test("a test file outside the working directory is printed absolute", async () => {
    const command = await replayCommand({
      testFile: () => "/work/app/checks/rates.node.ts",
      execArgv: () => [],
    });
    expect(command).toBe(
      "node --test --test-name-pattern='named$' '/work/app/checks/rates.node.ts'",
    );
  });

  test("nodeLoadingFlags and nodeReplayCommand quote single quotes, smart quotes and double quotes per platform", () => {
    const argv = ["--import", "./o'brien\u2019s-loader.mjs"];
    expect(nodeLoadingFlagsForPlatform(argv, "linux")).toEqual([
      "--import './o'\\''brien\u2019s-loader.mjs'",
    ]);
    expect(nodeLoadingFlagsForPlatform(argv, "win32")).toEqual([
      "--import './o''brien\u2019\u2019s-loader.mjs'",
    ]);

    expect(
      nodeReplayCommandForPlatform(
        'it\'s it\u2019s a"b" c',
        { testFile: "dir/it's.test.ts", execArgv: argv },
        "linux",
      ),
    ).toBe(
      "node --import './o'\\''brien\u2019s-loader.mjs' --test " +
        "--test-name-pattern='it'\\''s it\u2019s a\"b\" c$' 'dir/it'\\''s.test.ts'",
    );
    expect(
      nodeReplayCommandForPlatform(
        'it\'s it\u2019s a"b" c',
        { testFile: "dir/it's.test.ts", execArgv: argv },
        "win32",
      ),
    ).toBe(
      "node --import './o''brien\u2019\u2019s-loader.mjs' --test " +
        "--test-name-pattern='it''s it\u2019\u2019s a\\x22b\\x22 c$' 'dir/it''s.test.ts'",
    );

    expect(nodeLoadingFlagsForPlatform(["--conditions=--%"], "linux")).toEqual([
      "--conditions='--%'",
    ]);
    expect(nodeLoadingFlagsForPlatform(["--conditions=--%"], "win32")).toEqual([
      "--conditions='--%'",
    ]);

    // Public nodeLoadingFlags keeps its 1-argument signature so Array.prototype.map works.
    expect([["--strip-types"], ["--import", "tsx"]].map(nodeLoadingFlags)).toEqual([
      ["--experimental-strip-types"],
      ["--import 'tsx'"],
    ]);
  });

  test("the replay command keeps its old shape without a file or flags", async () => {
    const command = await replayCommand({
      testFile: () => undefined,
      execArgv: () => [],
    });
    expect(command).toBe("node --test --test-name-pattern='named$'");
  });

  test("without a node:test filePath, only a single file argument is named", async () => {
    const savedArgv = process.argv;
    const existing = fileURLToPath(new URL("./fixtures/replay/node-file.ts", import.meta.url));
    const commandFor = async (
      argv: readonly string[],
      context?: { readonly filePath?: string },
    ): Promise<string> => {
      process.argv = [...argv];
      const { test: nodeTest, registered } = captureNodeTest();
      const propTest = createNodePropTest(nodeTest, { execArgv: () => [] });
      propTest(
        "named",
        { seed: 7n, maxRuns: 1, failureDir: "none" },
        property(gen.bool(), () => {
          throw new Error("always fails");
        }),
      );
      const run = registered[0]!.fn as (t?: { readonly filePath?: string }) => Promise<void>;
      const error = await run(context).then(
        () => null,
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(PropertyFailureError);
      return (error as PropertyFailureError).details.testCommand;
    };

    try {
      expect(await commandFor(["node", existing])).toBe(
        "node --test --test-name-pattern='named$' " + replayCommandPath(existing),
      );
      expect(await commandFor(["node", existing, existing])).toBe(
        "node --test --test-name-pattern='named$'",
      );
      expect(await commandFor(["node", "*.node.ts"])).toBe(
        "node --test --test-name-pattern='named$'",
      );
      expect(await commandFor(["node"])).toBe("node --test --test-name-pattern='named$'");
      expect(
        await commandFor(["node", existing], { filePath: "/work/app/test/second.node.ts" }),
      ).toBe("node --test --test-name-pattern='named$' '/work/app/test/second.node.ts'");
    } finally {
      process.argv = savedArgv;
    }
  });
});

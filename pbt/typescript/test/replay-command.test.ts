import { execFile, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";

const FIXTURES = fileURLToPath(new URL("./fixtures/replay", import.meta.url));

interface RunResult {
  readonly status: number | null;
  readonly output: string;
}

function fixtureEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NO_COLOR: "1",
    FORCE_COLOR: "0",
    npm_config_offline: "true",
    npm_config_update_notifier: "false",
  };
  delete env.PBT_REPLAY;
  delete env.NODE_OPTIONS;
  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
    else env[key] = value;
  }
  return env;
}

function run(
  command: string,
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): RunResult {
  const result = spawnSync(command, [...args], {
    cwd: FIXTURES,
    env: fixtureEnv(env),
    encoding: "utf8",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 20_000,
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    output: (result.stdout ?? "") + (result.stderr ?? ""),
  };
}

/** `run`, without blocking the runs next to it. */
function start(command: string, args: readonly string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    const options = { cwd: FIXTURES, env: fixtureEnv(), timeout: 20_000 };
    const child = execFile(command, [...args], options, (_error, stdout, stderr) => {
      resolve({ status: child.exitCode, output: stdout + stderr });
    });
  });
}

function printedReplays(output: string): string[] {
  const marker = "Replay natively:";
  const lines: string[] = [];
  let from = 0;
  while (true) {
    const at = output.indexOf(marker, from);
    if (at === -1) break;
    const lineEnd = output.indexOf("\n", at);
    const line = output.slice(at + marker.length, lineEnd === -1 ? undefined : lineEnd).trim();
    const start = line.indexOf("PBT_REPLAY=");
    if (start !== -1) lines.push(line.slice(start));
    from = lineEnd === -1 ? output.length : lineEnd + 1;
  }
  return lines;
}

function printedReplay(output: string): string {
  const replays = printedReplays(output);
  if (replays.length === 0) throw new Error("no replay line in output:\n" + output);
  return replays[0]!;
}

function runPrinted(printed: string, env: Record<string, string | undefined> = {}): RunResult {
  return run("sh", ["-c", printed], env);
}

describe("printed replay commands run the failing property", () => {
  test("a directly run node:test file names its file", () => {
    const initial = run("node", ["node-file.ts"]);
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("node --test --test-name-pattern='stays small$' 'node-file.ts'");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node replay fixture failure");
  }, 30_000);

  test("a direct node replay runs the -r preload and reaches the same failure", () => {
    const initial = run("node", ["-r", "./node-preload.cjs", "node-file.ts"]);
    expect(initial.status).toBe(1);
    expect(initial.output).toContain("node replay preload ran");
    expect(initial.output).toContain("node replay fixture failure");

    const replay = runPrinted(printedReplay(initial.output));
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node replay preload ran");
    expect(replay.output).toContain("node replay fixture failure");
  }, 30_000);

  test("a node:test replay treats types as the failing run did", async () => {
    // Every pair of type flags. Node 26 has no `--experimental-transform-types`.
    const transforms = run("node", ["--experimental-transform-types", "-e", "0"]).status === 0;
    const flags = ["--strip-types", "--experimental-strip-types"]
      .concat(transforms ? ["--experimental-transform-types"] : [])
      .flatMap((flag) => [flag, flag.replace("--", "--no-")]);
    const sequences = flags.flatMap((first) => [[first], ...flags.map((second) => [first, second])]);
    sequences.push(["--no-strip-types", "--strip_types"], ["--strip-types", "--no_strip_types"]);
    if (transforms) {
      sequences.push(
        ["--experimental-transform-types", "--no-experimental-strip-types", "--no-strip-types"],
        ["--no-strip-types", "--experimental-transform-types", "--no-experimental-transform-types"],
        ["--experimental_transform_types", "--no_strip_types"],
      );
    }
    const cases = sequences.flatMap((sequence) => [sequence, [...sequence, "--test"]]);

    // What node did with types, as the fixture's failure says it.
    const typesIn = ({ status, output }: RunResult) =>
      `exit ${status}, ${/node types: .*/.exec(output)?.[0]}`;
    const replays = new Map<string, Promise<RunResult>>();
    const seen = new Set<string>();
    const wrong: string[] = [];
    const worker = async () => {
      for (let args = cases.pop(); args !== undefined; args = cases.pop()) {
        // The loader is only for the library's own `.ts` files, so they load without stripping.
        const loader = ["--import", "./node-ts-loader.mjs"];
        const initial = await start("node", [...loader, ...args, "node-type-flags.ts"]);
        const printed = printedReplay(initial.output);
        if (!replays.has(printed)) replays.set(printed, start("sh", ["-c", printed]));
        const [before, after] = [typesIn(initial), typesIn(await replays.get(printed)!)];
        seen.add(before);
        if (after !== before) wrong.push(`${args.join(" ")}: ${before}; ${printed}: ${after}`);
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));

    expect(wrong).toEqual([]);
    expect([...seen].sort()).toEqual([
      "exit 1, node types: false, enum: ERR_UNKNOWN_FILE_EXTENSION",
      "exit 1, node types: strip, enum: ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX",
      ...(transforms
        ? [
            "exit 1, node types: transform, enum: ERR_UNKNOWN_FILE_EXTENSION",
            "exit 1, node types: transform, enum: loaded",
          ]
        : []),
    ]);
  }, 60_000);

  test("a node:test replay keeps a --strip-types that overrides NODE_OPTIONS", () => {
    const env = { NODE_OPTIONS: "--no-strip-types" };
    const initial = run("node", ["--strip-types", "--test", "node-file.ts"], env);
    expect(initial.status).toBe(1);
    expect(initial.output).toContain("node replay fixture failure");

    const replay = runPrinted(printedReplay(initial.output), env);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node replay fixture failure");
  }, 30_000);

  test("a node:test file run with --test-isolation=none names its file", () => {
    const initial = run("node", ["--test", "--test-isolation=none", "node-file.ts"]);
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("node --test --test-name-pattern='stays small$' 'node-file.ts'");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node replay fixture failure");
  }, 30_000);

  test("a multi-file --test-isolation=none run names the file that failed", () => {
    const initial = run("node", [
      "--test",
      "--test-isolation=none",
      "node-file.ts",
      "node-second.ts",
    ]);
    expect(initial.status).toBe(1);
    const printed = printedReplays(initial.output).find((line) =>
      line.includes("second file fails"),
    );
    expect(printed).toContain(
      "node --test --test-name-pattern='second file fails$' 'node-second.ts'",
    );

    const replay = runPrinted(printed!);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node second file fixture failure");
  }, 30_000);

  test("a node:test wrapper that hides the context prints a token its replay accepts", () => {
    const file = "node-no-context-test.ts";
    for (const args of [
      ["--test", "--test-isolation=none", file, "node-same-name-first.ts"],
      [file, "extra"],
      [file],
    ]) {
      const initial = run("node", args);
      expect(initial.status).toBe(1);
      const replay = runPrinted(printedReplay(initial.output));
      expect(replay.output).toContain("node no context fixture failure");
      expect(replay.output).not.toContain("this token belongs to");
      expect(replay.status).toBe(1);
    }
  }, 30_000);

  test("the Jest replay command carries NODE_OPTIONS from the failing run", () => {
    const initial = run("npx", ["jest"], {
      NODE_OPTIONS: "--experimental-vm-modules",
    });
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("NODE_OPTIONS=--experimental-vm-modules npx jest");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("expect(received).toBe(expected)");
    expect(replay.output).not.toContain("Must use import to load ES Module");
  }, 30_000);

  test("Jest reports a thrown value that can't be inspected, and runs the rest of the file", () => {
    const args = ["jest", "--testMatch=**/jest-uninspectable.ts"];
    const { status, output } = run("npx", args, { NODE_OPTIONS: "--experimental-vm-modules" });
    expect(status).toBe(1);
    expect(output).toContain("4 failed, 1 passed, 5 total");
    expect(output.match(/Minimal counterexample:\n\s+7\n/g)).toHaveLength(3);
    expect(printedReplays(output)).toHaveLength(3);
    expect(output).toContain("Generator threw: ");
    expect(output).toContain("PBT_SEED=1 ");
  }, 30_000);

  test("a node:test name starting with a dash is passed with =", () => {
    const initial = run("node", ["--test", "node-leading-dash.ts"]);
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("--test-name-pattern='-1 is handled$'");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node leading dash fixture failure");
    expect(replay.output).not.toContain("requires an argument");
  }, 30_000);

  test("a Vitest name starting with a dash is passed with =", () => {
    const initial = run("npx", ["vitest", "run", "vitest-leading-dash.ts"]);
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("-t='-1 is handled$'");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("expected 1 to be 2");
    expect(replay.output).not.toContain("Usage:");
  }, 30_000);
});

describe("a token is refused by a property with the same name in another file", () => {
  // Both files run in one process, the passing one first, so that a resolver that stays on the
  // first file it saw names the wrong one.
  const runners = [
    {
      runner: "bun",
      command: process.execPath,
      args: ["test"],
      env: {},
      printedFor: (file: string) => `bun test './${file}' -t='same name$'`,
      config: "",
    },
    {
      runner: "jest",
      command: "npx",
      args: ["jest", "--runInBand", "--testMatch=**/jest-same-name-*.ts", "--runTestsByPath"],
      env: { NODE_OPTIONS: "--experimental-vm-modules" },
      printedFor: (file: string) => `npx jest --runTestsByPath '${file}' -t='same name$'`,
      // The fixtures' Jest config doesn't match these files, so the replay needs the run's flag too.
      config: " --testMatch='**/jest-same-name-*.ts'",
    },
    {
      runner: "vitest",
      command: "npx",
      args: ["vitest", "run", "--no-isolate", "--no-file-parallelism"],
      env: {},
      printedFor: (file: string) => `npx vitest run '${file}' -t='same name$'`,
      config: "",
    },
    {
      runner: "node",
      command: "node",
      args: ["--test", "--test-isolation=none"],
      env: {},
      printedFor: (file: string) => `node --test --test-name-pattern='same name$' '${file}'`,
      config: "",
    },
  ];
  for (const { runner, command, args, env, printedFor, config } of runners) {
    const [passing, failing] = [runner + "-same-name-first.ts", runner + "-same-name-second.ts"];
    const failure = runner + " second file fixture failure";
    const runBoth = (): RunResult => {
      const dir = mkdtempSync(join(tmpdir(), "tear-pbt-replay-"));
      try {
        const log = join(dir, "runs");
        const files = ["./" + passing, "./" + failing];
        const result = run(command, [...args, ...files], { ...env, REPLAY_RUN_LOG: log });
        const runs = readFileSync(log, "utf8").trimEnd().split("\n");
        expect(runs.filter((file, i) => file !== runs[i - 1])).toEqual([passing, failing]);
        expect(result.status).toBe(1);
        expect(result.output).toContain(failure);
        return result;
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };

    test(`the printed ${runner} command runs only the file that failed`, () => {
      const printed = printedReplay(runBoth().output);
      expect(printed).toContain(printedFor(failing));

      const replay = runPrinted(printed + config);
      expect(replay.status).toBe(1);
      expect(replay.output).toContain(failure);
      expect(replay.output).not.toContain("UsageError");
    }, 30_000);

    test(runner, () => {
      const token = /PBT_REPLAY='?(tpbt2_[\w-]+)/.exec(printedReplay(runBoth().output))![1]!;

      const own = run(command, [...args, "./" + failing], { ...env, PBT_REPLAY: token });
      expect(own.status).toBe(1);
      expect(own.output).toContain(failure);

      const other = run(command, [...args, "./" + passing], { ...env, PBT_REPLAY: token });
      expect(other.status).toBe(1);
      expect(other.output).toContain(
        `this token belongs to 'same name' in ${failing}, not 'same name' in ${passing}`,
      );
    }, 30_000);
  }
});

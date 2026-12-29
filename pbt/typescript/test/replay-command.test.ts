import { spawnSync } from "node:child_process";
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

function runPrinted(printed: string): RunResult {
  return run("sh", ["-c", printed]);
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
    const initial = run("npx", ["vitest", "run"]);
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
  const runners = [
    { runner: "bun", command: process.execPath, args: ["test"], env: {}, named: (file: string) => `bun test './${file}'`, config: "" },
    {
      runner: "jest",
      command: "npx",
      args: ["jest", "--testMatch=**/jest-same-name-*.ts", "--runTestsByPath"],
      env: { NODE_OPTIONS: "--experimental-vm-modules" },
      named: (file: string) => `npx jest --runTestsByPath '${file}'`,
      // The fixtures' Jest config doesn't match these files, so the replay needs the run's flag too.
      config: " --testMatch='**/jest-same-name-*.ts'",
    },
  ];
  for (const { runner, command, args, env, named, config } of runners) {
    test(`the printed ${runner} command runs only the file that failed`, () => {
      const [failing, passing] = [runner + "-same-name-first.ts", runner + "-same-name-second.ts"];
      const initial = run(command, [...args, "./" + passing, "./" + failing], env);
      expect(initial.status).toBe(1);
      const printed = printedReplay(initial.output);
      expect(printed).toContain(named(failing) + " -t='same name$'");

      const replay = runPrinted(printed + config);
      expect(replay.status).toBe(1);
      expect(replay.output).toContain(runner + " first file fixture failure");
      expect(replay.output).not.toContain("UsageError");
    }, 30_000);

    test(runner, () => {
      const first = "./" + runner + "-same-name-first.ts";
      const second = "./" + runner + "-same-name-second.ts";
      const failure = runner + " first file fixture failure";
      const initial = run(command, [...args, first, second], env);
      expect(initial.status).toBe(1);
      expect(initial.output).toContain(failure);
      const token = /PBT_REPLAY='?(tpbt2_[\w-]+)/.exec(printedReplay(initial.output))![1]!;

      const own = run(command, [...args, first], { ...env, PBT_REPLAY: token });
      expect(own.status).toBe(1);
      expect(own.output).toContain(failure);

      const other = run(command, [...args, second], { ...env, PBT_REPLAY: token });
      expect(other.status).toBe(1);
      expect(other.output).toContain(
        "this token belongs to 'same name' in " +
          runner +
          "-same-name-first.ts, not 'same name' in " +
          runner +
          "-same-name-second.ts",
      );
    }, 30_000);
  }
});

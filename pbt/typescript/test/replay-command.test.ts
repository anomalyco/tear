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
  });
  if (result.error) throw result.error;
  return {
    status: result.status,
    output: (result.stdout ?? "") + (result.stderr ?? ""),
  };
}

function printedReplay(output: string): string {
  const marker = "Replay natively:";
  const at = output.indexOf(marker);
  if (at === -1) throw new Error("no replay line in output:\n" + output);
  const lineEnd = output.indexOf("\n", at);
  const line = output.slice(at + marker.length, lineEnd === -1 ? undefined : lineEnd).trim();
  const start = line.indexOf("PBT_REPLAY=");
  if (start === -1) throw new Error("no PBT_REPLAY assignment in replay line: " + line);
  return line.slice(start);
}

function runPrinted(printed: string): RunResult {
  return run("sh", ["-c", printed]);
}

describe("printed replay commands run the failing property", () => {
  test("a directly run node:test file names its file without NODE_TEST_CONTEXT", () => {
    const initial = run("node", ["node-file.ts"]);
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("node --test --test-name-pattern='stays small$' 'node-file.ts'");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node replay fixture failure");
  });

  test("a node:test file run with --test-isolation=none names its file", () => {
    const initial = run("node", ["--test", "--test-isolation=none", "node-file.ts"]);
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("node --test --test-name-pattern='stays small$' 'node-file.ts'");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node replay fixture failure");
  });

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
  });

  test("a node:test name starting with a dash is passed with =", () => {
    const initial = run("node", ["--test", "node-leading-dash.ts"]);
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("--test-name-pattern='-1 is handled$'");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("node leading dash fixture failure");
    expect(replay.output).not.toContain("requires an argument");
  });

  test("a Vitest name starting with a dash is passed with =", () => {
    const initial = run("npx", ["vitest", "run"]);
    expect(initial.status).toBe(1);
    const printed = printedReplay(initial.output);
    expect(printed).toContain("-t='-1 is handled$'");

    const replay = runPrinted(printed);
    expect(replay.status).toBe(1);
    expect(replay.output).toContain("expected 1 to be 2");
    expect(replay.output).not.toContain("Usage:");
  });
});

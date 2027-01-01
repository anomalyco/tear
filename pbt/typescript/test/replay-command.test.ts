import { execFile, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, test } from "bun:test";
import {
  formatEnvCommand,
  shellQuote,
  testNameFilterPattern,
  testNameFilteredCommand,
} from "../src/adapters/shared.ts";

const FIXTURES = fileURLToPath(new URL("./fixtures/replay", import.meta.url));

interface RunResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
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
  delete env.PBT_SEED;
  delete env.PBT_EXTRA;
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
  const stdout = result.stdout ?? "";
  const stderr = result.stderr ?? "";
  return {
    status: result.status,
    stdout,
    stderr,
    output: stdout + stderr,
  };
}

/** `run`, without blocking the runs next to it. */
function start(
  command: string,
  args: readonly string[],
  env: Record<string, string | undefined> = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    const options = { cwd: FIXTURES, env: fixtureEnv(env), timeout: 20_000 };
    const child = execFile(command, [...args], options, (_error, stdout, stderr) => {
      resolve({ status: child.exitCode, stdout, stderr, output: stdout + stderr });
    });
  });
}

function printedReplays(output: string): string[] {
  const marker = "Replay natively:";
  const prefix = process.platform === "win32" ? "$env:PBT_REPLAY=" : "PBT_REPLAY=";
  const lines: string[] = [];
  let from = 0;
  while (true) {
    const at = output.indexOf(marker, from);
    if (at === -1) break;
    const lineEnd = output.indexOf("\n", at);
    const line = output.slice(at + marker.length, lineEnd === -1 ? undefined : lineEnd).trim();
    const start = line.indexOf(prefix);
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

let cachedWinShell: string | undefined;
function winShell(): string {
  if (cachedWinShell === undefined) {
    const probe = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], {
      encoding: "utf8",
      timeout: 5_000,
    });
    cachedWinShell = probe.error === undefined && probe.status === 0 ? "pwsh" : "powershell.exe";
  }
  return cachedWinShell;
}

function shellInvocation(printed: string): readonly [string, readonly string[]] {
  if (process.platform === "win32") {
    const script =
      "$global:LASTEXITCODE = 0; " +
      printed +
      "; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }; if (-not $?) { exit 1 }; exit 0";
    return [winShell(), ["-NoProfile", "-NonInteractive", "-Command", script]];
  }
  return ["sh", ["-c", printed]];
}

function runPrinted(printed: string, env: Record<string, string | undefined> = {}): RunResult {
  const [command, args] = shellInvocation(printed);
  return run(command, args, env);
}

interface NodeRun {
  readonly args: readonly string[];
  readonly env?: Record<string, string | undefined>;
}

/**
 * Runs each case and the command it prints, in the same shell and in one without its
 * `NODE_OPTIONS`, a few at a time. Returns what the failures said and the replays that differ.
 */
async function replayAll(
  cases: readonly NodeRun[],
  outcomeOf: (result: RunResult) => string,
): Promise<{ readonly seen: string[]; readonly wrong: string[] }> {
  const queue = [...cases];
  const replays = new Map<string, Promise<RunResult>>();
  const replay = (printed: string, env: NodeRun["env"]) => {
    const key = JSON.stringify([printed, env]);
    if (!replays.has(key)) {
      const [shell, shellArgs] = shellInvocation(printed);
      replays.set(key, start(shell, shellArgs, env));
    }
    return replays.get(key)!;
  };
  const seen = new Set<string>();
  const wrong: string[] = [];
  const worker = async () => {
    for (let next = queue.pop(); next !== undefined; next = queue.pop()) {
      const { args, env = {} } = next;
      const initial = await start("node", args, env);
      const printed = printedReplay(initial.output);
      const before = outcomeOf(initial);
      seen.add(before);
      for (const shell of [env, { ...env, NODE_OPTIONS: undefined }]) {
        const after = outcomeOf(await replay(printed, shell));
        if (after === before) continue;
        const given = `NODE_OPTIONS=${env.NODE_OPTIONS ?? ""} ${args.join(" ")}`;
        wrong.push(`${given}: ${before}; NODE_OPTIONS=${shell.NODE_OPTIONS ?? ""} ${printed}: ${after}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 8 }, worker));
  return { seen: [...seen].sort(), wrong };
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
    // The loader is only for the library's own `.ts` files, so they load without stripping.
    const loader = ["--import", "./node-ts-loader.mjs"];
    const file = "node-type-flags.ts";
    const cases = sequences.flatMap((sequence) => [
      { args: [...loader, ...sequence, file] },
      { args: [...loader, ...sequence, "--test", file] },
      { args: [...loader, file], env: { NODE_OPTIONS: sequence.join(" ") } },
    ]);

    // What node did with types, as the fixture's failure says it.
    const typesIn = ({ status, output }: RunResult) =>
      `exit ${status}, ${/node types: .*/.exec(output)?.[0]}`;
    const { seen, wrong } = await replayAll(cases, typesIn);

    expect(wrong).toEqual([]);
    expect(seen).toEqual([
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

  test("a node:test replay loads modules as the failing run did", async () => {
    // Node 24 compares a package map's paths with real ones.
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "tear-pbt-loads-")));
    try {
      const write = (file: string, text: string) => writeFileSync(join(dir, file), text);
      for (const sub of ["app", "app/real", "app/link", "lib"]) mkdirSync(join(dir, sub));
      write("app/note.txt", "text");
      write("app/esm.mjs", 'export default "esm";');
      write("app/real/file.mjs", 'export { default } from "./next.mjs";');
      write("app/real/next.mjs", 'export default "next to the file";');
      write("app/link/next.mjs", 'export default "next to the link";');
      symlinkSync("../real/file.mjs", join(dir, "app/link/file.mjs"));
      write("lib/index.mjs", 'export default "mapped";');
      write("lib/package.json", '{ "name": "lib", "exports": "./index.mjs" }');
      const app = { url: "./app", dependencies: { lib: "lib" } };
      write("map.json", JSON.stringify({ packages: { app, lib: { url: "./lib" } } }));
      write("other.json", JSON.stringify({ packages: { app: { url: "./app" } } }));
      write(
        "app/probe.mjs",
        `import { createRequire } from "node:module";
        const require = createRequire(import.meta.url);
        const load = (run) => run().then((m) => m.default, (error) => error.code);
        export const probe = async () => [
          await load(() => import("./note.txt", { with: { type: "text" } })),
          await load(async () => require("./esm.mjs")),
          await load(() => import("./link/file.mjs")),
          await load(() => import("lib")),
        ].join(", ");`,
      );

      const map = "--experimental-package-map=";
      const plain = "ERR_UNKNOWN_FILE_EXTENSION, esm, next to the file, ERR_MODULE_NOT_FOUND";
      // Each flag, one that undoes it, and what the failing run then says. A Node that doesn't have
      // the flag leaves it out.
      const flags = [
        {
          flag: "--experimental-import-text",
          undo: "--no_experimental_import_text",
          says: plain.replace("ERR_UNKNOWN_FILE_EXTENSION", "text"),
        },
        {
          flag: "--no-require-module",
          undo: "--experimental-require-module",
          says: plain.replace("esm", "ERR_REQUIRE_ESM"),
        },
        {
          flag: "--preserve-symlinks",
          undo: "--no-preserve-symlinks",
          says: plain.replace("the file", "the link"),
        },
        {
          flag: map + join(dir, "map.json"),
          undo: map + join(dir, "other.json"),
          says: plain.replace("ERR_MODULE_NOT_FOUND", "mapped"),
        },
      ].filter(({ flag }) => run("node", [flag, "-e", "0"]).status === 0);

      const inNodeOptions = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;
      const REPLAY_PROBE = pathToFileURL(join(dir, "app/probe.mjs")).href;
      const cases = flags.flatMap(({ flag, undo }) =>
        [
          { options: "", args: [flag] },
          { options: flag, args: [] },
          { options: flag, args: [undo] },
          { options: undo, args: [flag] },
          // Repeated, so that only the last one counts.
          { options: undo, args: [flag, undo, flag] },
        ].flatMap(({ options, args }) =>
          [[], ["--test"], ["--test", "--test-isolation=none"]].map((mode) => ({
            args: [...args, ...mode, "node-probe.ts"],
            env: {
              REPLAY_PROBE,
              NODE_OPTIONS: options === "" ? "" : inNodeOptions(options),
            },
          })),
        ),
      );
      const { seen, wrong } = await replayAll(
        cases,
        ({ status, output }) => `exit ${status}, ${/node loads: (.*)/.exec(output)?.[1]}`,
      );

      expect(wrong).toEqual([]);
      const says = [plain, ...flags.map((flag) => flag.says)];
      expect(seen).toEqual(says.map((loads) => "exit 1, " + loads).sort());

      // Dash-prefixed values, boolean =value overrides, and non-option words in NODE_OPTIONS.
      const edgeCases: NodeRun[] = [
        // Node stops parsing NODE_OPTIONS at a stray word (unless consumed by a value-taking flag).
        {
          args: ["node-probe.ts"],
          env: { REPLAY_PROBE, NODE_OPTIONS: "word --import ./definitely-missing-module.mjs" },
        },
        {
          args: ["--test", "node-probe.ts"],
          env: {
            REPLAY_PROBE,
            NODE_OPTIONS: "--no-warnings word --import ./definitely-missing-module.mjs",
          },
        },
        {
          args: ["--test", "--test-isolation=none", "node-probe.ts"],
          env: {
            REPLAY_PROBE,
            NODE_OPTIONS: "word --import ./definitely-missing-module.mjs",
          },
        },
        // Value-taking flag consumes `word` so following loading flags stay active.
        ...(run("node", ["--experimental-import-text", "-e", "0"]).status === 0
          ? [
              {
                args: ["node-probe.ts"],
                env: {
                  REPLAY_PROBE,
                  NODE_OPTIONS: "--title word --experimental-import-text",
                },
              },
              // Boolean =value override disables text imports just as real Node does.
              {
                args: ["node-probe.ts"],
                env: {
                  REPLAY_PROBE,
                  NODE_OPTIONS: "--experimental-import-text --no-experimental-import-text=1",
                },
              },
              {
                args: ["--test", "node-probe.ts"],
                env: {
                  REPLAY_PROBE,
                  NODE_OPTIONS: "--experimental-import-text --no-experimental-import-text=1",
                },
              },
              {
                args: ["--test", "--test-isolation=none", "node-probe.ts"],
                env: {
                  REPLAY_PROBE,
                  NODE_OPTIONS: "--experimental-import-text --no-experimental-import-text=1",
                },
              },
            ]
          : []),
        // Dash-prefixed flag values keep `=` so Node doesn't treat them as options.
        {
          args: ["--conditions=--experimental-import-text", "node-probe.ts"],
          env: { REPLAY_PROBE },
        },
        {
          args: ["--conditions=-dash", "--test", "node-probe.ts"],
          env: { REPLAY_PROBE },
        },
      ];
      const edge = await replayAll(
        edgeCases,
        ({ status, output }) => `exit ${status}, ${/node loads: (.*)/.exec(output)?.[1]}`,
      );
      expect(edge.wrong).toEqual([]);

      // Also exercise a dash-prefixed package-map filename (`-dash.json`) in `dir` where it resolves.
      if (run("node", [map + join(dir, "map.json"), "-e", "0"]).status === 0) {
        write("-dash.json", JSON.stringify({ packages: { app, lib: { url: "./lib" } } }));
        const fixture = join(FIXTURES, "node-probe.ts");
        const initial = spawnSync("node", ["--experimental-package-map=-dash.json", fixture], {
          cwd: dir,
          env: fixtureEnv({ REPLAY_PROBE }),
          encoding: "utf8",
          timeout: 20_000,
        });
        expect(initial.status).toBe(1);
        const printed = printedReplay((initial.stdout ?? "") + (initial.stderr ?? ""));
        expect(printed).toContain("--experimental-package-map='-dash.json'");
        const [shell, shellArgs] = shellInvocation(printed);
        const replay = spawnSync(shell, [...shellArgs], {
          cwd: dir,
          env: fixtureEnv({ REPLAY_PROBE }),
          encoding: "utf8",
          timeout: 20_000,
        });
        expect(replay.status).toBe(1);
        expect((replay.stdout ?? "") + (replay.stderr ?? "")).toContain(
          "node loads: " + plain.replace("ERR_MODULE_NOT_FOUND", "mapped"),
        );
      }

      // `--loader` under `--test-isolation=none`: Node skips the loader under `--test
      // --test-isolation=none`, but runs it on direct runs and `--test-isolation=process`.
      write(
        "loader.mjs",
        `export async function resolve(specifier, context, next) {
          if (specifier === "virtual:loader-flag") {
            return { url: "data:text/javascript,export default 'loaded'", shortCircuit: true };
          }
          return next(specifier, context);
        }`,
      );
      write(
        "app/loader-probe.mjs",
        `export const probe = async () =>
          import("virtual:loader-flag").then((m) => m.default, (error) => error.code);`,
      );
      const LOADER_PROBE = pathToFileURL(join(dir, "app/loader-probe.mjs")).href;
      const loaderUrl = pathToFileURL(join(dir, "loader.mjs")).href;
      const loaderCases: NodeRun[] = [
        {
          args: ["--loader", loaderUrl, "--test", "--test-isolation=none", "node-probe.ts"],
          env: { REPLAY_PROBE: LOADER_PROBE },
        },
        {
          args: ["--test", "--test-isolation=none", "node-probe.ts"],
          env: {
            REPLAY_PROBE: LOADER_PROBE,
            NODE_OPTIONS: `--loader ${inNodeOptions(loaderUrl)}`,
          },
        },
        {
          args: ["node-probe.ts"],
          env: {
            REPLAY_PROBE: LOADER_PROBE,
            NODE_OPTIONS: `--test-isolation=none --loader ${inNodeOptions(loaderUrl)}`,
          },
        },
        {
          args: ["--test", "--test-isolation=process", "node-probe.ts"],
          env: {
            REPLAY_PROBE: LOADER_PROBE,
            NODE_OPTIONS: `--test-isolation=none --loader ${inNodeOptions(loaderUrl)}`,
          },
        },
      ];
      const loaderRes = await replayAll(
        loaderCases,
        ({ status, output }) => `exit ${status}, ${/node loads: (.*)/.exec(output)?.[1]}`,
      );
      expect(loaderRes.wrong).toEqual([]);
      expect(loaderRes.seen).toEqual([
        "exit 1, ERR_UNSUPPORTED_ESM_URL_SCHEME",
        "exit 1, loaded",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("a node:test replay runs a symlinked test file as the failing run did", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-main-"));
    try {
      const adapter = new URL("../src/adapters/node/index.ts", import.meta.url).href;
      const index = new URL("../src/index.ts", import.meta.url).href;
      for (const sub of ["real", "link"]) {
        mkdirSync(join(dir, sub));
        writeFileSync(join(dir, sub, "next.mjs"), `export default "next to the ${sub}";`);
      }
      writeFileSync(
        join(dir, "real/main.mjs"),
        `import { gen, property } from ${JSON.stringify(index)};
        import { propTest } from ${JSON.stringify(adapter)};
        import next from "./next.mjs";
        propTest("main", { seed: 1n, maxRuns: 1, failureDir: "none" },
          property(gen.constant(1), () => { throw new Error("node main: " + next); }));`,
      );
      const main = join(dir, "link/main.mjs");
      symlinkSync("../real/main.mjs", main);
      const flag = "--preserve-symlinks-main";
      const { seen, wrong } = await replayAll(
        [
          { args: [main] },
          { args: [flag, main] },
          { args: [flag, "--test", main] },
          { args: [main], env: { NODE_OPTIONS: flag } },
        ],
        ({ status, output }) => `exit ${status}, ${/node main: .*/.exec(output)?.[0]}`,
      );
      expect(wrong).toEqual([]);
      expect(seen).toEqual([
        "exit 1, node main: next to the link",
        "exit 1, node main: next to the real",
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  test("a node:test replay reads NODE_OPTIONS as node does, before the command line", () => {
    const dir = mkdtempSync(join(tmpdir(), "tear-pbt-it's ünï \"☃\" "));
    try {
      const preload = (name: string) => {
        const file = join(dir, name);
        writeFileSync(file, `console.log("preloaded ${name}");`);
        return file;
      };
      const [first, second] = [preload("first.cjs"), preload("second.cjs")];
      const inNodeOptions = (value: string) => `"${value.replace(/["\\]/g, "\\$&")}"`;
      const inShell = (value: string) =>
        process.platform === "win32"
          ? `'${value.replace(/['\u2018-\u201B]/g, "$&$&")}'`
          : `'${value.replaceAll("'", "'\\''")}'`;
      const env = {
        NODE_OPTIONS:
          `  --max-old-space-size=512 --require  ${inNodeOptions(first)} ` +
          String.raw`-C un"quo ted"\d --conditions="quo\\ted" `,
      };
      const fromEnv =
        `node --require ${inShell(first)} --conditions 'unquo ted\\d' --conditions 'quo\\ted'`;
      const tail = "--test --test-name-pattern='stays small$' 'node-file.ts'";
      const cliReqCond = `--require ${inShell(second)} --conditions 'dev'`;
      const cliCondReq = `--conditions 'dev' --require ${inShell(second)}`;
      for (const mode of [[], ["--test"], ["--test", "--test-isolation=none"]]) {
        const args = ["--require", second, "-C", "dev", ...mode, "node-file.ts"];
        const initial = run("node", args, env);
        const printed = printedReplay(initial.output);
        const command = printed.slice(printed.indexOf(" ") + 1);
        if (mode.length === 1) {
          // Node's isolated `--test` child serializes distinct option kinds in hash-table order
          // (`--require` vs `--conditions` differs between libc++ on macOS and libstdc++ on Linux),
          // while preserving order within each kind and the `NODE_OPTIONS` prefix.
          expect([
            `${fromEnv} ${cliReqCond} ${tail}`,
            `${fromEnv} ${cliCondReq} ${tail}`,
          ]).toContain(command);
        } else {
          expect(command).toBe(`${fromEnv} ${cliReqCond} ${tail}`);
        }

        for (const shell of [env, {}]) {
          const replay = runPrinted(printed, shell);
          expect(replay.status).toBe(1);
          expect(replay.output).toMatch(/preloaded first[^]*preloaded second/);
          expect(replay.output).toContain("node replay fixture failure");
        }
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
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
    expect(printed).toContain(
      process.platform === "win32"
        ? "$env:NODE_OPTIONS='--experimental-vm-modules'; npx jest"
        : "NODE_OPTIONS=--experimental-vm-modules npx jest",
    );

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
    expect(output).toContain(process.platform === "win32" ? "$env:PBT_SEED='1';" : "PBT_SEED=1 ");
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

  test.skipIf(process.platform !== "win32")(
    "PowerShell parses printed $env assignments and single-quoted arguments verbatim",
    () => {
      const trickyName =
        '-1 it\'s it\u2019s \u2018ok\u2019 \u201A\u201B a"b" c a+b (c); $env:PATH | &';
      const token = "tpbt2_probe-token_123";
      const probeScript =
        "console.log(JSON.stringify({replay:process.env.PBT_REPLAY,seed:process.env.PBT_SEED,nodeOptions:process.env.NODE_OPTIONS,extra:process.env.PBT_EXTRA,argv:process.argv.slice(1)}))";
      const expectedPattern = testNameFilterPattern(trickyName, "win32");

      const replayCmd = formatEnvCommand(
        "PBT_REPLAY",
        token,
        formatEnvCommand(
          "NODE_OPTIONS",
          "--experimental-vm-modules",
          testNameFilteredCommand(`node -e '${probeScript}' --`, trickyName, "-t", "win32"),
          "win32",
        ),
        "win32",
      );
      expect(replayCmd).not.toContain('"');
      const replayRes = runPrinted(replayCmd);
      expect(replayRes.status).toBe(0);
      const replayParsed = JSON.parse(replayRes.stdout.trim()) as {
        replay: string;
        nodeOptions: string;
        argv: string[];
      };
      expect(replayParsed).toEqual({
        replay: token,
        nodeOptions: "--experimental-vm-modules",
        argv: ["-t=" + expectedPattern],
      });
      const receivedPattern = replayParsed.argv[0]!.slice("-t=".length);
      expect(new RegExp(receivedPattern).test(trickyName)).toBe(true);
      expect(new RegExp(receivedPattern).test(trickyName.replace(/"/g, ""))).toBe(false);

      const trickyEnvValue = "--flag='a b' it's it\u2019s $env:PATH ; | &";
      const seedAndExtraCmd = formatEnvCommand(
        "PBT_SEED",
        "42",
        formatEnvCommand(
          "PBT_EXTRA",
          trickyEnvValue,
          testNameFilteredCommand(
            `node -e '${probeScript}' --`,
            trickyName,
            "--test-name-pattern",
            "win32",
          ),
          "win32",
        ),
        "win32",
      );
      const seedRes = runPrinted(seedAndExtraCmd);
      expect(seedRes.status).toBe(0);
      expect(JSON.parse(seedRes.stdout.trim())).toEqual({
        seed: "42",
        extra: trickyEnvValue,
        argv: ["--test-name-pattern=" + expectedPattern],
      });

      // Standalone `--%` is passed as `@('--%')` so PowerShell's stop-parsing binder does not
      // swallow it or split following args, while `$env:` assignments keep a plain string `'--%'`.
      const stopParsingCmd = formatEnvCommand(
        "PBT_EXTRA",
        "--%",
        `node -e '${probeScript}' -- ${shellQuote("--%", "win32")} ${shellQuote("a b", "win32")} --conditions='--%'`,
        "win32",
      );
      expect(stopParsingCmd).toStartWith("$env:PBT_EXTRA='--%'; ");
      expect(stopParsingCmd).toContain("@('--%') 'a b' --conditions='--%'");
      const stopParsingRes = runPrinted(stopParsingCmd);
      expect(stopParsingRes.status).toBe(0);
      expect(JSON.parse(stopParsingRes.stdout.trim())).toEqual({
        extra: "--%",
        argv: ["--%", "a b", "--conditions=--%"],
      });
    },
    30_000,
  );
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

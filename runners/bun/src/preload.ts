/**
 * Outer `bun test` preload for `@tear/bun-runner`.
 *
 * Configure in `bunfig.toml`:
 *
 * ```toml
 * [test]
 * preload = ["@tear/bun-runner/preload"]
 * ```
 *
 * IMPORTANT: This module intentionally has ZERO static `node:*` or `@tear/host/*`
 * imports at top level so when Bun loads `bunfig.toml` preloads inside a `tear det exec`
 * worker (`TEAR_BUN_WORKER=1`), `@tear/host/preload` and `@tear/host/preload-builtins`
 * run BEFORE any `node:*` ESM namespace is linked and BEFORE subsequent user preloads.
 */

const MODULE_EXT = import.meta.url.endsWith(".ts") ? ".ts" : ".js";

if (process.env["TEAR_BUN_WORKER"] === "1") {
  // Synchronous require() keeps preload evaluation synchronous in Bun while ensuring
  // ZERO static node:* ESM namespaces are linked before @tear/host/preload-builtins runs.
  require("@tear/host/preload");
  require("@tear/host/preload-builtins");
  require(`./worker-preload${MODULE_EXT}`);
} else {
  const { spawn, spawnSync } = require("node:child_process") as typeof import("node:child_process");
  const fs = require("node:fs") as typeof import("node:fs");
  const path = require("node:path") as typeof import("node:path");
  const { fileURLToPath } = require("node:url") as typeof import("node:url");
  const {
    TEAR_DEFAULT_EPOCH_NS,
    TEAR_NET_STRICT,
    buildDetExecArgs,
    cleanupWorkerSandbox,
    createWorkerSandbox,
    findTearBinary,
    resolvePlaywrightBrowsersPath,
    resolveTearDetEnv,
    virtualPidForFile,
  } = require("@tear/host/dst") as typeof import("@tear/host/dst");
  const { shouldIsolateInTear } = require(`./detect${MODULE_EXT}`) as typeof import("./detect.ts");
  const { parseJUnitXml } = require(`./junit${MODULE_EXT}`) as typeof import("./junit.ts");

  type ChildProcess = import("node:child_process").ChildProcess;
  type TearDetEnv = import("@tear/host/dst").TearDetEnv;
  type WorkerSandbox = import("@tear/host/dst").WorkerSandbox;
  type JUnitTestCase = import("./junit.ts").JUnitTestCase;

  const DEFAULT_WATCHDOG_MS = 60_000;
  const SIGKILL_GRACE_MS = 2_000;
  const WORKER_PRELOAD_PATH = fileURLToPath(new URL(`./worker-preload${MODULE_EXT}`, import.meta.url));
  const HOST_PRELOAD_PATH = require.resolve("@tear/host/preload");
  const HOST_PRELOAD_BUILTINS_PATH = require.resolve("@tear/host/preload-builtins");

  interface ActiveWorkerHandle {
    readonly child: ChildProcess;
    readonly sandbox: WorkerSandbox;
    cleaned: boolean;
  }

  const activeWorkers = new Set<ActiveWorkerHandle>();
  let signalHooksInstalled = false;

  const parseSuiteSeed = (): bigint => {
    const raw = process.env["TEAR_DST_SEED"]?.trim();
    if (raw && raw.length > 0) {
      return BigInt.asUintN(64, BigInt(raw));
    }
    return 1n;
  };

  const parseEpochNs = (): bigint => {
    const raw = process.env["TEAR_DST_EPOCH_NS"]?.trim();
    if (raw && raw.length > 0) {
      return BigInt(raw);
    }
    return TEAR_DEFAULT_EPOCH_NS;
  };

  const parseWatchdogMs = (): number => {
    const raw = process.env["TEAR_DST_WATCHDOG_MS"]?.trim();
    if (raw && raw.length > 0) {
      const n = Number(raw);
      if (Number.isFinite(n) && n > 0) return n;
    }
    return DEFAULT_WATCHDOG_MS;
  };

  const findLinuxWorkerDescendants = (rootPid: number | undefined, sandboxRoot: string | undefined): number[] => {
    if (process.platform !== "linux") return [];
    const targets = new Set<number>();
    const childrenByPpid = new Map<number, number[]>();
    let entries: string[];
    try {
      entries = fs.readdirSync("/proc");
    } catch {
      return [];
    }
    const selfPid = process.pid;
    for (const entry of entries) {
      if (!/^\d+$/.test(entry)) continue;
      const p = Number(entry);
      if (!Number.isSafeInteger(p) || p <= 1 || p === selfPid) continue;
      if (rootPid !== undefined) {
        try {
          const stat = fs.readFileSync(`/proc/${p}/stat`, "utf8");
          const closeParen = stat.lastIndexOf(")");
          if (closeParen !== -1) {
            const rest = stat.slice(closeParen + 2).split(" ");
            const ppid = Number(rest[1]);
            if (Number.isSafeInteger(ppid) && ppid > 0) {
              let list = childrenByPpid.get(ppid);
              if (!list) {
                list = [];
                childrenByPpid.set(ppid, list);
              }
              list.push(p);
            }
          }
        } catch {
          // Process exited concurrently.
        }
      }
      if (sandboxRoot && sandboxRoot.length > 0) {
        try {
          const env = fs.readFileSync(`/proc/${p}/environ`, "utf8");
          if (env.includes(`${sandboxRoot}/`) || env.includes(`${sandboxRoot}\0`)) {
            targets.add(p);
          }
        } catch {
          // Permission denied or exited.
        }
      }
    }
    if (rootPid !== undefined) {
      const queue: number[] = [rootPid];
      while (queue.length > 0) {
        const cur = queue.pop()!;
        const kids = childrenByPpid.get(cur);
        if (!kids) continue;
        for (const kid of kids) {
          if (!targets.has(kid)) {
            targets.add(kid);
            queue.push(kid);
          }
        }
      }
      targets.delete(rootPid);
    }
    return [...targets];
  };

  const signalWorkerTree = (child: ChildProcess, signal: NodeJS.Signals, sandboxRoot?: string): void => {
    const pid = child.pid;
    if (process.platform === "win32") {
      if (signal === "SIGKILL" && pid !== undefined) {
        try {
          spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], {
            stdio: "ignore",
            windowsHide: true,
          });
        } catch {
          // Fall through.
        }
      }
      try {
        child.kill(signal);
      } catch {
        // Already exited.
      }
      return;
    }

    const descendants = findLinuxWorkerDescendants(pid, sandboxRoot);
    if (pid !== undefined) {
      try {
        process.kill(-pid, signal);
      } catch {
        // Process group already gone or not leader.
      }
    }
    try {
      child.kill(signal);
    } catch {
      // Already exited.
    }
    for (const descPid of descendants) {
      try {
        process.kill(-descPid, signal);
      } catch {
        // Ignore.
      }
      try {
        process.kill(descPid, signal);
      } catch {
        // Ignore.
      }
    }
  };

  const cleanupWorkerHandle = (handle: ActiveWorkerHandle): void => {
    activeWorkers.delete(handle);
    if (handle.cleaned) return;
    handle.cleaned = true;
    signalWorkerTree(handle.child, "SIGKILL", handle.sandbox.root);
    handle.child.stdout?.destroy();
    handle.child.stderr?.destroy();
    cleanupWorkerSandbox(handle.sandbox);
  };

  const installSignalHooks = (): void => {
    if (signalHooksInstalled) return;
    signalHooksInstalled = true;
    const cleanupAll = (): void => {
      for (const handle of [...activeWorkers]) {
        cleanupWorkerHandle(handle);
      }
      activeWorkers.clear();
    };
    process.once("exit", cleanupAll);
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      process.prependOnceListener(sig, () => {
        cleanupAll();
        if (process.listenerCount(sig) === 0) {
          process.kill(process.pid, sig);
        }
      });
    }
  };

  interface WorkerRunResult {
    readonly exitCode: number | null;
    readonly signal: NodeJS.Signals | null;
    readonly timedOut: boolean;
    readonly watchdogMs: number;
    readonly stdout: string;
    readonly stderr: string;
    readonly junitXml: string | null;
  }

  let cachedDetEnv: TearDetEnv | null = null;
  let cachedDetKey: string | null = null;

  const getDetEnv = (root: string, suiteSeed: bigint): TearDetEnv => {
    const tearBin = findTearBinary(root);
    const key = `${tearBin}\0${suiteSeed}`;
    if (cachedDetEnv !== null && cachedDetKey === key) {
      return cachedDetEnv;
    }
    cachedDetEnv = resolveTearDetEnv({
      tearBin,
      engine: "bun",
      seed: suiteSeed,
      net: "loopback",
    });
    cachedDetKey = key;
    return cachedDetEnv;
  };

  const runIsolatedDstFile = async (filePath: string): Promise<WorkerRunResult> => {
    installSignalHooks();
    const root = process.env["TEAR_DST_ROOT"] || process.cwd();
    const relFile = path.relative(path.resolve(root), path.resolve(filePath)).replace(/\\/g, "/");
    const suiteSeed = parseSuiteSeed();
    const epochNs = parseEpochNs();
    const watchdogMs = parseWatchdogMs();
    const noNamespaces = process.env["TEAR_DST_NO_NAMESPACES"] === "1";
    const detEnv = getDetEnv(root, suiteSeed);

    const sandbox = createWorkerSandbox({
      suiteSeed,
      relFile,
      epochNs,
      vpid: virtualPidForFile(relFile),
      netStrict: TEAR_NET_STRICT.EXTERNAL,
    });

    const junitPath = path.join(sandbox.root, "junit.xml");
    const pwBrowsersPath = resolvePlaywrightBrowsersPath(process.env);
    const workerEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...(pwBrowsersPath !== undefined && !process.env["PLAYWRIGHT_BROWSERS_PATH"]
        ? { PLAYWRIGHT_BROWSERS_PATH: pwBrowsersPath }
        : {}),
      TEAR_BUN_WORKER: "1",
      TEAR_BUN_FILE: filePath,
      TEAR_DST_ROOT: root,
      TEAR_DST_SEED: String(suiteSeed),
      TEAR_DST_EPOCH_NS: String(epochNs),
      TEAR_DST_FAIL_ON_LEAKED_TIMERS: process.env["TEAR_DST_FAIL_ON_LEAKED_TIMERS"] === "1" ? "1" : "0",
    };

    const stripKeys = new Set([
      "TEAR_SEED",
      "NODE_OPTIONS",
      "LD_PRELOAD",
      "LD_AUDIT",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_FORCE_FLAT_NAMESPACE",
      "TEAR_SAVED_DYLD_INSERT",
    ]);
    if (process.platform === "win32") {
      for (const k of Object.keys(workerEnv)) {
        if (stripKeys.has(k.toUpperCase())) delete workerEnv[k];
      }
    } else {
      for (const k of stripKeys) {
        delete workerEnv[k];
      }
    }

    const detArgs = buildDetExecArgs(detEnv, sandbox, {
      nodePath: process.execPath,
      extraExecArgv: [
        "test",
        "--timeout=0",
        "--preload",
        HOST_PRELOAD_PATH,
        "--preload",
        HOST_PRELOAD_BUILTINS_PATH,
        "--preload",
        WORKER_PRELOAD_PATH,
        "--reporter=junit",
        `--reporter-outfile=${junitPath}`,
        filePath,
      ],
      net: "loopback",
      noNamespaces,
    });

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let exitCode: number | null = null;
    let signal: NodeJS.Signals | null = null;
    let junitXml: string | null = null;
    let handle: ActiveWorkerHandle | null = null;

    try {
      const child = spawn(detEnv.tearBin, detArgs, {
        cwd: root,
        env: workerEnv,
        stdio: ["ignore", "pipe", "pipe"],
        detached: process.platform !== "win32",
      });
      handle = { child, sandbox, cleaned: false };
      activeWorkers.add(handle);

      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      });

      await new Promise<void>((resolve, reject) => {
        let killTimer: ReturnType<typeof setTimeout> | null = null;
        const watchdogTimer = setTimeout(() => {
          timedOut = true;
          signalWorkerTree(child, "SIGTERM", sandbox.root);
          killTimer = setTimeout(() => {
            signalWorkerTree(child, "SIGKILL", sandbox.root);
            child.stdout?.destroy();
            child.stderr?.destroy();
          }, SIGKILL_GRACE_MS);
          killTimer.unref?.();
        }, watchdogMs);
        watchdogTimer.unref?.();

        const cleanupTimers = (): void => {
          clearTimeout(watchdogTimer);
          if (killTimer !== null) clearTimeout(killTimer);
        };

        child.once("error", (err) => {
          cleanupTimers();
          reject(err);
        });
        // Reap descendant tree on "exit" (NOT "close") so leaked grandchildren
        // holding inherited stdio pipes cannot stall a finished test until watchdogMs.
        child.once("exit", (code, sig) => {
          exitCode = code;
          signal = sig;
          signalWorkerTree(child, "SIGKILL", sandbox.root);
          if (sig !== null || timedOut) {
            child.stdout?.destroy();
            child.stderr?.destroy();
          }
        });
        child.once("close", (code, sig) => {
          cleanupTimers();
          if (exitCode === null) exitCode = code;
          if (signal === null) signal = sig;
          resolve();
        });
      });

      try {
        if (fs.existsSync(junitPath)) {
          junitXml = fs.readFileSync(junitPath, "utf8");
        }
      } catch {
        junitXml = null;
      }
    } finally {
      if (handle !== null) {
        cleanupWorkerHandle(handle);
      } else {
        cleanupWorkerSandbox(sandbox);
      }
    }

    return { exitCode, signal, timedOut, watchdogMs, stdout, stderr, junitXml };
  };

  const formatFailureMessage = (tc: JUnitTestCase): string => {
    if (tc.failureBody && tc.failureBody.length > 0) {
      return tc.failureBody;
    }
    if (tc.failureMessage && tc.failureMessage.length > 0) {
      return tc.failureType ? `${tc.failureType}: ${tc.failureMessage}` : tc.failureMessage;
    }
    return `Test "${tc.name}" failed inside tear DST worker`;
  };

  const formatWorkerCrashDetail = (res: WorkerRunResult): string => {
    const lines: string[] = [];
    if (res.timedOut) {
      lines.push(`@tear/bun-runner watchdog timeout: worker exceeded TEAR_DST_WATCHDOG_MS=${res.watchdogMs}ms`);
    } else {
      lines.push(
        `@tear/bun-runner worker exited abnormally (code=${String(res.exitCode)}, signal=${String(res.signal)})`,
      );
    }
    const combined = [res.stderr.trim(), res.stdout.trim()].filter((s) => s.length > 0).join("\n");
    if (combined.length > 0) {
      lines.push(combined.slice(-4000));
    }
    return lines.join("\n\n");
  };

  interface SuiteNode {
    readonly name: string;
    readonly children: Map<string, SuiteNode>;
    readonly cases: JUnitTestCase[];
  }

  const createSuiteNode = (name: string): SuiteNode => ({
    name,
    children: new Map(),
    cases: [],
  });

  const synthesizeBunTestModule = (filePath: string, res: WorkerRunResult): string => {
    const baseName = path.basename(filePath);
    const lines: string[] = ['import { describe, test } from "bun:test";'];

    if (res.timedOut) {
      const msg = formatWorkerCrashDetail(res);
      lines.push(
        `test(${JSON.stringify(`${baseName} (watchdog timeout)`)}, () => { throw new Error(${JSON.stringify(msg)}); });`,
      );
      return lines.join("\n") + "\n";
    }

    const parsed = res.junitXml !== null ? parseJUnitXml(res.junitXml) : { cases: [] };
    const cases = parsed.cases;

    if (cases.length === 0) {
      // A 0-test DST file that exited cleanly (e.g. platform-guarded suite) must not fail.
      if (res.exitCode === 0 && res.signal === null) {
        return "export {};\n";
      }
      const msg = formatWorkerCrashDetail(res);
      lines.push(
        `test(${JSON.stringify(baseName)}, () => { throw new Error(${JSON.stringify(msg)}); });`,
      );
      return lines.join("\n") + "\n";
    }

    const rootNode = createSuiteNode("");
    let anyFailed = false;
    for (const tc of cases) {
      if (tc.status === "fail") anyFailed = true;
      let node = rootNode;
      const suitePath = tc.suites.length > 0 ? tc.suites : tc.classname ? [tc.classname] : [];
      for (const sName of suitePath) {
        let next = node.children.get(sName);
        if (!next) {
          next = createSuiteNode(sName);
          node.children.set(sName, next);
        }
        node = next;
      }
      node.cases.push(tc);
    }

    const emitCase = (tc: JUnitTestCase, indent: string): void => {
      if (tc.status === "todo") {
        lines.push(`${indent}test.todo(${JSON.stringify(tc.name)}, () => {});`);
      } else if (tc.status === "skip") {
        lines.push(`${indent}test.skip(${JSON.stringify(tc.name)}, () => {});`);
      } else if (tc.status === "pass") {
        lines.push(`${indent}test(${JSON.stringify(tc.name)}, () => {});`);
      } else {
        const msg = formatFailureMessage(tc);
        lines.push(
          `${indent}test(${JSON.stringify(tc.name)}, () => { throw new Error(${JSON.stringify(msg)}); });`,
        );
      }
    };

    const emitNode = (node: SuiteNode, indent: string): void => {
      for (const tc of node.cases) {
        emitCase(tc, indent);
      }
      for (const child of node.children.values()) {
        lines.push(`${indent}describe(${JSON.stringify(child.name)}, () => {`);
        emitNode(child, `${indent}  `);
        lines.push(`${indent}});`);
      }
    };

    emitNode(rootNode, "");

    if (!anyFailed && (res.exitCode !== 0 || res.signal !== null)) {
      const msg = formatWorkerCrashDetail(res);
      lines.push(
        `test(${JSON.stringify(`${baseName} (worker exit)`)}, () => { throw new Error(${JSON.stringify(msg)}); });`,
      );
    }

    return lines.join("\n") + "\n";
  };

  Bun.plugin({
    name: "tear-bun-runner",
    setup(build) {
      // Use onResolve with a dedicated namespace ONLY for matched DST test entrypoints
      // so plain tests and coexisting Bun.plugin preloads (e.g. Solid JSX) are untouched.
      build.onResolve({ filter: /\.(?:test|spec)\.[cm]?[jt]sx?$/ }, (args) => {
        if (args.importer) return undefined;
        const filePath = path.isAbsolute(args.path)
          ? args.path
          : path.resolve(args.resolveDir || process.cwd(), args.path);
        let src: string;
        try {
          src = fs.readFileSync(filePath, "utf8");
        } catch {
          return undefined;
        }
        if (!shouldIsolateInTear(src, filePath)) {
          return undefined;
        }
        return { path: filePath, namespace: "tear-dst" };
      });

      build.onLoad({ filter: /.*/, namespace: "tear-dst" }, async (args) => {
        const res = await runIsolatedDstFile(args.path);
        if (process.env["TEAR_BUN_VERBOSE"] === "1" && res.exitCode === 0) {
          if (res.stdout.trim().length > 0) process.stdout.write(res.stdout);
          if (res.stderr.trim().length > 0) process.stderr.write(res.stderr);
        }
        return {
          contents: synthesizeBunTestModule(args.path, res),
          loader: "ts",
        };
      });
    },
  });
}

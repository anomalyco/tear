/**
 * Parent-side launcher helpers shared by `@tear/jest-runner` and `@tear/vitest-pool`.
 * Pure Node built-ins only so it runs identically under Node 26 native TypeScript and Bun.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import {
  TEAR_DEFAULT_EPOCH_NS,
  TEAR_MODE,
  TEAR_NET_STRICT,
  initTearShmFile,
} from "../system/tear-shm.ts";

const FNV_OFFSET_BASIS_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = (1n << 64n) - 1n;

/** 64-bit FNV-1a hash over UTF-8 bytes of `input`. */
export function fnv1a64(input: string): bigint {
  let h = FNV_OFFSET_BASIS_64;
  for (const b of new TextEncoder().encode(input)) {
    h ^= BigInt(b);
    h = (h * FNV_PRIME_64) & MASK_64;
  }
  return h;
}

/** Deterministic virtual PID in `10000..59999` derived from a test file's relative path. */
export function virtualPidForFile(relFile: string): bigint {
  return 10000n + (fnv1a64(relFile) % 50000n);
}

/**
 * Resolves Playwright's browser cache directory from the parent process's real `HOME` /
 * `XDG_CACHE_HOME` / `LOCALAPPDATA` BEFORE `tear det exec --home` redirects `HOME` to an
 * ephemeral worker sandbox directory.
 */
export function resolvePlaywrightBrowsersPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
): string | undefined {
  const explicit = env["PLAYWRIGHT_BROWSERS_PATH"]?.trim();
  if (explicit && explicit.length > 0) return explicit;
  const home = env["HOME"] || env["USERPROFILE"] || os.homedir();
  if (platform === "darwin") {
    return home ? path.join(home, "Library", "Caches", "ms-playwright") : undefined;
  }
  if (platform === "win32") {
    const localAppData = env["LOCALAPPDATA"] || (home ? path.join(home, "AppData", "Local") : "");
    return localAppData ? path.join(localAppData, "ms-playwright") : undefined;
  }
  const cacheHome = env["XDG_CACHE_HOME"] || (home ? path.join(home, ".cache") : "");
  return cacheHome ? path.join(cacheHome, "ms-playwright") : undefined;
}

const PLATFORM_CLI_PACKAGES: Readonly<Record<string, { readonly dirName: string; readonly binName: string }>> = {
  "linux-x64": { dirName: "tear-cli-linux-x64", binName: "tear" },
  "linux-arm64": { dirName: "tear-cli-linux-arm64", binName: "tear" },
  "darwin-arm64": { dirName: "tear-cli-darwin-arm64", binName: "tear" },
  "darwin-x64": { dirName: "tear-cli-darwin-x64", binName: "tear" },
  "win32-x64": { dirName: "tear-cli-win32-x64", binName: "tear.exe" },
  "win32-arm64": { dirName: "tear-cli-win32-arm64", binName: "tear.exe" },
};

export interface FindTearBinaryOptions {
  readonly platform?: string;
  readonly arch?: string;
  readonly libc?: string;
}

function isExecutableFile(filePath: string, platform: string = process.platform): boolean {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform !== "win32" && process.platform !== "win32") {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function isMuslLinux(): boolean {
  if (process.platform !== "linux") return false;
  try {
    const report = (
      process as { report?: { getReport?: () => { header?: { glibcVersionRuntime?: unknown } } } }
    ).report?.getReport?.();
    const header = report && typeof report === "object" ? report.header : undefined;
    if (header && typeof header === "object") {
      return !(typeof header.glibcVersionRuntime === "string" && header.glibcVersionRuntime.length > 0);
    }
  } catch {
    // Fall through to filesystem check.
  }
  try {
    if (fs.existsSync("/etc/alpine-release")) return true;
    return fs.readdirSync("/lib").some((name) => name.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

function shouldUsePrebuiltPlatformPkg(platform: string, libc?: string): boolean {
  if (platform !== "linux") return true;
  if (typeof libc === "string") {
    return libc.trim().toLowerCase() !== "musl";
  }
  return !isMuslLinux();
}

function resolvePlatformPkgViaRequire(
  anchor: string | URL,
  pkgSpec: string,
  platform: string,
): string | null {
  try {
    const req = createRequire(anchor);
    try {
      const resolved = req.resolve(pkgSpec);
      if (isExecutableFile(resolved, platform)) return resolved;
    } catch {
      // Fall through to resolving via the `tear` meta-package (pnpm strict isolation).
    }
    let tearAnchor: string | null = null;
    for (const metaSpec of ["@anomaly/tear/package.json", "@anomaly/tear"]) {
      try {
        tearAnchor = req.resolve(metaSpec);
        break;
      } catch {
        // Try next specifier.
      }
    }
    if (tearAnchor !== null) {
      const fromTear = createRequire(tearAnchor);
      const resolved = fromTear.resolve(pkgSpec);
      if (isExecutableFile(resolved, platform)) return resolved;
    }
  } catch {
    // Not resolvable from this anchor.
  }
  return null;
}

/**
 * Locates the `tear` CLI binary:
 * 1. `process.env.TEAR_BIN`
 * 2. Native platform package `@anomaly/tear-cli-<platform>-<arch>/bin/tear[.exe]` (walking upward from `fromDir`
 *    and via Node module resolution — skipped on musl Linux; avoids Windows `.cmd` shims that trigger `EINVAL`)
 * 3. Nearest `node_modules/.bin/tear[.exe]` walking upward from `fromDir` (default `process.cwd()`)
 * 4. Transitive `@anomaly/tear-cli-<platform>-<arch>/bin/tear[.exe]` resolved from `import.meta.url` (pnpm transitive installs)
 * 5. First executable `tear[.exe]` on `PATH`
 * 6. Fallback `"tear"` (or `"tear.exe"` on Windows)
 */
export function findTearBinary(
  fromDir: string = process.cwd(),
  opts: FindTearBinaryOptions = {},
): string {
  const fromEnv = process.env["TEAR_BIN"]?.trim();
  if (fromEnv && fromEnv.length > 0) return fromEnv;

  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const resolvedFromDir = path.resolve(fromDir);

  const key = `${platform}-${arch}`;
  const platformPkg =
    shouldUsePrebuiltPlatformPkg(platform, opts.libc) &&
    Object.prototype.hasOwnProperty.call(PLATFORM_CLI_PACKAGES, key)
      ? PLATFORM_CLI_PACKAGES[key]
      : undefined;

  if (platformPkg) {
    let dir = resolvedFromDir;
    for (;;) {
      const candidate = path.join(dir, "node_modules", "@anomaly", platformPkg.dirName, "bin", platformPkg.binName);
      if (isExecutableFile(candidate, platform)) return candidate;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }

    const pkgSpec = `@anomaly/${platformPkg.dirName}/bin/${platformPkg.binName}`;
    const fromProject = resolvePlatformPkgViaRequire(
      path.join(resolvedFromDir, "__tear_resolve__.cjs"),
      pkgSpec,
      platform,
    );
    if (fromProject !== null) return fromProject;
  }

  // On Windows, never return .cmd/.bat shims: execFileSync / fork({ execPath }) reject them with EINVAL without shell: true.
  const binNames = platform === "win32" ? ["tear.exe"] : ["tear"];

  let dir = resolvedFromDir;
  for (;;) {
    for (const binName of binNames) {
      const candidate = path.join(dir, "node_modules", ".bin", binName);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  if (platformPkg) {
    const pkgSpec = `@anomaly/${platformPkg.dirName}/bin/${platformPkg.binName}`;
    const fromSelf = resolvePlatformPkgViaRequire(import.meta.url, pkgSpec, platform);
    if (fromSelf !== null) return fromSelf;
  }

  const pathEnv = process.env["PATH"] ?? "";
  for (const entry of pathEnv.split(path.delimiter)) {
    if (!entry) continue;
    for (const binName of binNames) {
      const candidate = path.join(entry, binName);
      if (isExecutableFile(candidate, platform)) return candidate;
    }
  }

  return platform === "win32" ? "tear.exe" : "tear";
}

export type DetEngine = "node" | "bun";
export type DetNetMode = "loopback" | "strict" | "inherit";

export interface ResolveTearDetEnvOptions {
  readonly tearBin?: string;
  readonly engine?: DetEngine;
  readonly seed: bigint;
  readonly net?: DetNetMode;
}

export interface TearDetEnv {
  readonly tearBin: string;
  readonly engine: DetEngine;
  readonly seed: bigint;
  readonly net: DetNetMode;
  readonly env: Record<string, string>;
  /** Engine flags returned by `tear det env` (`prependArgs`). `tear det exec` injects these itself. */
  readonly prependArgs: string[];
  /** Alias of `prependArgs` for callers expecting `execArgv`. */
  readonly execArgv: string[];
  readonly detLib?: string;
  readonly auditLib?: string;
  readonly tearSpawn?: string;
  readonly raw: Record<string, unknown>;
}

/**
 * Resolves Ring 0/1/2 launch parameters once per suite by invoking:
 * `tear det env --engine <engine> --seed <seed> --net <net> --json`.
 */
export function resolveTearDetEnv(opts: ResolveTearDetEnvOptions): TearDetEnv {
  const tearBin = opts.tearBin ?? findTearBinary();
  const engine: DetEngine = opts.engine ?? "node";
  const net: DetNetMode = opts.net ?? "loopback";
  const seed = BigInt.asUintN(64, opts.seed);
  const stdout = execFileSync(
    tearBin,
    ["det", "env", "--engine", engine, "--seed", String(seed), "--net", net, "--json"],
    { encoding: "utf8" },
  );
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  const envObj = parsed["env"];
  const env: Record<string, string> = {};
  if (envObj !== null && typeof envObj === "object" && !Array.isArray(envObj)) {
    for (const [k, v] of Object.entries(envObj as Record<string, unknown>)) {
      if (typeof v === "string") env[k] = v;
    }
  }
  const argvCandidate =
    parsed["prependArgs"] ??
    parsed["prepend_args"] ??
    parsed["execArgv"] ??
    parsed["exec_argv"] ??
    parsed["node_flags"] ??
    parsed["flags"];
  const prependArgs = Array.isArray(argvCandidate)
    ? argvCandidate.filter((a): a is string => typeof a === "string")
    : [];
  const detLibRaw = parsed["detLib"] ?? parsed["det_lib"];
  const detLib = typeof detLibRaw === "string" && detLibRaw.length > 0 ? detLibRaw : undefined;
  const auditLibRaw = parsed["auditLib"] ?? parsed["audit_lib"];
  const auditLib = typeof auditLibRaw === "string" && auditLibRaw.length > 0 ? auditLibRaw : undefined;
  const tearSpawnRaw = parsed["tearSpawn"] ?? parsed["tear_spawn"];
  const tearSpawn = typeof tearSpawnRaw === "string" && tearSpawnRaw.length > 0 ? tearSpawnRaw : undefined;

  return {
    tearBin,
    engine,
    seed,
    net,
    env,
    prependArgs,
    execArgv: prependArgs,
    ...(detLib !== undefined ? { detLib } : {}),
    ...(auditLib !== undefined ? { auditLib } : {}),
    ...(tearSpawn !== undefined ? { tearSpawn } : {}),
    raw: parsed,
  };
}

export interface CreateWorkerSandboxOptions {
  readonly suiteSeed: bigint;
  readonly relFile: string;
  readonly epochNs?: bigint;
  readonly vpid?: bigint;
  readonly netStrict?: number;
}

export interface WorkerSandbox {
  readonly root: string;
  readonly shmPath: string;
  readonly dataDir: string;
  readonly homeDir: string;
  readonly sharedDir: string;
  readonly vpid: bigint;
  readonly epochNs: bigint;
}

/**
 * Creates an ephemeral per-worker sandbox directory with a freshly initialized 4 KB `tear.shm`
 * in `TEAR_MODE_PATCH`, `mono_base_ns = 0n`, and `net_strict = TEAR_NET_STRICT.EXTERNAL` (1).
 */
function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    return code === "EPERM";
  }
}

const claimedSandboxRoots = new Set<string>();

const FRESH_SANDBOX_GRACE_MS = 5_000;
const MAX_CANONICAL_SANDBOX_SLOTS = 64;

function claimCanonicalSandboxRoot(relFile: string): string {
  const tmpDir = os.tmpdir();
  const hashHex = fnv1a64(relFile).toString(16).padStart(16, "0");
  for (let slot = 0; slot < MAX_CANONICAL_SANDBOX_SLOTS; slot++) {
    const candidate =
      slot === 0
        ? path.join(tmpDir, `tear-dst-${hashHex}`)
        : path.join(tmpDir, `tear-dst-${hashHex}-${slot}`);
    const lockPath = path.join(candidate, ".lock");
    if (claimedSandboxRoots.has(candidate)) continue;
    for (let attempt = 0; attempt < 2; attempt++) {
      // Prepare a staging directory containing .lock and data/ BEFORE publishing to `candidate`.
      // On POSIX, rename(2) over a non-empty directory fails atomically with ENOTEMPTY/EEXIST,
      // guaranteeing `.lock` already exists at the instant `candidate` becomes visible.
      const staging = fs.mkdtempSync(path.join(tmpDir, "tear-dst-stage-"));
      try {
        try {
          fs.chmodSync(staging, 0o700);
        } catch {
          // Best-effort mode hardening (e.g. Windows).
        }
        fs.mkdirSync(path.join(staging, "data"), { recursive: true });
        fs.writeFileSync(path.join(staging, ".lock"), String(process.pid), "utf8");
        fs.renameSync(staging, candidate);
        claimedSandboxRoots.add(candidate);
        return candidate;
      } catch (err) {
        try {
          fs.rmSync(staging, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup of failed staging dir.
        }
        const code = (err as NodeJS.ErrnoException).code;
        if (code !== "EEXIST" && code !== "ENOTEMPTY" && code !== "EPERM" && code !== "EACCES") break;
        // If a previous crashed process left this directory behind, reclaim it cleanly.
        let ownerAlive = false;
        try {
          const ownerPid = Number(fs.readFileSync(lockPath, "utf8").trim());
          ownerAlive = isPidAlive(ownerPid);
        } catch (lockErr) {
          if ((lockErr as NodeJS.ErrnoException).code === "ENOENT") {
            try {
              const stat = fs.statSync(candidate);
              if (Date.now() - stat.mtimeMs < FRESH_SANDBOX_GRACE_MS) {
                ownerAlive = true;
              }
            } catch {
              // Candidate disappeared concurrently; fall through to retry.
            }
          }
        }
        if (ownerAlive) break;
        try {
          fs.rmSync(candidate, { recursive: true, force: true });
        } catch {
          break;
        }
      }
    }
  }
  const fallback = fs.mkdtempSync(path.join(tmpDir, "tear-dst-"));
  claimedSandboxRoots.add(fallback);
  try {
    fs.writeFileSync(path.join(fallback, ".lock"), String(process.pid), "utf8");
  } catch {
    // Best-effort lock marker.
  }
  return fallback;
}

export function createWorkerSandbox(opts: CreateWorkerSandboxOptions): WorkerSandbox {
  const root = claimCanonicalSandboxRoot(opts.relFile);
  const dataDir = path.join(root, "data");
  const homeDir = path.join(root, "home");
  const sharedDir = path.join(root, "shared");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(sharedDir, { recursive: true });

  const shmPath = path.join(root, "tear.shm");
  const vpid = opts.vpid ?? virtualPidForFile(opts.relFile);
  const epochNs = opts.epochNs ?? TEAR_DEFAULT_EPOCH_NS;
  const netStrict = opts.netStrict ?? TEAR_NET_STRICT.EXTERNAL;
  const seed = BigInt.asUintN(64, opts.suiteSeed);

  initTearShmFile(shmPath, {
    epochNs,
    seed,
    mode: TEAR_MODE.PATCH,
    netStrict,
    vpid,
    monoBaseNs: 0n,
  });

  return { root, shmPath, dataDir, homeDir, sharedDir, vpid, epochNs };
}

export interface BuildDetExecArgsOptions {
  readonly nodePath?: string;
  readonly preload?: string;
  readonly extraExecArgv?: readonly string[];
  readonly net?: DetNetMode;
  readonly noNamespaces?: boolean;
}

/**
 * Produces the `["det", "exec", ...]` argv array for `child_process.fork` with
 * `{ execPath: detEnv.tearBin, execArgv }`.
 *
 * Note: `tear det exec --engine <engine> --seed <seed>` injects `prependArgs` itself, so
 * `detEnv.prependArgs` are NOT duplicated after `--`.
 */
export function buildDetExecArgs(
  detEnv: TearDetEnv,
  sandbox: WorkerSandbox,
  opts: BuildDetExecArgsOptions = {},
): string[] {
  const args: string[] = [
    "det",
    "exec",
    "--engine",
    detEnv.engine,
    "--seed",
    String(BigInt.asUintN(64, detEnv.seed)),
    "--net",
    opts.net ?? detEnv.net,
    "--shm",
    sandbox.shmPath,
    "--data-dir",
    sandbox.dataDir,
    "--home",
    sandbox.homeDir,
    "--shared-dir",
    sandbox.sharedDir,
    "--vpid",
    String(sandbox.vpid),
  ];
  if (opts.noNamespaces === true) {
    args.push("--no-namespaces");
  }
  args.push("--", opts.nodePath ?? process.execPath);
  if (opts.preload) {
    args.push("--import", opts.preload);
  }
  if (opts.extraExecArgv) {
    args.push(...opts.extraExecArgv);
  }
  return args;
}

/** Removes an ephemeral worker sandbox directory created by {@link createWorkerSandbox}. */
export function cleanupWorkerSandbox(sandbox: WorkerSandbox): void {
  claimedSandboxRoots.delete(sandbox.root);
  try {
    fs.rmSync(sandbox.root, { recursive: true, force: true });
  } catch {
    // Already removed or inaccessible.
  }
}

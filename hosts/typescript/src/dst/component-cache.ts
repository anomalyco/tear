/**
 * Fast (<2ms) validator for Tear's content-addressed component build cache
 * (`<projectRoot>/node_modules/.cache/tear/{<hash>/.tear-component.json,builds/<key>/{.tear-built,.tear-deps}}`).
 *
 * On a warm cache hit, zero child processes are spawned. On a cold miss, delegates once to
 * `tear --json export --prepare-component <absFile>` so `tear-cli` remains the single source of
 * truth for component builds and cache keys.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { findTearBinary, fnv1a64 } from "./launcher.ts";

const FNV_OFFSET_128 = 0x6c62272e07bb014262b821756295c58dn;
const FNV_PRIME_128 = 0x0000000001000000000000000000013bn;
const MASK_128 = (1n << 128n) - 1n;
const MAX_CONTENT_HASH_BYTES = 4 * 1024 * 1024;
const DEPS_HEADER = "# tear-deps-v1";

const ROOT_CONFIG_FILES = [
  "vite.config.ts",
  "vite.config.mts",
  "vite.config.mjs",
  "vite.config.js",
  "vite.config.cts",
  "vite.config.cjs",
  "tsconfig.json",
  "tsconfig.app.json",
  "tsconfig.base.json",
  "tailwind.config.ts",
  "tailwind.config.js",
  "tailwind.config.mjs",
  "tailwind.config.cjs",
  "postcss.config.ts",
  "postcss.config.js",
  "postcss.config.mjs",
  "postcss.config.cjs",
  "package.json",
] as const;

const LOCKFILES = ["bun.lock", "bun.lockb", "package-lock.json", "pnpm-lock.yaml", "yarn.lock"] as const;

export interface ComponentBuildMeta {
  readonly outDir: string;
  readonly hostEntry: string;
  readonly node: string;
  readonly services: readonly string[];
  readonly horizonMs: number;
  readonly epochNs: bigint;
  readonly bug?: string;
}

export interface EnsureComponentBuildOptions {
  readonly componentOut?: string;
  readonly tearBin?: string;
}

interface StoredComponentMeta {
  readonly sourceHash: string;
  readonly hostEntry: string;
  readonly node: string;
  readonly services: readonly string[];
  readonly horizonMs: number;
  readonly epochNs: bigint;
  readonly bug?: string;
}

function fnv128Write(h: bigint, bytes: Uint8Array): bigint {
  let acc = h;
  for (let i = 0; i < bytes.length; i++) {
    acc ^= BigInt(bytes[i]!);
    acc = (acc * FNV_PRIME_128) & MASK_128;
  }
  acc ^= 0xffn;
  return (acc * FNV_PRIME_128) & MASK_128;
}

function leBytes(val: bigint, len: number): Uint8Array {
  const buf = new Uint8Array(len);
  let x = val;
  for (let i = 0; i < len; i++) {
    buf[i] = Number(x & 0xffn);
    x >>= 8n;
  }
  return buf;
}

/** Exact match to `crates/tear-cli/src/component_build.rs::hash_single_file`. */
export function fnv128File(filePath: string): string | null {
  try {
    const st = fs.statSync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    let h = FNV_OFFSET_128;
    if (st.size <= BigInt(MAX_CONTENT_HASH_BYTES)) {
      const bytes = fs.readFileSync(filePath);
      h = fnv128Write(h, leBytes(BigInt(bytes.byteLength), 8));
      h = fnv128Write(h, bytes);
    } else {
      h = fnv128Write(h, leBytes(st.mtimeNs, 16));
      h = fnv128Write(h, leBytes(st.size, 8));
    }
    return h.toString(16).padStart(32, "0");
  } catch {
    return null;
  }
}

/** Validates every `<fnv128>\t<realpath>` entry in a `.tear-deps` file against disk. */
export function validateDepsFile(depsPath: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(depsPath, "utf8");
  } catch {
    return false;
  }
  const lines = raw.split(/\r?\n/);
  if (lines.length === 0 || lines[0]!.trim() !== DEPS_HEADER) return false;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trim().length === 0 || line.trimStart().startsWith("#")) continue;
    const tab = line.indexOf("\t");
    if (tab <= 0) return false;
    const expectedHash = line.slice(0, tab).trim();
    const depPath = line.slice(tab + 1);
    if (depPath.length === 0) return false;
    if (fnv128File(depPath) !== expectedHash) return false;
  }
  return true;
}

function projectRootOf(absFile: string): string {
  let dir = path.dirname(absFile);
  for (;;) {
    if (fs.existsSync(path.join(dir, "package.json"))) return dir;
    const up = path.dirname(dir);
    if (up === dir) return path.dirname(absFile);
    dir = up;
  }
}

function canonicalPath(p: string): string {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function readStoredMeta(projectRoot: string, absFile: string): StoredComponentMeta | null {
  const canon = canonicalPath(absFile);
  const candidates = canon === absFile ? [absFile] : [absFile, canon];
  for (const candidate of candidates) {
    const meta = readStoredMetaAt(projectRoot, candidate, absFile);
    if (meta !== null) return meta;
  }
  return null;
}

function readStoredMetaAt(
  projectRoot: string,
  hashKeyPath: string,
  absFile: string,
): StoredComponentMeta | null {
  const metaPath = path.join(
    projectRoot,
    "node_modules",
    ".cache",
    "tear",
    fnv1a64(hashKeyPath).toString(36),
    ".tear-component.json",
  );
  try {
    const parsed = JSON.parse(fs.readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    if (
      typeof parsed["sourceHash"] !== "string" ||
      typeof parsed["hostEntry"] !== "string" ||
      typeof parsed["node"] !== "string" ||
      !Array.isArray(parsed["services"]) ||
      typeof parsed["horizonMs"] !== "number" ||
      (typeof parsed["epochNs"] !== "string" && typeof parsed["epochNs"] !== "number")
    ) {
      return null;
    }
    const currentHash = fnv128File(absFile);
    if (currentHash === null || parsed["sourceHash"] !== currentHash) return null;
    if (!fs.existsSync(parsed["hostEntry"])) return null;
    return {
      sourceHash: parsed["sourceHash"],
      hostEntry: parsed["hostEntry"],
      node: parsed["node"],
      services: parsed["services"].filter((s): s is string => typeof s === "string"),
      horizonMs: parsed["horizonMs"],
      epochNs: BigInt(parsed["epochNs"]),
      ...(typeof parsed["bug"] === "string" ? { bug: parsed["bug"] } : {}),
    };
  } catch {
    return null;
  }
}

function hasNewerProjectInput(projectRoot: string, builtMtimeMs: number): boolean {
  for (const name of ROOT_CONFIG_FILES) {
    try {
      const st = fs.statSync(path.join(projectRoot, name));
      if (st.isFile() && st.mtimeMs > builtMtimeMs) return true;
    } catch {
      // Missing config file.
    }
  }
  try {
    for (const name of fs.readdirSync(projectRoot)) {
      if (!name.startsWith(".env")) continue;
      try {
        const st = fs.statSync(path.join(projectRoot, name));
        if (st.isFile() && st.mtimeMs > builtMtimeMs) return true;
      } catch {
        // Ignore unreadable .env*.
      }
    }
  } catch {
    // Ignore unreadable projectRoot.
  }
  let dir = projectRoot;
  for (;;) {
    for (const lock of LOCKFILES) {
      try {
        const st = fs.statSync(path.join(dir, lock));
        if (st.isFile() && st.mtimeMs > builtMtimeMs) return true;
      } catch {
        // Missing lockfile.
      }
    }
    const up = path.dirname(dir);
    if (up === dir) break;
    dir = up;
  }
  return false;
}

function findWarmBuildDir(projectRoot: string, absFile: string): string | null {
  const noCache = process.env["TEAR_NO_BUILD_CACHE"]?.trim().toLowerCase();
  if (noCache === "1" || noCache === "true") return null;
  const buildsRoot = path.join(projectRoot, "node_modules", ".cache", "tear", "builds");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(buildsRoot, { withFileTypes: true });
  } catch {
    return null;
  }
  const wantFile = canonicalPath(absFile);
  const candidates: Array<{ dir: string; builtPath: string; mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const dir = path.join(buildsRoot, entry.name);
    const builtPath = path.join(dir, ".tear-built");
    try {
      const st = fs.statSync(builtPath);
      if (st.isFile()) candidates.push({ dir, builtPath, mtimeMs: st.mtimeMs });
    } catch {
      // No sentinel.
    }
  }
  candidates.sort((a, b) => b.mtimeMs - a.mtimeMs);
  for (const c of candidates) {
    let firstLine: string;
    try {
      firstLine = fs.readFileSync(c.builtPath, "utf8").split(/\r?\n/, 1)[0]!.trim();
    } catch {
      continue;
    }
    if (firstLine !== wantFile && canonicalPath(firstLine) !== wantFile) continue;
    if (hasNewerProjectInput(projectRoot, c.mtimeMs)) continue;
    if (validateDepsFile(path.join(c.dir, ".tear-deps"))) return c.dir;
  }
  return null;
}

/**
 * Resolves a component test's built output dir and metadata.
 * Warm hits validate `.tear-component.json`, `.tear-built`, and `.tear-deps` in <2ms;
 * cold misses invoke `tear --json export --prepare-component <absFile>` once.
 */
export function ensureComponentBuild(
  absFile: string,
  opts: EnsureComponentBuildOptions = {},
): ComponentBuildMeta {
  const resolved = path.resolve(absFile);
  const projectRoot = projectRootOf(resolved);
  const explicitOut = opts.componentOut ?? process.env["TEAR_COMPONENT_OUT"]?.trim();

  const stored = readStoredMeta(projectRoot, resolved);
  if (stored !== null) {
    const bugField = stored.bug !== undefined ? { bug: stored.bug } : {};
    if (explicitOut && explicitOut.length > 0) {
      return {
        outDir: explicitOut,
        hostEntry: stored.hostEntry,
        node: stored.node,
        services: stored.services,
        horizonMs: stored.horizonMs,
        epochNs: stored.epochNs,
        ...bugField,
      };
    }
    const warmOut = findWarmBuildDir(projectRoot, resolved);
    if (warmOut !== null) {
      return {
        outDir: warmOut,
        hostEntry: stored.hostEntry,
        node: stored.node,
        services: stored.services,
        horizonMs: stored.horizonMs,
        epochNs: stored.epochNs,
        ...bugField,
      };
    }
  }

  const tearBin = opts.tearBin ?? findTearBinary(projectRoot);
  const stdout = execFileSync(
    tearBin,
    ["--json", "export", "--prepare-component", resolved],
    { encoding: "utf8", cwd: projectRoot },
  );
  const parsed = JSON.parse(stdout) as Record<string, unknown>;
  const outDir =
    explicitOut && explicitOut.length > 0
      ? explicitOut
      : typeof parsed["outDir"] === "string"
        ? parsed["outDir"]
        : "";
  if (
    outDir.length === 0 ||
    typeof parsed["hostEntry"] !== "string" ||
    typeof parsed["node"] !== "string" ||
    !Array.isArray(parsed["services"]) ||
    typeof parsed["horizonMs"] !== "number" ||
    (typeof parsed["epochNs"] !== "string" && typeof parsed["epochNs"] !== "number")
  ) {
    throw new Error(`tear export --prepare-component returned invalid metadata for ${resolved}`);
  }
  const coldBug =
    typeof parsed["bug"] === "string"
      ? parsed["bug"]
      : readStoredMeta(projectRoot, resolved)?.bug;
  return {
    outDir,
    hostEntry: parsed["hostEntry"],
    node: parsed["node"],
    services: parsed["services"].filter((s): s is string => typeof s === "string"),
    horizonMs: parsed["horizonMs"],
    epochNs: BigInt(parsed["epochNs"]),
    ...(coldBug !== undefined ? { bug: coldBug } : {}),
  };
}

#!/usr/bin/env bun
/**
 * Stages all 9 npm distribution packages for `@anomaly/tear`:
 * - 6 Platform binary packages: `@anomaly/tear-cli-{linux-x64,linux-arm64,darwin-arm64,darwin-x64,win32-x64,win32-arm64}`
 * - Core meta-package: `@anomaly/tear` (CLI + compiled `dist/` libraries + pinned `optionalDependencies`)
 * - 2 Optional platform adapters: `@anomaly/tear-browser` (`@anomaly/tear-browser/`) and `@anomaly/tear-cloudflare` (`@anomaly/tear-cloudflare/`)
 * - Consistency check: `--check` validates `crates/tear-cli/Cargo.toml` <-> `npm/tear`, `hosts/browser`, and `hosts/cloudflare`
 *
 * Pure Node built-ins only (runs under Bun or Node). Never commits binaries or `dist/` into git.
 */
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type TargetKey =
  | "linux-x64"
  | "linux-arm64"
  | "darwin-arm64"
  | "darwin-x64"
  | "win32-x64"
  | "win32-arm64";

export interface TargetSpec {
  readonly key: TargetKey;
  readonly packageName: string;
  readonly dirName: string;
  readonly os: "linux" | "darwin" | "win32";
  readonly cpu: "x64" | "arm64";
  readonly libc?: readonly string[];
  readonly binaryName: "tear" | "tear.exe";
  readonly rustTarget: string;
}

export const TARGETS: Readonly<Record<TargetKey, TargetSpec>> = Object.freeze({
  "linux-x64": {
    key: "linux-x64",
    packageName: "@anomaly/tear-cli-linux-x64",
    dirName: "tear-cli-linux-x64",
    os: "linux",
    cpu: "x64",
    libc: ["glibc"],
    binaryName: "tear",
    rustTarget: "x86_64-unknown-linux-gnu",
  },
  "linux-arm64": {
    key: "linux-arm64",
    packageName: "@anomaly/tear-cli-linux-arm64",
    dirName: "tear-cli-linux-arm64",
    os: "linux",
    cpu: "arm64",
    libc: ["glibc"],
    binaryName: "tear",
    rustTarget: "aarch64-unknown-linux-gnu",
  },
  "darwin-arm64": {
    key: "darwin-arm64",
    packageName: "@anomaly/tear-cli-darwin-arm64",
    dirName: "tear-cli-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
    binaryName: "tear",
    rustTarget: "aarch64-apple-darwin",
  },
  "darwin-x64": {
    key: "darwin-x64",
    packageName: "@anomaly/tear-cli-darwin-x64",
    dirName: "tear-cli-darwin-x64",
    os: "darwin",
    cpu: "x64",
    binaryName: "tear",
    rustTarget: "x86_64-apple-darwin",
  },
  "win32-x64": {
    key: "win32-x64",
    packageName: "@anomaly/tear-cli-win32-x64",
    dirName: "tear-cli-win32-x64",
    os: "win32",
    cpu: "x64",
    binaryName: "tear.exe",
    rustTarget: "x86_64-pc-windows-msvc",
  },
  "win32-arm64": {
    key: "win32-arm64",
    packageName: "@anomaly/tear-cli-win32-arm64",
    dirName: "tear-cli-win32-arm64",
    os: "win32",
    cpu: "arm64",
    binaryName: "tear.exe",
    rustTarget: "aarch64-pc-windows-msvc",
  },
});

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;


const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");

function parseSectionVersion(toml: string, sectionHeader: string): string | null {
  const lines = toml.split(/\r?\n/);
  let inSection = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, "").trim();
    if (!line) continue;
    if (line.startsWith("[")) {
      inSection = line === sectionHeader;
      continue;
    }
    if (inSection) {
      const m = /^version\s*=\s*"([^"]+)"/.exec(line);
      if (m) return m[1]!;
    }
  }
  return null;
}

/**
 * Reads the `tear` CLI crate version from `crates/tear-cli/Cargo.toml`
 * (falling back to `[workspace.package]` in root `Cargo.toml` if workspace-inherited).
 */
export function readCargoVersion(repoRoot: string = DEFAULT_REPO_ROOT): string {
  const cliCargoPath = path.join(repoRoot, "crates", "tear-cli", "Cargo.toml");
  if (fs.existsSync(cliCargoPath)) {
    const cliToml = fs.readFileSync(cliCargoPath, "utf8");
    const direct = parseSectionVersion(cliToml, "[package]");
    if (direct) return direct;
  }

  const rootCargoPath = path.join(repoRoot, "Cargo.toml");
  if (fs.existsSync(rootCargoPath)) {
    const rootToml = fs.readFileSync(rootCargoPath, "utf8");
    const wsVersion = parseSectionVersion(rootToml, "[workspace.package]");
    if (wsVersion) return wsVersion;
  }

  throw new Error(
    `stage-release: could not determine tear version from ${cliCargoPath} or ${rootCargoPath}`,
  );
}

export function isTargetKey(value: string): value is TargetKey {
  return Object.prototype.hasOwnProperty.call(TARGETS, value);
}

export function assertValidVersion(version: string): void {
  if (!SEMVER_RE.test(version)) {
    throw new Error(`stage-release: invalid semver version "${version}"`);
  }
}

export interface ConsistencyResult {
  readonly ok: boolean;
  readonly cargoVersion: string;
  readonly npmVersion: string;
  readonly errors: string[];
}

/** The meta-package's library entry points; every release must publish them all. */
const REQUIRED_LIBRARY_EXPORTS: readonly string[] = [
  "./pbt",
  "./mbt",
  "./mbt/cli",
  "./host",
  "./host/test",
  "./host/gen",
  "./host/db",
  "./host/system",
  "./dst",
  "./bun",
  "./vitest",
  "./jest",
];

export function checkReleaseConsistency(repoRoot: string = DEFAULT_REPO_ROOT): ConsistencyResult {
  const errors: string[] = [];
  const cargoVersion = readCargoVersion(repoRoot);
  const metaDir = path.join(repoRoot, "npm", "tear");
  const pkgPath = path.join(metaDir, "package.json");

  if (!fs.existsSync(pkgPath)) {
    return {
      ok: false,
      cargoVersion,
      npmVersion: "",
      errors: [`missing ${pkgPath}`],
    };
  }

  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as Record<string, unknown>;
  const npmVersion = typeof pkg["version"] === "string" ? pkg["version"] : "";

  if (pkg["name"] !== "@anomaly/tear") {
    errors.push(`npm/tear/package.json name must be "@anomaly/tear", got ${JSON.stringify(pkg["name"])}`);
  }
  const pubCfg = pkg["publishConfig"] as Record<string, unknown> | undefined;
  if (!pubCfg || pubCfg["access"] !== "public") {
    errors.push(`npm/tear/package.json publishConfig.access must be "public"`);
  }
  if (npmVersion !== cargoVersion) {
    errors.push(
      `version mismatch: crates/tear-cli/Cargo.toml has "${cargoVersion}", npm/tear/package.json has "${npmVersion}"`,
    );
  }
  if (pkg["dependencies"] !== undefined && Object.keys(pkg["dependencies"] as object).length > 0) {
    errors.push("npm/tear/package.json must have zero runtime dependencies");
  }

  const binField = pkg["bin"] as Record<string, unknown> | undefined;
  if (!binField || binField["tear"] !== "bin/tear.mjs") {
    errors.push(`npm/tear/package.json bin.tear must be "bin/tear.mjs"`);
  }

  const exportsField = pkg["exports"] as Record<string, unknown> | undefined;
  if (!exportsField || exportsField["./package.json"] !== "./package.json") {
    errors.push(`npm/tear/package.json exports["./package.json"] must be "./package.json"`);
  }
  for (const subpath of REQUIRED_LIBRARY_EXPORTS) {
    if (!exportsField || exportsField[subpath] === undefined) {
      errors.push(`npm/tear/package.json exports["${subpath}"] is required`);
    }
  }

  const optDeps = (pkg["optionalDependencies"] ?? {}) as Record<string, unknown>;
  const expectedTargets = Object.values(TARGETS);
  for (const spec of expectedTargets) {
    const depVer = optDeps[spec.packageName];
    if (depVer !== cargoVersion) {
      errors.push(
        `optionalDependencies["${spec.packageName}"] must be pinned to "${cargoVersion}", got ${JSON.stringify(depVer)}`,
      );
    }
  }
  for (const depName of Object.keys(optDeps)) {
    if (!expectedTargets.some((t) => t.packageName === depName)) {
      errors.push(`unexpected optionalDependency "${depName}" in npm/tear/package.json`);
    }
  }

  for (const rel of ["bin/tear.mjs", "index.mjs", "index.d.ts", "README.md"]) {
    const full = path.join(metaDir, rel);
    if (!fs.existsSync(full)) {
      errors.push(`missing required meta-package file: npm/tear/${rel}`);
    }
  }

  // The agent skill ships with @anomaly/tear, so an agent without the repository can still get it.
  const skillSource = path.join(repoRoot, "skills", "tear", "SKILL.md");
  if (!fs.existsSync(skillSource)) {
    errors.push("missing agent skill: skills/tear/SKILL.md");
  }
  // Every package ships the repository's MIT license.
  if (!fs.existsSync(path.join(repoRoot, "LICENSE"))) {
    errors.push("missing LICENSE at the repository root");
  }
  if (pkg["license"] !== "MIT") {
    errors.push(`npm/tear/package.json license must be "MIT", found ${JSON.stringify(pkg["license"])}`);
  }
  const filesField = pkg["files"];
  if (!Array.isArray(filesField) || !filesField.includes("skills")) {
    errors.push('npm/tear/package.json files must include "skills" (the agent skill ships with the package)');
  }

  const binPath = path.join(metaDir, "bin", "tear.mjs");
  if (fs.existsSync(binPath)) {
    const content = fs.readFileSync(binPath, "utf8");
    if (!/^#!\/usr\/bin\/env node\r?\n/.test(content)) {
      errors.push("npm/tear/bin/tear.mjs must start with #!/usr/bin/env node");
    }
    if (process.platform !== "win32") {
      const mode = fs.statSync(binPath).mode;
      if ((mode & 0o111) === 0) {
        errors.push("npm/tear/bin/tear.mjs must have executable permissions (chmod 0755)");
      }
    }
  }

  for (const foundBin of findStrayBinaries(metaDir)) {
    errors.push(`compiled binary must not be committed under npm/tear/: ${path.relative(repoRoot, foundBin)}`);
  }

  for (const [relDir, expectedName] of [
    ["hosts/browser", "@anomaly/tear-browser"],
    ["hosts/cloudflare", "@anomaly/tear-cloudflare"],
  ] as const) {
    const adapterPkgPath = path.join(repoRoot, relDir, "package.json");
    if (!fs.existsSync(adapterPkgPath)) {
      errors.push(`missing ${relDir}/package.json`);
      continue;
    }
    const adapterPkg = JSON.parse(fs.readFileSync(adapterPkgPath, "utf8")) as Record<string, unknown>;
    if (adapterPkg["name"] !== expectedName) {
      errors.push(`${relDir}/package.json name must be "${expectedName}", got ${JSON.stringify(adapterPkg["name"])}`);
    }
    if (adapterPkg["version"] !== cargoVersion) {
      errors.push(
        `version mismatch: crates/tear-cli/Cargo.toml has "${cargoVersion}", ${relDir}/package.json has ${JSON.stringify(adapterPkg["version"])}`,
      );
    }
    if (adapterPkg["private"] === true) {
      errors.push(`${relDir}/package.json must not be private`);
    }
    const adapterPub = adapterPkg["publishConfig"] as Record<string, unknown> | undefined;
    if (!adapterPub || adapterPub["access"] !== "public") {
      errors.push(`${relDir}/package.json publishConfig.access must be "public"`);
    }
    if (!fs.existsSync(path.join(repoRoot, relDir, "README.md"))) {
      errors.push(`missing required README.md: ${relDir}/README.md`);
    }
  }

  return {
    ok: errors.length === 0,
    cargoVersion,
    npmVersion,
    errors,
  };
}

function findStrayBinaries(dir: string): string[] {
  const found: string[] = [];
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      found.push(...findStrayBinaries(full));
    } else if (entry.name === "tear" || entry.name === "tear.exe") {
      found.push(full);
    }
  }
  return found;
}

function realPathOrResolve(p: string): string {
  const resolved = path.resolve(p);
  try {
    return fs.realpathSync(resolved);
  } catch {
    const parent = path.dirname(resolved);
    if (parent !== resolved) {
      return path.join(realPathOrResolve(parent), path.basename(resolved));
    }
    return resolved;
  }
}

function pathsOverlap(a: string, b: string): boolean {
  const ra = realPathOrResolve(a);
  const rb = realPathOrResolve(b);
  const relAB = path.relative(ra, rb);
  const relBA = path.relative(rb, ra);
  return (
    relAB === "" ||
    (!relAB.startsWith("..") && !path.isAbsolute(relAB)) ||
    relBA === "" ||
    (!relBA.startsWith("..") && !path.isAbsolute(relBA))
  );
}

export interface StagePlatformOptions {
  readonly target: TargetKey;
  readonly binary: string;
  readonly outDir: string;
  readonly version: string;
  readonly repoRoot?: string;
  readonly dryRun?: boolean;
  readonly skipBinaryVersionCheck?: boolean;
}

export function verifyBinaryVersion(binarySrc: string, spec: TargetSpec, expectedVersion: string): void {
  // Only execute the binary when its target OS and CPU match the current host.
  if (spec.os !== process.platform || spec.cpu !== process.arch) {
    return;
  }
  const res = spawnSync(binarySrc, ["--version"], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (res.error) {
    throw new Error(
      `stage-release: failed to run "${binarySrc} --version" to verify embedded version: ${res.error.message}`,
    );
  }
  if (res.status !== 0) {
    const detail = (res.stderr || res.stdout || "").trim();
    throw new Error(
      `stage-release: "${binarySrc} --version" exited with ${res.status ?? res.signal ?? "unknown"}${detail ? `: ${detail}` : ""}`,
    );
  }
  const firstLine = (res.stdout || res.stderr || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  const match = firstLine?.match(/^tear\s+(\S+)$/);
  if (!match) {
    throw new Error(
      `stage-release: unexpected "${binarySrc} --version" output: ${JSON.stringify(firstLine ?? "")}`,
    );
  }
  const actualVersion = match[1]!;
  if (actualVersion !== expectedVersion) {
    throw new Error(
      `stage-release: binary "${binarySrc}" reports version "${actualVersion}", expected "${expectedVersion}"`,
    );
  }
}

export interface StagedPlatformPackage {
  readonly packageName: string;
  readonly packageDir: string;
  readonly binaryDest: string;
  readonly packageJson: Record<string, unknown>;
}

export function stagePlatformPackage(opts: StagePlatformOptions): StagedPlatformPackage {
  assertValidVersion(opts.version);
  if (!isTargetKey(String(opts.target))) {
    throw new Error(
      `stage-release: unknown target "${String(opts.target)}". Expected one of: ${Object.keys(TARGETS).join(", ")}`,
    );
  }
  const spec = TARGETS[opts.target];

  const binarySrc = path.resolve(opts.binary);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(binarySrc);
  } catch {
    throw new Error(`stage-release: binary not found at "${binarySrc}"`);
  }
  if (!stat.isFile() || stat.size === 0) {
    throw new Error(`stage-release: binary "${binarySrc}" must be a non-empty regular file`);
  }

  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
  const metaSrcDir = path.join(repoRoot, "npm", "tear");
  const packageDir = path.join(path.resolve(opts.outDir), "@anomaly", spec.dirName);
  const binDir = path.join(packageDir, "bin");
  const binaryDest = path.join(binDir, spec.binaryName);

  if (pathsOverlap(packageDir, metaSrcDir)) {
    throw new Error(`stage-release: output directory "${packageDir}" overlaps npm/tear source tree`);
  }
  if (realPathOrResolve(binarySrc) === realPathOrResolve(binaryDest)) {
    throw new Error(`stage-release: binary source and destination are identical ("${binarySrc}")`);
  }
  if (opts.dryRun && !opts.skipBinaryVersionCheck) {
    // In dry-run mode, binaryDest is not written. If binarySrc lacks +x (e.g. CI artifacts from
    // actions/download-artifact), verify via a temporary executable copy.
    let needTemp = false;
    if (spec.os !== "win32" && process.platform !== "win32") {
      try {
        fs.accessSync(binarySrc, fs.constants.X_OK);
      } catch {
        needTemp = true;
      }
    }
    if (needTemp) {
      const tmpDir = fs.mkdtempSync(path.join(path.dirname(binarySrc), ".tear-ver-"));
      const tmpBin = path.join(tmpDir, spec.binaryName);
      try {
        fs.copyFileSync(binarySrc, tmpBin);
        fs.chmodSync(tmpBin, 0o755);
        verifyBinaryVersion(tmpBin, spec, opts.version);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    } else {
      verifyBinaryVersion(binarySrc, spec, opts.version);
    }
  }

  const packageJson: Record<string, unknown> = {
    name: spec.packageName,
    version: opts.version,
    description: `Prebuilt tear CLI binary for ${spec.key} (${spec.rustTarget})`,
    license: "MIT",
    repository: {
      type: "git",
      url: "https://github.com/anomalyco/tear.git",
    },
    homepage: "https://github.com/anomalyco/tear#readme",
    bugs: {
      url: "https://github.com/anomalyco/tear/issues",
    },
    publishConfig: {
      access: "public",
    },
    os: [spec.os],
    cpu: [spec.cpu],
    ...(spec.libc ? { libc: [...spec.libc] } : {}),
    files: ["bin/", "README.md", "LICENSE"],
    preferUnplugged: true,
  };

  if (!opts.dryRun) {
    fs.mkdirSync(binDir, { recursive: true });
    fs.copyFileSync(binarySrc, binaryDest);
    if (spec.os !== "win32" && process.platform !== "win32") {
      fs.chmodSync(binaryDest, 0o755);
    }
    if (!opts.skipBinaryVersionCheck) {
      try {
        verifyBinaryVersion(binaryDest, spec, opts.version);
      } catch (err) {
        fs.rmSync(binaryDest, { force: true });
        throw err;
      }
    }
    fs.writeFileSync(
      path.join(packageDir, "package.json"),
      JSON.stringify(packageJson, null, 2) + "\n",
    );
    fs.writeFileSync(
      path.join(packageDir, "README.md"),
      [
        "# " + spec.packageName,
        "",
        "Prebuilt `tear` CLI binary for **" + spec.key + "** (`" + spec.rustTarget + "`).",
        "",
        "Install the top-level [`@anomaly/tear`](https://www.npmjs.com/package/@anomaly/tear) package instead of installing this package directly.",
        "",
      ].join("\n"),
    );
    fs.copyFileSync(path.join(DEFAULT_REPO_ROOT, "LICENSE"), path.join(packageDir, "LICENSE"));
  }

  return {
    packageName: spec.packageName,
    packageDir,
    binaryDest,
    packageJson,
  };
}

export interface StageMetaOptions {
  readonly outDir: string;
  readonly version: string;
  readonly repoRoot?: string;
  readonly dryRun?: boolean;
  readonly skipDistCheck?: boolean;
}

export interface StagedMetaPackage {
  readonly packageDir: string;
  readonly packageJson: Record<string, unknown>;
}

export function stageMetaPackage(opts: StageMetaOptions): StagedMetaPackage {
  assertValidVersion(opts.version);
  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
  const srcDir = path.join(repoRoot, "npm", "tear");
  const srcPkgPath = path.join(srcDir, "package.json");
  const rawPkg = JSON.parse(fs.readFileSync(srcPkgPath, "utf8")) as Record<string, unknown>;

  const packageDir = path.join(path.resolve(opts.outDir), "@anomaly", "tear");
  if (pathsOverlap(packageDir, srcDir)) {
    throw new Error(`stage-release: output directory "${packageDir}" overlaps npm/tear source tree`);
  }

  const distSrc = path.join(srcDir, "dist");
  if (!opts.skipDistCheck && !fs.existsSync(distSrc)) {
    throw new Error(
      `stage-release: missing compiled npm/tear/dist/ for @anomaly/tear — run "bun run build:npm" first`,
    );
  }

  const skillDir = path.join(repoRoot, "skills", "tear");
  if (!fs.existsSync(path.join(skillDir, "SKILL.md"))) {
    throw new Error(
      "stage-release: missing agent skill skills/tear/SKILL.md for @anomaly/tear",
    );
  }

  const optionalDependencies: Record<string, string> = {};
  for (const spec of Object.values(TARGETS)) {
    optionalDependencies[spec.packageName] = opts.version;
  }

  const packageJson: Record<string, unknown> = {
    ...rawPkg,
    version: opts.version,
    publishConfig: { access: "public" },
    files: ["bin", "index.mjs", "index.d.ts", "dist", "skills", "README.md", "LICENSE"],
    optionalDependencies,
  };

  if (!opts.dryRun) {
    fs.mkdirSync(path.join(packageDir, "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, "package.json"),
      JSON.stringify(packageJson, null, 2) + "\n",
    );
    for (const rel of ["index.mjs", "index.d.ts", "README.md"]) {
      fs.copyFileSync(path.join(srcDir, rel), path.join(packageDir, rel));
    }
    if (fs.existsSync(distSrc)) {
      fs.cpSync(distSrc, path.join(packageDir, "dist"), { recursive: true });
    }
    fs.cpSync(skillDir, path.join(packageDir, "skills", "tear"), { recursive: true });
    const binDest = path.join(packageDir, "bin", "tear.mjs");
    const binContent = fs.readFileSync(path.join(srcDir, "bin", "tear.mjs"), "utf8").replace(/\r+\n/g, "\n");
    fs.writeFileSync(binDest, binContent, "utf8");
    if (process.platform !== "win32") {
      fs.chmodSync(binDest, 0o755);
    }
    fs.copyFileSync(path.join(DEFAULT_REPO_ROOT, "LICENSE"), path.join(packageDir, "LICENSE"));
  }

  return {
    packageDir,
    packageJson,
  };
}

export type AdapterKey = "browser" | "cloudflare";

export interface AdapterSpec {
  readonly key: AdapterKey;
  readonly packageName: string;
  readonly srcRelDir: string;
  readonly outDirName: string;
}

export const ADAPTERS: Readonly<Record<AdapterKey, AdapterSpec>> = Object.freeze({
  browser: {
    key: "browser",
    packageName: "@anomaly/tear-browser",
    srcRelDir: "hosts/browser",
    outDirName: "tear-browser",
  },
  cloudflare: {
    key: "cloudflare",
    packageName: "@anomaly/tear-cloudflare",
    srcRelDir: "hosts/cloudflare",
    outDirName: "tear-cloudflare",
  },
});

export function isAdapterKey(value: string): value is AdapterKey {
  return Object.prototype.hasOwnProperty.call(ADAPTERS, value);
}

export interface StageAdapterOptions {
  readonly adapter: AdapterKey;
  readonly outDir: string;
  readonly version: string;
  readonly repoRoot?: string;
  readonly dryRun?: boolean;
}

export interface StagedAdapterPackage {
  readonly packageName: string;
  readonly packageDir: string;
  readonly packageJson: Record<string, unknown>;
}

export function stageAdapterPackage(opts: StageAdapterOptions): StagedAdapterPackage {
  assertValidVersion(opts.version);
  if (!isAdapterKey(String(opts.adapter))) {
    throw new Error(
      `stage-release: unknown adapter "${String(opts.adapter)}". Expected one of: ${Object.keys(ADAPTERS).join(", ")}`,
    );
  }
  const spec = ADAPTERS[opts.adapter];
  const repoRoot = opts.repoRoot ?? DEFAULT_REPO_ROOT;
  const srcDir = path.join(repoRoot, spec.srcRelDir);
  const packageDir = path.join(path.resolve(opts.outDir), "@anomaly", spec.outDirName);
  if (pathsOverlap(packageDir, srcDir)) {
    throw new Error(`stage-release: output directory "${packageDir}" overlaps ${spec.srcRelDir} source tree`);
  }

  const distSrc = path.join(srcDir, "dist");
  if (!fs.existsSync(path.join(distSrc, "index.js")) || !fs.existsSync(path.join(distSrc, "index.d.ts"))) {
    throw new Error(
      `stage-release: missing compiled ${spec.srcRelDir}/dist/ for ${spec.packageName} — run "bun run build:npm" first`,
    );
  }
  const readmeSrc = path.join(srcDir, "README.md");
  if (!fs.existsSync(readmeSrc)) {
    throw new Error(`stage-release: missing ${spec.srcRelDir}/README.md for ${spec.packageName}`);
  }

  const rawPkg = JSON.parse(
    fs.readFileSync(path.join(srcDir, "package.json"), "utf8"),
  ) as Record<string, unknown>;
  const cleanedPkg: Record<string, unknown> = { ...rawPkg };
  delete cleanedPkg["devDependencies"];
  delete cleanedPkg["private"];

  const peerDeps: Record<string, string> = {
    ...((cleanedPkg["peerDependencies"] ?? {}) as Record<string, string>),
    "@anomaly/tear": `^${opts.version}`,
  };
  delete peerDeps["@tear/host"];

  const packageJson: Record<string, unknown> = {
    ...cleanedPkg,
    name: spec.packageName,
    version: opts.version,
    publishConfig: { access: "public" },
    exports: {
      ".": {
        types: "./dist/index.d.ts",
        default: "./dist/index.js",
      },
      "./package.json": "./package.json",
    },
    files: ["dist", "README.md", "LICENSE"],
    peerDependencies: peerDeps,
  };

  if (!opts.dryRun) {
    fs.mkdirSync(packageDir, { recursive: true });
    fs.writeFileSync(
      path.join(packageDir, "package.json"),
      JSON.stringify(packageJson, null, 2) + "\n",
    );
    fs.cpSync(distSrc, path.join(packageDir, "dist"), { recursive: true });
    fs.copyFileSync(readmeSrc, path.join(packageDir, "README.md"));
    fs.copyFileSync(path.join(DEFAULT_REPO_ROOT, "LICENSE"), path.join(packageDir, "LICENSE"));
  }

  return {
    packageName: spec.packageName,
    packageDir,
    packageJson,
  };
}

export interface CliArgs {
  readonly check: boolean;
  readonly dryRun: boolean;
  readonly meta: boolean;
  readonly adapters: boolean;
  readonly help: boolean;
  readonly version?: string;
  readonly target?: string;
  readonly binary?: string;
  readonly adapter?: string;
  readonly out?: string;
}

export function parseArgs(argv: readonly string[]): CliArgs {
  let check = false;
  let dryRun = false;
  let meta = false;
  let adapters = false;
  let help = false;
  let version: string | undefined;
  let target: string | undefined;
  let binary: string | undefined;
  let adapter: string | undefined;
  let out: string | undefined;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    switch (arg) {
      case "--check":
        check = true;
        break;
      case "--dry-run":
        dryRun = true;
        break;
      case "--meta":
        meta = true;
        break;
      case "--adapters":
        adapters = true;
        break;
      case "--adapter":
        adapter = argv[++i];
        if (!adapter || adapter.startsWith("-")) throw new Error("stage-release: --adapter requires a value");
        break;
      case "-h":
      case "--help":
        help = true;
        break;
      case "--version":
        version = argv[++i];
        if (!version || version.startsWith("-")) throw new Error("stage-release: --version requires a value");
        break;
      case "--target":
        target = argv[++i];
        if (!target || target.startsWith("-")) throw new Error("stage-release: --target requires a value");
        break;
      case "--binary":
        binary = argv[++i];
        if (!binary || binary.startsWith("-")) throw new Error("stage-release: --binary requires a value");
        break;
      case "--out":
        out = argv[++i];
        if (!out || out.startsWith("-")) throw new Error("stage-release: --out requires a value");
        break;
      default:
        throw new Error(`stage-release: unknown argument "${arg}"`);
    }
  }

  return {
    check,
    dryRun,
    meta,
    adapters,
    help,
    ...(version !== undefined ? { version } : {}),
    ...(target !== undefined ? { target } : {}),
    ...(binary !== undefined ? { binary } : {}),
    ...(adapter !== undefined ? { adapter } : {}),
    ...(out !== undefined ? { out } : {}),
  };
}

const USAGE = `Usage:
  bun npm/scripts/stage-release.ts --check
  bun npm/scripts/stage-release.ts --dry-run
  bun npm/scripts/stage-release.ts --version <V> --target <target> --binary <path> --out <dir> [--meta] [--adapters] [--dry-run]
  bun npm/scripts/stage-release.ts --version <V> --meta [--adapters] --out <dir> [--dry-run]
  bun npm/scripts/stage-release.ts --version <V> --adapter <browser|cloudflare> --out <dir> [--dry-run]

Targets:
  ${Object.keys(TARGETS).join(", ")}
`;

export function runCli(argv: readonly string[], repoRoot: string = DEFAULT_REPO_ROOT): number {
  const args = parseArgs(argv);
  if (args.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const wantsStage = Boolean(args.target || args.binary || args.meta || args.adapters || args.adapter);

  if (args.check || (args.dryRun && !wantsStage)) {
    const result = checkReleaseConsistency(repoRoot);
    if (!result.ok) {
      for (const err of result.errors) {
        process.stderr.write(`check failed: ${err}\n`);
      }
      return 1;
    }
    process.stdout.write(
      `ok: npm/tear (${result.npmVersion}) matches crates/tear-cli/Cargo.toml (${result.cargoVersion}) across ${Object.keys(TARGETS).length} platform packages\n`,
    );
    return 0;
  }

  if (!wantsStage) {
    process.stderr.write(USAGE);
    return 2;
  }

  if (!args.out) {
    throw new Error("stage-release: --out <staging-dir> is required when staging packages");
  }

  const version = args.version ?? readCargoVersion(repoRoot);
  assertValidVersion(version);

  if (args.target || args.binary) {
    if (!args.target) throw new Error("stage-release: --target is required with --binary");
    if (!args.binary) throw new Error("stage-release: --binary is required with --target");
    if (!isTargetKey(args.target)) {
      throw new Error(
        `stage-release: unsupported --target "${args.target}". Expected one of: ${Object.keys(TARGETS).join(", ")}`,
      );
    }
    const staged = stagePlatformPackage({
      target: args.target,
      binary: args.binary,
      outDir: args.out,
      version,
      repoRoot,
      dryRun: args.dryRun,
    });
    process.stdout.write(
      `${args.dryRun ? "[dry-run] would stage" : "staged"} ${staged.packageName}@${version} -> ${staged.packageDir}\n`,
    );
  }

  if (args.meta) {
    const staged = stageMetaPackage({
      outDir: args.out,
      version,
      repoRoot,
      dryRun: args.dryRun,
    });
    process.stdout.write(
      `${args.dryRun ? "[dry-run] would stage" : "staged"} @anomaly/tear@${version} -> ${staged.packageDir}\n`,
    );
  }

  const adaptersToStage: AdapterKey[] = [];
  if (args.adapters) {
    adaptersToStage.push("browser", "cloudflare");
  } else if (args.adapter) {
    if (!isAdapterKey(args.adapter)) {
      throw new Error(
        `stage-release: unsupported --adapter "${args.adapter}". Expected one of: ${Object.keys(ADAPTERS).join(", ")}`,
      );
    }
    adaptersToStage.push(args.adapter);
  }
  for (const adapterKey of adaptersToStage) {
    const staged = stageAdapterPackage({
      adapter: adapterKey,
      outDir: args.out,
      version,
      repoRoot,
      dryRun: args.dryRun,
    });
    process.stdout.write(
      `${args.dryRun ? "[dry-run] would stage" : "staged"} ${staged.packageName}@${version} -> ${staged.packageDir}\n`,
    );
  }

  return 0;
}

function isMainModule(): boolean {
  const meta = import.meta as ImportMeta & { readonly main?: boolean };
  if (typeof meta.main === "boolean") return meta.main;
  if (typeof process.argv[1] !== "string" || process.argv[1].length === 0) return false;
  try {
    return (
      fs.realpathSync(path.resolve(process.argv[1])) ===
      fs.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
  }
}

if (isMainModule()) {
  try {
    process.exit(runCli(process.argv.slice(2)));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

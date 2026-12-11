import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  DEFAULT_REPO_ROOT,
  TARGETS,
  type TargetKey,
  checkReleaseConsistency,
  isTargetKey,
  parseArgs,
  ADAPTERS,
  readCargoVersion,
  runCli,
  stageAdapterPackage,
  stageMetaPackage,
  stagePlatformPackage,
} from "../scripts/stage-release.ts";
import { findTearBinary } from "../../hosts/typescript/src/dst/launcher.ts";

const STAGE_SCRIPT = path.join(DEFAULT_REPO_ROOT, "npm", "scripts", "stage-release.ts");
const HOST_TARGET_KEY = `${process.platform}-${process.arch}`;
const HOST_BIN_NAME = process.platform === "win32" ? "tear.exe" : "tear";

function discoverRealTearBinary(): string | null {
  if (process.env["TEAR_BIN"] && process.env["TEAR_BIN"].trim().length > 0) {
    const explicit = process.env["TEAR_BIN"].trim();
    try {
      if (fs.statSync(explicit).isFile()) return explicit;
    } catch {
      // Fall through to auto-discovery.
    }
  }
  const expectedVersion = readCargoVersion(DEFAULT_REPO_ROOT);
  const candidates: string[] = [];
  if (process.env["CARGO_TARGET_DIR"] && process.env["CARGO_TARGET_DIR"].trim().length > 0) {
    const dir = process.env["CARGO_TARGET_DIR"].trim();
    candidates.push(path.join(dir, "release", HOST_BIN_NAME));
    candidates.push(path.join(dir, "debug", HOST_BIN_NAME));
  }
  candidates.push(path.join(DEFAULT_REPO_ROOT, "target", "release", HOST_BIN_NAME));
  candidates.push(path.join(DEFAULT_REPO_ROOT, "target", "debug", HOST_BIN_NAME));
  candidates.push(`/tmp/opencode/target-tear-oc/release/${HOST_BIN_NAME}`);

  for (const candidate of candidates) {
    try {
      if (!fs.statSync(candidate).isFile()) continue;
      const res = spawnSync(candidate, ["--version"], { encoding: "utf8", timeout: 5000 });
      if (res.status === 0 && (res.stdout || res.stderr || "").includes(`tear ${expectedVersion}`)) {
        return candidate;
      }
    } catch {
      // Try next candidate.
    }
  }
  return null;
}

const tempDirs: string[] = [];

function makeTempDir(prefix = "tear-npm-dist-"): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("stage-release.ts consistency, validation & hardening", () => {
  test("--check and --dry-run pass under both Bun and Node 26 with zero warnings", () => {
    const cargoVersion = readCargoVersion(DEFAULT_REPO_ROOT);
    expect(cargoVersion).toMatch(/^\d+\.\d+\.\d+/);

    const check = checkReleaseConsistency(DEFAULT_REPO_ROOT);
    expect(check.ok).toBe(true);
    expect(check.errors).toEqual([]);
    expect(check.npmVersion).toBe(cargoVersion);

    const cliCheck = spawnSync("bun", [STAGE_SCRIPT, "--check"], { encoding: "utf8" });
    expect(cliCheck.status).toBe(0);
    expect(cliCheck.stdout).toContain(`npm/tear (${cargoVersion}) matches crates/tear-cli/Cargo.toml (${cargoVersion})`);

    const nodeCheck = spawnSync("node", [STAGE_SCRIPT, "--check"], { encoding: "utf8" });
    expect(nodeCheck.status).toBe(0);
    expect(nodeCheck.stderr).toBe("");
    expect(nodeCheck.stdout).toContain(`npm/tear (${cargoVersion}) matches crates/tear-cli/Cargo.toml (${cargoVersion})`);

    const cliDryRun = spawnSync("bun", [STAGE_SCRIPT, "--dry-run"], { encoding: "utf8" });
    expect(cliDryRun.status).toBe(0);
  });

  test("--check fails cleanly on planted version mismatch, missing ./package.json export, or stray binary under npm/tear", () => {
    const fakeRepo = makeTempDir("tear-fake-repo-");
    fs.mkdirSync(path.join(fakeRepo, "crates", "tear-cli"), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, "npm", "tear", "bin"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeRepo, "crates", "tear-cli", "Cargo.toml"),
      '[package]\nname = "tear-cli"\nversion = "0.2.0"\n',
    );
    const badPkg = JSON.parse(
      fs.readFileSync(path.join(DEFAULT_REPO_ROOT, "npm", "tear", "package.json"), "utf8"),
    ) as Record<string, unknown>;
    delete (badPkg["exports"] as Record<string, unknown>)["./package.json"];
    delete (badPkg["exports"] as Record<string, unknown>)["./host/test"];
    fs.writeFileSync(path.join(fakeRepo, "npm", "tear", "package.json"), JSON.stringify(badPkg, null, 2) + "\n");
    for (const rel of ["index.mjs", "index.d.ts", "README.md", "bin/tear.mjs"]) {
      fs.copyFileSync(
        path.join(DEFAULT_REPO_ROOT, "npm", "tear", rel),
        path.join(fakeRepo, "npm", "tear", rel),
      );
    }
    fs.chmodSync(path.join(fakeRepo, "npm", "tear", "bin", "tear.mjs"), 0o755);
    fs.writeFileSync(path.join(fakeRepo, "npm", "tear", "bin", "tear"), "stray-binary");

    const result = checkReleaseConsistency(fakeRepo);
    expect(result.ok).toBe(false);
    expect(result.errors.some((e) => e.includes("version mismatch"))).toBe(true);
    expect(result.errors.some((e) => e.includes('exports["./package.json"]'))).toBe(true);
    expect(result.errors.some((e) => e.includes('exports["./host/test"]'))).toBe(true);
    expect(result.errors.some((e) => e.includes("compiled binary must not be committed"))).toBe(true);
    expect(result.errors.some((e) => e.includes('optionalDependencies["@anomaly/tear-cli-linux-x64"]'))).toBe(true);
    expect(runCli(["--check"], fakeRepo)).toBe(1);
  });

  test("rejects invalid/prototype targets, missing/empty binary, invalid semver, overlapping outDir, identical binarySrc/Dest, and flag-like values", () => {
    const outDir = makeTempDir("tear-bad-stage-");
    const dummyBin = path.join(outDir, "dummy-tear");
    const emptyBin = path.join(outDir, "empty-bin");
    fs.writeFileSync(dummyBin, "dummy-bytes");
    fs.writeFileSync(emptyBin, "");

    expect(() =>
      stagePlatformPackage({
        target: "freebsd-x64" as TargetKey,
        binary: dummyBin,
        outDir,
        version: "0.1.0",
      }),
    ).toThrow(/unknown target/);

    expect(() =>
      stagePlatformPackage({
        target: "toString" as TargetKey,
        binary: dummyBin,
        outDir,
        version: "0.1.0",
      }),
    ).toThrow(/unknown target/);

    expect(() =>
      stagePlatformPackage({
        target: "linux-x64",
        binary: path.join(outDir, "does-not-exist"),
        outDir,
        version: "0.1.0",
      }),
    ).toThrow(/binary not found/);

    expect(() =>
      stagePlatformPackage({
        target: "linux-x64",
        binary: emptyBin,
        outDir,
        version: "0.1.0",
      }),
    ).toThrow(/non-empty regular file/);

    expect(() =>
      stageMetaPackage({
        outDir,
        version: "not-a-semver",
      }),
    ).toThrow(/invalid semver/);

    // Reject outDir overlapping npm/tear source tree.
    expect(() =>
      stageMetaPackage({
        outDir: path.join(DEFAULT_REPO_ROOT, "npm", "tear"),
        version: "0.1.0",
        dryRun: true,
      }),
    ).toThrow("overlaps npm/tear source tree");

    expect(() =>
      stagePlatformPackage({
        target: "linux-x64",
        binary: dummyBin,
        outDir: path.join(DEFAULT_REPO_ROOT, "npm", "tear"),
        version: "0.1.0",
        dryRun: true,
      }),
    ).toThrow("overlaps npm/tear source tree");

    // Reject binarySrc === binaryDest.
    const selfOut = makeTempDir("tear-self-copy-");
    const selfBin = path.join(selfOut, "@anomaly", "tear-cli-linux-x64", "bin", "tear");
    fs.mkdirSync(path.dirname(selfBin), { recursive: true });
    fs.writeFileSync(selfBin, "same-file");
    expect(() =>
      stagePlatformPackage({
        target: "linux-x64",
        binary: selfBin,
        outDir: selfOut,
        version: "0.1.0",
      }),
    ).toThrow(/identical/);

    // Reject missing CLI flag values that start with "-".
    expect(() => parseArgs(["--version", "--meta"])).toThrow(/--version requires a value/);
    expect(() => parseArgs(["--target", "--binary"])).toThrow(/--target requires a value/);
    expect(() => parseArgs(["--binary", "--out"])).toThrow(/--binary requires a value/);
    expect(() => parseArgs(["--out", "--dry-run"])).toThrow(/--out requires a value/);
  });

  test("--check and staging require the bundled agent skill and ship it byte for byte", () => {
    const version = readCargoVersion(DEFAULT_REPO_ROOT);
    const fakeRepo = makeTempDir("tear-skill-repo-");
    fs.mkdirSync(path.join(fakeRepo, "crates", "tear-cli"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeRepo, "crates", "tear-cli", "Cargo.toml"),
      `[package]\nname = "tear-cli"\nversion = "${version}"\n`,
    );
    fs.mkdirSync(path.join(fakeRepo, "npm", "tear", "bin"), { recursive: true });
    for (const rel of ["package.json", "index.mjs", "index.d.ts", "README.md", "bin/tear.mjs"]) {
      fs.copyFileSync(
        path.join(DEFAULT_REPO_ROOT, "npm", "tear", rel),
        path.join(fakeRepo, "npm", "tear", rel),
      );
    }
    fs.chmodSync(path.join(fakeRepo, "npm", "tear", "bin", "tear.mjs"), 0o755);
    fs.mkdirSync(path.join(fakeRepo, "npm", "tear", "dist"), { recursive: true });
    fs.writeFileSync(path.join(fakeRepo, "npm", "tear", "dist", "marker.js"), "export const ok = true;\n");
    const outDir = makeTempDir("tear-skill-out-");

    // Without skills/tear/SKILL.md, --check names it and staging refuses.
    const missing = checkReleaseConsistency(fakeRepo);
    expect(missing.errors).toContain("missing agent skill: skills/tear/SKILL.md");
    expect(() =>
      stageMetaPackage({ outDir, version, repoRoot: fakeRepo }),
    ).toThrow(/missing agent skill skills\/tear\/SKILL\.md/);

    // With the source in place, staging copies it byte for byte and keeps "skills" in files.
    fs.mkdirSync(path.join(fakeRepo, "skills", "tear"), { recursive: true });
    const skillBytes = fs.readFileSync(path.join(DEFAULT_REPO_ROOT, "skills", "tear", "SKILL.md"));
    fs.writeFileSync(path.join(fakeRepo, "skills", "tear", "SKILL.md"), skillBytes);
    const withSkill = checkReleaseConsistency(fakeRepo);
    expect(
      withSkill.errors.filter((e) => /agent skill|files must include "skills"/.test(e)),
    ).toEqual([]);
    const staged = stageMetaPackage({ outDir, version, repoRoot: fakeRepo });
    expect(
      fs.readFileSync(path.join(staged.packageDir, "skills", "tear", "SKILL.md")).equals(skillBytes),
    ).toBe(true);
    expect(staged.packageJson["files"]).toContain("skills");

    // Forgetting "skills" in the package's files field fails --check too.
    const pkg = JSON.parse(
      fs.readFileSync(path.join(fakeRepo, "npm", "tear", "package.json"), "utf8"),
    ) as { files: string[] };
    pkg.files = pkg.files.filter((f) => f !== "skills");
    fs.writeFileSync(
      path.join(fakeRepo, "npm", "tear", "package.json"),
      JSON.stringify(pkg, null, 2) + "\n",
    );
    const noFiles = checkReleaseConsistency(fakeRepo);
    expect(noFiles.errors).toContain(
      'npm/tear/package.json files must include "skills" (the agent skill ships with the package)',
    );
  });

  test("stages all 6 platform packages with exact os/cpu/libc/publishConfig/binary metadata and normalizes bin/tear.mjs to LF", () => {
    const outDir = makeTempDir("tear-all-targets-");
    const dummyBin = path.join(outDir, "dummy-tear");
    fs.writeFileSync(dummyBin, "fake-binary-bytes");

    for (const key of Object.keys(TARGETS) as TargetKey[]) {
      const staged = stagePlatformPackage({
        target: key,
        binary: dummyBin,
        outDir: path.join(outDir, "staged"),
        version: "0.9.0-rc.1",
        skipBinaryVersionCheck: true,
      });
      const pkg = JSON.parse(fs.readFileSync(path.join(staged.packageDir, "package.json"), "utf8")) as Record<
        string,
        unknown
      >;
      const spec = TARGETS[key];
      expect(pkg["name"]).toBe(spec.packageName);
      expect(pkg["version"]).toBe("0.9.0-rc.1");
      expect(pkg["os"]).toEqual([spec.os]);
      expect(pkg["cpu"]).toEqual([spec.cpu]);
      expect(pkg["files"]).toEqual(["bin/", "README.md", "LICENSE"]);
      expect(pkg["license"]).toBe("MIT");
      expect(pkg["publishConfig"]).toEqual({ access: "public" });
      expect(pkg["preferUnplugged"]).toBe(true);
      if (spec.os === "linux") {
        expect(pkg["libc"]).toEqual(["glibc"]);
      } else {
        expect(pkg["libc"]).toBeUndefined();
      }
      expect(fs.existsSync(staged.binaryDest)).toBe(true);
      expect(path.basename(staged.binaryDest)).toBe(spec.binaryName);
      expect(fs.existsSync(path.join(staged.packageDir, "README.md"))).toBe(true);
      expect(fs.readFileSync(path.join(staged.packageDir, "LICENSE"), "utf8")).toBe(
        fs.readFileSync(path.join(DEFAULT_REPO_ROOT, "LICENSE"), "utf8"),
      );
      if (spec.os !== "win32" && process.platform !== "win32") {
        expect(fs.statSync(staged.binaryDest).mode & 0o777).toBe(0o755);
      }
    }

    // Verify CRLF -> LF normalization on bin/tear.mjs when staging meta-package.
    const crlfRepo = makeTempDir("tear-crlf-repo-");
    fs.mkdirSync(path.join(crlfRepo, "npm", "tear", "bin"), { recursive: true });
    for (const rel of ["package.json", "index.mjs", "index.d.ts", "README.md"]) {
      fs.copyFileSync(
        path.join(DEFAULT_REPO_ROOT, "npm", "tear", rel),
        path.join(crlfRepo, "npm", "tear", rel),
      );
    }
    fs.mkdirSync(path.join(crlfRepo, "skills", "tear"), { recursive: true });
    fs.copyFileSync(
      path.join(DEFAULT_REPO_ROOT, "skills", "tear", "SKILL.md"),
      path.join(crlfRepo, "skills", "tear", "SKILL.md"),
    );
    const origBin = fs.readFileSync(path.join(DEFAULT_REPO_ROOT, "npm", "tear", "bin", "tear.mjs"), "utf8");
    fs.writeFileSync(
      path.join(crlfRepo, "npm", "tear", "bin", "tear.mjs"),
      origBin.replace(/\r?\n/g, "\r\n"),
      "utf8",
    );
    // Must reject staging @anomaly/tear when npm/tear/dist/ has not been built.
    const metaOut = makeTempDir("tear-meta-lf-");
    expect(() =>
      stageMetaPackage({ outDir: metaOut, version: "0.1.0", repoRoot: crlfRepo }),
    ).toThrow(/missing compiled npm\/tear\/dist\//);

    // Once npm/tear/dist/ exists, staging copies dist/ and normalizes bin/tear.mjs to LF.
    fs.mkdirSync(path.join(crlfRepo, "npm", "tear", "dist"), { recursive: true });
    fs.writeFileSync(path.join(crlfRepo, "npm", "tear", "dist", "marker.js"), "export const ok = true;\n");
    const stagedMeta = stageMetaPackage({ outDir: metaOut, version: "0.1.0", repoRoot: crlfRepo });
    const stagedExports = stagedMeta.packageJson["exports"] as Record<string, unknown>;
    expect(stagedExports["./host/test"]).toEqual({
      types: "./dist/host/test.d.ts",
      default: "./dist/host/test.js",
    });
    expect(stagedExports["./host/gen"]).toEqual({
      types: "./dist/host/gen.d.ts",
      default: "./dist/host/gen.js",
    });
    expect(stagedExports["./mbt"]).toBeDefined();
    expect(stagedExports["./dst"]).toBeDefined();
    const stagedBinContent = fs.readFileSync(path.join(stagedMeta.packageDir, "bin", "tear.mjs"), "utf8");
    expect(stagedBinContent).not.toContain("\r\n");
    expect(stagedBinContent.startsWith("#!/usr/bin/env node\n")).toBe(true);
    expect(fs.existsSync(path.join(stagedMeta.packageDir, "dist", "marker.js"))).toBe(true);

    // Verify stageAdapterPackage for both @anomaly/tear-browser and @anomaly/tear-cloudflare.
    const adapterRepo = makeTempDir("tear-adapter-repo-");
    const adapterOut = makeTempDir("tear-adapter-out-");
    for (const [key, spec] of Object.entries(ADAPTERS) as Array<["browser" | "cloudflare", (typeof ADAPTERS)["browser"]]>) {
      const srcDir = path.join(adapterRepo, spec.srcRelDir);
      fs.mkdirSync(srcDir, { recursive: true });
      fs.copyFileSync(path.join(DEFAULT_REPO_ROOT, spec.srcRelDir, "package.json"), path.join(srcDir, "package.json"));
      fs.copyFileSync(path.join(DEFAULT_REPO_ROOT, spec.srcRelDir, "README.md"), path.join(srcDir, "README.md"));
      // Must fail cleanly before dist/ is built.
      expect(() =>
        stageAdapterPackage({ adapter: key, outDir: adapterOut, version: "0.1.0", repoRoot: adapterRepo }),
      ).toThrow(/missing compiled/);

      // Build fake dist/ and verify cleaned staged package.json + files.
      fs.mkdirSync(path.join(srcDir, "dist"), { recursive: true });
      fs.writeFileSync(path.join(srcDir, "dist", "index.js"), "export const ok = true;\n");
      fs.writeFileSync(path.join(srcDir, "dist", "index.d.ts"), "export declare const ok: boolean;\n");
      const staged = stageAdapterPackage({ adapter: key, outDir: adapterOut, version: "0.1.0", repoRoot: adapterRepo });
      expect(staged.packageDir).toBe(path.join(adapterOut, "@anomaly", spec.outDirName));
      const rawPkgText = fs.readFileSync(path.join(staged.packageDir, "package.json"), "utf8");
      expect(rawPkgText).not.toContain("workspace:*");
      const stagedPkg = JSON.parse(rawPkgText) as Record<string, unknown>;
      expect(stagedPkg["name"]).toBe(spec.packageName);
      expect(stagedPkg["devDependencies"]).toBeUndefined();
      expect(stagedPkg["private"]).toBeUndefined();
      expect(stagedPkg["publishConfig"]).toEqual({ access: "public" });
      expect(stagedPkg["files"]).toEqual(["dist", "README.md", "LICENSE"]);
      expect(stagedPkg["exports"]).toEqual({
        ".": { types: "./dist/index.d.ts", default: "./dist/index.js" },
        "./package.json": "./package.json",
      });
      expect(fs.existsSync(path.join(staged.packageDir, "dist", "index.js"))).toBe(true);
      expect(fs.existsSync(path.join(staged.packageDir, "dist", "index.d.ts"))).toBe(true);
      expect(fs.existsSync(path.join(staged.packageDir, "README.md"))).toBe(true);
      expect(fs.existsSync(path.join(staged.packageDir, "LICENSE"))).toBe(true);
    }
  });
});

describe("end-to-end staged npm distribution with real tear binary", () => {
  test("stages host platform package + tear, executes tear.mjs via node, forwards exit codes & signals, checks musl & pnpm Node 26 resolution", async () => {
    const realTearBin = discoverRealTearBinary();
    expect(realTearBin).not.toBeNull();
    expect(isTargetKey(HOST_TARGET_KEY)).toBe(true);
    const hostTarget = HOST_TARGET_KEY as TargetKey;
    const hostSpec = TARGETS[hostTarget];

    const projectDir = makeTempDir("tear-staged-proj-");
    const nodeModulesDir = path.join(projectDir, "node_modules");
    const version = readCargoVersion(DEFAULT_REPO_ROOT);

    // Stage host @anomaly/tear-cli-* via CLI script, plus @anomaly/tear meta-package.
    const stageRes = spawnSync(
      "bun",
      [
        STAGE_SCRIPT,
        "--version",
        version,
        "--target",
        hostTarget,
        "--binary",
        realTearBin!,
        "--out",
        nodeModulesDir,
      ],
      { encoding: "utf8" },
    );
    expect(stageRes.status).toBe(0);
    expect(stageRes.stdout).toContain(`staged ${hostSpec.packageName}@${version}`);
    stageMetaPackage({ outDir: nodeModulesDir, version, skipDistCheck: true });

    const binWrapper = path.join(nodeModulesDir, "@anomaly", "tear", "bin", "tear.mjs");
    const nativeBin = path.join(nodeModulesDir, "@anomaly", hostSpec.dirName, "bin", hostSpec.binaryName);
    expect(fs.existsSync(binWrapper)).toBe(true);
    expect(fs.existsSync(nativeBin)).toBe(true);
    if (process.platform !== "win32") {
      expect(fs.statSync(binWrapper).mode & 0o777).toBe(0o755);
      expect(fs.statSync(nativeBin).mode & 0o777).toBe(0o755);
    }

    const cleanEnv = { ...process.env };
    delete cleanEnv["TEAR_BIN"];

    // 1. Run `node <staged>/node_modules/tear/bin/tear.mjs --version` -> exit 0, exact version output.
    const verRes = spawnSync("node", [binWrapper, "--version"], {
      encoding: "utf8",
      env: cleanEnv,
    });
    expect(verRes.status).toBe(0);
    expect(verRes.stdout.trim()).toBe(`tear ${version}`);
    expect(verRes.stderr).toBe("");

    // 2. Run `det env --engine node --seed 7 --json` -> exit 0, exact JSON payload.
    const detEnvRes = spawnSync("node", [binWrapper, "det", "env", "--engine", "node", "--seed", "7", "--json"], {
      encoding: "utf8",
      env: cleanEnv,
    });
    expect(detEnvRes.status).toBe(0);
    expect(detEnvRes.stderr).toBe("");
    const parsed = JSON.parse(detEnvRes.stdout) as {
      verdict: string;
      platform: string;
      tearBin: string;
      env: Record<string, string>;
      prependArgs: string[];
    };
    expect(parsed.verdict).toBe("pass");
    const expectedRustPlatform =
      process.platform === "darwin"
        ? "macos"
        : process.platform === "win32"
          ? "windows"
          : process.platform;
    expect(parsed.platform).toBe(expectedRustPlatform);
    expect(fs.realpathSync(parsed.tearBin)).toBe(fs.realpathSync(nativeBin));
    expect(parsed.env["TEAR_SEED"]).toBe("7");
    expect(parsed.prependArgs).toContain("--random-seed=7");

    // 3. Invalid subcommand -> forwards exact exit code 3.
    const badSubRes = spawnSync("node", [binWrapper, "not-a-real-subcommand"], {
      encoding: "utf8",
      env: cleanEnv,
    });
    expect(badSubRes.status).toBe(3);
    expect(badSubRes.stderr).toContain("unknown command");

    // 4. Signal forwarding on POSIX: child killed by SIGTERM causes wrapper to exit with SIGTERM.
    if (process.platform !== "win32") {
      const sigScript = path.join(projectDir, "self-sigterm.sh");
      fs.writeFileSync(sigScript, "#!/bin/sh\nkill -TERM $$\n", { mode: 0o755 });
      const sigRes = spawnSync("node", [binWrapper], {
        encoding: "utf8",
        env: { ...cleanEnv, TEAR_BIN: sigScript },
      });
      expect(sigRes.signal).toBe("SIGTERM");
    }

    // 5. Programmatic exports from staged `@anomaly/tear/index.mjs` (including musl early diagnostic).
    const stagedIndexUrl = pathToFileURL(path.join(nodeModulesDir, "@anomaly", "tear", "index.mjs")).href;
    const mod = (await import(stagedIndexUrl)) as {
      PLATFORMS: Record<string, { packageName: string }>;
      platformPackageName: (p?: string, a?: string) => string | null;
      resolveTearBinaryPath: (opts?: {
        platform?: string;
        arch?: string;
        libc?: string;
        env?: Record<string, string | undefined>;
      }) => string;
    };
    expect(Object.keys(mod.PLATFORMS)).toHaveLength(6);
    expect(mod.platformPackageName("linux", "x64")).toBe("@anomaly/tear-cli-linux-x64");
    expect(mod.platformPackageName("win32", "x64")).toBe("@anomaly/tear-cli-win32-x64");
    expect(mod.platformPackageName("freebsd", "x64")).toBeNull();

    expect(mod.resolveTearBinaryPath({ platform: process.platform, arch: process.arch, env: {} })).toBe(nativeBin);
    expect(mod.resolveTearBinaryPath({ env: { TEAR_BIN: realTearBin! } })).toBe(realTearBin!);
    expect(() =>
      mod.resolveTearBinaryPath({ env: { TEAR_BIN: path.join(projectDir, "missing-bin") } }),
    ).toThrow(/TEAR_BIN is set to/);
    expect(() =>
      mod.resolveTearBinaryPath({ platform: "linux", arch: "x64", libc: "musl", env: {} }),
    ).toThrow(/musl Linux[\s\S]*TEAR_BIN/);
    const otherTarget: [string, string, string] =
      hostTarget === "darwin-arm64"
        ? ["linux", "arm64", "@anomaly/tear-cli-linux-arm64"]
        : ["darwin", "arm64", "@anomaly/tear-cli-darwin-arm64"];
    expect(() =>
      mod.resolveTearBinaryPath({ platform: otherTarget[0], arch: otherTarget[1], env: {} }),
    ).toThrow(new RegExp(`${otherTarget[2].replace("/", "\\/")}[\\s\\S]*TEAR_BIN`));
    expect(() => mod.resolveTearBinaryPath({ platform: "freebsd", arch: "x64", env: {} })).toThrow(
      /unsupported platform "freebsd-x64"/,
    );

    // 6. Launcher `findTearBinary(stagedProjectDir)` resolves staged binary directly + win32 tear.exe!
    const prevBin = process.env["TEAR_BIN"];
    delete process.env["TEAR_BIN"];
    try {
      expect(findTearBinary(projectDir)).toBe(nativeBin);
      const subDir = path.join(projectDir, "src", "tests");
      fs.mkdirSync(subDir, { recursive: true });
      expect(findTearBinary(subDir)).toBe(nativeBin);

      const winDummy = path.join(projectDir, "dummy-win.exe");
      fs.writeFileSync(winDummy, "MZ-win32-x64");
      const winStaged = stagePlatformPackage({
        target: "win32-x64",
        binary: winDummy,
        outDir: nodeModulesDir,
        version,
      });
      expect(findTearBinary(projectDir, { platform: "win32", arch: "x64" })).toBe(winStaged.binaryDest);
      expect(winStaged.binaryDest.endsWith(path.join("@anomaly", "tear-cli-win32-x64", "bin", "tear.exe"))).toBe(true);
    } finally {
      if (prevBin === undefined) delete process.env["TEAR_BIN"];
      else process.env["TEAR_BIN"] = prevBin;
    }

    // 7. Node 26 subprocess test: staged pnpm-strict layout (node_modules/@anomaly/tear/node_modules/@anomaly/tear-cli-<host>) with PATH="".
    const pnpmProject = makeTempDir("tear-pnpm-node26-");
    const pnpmNodeModules = path.join(pnpmProject, "node_modules");
    stageMetaPackage({ outDir: pnpmNodeModules, version, skipDistCheck: true });
    const pnpmNestedOut = path.join(pnpmNodeModules, "@anomaly", "tear", "node_modules");
    const pnpmStagedPlatform = stagePlatformPackage({
      target: hostTarget,
      binary: realTearBin!,
      outDir: pnpmNestedOut,
      version,
    });
    const launcherUrl = pathToFileURL(
      path.join(DEFAULT_REPO_ROOT, "hosts", "typescript", "src", "dst", "launcher.ts"),
    ).href;
    const nodeScript = `
      import { findTearBinary } from ${JSON.stringify(launcherUrl)};
      const resolved = findTearBinary(${JSON.stringify(pnpmProject)});
      process.stdout.write(resolved);
    `;
    const nodeExe = Bun.which("node") ?? "node";
    const nodeRes = spawnSync(nodeExe, ["--input-type=module", "-e", nodeScript], {
      encoding: "utf8",
      env: { ...cleanEnv, PATH: "" },
    });
    expect(nodeRes.status).toBe(0);
    expect(nodeRes.stderr).toBe("");
    expect(fs.realpathSync(nodeRes.stdout.trim())).toBe(fs.realpathSync(pnpmStagedPlatform.binaryDest));
  });

  test("rejects host-target binary whose embedded --version mismatches --version (R4-76)", () => {
    if (!isTargetKey(HOST_TARGET_KEY) || process.platform === "win32") return;
    const hostTarget = HOST_TARGET_KEY as TargetKey;
    const dir = makeTempDir("tear-ver-check-");
    const fakeBin = path.join(dir, "fake-tear");
    fs.writeFileSync(fakeBin, "#!/bin/sh\necho 'tear 0.0.1'\n");
    fs.chmodSync(fakeBin, 0o755);

    expect(() =>
      stagePlatformPackage({
        target: hostTarget,
        binary: fakeBin,
        outDir: path.join(dir, "out-bad"),
        version: "0.1.0",
      }),
    ).toThrow(/reports version "0\.0\.1", expected "0\.1\.0"/);

    const staged = stagePlatformPackage({
      target: hostTarget,
      binary: fakeBin,
      outDir: path.join(dir, "out-ok"),
      version: "0.0.1",
    });
    expect(fs.existsSync(staged.binaryDest)).toBe(true);

    // Non-executable CI artifact (mode 0644) must still verify after copy + chmod 0755.
    const nonExecBin = path.join(dir, "fake-tear-0644");
    fs.writeFileSync(nonExecBin, "#!/bin/sh\necho 'tear 0.0.1'\n");
    fs.chmodSync(nonExecBin, 0o644);
    const stagedNonExec = stagePlatformPackage({
      target: hostTarget,
      binary: nonExecBin,
      outDir: path.join(dir, "out-non-exec"),
      version: "0.0.1",
    });
    expect(fs.existsSync(stagedNonExec.binaryDest)).toBe(true);
  });

  test("npm/tear/bin/tear.mjs forwards SIGTERM to child process instead of orphaning it (R4-78)", async () => {
    if (process.platform === "win32") return;
    const { spawn } = await import("node:child_process");
    const dir = makeTempDir("tear-sig-fwd-");
    const marker = path.join(dir, "got-sigterm");
    const ready = path.join(dir, "ready");
    const fakeBin = path.join(dir, "fake-tear.sh");
    fs.writeFileSync(
      fakeBin,
      [
        "#!/bin/sh",
        `trap 'echo trapped > "${marker}"; exit 0' TERM`,
        `echo ready > "${ready}"`,
        "while true; do sleep 0.05; done",
      ].join("\n") + "\n",
    );
    fs.chmodSync(fakeBin, 0o755);

    const wrapper = path.join(DEFAULT_REPO_ROOT, "npm", "tear", "bin", "tear.mjs");
    const nodeExe = Bun.which("node") ?? "node";
    const proc = spawn(nodeExe, [wrapper, "serve"], {
      env: { ...process.env, TEAR_BIN: fakeBin },
      stdio: "ignore",
    });

    // Wait for child to install its SIGTERM trap.
    const deadline = Date.now() + 5000;
    while (!fs.existsSync(ready) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fs.existsSync(ready)).toBe(true);

    proc.kill("SIGTERM");
    const exitCode = await new Promise<number | null>((resolve) => {
      proc.on("exit", (code) => resolve(code));
    });
    expect(exitCode).toBe(0);
    expect(fs.existsSync(marker)).toBe(true);
    expect(fs.readFileSync(marker, "utf8").trim()).toBe("trapped");
  });
});

test.skipIf(process.platform === "win32")("the npm launcher runs the TEAR_BIN file it validated, even for a bare filename", () => {
  const cwd = makeTempDir();
  const other = makeTempDir();
  const name = "local-tear";
  fs.writeFileSync(path.join(cwd, name), "#!/bin/sh\necho local\n", { mode: 0o755 });
  fs.writeFileSync(path.join(other, name), "#!/bin/sh\necho other\n", { mode: 0o755 });

  const wrapper = path.join(DEFAULT_REPO_ROOT, "npm", "tear", "bin", "tear.mjs");
  const result = spawnSync("node", [wrapper], {
    cwd,
    env: { ...process.env, PATH: other + path.delimiter + process.env.PATH, TEAR_BIN: name },
    encoding: "utf8",
  });
  expect(result.status).toBe(0);
  expect(result.stdout.trim()).toBe("local");
});

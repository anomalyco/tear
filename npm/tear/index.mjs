import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";

/**
 * Supported prebuilt platform packages for the `tear` CLI binary.
 */
export const PLATFORMS = Object.freeze({
  "linux-x64": Object.freeze({
    packageName: "@anomaly/tear-cli-linux-x64",
    os: "linux",
    cpu: "x64",
    binaryRelativePath: "bin/tear",
    rustTarget: "x86_64-unknown-linux-gnu",
  }),
  "linux-arm64": Object.freeze({
    packageName: "@anomaly/tear-cli-linux-arm64",
    os: "linux",
    cpu: "arm64",
    binaryRelativePath: "bin/tear",
    rustTarget: "aarch64-unknown-linux-gnu",
  }),
  "darwin-arm64": Object.freeze({
    packageName: "@anomaly/tear-cli-darwin-arm64",
    os: "darwin",
    cpu: "arm64",
    binaryRelativePath: "bin/tear",
    rustTarget: "aarch64-apple-darwin",
  }),
  "darwin-x64": Object.freeze({
    packageName: "@anomaly/tear-cli-darwin-x64",
    os: "darwin",
    cpu: "x64",
    binaryRelativePath: "bin/tear",
    rustTarget: "x86_64-apple-darwin",
  }),
  "win32-x64": Object.freeze({
    packageName: "@anomaly/tear-cli-win32-x64",
    os: "win32",
    cpu: "x64",
    binaryRelativePath: "bin/tear.exe",
    rustTarget: "x86_64-pc-windows-msvc",
  }),
  "win32-arm64": Object.freeze({
    packageName: "@anomaly/tear-cli-win32-arm64",
    os: "win32",
    cpu: "arm64",
    binaryRelativePath: "bin/tear.exe",
    rustTarget: "aarch64-pc-windows-msvc",
  }),
});

/**
 * Returns the platform-specific npm package name for `(platform, arch)`,
 * or `null` when no prebuilt package exists for that target.
 */
export function platformPackageName(platform = process.platform, arch = process.arch) {
  const key = `${platform}-${arch}`;
  const entry = Object.prototype.hasOwnProperty.call(PLATFORMS, key) ? PLATFORMS[key] : undefined;
  return entry ? entry.packageName : null;
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isMuslLinux() {
  if (process.platform !== "linux") return false;
  try {
    const report = process.report?.getReport?.();
    const header = report && typeof report === "object" ? report.header : undefined;
    if (header && typeof header === "object") {
      if (typeof header.glibcVersionRuntime === "string" && header.glibcVersionRuntime.length > 0) {
        return false;
      }
      return true;
    }
  } catch {
    // Fall through to filesystem check.
  }
  try {
    if (fs.existsSync("/etc/alpine-release")) return true;
    const libEntries = fs.readdirSync("/lib");
    return libEntries.some((name) => name.startsWith("ld-musl-"));
  } catch {
    return false;
  }
}

/**
 * Resolves the native `tear` executable path for the current (or requested) platform:
 * 1. `env.TEAR_BIN` (if set; throws if the path does not exist)
 * 2. Installed `@anomaly/tear-cli-<os>-<arch>` optional dependency binary
 * 3. Throws an actionable error naming the expected package and `TEAR_BIN` override
 */
export function resolveTearBinaryPath(opts = {}) {
  const env = opts.env ?? process.env;
  const fromEnv = env["TEAR_BIN"];
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) {
    const trimmed = fromEnv.trim();
    if (!isFile(trimmed)) {
      throw new Error(
        `tear: TEAR_BIN is set to "${trimmed}", but no executable file exists at that path.`,
      );
    }
    // stat checked a file in the current directory. A bare name passed to spawn
    // would search PATH instead and could even select the npm wrapper again.
    return path.basename(trimmed) === trimmed ? path.resolve(trimmed) : trimmed;
  }

  const platform = opts.platform ?? process.platform;
  const arch = opts.arch ?? process.arch;
  const key = `${platform}-${arch}`;
  const entry = Object.prototype.hasOwnProperty.call(PLATFORMS, key) ? PLATFORMS[key] : undefined;

  if (!entry) {
    const supported = Object.keys(PLATFORMS).join(", ");
    throw new Error(
      `tear: unsupported platform "${key}". Prebuilt binaries are available for: ${supported}. ` +
        `Build tear from source (https://github.com/anomalyco/tear) or set TEAR_BIN to a local tear binary.`,
    );
  }

  if (platform === "linux") {
    const musl =
      typeof opts.libc === "string"
        ? opts.libc.trim().toLowerCase() === "musl"
        : isMuslLinux();
    if (musl) {
      throw new Error(
        `tear: prebuilt Linux binaries ("${entry.packageName}") target glibc (x86_64/aarch64-unknown-linux-gnu) and cannot run on musl Linux (e.g. Alpine). ` +
          `Build tear from source (https://github.com/anomalyco/tear) or set TEAR_BIN to a local tear binary.`,
      );
    }
  }

  const req = createRequire(opts.fromUrl ?? import.meta.url);
  const directSpec = `${entry.packageName}/${entry.binaryRelativePath}`;
  try {
    const resolved = req.resolve(directSpec);
    if (isFile(resolved)) return resolved;
  } catch {
    // Fall through to package.json resolution.
  }

  try {
    const pkgJsonPath = req.resolve(`${entry.packageName}/package.json`);
    const candidate = path.join(path.dirname(pkgJsonPath), entry.binaryRelativePath);
    if (isFile(candidate)) return candidate;
  } catch {
    // Package not installed.
  }

  throw new Error(
    `tear: could not find prebuilt binary package "${entry.packageName}" for ${key}. ` +
      `If you installed with --no-optional or copied node_modules across platforms, reinstall without --no-optional ` +
      `(or install "${entry.packageName}" explicitly), or set TEAR_BIN to a local tear binary.`,
  );
}

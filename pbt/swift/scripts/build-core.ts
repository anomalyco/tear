#!/usr/bin/env bun
/**
 * Builds the tear-pbt-core static libraries TearPBT links (crates/tear-pbt-ffi), with the C
 * header cbindgen generates, into:
 *
 *   pbt/swift/Artifacts/TearPBTCore.artifactbundle   Linux (x86_64, aarch64): a SwiftPM static-library
 *                                                    artifact bundle (needs a Swift 6.2 toolchain)
 *   pbt/swift/Artifacts/TearPBTCore.xcframework      macOS (arm64), iOS (arm64) and the iOS
 *                                                    simulator (arm64)
 *
 *   bun pbt/swift/scripts/build-core.ts           rebuild and write the artifacts
 *   bun pbt/swift/scripts/build-core.ts --check   rebuild and fail if the committed ones differ
 *
 * Like build:wasm it is reproducible: Rust ${RUST_TOOLCHAIN} and cbindgen are pinned, the paths the
 * libraries would embed are remapped, and debug info is stripped. On Linux only the header's
 * tear_pbt_* functions stay global: Rust's std and compiler_builtins symbols become local, so an app
 * can link another Rust static library too (Apple slices need ld -r -exported_symbols_list, which
 * only Apple's linker does; see docs/architecture/pbt-bindings.md). Needs:
 *   rustup toolchain install 1.98.1 --profile minimal --target x86_64-unknown-linux-gnu \
 *     --target aarch64-unknown-linux-gnu --target aarch64-apple-darwin --target aarch64-apple-ios \
 *     --target aarch64-apple-ios-sim
 *   cargo install cbindgen --version 0.29.4 --locked
 *   llvm-objcopy (the Swift toolchain ships one)
 */
import { $ } from "bun";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, relative, resolve } from "node:path";

const RUST_TOOLCHAIN = "1.98.1";
const CBINDGEN = "0.29.4";
const LINUX = ["x86_64-unknown-linux-gnu", "aarch64-unknown-linux-gnu"];
const APPLE = [
  { target: "aarch64-apple-darwin", id: "macos-arm64", platform: "macos", variant: null },
  { target: "aarch64-apple-ios", id: "ios-arm64", platform: "ios", variant: null },
  { target: "aarch64-apple-ios-sim", id: "ios-arm64-simulator", platform: "ios", variant: "simulator" },
];
const LIB = "libtear_pbt_ffi.a";
const MODULE_MAP = 'module TearPBTCore {\n    header "tear_pbt.h"\n    export *\n}\n';

const root = resolve(import.meta.dir, "../../..");
const crate = join(root, "crates/tear-pbt-ffi");
const artifacts = resolve(import.meta.dir, "../Artifacts");
const check = process.argv.includes("--check");

function fail(msg: string): never {
  console.error(msg);
  process.exit(1);
}

const toolchain = { ...process.env, RUSTUP_TOOLCHAIN: RUST_TOOLCHAIN };
const version = await $`rustc -vV`.env(toolchain).nothrow().quiet();
const hash = /commit-hash: ([0-9a-f]+)/.exec(version.stdout.toString())?.[1];
if (version.exitCode !== 0 || hash === undefined) fail("build-core needs Rust " + RUST_TOOLCHAIN + " (see the comment at the top)");
const cbindgen = (await $`cbindgen --version`.nothrow().quiet()).stdout.toString().trim();
if (cbindgen !== "cbindgen " + CBINDGEN) fail("build-core needs cbindgen " + CBINDGEN + ", found: " + (cbindgen || "none"));
const objcopy = Bun.which("llvm-objcopy") ?? Bun.which("llvm-objcopy", { PATH: join(homedir(), ".local/swift/usr/bin") });
if (objcopy === null) fail("build-core needs llvm-objcopy (the Swift toolchain ships one)");

const sysroot = (await $`rustc --print sysroot`.env(toolchain).quiet()).stdout.toString().trim();
const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
const flags = [
  join(sysroot, "lib/rustlib/src/rust") + "=/rustc/" + hash,
  cargoHome + "=/cargo",
  root + "=/tear",
].map((m) => "--remap-path-prefix=" + m).join("\x1f");
const targetDir = join(process.env.CARGO_TARGET_DIR ?? join(root, "target"), "pbt-ffi");

const out = mkdtempSync(join(tmpdir(), "tear-pbt-core-"));
try {
  const header = join(out, "tear_pbt.h");
  await $`cbindgen --config cbindgen.toml --output ${header}`.cwd(crate).quiet();
  const headerText = readFileSync(header);
  const exports = [...new Set([...headerText.toString().matchAll(/\b(tear_pbt_\w+)\s*\(/g)].map((m) => m[1]!))].sort();
  if (exports.length === 0) fail("no tear_pbt_* functions in the generated header");
  const keep = join(out, "exports.txt");
  writeFileSync(keep, exports.join("\n") + "\n");

  async function build(target: string, dest: string, localize: boolean): Promise<void> {
    await $`cargo rustc -q -p tear-pbt-ffi --profile ffi --target ${target} --crate-type staticlib`
      .cwd(root)
      .env({ ...toolchain, CARGO_TARGET_DIR: targetDir, CARGO_ENCODED_RUSTFLAGS: flags });
    mkdirSync(dest, { recursive: true });
    const keepFlag = localize ? ["--keep-global-symbols=" + keep] : [];
    await $`${objcopy} -D --strip-debug ${keepFlag} ${join(targetDir, target, "ffi", LIB)} ${join(dest, LIB)}`.quiet();
  }

  function headers(dir: string): void {
    mkdirSync(dir, { recursive: true });
    cpSync(header, join(dir, "tear_pbt.h"));
    writeFileSync(join(dir, "module.modulemap"), MODULE_MAP);
  }

  // Linux: a static-library artifact bundle (SE-0482).
  const bundle = join(out, "TearPBTCore.artifactbundle");
  const variants = [];
  for (const target of LINUX) {
    await build(target, join(bundle, target), true);
    headers(join(bundle, target, "include"));
    variants.push({
      path: target + "/" + LIB,
      supportedTriples: [target],
      staticLibraryMetadata: { headerPaths: [target + "/include"], moduleMapPath: target + "/include/module.modulemap" },
    });
  }
  writeFileSync(
    join(bundle, "info.json"),
    JSON.stringify({ schemaVersion: "1.0", artifacts: { TearPBTCore: { type: "staticLibrary", version: "0.1.0", variants } } }, null, 2) + "\n",
  );

  // Apple: an XCFramework of static libraries.
  const xcf = join(out, "TearPBTCore.xcframework");
  const libraries = [];
  for (const slice of APPLE) {
    await build(slice.target, join(xcf, slice.id), false);
    headers(join(xcf, slice.id, "Headers"));
    libraries.push(
      "\t\t<dict>\n" +
        "\t\t\t<key>HeadersPath</key>\n\t\t\t<string>Headers</string>\n" +
        "\t\t\t<key>LibraryIdentifier</key>\n\t\t\t<string>" + slice.id + "</string>\n" +
        "\t\t\t<key>LibraryPath</key>\n\t\t\t<string>" + LIB + "</string>\n" +
        "\t\t\t<key>SupportedArchitectures</key>\n\t\t\t<array>\n\t\t\t\t<string>arm64</string>\n\t\t\t</array>\n" +
        "\t\t\t<key>SupportedPlatform</key>\n\t\t\t<string>" + slice.platform + "</string>\n" +
        (slice.variant ? "\t\t\t<key>SupportedPlatformVariant</key>\n\t\t\t<string>" + slice.variant + "</string>\n" : "") +
        "\t\t</dict>\n",
    );
  }
  writeFileSync(
    join(xcf, "Info.plist"),
    '<?xml version="1.0" encoding="UTF-8"?>\n' +
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n' +
      '<plist version="1.0">\n<dict>\n\t<key>AvailableLibraries</key>\n\t<array>\n' +
      libraries.join("") +
      "\t</array>\n\t<key>CFBundlePackageType</key>\n\t<string>XFWK</string>\n" +
      "\t<key>XCFrameworkFormatVersion</key>\n\t<string>1.0</string>\n</dict>\n</plist>\n",
  );
  rmSync(header);
  rmSync(keep);
  const committedHeader = join(crate, "include", "tear_pbt.h");

  const files = (dir: string): string[] =>
    readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => statSync(join(dir, f)).isFile())
      .sort();
  const kib = (n: number): string => (n / 1024).toFixed(0) + " KiB";
  for (const f of files(out).filter((f) => f.endsWith(LIB))) {
    console.log(f + ": " + kib(statSync(join(out, f)).size));
  }
  if (check) {
    const want = files(out);
    const have = files(artifacts);
    const differ = want.filter((f) => !have.includes(f) || !readFileSync(join(out, f)).equals(readFileSync(join(artifacts, f))));
    const extra = have.filter((f) => !want.includes(f));
    if (!existsSync(committedHeader) || !readFileSync(committedHeader).equals(headerText)) differ.push(relative(root, committedHeader));
    if (differ.length > 0 || extra.length > 0) {
      fail("pbt/swift/Artifacts is out of date (" + [...differ, ...extra].join(", ") + "): run bun pbt/swift/scripts/build-core.ts");
    }
    console.log("pbt/swift/Artifacts is up to date");
  } else {
    rmSync(artifacts, { recursive: true, force: true });
    cpSync(out, artifacts, { recursive: true });
    writeFileSync(committedHeader, headerText);
    console.log("wrote " + relative(root, artifacts) + " and " + relative(root, committedHeader));
  }
} finally {
  rmSync(out, { recursive: true, force: true });
}

#!/usr/bin/env bun
/**
 * Builds the tear-pbt-core WebAssembly module @tear/pbt ships (src/core/tear_pbt.wasm):
 * crates/tear-pbt-ffi for wasm32-unknown-unknown with the workspace's `wasm` profile, then
 * Binaryen's wasm-opt -Oz. Prints the sizes.
 *
 * The build is reproducible: the Rust toolchain and Binaryen are pinned below, and the paths the
 * module would otherwise embed (this checkout, Cargo's home, the toolchain's sources) are remapped
 * to fixed prefixes, so any checkout on any machine with that toolchain builds the same bytes.
 * Install the toolchain with:
 *   rustup toolchain install 1.98.1 --profile minimal --target wasm32-unknown-unknown
 *
 *   bun scripts/build-wasm.ts           rebuild and write the module
 *   bun scripts/build-wasm.ts --check   rebuild and fail if the committed module differs
 */
import { $ } from "bun";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";

const RUST_TOOLCHAIN = "1.98.1";
const BINARYEN = "binaryen@132.0.0";
const FEATURES = [
  "--enable-bulk-memory",
  "--enable-sign-ext",
  "--enable-nontrapping-float-to-int",
  "--enable-mutable-globals",
  "--enable-reference-types",
  "--enable-multivalue",
];

const root = resolve(import.meta.dir, "../../..");
const out = resolve(import.meta.dir, "../src/core/tear_pbt.wasm");
const check = process.argv.includes("--check");

const toolchain = { ...process.env, RUSTUP_TOOLCHAIN: RUST_TOOLCHAIN };
const version = await $`rustc -vV`.env(toolchain).nothrow().quiet();
const hash = /commit-hash: ([0-9a-f]+)/.exec(version.stdout.toString())?.[1];
if (version.exitCode !== 0 || hash === undefined) {
  console.error(
    "build-wasm needs Rust " + RUST_TOOLCHAIN + ": rustup toolchain install " + RUST_TOOLCHAIN +
      " --profile minimal --target wasm32-unknown-unknown",
  );
  process.exit(1);
}
const sysroot = (await $`rustc --print sysroot`.env(toolchain).quiet()).stdout.toString().trim();
const cargoHome = process.env.CARGO_HOME ?? join(homedir(), ".cargo");
const remap = [
  join(sysroot, "lib/rustlib/src/rust") + "=/rustc/" + hash,
  cargoHome + "=/cargo",
  root + "=/tear",
].map((m) => "--remap-path-prefix=" + m);
// A target directory of its own, so these flags don't rebuild the workspace's usual one.
const targetDir = join(process.env.CARGO_TARGET_DIR ?? join(root, "target"), "pbt-wasm");
await $`cargo build -q -p tear-pbt-ffi --target wasm32-unknown-unknown --profile wasm`
  .cwd(root)
  .env({ ...toolchain, CARGO_TARGET_DIR: targetDir, CARGO_ENCODED_RUSTFLAGS: remap.join("\x1f") });
const raw = join(targetDir, "wasm32-unknown-unknown/wasm/tear_pbt_ffi.wasm");
const tmp = mkdtempSync(join(tmpdir(), "tear-pbt-ffi-"));
try {
  const optimized = join(tmp, "tear_pbt.wasm");
  await $`bunx --package ${BINARYEN} wasm-opt -Oz ${FEATURES} ${raw} -o ${optimized}`.quiet();
  const bytes = readFileSync(optimized);
  const kib = (n: number): string => (n / 1024).toFixed(1) + " KiB";
  console.log(
    "tear_pbt.wasm (Rust " + RUST_TOOLCHAIN + ", " + BINARYEN + "): " + kib(readFileSync(raw).length) + " from cargo, " + kib(bytes.length) +
      " after wasm-opt -Oz, " + kib(Bun.gzipSync(bytes).length) + " gzipped",
  );
  if (check) {
    if (!readFileSync(out).equals(bytes)) {
      console.error("src/core/tear_pbt.wasm is out of date: run bun scripts/build-wasm.ts");
      process.exit(1);
    }
    console.log("src/core/tear_pbt.wasm is up to date");
  } else {
    writeFileSync(out, bytes);
  }
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

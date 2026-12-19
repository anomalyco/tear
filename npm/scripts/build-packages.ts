#!/usr/bin/env bun
/**
 * Deterministic npm package compiler for the 9-package `@anomaly/tear` distribution:
 * - Compiles `pbt/typescript`, `hosts/typescript`, `mbt/typescript`, `runners/{bun,vitest,jest}`
 *   into `npm/tear/dist/` (ESM `.js` + `.d.ts` + runtime non-TS assets).
 * - Compiles `hosts/browser` into `hosts/browser/dist/` (`@anomaly/tear-browser`).
 * - Compiles `hosts/cloudflare` into `hosts/cloudflare/dist/` (`@anomaly/tear-cloudflare`).
 *
 * Rewrites internal `@tear/*` specifiers to relative paths inside `npm/tear/dist/` and to
 * `@anomaly/tear/*` in `@anomaly/tear-browser` and `@anomaly/tear-cloudflare`, then
 * verifies that zero dangling `@tear/*` imports remain and every `package.json` export exists.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript-legacy";

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, "..", "..");

const CORE_SUBPATH_TO_DIST: Readonly<Record<string, string>> = {
  "@tear/pbt": "pbt/index.js",
  "@tear/pbt/bun": "pbt/adapters/bun/index.js",
  "@tear/pbt/vitest": "pbt/adapters/vitest/index.js",
  "@tear/pbt/jest": "pbt/adapters/jest/index.js",
  "@tear/pbt/node": "pbt/adapters/node/index.js",
  "@tear/mbt": "mbt/index.js",
  "@tear/mbt/cli": "mbt/cli.js",
  "@tear/host": "host/index.js",
  "@tear/host/test": "host/test.js",
  "@tear/host/gen": "host/gen.js",
  "@tear/host/schedule": "host/schedule.js",
  "@tear/host/db": "host/db/index.js",
  "@tear/host/effect": "host/effect/index.js",
  "@tear/host/system": "host/system/index.js",
  "@tear/host/preload": "host/system/preload.js",
  "@tear/host/preload-builtins": "host/system/preload-builtins.js",
  "@tear/host/node-loader": "host/system/node-loader.mjs",
  "@tear/host/builtins": "host/builtins/index.js",
  "@tear/host/js": "host/js/index.js",
  "@tear/host/record": "host/record/index.js",
  "@tear/host/dst": "host/dst/index.js",
  "@tear/host/dst/launcher": "host/dst/launcher.js",
  "@tear/bun-runner": "runners/bun/index.js",
  "@tear/bun-runner/preload": "runners/bun/preload.js",
  "@tear/bun-runner/worker-preload": "runners/bun/worker-preload.js",
  "@tear/vitest-pool": "runners/vitest/index.js",
  "@tear/vitest-pool/pool": "runners/vitest/pool.js",
  "@tear/vitest-pool/preload": "runners/vitest/preload.js",
  "@tear/vitest-pool/setup": "runners/vitest/setup.js",
  "@tear/jest-runner": "runners/jest/index.js",
  "@tear/jest-runner/runner": "runners/jest/runner.js",
  "@tear/jest-runner/environment": "runners/jest/environment.js",
  "@tear/jest-runner/setup": "runners/jest/setup.js",
  "@tear/jest-runner/ts-transform": "runners/jest/ts-transform.cjs",
};

const EXTERNAL_SPECIFIER_MAP: Readonly<Record<string, string>> = {
  "@tear/pbt": "@anomaly/tear/pbt",
  "@tear/pbt/bun": "@anomaly/tear/pbt/bun",
  "@tear/pbt/vitest": "@anomaly/tear/pbt/vitest",
  "@tear/pbt/jest": "@anomaly/tear/pbt/jest",
  "@tear/pbt/node": "@anomaly/tear/pbt/node",
  "@tear/mbt": "@anomaly/tear/mbt",
  "@tear/mbt/cli": "@anomaly/tear/mbt/cli",
  "@tear/host": "@anomaly/tear/host",
  "@tear/host/test": "@anomaly/tear/host/test",
  "@tear/host/gen": "@anomaly/tear/host/gen",
  "@tear/host/schedule": "@anomaly/tear/host/schedule",
  "@tear/host/db": "@anomaly/tear/host/db",
  "@tear/host/effect": "@anomaly/tear/host/effect",
  "@tear/host/system": "@anomaly/tear/host/system",
  "@tear/host/preload": "@anomaly/tear/host/preload",
  "@tear/host/preload-builtins": "@anomaly/tear/host/preload-builtins",
  "@tear/host/node-loader": "@anomaly/tear/host/node-loader",
  "@tear/host/builtins": "@anomaly/tear/host/builtins",
  "@tear/host/js": "@anomaly/tear/host/js",
  "@tear/host/record": "@anomaly/tear/host/record",
  "@tear/host/dst": "@anomaly/tear/dst",
  "@tear/host/dst/launcher": "@anomaly/tear/dst/launcher",
  "@tear/bun-runner": "@anomaly/tear/bun",
  "@tear/bun-runner/preload": "@anomaly/tear/bun/preload",
  "@tear/bun-runner/worker-preload": "@anomaly/tear/bun/worker-preload",
  "@tear/vitest-pool": "@anomaly/tear/vitest",
  "@tear/vitest-pool/pool": "@anomaly/tear/vitest/pool",
  "@tear/vitest-pool/preload": "@anomaly/tear/vitest/preload",
  "@tear/vitest-pool/setup": "@anomaly/tear/vitest/setup",
  "@tear/jest-runner": "@anomaly/tear/jest",
  "@tear/jest-runner/runner": "@anomaly/tear/jest/runner",
  "@tear/jest-runner/environment": "@anomaly/tear/jest/environment",
  "@tear/jest-runner/setup": "@anomaly/tear/jest/setup",
  "@tear/jest-runner/ts-transform": "@anomaly/tear/jest/ts-transform",
};

interface CompileUnit {
  readonly label: string;
  readonly pkgDir: string;
  readonly srcDir: string;
  readonly outDir: string;
  readonly types: readonly string[];
  readonly lib: readonly string[];
  readonly paths?: Record<string, string[]>;
  readonly assets?: readonly string[];
  /** Paths under `srcDir` (a file, or a directory prefix) kept out of the compile. */
  readonly exclude?: readonly string[];
}

function collectFiles(dir: string, predicate: (rel: string) => boolean): string[] {
  const out: string[] = [];
  const walk = (cur: string): void => {
    for (const entry of fs.readdirSync(cur, { withFileTypes: true })) {
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = path.relative(dir, full).split(path.sep).join("/");
        if (predicate(rel)) out.push(full);
      }
    }
  };
  walk(dir);
  out.sort();
  return out;
}

/** The source files a compile unit emits: its own sources, minus any excluded test-only tree. */
export function unitSources(unit: CompileUnit): {
  readonly tsFiles: readonly string[];
  readonly dtsFiles: readonly string[];
} {
  const included = (rel: string) =>
    !(unit.exclude ?? []).some((p) => rel === p || rel.startsWith(p + "/"));
  return {
    tsFiles: collectFiles(unit.srcDir, (rel) =>
      included(rel) && (rel.endsWith(".ts") || rel.endsWith(".tsx")) && !rel.endsWith(".d.ts"),
    ),
    dtsFiles: collectFiles(unit.srcDir, (rel) => included(rel) && rel.endsWith(".d.ts")),
  };
}

function compileUnit(unit: CompileUnit): void {
  const { tsFiles, dtsFiles } = unitSources(unit);

  const compilerOptions: ts.CompilerOptions = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    lib: unit.lib.map((l) => `lib.${l.toLowerCase()}.d.ts`),
    types: [...unit.types],
    strict: true,
    noImplicitOverride: true,
    noFallthroughCasesInSwitch: true,
    forceConsistentCasingInFileNames: true,
    skipLibCheck: true,
    noEmit: false,
    declaration: true,
    emitDeclarationOnly: false,
    rewriteRelativeImportExtensions: true,
    verbatimModuleSyntax: true,
    rootDir: unit.srcDir,
    outDir: unit.outDir,
    paths: unit.paths,
  };

  const host = ts.createCompilerHost(compilerOptions);
  host.getCurrentDirectory = () => unit.pkgDir;

  const program = ts.createProgram([...tsFiles, ...dtsFiles], compilerOptions, host);
  const emitResult = program.emit();
  const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);

  const errors = diagnostics.filter((d) => d.category === ts.DiagnosticCategory.Error);
  if (errors.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(errors, {
      getCurrentDirectory: () => unit.pkgDir,
      getCanonicalFileName: (f) => f,
      getNewLine: () => "\n",
    });
    throw new Error(`build-packages: TypeScript compilation failed for ${unit.label}:\n${formatted}`);
  }

  // Copy hand-written .d.ts files from src/ (tsc does not emit pre-existing .d.ts files).
  for (const dtsFile of dtsFiles) {
    const rel = path.relative(unit.srcDir, dtsFile);
    const dest = path.join(unit.outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(dtsFile, dest);
  }

  // Copy runtime non-TS assets.
  for (const assetRel of unit.assets ?? []) {
    const src = path.join(unit.srcDir, assetRel);
    const dest = path.join(unit.outDir, assetRel);
    if (!fs.existsSync(src)) {
      throw new Error(`build-packages: missing asset ${src}`);
    }
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(src, dest);
  }
}

function toPosixRelative(fromFile: string, toFile: string): string {
  let rel = path.relative(path.dirname(fromFile), toFile).split(path.sep).join("/");
  if (!rel.startsWith(".")) rel = "./" + rel;
  return rel;
}

const IMPORT_LIKE_RE =
  /((?:\b(?:from|import|require)\s*\(?|\brequire\.resolve\s*\()\s*)(["'])(@tear\/[^"']+)\2/g;

const PRELOAD_STRINGS: readonly [string, string][] = [
  ['"@tear/host/preload"', '"@anomaly/tear/host/preload"'],
  ['"@tear/host/preload-builtins"', '"@anomaly/tear/host/preload-builtins"'],
  ['"@tear/host/js"', '"@anomaly/tear/host/js"'],
  ['"@tear/host/node-loader"', '"@anomaly/tear/host/node-loader"'],
];

function rewriteSpecifiers(
  distRoot: string,
  mode: "internal-relative" | "external-anomaly",
): void {
  const files = collectFiles(
    distRoot,
    (rel) => rel.endsWith(".js") || rel.endsWith(".d.ts") || rel.endsWith(".mjs"),
  );

  for (const file of files) {
    const orig = fs.readFileSync(file, "utf8");
    let next = orig.replace(
      IMPORT_LIKE_RE,
      (_match, prefix: string, quote: string, spec: string) => {
        if (mode === "internal-relative") {
          const targetRel = CORE_SUBPATH_TO_DIST[spec];
          if (!targetRel) {
            throw new Error(
              `build-packages: unmapped internal specifier ${JSON.stringify(spec)} in ${file}`,
            );
          }
          const relPath = toPosixRelative(file, path.join(distRoot, targetRel));
          return `${prefix}${quote}${relPath}${quote}`;
        } else {
          const mapped = EXTERNAL_SPECIFIER_MAP[spec];
          if (!mapped) {
            throw new Error(
              `build-packages: unmapped external specifier ${JSON.stringify(spec)} in ${file}`,
            );
          }
          return `${prefix}${quote}${mapped}${quote}`;
        }
      },
    );

    // In emitted .d.ts files, TypeScript preserves relative .ts/.tsx extensions; rewrite them to .js
    // so external consumers with moduleResolution: "NodeNext" or "bundler" (without allowImportingTsExtensions) typecheck cleanly.
    if (file.endsWith(".d.ts")) {
      next = next.replace(
        /((?:\b(?:from|import)\s*\(?)\s*)(["'])(\.\.?\/[^"']+?)(?<!\.d)\.tsx?\2/g,
        "$1$2$3.js$2",
      );
    }

    // Rewrite runtime preload string literals (JS_PRELOAD, effect-host, cloudflare, node-loader).
    for (const [fromLit, toLit] of PRELOAD_STRINGS) {
      if (next.includes(fromLit)) {
        next = next.replaceAll(fromLit, toLit);
      }
    }

    if (next !== orig) {
      fs.writeFileSync(file, next, "utf8");
    }

    // Verify zero dangling import/export/require of @tear/* remain.
    const leftover = next.match(IMPORT_LIKE_RE);
    if (leftover && leftover.length > 0) {
      throw new Error(
        `build-packages: dangling @tear/* import in ${file}: ${leftover.join(", ")}`,
      );
    }
  }
}

function verifyPackageExports(pkgDir: string): void {
  const pkgPath = path.join(pkgDir, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8")) as {
    name: string;
    exports?: Record<string, unknown>;
  };
  const checkTarget = (key: string, val: unknown): void => {
    if (typeof val === "string") {
      const full = path.join(pkgDir, val);
      if (!fs.existsSync(full)) {
        throw new Error(
          `build-packages: ${pkg.name} exports[${JSON.stringify(key)}] target missing: ${val}`,
        );
      }
    } else if (val && typeof val === "object") {
      for (const [subKey, subVal] of Object.entries(val as Record<string, unknown>)) {
        checkTarget(`${key}.${subKey}`, subVal);
      }
    }
  };
  for (const [k, v] of Object.entries(pkg.exports ?? {})) {
    checkTarget(k, v);
  }
}

export function coreCompileUnits(repoRoot: string, distRoot: string): CompileUnit[] {
  return [
    {
      label: "@anomaly/tear/pbt",
      pkgDir: path.join(repoRoot, "pbt", "typescript"),
      srcDir: path.join(repoRoot, "pbt", "typescript", "src"),
      outDir: path.join(distRoot, "pbt"),
      types: ["bun", "node"],
      lib: ["ES2023"],
      assets: ["core/tear_pbt.wasm"],
      // The conformance runner and its DSL are test-only; only the library ships.
      exclude: ["conformance-runner.ts", "conformance"],
    },
    {
      label: "@anomaly/tear/host",
      pkgDir: path.join(repoRoot, "hosts", "typescript"),
      srcDir: path.join(repoRoot, "hosts", "typescript", "src"),
      outDir: path.join(distRoot, "host"),
      types: ["bun"],
      lib: ["ES2023"],
      paths: { ws: ["./test/ws.d.ts"] },
      assets: ["system/node-loader.mjs"],
    },
    {
      label: "@anomaly/tear/mbt",
      pkgDir: path.join(repoRoot, "mbt", "typescript"),
      srcDir: path.join(repoRoot, "mbt", "typescript", "src"),
      outDir: path.join(distRoot, "mbt"),
      types: ["bun"],
      lib: ["ES2023"],
    },
    {
      label: "@anomaly/tear/bun",
      pkgDir: path.join(repoRoot, "runners", "bun"),
      srcDir: path.join(repoRoot, "runners", "bun", "src"),
      outDir: path.join(distRoot, "runners", "bun"),
      types: ["bun"],
      lib: ["ES2023"],
    },
    {
      label: "@anomaly/tear/vitest",
      pkgDir: path.join(repoRoot, "runners", "vitest"),
      srcDir: path.join(repoRoot, "runners", "vitest", "src"),
      outDir: path.join(distRoot, "runners", "vitest"),
      types: ["node"],
      lib: ["ES2023", "DOM"],
    },
    {
      label: "@anomaly/tear/jest",
      pkgDir: path.join(repoRoot, "runners", "jest"),
      srcDir: path.join(repoRoot, "runners", "jest", "src"),
      outDir: path.join(distRoot, "runners", "jest"),
      types: ["node"],
      lib: ["ES2023", "DOM"],
      assets: ["dst-bridge.cjs", "ts-transform.cjs"],
    },
  ];
}

/**
 * Copies the repository's agent skill into the npm package, so `@anomaly/tear` ships
 * `skills/tear/SKILL.md`. The copy is generated (gitignored), never committed.
 */
export function stageSkill(repoRoot: string = REPO_ROOT): void {
  const srcDir = path.join(repoRoot, "skills", "tear");
  const skillFile = path.join(srcDir, "SKILL.md");
  if (!fs.existsSync(skillFile)) {
    throw new Error(`build-packages: missing agent skill ${skillFile}`);
  }
  const dest = path.join(repoRoot, "npm", "tear", "skills");
  fs.rmSync(dest, { recursive: true, force: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.cpSync(srcDir, path.join(dest, "tear"), { recursive: true });
}

// The splitter and Jest need the JS compiler API. TypeScript 7's sync transport still
// requires stdout._handle.fd under Bun (oven-sh/bun#39747). Neither consumer needs tsc or lib.*.d.ts.
export function stageTypeScript(distRoot: string): void {
  const compiler = fileURLToPath(import.meta.resolve("typescript-legacy"));
  const root = path.dirname(path.dirname(compiler));
  const dest = path.join(distRoot, "typescript");
  fs.mkdirSync(dest, { recursive: true });
  fs.copyFileSync(compiler, path.join(dest, "compiler.cjs"));
  fs.writeFileSync(path.join(dest, "version.json"), JSON.stringify({ version: ts.version }) + "\n");
  for (const file of ["LICENSE.txt", "ThirdPartyNoticeText.txt"]) {
    fs.copyFileSync(path.join(root, file), path.join(dest, file));
  }
}

export function buildCore(repoRoot: string = REPO_ROOT): void {
  const distRoot = path.join(repoRoot, "npm", "tear", "dist");
  fs.rmSync(distRoot, { recursive: true, force: true });
  fs.mkdirSync(distRoot, { recursive: true });

  const units = coreCompileUnits(repoRoot, distRoot);
  for (const unit of units) {
    compileUnit(unit);
  }
  rewriteSpecifiers(distRoot, "internal-relative");
  stageTypeScript(distRoot);
  verifyPackageExports(path.join(repoRoot, "npm", "tear"));
  stageSkill(repoRoot);
}

export function buildBrowser(repoRoot: string = REPO_ROOT): void {
  const pkgDir = path.join(repoRoot, "hosts", "browser");
  const distRoot = path.join(pkgDir, "dist");
  fs.rmSync(distRoot, { recursive: true, force: true });
  fs.mkdirSync(distRoot, { recursive: true });

  compileUnit({
    label: "@anomaly/tear-browser",
    pkgDir,
    srcDir: path.join(pkgDir, "src"),
    outDir: distRoot,
    types: ["bun"],
    lib: ["ES2023"],
    assets: ["page/shim.js"],
  });
  rewriteSpecifiers(distRoot, "external-anomaly");
  verifyPackageExports(pkgDir);
}

export function buildCloudflare(repoRoot: string = REPO_ROOT): void {
  const pkgDir = path.join(repoRoot, "hosts", "cloudflare");
  const distRoot = path.join(pkgDir, "dist");
  fs.rmSync(distRoot, { recursive: true, force: true });
  fs.mkdirSync(distRoot, { recursive: true });

  compileUnit({
    label: "@anomaly/tear-cloudflare",
    pkgDir,
    srcDir: path.join(pkgDir, "src"),
    outDir: distRoot,
    types: ["bun"],
    lib: ["ES2023"],
  });
  rewriteSpecifiers(distRoot, "external-anomaly");
  verifyPackageExports(pkgDir);
}

function main(argv: readonly string[]): void {
  let only: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    if (arg === "--only") {
      only = argv[++i];
      if (!only) throw new Error("build-packages: --only requires core|browser|cloudflare");
    } else if (arg === "-h" || arg === "--help") {
      process.stdout.write("Usage: bun npm/scripts/build-packages.ts [--only core|browser|cloudflare]\n");
      return;
    } else {
      throw new Error(`build-packages: unknown argument ${JSON.stringify(arg)}`);
    }
  }

  const start = Date.now();
  if (!only || only === "core") {
    buildCore(REPO_ROOT);
    process.stdout.write("built @anomaly/tear -> npm/tear/dist/\n");
  }
  if (!only || only === "browser") {
    buildBrowser(REPO_ROOT);
    process.stdout.write("built @anomaly/tear-browser -> hosts/browser/dist/\n");
  }
  if (!only || only === "cloudflare") {
    buildCloudflare(REPO_ROOT);
    process.stdout.write("built @anomaly/tear-cloudflare -> hosts/cloudflare/dist/\n");
  }
  process.stdout.write(`done in ${Date.now() - start}ms\n`);
}

if (import.meta.main) {
  try {
    main(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  }
}

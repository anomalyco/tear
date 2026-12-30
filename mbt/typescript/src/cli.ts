#!/usr/bin/env bun
/**
 * What `tear test` runs to use a test file:
 *
 *   bun @tear/mbt/cli describe <file> <out.json>   what the file declares: its tests, and for a
 *                                                  test of process hosts its hosts, links and clock
 *   bun @tear/mbt/cli host <file> [id]             serves a file's local-host tests on tear's channel
 *   bun @tear/mbt/cli driver <file>                serves a file's process-host test on tear's channel
 *   bun @tear/mbt/cli system-host <file> <host>    serves one process host of that test
 *
 * A file's default export is a test (`test({...})` from `@tear/mbt`). A test whose hosts are all
 * local (`host({...})`) runs in one host process (`host`). A test whose hosts are all process
 * hosts (`js()`, `effectHost()`, `browser()`, `cloudflare()`) runs as one process per host plus
 * a driver for its hooks. A component's host comes from its AST-sliced `host-entry.ts`, so
 * DOM-only code in `mount()`'s imports never runs in Bun.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { serveTests } from "@tear/host";
import { raw, serveSystem, thrownStack } from "@tear/host/system";
import { componentHost, describeComponent, isComponentFile, loadComponentDeclaration, loadComponentHost } from "./component.ts";
import type { ComponentDeclarationMeta } from "./component.ts";
import { serveDriver } from "./driver.ts";
import {
  DEFAULT_HORIZON_MS,
  EPOCH_NS,
  isProcessHost,
  processHostEngine,
  processHostMaxTrials,
  processHostNodes,
  type Links,
  type ProcessHost,
} from "./hosts.ts";
import { isLocalTest, isTest, testInfo, type Test, type TestInfo } from "./test.ts";
import { formatError } from "./util.ts";

function message(err: unknown): string {
  return formatError(err);
}

/** This package's directory: a frame in it says nothing about the file being read. */
const OWN = dirname(fileURLToPath(import.meta.url)) + sep;

/** Where a file threw while it was read, or `undefined` when it was refused rather than threw. */
function fileStack(err: unknown): string | undefined {
  const frames = (thrownStack(err) ?? "").split("\n").filter((f) => f !== "" && !f.includes(OWN));
  return frames.length === 0 ? undefined : frames.join("\n");
}

/** The tests a module exports: the default export first, then the named ones by id. */
export function testExports(mod: Record<string, unknown>): Test[] {
  const found: Test[] = [];
  const seen = new Set<unknown>();
  for (const value of Object.values(mod)) {
    if (!isTest(value) || seen.has(value)) continue;
    seen.add(value);
    found.push(value);
  }
  const byId = (a: Test, b: Test) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const fallback = found.find((t) => t === mod["default"]);
  const rest = found.filter((t) => t !== fallback).sort(byId);
  return fallback === undefined ? rest : [fallback, ...rest];
}

/** A file's default export, which a process-host test and a component must have. */
function defaultTest(file: string, mod: Record<string, unknown>): Test {
  const test = mod["default"];
  if (!isTest(test)) throw new Error(`${file}: export default test({...})`);
  return test;
}

/** One process host of a test, as `tear test` starts it. */
export interface HostDeclaration {
  name: string;
  engine: "bun" | "node";
  /** For a Node host, `@tear/host/node-loader`: imported before its preloads. */
  nodeLoader?: string;
  nodes: string[];
  dynamic: string[];
  preload: string[];
  maxTrials?: number;
  keepModules?: boolean;
  ring2Only?: boolean;
}

/** A test file's declaration, as `tear test` reads it. */
export interface TestDeclaration {
  /** Every test the file exports, the default first. */
  tests: TestInfo[];
  /** The test the declaration's process hosts belong to. */
  test: TestInfo;
  /** One entry per process host; empty when the file's tests have local hosts. */
  hosts: HostDeclaration[];
  services: string[];
  links: Links;
  horizonMs: number;
  epochNs: string;
  component?: ComponentDeclarationMeta;
}

function hasKeepModules(h: ProcessHost): boolean {
  if (h.keepModules === true) return true;
  if ((h as { options?: { keepModules?: unknown } }).options?.keepModules === true) return true;
  const p = typeof h.platform === "function" ? h.platform() : h.platform;
  return (
    (p as { keepModules?: unknown } | undefined)?.keepModules === true ||
    (p as { options?: { keepModules?: unknown } } | undefined)?.options?.keepModules === true
  );
}

/**
 * Tear packages whose bare imports fall back to `TEAR_FALLBACK_ROOT` when the test file's own
 * directory doesn't install them.
 */
const FALLBACK_PACKAGES = [
  "@anomaly/tear",
  "@anomaly/tear-browser",
  "@anomaly/tear-cloudflare",
  "@tear/mbt",
  "@tear/host",
  "@tear/pbt",
  "@tear/browser",
  "@tear/cloudflare",
] as const;

function findPackageJson(pkg: string, startDir: string): string | null {
  try {
    return Bun.resolveSync(`${pkg}/package.json`, startDir);
  } catch {
    // Packages like `@tear/mbt` omit `"./package.json"` from `exports`; walk ancestor `node_modules`.
    let dir = resolve(startDir);
    for (;;) {
      const candidate = join(dir, "node_modules", ...pkg.split("/"), "package.json");
      if (existsSync(candidate)) return candidate;
      const parent = dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  }
}

function exportedSpecifiers(pkg: string, pkgJsonPath: string): string[] {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(pkgJsonPath, "utf8"));
  } catch {
    return [pkg];
  }
  const exportsField =
    raw !== null && typeof raw === "object"
      ? (raw as Record<string, unknown>)["exports"]
      : undefined;
  if (exportsField === undefined || exportsField === null || typeof exportsField === "string") {
    return [pkg];
  }
  if (typeof exportsField !== "object" || Array.isArray(exportsField)) {
    return [pkg];
  }
  const keys = Object.keys(exportsField as Record<string, unknown>);
  if (keys.length === 0) return [pkg];
  if (!keys.some((k) => k.startsWith("."))) {
    // Top-level conditional export map (e.g. `{ import, default }`) for the package root.
    return [pkg];
  }
  const specs: string[] = [];
  for (const key of keys) {
    if (key === ".") {
      specs.push(pkg);
    } else if (key.startsWith("./") && !key.includes("*") && key !== "./package.json") {
      specs.push(`${pkg}/${key.slice(2)}`);
    }
  }
  return specs;
}

function isFallbackTearSpecifier(specifier: string): boolean {
  return (
    specifier === "@anomaly/tear" ||
    specifier.startsWith("@anomaly/tear/") ||
    specifier === "@anomaly/tear-browser" ||
    specifier.startsWith("@anomaly/tear-browser/") ||
    specifier === "@anomaly/tear-cloudflare" ||
    specifier.startsWith("@anomaly/tear-cloudflare/") ||
    specifier.startsWith("@tear/")
  );
}

function isFallbackResolveError(err: unknown): boolean {
  const code = err !== null && typeof err === "object" ? (err as { code?: unknown }).code : undefined;
  return (
    code === "ERR_MODULE_NOT_FOUND" ||
    code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ||
    code === "MODULE_NOT_FOUND"
  );
}

interface NodeResolveContext {
  parentURL?: string;
  conditions?: string[];
  importAttributes?: Record<string, string>;
}

interface NodeResolveResult {
  url: string;
  format?: string | null;
  shortCircuit?: boolean;
}

type NodeNextResolve = (specifier: string, context?: NodeResolveContext) => NodeResolveResult;

interface NodeModuleHooksApi {
  registerHooks?: (hooks: {
    resolve?: (specifier: string, context: NodeResolveContext, nextResolve: NodeNextResolve) => NodeResolveResult;
  }) => void;
  register?: (specifier: string, options?: { data?: unknown }) => void;
}

async function installNodeFallbackResolver(fallbackRoot: string): Promise<void> {
  const fallbackParentUrl = pathToFileURL(join(fallbackRoot, "__tear_fallback__.mjs")).href;
  const nodeModule = (await import("node:module")) as unknown as NodeModuleHooksApi;
  if (typeof nodeModule.registerHooks === "function") {
    nodeModule.registerHooks({
      resolve(specifier, context, nextResolve) {
        if (!isFallbackTearSpecifier(specifier)) {
          return nextResolve(specifier, context);
        }
        try {
          return nextResolve(specifier, context);
        } catch (err) {
          if (context.parentURL === fallbackParentUrl || !isFallbackResolveError(err)) {
            throw err;
          }
          return nextResolve(specifier, { ...context, parentURL: fallbackParentUrl });
        }
      },
    });
    return;
  }
  if (typeof nodeModule.register === "function") {
    const loaderSource = [
      "let fallbackParentUrl;",
      "export function initialize(data) { fallbackParentUrl = data.fallbackParentUrl; }",
      "export async function resolve(specifier, context, nextResolve) {",
      "  if (!/^@(?:anomaly\\/tear(?:-(?:browser|cloudflare))?(?:\\/|$)|tear\\/)/.test(specifier)) {",
      "    return nextResolve(specifier, context);",
      "  }",
      "  try {",
      "    return await nextResolve(specifier, context);",
      "  } catch (err) {",
      "    const code = err && typeof err === 'object' ? err.code : undefined;",
      "    if (",
      "      context.parentURL === fallbackParentUrl ||",
      "      (code !== 'ERR_MODULE_NOT_FOUND' && code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED' && code !== 'MODULE_NOT_FOUND')",
      "    ) {",
      "      throw err;",
      "    }",
      "    return nextResolve(specifier, { ...context, parentURL: fallbackParentUrl });",
      "  }",
      "}",
    ].join("\n");
    nodeModule.register(`data:text/javascript,${encodeURIComponent(loaderSource)}`, {
      data: { fallbackParentUrl },
    });
  }
}

/**
 * When `mbt_cli` fell back from the test file's directory to `cwd`, registers a runtime resolver
 * hook (Bun plugin on Bun, `node:module` hook on Node) so bare imports of tear packages from the
 * out-of-tree test file (and its helpers) resolve from `fallbackRoot` whenever `fileDir` doesn't
 * already resolve them locally.
 */
async function installFallbackResolver(fallbackRoot: string, fileDir: string): Promise<void> {
  if (typeof Bun === "undefined") {
    await installNodeFallbackResolver(fallbackRoot);
    return;
  }
  const targets = new Map<string, string>();
  for (const pkg of FALLBACK_PACKAGES) {
    const pkgJson = findPackageJson(pkg, fallbackRoot);
    if (pkgJson === null) continue;
    for (const spec of exportedSpecifiers(pkg, pkgJson)) {
      // A local copy next to the test file always wins.
      try {
        Bun.resolveSync(spec, fileDir);
        continue;
      } catch {
        // Not installed in `fileDir`: fall back to `fallbackRoot`.
      }
      try {
        targets.set(spec, Bun.resolveSync(spec, fallbackRoot));
      } catch {
        // Subpath not resolvable under current export conditions; skip.
      }
    }
  }
  if (targets.size === 0) return;
  Bun.plugin({
    name: "tear-fallback-resolve",
    setup(build) {
      for (const [spec, target] of targets) {
        build.module(spec, async () => {
          const mod = (await import(pathToFileURL(target).href)) as Record<string, unknown>;
          return { exports: mod, loader: "object" };
        });
      }
    },
  });
}

/**
 * A preload as Bun will load it: from the test file's directory, or for a package specifier
 * that isn't installed there (`@tear/host/preload` nested under `@tear/mbt`), from the fallback
 * root (when `mbt_cli` fell back to `cwd`) or @tear/mbt's own directory.
 */
function resolvePreload(p: string, dir: string): string {
  try {
    return Bun.resolveSync(p, dir);
  } catch (err) {
    if (p.startsWith(".") || p.startsWith("/")) throw err;
    const fallbackRoot = process.env["TEAR_FALLBACK_ROOT"];
    if (fallbackRoot) {
      try {
        return Bun.resolveSync(p, fallbackRoot);
      } catch {}
    }
    return Bun.resolveSync(p, dirname(fileURLToPath(import.meta.url)));
  }
}

/** The process hosts of `test`, as `tear test` starts them. */
function processHostsOf(file: string, test: Test, dir: string): HostDeclaration[] {
  return Object.entries(test.hosts).map(([name, host]) => {
    if (!isProcessHost(host)) {
      throw new Error(`${file}: test "${test.id}" has a local host "${name}" beside process hosts`);
    }
    const preload = typeof host.preload === "string" ? [host.preload] : [...(host.preload ?? [])];
    const maxTrials = processHostMaxTrials(name, host);
    const engine = processHostEngine(name, host);
    const ring2Only = host.ring2Only === true || (host as { kind?: unknown }).kind === "tear-browser-host";
    const keepModules = hasKeepModules(host);
    return {
      name,
      engine,
      ...(engine === "node" ? { nodeLoader: resolvePreload("@tear/host/node-loader", dir) } : {}),
      nodes: processHostNodes(name, host),
      dynamic: [...(host.dynamic ?? [])],
      preload: preload.map((p) => resolvePreload(p, dir)),
      ...(maxTrials === undefined ? {} : { maxTrials }),
      ...(keepModules ? { keepModules: true } : {}),
      ...(ring2Only ? { ring2Only: true } : {}),
    };
  });
}

function servicesOf(tests: readonly Test[]): string[] {
  return [...new Set(tests.flatMap((t) => t.services ?? []))];
}

/**
 * Reads a module's tests. A test whose hosts are process hosts is described with the hosts,
 * links and clock `tear test` needs; a file of local-host tests only lists them.
 */
export function describeTests(file: string, mod: Record<string, unknown>): TestDeclaration {
  const tests = testExports(mod);
  if (tests.length === 0) {
    throw new Error(`${file}: export default test({...})`);
  }
  const local = tests.filter((t) => isLocalTest(t));
  if (local.length === tests.length) {
    const infos = tests.map((t) => testInfo(t));
    return {
      tests: infos,
      test: infos[0]!,
      hosts: [],
      services: servicesOf(tests),
      links: {},
      horizonMs: 0,
      epochNs: EPOCH_NS.toString(),
    };
  }
  if (local.length > 0) {
    throw new Error(`${file}: a file's tests are all local or all process hosts, not both`);
  }
  if (tests.length > 1) {
    throw new Error(`${file}: a file of process-host tests declares one test, found ${tests.map((t) => `"${t.id}"`).join(", ")}`);
  }
  const test = tests[0]!;
  if (mod["default"] !== test) {
    throw new Error(`${file}: a process-host test is the file's default export: export default test({...})`);
  }
  const info = testInfo(test);
  return {
    tests: [info],
    test: info,
    hosts: processHostsOf(file, test, dirname(file)),
    services: [...(test.services ?? [])],
    links: test.links ?? {},
    horizonMs: test.horizonMs ?? DEFAULT_HORIZON_MS,
    epochNs: EPOCH_NS.toString(),
  };
}

/**
 * Reads a file's declaration: a component's from its AST-sliced host entry, a test file's by
 * importing it (`TEAR_ROLE=discover`).
 */
export async function describeFile(file: string): Promise<TestDeclaration> {
  process.env["TEAR_ROLE"] = "discover";
  if (isComponentFile(file)) return describeComponent(file);
  const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  return describeTests(file, mod);
}

/** Serves process host `h` on tear's channel (what a host process runs). */
export async function serveSystemHost(h: ProcessHost): Promise<void> {
  if (typeof h.serve === "function") return h.serve();
  const make = async <T>(v: T | (() => T | Promise<T>) | undefined, what: string): Promise<T> => {
    if (v === undefined) throw new Error(`the host has no ${what}`);
    return typeof v === "function" ? await (v as () => T | Promise<T>)() : v;
  };
  return serveSystem(await make(h.platform, "platform"), await make(h.runtime, "runtime"));
}

async function serveSystemHostOf(file: string, name: string): Promise<void> {
  if (isComponentFile(file)) {
    const h = await loadComponentHost(file);
    await serveSystemHost(h);
    raw.exit(0);
  }
  // A file URL: Node reads `#` and `%` in a bare path as URL syntax.
  const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  const test = defaultTest(file, mod);
  const h = (test.hosts as Record<string, unknown>)[name];
  if (!isProcessHost(h)) {
    throw new Error(`${file}: test "${test.id}" has no process host "${name}"`);
  }
  await serveSystemHost(h);
  // Whatever the app left running mustn't keep the host alive once tear hung up.
  raw.exit(0);
}

async function serveHost(file: string, id: string | undefined): Promise<void> {
  // The app loads with the hook table in place (every wrapper passing through while no trial
  // runs), so a timer function it keeps at its top level (`const st = setTimeout`) is the
  // wrapper. The table goes back right after: that wrapper asks the hooks' shared state on every
  // call, so a `clock: "virtual"` host (which takes the table again) still reaches it.
  const { releaseBoot } = await import("./host-boot.ts");
  let tests: Test[];
  try {
    const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
    tests = testExports(mod);
  } finally {
    releaseBoot();
  }
  if (id !== undefined) tests = tests.filter((t) => t.id === id);
  if (tests.length === 0) {
    throw new Error(id === undefined ? `${file}: no tests to serve` : `${file}: no test "${id}"`);
  }
  for (const t of tests) {
    if (!isLocalTest(t)) {
      throw new Error(`${file}: test "${t.id}" has process hosts: the driver role serves it`);
    }
  }
  await serveTests(tests);
}

async function serveDriverFile(file: string): Promise<void> {
  if (isComponentFile(file)) {
    const { test } = await loadComponentDeclaration(file, "driver");
    componentHost(test, resolve(file));
    return serveDriver(test);
  }
  const mod = (await import(pathToFileURL(file).href)) as Record<string, unknown>;
  const test = defaultTest(file, mod);
  if (isLocalTest(test)) {
    throw new Error(`${file}: test "${test.id}" has local hosts: the host role serves it`);
  }
  return serveDriver(test);
}

const USAGE =
  "usage: bun @tear/mbt/cli describe <file> <out.json> | host <file> [id] | driver <file> | system-host <file> <host>";

async function main(argv: string[]): Promise<void> {
  // Pin TZ and locale so a test never depends on the machine's, unless TEAR_PASSTHROUGH_ENV
  // asks for the parent's values (openSystem applies them to this process's environment).
  const passthrough = new Set(
    (process.env["TEAR_PASSTHROUGH_ENV"] ?? "")
      .split(",")
      .map((name) => name.trim()),
  );
  if (!passthrough.has("TZ")) process.env["TZ"] = "UTC";
  if (!passthrough.has("LC_ALL")) process.env["LC_ALL"] = "C";
  const [cmd, rawFile, arg] = argv;
  if (!cmd || !rawFile) throw new Error(USAGE);
  if ((cmd === "describe" || cmd === "system-host") && !arg) throw new Error(USAGE);
  const file = resolve(rawFile);
  const fallbackRoot = process.env["TEAR_FALLBACK_ROOT"];
  if (fallbackRoot) {
    await installFallbackResolver(fallbackRoot, dirname(file));
  }
  switch (cmd) {
    case "describe": {
      let out: unknown;
      try {
        out = await describeFile(file);
      } catch (err) {
        const stack = fileStack(err);
        out = { error: message(err), ...(stack === undefined ? {} : { stack }) };
      }
      await Bun.write(arg!, JSON.stringify(out));
      // Whatever a package left running mustn't keep the listing alive.
      raw.exit(0);
    }
    case "host":
      return serveHost(file, arg);
    case "driver":
      return serveDriverFile(file);
    case "system-host":
      return serveSystemHostOf(file, arg!);
    default:
      throw new Error(`unknown command "${cmd}"`);
  }
}

/** Runs the CLI for `argv` (what `bun @tear/mbt/cli ...` runs, and the published alias's entry). */
export function runCli(argv: string[]): void {
  main(argv).catch((err: unknown) => {
    console.error(message(err));
    raw.exit(3);
  });
}

if (import.meta.main) {
  runCli(process.argv.slice(2));
}

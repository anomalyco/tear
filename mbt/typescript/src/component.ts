/**
 * Single-file component tests (`*.tear.tsx` / `*.tear.jsx`), one shape only:
 *
 *     export default test({ hosts: { ui: browser({ build, … }) }, … });
 *     export function mount(root, ctx) { ... }
 *
 * A component is a test whose one host is a `browser()` host and whose file exports `mount`.
 * Uses the TypeScript AST splitter (`ast-split.ts`, lazy-loaded so non-component workers never
 * load `typescript`) to write clean browser-only and host-only entries under
 * `<projectRoot>/node_modules/.cache/tear/<hash>/`.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type { TestDeclaration } from "./cli.ts";
import { DEFAULT_HORIZON_MS, EPOCH_NS, processHostMaxTrials, type ProcessHost } from "./hosts.ts";
import { isTest, testInfo, type Test } from "./test.ts";

export function isComponentFile(file: string): boolean {
  return /\.tear\.[jt]sx$/.test(file);
}

export type ComponentBuildSpec =
  | { kind: "bun" }
  | { kind: "vite"; runner: string; config?: string; excludePlugins?: string[] }
  | { kind: "command"; argv?: string[]; shell?: string; cwd?: string };

export interface ComponentEntry {
  /** Project root (nearest package.json). */
  root: string;
  entryHtml: string;
  entryJs: string;
  mountEntry: string;
  hostEntry: string;
  /** Absolute paths of relative imports referenced by `mount()` (hashed for build cache). */
  watchFiles: string[];
}

export interface ComponentDeclarationMeta extends ComponentEntry {
  build: ComponentBuildSpec;
}

const FNV_OFFSET_64 = 0xcbf29ce484222325n;
const FNV_PRIME_64 = 0x100000001b3n;
const MASK_64 = (1n << 64n) - 1n;

function fnv1a64(input: string): bigint {
  let h = FNV_OFFSET_64;
  for (const b of new TextEncoder().encode(input)) {
    h ^= BigInt(b);
    h = (h * FNV_PRIME_64) & MASK_64;
  }
  return h;
}

const FNV_OFFSET_128 = 0x6c62272e07bb014262b821756295c58dn;
const FNV_PRIME_128 = 0x0000000001000000000000000000013bn;
const MASK_128 = (1n << 128n) - 1n;
const MAX_CONTENT_HASH_BYTES = 4 * 1024 * 1024;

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
function fnv128File(filePath: string): string | null {
  try {
    const st = statSync(filePath, { bigint: true });
    if (!st.isFile()) return null;
    let h = FNV_OFFSET_128;
    if (st.size <= BigInt(MAX_CONTENT_HASH_BYTES)) {
      const bytes = readFileSync(filePath);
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

function projectRootOf(file: string): string {
  let dir = dirname(resolve(file));
  for (;;) {
    if (existsSync(join(dir, "package.json"))) return dir;
    const up = dirname(dir);
    if (up === dir) return dirname(resolve(file));
    dir = up;
  }
}

function viteRunnerPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), import.meta.url.endsWith(".ts") ? "vite-runner.ts" : "vite-runner.js");
}

/** Writes `path` atomically (temp + rename), skipping the write when contents are unchanged. */
function writeIfChangedAtomic(path: string, content: string): void {
  try {
    if (readFileSync(path, "utf8") === content) return;
  } catch {
    // Missing or unreadable: write fresh.
  }
  const tmp = `${path}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`;
  try {
    writeFileSync(tmp, content);
    renameSync(tmp, path);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
}

type RawViteBuild = {
  readonly config?: string;
  readonly excludePlugins?: readonly string[];
};

type RawBuild =
  | "vite"
  | { readonly vite: RawViteBuild }
  | string
  | readonly string[]
  | { readonly command: string | readonly string[]; readonly cwd?: string };

export function normalizeBuild(build: RawBuild | undefined, root: string): ComponentBuildSpec {
  if (build === undefined) return { kind: "bun" };
  if (build === "vite") return { kind: "vite", runner: viteRunnerPath() };
  if (typeof build === "string") {
    const trimmed = build.trim();
    if (trimmed.length === 0) throw new Error("browser({ build }): build command is empty");
    return { kind: "command", shell: trimmed };
  }
  if (Array.isArray(build)) {
    if (build.length === 0) throw new Error("browser({ build }): build command array is empty");
    return { kind: "command", argv: [...build] };
  }
  if (typeof build === "object" && build !== null && "vite" in build) {
    if ("command" in build) {
      throw new Error("browser({ build }): specify either vite or command, not both");
    }
    const raw = build.vite;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      throw new Error("browser({ build: { vite } }): vite must be an options object");
    }
    for (const key of Object.keys(raw)) {
      if (key !== "config" && key !== "excludePlugins") {
        throw new Error(
          `browser({ build: { vite } }): unknown option ${JSON.stringify(key)} (expected "config" or "excludePlugins")`,
        );
      }
    }
    let config: string | undefined;
    if (raw.config !== undefined) {
      if (typeof raw.config !== "string" || raw.config.trim().length === 0) {
        throw new Error("browser({ build: { vite: { config } } }): config must be a non-empty string");
      }
      config = resolve(root, raw.config.trim());
    }
    let excludePlugins: string[] | undefined;
    if (raw.excludePlugins !== undefined) {
      if (!Array.isArray(raw.excludePlugins)) {
        throw new Error("browser({ build: { vite: { excludePlugins } } }): excludePlugins must be an array of strings");
      }
      excludePlugins = [];
      for (const p of raw.excludePlugins) {
        if (typeof p !== "string" || p.trim().length === 0) {
          throw new Error("browser({ build: { vite: { excludePlugins } } }): plugin names must be non-empty strings");
        }
        excludePlugins.push(p.trim());
      }
    }
    return {
      kind: "vite",
      runner: viteRunnerPath(),
      ...(config !== undefined ? { config } : {}),
      ...(excludePlugins !== undefined && excludePlugins.length > 0 ? { excludePlugins } : {}),
    };
  }
  if (typeof build === "object" && build !== null && "command" in build) {
    const cwd = build.cwd !== undefined ? resolve(root, build.cwd) : undefined;
    if (typeof build.command === "string") {
      const trimmed = build.command.trim();
      if (trimmed.length === 0) throw new Error("browser({ build: { command } }): command is empty");
      return { kind: "command", shell: trimmed, ...(cwd !== undefined ? { cwd } : {}) };
    }
    if (Array.isArray(build.command) && build.command.length > 0) {
      return { kind: "command", argv: [...build.command], ...(cwd !== undefined ? { cwd } : {}) };
    }
    throw new Error("browser({ build: { command } }): command must be a non-empty string or string[]");
  }
  throw new Error(`browser({ build }): unsupported build value ${JSON.stringify(build)}`);
}

/**
 * Generates the browser-only and host-only entry files for a component test under
 * `<projectRoot>/node_modules/.cache/tear/<hash>/`.
 */
export async function componentEntry(file: string, source: string): Promise<ComponentEntry> {
  const { extractBrowserSlice, extractHostSlice } = await import("./ast-split.ts");
  const absFile = resolve(file);
  const root = projectRootOf(absFile);
  const dir = join(root, "node_modules", ".cache", "tear", fnv1a64(absFile).toString(36));
  mkdirSync(dir, { recursive: true });

  const { code: browserCode, relativeFiles } = extractBrowserSlice(source, absFile);
  const { code: hostCode } = extractHostSlice(source, absFile);
  const ext = extname(absFile);

  const mountEntry = join(dir, `mount-entry${ext}`);
  writeIfChangedAtomic(mountEntry, browserCode);

  const hostEntry = join(dir, "host-entry.ts");
  writeIfChangedAtomic(hostEntry, hostCode);

  const entryJs = join(dir, "entry.ts");
  writeIfChangedAtomic(
    entryJs,
    [
      `import { mount } from "./mount-entry${ext}";`,
      "",
      "const root = document.getElementById(\"root\")!;",
      "const ctx = (globalThis as { __TEAR_MOUNT_CTX__?: { urls: Readonly<Record<string, string>>; bug: string | null } }).__TEAR_MOUNT_CTX__ ?? { urls: {}, bug: null };",
      "mount(root, ctx);",
      "",
    ].join("\n"),
  );

  const entryHtml = join(dir, "index.html");
  writeIfChangedAtomic(
    entryHtml,
    `<!doctype html><html><head><meta charset="utf-8"></head><body><div id="root"></div><script type="module" src="./entry.ts"></script></body></html>\n`,
  );

  return { root, entryHtml, entryJs, mountEntry, hostEntry, watchFiles: relativeFiles };
}

type ComponentHost = ProcessHost & {
  readonly build?: RawBuild;
  readonly keepModules?: boolean;
};

/** The one browser host a component test composes, and its node name. */
export function componentHost(test: Test<any, any, any, any>, file: string): { node: string; host: ComponentHost } {
  const entries = Object.entries(test.hosts);
  if (entries.length !== 1) {
    throw new Error(`${file}: a component test composes one browser({...}) host, found ${entries.map(([name]) => name).join(", ") || "none"}`);
  }
  const [node, host] = entries[0]!;
  if ((host as { kind?: unknown }).kind !== "tear-browser-host") {
    throw new Error(`${file}: a component test needs one browser({...}) host (its page runs there)`);
  }
  return { node, host: host as ComponentHost };
}

/**
 * Loads a component test's declaration via its generated `host-entry.ts` slice, so UI/DOM-only
 * module side effects in `mount()` imports never execute in the Bun host process.
 */
export async function loadComponentDeclaration(
  file: string,
  role = "discover",
): Promise<{ test: Test<any, any, any, any>; entry: ComponentEntry }> {
  const { analyzeComponentSource } = await import("./ast-split.ts");
  const absFile = resolve(file);
  const source = readFileSync(absFile, "utf8");
  if (!analyzeComponentSource(source, absFile).hasMount) {
    throw new Error(`${absFile}: export function mount(root: HTMLElement, ctx: MountContext) { ... } (it runs in the page)`);
  }
  const entry = await componentEntry(absFile, source);
  process.env["TEAR_ROLE"] ??= role;
  process.env["TEAR_COMPONENT"] = "1";
  const mod = (await import(pathToFileURL(entry.hostEntry).href)) as Record<string, unknown>;
  const test = mod["default"];
  if (!isTest(test)) {
    throw new Error(`${absFile}: export default test({ hosts: { ui: browser({...}) }, ... }) (one component per file)`);
  }
  return { test: test as Test<any, any, any, any>, entry };
}

/**
 * Loads a component test's browser host via its generated `host-entry.ts` slice so UI/DOM-only
 * module side effects in `mount()` imports never execute in the Bun host process.
 */
export async function loadComponentHost(file: string): Promise<ComponentHost> {
  const absFile = resolve(file);
  const { test } = await loadComponentDeclaration(absFile, "host");
  return componentHost(test, absFile).host;
}

/**
 * Reads a component test's declaration: checks `mount` in the AST, generates the clean
 * `host-entry.ts` and browser entries, then imports `host-entry.ts` in discovery mode to read the
 * test and its page.
 */
export async function describeComponent(
  file: string,
): Promise<TestDeclaration & { component: ComponentDeclarationMeta }> {
  const absFile = resolve(file);
  const { test, entry } = await loadComponentDeclaration(absFile);
  const { node, host } = componentHost(test, absFile);
  const maxTrials = processHostMaxTrials(node, host);
  const build = normalizeBuild(host.build, entry.root);
  const services = [...(test.services ?? [])];
  const horizonMs = test.horizonMs ?? DEFAULT_HORIZON_MS;
  const platformObj = typeof host.platform === "function" ? host.platform() : host.platform;
  const keepModules =
    host.keepModules === true ||
    (host as { options?: { keepModules?: unknown } }).options?.keepModules === true ||
    (platformObj as { keepModules?: unknown } | undefined)?.keepModules === true ||
    (platformObj as { options?: { keepModules?: unknown } } | undefined)?.options?.keepModules === true;

  const sourceHash = fnv128File(absFile);
  if (sourceHash !== null) {
    writeIfChangedAtomic(
      join(dirname(entry.hostEntry), ".tear-component.json"),
      JSON.stringify(
        {
          sourceHash,
          node,
          services,
          horizonMs,
          epochNs: EPOCH_NS.toString(),
          hostEntry: entry.hostEntry,
          ...(test.bug === undefined ? {} : { bug: test.bug }),
        },
        null,
        2,
      ) + "\n",
    );
  }

  const info = testInfo(test);
  return {
    tests: [info],
    test: info,
    hosts: [
      {
        name: node,
        engine: "bun",
        nodes: [node],
        dynamic: [],
        preload: [],
        ring2Only: true,
        ...(keepModules ? { keepModules: true } : {}),
        ...(maxTrials === undefined ? {} : { maxTrials }),
      },
    ],
    services,
    links: Object.keys(test.links ?? {}).length > 0 || services.length === 0 ? (test.links ?? {}) : { [node]: services },
    horizonMs,
    epochNs: EPOCH_NS.toString(),
    component: { ...entry, build },
  };
}

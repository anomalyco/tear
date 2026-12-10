#!/usr/bin/env bun
/**
 * Built-in Vite adapter for `browser({ build: "vite" })` and
 * `browser({ build: { vite: { config?, excludePlugins? } } })`:
 *
 * - Resolves the project's own `vite` package from `process.cwd()`.
 * - Loads `vite.config.{ts,mts,mjs,js}` (or `TEAR_VITE_CONFIG`) via `vite.loadConfigFromFile`
 *   so excluded plugins (`TEAR_VITE_EXCLUDE_PLUGINS`) are stripped before any of their hooks run.
 * - Forces `base: "/"` and overrides `rollupOptions.input` / `rolldownOptions.input` so subpath
 *   bases and multi-entry configs never shadow `TEAR_ENTRY_HTML`.
 * - Records every real module and watch file from Rollup/Rolldown into `.tear-deps` (including
 *   symlinked monorepo `workspace:*` siblings outside `rootDir`).
 */
import { existsSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

interface LoadedConfig {
  path: string;
  config: Record<string, unknown>;
  dependencies?: string[];
}

interface ViteModule {
  build: (config: Record<string, unknown>) => Promise<unknown>;
  loadConfigFromFile?: (
    configEnv: { command: "build" | "serve"; mode: string; isSsrBuild?: boolean; isPreview?: boolean },
    configFile?: string,
    configRoot?: string,
    logLevel?: string,
  ) => Promise<LoadedConfig | null>;
}

interface PluginContextLike {
  getModuleIds?: () => Iterable<string>;
  getWatchFiles?: () => string[];
}

function expandExcludePatterns(ex: string): string[] {
  const patterns = [ex];
  const scopedExact = /^@([^/]+)\/vite-plugin$/.exec(ex);
  if (scopedExact) {
    const scope = scopedExact[1]!;
    patterns.push(scope, `vite-plugin-${scope}`);
  } else {
    const scopedRest = /^@([^/]+)\/vite-plugin-(.+)$/.exec(ex);
    if (scopedRest) {
      const scope = scopedRest[1]!;
      const rest = scopedRest[2]!;
      patterns.push(`vite-plugin-${rest}`, `${scope}-${rest}`, `${scope}:${rest}`);
    } else {
      const vitejsRest = /^@vitejs\/plugin-(.+)$/.exec(ex);
      if (vitejsRest) {
        patterns.push(`vite:${vitejsRest[1]!}`);
      }
    }
  }
  return patterns;
}

function matchesExcludedPlugin(name: string, exclude: readonly string[]): boolean {
  return exclude.some((ex) =>
    expandExcludePatterns(ex).some(
      (pat) => name === pat || name.startsWith(`${pat}:`) || name.startsWith(`${pat}-`),
    ),
  );
}

async function filterPlugins(opt: unknown, exclude: readonly string[]): Promise<unknown> {
  const resolved = await opt;
  if (resolved === null || resolved === undefined || resolved === false) return resolved;
  if (Array.isArray(resolved)) {
    const out: unknown[] = [];
    for (const item of resolved) {
      const filtered = await filterPlugins(item, exclude);
      if (filtered !== null && filtered !== undefined && filtered !== false) {
        out.push(filtered);
      }
    }
    return out;
  }
  if (
    typeof resolved === "object" &&
    "name" in resolved &&
    typeof (resolved as { name?: unknown }).name === "string" &&
    matchesExcludedPlugin((resolved as { name: string }).name, exclude)
  ) {
    return false;
  }
  return resolved;
}

function normalizePluginArray(plugins: unknown): unknown[] {
  if (plugins === null || plugins === undefined || plugins === false) return [];
  return Array.isArray(plugins) ? plugins : [plugins];
}

function cleanModulePath(id: string): string | null {
  if (!id || id.startsWith("\0")) return null;
  if (existsSync(id)) return id;
  const qIdx = id.indexOf("?");
  const hIdx = id.indexOf("#");
  let cut = id.length;
  if (qIdx !== -1 && qIdx < cut) cut = qIdx;
  if (hIdx !== -1 && hIdx < cut) cut = hIdx;
  if (cut === id.length) return null;
  const stripped = id.slice(0, cut);
  return stripped.length > 0 && existsSync(stripped) ? stripped : null;
}

function isInsideNodeModules(realPath: string): boolean {
  return realPath.split(sep).includes("node_modules") || realPath.split("/").includes("node_modules");
}

function collectRealDeps(rawIds: Iterable<string>): string[] {
  const deps = new Set<string>();
  for (const raw of rawIds) {
    const cleaned = cleanModulePath(raw);
    if (cleaned === null) continue;
    try {
      const real = realpathSync(cleaned);
      if (isInsideNodeModules(real)) continue;
      if (statSync(real).isFile()) {
        deps.add(real);
      }
    } catch {
      // Skip vanished or unreadable virtual paths.
    }
  }
  return [...deps].sort();
}

function parseExcludePlugins(raw: string | undefined): string[] {
  if (!raw || raw.trim().length === 0) return [];
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) {
    throw new Error("vite-runner: TEAR_VITE_EXCLUDE_PLUGINS must be a JSON array of strings");
  }
  return parsed.filter((x): x is string => typeof x === "string" && x.trim().length > 0);
}

async function main(): Promise<void> {
  const rootDir = process.cwd();
  const entryHtml = process.env["TEAR_ENTRY_HTML"];
  const outDir = process.env["TEAR_OUT"];
  if (!entryHtml || !outDir) {
    console.error("vite-runner: TEAR_ENTRY_HTML and TEAR_OUT must be set");
    process.exit(1);
  }

  let vitePath: string;
  try {
    vitePath = Bun.resolveSync("vite", rootDir);
  } catch {
    console.error(`build: "vite" requires "vite" to be installed in ${rootDir}`);
    process.exit(1);
  }

  const normalizedEntry = entryHtml.replaceAll("\\", "/");
  const configEnv = process.env["TEAR_VITE_CONFIG"]?.trim();
  const explicitConfig = configEnv && configEnv.length > 0 ? resolve(rootDir, configEnv) : undefined;
  const excludePlugins = parseExcludePlugins(process.env["TEAR_VITE_EXCLUDE_PLUGINS"]);
  const depsOut = process.env["TEAR_DEPS_OUT"]?.trim() || join(outDir, ".tear-deps");

  const vite = (await import(pathToFileURL(vitePath).href)) as ViteModule;

  if (!process.env["NODE_ENV"]) {
    process.env["NODE_ENV"] = "production";
  }

  let loaded: LoadedConfig | null = null;
  let useLoadedConfig = false;
  if (typeof vite.loadConfigFromFile === "function") {
    loaded = await vite.loadConfigFromFile(
      { command: "build", mode: "production", isSsrBuild: false, isPreview: false },
      explicitConfig,
      rootDir,
      "silent",
    );
    if (explicitConfig !== undefined && loaded === null) {
      throw new Error(`vite-runner: config file not found: ${explicitConfig}`);
    }
    useLoadedConfig = true;
  }

  const userConfig: Record<string, unknown> = loaded?.config ? { ...loaded.config } : {};
  let userPlugins = normalizePluginArray(userConfig["plugins"]);
  if (excludePlugins.length > 0 && userPlugins.length > 0) {
    userPlugins = normalizePluginArray(await filterPlugins(userPlugins, excludePlugins));
  }

  const rawDeps = new Set<string>();
  if (loaded?.path) rawDeps.add(loaded.path);
  for (const dep of loaded?.dependencies ?? []) {
    rawDeps.add(resolve(rootDir, dep));
  }

  const collectFromContext = (ctx: PluginContextLike): void => {
    if (typeof ctx.getModuleIds === "function") {
      for (const id of ctx.getModuleIds()) rawDeps.add(id);
    }
    if (typeof ctx.getWatchFiles === "function") {
      for (const id of ctx.getWatchFiles()) rawDeps.add(id);
    }
  };

  const tearPlugin = {
    name: "tear-component-entry",
    enforce: "post",
    config() {
      return { base: "/" };
    },
    options(opts: Record<string, unknown>) {
      opts["input"] = normalizedEntry;
    },
    buildEnd(this: PluginContextLike) {
      collectFromContext(this);
    },
    generateBundle(this: PluginContextLike) {
      collectFromContext(this);
    },
  };

  const userBuild =
    userConfig["build"] && typeof userConfig["build"] === "object"
      ? ({ ...(userConfig["build"] as Record<string, unknown>) })
      : {};
  const userRollup =
    userBuild["rollupOptions"] && typeof userBuild["rollupOptions"] === "object"
      ? ({ ...(userBuild["rollupOptions"] as Record<string, unknown>) })
      : {};

  const mergedBuild: Record<string, unknown> = {
    ...userBuild,
    outDir,
    emptyOutDir: true,
    minify: false,
    rollupOptions: {
      ...userRollup,
      input: normalizedEntry,
    },
  };

  if (userBuild["rolldownOptions"] && typeof userBuild["rolldownOptions"] === "object") {
    mergedBuild["rolldownOptions"] = {
      ...(userBuild["rolldownOptions"] as Record<string, unknown>),
      input: normalizedEntry,
    };
  }

  const buildConfig: Record<string, unknown> = {
    ...userConfig,
    ...(useLoadedConfig ? { configFile: false } : explicitConfig ? { configFile: explicitConfig } : {}),
    root: rootDir,
    base: "/",
    logLevel: "silent",
    plugins: [...userPlugins, tearPlugin],
    build: mergedBuild,
  };

  await vite.build(buildConfig);

  const realDeps = collectRealDeps(rawDeps);
  writeFileSync(depsOut, realDeps.length > 0 ? `${realDeps.join("\n")}\n` : "");
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.stack ?? err.message : String(err));
  process.exit(1);
});

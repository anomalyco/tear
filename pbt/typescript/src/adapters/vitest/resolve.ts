import path from "node:path";
import { pathToFileURL } from "node:url";

export const VITEST_MODULE_NAME = "vitest";

export interface VitestModuleLike {
  readonly test?: unknown;
  readonly expect?: unknown;
}

export interface LoadVitestDeps {
  readonly platform?: string;
  readonly resolve?: (specifier: string, parent?: string) => string | Promise<string>;
  readonly importModule?: (specifier: string) => Promise<unknown>;
  readonly entryPath?: () => string | undefined;
  readonly cwd?: () => string;
}

const defaultImportModule = (specifier: string): Promise<unknown> => import(specifier);

function getDefaultPlatform(): string | undefined {
  return typeof process !== "undefined" ? process.platform : undefined;
}

function getDefaultResolve():
  | ((specifier: string, parent?: string) => string | Promise<string>)
  | undefined {
  if (typeof import.meta.resolve !== "function") return undefined;
  return (specifier: string, parent?: string): string | Promise<string> =>
    parent === undefined
      ? import.meta.resolve(specifier)
      : import.meta.resolve(specifier, parent);
}

function getDefaultEntryPath(): (() => string | undefined) | undefined {
  return typeof process !== "undefined" && Array.isArray(process.argv)
    ? () => process.argv[1]
    : undefined;
}

function getDefaultCwd(): (() => string) | undefined {
  return typeof process !== "undefined" && typeof process.cwd === "function"
    ? () => process.cwd()
    : undefined;
}

function isUsableEsmFileUrl(candidate: unknown): candidate is string {
  if (typeof candidate !== "string" || !candidate.startsWith("file:")) {
    return false;
  }
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== "file:") return false;
    // Never load Vitest's CommonJS entry (index.cjs), which throws unconditionally on load.
    if (decodeURIComponent(parsed.pathname).toLowerCase().endsWith(".cjs")) return false;
    return true;
  } catch {
    return false;
  }
}

async function tryResolveFileUrl(
  resolve: (specifier: string, parent?: string) => string | Promise<string>,
  parent?: string,
): Promise<string | null> {
  try {
    const resolved =
      parent === undefined
        ? await resolve(VITEST_MODULE_NAME)
        : await resolve(VITEST_MODULE_NAME, parent);
    return isUsableEsmFileUrl(resolved) ? resolved : null;
  } catch {
    return null;
  }
}

/**
 * Load Vitest's module for the adapter.
 *
 * On Linux and macOS, this performs the bare dynamic `import("vitest")` directly so behavior stays
 * identical to previous releases (including custom ESM loader hooks). On Windows, Vitest 5's
 * module evaluator passes non-URL specifiers from a dynamic `import(variable)` through
 * `pathToFileURL()`, turning bare `"vitest"` into `file:///<cwd>/vitest` and failing with
 * `ERR_MODULE_NOT_FOUND`. On `win32`, we lazily resolve `"vitest"` to a real ESM `file://` URL via
 * `import.meta.resolve` first and fall back to bare `import("vitest")`. Never use
 * `createRequire().resolve("vitest")`, which resolves Vitest's CJS entry that throws on load.
 */
export async function loadVitestModule(deps: LoadVitestDeps = {}): Promise<VitestModuleLike | null> {
  const platform = "platform" in deps ? deps.platform : getDefaultPlatform();
  const importModule = deps.importModule ?? defaultImportModule;

  const seen = new Set<string>();
  let fallbackExpect: unknown = null;

  const tryLoad = async (specifier: string | null): Promise<VitestModuleLike | null> => {
    if (specifier === null || seen.has(specifier)) return null;
    seen.add(specifier);
    try {
      const mod = (await importModule(specifier)) as VitestModuleLike | null | undefined;
      if (typeof mod?.test === "function") {
        return mod;
      }
      if (fallbackExpect === null && mod?.expect != null) {
        fallbackExpect = mod.expect;
      }
    } catch {
      // Try the next candidate; if none load, fall back to global test/it or createVitestPropTest.
    }
    return null;
  };

  if (platform === "win32") {
    const resolve = "resolve" in deps ? deps.resolve : getDefaultResolve();
    if (typeof resolve === "function") {
      const entryPath = "entryPath" in deps ? deps.entryPath : getDefaultEntryPath();
      // 1. Prefer resolving relative to the active process entry (e.g. Vitest's worker script) so
      //    dual-install setups such as `npx vitest` bind to the running Vitest instance's ESM entry.
      if (typeof entryPath === "function") {
        let entryUrl: string | null = null;
        try {
          const entry = entryPath();
          if (typeof entry === "string" && entry.length > 0 && path.isAbsolute(entry)) {
            entryUrl = await tryResolveFileUrl(resolve, pathToFileURL(entry).href);
          }
        } catch {
          entryUrl = null;
        }
        const loaded = await tryLoad(entryUrl);
        if (loaded !== null) return loaded;
      }

      // 2. Module-relative ESM resolution.
      const moduleUrl = await tryLoad(await tryResolveFileUrl(resolve));
      if (moduleUrl !== null) return moduleUrl;

      // 3. Current working directory resolution (e.g. linked/monorepo package outside project root).
      const cwd = "cwd" in deps ? deps.cwd : getDefaultCwd();
      if (typeof cwd === "function") {
        let cwdUrl: string | null = null;
        try {
          const dir = cwd();
          if (typeof dir === "string" && dir.length > 0) {
            cwdUrl = await tryResolveFileUrl(
              resolve,
              pathToFileURL(path.join(dir, "package.json")).href,
            );
          }
        } catch {
          cwdUrl = null;
        }
        const loaded = await tryLoad(cwdUrl);
        if (loaded !== null) return loaded;
      }
    }
  }

  // Final fallback on Windows, and the sole direct path on Linux/macOS.
  const bare = await tryLoad(VITEST_MODULE_NAME);
  if (bare !== null) return bare;
  return fallbackExpect === null ? null : { expect: fallbackExpect };
}

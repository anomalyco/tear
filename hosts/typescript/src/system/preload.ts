/**
 * The `--preload` entry for host processes on patched runtimes (`bun --preload @tear/host/preload`,
 * Node `--import`). Importing it captures the raw primitives before any app module is evaluated
 * (plan §8, step 1), and gives the host a registry of hooks to install before it imports the app
 * dynamically (B5): static ESM imports evaluate first, so a host on a patched runtime refers to
 * its app by path and loads it with {@link importApp}.
 */
import { isAbsolute } from "node:path";
import { pathToFileURL } from "node:url";
import { trackLocalIo } from "./hooks.ts";
// Before the host file: on Bun it notes the `once` listeners added from here on.
import "./process-state.ts";
import { raw, type RawPrimitives } from "./raw.ts";
import {
  deterministicRuntimeActive,
  guardFinalizers,
  setDeterministicRuntimeActive,
  syncBuiltinESMExports,
} from "./runtime-state.ts";

export {
  deterministicRuntimeActive,
  raw,
  setDeterministicRuntimeActive,
  syncBuiltinESMExports,
  type RawPrimitives,
};

guardFinalizers();

/** What a hook gets: the raw primitives, for the adapter's own machinery. */
export interface PreloadContext {
  readonly raw: RawPrimitives;
}

/** One adapter's patches, installed once per process before the app loads. */
export interface PreloadHook {
  /** Names the hook in errors. */
  readonly name: string;
  /**
   * The hook patches Node built-in modules (`node:crypto`, `node:http`), so ESM importers need
   * `module.syncBuiltinESMExports()` afterwards to see the patches.
   */
  readonly builtins?: boolean;
  install(ctx: PreloadContext): void | Promise<void>;
}

interface Registry {
  readonly hooks: PreloadHook[];
  installed: Promise<void> | null;
}

const REGISTRY_KEY = Symbol.for("@tear/host/preload");

function registry(): Registry {
  const holder = globalThis as unknown as Record<symbol, Registry | undefined>;
  const existing = holder[REGISTRY_KEY];
  if (existing !== undefined) return existing;
  const fresh: Registry = { hooks: [], installed: null };
  Object.defineProperty(globalThis, REGISTRY_KEY, { value: fresh, enumerable: false });
  return fresh;
}

/** Registers a hook; it runs at {@link installPreloadHooks}, in registration order. */
export function registerPreloadHook(hook: PreloadHook): void {
  const reg = registry();
  if (reg.installed !== null) {
    throw new Error(`preload hook "${hook.name}" registered after the hooks were installed`);
  }
  if (reg.hooks.some((h) => h.name === hook.name)) {
    throw new Error(`preload hook "${hook.name}" is already registered`);
  }
  reg.hooks.push(hook);
}

/** The hooks registered so far, by name. */
export function registeredPreloadHooks(): string[] {
  return registry().hooks.map((h) => h.name);
}

/**
 * Installs every registered hook once, then syncs built-in ESM exports when a hook patched
 * built-ins. Later calls return the same promise.
 */
export function installPreloadHooks(): Promise<void> {
  const reg = registry();
  if (reg.installed === null) {
    reg.installed = (async () => {
      let builtins = false;
      for (const hook of reg.hooks) {
        try {
          await hook.install({ raw });
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          throw new Error(`preload hook "${hook.name}" failed: ${detail}`);
        }
        builtins ||= hook.builtins === true;
      }
      if (builtins) syncBuiltinESMExports();
    })();
  }
  return reg.installed;
}

/** Installs the hooks, then imports the app module (by path or specifier). */
export async function importApp<T = Record<string, unknown>>(specifier: string | URL, opts?: { track?: boolean }): Promise<T> {
  await installPreloadHooks();
  // A path as a file URL: Node reads `#` and `%` in a bare path as URL syntax.
  const url = specifier instanceof URL ? specifier.href : isAbsolute(specifier) ? pathToFileURL(specifier).href : specifier;
  const imported = import(url);
  return (await (opts?.track === false ? imported : trackLocalIo(imported))) as T;
}

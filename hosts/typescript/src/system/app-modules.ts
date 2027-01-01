/** Loads an app's files again for each trial, on a host process that runs many of them. */

import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Bun's module registry: in Bun it holds ESM modules as well as CommonJS ones, by path, so
 * deleting an entry makes the next import evaluate that module afresh.
 */
const moduleCache = createRequire(import.meta.url).cache as Record<string, unknown>;

/** tear's own sources: never reset with the app (their state is per process by design). */
const HOST_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Whether a module loaded during a trial belongs to the app, and is reset with it. */
function appModule(path: string, packages: boolean): boolean {
  return !path.endsWith(".node") && (packages || !path.includes("/node_modules/")) && !path.startsWith(HOST_SRC);
}

/** The modules that are loaded now: taken before a trial, for `forgetAppModules` after it. */
export function loadedModules(): Set<string> {
  return new Set(Object.keys(moduleCache));
}

/**
 * Forgets every app module loaded since `before`, so the next trial evaluates them afresh. tear's
 * own modules, native addons and, unless `packages` is set, `node_modules` stay.
 */
export function forgetAppModules(before: Set<string>, packages = false): void {
  for (const key of Object.keys(moduleCache)) if (!before.has(key) && appModule(key, packages)) delete moduleCache[key];
}

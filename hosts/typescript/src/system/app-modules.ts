/** Loads an app's files again for each trial, on a host process that runs many of them. */

import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Bun's module registry: in Bun it holds ESM modules as well as CommonJS ones, by path, so
 * deleting an entry makes the next import evaluate that module afresh.
 */
const moduleCache = createRequire(import.meta.url).cache as Record<string, unknown>;

const IS_WIN32 = process.platform === "win32";

/** tear's own sources: never reset with the app (their state is per process by design). */
const HOST_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

function normalizePath(path: string, caseInsensitive: boolean): string {
  const slashes = path.replaceAll("\\", "/");
  const cased = caseInsensitive ? slashes.toLowerCase() : slashes;
  if (cased.startsWith("//?/unc/") || cased.startsWith("//?/UNC/")) return `//${cased.slice(8)}`;
  if (cased.startsWith("//?/")) return cased.slice(4);
  return cased;
}

/**
 * Whether a module loaded during a trial belongs to the app, and is reset with it.
 *
 * Normalizes path separators (and case on Windows) so `node_modules`, native `.node` addons and
 * tear's own host sources stay loaded across trials on every platform.
 */
export function isAppModule(path: string, hostSrc = HOST_SRC, caseInsensitive = IS_WIN32): boolean {
  const normalized = normalizePath(path, caseInsensitive);
  const filePath = normalized.split(/[?#]/, 1)[0]!;
  if (filePath.endsWith(".node")) return false;
  if (filePath.includes("/node_modules/") || filePath.startsWith("node_modules/")) return false;
  const hostDir = normalizePath(hostSrc, caseInsensitive).replace(/\/+$/, "");
  if (filePath === hostDir || filePath.startsWith(`${hostDir}/`)) return false;
  return true;
}

/** The modules that are loaded now: taken before a trial, for `forgetAppModules` after it. */
export function loadedModules(): Set<string> {
  return new Set(Object.keys(moduleCache));
}

/**
 * Forgets every app module loaded since `before`, so the next trial evaluates them afresh. tear's
 * own modules, `node_modules` and native addons stay.
 */
export function forgetAppModules(before: Set<string>): void {
  for (const key of Object.keys(moduleCache)) if (!before.has(key) && isAppModule(key)) delete moduleCache[key];
}

/**
 * `@tear/host/js`: the platform adapter for JavaScript apps (plan §14.2), thin per spike S1. It hooks
 * `fetch` to the system's peers and fake services into tear's switch, captures `Bun.serve` as
 * the node's inbound side (no port is bound), and fails every other way out as
 * `unhooked-traffic`.
 *
 * ```ts
 * // hosts/server.ts
 * export default js({
 *   main: new URL("../app/server.ts", import.meta.url),   // imported after the hooks, per trial
 *   env: ({ urls }) => ({ LLM_URL: urls.llm! }),
 *   observe: (app) => ({ sessions: app.snapshot() }),
 * });
 * ```
 *
 * **Load order.** Bun links a built-in's ESM namespace (`node:net`, `node:crypto`) the first time
 * any module graph imports it, and `syncBuiltinESMExports` doesn't update it after that. So this
 * module wraps the built-ins first, from a graph that imports none of them, and only then loads
 * the platform (whose graph does). Start host processes with
 * `bun --preload @tear/host/preload --preload @tear/host/js host.ts`, and never import app code
 * statically from a host file: static imports evaluate before any hook is installed.
 */
import { wrapCryptoBuiltins } from "../builtins/globals.ts";
import { wrapNetBuiltins } from "./intercept.ts";
import { trackImportIo } from "./import-io.ts";
import type { JsHost as Host, JsOptions, JsPlatform as Platform } from "./platform.ts";

wrapNetBuiltins();
wrapCryptoBuiltins();
// Hook module loading before any app file is imported: in a host process the preload runs before
// the host file, and in an in-process host this module loads before the app's modules do.
trackImportIo();

const platform = await import("./platform.ts");

/**
 * A `js()` host: one node, `fetch` and `Bun.serve` through tear, on the given runtime (default `builtins()`).
 *
 * A `node` that is definitely one literal keeps its name in the type, so `SnapshotsOf` keys the
 * snapshot by it. A name that may be `undefined` (`flag ? "edge" : undefined`), is the broad
 * `string`, or comes with explicit type arguments isn't known statically, so snapshots fall back
 * to `unknown`. A call with no `node` keys the snapshot by the host's key.
 */
export function js<App = Record<string, unknown>, Action = unknown, Snap = unknown, const Name extends string = "">(
  options: JsOptions<App, Action, Snap, Name> & { readonly node: Name },
): Host<App, Action, Snap, Name>;
export function js<App = Record<string, unknown>, Action = unknown, Snap = unknown>(
  options: JsOptions<App, Action, Snap, "">,
): Host<App, Action, Snap, "">;
export function js<App = Record<string, unknown>, Action = unknown, Snap = unknown>(
  options: JsOptions<App, Action, Snap, string>,
): Host<App, Action, Snap, string>;
export function js<App = Record<string, unknown>, Action = unknown, Snap = unknown, Name extends string = string>(
  options: JsOptions<App, Action, Snap, Name>,
): Host<App, Action, Snap, Name> {
  return new platform.JsHost(options);
}

export const JsHost = platform.JsHost;
export type JsHost<App = unknown, Action = unknown, Snap = unknown, Name extends string = string> = Host<App, Action, Snap, Name>;
export const JsPlatform = platform.JsPlatform;
export type JsPlatform<App = unknown, Action = unknown, Snap = unknown> = Platform<App, Action, Snap>;
export const JS_PRELOAD = platform.JS_PRELOAD;
export type { JsContext, JsEngine, JsOptions } from "./platform.ts";
export { rawNet, wrapNetBuiltins } from "./intercept.ts";

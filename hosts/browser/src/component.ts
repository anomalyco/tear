/**
 * Single-file component test (`*.tear.tsx` / `*.tear.jsx`) types and host helpers.
 */
import type { BrowserContext, BrowserOptions } from "./platform.ts";

/** Context passed to `mount(root, ctx)` in a component test's browser page. */
export interface MountContext {
  /** Base URLs for every stand-in service and peer node, by name. */
  readonly urls: Readonly<Record<string, string>>;
  /** The planted bug active in this trial, or `null`. */
  readonly bug: string | null;
}

/** Options for the built-in Vite component bundler (`build: { vite: { ... } }`). */
export interface ViteBuildOptions {
  /** Optional path to an alternate Vite config file (relative to project root or absolute). */
  readonly config?: string;
  /**
   * Vite `Plugin.name`s, prefixes, or common scoped plugin package names (e.g. `"vite-plugin-pwa"`,
   * `"@sentry/vite-plugin"`, `"@cloudflare/vite-plugin"`) to strip from the loaded Vite config
   * during component builds.
   */
  readonly excludePlugins?: readonly string[];
}

/**
 * How `tear test` bundles a single-file component test (`*.tear.tsx` / `*.tear.jsx`):
 * - omitted: built-in `bun build $TEAR_ENTRY_HTML --outdir $TEAR_OUT`
 * - `"vite"` or `{ vite: { config?, excludePlugins? } }`: runs Vite reusing the project's
 *   `vite.config.{ts,mts,mjs,js}` (or an alternate config, optionally stripping deploy-only plugins)
 * - `string | readonly string[] | { command, cwd? }`: custom build command invoked once in the
 *   parent `tear-cli` with `TEAR_ENTRY_HTML`, `TEAR_ENTRY_JS`, `TEAR_OUT`, and `TEAR_COMPONENT_BUILD=1`.
 */
export type BrowserBuild =
  | "vite"
  | { readonly vite: ViteBuildOptions }
  | string
  | readonly string[]
  | {
      readonly command: string | readonly string[];
      readonly cwd?: string;
    };

export interface BrowserHostOptions<App = void, Action = unknown, Snap = unknown>
  extends BrowserOptions<App, Action, Snap> {
  /** Bundler command for single-file `*.tear.tsx` / `*.tear.jsx` component tests. */
  readonly build?: BrowserBuild;
}

/**
 * Prepends `globalThis.__TEAR_MOUNT_CTX__` injection before any user-provided `initScript`
 * so `mount(root, ctx)` receives the trial's `urls` and `bug`.
 */
export function wrapComponentInitScript(
  userInitScript?: string | ((ctx: BrowserContext) => string),
): (ctx: BrowserContext) => string {
  return (ctx: BrowserContext) => {
    const mountCtx: MountContext = { urls: ctx.urls, bug: ctx.bug };
    const serialized = JSON.stringify(mountCtx).replace(
      /[<>\u2028\u2029]/g,
      (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`,
    );
    const inject = `globalThis.__TEAR_MOUNT_CTX__ = ${serialized};`;
    const extra = typeof userInitScript === "function" ? userInitScript(ctx) : userInitScript;
    return extra !== undefined ? `${inject}\n${extra}` : inject;
  };
}

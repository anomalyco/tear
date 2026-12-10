/**
 * `@tear/browser`: the `browser()` platform adapter, for any app whose UI runs in a browser (a web
 * app, a single-page GUI, an Electron or Tauri frontend), as one node of a deterministic system.
 *
 * ```ts
 * // hosts/web.ts
 * export const webHost = browser({
 *   dir: new URL("../app/web", import.meta.url),
 *   act: (page, a: { say: string }) => page.fill("#text", a.say).then(() => page.click("#send")),
 *   observe: (page) => page.locator("#log li").allTextContents(),
 * });
 * ```
 *
 * The host process runs one headless Chromium (Playwright's, over a pipe), shared by every trial,
 * each in a fresh browser context. Importing this module starts nothing and loads no Playwright.
 */
import { type BrowserHostOptions } from "./component.ts";
import { BrowserHost } from "./host.ts";

/** A `browser()` host: one node, a page whose clock, randomness and network are tear's. */
export function browser<App = void, Action = unknown, Snap = unknown>(options: BrowserHostOptions<App, Action, Snap>): BrowserHost<Snap, App, Action> {
  return new BrowserHost<Snap, App, Action>(options);
}

export { BrowserHost } from "./host.ts";
export { type BrowserBuild, type BrowserHostOptions, type MountContext, type ViteBuildOptions, wrapComponentInitScript } from "./component.ts";
export { type BrowserContext, type BrowserOptions, BrowserPlatform, BrowserRuntime, shimScript } from "./platform.ts";
export { browserLaunches, browserRunning, closeSharedBrowser, sharedBrowser } from "./chromium.ts";
export { StaticSite, componentBuild, mimeOf } from "./static.ts";
export type { Page } from "playwright-core";

/**
 * The `effect()` runtime's view of the shared hook table (`system/hooks.ts`, plan §8, §14.3).
 * There is one set of wrappers per process, shared with `builtins()` and the `js()` platform;
 * this module only names the parts the Effect runtime uses.
 *
 * What a wrapper does depends on who is running when it's called:
 *
 * - a **watching** handler (pure `effect()`): the call is an escape. It's recorded, with its call
 *   site, and throws a `SystemFailure` (`unhooked-time` or `unhooked-traffic`); the request fails
 *   even if the app swallows the throw. Watched: the wall clock (`Date`, `performance.now`,
 *   `performance.timeOrigin`, `process.hrtime`, `Bun.nanoseconds`), timers, `MessageChannel`,
 *   randomness (`Math.random`, `crypto`, `node:crypto`, `Bun.randomUUIDv7`) and the network
 *   (`fetch`, `WebSocket`, `XMLHttpRequest`, `node:http`);
 * - a **patching** handler (`effect({ patchBuiltins: true })`): the call goes to the node's virtual
 *   clock, seed, timers and switch `fetch`, the same ones its Effect layers use;
 * - nobody (between requests, or tear's own machinery): the original global, untouched.
 *
 * Under either handler, Effect's own `Hash.random` (hashing a function or another object by
 * reference) gets one fixed value from `Math.random`: Effect caches those hashes for the life of
 * the process, so a seeded stream would drift between trials.
 *
 * The table is reference-counted: the first holder saves every descriptor it replaces, the last
 * one restores them, so nothing outlives the runtimes that use it.
 */
import {
  type Escape,
  type EscapeKind,
  type TimeHandler,
  callSite,
  describeEscape,
  fallbackTimeHandler,
  hooksInstalled,
  installHooks,
  setFallbackTimeHandler,
  uninstallHooks,
  uuidV4From,
  withTimeHandler,
} from "../../system/hooks.ts";

export type { Escape, EscapeKind };
export { callSite, describeEscape, uuidV4From };

/** A virtual timer handle in patch mode (what `setTimeout` returns), compatible with Node's. */
export interface VirtualTimerHandle {
  readonly tearVirtualTimer: true;
  readonly tearTimer: true;
  ref(): VirtualTimerHandle;
  unref(): VirtualTimerHandle;
  hasRef(): boolean;
  refresh(): VirtualTimerHandle;
  close(): VirtualTimerHandle;
  [Symbol.toPrimitive](): number;
  [Symbol.dispose](): void;
}

/** What a node's globals go to while it runs. */
export type GlobalsHandler = TimeHandler;

/** The holder `acquireGlobalHooks` takes the table for, one per call. */
const legacyHolders: object[] = [];

/** Takes a hold on the hooks for `holder` (default: a fresh anonymous hold). */
export function acquireGlobalHooks(holder: object = {}): void {
  if (holder !== undefined) legacyHolders.push(holder);
  installHooks(holder);
}

/** Releases a hold (`holder`, or the latest anonymous one); the last restores every global. */
export function releaseGlobalHooks(holder?: object): void {
  const h = holder ?? legacyHolders.pop();
  if (h === undefined) return;
  if (holder !== undefined) {
    const i = legacyHolders.lastIndexOf(holder);
    if (i >= 0) legacyHolders.splice(i, 1);
  }
  uninstallHooks(h);
}

/** Whether the hooks are installed (for tests). */
export function globalHooksInstalled(): boolean {
  return hooksInstalled();
}

/** Runs `fn` with `handler` as the current one (nested runs restore the outer handler). */
export function withHandler<A>(handler: GlobalsHandler, fn: () => Promise<A>): Promise<A> {
  return withTimeHandler(handler, fn);
}

/** Sets the handler patched globals use outside any run (a mixed host's own node), or clears it. */
export function setFallbackHandler(handler: GlobalsHandler | null): void {
  setFallbackTimeHandler(handler);
}

/** The fallback handler. */
export function fallbackHandler(): GlobalsHandler | null {
  return fallbackTimeHandler();
}

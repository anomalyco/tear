/**
 * Side-effect-free state helpers shared between `@tear/host/preload` and the hook table.
 * Kept separate from `preload.ts` (which runs top-level capture/guard code) so bundling a
 * `*.tear.ts` model tree-shakes unused `@tear/host` imports cleanly.
 */
import { createRequire } from "node:module";

const ACTIVE_KEY = Symbol.for("@tear/host/preload/deterministic");

interface DeterministicFlag {
  active: boolean;
  guarded: boolean;
}

function flag(): DeterministicFlag {
  const holder = globalThis as unknown as Record<symbol, DeterministicFlag | undefined>;
  let f = holder[ACTIVE_KEY];
  if (f === undefined) {
    f = { active: false, guarded: false };
    Object.defineProperty(globalThis, ACTIVE_KEY, { value: f, enumerable: false });
  }
  return f;
}

/**
 * `FinalizationRegistry.prototype.register` is a no-op while a deterministic runtime is active:
 * finalizers run when the garbage collector decides, so a callback one registered (Effect's
 * `HttpClient` aborting an unconsumed response's request) would fire at a nondeterministic turn.
 * `FinalizationRegistry` itself stays defined, so libraries never fall back to timers of their own.
 */
export function guardFinalizers(): void {
  const f = flag();
  if (f.guarded || typeof FinalizationRegistry === "undefined") return;
  f.guarded = true;
  const proto = FinalizationRegistry.prototype as { register: (...args: unknown[]) => unknown };
  const original = proto.register;
  Object.defineProperty(proto, "register", {
    value: function register(this: unknown, ...args: unknown[]): unknown {
      if (f.active) return undefined;
      return original.apply(this, args);
    },
    writable: true,
    configurable: true,
  });
}

/** Marks a deterministic runtime as active (the shared hook table is installed) or not. */
export function setDeterministicRuntimeActive(active: boolean): void {
  if (active) guardFinalizers();
  flag().active = active;
}

/** Whether a deterministic runtime is active in this process. */
export function deterministicRuntimeActive(): boolean {
  return flag().active;
}

/** `module.syncBuiltinESMExports()`: makes `import { x } from "node:…"` see patched built-ins. */
export function syncBuiltinESMExports(): void {
  const require = createRequire(import.meta.url);
  const mod = require("node:module") as { syncBuiltinESMExports?: () => void };
  mod.syncBuiltinESMExports?.();
}

/** `@tear/host/node-loader`'s state (`node-loader.mjs`), in a Node process that imported it first. */
export interface NodeLoaderState {
  inTrial: boolean;
  isolateTag: string | null;
  epoch: number;
  readonly preTrial: Set<string>;
  wsExports: ((realPath: string | null) => Record<string, unknown>) | undefined;
}

const NODE_LOADER_KEY = Symbol.for("@tear/host/node-loader");

/** The node loader's state, or undefined (Bun, or Node without `--import @tear/host/node-loader`). */
export function nodeLoader(): NodeLoaderState | undefined {
  return (globalThis as unknown as Record<symbol, NodeLoaderState | undefined>)[NODE_LOADER_KEY];
}

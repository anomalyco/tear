/**
 * Process hosts: the pieces `test({ hosts })` and `tear test` need of a host that runs in its
 * own process (`js()`, `effectHost()`, `browser()`, `cloudflare()`): its nodes, engine,
 * preloads, links and fake services.
 *
 * A file's default export is a test (`test({...})` in `@tear/mbt`). A test whose hosts are all
 * local (`host({...})`) runs in one host process; a test whose hosts are all process hosts runs
 * in a driver process beside one process per host.
 */

import type { PlatformAdapter, RuntimeAdapter } from "@tear/host/system";

export type { Delivery, OpenCall, SystemEvent } from "@tear/host/system";

/** Unix-epoch nanoseconds of 2026-01-01T00:00:00Z, where every test's clock starts. */
export const EPOCH_NS = 1_767_225_600_000_000_000n;

/** How far time advances by itself at quiet, per step, by default. */
export const DEFAULT_HORIZON_MS = 250;

/**
 * Who may send to whom: each node (or node pattern) to the nodes, node patterns and fake services
 * it may open connections to. A pattern ends in `*` (`do:Inventory/*`) for nodes created on
 * demand. Any other traffic fails the step as `unhooked-traffic`.
 */
export type Links = Record<string, readonly string[]>;

/**
 * What `tear test` needs of a process host. It starts one process per host
 * (`TEAR_ROLE=host`, `TEAR_HOST=<name>`, `TZ=UTC`, `LC_ALL=C`), imports the test file there and
 * serves the host on its channel: with its own `serve()`, or with `serveSystem` over its
 * `platform` and `runtime` adapters. A `host({...})` (a local host) has none of these.
 */
export interface ProcessHost {
  /** The platform adapter, or a function making it in the host's own process. */
  readonly platform?: PlatformAdapter | (() => PlatformAdapter | Promise<PlatformAdapter>);
  /** The runtime adapter, or a function making it in the host's own process. */
  readonly runtime?: RuntimeAdapter | (() => RuntimeAdapter | Promise<RuntimeAdapter>);
  /** Serves the host on tear's channel itself (instead of `platform` and `runtime`). */
  readonly serve?: () => Promise<void>;
  /**
   * The host's static nodes: a list, or (for a host that is itself a platform adapter) its
   * `nodes()` method. Default: the platform's `nodes()` when `platform` is an adapter; and
   * when that names none yet (a node named after its host's key, known only at `open`), one
   * node named after the host.
   */
  readonly nodes?: readonly string[] | (() => readonly { readonly name: string }[]);
  /** Patterns of nodes the host creates on demand (`do:Inventory/*`). */
  readonly dynamic?: readonly string[];
  /**
   * Modules Bun loads with `--preload` before the host's own (`@tear/host/preload` for adapters
   * that patch globals before the app loads): paths relative to the test file, or package
   * specifiers.
   */
  readonly preload?: string | readonly string[];
  /**
   * How many trials one host process serves: after the `close` of its last, tear stops it, and the
   * next trial starts a fresh one (`1`: a new process every trial). A whole number >= 1; default:
   * one warm process for every trial. Seeds, the clock and every exchange stay the same.
   */
  readonly maxTrials?: number;
  /** The JavaScript engine the host process runs on (default `"bun"`). */
  readonly engine?: "bun" | "node";
  /** When true, tear keeps this host on Ring-2 flags even under `TEAR_DET=1` (e.g. `browser()`). */
  readonly ring2Only?: boolean;
  /** When true, the host keeps imported app modules across trials rather than isolating per trial. */
  readonly keepModules?: boolean;
}

/** Whether `h` is something `tear test` can serve as a process host. */
export function isProcessHost(h: unknown): h is ProcessHost {
  if (typeof h !== "object" || h === null) return false;
  const x = h as ProcessHost;
  return typeof x.serve === "function" || (x.platform !== undefined && x.runtime !== undefined);
}

/** A host's static nodes, as `tear test` reads them without starting the host. */
export function processHostNodes(name: string, h: ProcessHost): string[] {
  if (Array.isArray(h.nodes)) return [...(h.nodes as readonly string[])];
  const p = h.platform;
  const found =
    typeof h.nodes === "function"
      ? h.nodes()
      : typeof p === "object" && p !== null && typeof p.nodes === "function"
        ? p.nodes()
        : [];
  return found.length > 0 ? found.map((n) => n.name) : [name];
}

/** A host's `maxTrials`, checked: undefined, or a whole number >= 1. */
export function processHostMaxTrials(name: string, h: ProcessHost): number | undefined {
  const n = h.maxTrials;
  if (n === undefined) return undefined;
  if (typeof n !== "number" || !Number.isSafeInteger(n) || n < 1) {
    throw new Error(`host "${name}": maxTrials must be a whole number >= 1, got ${String(n)}`);
  }
  return n;
}

/** A host's `engine`, checked: `"bun"` (the default) or `"node"`. */
export function processHostEngine(name: string, h: ProcessHost): "bun" | "node" {
  const e: unknown = h.engine;
  if (e === undefined) return "bun";
  if (e === "bun" || e === "node") return e;
  throw new Error(`host "${name}": engine must be "bun" or "node", got ${JSON.stringify(e)}`);
}

/** Whether `links` lets `from` open a connection to `to` (the engine's rule). */
export function linkAllows(links: Links, from: string, to: string): boolean {
  const match = (pattern: string, name: string) =>
    pattern.split("|").some((p) => (p.endsWith("*") ? name.startsWith(p.slice(0, -1)) : name === p));
  return Object.entries(links).some(([f, ts]) => match(f, from) && ts.some((t) => match(t, to)));
}

/**
 * The `js()` platform's interception (plan §8, steps 4–6), on the shared hook table
 * (`system/hooks.ts`): while a platform has a trial open its node is the table's network target,
 * so `fetch`, `WebSocket`, `XMLHttpRequest` and `node:http(s)` requests to a peer or fake service
 * become switch messages, `Bun.serve` and `http.createServer().listen()` become the node's inbound
 * side without binding a port, and everything else that would reach the network or another
 * process fails as `unhooked-traffic`, naming the API and destination.
 *
 * Globals are patched while any runtime or platform holds the table and restored after.
 * Built-in modules are wrapped once per process before the app loads, because Bun freezes a
 * built-in's ESM namespace at its first import; their wrappers pass through to the originals
 * while no trial is open.
 */
import { SystemFailure } from "../system/contract.ts";
import { type NetTarget, currentNetTarget, installNetHooks, setNetTarget, uninstallHooks, wrapBuiltins } from "../system/hooks.ts";
import { raw, stashInternal } from "../system/raw.ts";

/** What the patches need from the platform whose node is running. */
export type InterceptTarget = NetTarget;

type AnyFn = (...args: unknown[]) => unknown;

interface BunLike {
  serve: AnyFn;
  connect: AnyFn;
  listen: AnyFn;
  spawn: AnyFn;
  spawnSync: AnyFn;
}

/** Bun's own server, socket and process APIs; absent on Node. */
const bun = typeof Bun === "undefined" ? undefined : (globalThis as unknown as { Bun: BunLike }).Bun;

type RawNet = Readonly<{
  fetch: typeof globalThis.fetch;
  serve: AnyFn | undefined;
  connect: AnyFn | undefined;
  listen: AnyFn | undefined;
  spawn: AnyFn | undefined;
  spawnSync: AnyFn | undefined;
  WebSocket: typeof globalThis.WebSocket;
}>;

/**
 * The originals, captured the first time this module is evaluated in a process (before any app
 * module) and kept in `raw.ts`'s private store (never on a public `Symbol.for`), so a later
 * copy of this module reads the same originals without exposing them to user code.
 */
export const rawNet: RawNet = stashInternal("raw-net", () =>
  Object.freeze({
    fetch: raw.fetch,
    serve: bun?.serve.bind(bun) as AnyFn | undefined,
    connect: bun?.connect.bind(bun) as AnyFn | undefined,
    listen: bun?.listen.bind(bun) as AnyFn | undefined,
    spawn: bun?.spawn.bind(bun) as AnyFn | undefined,
    spawnSync: bun?.spawnSync.bind(bun) as AnyFn | undefined,
    WebSocket: globalThis.WebSocket,
  }),
);

/** The platform whose node is running, while any platform has a trial open. */
export function activeTarget(): InterceptTarget | null {
  return currentNetTarget();
}

export function enterTarget(t: InterceptTarget): void {
  setNetTarget(t);
}

/** Wraps the built-in modules once per process (see `system/hooks.ts`). */
export function wrapNetBuiltins(): void {
  wrapBuiltins();
}

/**
 * Takes a hold on the table for `target`: it's the network target only while it runs
 * (`withNetTarget`), and between its requests its traffic fails as out of turn.
 */
export function installIntercept(target: InterceptTarget): void {
  installNetHooks(target);
}

/** Drops `target`; the last holder out restores every global. */
export function uninstallIntercept(target: InterceptTarget): void {
  uninstallHooks(target);
}

export { SystemFailure };

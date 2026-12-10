/**
 * The patched globals of plan §8 (steps 2 and 3) for `builtins()`, on the shared hook table
 * (`system/hooks.ts`): each node is a patching {@link TimeHandler}, and the runtime enters the
 * node whose code runs. One process may hold several `builtins()` runtimes (one per host, or a
 * test harness running two hosts in one process) and every host may hold several nodes; hosts run
 * one node at a time and each runs until quiet, so the code running is always the entered node's.
 *
 * The table is installed while at least one runtime (or platform) holds it and restored,
 * descriptor for descriptor, when the last one lets go. `node:crypto`'s exports are wrapped once
 * per process, before the app loads ({@link wrapCryptoBuiltins}).
 */
import {
  type TearTimerHandle,
  type TimeHandler,
  type TimerKind,
  currentTimeHandler,
  hooksInstalled,
  installHooks,
  setTimeHandler,
  uninstallHooks,
  wrapBuiltins,
} from "../system/hooks.ts";

export type { TimerKind };

/** What the patched globals need from the running node. */
export type ActiveNode = TimeHandler;

/** A virtual timer's handle: `Timeout`-shaped, so `ref`/`unref`/`refresh` and `+handle` work. */
export class TearTimer implements TearTimerHandle {
  readonly tearTimer = true as const;
  readonly id: number;
  private readonly owner: { refresh(id: number): void; clearId(id: number): void; setRef(id: number, ref: boolean): void; hasRef(id: number): boolean };

  constructor(
    id: number,
    owner: { refresh(id: number): void; clearId(id: number): void; setRef(id: number, ref: boolean): void; hasRef(id: number): boolean },
  ) {
    this.id = id;
    this.owner = owner;
  }
  /** Counts toward the node's `nextTimerNs` again. */
  ref(): this {
    this.owner.setRef(this.id, true);
    return this;
  }
  /**
   * Stops counting toward the node's `nextTimerNs`: an unref'd timer never makes tear move time,
   * but still fires whenever the clock passes its due time for another reason.
   */
  unref(): this {
    this.owner.setRef(this.id, false);
    return this;
  }
  hasRef(): boolean {
    return this.owner.hasRef(this.id);
  }
  refresh(): this {
    this.owner.refresh(this.id);
    return this;
  }
  close(): this {
    this.owner.clearId(this.id);
    return this;
  }
  [Symbol.toPrimitive](): number {
    return this.id;
  }
  [Symbol.dispose](): void {
    this.close();
  }
}

/** The node whose code is running, if the table is installed. */
export function active(): ActiveNode | null {
  return currentTimeHandler();
}

/** Makes `node` the one the patched globals serve (`null`: none). */
export function enter(node: ActiveNode | null): void {
  setTimeHandler(node);
}

/** Wraps `node:crypto` (and the other built-ins) once per process, before the app loads. */
export function wrapCryptoBuiltins(): void {
  wrapBuiltins();
}

/** Takes a hold on the patched globals for `holder`. */
export function installGlobals(holder: object): void {
  installHooks(holder);
}

/** Drops `holder`; the last one out restores every global. */
export function uninstallGlobals(holder: object): void {
  uninstallHooks(holder);
}

/** Whether any runtime or platform has the globals patched. */
export function globalsInstalled(): boolean {
  return hooksInstalled();
}

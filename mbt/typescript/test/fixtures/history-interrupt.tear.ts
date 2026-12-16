/**
 * Gianmarco's history store: a rewrite gives an in-flight restore at least one row; an interrupt
 * aborts it (or is idle when nothing is restoring). `check` labels the interrupt it just saw.
 */

import { choice, host, test } from "../../src/index.ts";

type HistoryAction = { op: "rewrite" } | { op: "interrupt" };
type Act = { history: HistoryAction };
type LastInterrupt = "after-rewrite" | "idle" | null;

/** A tiny in-memory history store with an incremental restore. */
class HistoryStore {
  rows: string[] = [];
  private restoring: { rewritten: number } | null = null;
  lastInterrupt: LastInterrupt = null;

  get restoringInFlight(): boolean {
    return this.restoring !== null;
  }

  rewrite(): void {
    this.restoring ??= { rewritten: 0 };
    this.rows.push("row-" + (this.rows.length + 1));
    this.restoring.rewritten += 1;
    this.lastInterrupt = null;
  }

  interrupt(): void {
    const after = this.restoring !== null && this.restoring.rewritten >= 1;
    this.lastInterrupt = after ? "after-rewrite" : "idle";
    this.restoring = null;
  }
}

interface Reply {
  readonly op: HistoryAction["op"];
  readonly rows: number;
}

interface Snap {
  readonly rows: number;
  readonly restoring: boolean;
  readonly lastInterrupt: LastInterrupt;
}

const history = host<HistoryStore, HistoryAction, Reply, Snap>({
  open: () => new HistoryStore(),
  act(app, action) {
    if (action.op === "rewrite") app.rewrite();
    else app.interrupt();
    return { op: action.op, rows: app.rows.length };
  },
  observe: (app) => ({
    rows: app.rows.length,
    restoring: app.restoringInFlight,
    lastInterrupt: app.lastInterrupt,
  }),
});

const coverMin = process.env.TEAR_COVER_MIN;

export default test<Act, undefined, { history: typeof history }>({
  id: "history-interrupt",
  description: "gianmarco's history store interrupts a restore after it rewrote a row",
  maxSteps: 8,
  hosts: { history },
  choices: () => [
    choice<Act>({ history: { op: "rewrite" } }),
    choice<Act>({ history: { op: "interrupt" } }),
  ],
  check(w) {
    const last = w.apps.history.lastInterrupt;
    if (last === "after-rewrite") w.collect("interrupt-after-rewrite");
    else if (last === "idle") w.collect("idle-interrupt");
  },
  ...(coverMin === undefined ? {} : { cover: { "interrupt-after-rewrite": Number(coverMin) } }),
});

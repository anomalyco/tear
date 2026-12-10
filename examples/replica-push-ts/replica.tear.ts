/**
 * A primary defines the durable value; a replica catches up from pushes over a link that can be
 * held. With the link delayed, two writes queue two pushes; if they arrive out of order, a replica
 * without a version check applies the older one last and serves a stale value.
 *
 * The store is a local host: it runs in this test's own process, on its own scheduler, which
 * follows the schedule tear sends each step. The test keeps the version it expects the replica to
 * hold and checks it at quiet after every step, so the planted `no-version-check` bug fails as
 * soon as the release delivers the pushes in an order that leaves the replica behind.
 *
 *   tear test examples/replica-push-ts/replica.tear.ts --plant-bug --schedule random --runs 300
 */
import { choice, expect, host, test, type Choice } from "@anomaly/tear/mbt";
import { ReplicatedStore, type Entry } from "./src/replica-store.ts";

/** The planted bug: a push older than the replica's is applied anyway. */
export const BUG = "no-version-check";

export type Act = { op: "write" } | { op: "read" } | { op: "hold" } | { op: "release" };

/** What one action answered: a write's entry, a read's entry, or whether the link is held. */
export type Reply = Entry | { held: boolean };

/** The test's oracle: the version the primary is at, and the one the replica should hold at quiet. */
export interface Ref {
  applied: number;
  primary: number;
}

const entryOf = (version: number): Entry => ({ key: "value", value: `value-${version}`, version });

/** The primary/replica store as a local host: tear opens, drives and observes it in this process. */
export const storeHost = host<ReplicatedStore, Act, Reply, Entry>({
  open: (ctx) => new ReplicatedStore({ bug: ctx.bug }),
  act(app, a) {
    return app.sched.run(() => {
      switch (a.op) {
        case "write":
          return app.write();
        case "read":
          return app.read();
        case "hold":
          app.hold();
          return { held: true };
        case "release":
          app.release();
          return { held: false };
      }
    });
  },
  observe: (app) => app.read(),
  scheduler: (app) => app.sched,
});

/** The test's hosts: the store under `store`. */
export type Hosts = { store: typeof storeHost };

export default test<Act, Ref, Hosts>({
  id: "replica-push-ts",
  description: "a primary pushes writes to a replica over a link that can be held",
  maxSteps: 8,
  bug: BUG,
  hosts: { store: storeHost },

  state: () => ({ applied: 0, primary: 0 }),

  choices(w): Choice<Act>[] {
    const store = w.apps.store;
    return [
      choice({ op: "write" }, 3),
      choice({ op: "read" }, 3),
      ...(store.isHeld() ? [choice({ op: "release" }, 2)] : [choice({ op: "hold" })]),
    ];
  },

  act(w, a) {
    const store = w.apps.store;
    switch (a.op) {
      case "write":
        w.state.primary += 1;
        // A write pushes during this step's settle, so an unheld link catches the replica up.
        if (!store.isHeld()) w.state.applied = w.state.primary;
        break;
      case "release":
        // Released pushes run during this step's settle. With the version check the replica ends
        // at the newest, whatever order the scheduler picked; without it an older push may win.
        w.state.applied = store.latest().version;
        break;
      case "read":
      case "hold":
        break;
    }
    w.hosts.store.send(a);
  },

  reply(w, sent, reply) {
    switch (sent.action.op) {
      case "write":
        expect(reply as Entry, "write").toEqual(entryOf(w.state.primary));
        break;
      case "read":
        expect(reply as Entry, "read").toEqual(entryOf(w.state.applied));
        break;
      case "hold":
        expect(reply, "hold").toEqual({ held: true });
        break;
      case "release":
        expect(reply, "release").toEqual({ held: false });
        break;
    }
  },

  check(w) {
    expect(w.snapshots.store, "replica").toEqual(entryOf(w.state.applied));
  },
});

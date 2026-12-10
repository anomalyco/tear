/**
 * Same-tick races: `Cancel` and `Fetch` called in one tick, before a microtask runs between them.
 *
 * The cache is a local host: it runs in this test's own process, opened by `open` and driven by
 * `act`. With `concurrency: 3`, a step can draw up to three sends, and `act` records them all;
 * the host performs them one after another in the same tick. The planted `same-tick-cancel` bug
 * shows when `reply` sees the fetch start and `check` then finds the query still `fetching` at
 * quiet; tear shrinks it to one step of two sends.
 *
 *   tear test examples/query-cache-ts/retryer.tear.ts --plant-bug
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { QueryCache } from "./src/query-cache.ts";

const GC_TIME = 300_000;
const RETRY_DELAY = 2_000;

/** The two calls the cache's query takes. */
export type CacheAction = { op: "Fetch" } | { op: "Cancel" };

/** One action of the test: one send to the cache. */
type Act = { cache: CacheAction };

/** What the query shows after a call, and at quiet. */
export interface Snapshot {
  fetchStatus: "idle" | "fetching";
}

/** The cache, in the test's own process. */
export const cacheHost = host<QueryCache, CacheAction, Snapshot, Snapshot>({
  open: (ctx) => new QueryCache({ gcTime: GC_TIME, retryDelay: RETRY_DELAY, bug: ctx.bug }),
  act(app, a) {
    const q = app.query!;
    if (a.op === "Fetch") q.fetch();
    else q.cancel();
    return { fetchStatus: q.fetchStatus };
  },
  observe: (app) => ({ fetchStatus: app.query!.fetchStatus }),
});

export default test<Act, undefined, { cache: typeof cacheHost }>({
  id: "query-retryer-ts",
  description: "query cache fetches and cancels in the same tick",
  maxSteps: 6,
  bug: "same-tick-cancel",
  concurrency: 3,
  hosts: { cache: cacheHost },
  choices(w) {
    const fetching = w.apps.cache.query?.fetchStatus === "fetching";
    return [
      choice<Act>({ cache: { op: "Fetch" } }, fetching ? 1 : 2),
      choice<Act>({ cache: { op: "Cancel" } }, fetching ? 2 : 1),
    ];
  },
  act(w, a) {
    w.hosts.cache.send(a.cache);
  },
  reply(_w, sent, reply) {
    if (sent.action.op === "Fetch") expect(reply, "fetching").toEqual({ fetchStatus: "fetching" });
  },
  check(w) {
    const q = w.apps.cache.query;
    assert(q !== undefined, "query-live");
    assert(q.fetchStatus === "idle", "fetch-settles", `fetchStatus is ${q.fetchStatus} at rest`);
  },
});

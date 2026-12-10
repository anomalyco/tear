/**
 * Timers minutes out, on a virtual clock: the cache's host declares `clock: "virtual"`, so the
 * app's `setTimeout` (even one captured when its module loaded) runs on a clock that moves only
 * when the test moves it. The `Wait` action is `w.env.advance(ms)`, firing the retry and gc
 * timers due on the way, so the planted `stale-gc` bug (a fetch's 2 000 ms retry timer kept in
 * the gc timer's slot, so re-subscribing cancels the retry and the 300 000 ms gc timer removes a
 * query that's still observed) is found and shrunk in milliseconds.
 *
 *   tear test examples/query-cache-ts/gc.tear.ts --plant-bug
 */
import { assert, choice, expect, host, test } from "@anomaly/tear/mbt";
import { QueryCache } from "./src/query-cache.ts";

const GC_TIME = 300_000;
const RETRY_DELAY = 2_000;

/** The calls the cache's query takes. */
export type CacheAction = { op: "Subscribe" } | { op: "Unsubscribe" } | { op: "Fetch" };

/** `Wait` moves the host's virtual clock, firing whatever is due on the way. */
type Act = { cache: CacheAction } | { env: { kind: "advance"; by: { ms: number } } };

/** What the query shows at quiet. */
export interface Snapshot {
  observers: number;
  cached: boolean;
  retrying: boolean;
}

/** What one cache call answered: the observer count, or whether a retry is pending. */
export type Reply = { observers: number } | { retrying: boolean };

/** How many observe the query: the app forgets when the gc timer removes it. */
interface State {
  observers: number;
}

/** The cache, on the trial's virtual clock, in the test's own process. */
export const cacheHost = host<QueryCache, CacheAction, Reply, Snapshot>({
  clock: "virtual",
  open: (ctx) => new QueryCache({ gcTime: GC_TIME, retryDelay: RETRY_DELAY, bug: ctx.bug }),
  act(app, a) {
    switch (a.op) {
      case "Subscribe":
        return { observers: app.subscribe() };
      case "Unsubscribe":
        return { observers: app.unsubscribe() };
      case "Fetch": {
        const q = app.query!;
        q.fetchWithRetry();
        return { retrying: q.retrying };
      }
    }
  },
  observe: (app) => ({
    observers: app.query?.observers ?? 0,
    cached: app.query !== undefined,
    retrying: app.query?.retrying ?? false,
  }),
});

export default test<Act, State, { cache: typeof cacheHost }>({
  id: "query-gc-ts",
  description: "query cache garbage collection against its retry and gc timers",
  maxSteps: 8,
  bug: "stale-gc",
  state: () => ({ observers: 1 }),
  hosts: { cache: cacheHost },
  choices(w) {
    const app = w.apps.cache;
    const observers = app.query?.observers ?? 0;
    return [
      ...(observers === 0 ? [choice<Act>({ cache: { op: "Subscribe" } }, 2)] : []),
      ...(observers > 0 ? [choice<Act>({ cache: { op: "Unsubscribe" } }, 2)] : []),
      ...(app.query !== undefined && !app.query.retrying ? [choice<Act>({ cache: { op: "Fetch" } }, 2)] : []),
      choice<Act>({ env: { kind: "advance", by: { ms: RETRY_DELAY } } }),
      choice<Act>({ env: { kind: "advance", by: { ms: GC_TIME } } }, 2),
    ];
  },
  act(w, a) {
    if ("cache" in a) w.hosts.cache.send(a.cache);
    else w.env.advance(a.env.by.ms);
  },
  reply(w, sent, reply) {
    const before = w.state.observers;
    const r = reply as Reply;
    if ("observers" in r) {
      expect(r.observers, "observers").toEqual(before + (sent.action.op === "Subscribe" ? 1 : -1));
      w.state.observers = r.observers;
    } else {
      expect(r, "retrying").toEqual({ retrying: true });
    }
  },
  check(w) {
    const observers = w.apps.cache.query?.observers ?? 0;
    assert(
      observers === w.state.observers,
      "observers-agree",
      `the cache holds ${observers} observer(s), the test saw ${w.state.observers}`,
    );
  },
});

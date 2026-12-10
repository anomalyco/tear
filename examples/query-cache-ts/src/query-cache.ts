/**
 * The app: a small query cache in the style of TanStack Query, with two planted bugs.
 *
 * - `same-tick-cancel`: `cancel()` clears the query's retryer a microtask late. A `fetch()` called
 *   in the same tick, right after it, has its retryer cleared under it, and the query stays
 *   "fetching" forever. One microtask between the two calls and nothing goes wrong.
 * - `stale-gc`: the retry timer is kept in the slot of the garbage-collection timer, so
 *   re-subscribing clears the retry and leaves the 300 000 ms gc timer running: the query is
 *   removed from the cache five minutes later while it's still observed.
 */

// Captured when the module loads, as libraries do: tear's virtual clock still reaches them.
const _st = setTimeout;
const _ct = clearTimeout;

export type Bug = "same-tick-cancel" | "stale-gc";

export interface CacheOptions {
  gcTime: number;
  retryDelay: number;
  bug?: string | undefined;
}

class CancelledError extends Error {}

/** One attempt at the query's function, settled a microtask after it starts. */
class Retryer {
  #cancelled = false;
  readonly promise: Promise<number>;

  constructor(run: () => number) {
    this.promise = Promise.resolve().then(() => {
      if (this.#cancelled) throw new CancelledError("cancelled");
      return run();
    });
  }

  cancel(): void {
    this.#cancelled = true;
  }
}

export class Query {
  observers = 0;
  fetchStatus: "idle" | "fetching" = "idle";
  data = 0;
  retrying = false;
  #retryer: Retryer | undefined;
  #gcTimeout: ReturnType<typeof setTimeout> | undefined;
  #retryTimeout: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly cache: QueryCache,
    private readonly opts: CacheOptions,
  ) {}

  /** Starts a fetch; it lands once the retryer settles. */
  fetch(): void {
    const r = new Retryer(() => this.data + 1);
    this.#retryer = r;
    this.fetchStatus = "fetching";
    r.promise.then(
      (data) => {
        if (this.#retryer !== r) return;
        this.#retryer = undefined;
        this.data = data;
        this.fetchStatus = "idle";
      },
      () => {
        // Cancelled: whoever cancelled it put the query back to idle.
      },
    );
  }

  /** Cancels the fetch in flight, if any. */
  cancel(): void {
    if (this.opts.bug === "same-tick-cancel") {
      // BUG: the retryer is cleared a microtask later, so a fetch started in the same tick loses its.
      const r = this.#retryer;
      void Promise.resolve().then(() => {
        this.#retryer = undefined;
        if (r !== undefined) {
          r.cancel();
          this.fetchStatus = "idle";
        }
      });
      return;
    }
    const r = this.#retryer;
    if (r === undefined) return;
    r.cancel();
    this.#retryer = undefined;
    this.fetchStatus = "idle";
  }

  /** An offline fetch: its first attempt fails at once, and it retries after `retryDelay`. */
  fetchWithRetry(): void {
    this.retrying = true;
    const retry = _st(() => {
      this.retrying = false;
      this.#retryTimeout = undefined;
      this.data++;
    }, this.opts.retryDelay);
    if (this.opts.bug === "stale-gc") {
      // BUG: the retry timer goes in the gc timer's slot, and the gc timer's handle is lost.
      this.#gcTimeout = retry;
    } else {
      this.#retryTimeout = retry;
    }
  }

  scheduleGc(): void {
    this.#gcTimeout = _st(() => {
      this.destroy();
      this.cache.remove(this);
    }, this.opts.gcTime);
  }

  cancelGc(): void {
    _ct(this.#gcTimeout);
    this.#gcTimeout = undefined;
  }

  destroy(): void {
    _ct(this.#retryTimeout);
    _ct(this.#gcTimeout);
    this.#retryTimeout = undefined;
    this.#gcTimeout = undefined;
    this.retrying = false;
  }
}

/** A cache holding one query, observed once when it starts. */
export class QueryCache {
  #query: Query | undefined;

  constructor(private readonly opts: CacheOptions) {
    this.#query = new Query(this, opts);
    this.#query.observers = 1;
  }

  get query(): Query | undefined {
    return this.#query;
  }

  subscribe(): number {
    this.#query ??= new Query(this, this.opts);
    const q = this.#query;
    q.observers++;
    q.cancelGc();
    return q.observers;
  }

  unsubscribe(): number {
    const q = this.#query;
    if (q === undefined || q.observers === 0) return 0;
    q.observers--;
    if (q.observers === 0) q.scheduleGc();
    return q.observers;
  }

  remove(q: Query): void {
    if (this.#query === q) this.#query = undefined;
  }
}

/**
 * The app's same-tick bug directly, then the declared cache hosts and tests, then each one under
 * the real `tear test` (`TEAR_BIN`, else a build in the repository's `target`, else `tear` on
 * PATH): the planted bugs are found, shrunk, and the replay command tear prints reproduces them,
 * twice in a row; the fixed cache passes.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isLocalHost, type Sent } from "@anomaly/tear/mbt";
import gc, { type CacheAction as GcAction, type Reply as GcReply } from "../gc.tear.ts";
import retryer, { type CacheAction as RetryerAction } from "../retryer.tear.ts";
import { QueryCache } from "../src/query-cache.ts";

const ROOT = join(import.meta.dir, "..");
const RETRYER = "retryer.tear.ts";
const GC = "gc.tear.ts";

const cache = (bug?: string) => new QueryCache({ gcTime: 300_000, retryDelay: 2_000, bug });
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

/** A send as a reply hook receives it. */
const sent = <A>(host: string, action: A): Sent<A> => ({ id: host + "#1", step: 1, host, action });

type RetryerWorld = Parameters<typeof retryer.choices>[0];
type GcWorld = Parameters<typeof gc.choices>[0];
type RetryerCheckWorld = Parameters<NonNullable<typeof retryer.check>>[0];
type GcCheckWorld = Parameters<NonNullable<typeof gc.check>>[0];

const noEnv = { hold() {}, release() {}, advance() {}, cut() {}, restart() {}, evict() {} };

/** The world a retryer choice sees: the live cache, with its snapshot at quiet. */
const retryerWorld = (app: QueryCache): RetryerWorld => ({
  state: undefined,
  step: 1,
  seed: 1n,
  nowNs: 0n,
  snapshots: { cache: { fetchStatus: app.query!.fetchStatus } },
  apps: { cache: app },
  calls: [],
  events: [],
  hosts: { cache: { send: (a) => sent("cache", a) } },
  services: {},
  env: noEnv,
  emit() {},
});

/** The world a gc choice sees: the live cache, its snapshot and the test's observer oracle. */
const gcWorld = (app: QueryCache, state: { observers: number } = { observers: app.query?.observers ?? 0 }): GcWorld => ({
  state,
  step: 1,
  seed: 1n,
  nowNs: 0n,
  snapshots: {
    cache: {
      observers: app.query?.observers ?? 0,
      cached: app.query !== undefined,
      retrying: app.query?.retrying ?? false,
    },
  },
  apps: { cache: app },
  calls: [],
  events: [],
  hosts: { cache: { send: (a) => sent("cache", a) } },
  services: {},
  env: noEnv,
  emit() {},
});

/** The failure an assertion throws, by name. */
function failureName(run: () => void): string | undefined {
  try {
    run();
    return undefined;
  } catch (err) {
    return (err as { failure?: { name?: string } }).failure?.name;
  }
}

const hostCtx = { seed: 1n, services: {}, dataDir: ROOT };

describe("the planted same-tick-cancel bug", () => {
  test("Cancel then Fetch in the same tick leaves the query fetching forever", async () => {
    const q = cache("same-tick-cancel").query!;
    q.cancel();
    q.fetch();
    await settle();
    expect(q.fetchStatus).toBe("fetching");
  });

  test("one microtask between them and the fetch lands", async () => {
    const q = cache("same-tick-cancel").query!;
    q.cancel();
    await Promise.resolve();
    q.fetch();
    await settle();
    expect(q).toMatchObject({ fetchStatus: "idle", data: 1 });
  });

  test("the fixed cache lands the fetch in the same tick too", async () => {
    const q = cache().query!;
    q.cancel();
    q.fetch();
    await settle();
    expect(q).toMatchObject({ fetchStatus: "idle", data: 1 });
  });
});

describe("the declared tests", () => {
  test("retryer.tear.ts drives one local cache host, up to three sends a step", () => {
    expect(retryer.kind).toBe("tear-test");
    expect(retryer.id).toBe("query-retryer-ts");
    expect(retryer.bug).toBe("same-tick-cancel");
    expect(retryer.concurrency).toBe(3);
    expect(retryer.state).toBeUndefined();
    expect(Object.keys(retryer.hosts)).toEqual(["cache"]);
    expect(isLocalHost(retryer.hosts.cache)).toBe(true);
  });

  test("gc.tear.ts runs its cache host on a virtual clock", () => {
    expect(gc.kind).toBe("tear-test");
    expect(gc.id).toBe("query-gc-ts");
    expect(gc.bug).toBe("stale-gc");
    expect(Object.keys(gc.hosts)).toEqual(["cache"]);
    expect(isLocalHost(gc.hosts.cache)).toBe(true);
    expect(gc.hosts.cache.clock).toBe("virtual");
    expect(gc.state!()).toEqual({ observers: 1 });
  });

  test("the retryer host answers and observes the query", async () => {
    const app = cache();
    expect(await retryer.hosts.cache.act(app, { op: "Fetch" }, hostCtx)).toEqual({ fetchStatus: "fetching" });
    expect(await retryer.hosts.cache.observe!(app, hostCtx)).toEqual({ fetchStatus: "fetching" });
    expect(await retryer.hosts.cache.act(app, { op: "Cancel" }, hostCtx)).toEqual({ fetchStatus: "idle" });
  });

  test("the gc host answers with the observer count, or the retry", async () => {
    const app = cache();
    expect(await gc.hosts.cache.act(app, { op: "Unsubscribe" }, hostCtx)).toEqual({ observers: 0 });
    expect(await gc.hosts.cache.observe!(app, hostCtx)).toEqual({ observers: 0, cached: true, retrying: false });
    expect(await gc.hosts.cache.act(app, { op: "Subscribe" }, hostCtx)).toEqual({ observers: 1 });
    expect(await gc.hosts.cache.act(app, { op: "Fetch" }, hostCtx)).toEqual({ retrying: true });
    app.query!.destroy();
  });
});

describe("the retryer test's reply hook", () => {
  test("a fetch reply must show the fetch started", () => {
    const w = retryerWorld(cache());
    expect(failureName(() => retryer.reply!(w, sent<RetryerAction>("cache", { op: "Fetch" }), { fetchStatus: "idle" }))).toBe(
      "fetching",
    );
    expect(
      failureName(() => retryer.reply!(w, sent<RetryerAction>("cache", { op: "Fetch" }), { fetchStatus: "fetching" })),
    ).toBeUndefined();
  });
});

describe("the retryer test's choices read the cache", () => {
  test("Fetch is likelier unless one is in flight", () => {
    const app = cache();
    expect(retryer.choices(retryerWorld(app))).toEqual([
      { weight: 2, action: { cache: { op: "Fetch" } } },
      { weight: 1, action: { cache: { op: "Cancel" } } },
    ]);
    app.query!.fetch();
    expect(retryer.choices(retryerWorld(app))).toEqual([
      { weight: 1, action: { cache: { op: "Fetch" } } },
      { weight: 2, action: { cache: { op: "Cancel" } } },
    ]);
  });
});

describe("the gc test's choices read the cache", () => {
  /** The operation each offered choice performs: a cache call's op, or Wait for an advance. */
  const ops = (app: QueryCache): string[] =>
    gc.choices(gcWorld(app)).map((c) => {
      if (!("action" in c)) return c.name;
      return "cache" in c.action ? c.action.cache.op : "Wait";
    });

  test("only the calls the cache can take now, and a wait in two sizes", () => {
    const app = cache();
    expect(ops(app)).toEqual(["Unsubscribe", "Fetch", "Wait", "Wait"]);
    app.query!.fetchWithRetry();
    expect(ops(app)).toEqual(["Unsubscribe", "Wait", "Wait"]);
    expect(app.unsubscribe()).toBe(0);
    expect(ops(app)).toEqual(["Subscribe", "Wait", "Wait"]);
    app.query!.destroy();
  });
});

describe("the gc test's reply hook tracks the observers", () => {
  test("Subscribe and Unsubscribe move the oracle with the cache", () => {
    const w = gcWorld(cache(), { observers: 0 });
    gc.reply!(w, sent<GcAction>("cache", { op: "Subscribe" }), { observers: 1 });
    expect(w.state.observers).toBe(1);
    const after = gcWorld(cache(), { observers: 1 });
    gc.reply!(after, sent<GcAction>("cache", { op: "Unsubscribe" }), { observers: 0 });
    expect(after.state.observers).toBe(0);
  });

  test("an observer count that doesn't move by one fails as observers", () => {
    const w = gcWorld(cache());
    expect(failureName(() => gc.reply!(w, sent<GcAction>("cache", { op: "Subscribe" }), { observers: 3 }))).toBe("observers");
  });

  test("a fetch reply must show the retry pending", () => {
    const w = gcWorld(cache());
    expect(failureName(() => gc.reply!(w, sent<GcAction>("cache", { op: "Fetch" }), { retrying: false }))).toBe("retrying");
    const reply: GcReply = { retrying: true };
    expect(failureName(() => gc.reply!(w, sent<GcAction>("cache", { op: "Fetch" }), reply))).toBeUndefined();
  });
});

describe("the tests' checks compare the cache with the oracle", () => {
  test("the retryer's check catches a query left fetching", () => {
    const app = cache();
    app.query!.fetch();
    expect(failureName(() => retryer.check!(retryerWorld(app) as unknown as RetryerCheckWorld))).toBe("fetch-settles");
    expect(failureName(() => retryer.check!(retryerWorld(cache()) as unknown as RetryerCheckWorld))).toBeUndefined();
  });

  test("the gc check catches a query the cache no longer holds", () => {
    const app = cache();
    app.remove(app.query!);
    expect(failureName(() => gc.check!(gcWorld(app, { observers: 1 }) as unknown as GcCheckWorld))).toBe("observers-agree");
    expect(failureName(() => gc.check!(gcWorld(cache(), { observers: 1 }) as unknown as GcCheckWorld))).toBeUndefined();
  });
});

/** Whether `bin` is a tear that runs single-host tests. */
function usable(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 && r.stdout.toString().includes("*.tear.ts");
  } catch {
    return false;
  }
}

function findTear(): string | null {
  const env = process.env["TEAR_BIN"];
  if (env !== undefined && env !== "") {
    if (!existsSync(env)) throw new Error(`TEAR_BIN is ${env}, which doesn't exist`);
    return usable(env) ? env : null;
  }
  const candidates = ["target/release", "target/debug"].map((dir) => join(ROOT, "..", "..", dir, "tear")).filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(usable) ?? null;
}

const TEAR = findTear();

interface Step {
  step: unknown;
}
interface Failure {
  kind: { kind: string; name?: string; phase?: string; step?: number };
  origin?: { operator: string };
  replayToken: string;
  unshrunkSteps?: number;
  elapsedMs?: number;
  steps: Step[];
}
interface Report {
  status: string;
  failure?: Failure | null;
  reproducedFailure?: boolean;
  identical?: boolean | null;
}

function tear(file: string, args: string[]): Report {
  const r = Bun.spawnSync([TEAR!, "test", file, ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = r.stdout.toString();
  try {
    return JSON.parse(text) as Report;
  } catch {
    throw new Error(`tear test ${file} ${args.join(" ")} printed no report:\n${text}\n${r.stderr.toString()}`);
  }
}

/** The replay command tear prints for `file`'s test, run again and twice. */
function replay(file: string, testId: string, bug: string, token: string): void {
  const printed = tear(file, ["--test", testId, "--plant-bug", "--replay", token]);
  expect(printed.status).toBe("fail");
  expect(printed.reproducedFailure).toBe(true);
  expect(printed.failure?.origin?.operator).toBe(bug);
  const twice = tear(file, ["--test", testId, "--plant-bug", "--replay", token, "--twice"]);
  expect(twice.status).toBe("fail");
  expect(twice.identical).toBe(true);
}

describe.skipIf(TEAR === null)("the tests under the real tear test", () => {
  test("same-tick-cancel needs a round, shrinks to Cancel and Fetch, and the printed replay reproduces", () => {
    const found = tear(RETRYER, ["--plant-bug", "--runs", "200"]);
    expect(found.status).toBe("fail");
    const f = found.failure!;
    expect(f.kind.kind).toBe("assert");
    expect(f.kind.name).toBe("fetch-settles");
    expect(f.origin?.operator).toBe("assert:fetch-settles");
    expect(f.unshrunkSteps).toBeGreaterThan(1);
    expect(f.steps).toHaveLength(1);
    expect(f.steps[0]!.step).toEqual({ round: [{ cache: { op: "Cancel" } }, { cache: { op: "Fetch" } }] });

    replay(RETRYER, "query-retryer-ts", "assert:fetch-settles", f.replayToken);

    const fixed = tear(RETRYER, ["--runs", "200"]);
    expect(fixed.status).toBe("pass");
    expect(fixed.failure).toBeNull();
  }, 120_000);

  test("stale-gc is found on the virtual clock, shrinks, replays in milliseconds and the fixed cache passes", () => {
    const found = tear(GC, ["--seed", "9", "--runs", "200", "--plant-bug"]);
    expect(found.status).toBe("fail");
    const f = found.failure!;
    expect(f.kind.kind).toBe("assert");
    expect(f.kind.name).toBe("observers-agree");
    expect(f.origin?.operator).toBe("assert:observers-agree");
    expect(f.steps.slice(0, 3).map((s) => s.step)).toEqual([
      { cache: { op: "Unsubscribe" } },
      { cache: { op: "Fetch" } },
      { cache: { op: "Subscribe" } },
    ]);
    expect(f.steps.at(-1)!.step).toEqual({ env: { kind: "advance", by: { ms: 300_000 } } });

    replay(GC, "query-gc-ts", "assert:observers-agree", f.replayToken);
    const again = tear(GC, ["--test", "query-gc-ts", "--plant-bug", "--replay", f.replayToken]);
    expect(again.failure!.elapsedMs!).toBeLessThan(2_000);

    const fixed = tear(GC, ["--seed", "9", "--runs", "200"]);
    expect(fixed.status).toBe("pass");
    expect(fixed.failure).toBeNull();
  }, 120_000);
});

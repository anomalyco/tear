/**
 * The example's own tests: the store with a scheduler directly, the declared host and test, the
 * oracle's act, reply and check, and then the real `tear test` (`TEAR_BIN`, else a build in the
 * repository's target, else `tear` on PATH): the planted bug found, shrunk and replayed, and the
 * fixed store passing.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { TaskHostScheduler } from "@anomaly/tear/host";
import { TestFailure, isLocalHost, type Choice, type HostCtx, type Sent, type World } from "@anomaly/tear/mbt";
import replica, { BUG, storeHost, type Act, type Hosts, type Ref, type Reply } from "../replica.tear.ts";
import { ReplicatedStore, type Entry } from "../src/replica-store.ts";

const ROOT = join(import.meta.dir, "..");
const entryOf = (version: number): Entry => ({ key: "value", value: `value-${version}`, version });

/** Holds the link, writes twice, releases, and lets the scheduler deliver both pushes. */
async function delayedPair(bug: string | undefined, seed: bigint) {
  const sched = new TaskHostScheduler();
  const store = new ReplicatedStore({ bug, sched });
  sched.begin({ strategy: "random", seed });
  store.hold();
  await sched.run(() => {
    store.write();
    store.write();
  });
  store.release();
  await sched.settle();
  return store.read();
}

function context(bug?: string): HostCtx {
  return {
    seed: 0n,
    ...(bug === undefined ? {} : { bug }),
    services: {},
    dataDir: ROOT,
  };
}

const noEnv = { hold() {}, release() {}, advance() {}, cut() {}, restart() {}, evict() {} };

/** The read-only state a check sees. */
type CheckWorld = Parameters<NonNullable<typeof replica.check>>[0];

/** The operation each offered choice performs. */
const ops = (choices: Choice<Act>[]): string[] => choices.map((c) => ("action" in c ? c.action.op : c.name));

/** A send as a reply hook receives it. */
const sent = (action: Act, step = 1): Sent<Act> => ({ id: "store#1", step, host: "store", action });

/** The failure an assertion throws, by name. */
function failureName(run: () => void | Promise<void>): string | undefined {
  try {
    const out = run();
    if (out instanceof Promise) throw new Error("failureName needs a synchronous assertion");
    return undefined;
  } catch (err) {
    return (err as { failure?: { name?: string } }).failure?.name;
  }
}

describe("ReplicatedStore", () => {
  test("without a delayed link, a replica read sees the latest write", async () => {
    for (const bug of [undefined, BUG]) {
      const store = new ReplicatedStore({ bug });
      await store.sched.run(() => {
        store.write();
        store.write();
      });
      await store.sched.settle();
      expect(store.read()).toEqual(entryOf(2));
    }
  });

  test("the version check keeps the replica at the newest push in every order", async () => {
    for (let seed = 0n; seed < 32n; seed++) {
      expect(await delayedPair(undefined, seed)).toEqual(entryOf(2));
    }
  });

  test("without the check, an earlier push can land last and leave the replica stale", async () => {
    const stale: bigint[] = [];
    for (let seed = 0n; seed < 32n; seed++) {
      const entry = await delayedPair(BUG, seed);
      if (entry.version === 1) stale.push(seed);
    }
    // The planted-failure check: if the version check were still there, this list would be empty.
    expect(stale.length).toBeGreaterThan(0);
    expect(stale[0]).toBe(2n);
  });
});

describe("the test declaration", () => {
  test("composes the store as a local host and names the planted bug and the budget", () => {
    expect(replica.kind).toBe("tear-test");
    expect(replica.id).toBe("replica-push-ts");
    expect(replica.bug).toBe(BUG);
    expect(replica.maxSteps).toBe(8);
    expect(Object.keys(replica.hosts)).toEqual(["store"]);
    expect(replica.hosts.store).toBe(storeHost);
    expect(isLocalHost(replica.hosts.store)).toBe(true);
    expect(replica.state!()).toEqual({ applied: 0, primary: 0 });
  });
});

describe("the store host", () => {
  test("holds the link, queues a write's push and observes the replica", async () => {
    const ctx = context();
    const store = await storeHost.open(ctx);
    try {
      expect(await storeHost.act(store, { op: "hold" }, ctx)).toEqual({ held: true });
      expect(await storeHost.act(store, { op: "write" }, ctx)).toEqual(entryOf(1));
      expect(await storeHost.act(store, { op: "read" }, ctx)).toEqual(entryOf(0));
      await store.sched.settle();
      expect(await storeHost.observe!(store, ctx)).toEqual(entryOf(0));

      expect(await storeHost.act(store, { op: "release" }, ctx)).toEqual({ held: false });
      await store.sched.settle();
      expect(await storeHost.observe!(store, ctx)).toEqual(entryOf(1));
    } finally {
      store.sched.teardown();
    }
  });
});

/** A test's world, as tear builds it: the store's app, its snapshot at quiet and the send handle. */
function worldFor(store: ReplicatedStore, state: Ref = { applied: 0, primary: 0 }) {
  const sends: Sent<Act>[] = [];
  let step = 0;
  let snapshot: Entry = store.read();
  const world: World<Ref, Hosts> = {
    state,
    get step() {
      return step;
    },
    seed: 1n,
    nowNs: 0n,
    get snapshots() {
      return { store: snapshot };
    },
    apps: { store },
    calls: [],
    events: [],
    hosts: {
      store: {
        send(action: Act): Sent<Act> {
          const one = { id: `store#${sends.length + 1}`, step, host: "store", action };
          sends.push(one);
          return one;
        },
      },
    },
    services: {},
    env: noEnv,
    emit() {},
  };
  return { world, sends };
}

describe("the choices read the store", () => {
  test("write and read, plus hold when live and release when held", () => {
    const store = new ReplicatedStore();
    expect(ops(replica.choices(worldFor(store).world))).toEqual(["write", "read", "hold"]);
    store.hold();
    expect(ops(replica.choices(worldFor(store).world))).toEqual(["write", "read", "release"]);
  });
});

describe("the oracle", () => {
  test("act sends the action and moves the version it expects", async () => {
    const live = worldFor(new ReplicatedStore());
    await replica.act!(live.world, { op: "write" });
    expect(live.sends.map((s) => s.action)).toEqual([{ op: "write" }]);
    expect(live.world.state).toEqual({ applied: 1, primary: 1 });

    const heldStore = new ReplicatedStore();
    heldStore.hold();
    const held = worldFor(heldStore);
    await replica.act!(held.world, { op: "write" });
    expect(held.world.state).toEqual({ applied: 0, primary: 1 });

    const releasingStore = new ReplicatedStore();
    releasingStore.hold();
    releasingStore.write();
    releasingStore.write();
    const releasing = worldFor(releasingStore, { applied: 0, primary: 2 });
    await replica.act!(releasing.world, { op: "release" });
    expect(releasing.world.state).toEqual({ applied: 2, primary: 2 });
    releasingStore.sched.teardown();
  });

  test("reply asserts the entry the host answered, or whether the link is held", () => {
    const w = worldFor(new ReplicatedStore()).world;
    expect(failureName(() => replica.reply!(w, sent({ op: "write" }), entryOf(1)))).toBe("write");
    expect(failureName(() => replica.reply!(w, sent({ op: "read" }), entryOf(1)))).toBe("read");
    expect(failureName(() => replica.reply!(w, sent({ op: "hold" }), { held: false }))).toBe("hold");
    expect(failureName(() => replica.reply!(w, sent({ op: "release" }), { held: true }))).toBe("release");
  });

  test("check catches a replica left behind by an out-of-order delivery", async () => {
    const store = new ReplicatedStore({ bug: BUG });
    store.hold();
    store.write();
    store.write();
    store.release();
    // One deviation: the newer push runs first, then the older one is applied last.
    store.sched.begin({ replay: [{ at: 0, pick: 1 }] });
    await store.sched.settle();
    const world = worldFor(store, { applied: 2, primary: 2 }).world;
    expect(failureName(() => replica.check!(world as unknown as CheckWorld))).toBe("replica");
  });
});

const ROLE = join(ROOT, "..", "..");

/** Whether `bin` is a tear that runs single-host test files. */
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
  const candidates = ["target/release", "target/debug"].map((dir) => join(ROLE, dir, "tear")).filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(usable) ?? null;
}

const TEAR = findTear();

interface Failure {
  kind: { kind: string; name?: string; phase?: string };
  origin?: { operator: string };
  replayToken: string;
  unshrunkSteps?: number;
  shrinkTrials?: number;
  steps: { step: { op?: string } }[];
}

interface Report {
  status: string;
  failure?: Failure | null;
  reproducedFailure?: boolean;
  identical?: boolean | null;
}

function tear(args: string[]): Report {
  const r = Bun.spawnSync([TEAR!, "test", ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = r.stdout.toString();
  try {
    return JSON.parse(text) as Report;
  } catch {
    throw new Error(`tear test ${args.join(" ")} printed no report:\n${text}\n${r.stderr.toString()}`);
  }
}

const steps = (f: Failure): string[] => f.steps.map((s) => s.step.op ?? "");

describe.skipIf(TEAR === null)("replica-push-ts under the real tear test", () => {
  test(
    "the planted bug is found, shrunk to hold, write, write, release and replayed; the fixed store passes",
    () => {
      const found = tear(["replica.tear.ts", "--seed", "1", "--runs", "300", "--schedule", "random", "--plant-bug"]);
      expect(found.status).toBe("fail");
      const f = found.failure!;
      expect(f.kind.kind).toBe("assert");
      expect(f.kind.name).toBe("replica");
      expect(f.origin?.operator).toBe("assert:replica@/value");
      expect(f.unshrunkSteps!).toBeGreaterThan(4);
      expect(f.shrinkTrials!).toBeGreaterThan(0);
      expect(steps(f)).toEqual(["hold", "write", "write", "release"]);

      const again = tear(["replica.tear.ts", "--test", "replica-push-ts", "--plant-bug", "--replay", f.replayToken]);
      expect(again.status).toBe("fail");
      expect(again.reproducedFailure).toBe(true);
      expect(again.failure?.origin?.operator).toBe(f.origin?.operator);
      expect(steps(again.failure!)).toEqual(steps(f));

      const twice = tear(["replica.tear.ts", "--test", "replica-push-ts", "--plant-bug", "--replay", f.replayToken, "--twice"]);
      expect(twice.status).toBe("fail");
      expect(twice.reproducedFailure).toBe(true);
      expect(twice.identical).toBe(true);

      const fixed = tear(["replica.tear.ts", "--seed", "1", "--runs", "300", "--schedule", "random"]);
      expect(fixed.status).toBe("pass");
      expect(fixed.failure).toBeNull();
    },
    180_000,
  );
});

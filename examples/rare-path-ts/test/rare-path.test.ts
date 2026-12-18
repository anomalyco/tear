/**
 * The example's own tests: the test declaration, its choices reading the real store through its
 * host, its act, reply and check, and the bug the oracle catches. Then the real `tear test`
 * (`TEAR_BIN`, else a build in the repository's target, else `tear` on PATH): the planted bug
 * found, shrunk and replayed, the fixed store passing, and the triaged variant masking the bug.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { TestFailure, type CheckWorld, type Choice, type HostCtx, type Sent, type Test } from "@anomaly/tear/mbt";
import rarePath, { BUG, type Act, type Hosts, type Ref, uploadChoices, uploadHost } from "../rare-path.tear.ts";
import triaged from "../rare-path-triaged.tear.ts";
import type { Status } from "../src/upload-store.ts";

const ROOT = join(import.meta.dir, "..");

function context(bug?: string): HostCtx {
  return {
    seed: 0n,
    ...(bug === undefined ? {} : { bug }),
    services: {},
    dataDir: "",
  };
}

/** Exact actions by their op, generated choices by their name. */
const labels = (choices: Choice<Act>[]): string[] =>
  choices.map((c) => ("action" in c ? c.action.op : c.name));

/** The six actions that reach the planted bug. */
const WITNESS: Act[] = [
  { op: "Begin" },
  { op: "Chunk", bytes: "a" },
  { op: "Commit" },
  { op: "Begin" },
  { op: "Chunk", bytes: "b" },
  { op: "Abort" },
];

/**
 * A test's world, as tear builds it: the host's app, its snapshot at quiet, the oracle's state and
 * the store's send handle. `step` is one tear step: the action, the host's reply, the snapshot,
 * the reply hook and the check.
 */
async function start(t: Test<Act, Ref, Hosts>, bug?: string) {
  const ctx = context(bug);
  const store = await uploadHost.open(ctx);
  const state: Ref = { committed: 0, chunks: 0 };
  const sent: Sent<Act>[] = [];
  let step = 0;
  let snapshots: { store: Status } = { store: await uploadHost.observe!(store, ctx) };

  const world: CheckWorld<Ref, Hosts> = {
    state,
    get step() {
      return step;
    },
    seed: 0n,
    ...(bug === undefined ? {} : { bug }),
    nowNs: 0n,
    get snapshots() {
      return snapshots;
    },
    apps: { store },
    calls: [],
    events: [],
    hosts: {
      store: {
        send(action: Act): Sent<Act> {
          const one = { id: `store#${sent.length + 1}`, step, host: "store", action };
          sent.push(one);
          return one;
        },
      },
    },
    services: {},
    env: { hold() {}, release() {}, advance() {}, cut() {}, restart() {}, evict() {} },
    emit() {},
    collect() {},
  };

  return {
    store,
    world,
    async step(a: Act): Promise<void> {
      step += 1;
      await t.act?.(world, a);
      const answered: { one: Sent<Act>; reply: Status }[] = [];
      for (const one of sent.splice(0)) {
        answered.push({ one, reply: await uploadHost.act(store, one.action, ctx) });
      }
      snapshots = { store: await uploadHost.observe!(store, ctx) };
      for (const { one, reply } of answered) await t.reply?.(world, one, reply);
      await t.check?.(world);
    },
  };
}

async function play(h: Awaited<ReturnType<typeof start>>, acts: Act[]): Promise<void> {
  for (const a of acts) await h.step(a);
}

describe("the test declaration", () => {
  test("composes the upload store as a host and names the planted bug and the step budget", () => {
    expect(rarePath.id).toBe("rare-path-ts");
    expect(rarePath.bug).toBe(BUG);
    expect(rarePath.maxSteps).toBe(24);
    expect(Object.keys(rarePath.hosts)).toEqual(["store"]);
    expect(rarePath.hosts.store).toBe(uploadHost);
    expect(triaged.id).toBe("rare-path-triaged-ts");
    expect(triaged.bug).toBe(BUG);
  });
});

describe("the choices read the real store", () => {
  test("begin while closed; chunk, commit and abort once it is open", async () => {
    const h = await start(rarePath);
    expect(labels(rarePath.choices(h.world))).toEqual(["Begin", "Status", "note"]);

    await h.step({ op: "Begin" });
    expect(labels(rarePath.choices(h.world))).toEqual(["chunk", "Abort", "Status", "note"]);

    await h.step({ op: "Chunk", bytes: "a" });
    expect(labels(rarePath.choices(h.world))).toEqual(["chunk", "Commit", "Abort", "Status", "note"]);

    await h.step({ op: "Chunk", bytes: "b" });
    await h.step({ op: "Chunk", bytes: "c" });
    await h.step({ op: "Chunk", bytes: "d" });
    expect(labels(rarePath.choices(h.world))).toEqual(["Commit", "Abort", "Status", "note"]);
  });

  test("the test's choices are the store's, through w.apps", async () => {
    const h = await start(rarePath);
    expect(labels(rarePath.choices(h.world))).toEqual(labels(uploadChoices(h.store)));
  });
});

describe("the oracle", () => {
  test("act moves the state and reply and check agree with the store", async () => {
    const h = await start(rarePath);
    await h.step({ op: "Begin" });
    await h.step({ op: "Chunk", bytes: "a" });
    await h.step({ op: "Commit" });
    expect(h.world.state).toEqual({ committed: 1, chunks: 0 });
    expect(h.world.snapshots.store).toEqual({ committed: 1, chunks: 0 });
    expect(h.store.status()).toEqual({ committed: 1, chunks: 0 });
  });

  test("the planted bug drops the commit on Abort and fails with its own reply diff", async () => {
    const h = await start(rarePath, BUG);
    const err = await play(h, WITNESS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TestFailure);
    const failure = (err as TestFailure).failure;
    expect(failure.name).toBe("reply");
    expect(failure.expected).toEqual({ committed: 1, chunks: 0 });
    expect(failure.observed).toEqual({ committed: 0, chunks: 0 });
  });

  test("the fixed store keeps the commit when the upload is aborted", async () => {
    const h = await start(rarePath);
    await play(h, WITNESS);
    expect(h.store.status()).toEqual({ committed: 1, chunks: 0 });
    expect(h.world.state).toEqual({ committed: 1, chunks: 0 });
  });

  test("the triaged test files the same abort as a known bug, and only that", async () => {
    const h = await start(triaged, BUG);
    const err = await play(h, WITNESS).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TestFailure);
    expect((err as TestFailure).failure.knownBug).toBe(true);
    expect((err as TestFailure).failure.name).toBe(BUG);
  });
});

/** Whether `bin` is a tear that runs single-host test files. */
function runsTests(bin: string): boolean {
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
    return runsTests(env) ? env : null;
  }
  const candidates = ["target/release", "target/debug"]
    .map((dir) => join(ROOT, "..", "..", dir, "tear"))
    .filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(runsTests) ?? null;
}

const TEAR = findTear();

interface Failure {
  kind: { kind: string; name?: string };
  origin: { operator: string };
  replayToken: string;
  steps: { step: { op?: string } }[];
}

interface Report {
  status: string;
  failure?: Failure | null;
  maskedBugs?: Record<string, number>;
}

function tear(args: string[]): Report {
  const r = Bun.spawnSync([TEAR!, "test", ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = r.stdout.toString();
  try {
    return JSON.parse(text) as Report;
  } catch {
    throw new Error(`tear ${args.join(" ")} printed no report:\n${text}\n${r.stderr.toString()}`);
  }
}

const steps = (r: Report): string[] => (r.failure?.steps ?? []).map((s) => s.step.op ?? "");

describe.skipIf(TEAR === null)("rare-path under the real tear test", () => {
  test(
    "the planted abort is found, shrunk to six steps and replayed; the fixed store passes",
    () => {
      const found = tear(["rare-path.tear.ts", "rare-path-ts", "--seed", "3", "--runs", "50", "--plant-bug"]);
      expect(found.status).toBe("fail");
      expect(found.failure!.origin.operator).toBe("assert:reply@/committed");
      expect(steps(found)).toEqual(["Begin", "Chunk", "Commit", "Begin", "Chunk", "Abort"]);

      const again = tear(["rare-path.tear.ts", "rare-path-ts", "--plant-bug", "--replay", found.failure!.replayToken]);
      expect(again.status).toBe("fail");
      expect(again.failure!.origin.operator).toBe(found.failure!.origin.operator);
      expect(steps(again)).toEqual(steps(found));

      const fixed = tear(["rare-path.tear.ts", "rare-path-ts", "--seed", "3", "--runs", "100"]);
      expect(fixed.status).toBe("pass");
    },
    300_000,
  );

  test(
    "the triaged variant masks the bug by default and fails as known-bug under --masks run",
    () => {
      const skipped = tear(["rare-path-triaged.tear.ts", "rare-path-triaged-ts", "--seed", "3", "--runs", "100", "--plant-bug"]);
      expect(skipped.status).toBe("pass");
      expect(skipped.maskedBugs?.[BUG] ?? 0).toBeGreaterThan(0);

      const run = tear(["rare-path-triaged.tear.ts", "rare-path-triaged-ts", "--seed", "3", "--runs", "100", "--plant-bug", "--masks", "run"]);
      expect(run.status).toBe("fail");
      expect(run.failure!.kind.kind).toBe("knownBug");
      expect(run.failure!.origin.operator).toBe(`known-bug:${BUG}`);
      expect(steps(run)).toEqual(["Begin", "Chunk", "Commit", "Begin", "Chunk", "Abort"]);
    },
    300_000,
  );
});

/**
 * The example's own tests: the test declaration, its choices reading the real ledger, its host,
 * reply oracle and checks, each planted bug caught in process, and then the real `tear test`
 * (`TEAR_BIN`, else a build in the repository's `target`, else `tear` on PATH): every planted
 * bug found, shrunk and replayed (twice, identically), and the fixed app passing.
 */
import { describe, expect, test as bunTest } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  TestFailure,
  isLocalHost,
  type Choice,
  type HostCtx,
  type Sent,
  type SystemEvent,
  type Test,
  type CheckWorld,
} from "@anomaly/tear/mbt";
import ledgerTest, { BUG, type Hosts, type Ref, expectedReply, ledgerHost } from "./ledger.tear.ts";
import { Ledger, type LedgerAction, type LedgerSnapshot } from "./ledger.ts";

const ROOT = import.meta.dir;

function context(bug?: string): HostCtx {
  return {
    seed: 0n,
    ...(bug === undefined ? {} : { bug }),
    services: {},
    dataDir: "",
  };
}

/** Exact actions by their tag, generated choices by their name. */
function labels(choices: Choice<LedgerAction>[]): string[] {
  return choices.map((c) => ("action" in c ? ("Deposit" in c.action ? "Deposit" : "Withdraw") : c.name));
}

const noEnv = { hold() {}, release() {}, advance() {}, cut() {}, restart() {}, evict() {} };

/**
 * A test's world, as tear builds it: the host's app, its snapshot at quiet, the oracle's state,
 * the step's events and the ledger's send handle. A step runs the test's act for each action,
 * then the host's acts (in one tick for a round), the snapshot, each reply and the check.
 */
async function start(t: Test<LedgerAction, Ref, Hosts>, bug?: string) {
  const ctx = context(bug);
  const app = await ledgerHost.open(ctx);
  const state: Ref = { balance: 0 };
  const events: SystemEvent[] = [];
  const sent: Sent<LedgerAction>[] = [];
  let step = 0;
  let snapshots: { ledger: LedgerSnapshot } = { ledger: await ledgerHost.observe!(app, ctx) };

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
    apps: { ledger: app },
    calls: [],
    get events() {
      return events;
    },
    hosts: {
      ledger: {
        send(action: LedgerAction): Sent<LedgerAction> {
          const one = { id: `ledger#${sent.length + 1}`, step, host: "ledger", action };
          sent.push(one);
          return one;
        },
      },
    },
    services: {},
    env: noEnv,
    emit(name, data) {
      events.push(data === undefined ? { node: "app", name, tNs: 0n } : { node: "app", name, tNs: 0n, data });
    },
    collect() {},
  };

  const run = async (actions: LedgerAction[]): Promise<void> => {
    step += 1;
    events.length = 0;
    for (const action of actions) await t.act?.(world, action);
    const answered = await Promise.all(
      sent.splice(0).map(async (one) => ({ one, reply: await ledgerHost.act(app, one.action, ctx) })),
    );
    snapshots = { ledger: await ledgerHost.observe!(app, ctx) };
    for (const { one, reply } of answered) await t.reply?.(world, one, reply);
    await t.check?.(world);
  };

  return {
    app,
    world,
    async step(action: LedgerAction): Promise<void> {
      await run([action]);
    },
    async round(...actions: LedgerAction[]): Promise<void> {
      await run(actions);
    },
    async play(actions: LedgerAction[]): Promise<void> {
      for (const action of actions) await run([action]);
    },
  };
}

/** The failure an async hook throws; the test fails if the hook passes. */
async function failureOf(run: () => Promise<void>): Promise<TestFailure> {
  try {
    await run();
  } catch (err) {
    if (err instanceof TestFailure) return err;
    throw err;
  }
  throw new Error("expected a TestFailure");
}

const deposit = (n: number): LedgerAction => ({ Deposit: { n } });
const withdraw = (n: number): LedgerAction => ({ Withdraw: { n } });

describe("the test declaration", () => {
  bunTest("composes the ledger as a local host, names its bug and its concurrency", () => {
    expect(ledgerTest.kind).toBe("tear-test");
    expect(ledgerTest.id).toBe("ledger-ts");
    expect(ledgerTest.bug).toBe(BUG);
    expect(ledgerTest.concurrency).toBe(2);
    expect(ledgerTest.maxSteps).toBe(10);
    expect(Object.keys(ledgerTest.hosts)).toEqual(["ledger"]);
    expect(isLocalHost(ledgerTest.hosts.ledger)).toBe(true);
    expect(ledgerTest.hosts.ledger).toBe(ledgerHost);
    expect(ledgerTest.state?.()).toEqual({ balance: 0 });
  });
});

describe("the choices read the real ledger", () => {
  bunTest("deposits always, and a whole-balance withdrawal once positive", async () => {
    const h = await start(ledgerTest);
    expect(labels(ledgerTest.choices(h.world))).toEqual(["deposit"]);

    await h.step(deposit(5));
    const choices = ledgerTest.choices(h.world);
    expect(labels(choices)).toEqual(["deposit", "Withdraw", "withdraw"]);
    const exact = choices.find((c) => "action" in c && "Withdraw" in c.action);
    expect(exact).toEqual({ weight: 2, action: withdraw(5) });
  });
});

describe("the host", () => {
  bunTest("answers and observes the real ledger", async () => {
    const app = new Ledger();
    const ctx = context();
    expect(await ledgerHost.act(app, deposit(5), ctx)).toEqual({ Ok: { balance: 5 } });
    expect(await ledgerHost.act(app, withdraw(5), ctx)).toEqual({ Ok: { balance: 0 } });
    expect(await ledgerHost.act(app, withdraw(1), ctx)).toEqual({ Insufficient: { balance: 0 } });
    expect(await ledgerHost.observe!(app, ctx)).toEqual({ balance: 0, auditTotal: 0 });
  });
});

describe("the oracle", () => {
  bunTest("reply asserts each withdrawal; check agrees at quiet", async () => {
    const h = await start(ledgerTest);
    await h.step(deposit(5));
    expect(h.world.events.map((event) => event.name)).toEqual(["deposited"]);
    await h.step(withdraw(5));
    expect(h.world.events.map((event) => event.name)).toEqual(["withdrew"]);
    await h.step(withdraw(1));
    expect(h.world.state).toEqual({ balance: 0 });
    expect(h.world.snapshots.ledger).toEqual({ balance: 0, auditTotal: 0 });
    expect(expectedReply(4, withdraw(5))).toEqual({ Insufficient: { balance: 4 } });
    expect(expectedReply(4, deposit(3))).toEqual({ Ok: { balance: 7 } });
    expect(h.world.events).toEqual([]);
  });

  bunTest("the withdraw bug refuses the exact balance and its reply mismatches", async () => {
    const h = await start(ledgerTest, "withdraw");
    await h.step(deposit(1));
    const err = await failureOf(() => h.step(withdraw(1)));
    expect(err.failure.name).toBe("reply");
    expect(err.failure.expected).toEqual({ Ok: { balance: 0 } });
    expect(err.failure.observed).toEqual({ Insufficient: { balance: 1 } });
  });

  bunTest("the race bug loses a concurrent deposit, and the check catches the balance", async () => {
    const h = await start(ledgerTest, "race");
    const err = await failureOf(() => h.round(deposit(1), deposit(2)));
    expect(err.failure.name).toBe("balance-agrees");
    expect(err.failure.expected).toBe(3);
    expect(err.failure.observed).toBe(2);
    expect(h.world.state).toEqual({ balance: 3 });
    expect(h.world.snapshots.ledger).toEqual({ balance: 2, auditTotal: 3 });
  });

  bunTest("the audit bug drops a large withdrawal from the audit log", async () => {
    const h = await start(ledgerTest, "audit");
    const err = await failureOf(() => h.play([deposit(41), withdraw(41)]));
    expect(err.failure.name).toBe("audit-agrees");
    expect(err.failure.observed).toBe(41);
    expect(err.failure.expected).toBe(0);
  });

  bunTest("the event bug emits overdrawn when the balance reaches zero", async () => {
    const h = await start(ledgerTest, "event");
    const err = await failureOf(() => h.play([deposit(1), withdraw(1)]));
    expect(err.failure.name).toBe("no-overdrawn");
    expect(h.world.events.map((event) => event.name)).toContain("overdrawn");
  });

  bunTest("the app rejects actions outside the ledger's protocol", () => {
    const app = new Ledger();
    for (const bad of [{ Deposit: { n: 0 } }, { Withdraw: { n: 51 } }, { Bogus: {} }]) {
      expect(() => app.apply(bad)).toThrow("invalid action");
    }
  });
});

/** Whether `bin` is a tear that runs single-host tests. */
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
  const repo = join(ROOT, "..", "..", "..", "..");
  const candidates = ["target/release", "target/debug"]
    .map((dir) => join(repo, dir, "tear"))
    .filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(runsTests) ?? null;
}

const TEAR = findTear();

type RecordedAction = Record<string, unknown>;
interface StepRecord {
  step: RecordedAction & { round?: RecordedAction[] };
}

/** An action's ledger tag: Deposit, Withdraw, or the action's one key. */
function actionTag(action: RecordedAction): string {
  return Object.keys(action)[0] ?? "?";
}

/** Every action tag in a recorded step. */
function stepTags(step: StepRecord["step"]): string[] {
  return step.round === undefined ? [actionTag(step)] : step.round.map(actionTag);
}
interface Failure {
  kind: { kind: string; name?: string };
  origin: { operator: string };
  replayToken: string;
  unshrunkSteps?: number;
  steps: StepRecord[];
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

/** Runs the replay command tear printed, then the same replay twice, which must be identical. */
function replay(bug: string, operator: string, token: string): void {
  const printed = tear(["ledger.tear.ts", "--test", "ledger-ts", "--bug-name", bug, "--replay", token]);
  expect(printed.status).toBe("fail");
  expect(printed.reproducedFailure).toBe(true);
  expect(printed.failure!.origin.operator.startsWith(operator)).toBe(true);

  const twice = tear(["ledger.tear.ts", "--test", "ledger-ts", "--bug-name", bug, "--replay", token, "--twice"]);
  expect(twice.status).toBe("fail");
  expect(twice.identical).toBe(true);
}

interface BugCase {
  bug: string;
  operator: string;
  /** Every action tag in the shrunk steps, in order. */
  tags: string[];
  /** The first failing trial is longer than the shrunk one. */
  shrinks: boolean;
}

const BUGS: BugCase[] = [
  { bug: "withdraw", operator: "assert:reply", tags: ["Deposit", "Withdraw"], shrinks: false },
  { bug: "race", operator: "assert:balance-agrees", tags: ["Deposit", "Deposit"], shrinks: true },
  { bug: "audit", operator: "assert:audit-agrees", tags: ["Deposit", "Withdraw"], shrinks: true },
  { bug: "event", operator: "assert:no-overdrawn", tags: ["Deposit", "Withdraw"], shrinks: false },
];

describe.skipIf(TEAR === null)("ledger under the real tear test", () => {
  for (const { bug, operator, tags, shrinks } of BUGS) {
    bunTest(
      `the ${bug} bug is found, shrunk, and its printed replay reproduces`,
      () => {
        const found = tear(["ledger.tear.ts", "--test", "ledger-ts", "--bug-name", bug, "--runs", "100"]);
        expect(found.status).toBe("fail");
        expect(found.failure!.origin.operator.startsWith(operator)).toBe(true);
        const actions = found.failure!.steps.flatMap((s) => stepTags(s.step));
        expect(actions).toEqual(tags);
        if (shrinks) expect(found.failure!.unshrunkSteps!).toBeGreaterThan(found.failure!.steps.length);

        replay(bug, operator, found.failure!.replayToken);
      },
      300_000,
    );
  }

  bunTest(
    "the fixed app passes",
    () => {
      const fixed = tear(["ledger.tear.ts", "--test", "ledger-ts", "--runs", "100"]);
      expect(fixed.status).toBe("pass");
      expect(fixed.failure).toBeNull();
    },
    300_000,
  );
});

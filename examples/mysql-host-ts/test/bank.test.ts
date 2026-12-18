/**
 * The example's own tests: the declaration and its hooks without a database, then the real
 * \`tear test\` against tear's owned MySQL when TEAR_MYSQLD is set (the same binary the host reads).
 * With the bug off, a scheduled run must never overdraw; with it on, the plain SELECT lets two
 * concurrent withdrawals both spend, and the failure shrinks to that one round and replays twice.
 */
import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isLocalHost, type CheckWorld, type Sent } from "@anomaly/tear/mbt";
import bankTest from "../bank.tear.ts";

const ROOT = join(import.meta.dir, "..");
const FILE = "bank.tear.ts";
const MYSQLD = process.env["TEAR_MYSQLD"];

type BankWorld = Parameters<typeof bankTest.choices>[0];
type State = BankWorld["state"];
type BankCheckWorld = CheckWorld<State, typeof bankTest.hosts>;

/** A send as a reply hook receives it. */
const sent = <A>(action: A): Sent<A> => ({ id: "bank#1", step: 1, host: "bank", action });

const noEnv = { hold() {}, release() {}, advance() {}, cut() {}, restart() {}, evict() {} };

/** The world the check and reply hooks see: the balance Alice holds, and the test's oracle. */
const world = (state: State, balance: number): BankCheckWorld => ({
  state,
  step: 1,
  seed: 1n,
  nowNs: 0n,
  snapshots: { bank: balance },
  apps: {} as BankCheckWorld["apps"],
  calls: [],
  events: [],
  hosts: { bank: { send: (action) => sent(action) } },
  services: {},
  env: noEnv,
  emit() {},
  collect() {},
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

describe("the declared test", () => {
  test("bank.tear.ts drives one proxied bank with two concurrent withdrawals a step", () => {
    expect(bankTest.kind).toBe("tear-test");
    expect(bankTest.id).toBe("bank-mysql-host");
    expect(bankTest.bug).toBe("double-spend");
    expect(bankTest.maxSteps).toBe(4);
    expect(bankTest.concurrency).toBe(2);
    expect(bankTest.state!()).toEqual({ withdrawn: 0 });
    expect(Object.keys(bankTest.hosts)).toEqual(["bank"]);
    expect(isLocalHost(bankTest.hosts.bank)).toBe(true);
  });

  test("a step may withdraw 60, 30 or 80 from alice", () => {
    const amounts = bankTest.choices(world({ withdrawn: 0 }, 100)).map((c) =>
      "action" in c ? c.action.bank.amount : Number.NaN,
    );
    expect(amounts).toEqual([60, 30, 80]);
  });
});

describe("the test's reply hook", () => {
  test("only a withdrawal that went through counts as spent", () => {
    const w = world({ withdrawn: 0 }, 100);
    bankTest.reply!(w, sent({ op: "withdraw", amount: 60 }), { ok: true });
    expect(w.state.withdrawn).toBe(60);
    bankTest.reply!(w, sent({ op: "withdraw", amount: 80 }), { ok: false, balance: 40 });
    expect(w.state.withdrawn).toBe(60);
  });
});

describe("the test's check compares the balance with the oracle", () => {
  test("an honest balance passes both assertions", () => {
    expect(failureName(() => bankTest.check!(world({ withdrawn: 60 }, 40)))).toBeUndefined();
    expect(failureName(() => bankTest.check!(world({ withdrawn: 0 }, 100)))).toBeUndefined();
  });

  test("two withdrawals spending the same balance fail as no-overdraft", () => {
    // The balance still equals 100 minus both withdrawals; only the invariant catches it.
    expect(failureName(() => bankTest.check!(world({ withdrawn: 120 }, -20)))).toBe("no-overdraft");
  });
});

/** Whether \`bin\` is a tear that runs single-host tests. */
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
    if (!existsSync(env)) throw new Error("TEAR_BIN is " + env + ", which doesn't exist");
    return usable(env) ? env : null;
  }
  const candidates = ["target/release", "target/debug"]
    .map((dir) => join(ROOT, "..", "..", dir, "tear"))
    .filter((p) => existsSync(p));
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
  steps: Array<{ step: unknown }>;
}
interface Report {
  status: string;
  passed?: number;
  failure?: Failure | null;
  reproducedFailure?: boolean;
  identical?: boolean | null;
}

function tear(args: string[]): Report {
  const r = Bun.spawnSync([TEAR!, "test", FILE, ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = r.stdout.toString();
  try {
    return JSON.parse(text) as Report;
  } catch {
    throw new Error("tear test " + FILE + " " + args.join(" ") + " printed no report:\n" + text + "\n" + r.stderr.toString());
  }
}

describe.skipIf(TEAR === null || MYSQLD === undefined)("bank.tear.ts under the real tear test", () => {
  test("the double spend needs a schedule, shrinks to one round, and replays twice", () => {
    const plain = tear(["--plant-bug", "--runs", "50"]);
    expect(plain.status).toBe("pass");
    expect(plain.passed).toBe(50);

    const found = tear(["--plant-bug", "--schedule", "random", "--runs", "100"]);
    expect(found.status).toBe("fail");
    const failure = found.failure!;
    expect(failure.kind.kind).toBe("assert");
    expect(failure.kind.name).toBe("no-overdraft");
    expect(failure.kind.phase).toBe("check");
    expect(failure.origin?.operator).toBe("assert:no-overdraft");
    expect(failure.unshrunkSteps).toBeGreaterThan(1);
    expect(failure.steps).toHaveLength(1);

    const round = (failure.steps[0]!.step as { round: Array<{ bank: { op: string; amount: number } }> }).round;
    expect(round).toHaveLength(2);
    expect(round.every((action) => action.bank.op === "withdraw")).toBe(true);
    // Both reads saw 100, so both withdrawals go through: together they spend more than 100.
    expect(round.reduce((sum, action) => sum + action.bank.amount, 0)).toBeGreaterThan(100);

    const replayed = tear(["--plant-bug", "--replay", failure.replayToken]);
    expect(replayed.status).toBe("fail");
    expect(replayed.reproducedFailure).toBe(true);
    expect(replayed.failure?.origin?.operator).toBe("assert:no-overdraft");

    const twice = tear(["--plant-bug", "--replay", failure.replayToken, "--twice"]);
    expect(twice.status).toBe("fail");
    expect(twice.identical).toBe(true);
  }, 300_000);

  test("pct also explores the statements into the double spend", () => {
    const found = tear(["--plant-bug", "--schedule", "pct", "--runs", "100"]);
    expect(found.status).toBe("fail");
    expect(found.failure?.origin?.operator).toBe("assert:no-overdraft");
  }, 300_000);

  test("with SELECT ... FOR UPDATE a scheduled run never overdraws", () => {
    const fixed = tear(["--fixed", "--schedule", "random", "--runs", "100"]);
    expect(fixed.status).toBe("pass");
    expect(fixed.failure).toBeNull();
  }, 300_000);
});

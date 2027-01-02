import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { isLocalHost, type Sent } from "@anomaly/tear/mbt";
import bankTest from "../bank.tear.ts";

const ROOT = join(import.meta.dir, "..");
const FILE = "bank.tear.ts";
const POSTGRES = process.env["TEAR_POSTGRES"];

type BankWorld = Parameters<NonNullable<typeof bankTest.check>>[0];
type State = BankWorld["state"];

const sent = <A>(action: A): Sent<A> => ({ id: "bank#1", step: 1, host: "bank", action });
const noEnv = { hold() {}, release() {}, advance() {}, cut() {}, restart() {}, evict() {} };

const world = (state: State, balance: number): BankWorld => ({
  state,
  step: 1,
  seed: 1n,
  nowNs: 0n,
  snapshots: { bank: balance },
  apps: {} as BankWorld["apps"],
  calls: [],
  events: [],
  hosts: { bank: { send: (action) => sent(action) } },
  services: {},
  env: noEnv,
  emit() {},
  collect() {},
});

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
    expect(bankTest.id).toBe("bank-postgres-host");
    expect(bankTest.bug).toBe("double-spend");
    expect(bankTest.maxSteps).toBe(4);
    expect(bankTest.concurrency).toBe(2);
    expect(bankTest.state!()).toEqual({ withdrawn: 0 });
    expect(Object.keys(bankTest.hosts)).toEqual(["bank"]);
    expect(isLocalHost(bankTest.hosts.bank)).toBe(true);
  });

  test("a step may withdraw 60, 30 or 80 from alice", () => {
    const amounts = bankTest.choices(world({ withdrawn: 0 }, 100)).map((candidate) =>
      "action" in candidate ? candidate.action.bank.amount : Number.NaN,
    );
    expect(amounts).toEqual([60, 30, 80]);
  });
});

describe("the test's reply hook", () => {
  test("only a withdrawal that went through counts as spent", () => {
    const current = world({ withdrawn: 0 }, 100);
    bankTest.reply!(current, sent({ op: "withdraw", amount: 60 }), { ok: true });
    expect(current.state.withdrawn).toBe(60);
    bankTest.reply!(current, sent({ op: "withdraw", amount: 80 }), { ok: false, balance: 40 });
    expect(current.state.withdrawn).toBe(60);
  });
});

describe("the test's check compares the balance with the oracle", () => {
  test("an honest balance passes both assertions", () => {
    expect(failureName(() => bankTest.check!(world({ withdrawn: 60 }, 40)))).toBeUndefined();
    expect(failureName(() => bankTest.check!(world({ withdrawn: 0 }, 100)))).toBeUndefined();
  });

  test("two withdrawals spending the same balance fail as no-overdraft", () => {
    expect(failureName(() => bankTest.check!(world({ withdrawn: 120 }, -20)))).toBe("no-overdraft");
  });
});

function usable(bin: string): boolean {
  try {
    const result = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return result.exitCode === 0 && result.stdout.toString().includes("*.tear.ts");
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
    .filter((path) => existsSync(path));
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
  const result = Bun.spawnSync([TEAR!, "test", FILE, ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const output = result.stdout.toString();
  try {
    return JSON.parse(output) as Report;
  } catch {
    throw new Error("tear test " + FILE + " " + args.join(" ") + " printed no report:\n" + output + "\n" + result.stderr.toString());
  }
}

describe.skipIf(TEAR === null || POSTGRES === undefined)(`bank.tear.ts under the real tear test${POSTGRES === undefined ? " (skipped: TEAR_POSTGRES is not set)" : ""}`, () => {
  test("the double spend needs a schedule, shrinks to one round, and replays twice", () => {
    const found = tear(["--plant-bug", "--schedule", "random", "--runs", "100"]);
    expect(found.status).toBe("fail");
    expect(found.passed).toBeGreaterThanOrEqual(0);
    expect(found.passed).toBeLessThan(100);
    const failure = found.failure!;
    expect(failure.kind.kind).toBe("assert");
    expect(failure.kind.name).toBe("no-overdraft");
    expect(failure.kind.phase).toBe("check");
    expect(failure.origin?.operator).toBe("assert:no-overdraft");
    expect(failure.steps).toHaveLength(1);
    const round = (failure.steps[0]!.step as { round: Array<{ bank: { amount: number } }> }).round;
    expect(round).toHaveLength(2);
    expect(round.reduce((sum, action) => sum + action.bank.amount, 0)).toBeGreaterThan(100);
    const twice = tear(["--plant-bug", "--replay", failure.replayToken, "--twice"]);
    expect(twice.status).toBe("fail");
    expect(twice.reproducedFailure).toBe(true);
    expect(twice.identical).toBe(true);
  }, 300_000);

  test("pct finds the double spend", () => {
    const found = tear(["--plant-bug", "--schedule", "pct", "--runs", "100"]);
    expect(found.status).toBe("fail");
    expect(found.failure?.origin?.operator).toBe("assert:no-overdraft");
  }, 300_000);

  for (const schedule of ["random", "pct"]) {
    test(`the fixed bank passes the ${schedule} schedule`, () => {
      const fixed = tear(["--fixed", "--schedule", schedule, "--runs", "100"]);
      expect(fixed.status).toBe("pass");
      expect(fixed.passed).toBe(100);
      expect(fixed.failure).toBeNull();
    }, 300_000);
  }
});

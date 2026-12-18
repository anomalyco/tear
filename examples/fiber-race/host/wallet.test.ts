/**
 * The wallet's own interleaving tests: the scheduler's default order and each planted race at its
 * deviations, then the declared test: its local host, its choices reading the live wallet, and its
 * act, reply and check over the same steps tear takes.
 */
import { describe, expect, test } from "bun:test";
import { TestFailure, isLocalHost, type CheckWorld, type Choice, type HostCtx, type Sent, type Test } from "@anomaly/tear/mbt";
import type { ReplayDecision, Schedule } from "@anomaly/tear/host";
import { EffectHostScheduler } from "@anomaly/tear/host/effect";
import { walletHost, type WalletSnapshot } from "./wallet-host.ts";
import { type Bugs, NO_BUGS, Wallet, type WalletAction, type WalletObs } from "./wallet.ts";
import wallet, { type Hosts, type Ref } from "./wallet.tear.ts";

const BOTH: Bugs = { lostUpdate: true, doubleHold: true };

/** A scheduler-level step over setup actions, then one action with a schedule of its own. */
async function step(bugs: Bugs, setup: WalletAction[], action: WalletAction, schedule: Schedule) {
  const sched = new EffectHostScheduler();
  const wallet = new Wallet(bugs);
  for (const a of setup) {
    sched.begin({ replay: [] });
    await sched.run(wallet.run(a));
    await sched.settle();
  }
  sched.begin(schedule);
  const obs = await sched.run(wallet.run(action));
  await sched.settle();
  const log = sched.log();
  sched.teardown();
  return { obs, log };
}

const at = (...points: number[]): Schedule => ({
  replay: points.map((p): ReplayDecision => ({ at: p, pick: 1 })),
});

describe("lost update", () => {
  const setup: WalletAction[] = [{ Deposit: { amount: 10 } }];
  const purchase: WalletAction = { Purchase: { price: 3 } };

  test("the default order charges and credits", async () => {
    const { obs, log } = await step(BOTH, setup, purchase, at());
    expect(obs.balance).toBe(8);
    expect(Object.values(log.labels ?? {}).sort()).toEqual(["cashback", "charge"]);
  });

  test("one deviation loses an update; the fixed wallet keeps it", async () => {
    expect((await step(BOTH, setup, purchase, at(0))).obs.balance).not.toBe(8);
    expect((await step(NO_BUGS, setup, purchase, at(0))).obs.balance).toBe(8);
  });
});

describe("double hold", () => {
  const setup: WalletAction[] = [{ Deposit: { amount: 10 } }];
  const withdraw: WalletAction = { Withdraw: { amount: 8 } };

  test("no single deviation freezes the account", async () => {
    const { log } = await step(BOTH, setup, withdraw, at());
    expect(log.decisions.length).toBe(7);
    for (let i = 0; i < 12; i++) expect((await step(BOTH, setup, withdraw, at(i))).obs.frozen).toBe(false);
  });

  test("exactly one pair of deviations does, and the fixed wallet never freezes", async () => {
    const found: string[] = [];
    for (let i = 0; i < 12; i++) {
      for (let j = i + 1; j < 14; j++) {
        if ((await step(BOTH, setup, withdraw, at(i, j))).obs.frozen) found.push(`${i},${j}`);
        expect((await step(NO_BUGS, setup, withdraw, at(i, j))).obs.frozen).toBe(false);
      }
    }
    expect(found).toEqual(["6,8"]);
  });
});

function context(bug?: string): HostCtx {
  return {
    seed: 0n,
    ...(bug === undefined ? {} : { bug }),
    services: {},
    dataDir: "",
  };
}

/** Exact actions by their key, generated choices by their name. */
const labels = (choices: Choice<WalletAction>[]): string[] =>
  choices.map((c) => ("action" in c ? Object.keys(c.action)[0]! : c.name));

/**
 * A test's world, as tear builds it: the host's app, its snapshot at quiet, the oracle's state and
 * the wallet's send handle. `step` is one tear step: the action's schedule, the host's reply, the
 * snapshot, the reply hook and the check.
 */
async function start(t: Test<WalletAction, Ref, Hosts>, bug?: string) {
  const ctx = context(bug);
  const app = await walletHost.open(ctx);
  const state: Ref = { balance: 0, deposited: 0 };
  const sent: Sent<WalletAction>[] = [];
  let step = 0;
  let snapshots: { wallet: WalletSnapshot } = { wallet: await walletHost.observe!(app, ctx) };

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
    apps: { wallet: app },
    calls: [],
    events: [],
    hosts: {
      wallet: {
        send(action: WalletAction): Sent<WalletAction> {
          const one = { id: `wallet#${sent.length + 1}`, step, host: "wallet", action };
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

  await t.check?.(world);

  return {
    app,
    world,
    async step(a: WalletAction, schedule?: Schedule): Promise<void> {
      step += 1;
      app.sched?.begin(schedule);
      await t.act?.(world, a);
      const answered: { one: Sent<WalletAction>; reply: WalletObs }[] = [];
      for (const one of sent.splice(0)) {
        answered.push({ one, reply: await walletHost.act(app, one.action, ctx) });
      }
      await app.sched?.settle();
      snapshots = { wallet: await walletHost.observe!(app, ctx) };
      for (const { one, reply } of answered) await t.reply?.(world, one, reply);
      await t.check?.(world);
    },
    async close(): Promise<void> {
      app.sched?.teardown();
      await walletHost.close?.(app, ctx);
    },
  };
}

describe("the test declaration", () => {
  test("composes the wallet as one local host, with both planted races and six steps", () => {
    expect(wallet.kind).toBe("tear-test");
    expect(wallet.id).toBe("fiber-race-ts");
    expect(wallet.bug).toBe("both");
    expect(wallet.maxSteps).toBe(6);
    expect(Object.keys(wallet.hosts)).toEqual(["wallet"]);
    expect(wallet.hosts.wallet).toBe(walletHost);
    expect(isLocalHost(wallet.hosts.wallet)).toBe(true);
  });
});

describe("the host wiring", () => {
  test("the wallet's own scheduler is what tear drives", async () => {
    const h = await start(wallet);
    expect(h.app.sched).toBeDefined();
    expect(walletHost.scheduler?.(h.app)).toBe(h.app.sched);
    await h.close();
  });
});

describe("the choices read the live wallet", () => {
  test("deposit, purchase and withdraw; a frozen wallet offers no withdraw", async () => {
    const h = await start(wallet);
    expect(labels(wallet.choices(h.world))).toEqual(["deposit", "purchase", "withdraw"]);
    h.app.wallet.frozen = true;
    expect(labels(wallet.choices(h.world))).toEqual(["deposit", "purchase"]);
    await h.close();
  });
});

describe("the oracle over the host", () => {
  test("a deposit and a purchase move the state, the reply and the snapshot together", async () => {
    const h = await start(wallet);
    await h.step({ Deposit: { amount: 10 } });
    await h.step({ Purchase: { price: 3 } });
    expect(h.world.state).toEqual({ balance: 8, deposited: 10 });
    expect(h.world.snapshots.wallet).toEqual({ balance: 8, deposited: 10, held: 0, frozen: false });
    await h.close();
  });

  test("the lost update fails the purchase's reply and the double hold fails frozen", async () => {
    const lost = await start(wallet, "lost-update");
    await lost.step({ Deposit: { amount: 10 } });
    const lostErr = await lost.step({ Purchase: { price: 3 } }, at(0)).catch((e: unknown) => e);
    expect(lostErr).toBeInstanceOf(TestFailure);
    expect((lostErr as TestFailure).failure.name).toBe("reply");
    expect((lostErr as TestFailure).failure.expected).toEqual({ balance: 8, frozen: false });
    expect((lostErr as TestFailure).failure.observed).toEqual({ balance: 7, frozen: false });
    await lost.close();

    const doubled = await start(wallet, "double-hold");
    await doubled.step({ Deposit: { amount: 10 } });
    const freezeErr = await doubled.step({ Withdraw: { amount: 8 } }, at(6, 8)).catch((e: unknown) => e);
    expect(freezeErr).toBeInstanceOf(TestFailure);
    expect((freezeErr as TestFailure).failure.name).toBe("reply");
    expect((freezeErr as TestFailure).failure.observed).toEqual({ balance: 2, frozen: true });
    await doubled.close();
  });

  test("with the same deviations, the fixed wallet keeps the update and never freezes", async () => {
    const lost = await start(wallet);
    await lost.step({ Deposit: { amount: 10 } });
    await lost.step({ Purchase: { price: 3 } }, at(0));
    expect(lost.world.state).toEqual({ balance: 8, deposited: 10 });
    expect(lost.app.wallet.balance).toBe(8);
    await lost.close();

    const doubled = await start(wallet);
    await doubled.step({ Deposit: { amount: 10 } });
    await doubled.step({ Withdraw: { amount: 8 } }, at(6, 8));
    expect(doubled.world.state).toEqual({ balance: 2, deposited: 10 });
    expect(doubled.app.wallet.frozen).toBe(false);
    await doubled.close();
  });
});

/**
 * fiber-race in TypeScript: the real wallet is a local host running its purchases and withdrawals
 * as concurrent Effect fibers on an `EffectHostScheduler`, which follows the schedule tear sends
 * with each step and reports the decisions it made. The test sends one action a step, compares
 * each reply with its oracle, and checks the wallet at quiet.
 *
 * The host's `open` picks the planted races from `ctx.bug`: `lost-update`, `double-hold` or
 * `both` (the test's bug); without one the wallet is fixed. `TEAR_FIBER_RACE_SCHED=none` runs
 * the fibers on Effect's own scheduler instead and gives tear no schedule control.
 */

import { expect, g, generated, test, type Choice } from "@anomaly/tear/mbt";
import { walletHost } from "./wallet-host.ts";
import type { WalletAction, WalletObs } from "./wallet.ts";

/** Customers who have deposited this much in total get 1 cashback on every purchase. */
const PREMIUM_DEPOSITS = 10;

/** The oracle: the balance and deposits the app must show after each action. */
export interface Ref {
  balance: number;
  deposited: number;
}

/** Applies `a` to the oracle, from the state before the action. */
function apply(ref: Ref, a: WalletAction): void {
  if ("Deposit" in a) {
    ref.balance += a.Deposit.amount;
    ref.deposited += a.Deposit.amount;
  } else if ("Purchase" in a) {
    ref.balance += ref.deposited >= PREMIUM_DEPOSITS ? 1 : 0;
    ref.balance -= a.Purchase.price;
  } else if (a.Withdraw.amount <= ref.balance) {
    ref.balance -= a.Withdraw.amount;
  }
}

/** The test's hosts: the wallet under `wallet`. */
export type Hosts = { wallet: typeof walletHost };

export default test<WalletAction, Ref, Hosts>({
  id: "fiber-race-ts",
  description: "Wallet whose purchases and withdrawals run concurrent Effect fibers",
  maxSteps: 6,
  bug: "both",
  hosts: { wallet: walletHost },

  state: () => ({ balance: 0, deposited: 0 }),

  choices(w): Choice<WalletAction>[] {
    const app = w.apps.wallet;
    const out: Choice<WalletAction>[] = [
      generated("deposit", g.object({ Deposit: g.object({ amount: g.int(1, 12) }) })),
      generated("purchase", g.object({ Purchase: g.object({ price: g.int(1, 9) }) })),
    ];
    if (!app.wallet.frozen) {
      out.push(generated("withdraw", g.object({ Withdraw: g.object({ amount: g.int(1, 12) }) })));
    }
    return out;
  },

  act(w, a) {
    w.hosts.wallet.send(a);
  },

  reply(w, sent, reply) {
    apply(w.state, sent.action);
    // The action's fibers all finished before its reply: the reply is what they left.
    expect(reply as WalletObs, "reply").toEqual({ balance: w.state.balance, frozen: false });
  },

  check(w) {
    expect(w.snapshots.wallet, "wallet").toEqual({
      balance: w.state.balance,
      deposited: w.state.deposited,
      held: 0,
      frozen: false,
    });
  },
});

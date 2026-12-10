import * as Effect from "effect/Effect";
import { labelTask } from "@anomaly/tear/host/effect";

export type WalletAction =
  | { Deposit: { amount: number } }
  | { Purchase: { price: number } }
  | { Withdraw: { amount: number } };

export interface WalletObs {
  balance: number;
  frozen: boolean;
}

/** Customers who have deposited this much in total get 1 cashback on every purchase. */
export const PREMIUM_DEPOSITS = 10;

/** Which planted bugs a wallet has. */
export interface Bugs {
  /** Purchase: charge and cashback each read the balance, yield, and write what they read. */
  readonly lostUpdate: boolean;
  /** Withdraw: the audit reads the hold and the balance across a yield. */
  readonly doubleHold: boolean;
}

export const NO_BUGS: Bugs = { lostUpdate: false, doubleHold: false };

/** Yields the withdrawal makes before it places its hold, and the audit before it reads. */
const WITHDRAW_PREP = 6;
const AUDIT_PREP = 2;

/**
 * A wallet with two planted fiber races.
 *
 * Lost update: a purchase charges the price and, for premium customers, credits cashback in a
 * concurrent fiber. Both read the balance, yield, then write what they read plus their change.
 * Effect's own scheduler never interleaves them that way: the charge yields once, the cashback
 * three times before it reads. One deviation from the default order shows it.
 *
 * Double hold: a withdrawal places a hold, yields, then takes the money and releases the hold,
 * while an audit fiber computes the available balance (balance minus holds) and freezes the
 * account if it is negative. The audit reads the hold, yields, then reads the balance. Only a
 * read of the hold inside the withdrawal's window followed by a read of the balance after it
 * counts the withdrawal twice: two deviations at two specific choice points among about a dozen.
 */
export class Wallet {
  balance = 0;
  deposited = 0;
  held = 0;
  frozen = false;

  constructor(readonly bugs: Bugs) {}

  run(action: WalletAction): Effect.Effect<WalletObs> {
    if ("Deposit" in action) {
      const { amount } = action.Deposit;
      return Effect.sync(() => {
        this.balance += amount;
        this.deposited += amount;
        return this.obs();
      });
    }
    if ("Purchase" in action) return this.purchase(action.Purchase.price);
    return this.withdraw(action.Withdraw.amount);
  }

  private obs(): WalletObs {
    return { balance: this.balance, frozen: this.frozen };
  }

  private purchase(price: number): Effect.Effect<WalletObs> {
    const self = this;
    const premium = this.deposited >= PREMIUM_DEPOSITS;
    const charge = labelTask("charge", self.update(-price, 0));
    const cashback = labelTask("cashback", self.update(1, 3));
    return Effect.gen(function* () {
      yield* Effect.all(premium ? [charge, cashback] : [charge], { concurrency: "unbounded" });
      return self.obs();
    });
  }

  /** Adds `delta` to the balance after `delay` yields, with one more yield inside the update. */
  private update(delta: number, delay: number): Effect.Effect<void> {
    const self = this;
    return Effect.gen(function* () {
      for (let i = 0; i < delay; i++) yield* Effect.yieldNow;
      if (!self.bugs.lostUpdate) {
        yield* Effect.yieldNow;
        self.balance += delta;
        return;
      }
      const read = self.balance;
      yield* Effect.yieldNow;
      self.balance = read + delta;
    });
  }

  private withdraw(amount: number): Effect.Effect<WalletObs> {
    const self = this;
    if (amount > this.balance || this.frozen) return Effect.sync(() => self.obs());
    const take = labelTask(
      "withdraw",
      Effect.gen(function* () {
        for (let i = 0; i < WITHDRAW_PREP; i++) yield* Effect.yieldNow;
        self.held += amount;
        yield* Effect.yieldNow;
        self.balance -= amount;
        self.held -= amount;
      }),
    );
    const audit = labelTask(
      "audit",
      Effect.gen(function* () {
        for (let i = 0; i < AUDIT_PREP; i++) yield* Effect.yieldNow;
        let available: number;
        if (self.bugs.doubleHold) {
          const held = self.held;
          yield* Effect.yieldNow;
          available = self.balance - held;
        } else {
          yield* Effect.yieldNow;
          available = self.balance - self.held;
        }
        if (available < 0) self.frozen = true;
      }),
    );
    return Effect.gen(function* () {
      yield* Effect.all([take, audit], { concurrency: "unbounded" });
      return self.obs();
    });
  }
}

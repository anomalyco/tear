/**
 * The TypeScript ledger as a tear test: the app is a local host, the choices read its balance,
 * each withdrawal's reply is asserted against the balance the oracle has, and the audit total and
 * the events are checked at quiet. With `concurrency: 2` the default round starts a step's
 * actions in one tick, which is what makes the buggy deposit's lost update visible.
 *
 *   tear test examples/ledger/hosts/typescript/ledger.tear.ts --plant-bug
 */

import { type Choice, assert, choice, expect, g, generated, host, test } from "@anomaly/tear/mbt";
import { Ledger, type LedgerAction, type LedgerReply, type LedgerSnapshot } from "./ledger.ts";

/** The bug `--plant-bug` turns on; `--bug-name` may plant any of the others. */
export const BUG = "race";

/** The optional oracle: the balance the successful replies add up to. */
export interface Ref {
  balance: number;
}

/** What the app must reply to `action`, given the balance it had before. */
export function expectedReply(balance: number, action: LedgerAction): LedgerReply {
  if ("Deposit" in action) {
    return { Ok: { balance: balance + action.Deposit.n } };
  }
  const n = action.Withdraw.n;
  return n <= balance ? { Ok: { balance: balance - n } } : { Insufficient: { balance } };
}

/** The ledger as a local host: tear opens, drives and observes it in the test's own process. */
export const ledgerHost = host<Ledger, LedgerAction, LedgerReply, LedgerSnapshot>({
  open: (ctx) => new Ledger(ctx.bug ?? ""),
  act: (app, action) => app.apply(action),
  observe: (app) => app.status(),
});

/** The test's hosts: the ledger under `ledger`. */
export type Hosts = { ledger: typeof ledgerHost };

export default test<LedgerAction, Ref, Hosts>({
  id: "ledger-ts",
  description: "a ledger app, deposited and withdrawn in concurrent rounds",
  maxSteps: 10,
  bug: BUG,
  concurrency: 2,
  hosts: { ledger: ledgerHost },

  state: (): Ref => ({ balance: 0 }),

  choices(w) {
    const out: Choice<LedgerAction>[] = [
      generated("deposit", g.object({ Deposit: g.object({ n: g.int(1, 50) }) }), 2),
    ];
    const balance = w.apps.ledger.currentBalance();
    if (balance > 0) {
      out.push(choice({ Withdraw: { n: Math.min(balance, 50) } }, 2));
      out.push(generated("withdraw", g.object({ Withdraw: g.object({ n: g.int(1, 50) }) })));
    }
    return out;
  },

  act(w, action) {
    w.hosts.ledger.send(action);
  },

  reply(w, sent, reply) {
    for (const event of w.apps.ledger.takeEvents()) {
      w.emit(event.name, event.data);
    }
    // A withdrawal's reply is judged against the oracle's balance, so a round of two
    // withdrawals still checks each one in turn; deposits are left to the balance invariant.
    if ("Withdraw" in sent.action) {
      expect(reply, "reply").toEqual(expectedReply(w.state.balance, sent.action));
    }
    if (typeof reply === "object" && reply !== null && "Ok" in reply) {
      w.state.balance += "Deposit" in sent.action ? sent.action.Deposit.n : -sent.action.Withdraw.n;
    }
  },

  check(w) {
    const snapshot = w.snapshots.ledger;
    expect(snapshot.balance, "balance-agrees").toEqual(w.state.balance);
    expect(snapshot.auditTotal, "audit-agrees").toEqual(snapshot.balance);
    assert(snapshot.balance >= 0, "balance-nonnegative", `balance is ${snapshot.balance}`);
    assert(
      !w.events.some((event) => event.name === "overdrawn"),
      "no-overdrawn",
      "a withdrawal emitted an overdrawn event",
    );
  },
});

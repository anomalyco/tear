/** Two withdrawals of 60 from 100: only a chosen database order lets both read before either debits. */

import { DbGates } from "@tear/host/db";
import { assert, choice, host, test } from "@tear/mbt";

interface Withdraw {
  op: "Withdraw";
}

class Bank {
  balance = 100;
  readonly gates = new DbGates({ pollMs: 1 });

  withdraw(task: string): Promise<boolean> {
    return this.gates.task(task, async () => {
      await this.gates.reached("read");
      const read = this.balance;
      if (read < 60) return false;
      await this.gates.reached("debit");
      this.balance -= 60;
      return true;
    });
  }
}

const bank = host<Bank, Withdraw, boolean, number>({
  open: () => new Bank(),
  act: (app) => app.withdraw("w1"),
  round: (app, actions) => Promise.all(actions.map((_, i) => app.withdraw(`w${i + 1}`))),
  observe: (app) => app.balance,
  scheduler: (app) => app.gates,
});

export default test<Withdraw, undefined, { bank: typeof bank }>({
  id: "db-order",
  maxSteps: 1,
  concurrency: 2,
  hosts: { bank },
  choices: () => [choice({ op: "Withdraw" })],
  act(w, a) {
    w.hosts.bank.send(a);
  },
  check(w) {
    assert(w.snapshots.bank >= 0, "no-overdraft", `balance ${w.snapshots.bank}`);
  },
});

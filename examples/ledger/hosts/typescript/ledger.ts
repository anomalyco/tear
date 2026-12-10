/**
 * The ledger app: a balance, an audit log and the events each action records.
 *
 * A deposit adds to both and emits `deposited`; a withdrawal is allowed only when the balance
 * covers it, subtracts from both and emits `withdrew`; a withdrawal above the balance is refused
 * with the balance unchanged. The constructor's bug flag plants one of the bugs the tear test
 * turns on by name.
 */

export type LedgerAction =
  | { Deposit: { n: number } }
  | { Withdraw: { n: number } };

export type LedgerReply =
  | { Ok: { balance: number } }
  | { Insufficient: { balance: number } };

export interface LedgerSnapshot {
  balance: number;
  auditTotal: number;
}

/** A history entry an action recorded. */
export interface LedgerEvent {
  name: string;
  data: Record<string, unknown>;
}

/** How long the buggy deposit holds the balance it read before writing it back. */
const RACE_DELAY_MS = 10;

export class Ledger {
  private balance = 0;
  private readonly audit: number[] = [];
  private events: LedgerEvent[] = [];
  private readonly bug: string;

  constructor(bug = "") {
    this.bug = bug;
  }

  currentBalance(): number {
    return this.balance;
  }

  status(): LedgerSnapshot {
    return { balance: this.balance, auditTotal: this.audit.reduce((sum, n) => sum + n, 0) };
  }

  /** The events recorded since the last call. */
  takeEvents(): LedgerEvent[] {
    const events = this.events;
    this.events = [];
    return events;
  }

  apply(raw: unknown): LedgerReply | Promise<LedgerReply> {
    const action = parseAction(raw);
    if ("Deposit" in action) {
      return this.deposit(action.Deposit.n);
    }
    return this.withdraw(action.Withdraw.n);
  }

  deposit(n: number): LedgerReply | Promise<LedgerReply> {
    if (this.bug === "race") {
      return this.depositWithRace(n);
    }
    this.balance += n;
    this.audit.push(n);
    this.events.push({ name: "deposited", data: { n } });
    return { Ok: { balance: this.balance } };
  }

  private async depositWithRace(n: number): Promise<LedgerReply> {
    const read = this.balance;
    await new Promise<void>((resolve) => setTimeout(resolve, RACE_DELAY_MS));
    this.balance = read + n;
    this.audit.push(n);
    this.events.push({ name: "deposited", data: { n } });
    return { Ok: { balance: this.balance } };
  }

  withdraw(n: number): LedgerReply {
    const allowed = this.bug === "withdraw" ? n < this.balance : n <= this.balance;
    if (!allowed) {
      return { Insufficient: { balance: this.balance } };
    }
    this.balance -= n;
    if (!(this.bug === "audit" && n > 40)) {
      this.audit.push(-n);
    }
    this.events.push({ name: "withdrew", data: { n } });
    if (this.bug === "event" && this.balance === 0) {
      this.events.push({ name: "overdrawn", data: {} });
    }
    return { Ok: { balance: this.balance } };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseAmount(payload: unknown): number {
  if (!isPlainObject(payload)) {
    throw new Error("invalid action");
  }
  const keys = Object.keys(payload);
  if (keys.length !== 1 || keys[0] !== "n") {
    throw new Error("invalid action");
  }
  const n = payload["n"];
  if (typeof n !== "number" || !Number.isInteger(n) || n < 1 || n > 50) {
    throw new Error("invalid action");
  }
  return n;
}

function parseAction(raw: unknown): LedgerAction {
  if (!isPlainObject(raw)) {
    throw new Error("invalid action");
  }
  const keys = Object.keys(raw);
  if (keys.length !== 1) {
    throw new Error("invalid action");
  }
  const key = keys[0];
  if (key === "Deposit") {
    return { Deposit: { n: parseAmount(raw["Deposit"]) } };
  }
  if (key === "Withdraw") {
    return { Withdraw: { n: parseAmount(raw["Withdraw"]) } };
  }
  throw new Error("invalid action");
}

/**
 * What a Durable Object sees of the platform: its `state` (`ctx` in workerd), with the
 * asynchronous storage API and `blockConcurrencyWhile`, and the namespaces and stubs in its
 * `env`. Types are the subset of `@cloudflare/workers-types` the emulation provides.
 *
 * **The input gate.** Every asynchronous storage operation (`get`, `put`, `delete`, `list`,
 * `getAlarm`, `setAlarm`, `deleteAlarm`, `transaction`, `sync`) suspends the invocation (the
 * platform completes it on a later settle round, never synchronously) and closes the object's input
 * gate while it's in flight; `blockConcurrencyWhile` and `transaction` keep it closed until their
 * callback settles, even across an outbound `fetch`. `sql.exec` and `transactionSync` are
 * synchronous: they finish before anything else can run.
 */
import type { SQLQueryBindings } from "bun:sqlite";
import { packageStorage } from "@tear/host/builtins";
import { copyListOptions, type DoStore, type ListOptions, type SqlRun, encodeValue, sqliteError } from "./storage.ts";
import { tokenize } from "./sql.ts";
import type { WebSocketRequestResponsePair } from "./websocket.ts";

const activeTxn = packageStorage<GatedStorage>("@anomaly/tear-cloudflare", "transaction");

const MAX_BATCH_KEYS = 128;

export interface DurableObjectId {
  /** The name it was made from (`idFromName`), if any. */
  readonly name?: string;
  /** Optional jurisdiction (`newUniqueId({ jurisdiction })` / `ns.jurisdiction(j)`). */
  readonly jurisdiction?: string;
  toString(): string;
  equals(other: DurableObjectId): boolean;
}

export interface DurableObjectStub {
  readonly id: DurableObjectId;
  readonly name?: string;
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** Workers RPC: public methods of the Durable Object class are callable on the stub (T71). */
  readonly [method: string]: unknown;
}

export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  idFromString(id: string): DurableObjectId;
  newUniqueId(options?: { jurisdiction?: string }): DurableObjectId;
  jurisdiction(jurisdiction: string): DurableObjectNamespace;
  get(id: DurableObjectId): DurableObjectStub;
  getByName(name: string): DurableObjectStub;
}

export interface SqlCursor<Row> extends Iterable<Row> {
  toArray(): Row[];
  one(): Row;
  /** Rows as arrays of column values. */
  raw(): IterableIterator<unknown[]>;
  next(): IteratorResult<Row>;
  readonly columnNames: string[];
  readonly rowsRead: number;
  readonly rowsWritten: number;
}

export interface SqlStorage {
  exec<Row = Record<string, SQLQueryBindings>>(query: string, ...bindings: SQLQueryBindings[]): SqlCursor<Row>;
  /** Current size of the object's SQLite database in bytes (T64). */
  readonly databaseSize: number;
}

export interface DurableObjectStorage {
  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  put<T>(key: string, value: T): Promise<void>;
  put<T>(entries: Record<string, T>): Promise<void>;
  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  deleteAll(): Promise<void>;
  list<T = unknown>(options?: ListOptions): Promise<Map<string, T>>;
  transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T>;
  transactionSync<T>(closure: () => T): T;
  sync(): Promise<void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
  deleteAlarm(): Promise<void>;
  readonly sql: SqlStorage;
}

export interface DurableObjectTransaction extends Omit<DurableObjectStorage, "transaction" | "transactionSync" | "sql"> {
  rollback(): void;
}

/** A WebSocket's server end, as a Durable Object holds it (the hibernation API). */
export interface HibernatableWebSocket {
  send(data: string | ArrayBuffer | ArrayBufferView | Blob): void;
  close(code?: number, reason?: string): void;
  /** Keeps a JSON-serializable value with the socket, in the object's storage: it survives eviction. */
  serializeAttachment(value: unknown): void;
  deserializeAttachment(): unknown;
  readonly readyState: number;
  readonly url: string | null;
  readonly protocol: string | null;
  readonly tags: readonly string[];
}

export interface DurableObjectState {
  readonly id: DurableObjectId;
  readonly storage: DurableObjectStorage;
  /**
   * Runs `callback` with the input gate closed. As in workerd, a throw in it resets the object as
   * `abort` does, with the error as its callers' error: the promise never settles, so code after it
   * (a `catch` too) doesn't run.
   */
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
  waitUntil(promise: Promise<unknown>): void;
  /**
   * Accepts a WebSocket's server end with the hibernation API: its messages and close go to the
   * object's `webSocketMessage` and `webSocketClose`, and it survives the object's eviction.
   */
  acceptWebSocket(ws: unknown, tags?: string[]): void;
  /** The accepted WebSockets, or those with `tag`. */
  getWebSockets(tag?: string): HibernatableWebSocket[];
  getTags(ws: unknown): string[];
  setWebSocketAutoResponse(maybePair?: WebSocketRequestResponsePair): void;
  getWebSocketAutoResponse(): WebSocketRequestResponsePair | null;
  /**
   * Resets the object, as workerd does: requests in progress fail with `reason` as their
   * caller's error, memory and fibers are dropped (no finalizers run), storage and the alarm
   * stay, and the next event gets a new instance. Throws, so the calling handler stops here.
   */
  abort(reason?: string): never;
}

/** The input gate: closed while any count is above zero. */
export interface InputGate {
  storage: number;
  blocks: number;
  transactions: number;
}

export function gateOpen(g: InputGate): boolean {
  return g.storage === 0 && g.blocks === 0 && g.transactions === 0;
}

/** Whether a callback of `blockConcurrencyWhile` or `transaction` runs, or waits to. */
export function inCallback(g: InputGate): boolean {
  return g.blocks > 0 || g.transactions > 0;
}

/**
 * Write ids for the output gate: every write a storage operation makes gets the next `issued`
 * id, and `confirmed` is the last one completed (operations complete in order). Writes inside
 * `transaction()` take no id of their own, as in workerd: a transaction that wrote takes one
 * when it commits, so output sent after it returns waits for the commit, and output sent while
 * it's open only waits until the object's code does. A message sent while `issued > confirmed` is
 * held until the writes before it are confirmed.
 */
export interface WriteLog {
  issued: number;
  confirmed: number;
}

/**
 * In workerd, everything an object writes until it waits for something other than storage (a timer,
 * a fetch, the next event) is one transaction: a turn. That shows when a foreign key is only checked
 * as the transaction ends, so tear opens it for objects that have foreign keys.
 */
export interface Turn {
  open: boolean;
  /** The write id its end confirms. */
  id: number;
  /** `pragma defer_foreign_keys` is on for the next transaction. */
  deferred: boolean;
}

export const newTurn = (): Turn => ({ open: false, id: 0, deferred: false });

const DEFER = "pragma defer_foreign_keys = on";

const TRANSACTION_SQL = "To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs instead of the SQL BEGIN TRANSACTION or SAVEPOINT statements. The JavaScript API is safer because it will automatically roll back on exceptions, and because it interacts correctly with Durable Objects' automatic atomic write coalescing.";

/** Whether a statement, as its words, begins or ends a transaction. */
const isTransaction = (words: string) => /^(explain (query plan )?)?(begin|commit|end|rollback|savepoint|release)\b/.test(words);

/** Whether a statement, as its words, only reads. */
const reads = (words: string) => /^(select|pragma|explain|values)\b/.test(words) || (/^with\b/.test(words) && !/\b(insert|update|delete|replace into)\b/.test(words));

function begin(o: GatedObject): void {
  o.store.db.run("begin");
  if (o.turn.deferred) o.store.db.run(DEFER);
  o.turn.deferred = false;
}

/** As a read does once it's over, unless a transaction is open. */
function stopDeferring({ store, turn }: GatedObject): void {
  if (store.db.inTransaction) return;
  store.db.run("pragma defer_foreign_keys = off");
  turn.deferred = false;
}

/** Opens the turn before a write, unless a transaction is open. `id` is the write's, if it has one. */
function startTurn(o: GatedObject, id?: number): void {
  // `insert or rollback` can end a `transaction()` early. What it writes after that is kept, as in workerd.
  // The same goes for a turn it undid: the object is reset, but keeps what it writes until then.
  if (o.store.db.inTransaction || o.tx.owner !== null || o.failed !== null) return;
  begin(o);
  o.turn.open = true;
  o.turn.id = id ?? ++o.writes.issued;
}

/** Commits the turn. If that breaks a foreign key, the object fails: it's reset, without the turn's writes. */
export function endTurn(o: GatedObject): void {
  const { turn, store } = o;
  try {
    store.db.run("commit");
  } catch (err) {
    const why = (sqliteError(err) as Error).message;
    o.failed = { err: new Error(`Durable Object was reset and rolled back to its last known good state because the application left the database in a state where constraints were violated: ${why}`) };
    o.letOut("broken");
    return;
  }
  turn.open = false;
  o.writes.confirmed = turn.id;
  o.unqueueAlarm();
}

/** A storage operation the platform completes. */
export interface Op {
  (): void;
  /** It ends the turn, so it waits until the object's code does. */
  ends?: boolean;
}

/** Takes the next operation that can complete while the object's code runs. */
export function takeOp(o: Pick<GatedObject, "ops">): Op | undefined {
  const at = o.ops.findIndex((op) => op.ends !== true);
  return at < 0 ? undefined : o.ops.splice(at, 1)[0];
}

/**
 * What lets messages of turns that ended out: a body's first `read`, a `sync()`, or a `broken` key.
 * The end of a `transaction` with no commit to wait for lets any WebSocket message out.
 */
export type LetOut = "read" | "sync" | "broken" | "transaction";

/** A `transaction()`. `commitId` is its commit's write id: 0 until it commits, `Infinity` if it can't. */
export interface Committing {
  readonly commitId: number;
}

/** The parts of a platform-side object the state reads. */
export interface GatedObject {
  readonly store: DoStore;
  readonly gate: InputGate;
  readonly writes: WriteLog;
  readonly kick: () => void;
  readonly unqueueAlarm: () => void;
  /** A turn ended: what was sent so far doesn't depend on a later one. */
  readonly stored: () => void;
  readonly letOut: (what: LetOut) => void;
  readonly alarmQueued: () => boolean;
  readonly hasAlarm: () => boolean;
  readonly ops: Op[];
  /** `alarmChanged`: the open transaction changed the alarm, which it may still undo. */
  readonly tx: { owner: Committing | null; waiters: Array<() => void>; alarmChanged: boolean };
  readonly turn: Turn;
  /** Set to reset the object once its code is quiet. */
  failed: { readonly err: unknown } | null;
  readonly generation: number;
}

class Evicted extends Error {
  constructor() {
    super("the Durable Object was evicted");
    this.name = "Evicted";
  }
}

function msOf(t: number | Date): number {
  return typeof t === "number" ? t : t.getTime();
}

/** The asynchronous storage API over the object's file, gated. */
export class GatedStorage implements DurableObjectStorage, Committing {
  commitId = 0;
  private rolledBack = false;
  /** A transaction's: whether one of its operations wrote. */
  private wrote = false;
  /** Counter for nested transaction SQLite SAVEPOINT names. */
  private savepointSeq = 0;

  private readonly o: GatedObject;
  private readonly gen: number;
  private readonly inTransaction: boolean;

  constructor(
    o: GatedObject,
    gen: number,
    inTransaction = false,
  ) {
    this.o = o;
    this.gen = gen;
    this.inTransaction = inTransaction;
  }

  private live(): void {
    if (this.o.generation !== this.gen) throw new Evicted();
  }

  /**
   * One storage operation: closes the gate and suspends the caller until the platform completes
   * it (on a later settle round, after the caller and everything else runnable went quiet). `f`
   * runs then, so the caller copies the arguments it uses first: the app may change them meanwhile.
   */
  private op<T>(f: () => T, write = false): Promise<T> {
    this.live();
    if (this.rolledBack) return Promise.reject(new Error("Cannot perform storage operation on rolled back transaction"));
    const o = this.o;
    if (!this.inTransaction && o.tx.owner !== null) {
      // T70: If called from inside the active transaction's async context (e.g. `ctx.storage.put`
      // inside `ctx.storage.transaction(async () => ...)`), route into that transaction instead of
      // self-deadlocking. Operations from OTHER concurrent fibers still wait via untilNoTransaction().
      const current = activeTxn.getStore();
      if (current !== undefined && current === o.tx.owner) return current.op(f, write);
      return this.untilNoTransaction().then(() => this.op(f, write));
    }
    const gen = this.gen;
    o.gate.storage += 1;
    // A write inside a transaction is confirmed by the transaction's commit (workerd's
    // ExplicitTxn): it takes no id of its own.
    if (write && this.inTransaction) this.wrote = true;
    const id = write && !this.inTransaction ? ++o.writes.issued : 0;
    const out = new Promise<T>((resolve, reject) => {
      o.ops.push(() => {
        if (o.generation !== gen) return;
        o.gate.storage -= 1;
        try {
          if (id > 0 && o.store.foreignKeys) startTurn(o, id);
          resolve(f());
        } catch (err) {
          reject(err);
        } finally {
          if (o.turn.open) o.turn.id = id || o.turn.id;
          else if (id > 0) o.writes.confirmed = id;
        }
      });
    });
    o.kick();
    return out;
  }

  /**
   * Resolves once every operation queued before it has completed (they complete in order). With
   * `end`, the open turn ends then too; if that fails, it only resolves with `goesOn`. `letsOut`:
   * what it lets out then.
   */
  barrier(end = false, goesOn = false, letsOut?: LetOut, txn: object | null = activeTxn.getStore() ?? null): Promise<void> {
    const o = this.o;
    const gen = this.gen;
    o.gate.storage += 1;
    const out = new Promise<void>((resolve) => {
      const op: Op = () => {
        if (o.generation !== gen) return;
        o.gate.storage -= 1;
        if (end && o.turn.open) endTurn(o);
        if (!o.turn.open && o.tx.owner === txn) o.stored();
        if (letsOut !== undefined) o.letOut(letsOut);
        if (!end || !o.turn.open || goesOn) resolve();
      };
      op.ends = end;
      o.ops.push(op);
    });
    o.kick();
    return out;
  }

  sync(): Promise<void> {
    this.live();
    return this.barrier(true, false, "sync");
  }

  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  get(k: string | string[]): Promise<unknown> {
    if (Array.isArray(k) && k.length > MAX_BATCH_KEYS) {
      return Promise.reject(new RangeError(`Cannot get more than ${MAX_BATCH_KEYS} keys at once (got ${k.length}).`));
    }
    if (!Array.isArray(k)) return this.op(() => this.o.store.get(k));
    this.live();
    let keys: string[];
    try {
      keys = [...k];
    } catch (err) {
      return Promise.reject(err);
    }
    return this.op(() => {
      // T70: Cloudflare returns get(keys) sorted by UTF-8 bytes (matching SQLite ORDER BY / list()).
      const sorted = keys.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const out = new Map<string, unknown>();
      for (const key of sorted) {
        if (out.has(key)) continue;
        const v = this.o.store.get(key);
        if (v !== undefined) out.set(key, v);
      }
      return out;
    });
  }

  put<T>(key: string, value: T): Promise<void>;
  put<T>(entries: Record<string, T>): Promise<void>;
  put(k: string | Record<string, unknown>, value?: unknown): Promise<void> {
    if (typeof k !== "string" && Object.keys(k).length > MAX_BATCH_KEYS) {
      return Promise.reject(new RangeError(`Cannot put more than ${MAX_BATCH_KEYS} keys at once (got ${Object.keys(k).length}).`));
    }
    this.live();
    let encoded: [key: string, value: string][];
    try {
      encoded = (typeof k === "string" ? [[k, value] as const] : Object.entries(k)).map(([key, v]) => [key, encodeValue(v)]);
    } catch (err) {
      return Promise.reject(err);
    }
    const write = () => encoded.forEach(([key, v]) => this.o.store.putEncoded(key, v));
    return this.op(() => (encoded.length === 1 ? write() : this.atomically(write)), true);
  }

  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  delete(k: string | string[]): Promise<boolean | number> {
    if (Array.isArray(k) && k.length > MAX_BATCH_KEYS) {
      return Promise.reject(new RangeError(`Cannot delete more than ${MAX_BATCH_KEYS} keys at once (got ${k.length}).`));
    }
    if (!Array.isArray(k)) return this.op(() => this.o.store.delete(k), true);
    this.live();
    // Unlike get(keys), an array that can't be read throws here, as in workerd.
    const keys = [...k];
    return this.op(() => {
      let n = 0;
      this.atomically(() => keys.forEach((key) => (n += this.o.store.delete(key) ? 1 : 0)));
      return n;
    }, true);
  }

  deleteAll(): Promise<void> {
    if (!this.inTransaction && this.o.tx.owner === null) return this.clear();
    // As in workerd, also if it's other code of the object that runs the transaction. The transaction's own object throws.
    const refused = new Error("Cannot call deleteAll() within a transaction");
    if (this.inTransaction) throw refused;
    return Promise.reject(refused);
  }

  /** As in workerd, everything is gone at the call, even if the object is reset right after it. */
  private clear(): Promise<void> {
    const { o } = this;
    const done = this.op(() => {
      // Writes that broke a key as they ended are already lost.
      if (o.failed !== null && o.store.db.inTransaction) o.store.db.run("rollback");
      o.store.db.transaction(() => o.store.deleteAll())();
      this.alarmChanged();
    }, true);
    this.flushOps();
    if (o.turn.open && o.failed === null) endTurn(o);
    o.store.enforceForeignKeys();
    return done;
  }

  list<T = unknown>(options?: ListOptions): Promise<Map<string, T>> {
    this.live();
    let opts: ListOptions;
    try {
      opts = copyListOptions(options ?? {});
    } catch (err) {
      return Promise.reject(err);
    }
    return this.op(() => this.o.store.list(opts) as Map<string, T>);
  }

  /** Resolves once no transaction owns the connection. */
  private async untilNoTransaction(): Promise<void> {
    const o = this.o;
    while (o.tx.owner !== null) {
      await new Promise<void>((resolve) => o.tx.waiters.push(resolve));
      this.live();
    }
  }

  /**
   * Runs `closure` in one SQLite transaction, holding the gate; a throw (or `rollback()`) undoes
   * it. Transactions from the object's concurrent fibers run one at a time, and storage
   * operations outside the transaction wait until it ends.
   */
  async transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> {
    this.live();
    const o = this.o;
    const runNested = async (parent: GatedStorage): Promise<T> => {
      const sp = `_tear_sp_${++parent.savepointSeq}`;
      const db = o.store.db;
      // Flush any pending ops before creating the savepoint so they belong to the outer scope.
      if (o.ops.length > 0) await this.barrier();
      const { alarmChanged } = o.tx;
      db.run(`savepoint ${sp}`);
      try {
        const res = await activeTxn.run(parent, () => closure(parent));
        if (!parent.rolledBack && o.ops.length > 0) await this.barrier();
        if (o.generation === this.gen && db.inTransaction && !parent.rolledBack) {
          db.run(`release savepoint ${sp}`);
        }
        if (o.generation === this.gen) o.letOut("transaction");
        return res;
      } catch (err) {
        if (o.generation === this.gen) {
          while (o.ops.length > 0) o.ops.shift()!();
          if (db.inTransaction) {
            db.run(`rollback to savepoint ${sp}`);
            db.run(`release savepoint ${sp}`);
            o.tx.alarmChanged = alarmChanged;
          }
          o.letOut("transaction");
        }
        throw err;
      }
    };
    if (this.inTransaction) return runNested(this);
    // T70: Nested ctx.storage.transaction() inside an already-active transaction on the same fiber.
    const current = activeTxn.getStore();
    if (current !== undefined && current === o.tx.owner) return runNested(current);
    const db = o.store.db;
    o.gate.transactions += 1;
    try {
      await this.untilNoTransaction();
    } catch (err) {
      if (o.generation === this.gen) o.gate.transactions -= 1;
      throw err;
    }
    const txn = new GatedStorage(o, this.gen, true);
    try {
      for (;;) {
        await this.barrier(true);
        this.live();
        if (o.tx.owner === null) break;
        await this.untilNoTransaction();
      }
    } catch (err) {
      if (o.generation === this.gen) o.gate.transactions -= 1;
      throw err;
    }
    o.tx.owner = txn;
    const stamp = () => {
      const { n } = db.query<{ n: number }, []>("select total_changes() as n").get()!;
      const { v } = db.query<{ v: number }, []>("select schema_version as v from pragma_schema_version").get()!;
      return `${n}:${v}`;
    };
    const before = stamp();
    o.tx.alarmChanged = false;
    begin(o);
    const release = () => {
      o.gate.transactions -= 1;
      o.tx.owner = null;
      o.letOut("transaction");
      for (const wake of o.tx.waiters.splice(0)) wake();
    };
    let out: T;
    try {
      out = await activeTxn.run(txn, () => closure(txn));
      if (!txn.rolledBack && o.ops.length > 0) await this.barrier();
    } catch (err) {
      if (o.generation === this.gen) {
        while (o.ops.length > 0) o.ops.shift()!();
        if (db.inTransaction) db.run("rollback");
        else if (!txn.rolledBack) {
          txn.commitId = Infinity;
          o.failed ??= { err: new Error("internal error") };
          await this.barrier();
        }
        release();
      }
      throw err;
    }
    if (o.generation !== this.gen) return out;
    if (txn.rolledBack) {
      if (db.inTransaction) db.run("rollback");
      release();
      return out;
    }
    if (db.inTransaction && !txn.wrote && stamp() === before) {
      db.run("commit");
      release();
      return out;
    }
    const gen = this.gen;
    const commitId = txn.commitId = ++o.writes.issued;
    o.gate.storage += 1;
    o.gate.transactions -= 1;
    o.ops.push(() => {
      if (o.generation !== gen) return;
      o.gate.storage -= 1;
      try {
        db.run("commit");
        this.dropStaleAlarm();
      } catch {
        // The reset undoes it. workerd doesn't tell the app why.
        o.failed ??= { err: new Error("internal error") };
        return;
      }
      o.writes.confirmed = commitId;
    });
    // Operations complete in order, so those from here on queue behind the commit.
    o.tx.owner = null;
    for (const wake of o.tx.waiters.splice(0)) wake();
    // If the commit fails, the code after it never runs.
    if (o.store.foreignKeys || !db.inTransaction) await this.barrier();
    return out;
  }

  /**
   * Runs `closure` in one SQLite savepoint and returns its result; a throw undoes what it wrote.
   * It never suspends, so nothing interleaves and the gate has no part in it. As in workerd, an
   * async closure commits at its first `await`.
   */
  transactionSync<T>(closure: () => T): T {
    this.live();
    if (typeof closure !== "function") {
      throw new TypeError("Failed to execute 'transactionSync' on 'DurableObjectStorage': parameter 1 is not of type 'function'.");
    }
    const o = this.o;
    const db = o.store.db;
    // Operations issued before it belong outside the savepoint, and those issued inside it, inside.
    this.flushOps();
    // Without foreign keys too, until it returns: the closure may make the first table that has them.
    const opens = !db.inTransaction;
    startTurn(o);
    const { alarmChanged } = o.tx;
    // Savepoints with one name nest: SQLite takes the innermost.
    db.run("savepoint _tear_sync");
    // A deleteAll() in the closure ends the savepoint too. workerd then fails with this error.
    const onSavepoint = (sql: string) => {
      try {
        db.run(`${sql} savepoint _tear_sync`);
      } catch {
        throw new Error("internal error");
      }
    };
    try {
      const out = closure();
      this.flushOps();
      onSavepoint("release");
      this.dropStaleAlarm();
      return out;
    } catch (err) {
      // After ctx.abort() the object was reset, and its transaction rolled back with it.
      if (o.generation === this.gen) {
        this.flushOps();
        if (db.inTransaction || o.failed === null) {
          onSavepoint("rollback to");
          onSavepoint("release");
          o.tx.alarmChanged = alarmChanged;
        }
      }
      throw err;
    } finally {
      if (opens && o.turn.open && !o.store.foreignKeys && o.failed === null) endTurn(o);
    }
  }

  /** Completes the operations issued so far now, in order, ahead of synchronous SQL. */
  private flushOps(): void {
    const o = this.o;
    if (o.ops.length === 0) return;
    for (let op = takeOp(o); op !== undefined; op = takeOp(o)) op();
    o.kick();
  }

  private alarmChanged(): void {
    this.o.tx.alarmChanged = true;
    this.dropStaleAlarm();
  }

  /**
   * Drops the alarm queued at the gate if it was deleted or moved. While a transaction is open that
   * may still be undone, so the outermost commit decides.
   */
  private dropStaleAlarm(): void {
    if (!this.o.store.db.inTransaction) this.o.unqueueAlarm();
  }

  /** Undoes the transaction now: its later operations reject. */
  rollback(): void {
    if (!this.inTransaction) throw new Error("rollback() is only available inside a transaction");
    if (this.rolledBack) return;
    const o = this.o;
    if (o.generation === this.gen) {
      while (o.ops.length > 0) o.ops.shift()!();
      if (o.store.db.inTransaction) o.store.db.run("rollback");
    }
    this.rolledBack = true;
  }

  getAlarm(): Promise<number | null> {
    return this.op(() => {
      const row = this.o.store.alarm();
      // One that waits at the gate is marked running, but `alarm()` hasn't started.
      return row === null || (row.running && !this.o.alarmQueued()) ? null : Number(row.alarmNs / 1_000_000n);
    });
  }

  setAlarm(scheduledTime: number | Date): Promise<void> {
    const ms = msOf(scheduledTime);
    if (!Number.isFinite(ms)) return Promise.reject(new TypeError("setAlarm needs a finite time"));
    if (!this.o.hasAlarm()) return Promise.reject(new TypeError("Your Durable Object class must have an alarm() handler in order to call setAlarm()"));
    return this.op(() => {
      // T75: Truncate fractional milliseconds (consistent with getAlarm() BigInt division).
      this.o.store.setAlarm(BigInt(Math.trunc(ms)) * 1_000_000n);
      this.alarmChanged();
    }, true);
  }

  deleteAlarm(): Promise<void> {
    return this.op(() => {
      this.o.store.deleteAlarm();
      this.alarmChanged();
    }, true);
  }

  get sql(): SqlStorage {
    const o = this.o;
    const { store, turn } = o;
    const live = () => this.live();
    const flushOps = () => this.flushOps();
    return {
      get databaseSize(): number {
        live();
        stopDeferring(o);
        return store.databaseSize();
      },
      exec<Row>(query: string, ...bindings: SQLQueryBindings[]): SqlCursor<Row> {
        live();
        flushOps();
        // SQLite forgets `pragma defer_foreign_keys` at a commit, and at a read of a table outside a
        // transaction (on workerd, once the script with the read ends). tear reads tables of its own,
        // so it asks right after the app's.
        let asked = false;
        let pragma = false;
        const mayAdd = !store.foreignKeys && /\b(create|alter)\b[^]*\breferences\b/i.test(query);
        if (mayAdd) store.foreignKeys = true;
        let forgotten = false;
        const keepDeferred = () => {
          if (!asked || store.db.inTransaction) return;
          const on = store.db.query<{ defer_foreign_keys: number }, []>("pragma defer_foreign_keys").get()!.defer_foreign_keys === 1;
          forgotten = turn.deferred && !on;
          turn.deferred = on;
        };
        const before = (sql: string) => {
          if (pragma) keepDeferred();
          pragma = /defer_foreign_keys/i.test(sql);
          const words = /^\s*(select|insert|replace|update|delete)\b/i.exec(sql)?.[1]!.toLowerCase() ?? tokenize(sql).flatMap((t) => (t.kind === "word" ? [t.text.toLowerCase()] : [])).join(" ");
          if (isTransaction(words)) throw new Error(TRANSACTION_SQL);
          if (reads(words)) {
            if (turn.deferred) store.db.run(DEFER);
            asked = turn.deferred || pragma;
          } else if (store.foreignKeys) startTurn(o);
        };
        let run: SqlRun<Row>;
        try {
          run = store.exec<Row>(query, bindings, before);
        } catch (err) {
          // `insert or rollback` undid all of the turn. workerd resets the object too.
          if (turn.open && !store.db.inTransaction) o.failed ??= { err: new Error("internal error") };
          throw err;
        } finally {
          keepDeferred();
          if (mayAdd) store.foreignKeys = store.hasForeignKeys();
        }
        if (!forgotten || run.rows.length === 0) return cursor(run);
        // On workerd the read isn't over, and the pragma stays on, until the app has taken the last row.
        turn.deferred = true;
        return cursor(run, () => stopDeferring(o));
      },
    };
  }

  private atomically(f: () => void): void {
    const db = this.o.store.db;
    if (db.inTransaction) f();
    else db.transaction(f)();
  }
}

/** `onEnd` is called once the last row is taken. */
function cursor<Row>({ rows, rawRows, columnNames, rowsRead, rowsWritten }: SqlRun<Row>, onEnd?: () => void): SqlCursor<Row> {
  let at = 0;
  /** The place of the next row, which is then taken. */
  const take = (n = 1) => {
    const from = at;
    at += n;
    if (n > 0 && at === rows.length) onEnd?.();
    return from;
  };
  return {
    toArray: () => rows.slice(take(rows.length - at)),
    one: () => {
      if (rows.length - at !== 1) throw new Error(`Expected exactly one result from SQL query, but got ${rows.length - at === 0 ? "no results" : "multiple results"}.`);
      return rows[take()]!;
    },
    next: () => (at < rows.length ? { done: false, value: rows[take()]! } : { done: true, value: undefined }),
    raw: function* () {
      while (at < rawRows.length) {
        yield rawRows[take()]!;
      }
    },
    columnNames,
    rowsRead,
    rowsWritten,
    [Symbol.iterator]: function* () {
      while (at < rows.length) yield rows[take()]!;
    },
  };
}

/** What the platform does for the object's `state`, beyond storage. */
export interface StateHooks {
  waitUntil(p: Promise<unknown>): void;
  abort(reason: string): void;
  /** A `blockConcurrencyWhile` callback threw `err`: the object is reset once this turn of it ends. */
  fail(err: unknown): void;
  acceptWebSocket(ws: unknown, tags: readonly string[]): void;
  getWebSockets(tag?: string): HibernatableWebSocket[];
  getTags(ws: unknown): string[];
  setWebSocketAutoResponse(maybePair?: WebSocketRequestResponsePair): void;
  getWebSocketAutoResponse(): WebSocketRequestResponsePair | null;
}

/** The object's `state`. */
export function makeState(o: GatedObject, id: DurableObjectId, hooks: StateHooks): DurableObjectState {
  const gen = o.generation;
  const abort = (reason: string) => hooks.abort(reason);
  const waitUntil = (p: Promise<unknown>) => hooks.waitUntil(p);
  return {
    id,
    acceptWebSocket: (ws, tags) => {
      if (o.generation !== gen) throw new Evicted();
      hooks.acceptWebSocket(ws, tags ?? []);
    },
    getWebSockets: (tag) => hooks.getWebSockets(tag),
    getTags: (ws) => hooks.getTags(ws),
    setWebSocketAutoResponse: (maybePair) => {
      if (o.generation !== gen) throw new Evicted();
      hooks.setWebSocketAutoResponse(maybePair);
    },
    getWebSocketAutoResponse: () => hooks.getWebSocketAutoResponse(),
    abort(reason?: string): never {
      const message = reason ?? "aborted";
      if (o.generation === gen) abort(message);
      throw new Error(message);
    },
    storage: new GatedStorage(o, gen),
    async blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
      if (o.generation !== gen) throw new Evicted();
      o.gate.blocks += 1;
      // As in workerd, the callback starts once the code waits. What was written before is stored by
      // then, and what the callback wrote before the code goes on.
      const endsTurn = (goesOn: boolean) => new GatedStorage(o, gen).barrier(true, goesOn);
      let out: T;
      try {
        await endsTurn(false);
        out = await callback();
        // If a key the callback wrote breaks now, the code after it still runs until it waits, for storage too.
        await endsTurn(true);
      } catch (err) {
        if (o.generation !== gen) throw err;
        // The gate stays closed until the reset, and the caller never resumes, not even in a `catch`.
        hooks.fail(err);
        return new Promise<never>(() => {});
      }
      if (o.generation === gen) o.gate.blocks -= 1;
      return out;
    },
    waitUntil,
  };
}

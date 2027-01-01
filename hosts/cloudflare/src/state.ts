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
import { copyListOptions, type DoStore, type ListOptions, encodeValue } from "./storage.ts";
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
  send(data: string | ArrayBuffer | ArrayBufferView): void;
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

/**
 * Write ids for the output gate: every write a storage operation makes gets the next `issued`
 * id, and `confirmed` is the last one completed (operations complete in order). Writes inside
 * `transaction()` take no id of their own, as in workerd: a transaction that wrote takes one
 * when it commits, so output sent after it returns waits for the commit, and output it sent
 * while open leaves at once. A message sent while `issued > confirmed` is held until the writes
 * before it are confirmed.
 */
export interface WriteLog {
  issued: number;
  confirmed: number;
}

/** The parts of a platform-side object the state reads. */
export interface GatedObject {
  readonly store: DoStore;
  readonly gate: InputGate;
  readonly writes: WriteLog;
  readonly kick: () => void;
  readonly unqueueAlarm: () => void;
  readonly alarmQueued: () => boolean;
  readonly hasAlarm: () => boolean;
  readonly ops: Array<() => void>;
  /** `alarmChanged`: the open transaction changed the alarm, which it may still undo. */
  readonly tx: { owner: object | null; waiters: Array<() => void>; alarmChanged: boolean };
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
export class GatedStorage implements DurableObjectStorage {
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
          resolve(f());
        } catch (err) {
          reject(err);
        } finally {
          if (id > 0) o.writes.confirmed = id;
        }
      });
    });
    o.kick();
    return out;
  }

  /** Resolves once every operation queued before it has completed (they complete in order). */
  private barrier(): Promise<void> {
    const o = this.o;
    const gen = this.gen;
    o.gate.storage += 1;
    const out = new Promise<void>((resolve) => {
      o.ops.push(() => {
        if (o.generation !== gen) return;
        o.gate.storage -= 1;
        resolve();
      });
    });
    o.kick();
    return out;
  }

  sync(): Promise<void> {
    this.live();
    return this.barrier();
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
    return this.op(() => {
      this.o.store.deleteAll();
      this.alarmChanged();
    }, true);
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
        return res;
      } catch (err) {
        if (o.generation === this.gen) {
          while (o.ops.length > 0) o.ops.shift()!();
          if (db.inTransaction) {
            db.run(`rollback to savepoint ${sp}`);
            db.run(`release savepoint ${sp}`);
            o.tx.alarmChanged = alarmChanged;
          }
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
        await this.barrier();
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
    db.run("begin");
    const release = () => {
      o.gate.transactions -= 1;
      o.tx.owner = null;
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
    if (!txn.wrote && stamp() === before) {
      db.run("commit");
      release();
      return out;
    }
    const gen = this.gen;
    const commitId = ++o.writes.issued;
    o.gate.storage += 1;
    o.gate.transactions -= 1;
    o.ops.push(() => {
      if (o.generation !== gen) return;
      o.gate.storage -= 1;
      try {
        db.run("commit");
        this.dropStaleAlarm();
      } catch {
        if (db.inTransaction) db.run("rollback");
      }
      o.writes.confirmed = commitId;
    });
    // Operations complete in order, so those from here on queue behind the commit.
    o.tx.owner = null;
    for (const wake of o.tx.waiters.splice(0)) wake();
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
    const { alarmChanged } = o.tx;
    // Savepoints with one name nest: SQLite takes the innermost.
    db.run("savepoint _tear_sync");
    try {
      const out = closure();
      this.flushOps();
      db.run("release savepoint _tear_sync");
      this.dropStaleAlarm();
      return out;
    } catch (err) {
      // After ctx.abort() the object was reset, and its transaction rolled back with it.
      if (o.generation === this.gen) {
        this.flushOps();
        if (db.inTransaction) {
          db.run("rollback to savepoint _tear_sync");
          db.run("release savepoint _tear_sync");
          o.tx.alarmChanged = alarmChanged;
        }
      }
      throw err;
    }
  }

  /** Completes the operations issued so far now, in order, ahead of synchronous SQL. */
  private flushOps(): void {
    const o = this.o;
    if (o.ops.length === 0) return;
    while (o.ops.length > 0) o.ops.shift()!();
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
    const store = this.o.store;
    const live = () => this.live();
    const flushOps = () => this.flushOps();
    return {
      get databaseSize(): number {
        live();
        return store.databaseSize();
      },
      exec<Row>(query: string, ...bindings: SQLQueryBindings[]): SqlCursor<Row> {
        live();
        flushOps();
        const run = store.exec<Row>(query, bindings);
        return cursor(run.rows, run.rawRows, run.columnNames, run.rowsRead, run.rowsWritten);
      },
    };
  }

  private atomically(f: () => void): void {
    const db = this.o.store.db;
    if (db.inTransaction) f();
    else db.transaction(f)();
  }
}

function cursor<Row>(rows: Row[], rawRows: unknown[][], columnNames: string[], rowsRead: number, rowsWritten: number): SqlCursor<Row> {
  let at = 0;
  return {
    toArray: () => {
      const rest = rows.slice(at);
      at = rows.length;
      return rest;
    },
    one: () => {
      if (rows.length - at !== 1) throw new Error(`Expected exactly one result from SQL query, but got ${rows.length - at === 0 ? "no results" : "multiple results"}.`);
      return rows[at++]!;
    },
    next: () => (at < rows.length ? { done: false, value: rows[at++]! } : { done: true, value: undefined }),
    raw: function* () {
      while (at < rawRows.length) {
        yield rawRows[at++]!;
      }
    },
    columnNames,
    rowsRead,
    rowsWritten,
    [Symbol.iterator]: function* () {
      while (at < rows.length) yield rows[at++]!;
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

const states = new WeakSet<object>();

/** Whether `v` is an object's `state`, or was made from one with `Object.create`. */
export function isState(v: unknown): boolean {
  for (let o = v; typeof o === "object" && o !== null; o = Object.getPrototypeOf(o)) if (states.has(o)) return true;
  return false;
}

/** The object's `state`. */
export function makeState(o: GatedObject, id: DurableObjectId, hooks: StateHooks): DurableObjectState {
  const gen = o.generation;
  const abort = (reason: string) => hooks.abort(reason);
  const waitUntil = (p: Promise<unknown>) => hooks.waitUntil(p);
  const state: DurableObjectState = {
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
      let out: T;
      try {
        out = await callback();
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
  states.add(state);
  return state;
}

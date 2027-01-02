/**
 * What a Durable Object sees of the platform: its `state` (`ctx` in workerd), with the
 * asynchronous storage API and `blockConcurrencyWhile`, and the namespaces and stubs in its
 * `env`. Types are the subset of `@cloudflare/workers-types` the emulation provides.
 *
 * **The input gate.** Every asynchronous storage operation (`get`, `put`, `delete`, `list`,
 * `getAlarm`, `setAlarm`, `deleteAlarm`, `transaction`, `sync`) suspends the invocation (the
 * platform completes it on a later settle round, never synchronously) and closes the object's input
 * gate while it's in flight; `blockConcurrencyWhile` and `transaction` keep it closed until their
 * callback settles, even across an outbound `fetch`. `sql.exec`, `kv` and `transactionSync` are
 * synchronous: they finish before anything else can run.
 */
import type { SQLQueryBindings } from "bun:sqlite";
import { packageStorage } from "@tear/host/builtins";
import { serializeStructured } from "./codec.ts";
import { copyListOptions, type DoStore, type ListOptions, encodeValue, listKv } from "./storage.ts";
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

export type SyncKvListOptions = Omit<ListOptions, "startKey" | "endKey">;

/** The synchronous key-value API, over the same keys as the asynchronous one. */
export interface SyncKvStorage {
  get<T = unknown>(key: string): T | undefined;
  put<T>(key: string, value: T): void;
  delete(key: string): boolean;
  /** Reads the first entry now, and each other when it's asked for. A new list, of either API, invalidates the iterator. */
  list<T = unknown>(options?: SyncKvListOptions): IterableIterator<[string, T]>;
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
  readonly kv: SyncKvStorage;
}

export interface DurableObjectTransaction extends Omit<DurableObjectStorage, "transaction" | "transactionSync" | "sql" | "kv"> {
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

/** Completes a queued storage operation. */
export interface StorageOp {
  (): void;
  /** Runs it ahead of its turn, for a `kv` operation issued after it; it still completes in its turn. */
  readonly runEarly?: () => void;
}

/** The parts of a platform-side object the state reads. */
export interface GatedObject {
  readonly store: DoStore;
  /** Its class is declared without SQLite storage (`new_classes`), so it has no `kv`. */
  readonly legacyStorage: boolean;
  readonly gate: InputGate;
  readonly writes: WriteLog;
  readonly kick: () => void;
  readonly unqueueAlarm: () => void;
  readonly alarmQueued: () => boolean;
  readonly hasAlarm: () => boolean;
  readonly ops: StorageOp[];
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

const NO_KV =
  "The storage.kv (synchronous KV) API is only available for SQLite-backed Durable Objects, but this object's namespace is not declared to use SQLite. You can use the older, asyncronous interface via methods of `storage` itself (e.g. `storage.get()`). Alternatively, to enable SQLite, change `new_classes` to `new_sqlite_classes` within the 'migrations' field in your wrangler.jsonc or wrangler.toml file. If using workerd directly, set `enableSql = true` in your workerd config for the class. Note that this change cannot be made after the class is already deployed to production.";

/** What every built-in iterator inherits: `map`, `filter` and the like. */
const IteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]())) as object;

/** workerd reads a list's `limit` as a 32-bit integer: NaN, Infinity and 0.5 are 0. */
function checkListLimitRange(limit: number | undefined): void {
  if (Number.isFinite(limit) && Math.trunc(limit!) !== (limit! | 0)) throw new TypeError("Value out of range. Must be between -2147483648 and 2147483647 (inclusive).");
}

/** The checks workerd makes on list options, for `storage.list()` and `storage.kv.list()` alike. */
function checkListOptions(o: { start?: string; startAfter?: string; limit?: number }): void {
  if (o.start !== undefined && o.startAfter !== undefined) throw new TypeError("list() cannot be called with both start and startAfter values.");
  if (o.limit !== undefined && (o.limit | 0) <= 0) throw new TypeError("List limit must be positive.");
}

/** `ctx.storage.kv`. `run` is the storage's `#sync`. Keys become strings, as on workerd. */
class SyncKv implements SyncKvStorage {
  readonly #run: <T>(f: (store: DoStore) => T, write?: boolean) => T;

  constructor(run: <T>(f: (store: DoStore) => T, write?: boolean) => T) {
    this.#run = run;
  }

  get<T = unknown>(key: string): T | undefined {
    return this.#run((store) => store.get(`${key}`)) as T | undefined;
  }

  put<T>(key: string, value: T): void {
    // An object of entries, which only the asynchronous `put` takes.
    if (arguments.length < 2) throw new TypeError(`Failed to execute 'put' on 'SyncKvStorage': parameter ${arguments.length === 0 ? "1 is not of type 'string'" : "2 is not of type 'Value'"}.`);
    const encoded = this.#run(() => serializeStructured(value));
    this.#run((store) => store.putEncoded(`${key}`, encoded), true);
  }

  delete(key: string): boolean {
    return this.#run((store) => store.delete(`${key}`), true);
  }

  list<T = unknown>(options?: SyncKvListOptions): IterableIterator<[string, T]> {
    const { limit, ...range } = copyListOptions(options ?? {});
    checkListLimitRange(limit);
    const run = this.#run;
    const listing = run((store) => {
      checkListOptions({ ...range, limit });
      return ++store.listings;
    });
    const read = (rest: ListOptions) => run((store) => [...listKv(store.db, { ...range, ...rest, limit: 1 })][0]) as [string, T] | undefined;
    const first = read({});
    const entries = (function* () {
      let entry = first;
      for (let left = limit === undefined ? Infinity : limit | 0; ; left--) {
        run((store) => {
          if (store.listings !== listing) throw new Error("kv.list() iterator was invalidated because a new call to kv.list() was started. Only one kv.list() iterator can exist at a time.");
        });
        if (entry === undefined || left === 0) return;
        yield entry;
        // Without `start`, which SQLite would scan from each time.
        entry = read(range.reverse === true ? { end: entry[0] } : { start: undefined, startAfter: entry[0] });
      }
    })();
    // workerd's has no `return`: a loop that breaks leaves the rest to be read.
    return Object.assign(Object.create(IteratorPrototype), { next: () => entries.next() });
  }
}

/** The asynchronous storage API over the object's file, gated. */
export class GatedStorage implements DurableObjectStorage {
  #rolledBack = false;
  /** A transaction's: whether one of its operations wrote. */
  #wrote = false;
  /** Counter for nested transaction SQLite SAVEPOINT names. */
  #savepointSeq = 0;

  readonly #o: GatedObject;
  readonly #gen: number;
  readonly #inTransaction: boolean;
  /** An own property, as on workerd: a `Proxy` of the storage reads it too. */
  readonly sql: SqlStorage;
  /** An own property too. A transaction has none. */
  declare readonly kv: SyncKvStorage;

  constructor(
    o: GatedObject,
    gen: number,
    inTransaction = false,
  ) {
    this.#o = o;
    this.#gen = gen;
    this.#inTransaction = inTransaction;
    this.sql = this.#sqlStorage();
    if (!inTransaction) this.kv = new SyncKv((f, write) => this.#sync(f, write));
  }

  #live(): void {
    if (this.#o.generation !== this.#gen) throw new Evicted();
  }

  /**
   * One storage operation: closes the gate and suspends the caller until the platform completes
   * it (on a later settle round, after the caller and everything else runnable went quiet). `f`
   * runs then, so the caller copies the arguments it uses first: the app may change them meanwhile.
   */
  #op<T>(f: () => T, write = false): Promise<T> {
    this.#live();
    if (this.#rolledBack) return Promise.reject(new Error("Cannot perform storage operation on rolled back transaction"));
    const o = this.#o;
    if (!this.#inTransaction && o.tx.owner !== null) {
      // T70: If called from inside the active transaction's async context (e.g. `ctx.storage.put`
      // inside `ctx.storage.transaction(async () => ...)`), route into that transaction instead of
      // self-deadlocking. Operations from OTHER concurrent fibers still wait via untilNoTransaction().
      const current = activeTxn.getStore();
      if (current !== undefined && current === o.tx.owner) return current.#op(f, write);
      return this.#untilNoTransaction().then(() => this.#op(f, write));
    }
    const gen = this.#gen;
    o.gate.storage += 1;
    // A write inside a transaction is confirmed by the transaction's commit (workerd's
    // ExplicitTxn): it takes no id of its own.
    if (write && this.#inTransaction) this.#wrote = true;
    const id = write && !this.#inTransaction ? ++o.writes.issued : 0;
    const out = new Promise<T>((resolve, reject) => {
      const run = () => {
        try {
          const value = f();
          return () => resolve(value);
        } catch (err) {
          return () => reject(err);
        }
      };
      let settle: (() => void) | undefined;
      const complete = () => {
        if (o.generation !== gen) return;
        o.gate.storage -= 1;
        (settle ?? run())();
        // A commit ahead of it may have confirmed later ones too.
        if (id > o.writes.confirmed) o.writes.confirmed = id;
      };
      const runEarly = () => {
        if (settle !== undefined) return;
        if (write) this.#begin();
        settle = run();
      };
      o.ops.push(Object.assign(complete, { runEarly }));
    });
    o.kick();
    return out;
  }

  /**
   * One `kv` operation: runs `f` now, after the operations already issued, which complete in their
   * turn all the same. What any of them writes is confirmed later, as `put`'s is ({@link #begin}).
   */
  #sync<T>(f: (store: DoStore) => T, write = false): T {
    this.#live();
    const o = this.#o;
    if (o.legacyStorage) throw new Error(NO_KV);
    for (const op of o.ops) op.runEarly?.();
    if (write) this.#begin();
    return f(o.store);
  }

  /**
   * Before a write that runs ahead of its turn: opens a SQLite transaction that the next operation
   * to complete commits, so a reset before that undoes the write, and no operation that ran early
   * completes before its write is confirmed. A transaction that's already open decides instead.
   */
  #begin(): void {
    const o = this.#o;
    if (o.store.db.inTransaction || o.tx.owner !== null) return;
    o.tx.alarmChanged = false;
    o.store.db.run("begin");
    o.ops.unshift(this.#commit());
    o.kick();
  }

  /** An operation to queue: commits the open SQLite transaction, which confirms every write issued so far. */
  #commit(): StorageOp {
    const o = this.#o;
    const { db } = o.store;
    const gen = this.#gen;
    const id = ++o.writes.issued;
    o.gate.storage += 1;
    return () => {
      if (o.generation !== gen) return;
      o.gate.storage -= 1;
      try {
        db.run("commit");
        this.#dropStaleAlarm();
      } catch {
        if (db.inTransaction) db.run("rollback");
      }
      o.writes.confirmed = id;
    };
  }

  /** Resolves once every operation queued before it has completed (they complete in order). */
  #barrier(): Promise<void> {
    this.#live();
    const o = this.#o;
    const gen = this.#gen;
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
    return this.#barrier();
  }

  get<T = unknown>(key: string): Promise<T | undefined>;
  get<T = unknown>(keys: string[]): Promise<Map<string, T>>;
  get(k: string | string[]): Promise<unknown> {
    if (Array.isArray(k) && k.length > MAX_BATCH_KEYS) {
      return Promise.reject(new RangeError(`Cannot get more than ${MAX_BATCH_KEYS} keys at once (got ${k.length}).`));
    }
    if (!Array.isArray(k)) return this.#op(() => this.#o.store.get(k));
    this.#live();
    let keys: string[];
    try {
      keys = [...k];
    } catch (err) {
      return Promise.reject(err);
    }
    return this.#op(() => {
      // T70: Cloudflare returns get(keys) sorted by UTF-8 bytes (matching SQLite ORDER BY / list()).
      const sorted = keys.sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
      const out = new Map<string, unknown>();
      for (const key of sorted) {
        if (out.has(key)) continue;
        const v = this.#o.store.get(key);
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
    this.#live();
    let encoded: [key: string, value: string][];
    try {
      encoded = (typeof k === "string" ? [[k, value] as const] : Object.entries(k)).map(([key, v]) => [key, encodeValue(v)]);
    } catch (err) {
      return Promise.reject(err);
    }
    const write = () => encoded.forEach(([key, v]) => this.#o.store.putEncoded(key, v));
    return this.#op(() => (encoded.length === 1 ? write() : this.#atomically(write)), true);
  }

  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  delete(k: string | string[]): Promise<boolean | number> {
    if (Array.isArray(k) && k.length > MAX_BATCH_KEYS) {
      return Promise.reject(new RangeError(`Cannot delete more than ${MAX_BATCH_KEYS} keys at once (got ${k.length}).`));
    }
    if (!Array.isArray(k)) return this.#op(() => this.#o.store.delete(k), true);
    this.#live();
    // Unlike get(keys), an array that can't be read throws here, as in workerd.
    const keys = [...k];
    return this.#op(() => {
      let n = 0;
      this.#atomically(() => keys.forEach((key) => (n += this.#o.store.delete(key) ? 1 : 0)));
      return n;
    }, true);
  }

  deleteAll(): Promise<void> {
    return this.#op(() => {
      this.#o.store.deleteAll();
      this.#alarmChanged();
    }, true);
  }

  list<T = unknown>(options?: ListOptions): Promise<Map<string, T>> {
    this.#live();
    let opts: ListOptions;
    try {
      opts = copyListOptions(options ?? {});
      checkListLimitRange(opts.limit);
      checkListOptions(opts);
      // A limit in range is a 32-bit integer, as workerd reads it.
      if (opts.limit !== undefined) opts = { ...opts, limit: opts.limit | 0 };
    } catch (err) {
      return Promise.reject(err);
    }
    return this.#op(() => this.#o.store.list(opts) as Map<string, T>);
  }

  /** Resolves once no transaction owns the connection. */
  async #untilNoTransaction(): Promise<void> {
    const o = this.#o;
    while (o.tx.owner !== null) {
      await new Promise<void>((resolve) => o.tx.waiters.push(resolve));
      this.#live();
    }
  }

  /**
   * Runs `closure` in one SQLite transaction, holding the gate; a throw (or `rollback()`) undoes
   * it. Transactions from the object's concurrent fibers run one at a time, and storage
   * operations outside the transaction wait until it ends.
   */
  async transaction<T>(closure: (txn: DurableObjectTransaction) => Promise<T>): Promise<T> {
    this.#live();
    const o = this.#o;
    const runNested = async (parent: GatedStorage): Promise<T> => {
      const sp = `_tear_sp_${++parent.#savepointSeq}`;
      const db = o.store.db;
      // Flush any pending ops before creating the savepoint so they belong to the outer scope.
      if (o.ops.length > 0) await this.#barrier();
      this.#live();
      const { alarmChanged } = o.tx;
      db.run(`savepoint ${sp}`);
      try {
        const res = await activeTxn.run(parent, () => closure(parent));
        if (!parent.#rolledBack && o.ops.length > 0) await this.#barrier();
        if (o.generation === this.#gen && db.inTransaction && !parent.#rolledBack) {
          db.run(`release savepoint ${sp}`);
        }
        return res;
      } catch (err) {
        if (o.generation === this.#gen) {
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
    if (this.#inTransaction) return runNested(this);
    // T70: Nested ctx.storage.transaction() inside an already-active transaction on the same fiber.
    const current = activeTxn.getStore();
    if (current !== undefined && current === o.tx.owner) return runNested(current);
    const db = o.store.db;
    o.gate.transactions += 1;
    try {
      await this.#untilNoTransaction();
    } catch (err) {
      if (o.generation === this.#gen) o.gate.transactions -= 1;
      throw err;
    }
    const txn = new GatedStorage(o, this.#gen, true);
    try {
      for (;;) {
        await this.#barrier();
        this.#live();
        if (o.tx.owner === null) break;
        await this.#untilNoTransaction();
      }
    } catch (err) {
      if (o.generation === this.#gen) o.gate.transactions -= 1;
      throw err;
    }
    // `kv` may have written since the barrier.
    if (db.inTransaction) this.#flushOps();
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
      if (!txn.#rolledBack && o.ops.length > 0) await this.#barrier();
    } catch (err) {
      if (o.generation === this.#gen) {
        while (o.ops.length > 0) o.ops.shift()!();
        if (db.inTransaction) db.run("rollback");
        release();
      }
      throw err;
    }
    if (o.generation !== this.#gen) return out;
    if (txn.#rolledBack) {
      if (db.inTransaction) db.run("rollback");
      release();
      return out;
    }
    if (!txn.#wrote && stamp() === before) {
      db.run("commit");
      release();
      return out;
    }
    o.ops.push(this.#commit());
    o.gate.transactions -= 1;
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
    this.#live();
    if (typeof closure !== "function") {
      throw new TypeError("Failed to execute 'transactionSync' on 'DurableObjectStorage': parameter 1 is not of type 'function'.");
    }
    const o = this.#o;
    const db = o.store.db;
    // Operations issued before it belong outside the savepoint, and those issued inside it, inside.
    this.#flushOps();
    const { alarmChanged } = o.tx;
    // Savepoints with one name nest: SQLite takes the innermost.
    db.run("savepoint _tear_sync");
    try {
      const out = closure();
      this.#flushOps();
      db.run("release savepoint _tear_sync");
      this.#dropStaleAlarm();
      return out;
    } catch (err) {
      // After ctx.abort() the object was reset, and its transaction rolled back with it.
      if (o.generation === this.#gen) {
        this.#flushOps();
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
  #flushOps(): void {
    const o = this.#o;
    if (o.ops.length === 0) return;
    while (o.ops.length > 0) o.ops.shift()!();
    o.kick();
  }

  #alarmChanged(): void {
    this.#o.tx.alarmChanged = true;
    this.#dropStaleAlarm();
  }

  /**
   * Drops the alarm queued at the gate if it was deleted or moved. While a transaction is open that
   * may still be undone, so the outermost commit decides.
   */
  #dropStaleAlarm(): void {
    if (!this.#o.store.db.inTransaction) this.#o.unqueueAlarm();
  }

  /** Undoes the transaction now: its later operations reject. */
  rollback(): void {
    if (!this.#inTransaction) throw new Error("rollback() is only available inside a transaction");
    if (this.#rolledBack) return;
    const o = this.#o;
    if (o.generation === this.#gen) {
      while (o.ops.length > 0) o.ops.shift()!();
      if (o.store.db.inTransaction) o.store.db.run("rollback");
    }
    this.#rolledBack = true;
  }

  getAlarm(): Promise<number | null> {
    return this.#op(() => {
      const row = this.#o.store.alarm();
      // One that waits at the gate is marked running, but `alarm()` hasn't started.
      return row === null || (row.running && !this.#o.alarmQueued()) ? null : Number(row.alarmNs / 1_000_000n);
    });
  }

  setAlarm(scheduledTime: number | Date): Promise<void> {
    const ms = msOf(scheduledTime);
    if (!Number.isFinite(ms)) return Promise.reject(new TypeError("setAlarm needs a finite time"));
    if (!this.#o.hasAlarm()) return Promise.reject(new TypeError("Your Durable Object class must have an alarm() handler in order to call setAlarm()"));
    return this.#op(() => {
      // T75: Truncate fractional milliseconds (consistent with getAlarm() BigInt division).
      this.#o.store.setAlarm(BigInt(Math.trunc(ms)) * 1_000_000n);
      this.#alarmChanged();
    }, true);
  }

  deleteAlarm(): Promise<void> {
    return this.#op(() => {
      this.#o.store.deleteAlarm();
      this.#alarmChanged();
    }, true);
  }

  #sqlStorage(): SqlStorage {
    const store = () => this.#o.store;
    const live = () => this.#live();
    const flushOps = () => this.#flushOps();
    return {
      get databaseSize(): number {
        live();
        return store().databaseSize();
      },
      exec<Row>(query: string, ...bindings: SQLQueryBindings[]): SqlCursor<Row> {
        live();
        flushOps();
        const run = store().exec<Row>(query, bindings);
        return cursor(run.rows, run.rawRows, run.columnNames, run.rowsRead, run.rowsWritten);
      },
    };
  }

  #atomically(f: () => void): void {
    const db = this.#o.store.db;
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
}

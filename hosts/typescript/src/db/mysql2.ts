/**
 * The mysql2 driver adapter for `DbGates`: every statement a mysql2 client sends is handed to the
 * gates, so tear can schedule the statements of two transactions against an ordinary MySQL server
 * and replay the interleaving exactly (see `./types.ts` for the contract).
 *
 * mysql2 is duck-typed, never imported: the app owns the dependency, and a connection has the same
 * shape in the callback API, the promise API, a pool and drizzle on top of either. Every statement
 * reaches `addCommand` on the physical connection (a pool query picks a connection first, and the
 * promise wrapper delegates to the core one), so that is the single point this replaces.
 *
 * The gates send at most one statement per connection at a time, which is what serializes their
 * releases. A statement the server has blocked on a lock is found through `performance_schema`
 * from a separate, ungated monitor connection, and ended with `KILL QUERY` when tear decides the
 * trial is stuck; the adapter reports that to the app as mysql2's own lock-wait-timeout error.
 */
import type { DbGates } from "./gates.ts";
import type { GatedConnection, LockProbe, LockSnapshot, StatementHandle, Submission } from "./types.ts";

/** The lock wait is tear's to end: the server itself must never time one out. */
const MAX_LOCK_WAIT_TIMEOUT = 1_073_741_824;
const RAISE_LOCK_WAIT_TIMEOUT = `SET SESSION innodb_lock_wait_timeout = ${MAX_LOCK_WAIT_TIMEOUT}`;
const CONNECTION_CLOSING = "DbGates mysql2: the connection is closing";
const LOCK_WAIT_TIMEOUT_MESSAGE = "Lock wait timeout exceeded; try restarting transaction";

// Both views are live (never cached), and both are indexed by thread id, so polling stays cheap.
const ROW_LOCK_WAITS = [
  "SELECT r.PROCESSLIST_ID AS waiter, b.PROCESSLIST_ID AS holder",
  "FROM performance_schema.data_lock_waits w",
  "JOIN performance_schema.threads r ON r.THREAD_ID = w.REQUESTING_THREAD_ID",
  "JOIN performance_schema.threads b ON b.THREAD_ID = w.BLOCKING_THREAD_ID",
].join(" ");
const METADATA_LOCK_WAITS = [
  "SELECT t.PROCESSLIST_ID AS waiter",
  "FROM performance_schema.metadata_locks m",
  "JOIN performance_schema.threads t ON t.THREAD_ID = m.OWNER_THREAD_ID",
  "WHERE m.LOCK_STATUS = 'PENDING'",
].join(" ");

export interface Mysql2GateOptions {
  /**
   * An ungated mysql2 connection (callback or promise API) the gates use to watch lock waits and
   * end timed-out statements. Default: a fresh connection made from the client's own config.
   */
  readonly monitor?: unknown;
}

/** Routes every statement the client sends through `gates`; returns the same client (patched in place). */
export function gateMysql2<C>(client: C, gates: DbGates, opts: Mysql2GateOptions = {}): C {
  new Mysql2Gate(gates, opts.monitor).attach(client);
  return client;
}

// --- the mysql2 shapes this adapter uses ------------------------------------------------------

interface CoreConfig {
  readonly gracefulEnd?: boolean;
  readonly pool?: unknown;
  readonly stream?: unknown;
  readonly isServer?: unknown;
  readonly [key: string]: unknown;
}

interface CoreCommand {
  readonly constructor: Function;
  readonly sql?: string;
  readonly statement?: { readonly query?: string };
  onResult?: (error: unknown, ...rest: unknown[]) => void;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  emit(event: string, ...args: unknown[]): boolean;
}

interface CoreConnection {
  threadId: number | null;
  readonly config: CoreConfig;
  addCommand(command: CoreCommand): unknown;
  query(sql: string, callback: (error: unknown, rows?: unknown) => void): unknown;
  end(...args: unknown[]): unknown;
  destroy(): unknown;
  _realEnd?(...args: unknown[]): unknown;
  readonly _pool?: unknown;
}

interface ConnectionCtor {
  new (options: { config: CoreConfig }): CoreConnection;
}

interface CorePool {
  readonly config: Readonly<{ connectionConfig: CoreConfig }>;
  readonly _allConnections: { readonly length: number; get(index: number): CoreConnection | undefined };
  getConnection(callback: (error: unknown, connection?: CoreConnection) => void): unknown;
}

type Row = Readonly<Record<string, unknown>>;

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isFunction(value: unknown): value is (...args: never[]) => unknown {
  return typeof value === "function";
}

function isPool(value: unknown): value is CorePool {
  if (!isObject(value) || !isFunction(value.getConnection)) return false;
  const all = value._allConnections;
  return isObject(all) && isFunction(all.get) && typeof all.length === "number" && isObject(value.config);
}

function isConnection(value: unknown): value is CoreConnection {
  return (
    isObject(value) &&
    isFunction(value.addCommand) &&
    isFunction(value.query) &&
    ("threadId" in value) &&
    (typeof value.threadId === "number" || value.threadId === null)
  );
}

/** The core connection behind a promise wrapper, or the value itself when it is already core. */
function coreConnection(value: unknown): CoreConnection | undefined {
  if (isConnection(value)) return value;
  const inner = isObject(value) ? value.connection : undefined;
  return isConnection(inner) ? inner : undefined;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** The SQL a Query or Execute command carries (an Execute from a prepared statement keeps it on `statement`). */
function commandSql(command: CoreCommand): string | undefined {
  if (typeof command.sql === "string") return command.sql;
  const statement = command.statement;
  return typeof statement?.query === "string" ? statement.query : undefined;
}

function errorCodeOf(error: unknown): string | undefined {
  const code = isObject(error) ? error.code : undefined;
  return typeof code === "string" ? code : undefined;
}

/** The statement an error belongs to, as mysql2 puts it on every error it raises. */
function errorSqlOf(error: unknown): string | undefined {
  const sql = isObject(error) ? error.sql : undefined;
  return typeof sql === "string" ? sql : undefined;
}

/** mysql2's own lock-wait-timeout error: the same fields `Packet.asError` fills in. */
function lockWaitTimeout(sql: string | undefined): Error {
  const error = new Error(LOCK_WAIT_TIMEOUT_MESSAGE) as Error & Record<string, unknown>;
  error.code = "ER_LOCK_WAIT_TIMEOUT";
  error.errno = 1205;
  error.sqlState = "HY000";
  error.sqlMessage = LOCK_WAIT_TIMEOUT_MESSAGE;
  if (sql !== undefined) error.sql = sql;
  return error;
}

/** Delivers an error the way the command would get one: through its callback, or emitted. */
function failCommand(command: CoreCommand, error: Error): void {
  if (typeof command.onResult === "function") command.onResult(error);
  else command.emit("error", error);
  command.emit("end");
}

/** The class that builds a plain (non-pooled) connection: the one just above `BaseConnection`. */
function plainConnectionClass(connection: CoreConnection): ConnectionCtor | undefined {
  let ctor: unknown = connection.constructor;
  let below: unknown;
  while (typeof ctor === "function") {
    const prototype = (ctor as { readonly prototype?: object }).prototype;
    if (prototype !== undefined && Object.prototype.hasOwnProperty.call(prototype, "addCommand")) {
      return below as ConnectionCtor | undefined;
    }
    below = ctor;
    ctor = Object.getPrototypeOf(ctor);
  }
  return undefined;
}

/** A connection config of its own for the monitor: never the pool's config or its stream. */
function monitorConfig(config: CoreConfig): CoreConfig {
  const options: Record<string, unknown> = { ...config };
  delete options.pool;
  delete options.stream;
  delete options.isServer;
  return options as CoreConfig;
}

function runQuery(connection: CoreConnection, sql: string): Promise<unknown> {
  return new Promise<unknown>((resolve, reject) => {
    connection.query(sql, (error, rows) => {
      if (error !== null && error !== undefined) reject(error instanceof Error ? error : new Error(String(error)));
      else resolve(rows);
    });
  });
}

function rowsOf(value: unknown): ReadonlyArray<Row> {
  return Array.isArray(value) ? value.filter((row): row is Row => isObject(row)) : [];
}

/** Whether a connection's end() would only release it back to its pool. */
function isPoolRelease(connection: CoreConnection): boolean {
  return connection._pool !== undefined && connection._pool !== null && connection.config.gracefulEnd !== true;
}

// --- the gate ---------------------------------------------------------------------------------

/** One `gateMysql2` call: patches every physical connection of one client and probes the server. */
class Mysql2Gate {
  private readonly gates: DbGates;
  private readonly monitorOption: unknown;
  private readonly patched = new WeakSet<object>();
  private config: CoreConfig | undefined;
  private connectionClass: ConnectionCtor | undefined;
  private readonly probe: LockProbe;

  constructor(gates: DbGates, monitor: unknown) {
    this.gates = gates;
    this.monitorOption = monitor;
    this.probe = this.makeProbe();
  }

  /** Patches the connection or pool the client is (or wraps), in place. */
  attach(client: unknown): void {
    const wrappedPool = isObject(client) ? client.pool : undefined;
    const pool = isPool(client) ? client : isPool(wrappedPool) ? wrappedPool : undefined;
    if (pool !== undefined) {
      this.attachPool(pool);
      return;
    }
    const connection = coreConnection(client);
    if (connection !== undefined) {
      this.patch(connection);
      return;
    }
    throw new Error("gateMysql2: expected a mysql2 Pool, PromisePool, Connection or PromiseConnection");
  }

  private attachPool(pool: CorePool): void {
    this.config ??= pool.config.connectionConfig;
    for (let index = 0; index < pool._allConnections.length; index++) {
      const connection = pool._allConnections.get(index);
      if (connection !== undefined) this.patch(connection);
    }
    const getConnection = pool.getConnection;
    pool.getConnection = (callback: (error: unknown, connection?: CoreConnection) => void): unknown => {
      const before = pool._allConnections.length;
      let settleHandshake: () => void = () => {};
      const handshake = new Promise<void>((resolve) => {
        settleHandshake = resolve;
      });
      const done = (error: unknown, connection?: CoreConnection): void => {
        try {
          if ((error === null || error === undefined) && connection !== undefined) this.patch(connection);
        } finally {
          settleHandshake();
          callback(error, connection);
        }
      };
      const out = getConnection.call(pool, done);
      // A connection this call created is handed out only after its handshake, so it is patched
      // here and the handshake is tracked: no choice point runs while the connection is opening. A
      // wait for a free connection is not a handshake, and tracking it would deadlock quiet.
      if (pool._allConnections.length > before) {
        const created = pool._allConnections.get(before);
        const name = created === undefined ? undefined : this.patch(created);
        if (name !== undefined) this.gates.track(`connect ${name}`, handshake);
      }
      return out;
    };
  }

  /** Patches one physical connection; returns its gate name, or undefined when already patched. */
  private patch(connection: CoreConnection): string | undefined {
    if (this.patched.has(connection)) return undefined;
    this.patched.add(connection);
    this.config ??= connection.config;
    this.connectionClass ??= plainConnectionClass(connection);

    const gated = this.gates.connection({
      serverId: () => (connection.threadId === null ? undefined : String(connection.threadId)),
      probe: this.probe,
    });

    // Housekeeping the connection needs before any statement is gated, sent through the original
    // method so it is not itself a choice point, and tracked as real I/O.
    let sessionError: Error | undefined;
    const session = new Promise<void>((resolve) => {
      connection.query(RAISE_LOCK_WAIT_TIMEOUT, (error) => {
        if (error !== null && error !== undefined) {
          sessionError = new Error(`gateMysql2: could not raise innodb_lock_wait_timeout: ${messageOf(error)}`);
        }
        resolve();
      });
    });
    this.gates.track(`session ${gated.name}`, session);

    const addCommand = connection.addCommand;
    connection.addCommand = (command: CoreCommand): unknown =>
      this.command(connection, gated, addCommand, command, () => sessionError);

    this.wrapTeardown(connection, gated, addCommand);
    return gated.name;
  }

  /**
   * One command: a gated statement is submitted to the gates and sent only when tear picks it; any
   * other command (prepare, ping, quit, close-statement, change-user, reset) is sent as soon as it
   * reaches the head of its connection, still in order.
   */
  private command(
    connection: CoreConnection,
    gated: GatedConnection,
    addCommand: CoreConnection["addCommand"],
    command: CoreCommand,
    sessionError: () => Error | undefined,
  ): unknown {
    const failed = sessionError();
    if (failed !== undefined) {
      failCommand(command, failed);
      return command;
    }
    const sql = commandSql(command);
    const isStatement = (command.constructor.name === "Query" || command.constructor.name === "Execute") && sql !== undefined;

    let handle: StatementHandle | undefined;
    let finishedBeforeSend = false;
    let finishedError: string | undefined;
    const adapter: StatementHandle = {
      done: (error?: string) => {
        if (handle === undefined) {
          finishedBeforeSend = true;
          finishedError = error;
        } else {
          handle.done(error);
        }
      },
      timedOut: () => handle !== undefined && handle.timedOut(),
    };

    let errorCode: string | undefined;
    // The gates end a stuck statement with KILL QUERY, which the server answers with
    // ER_QUERY_INTERRUPTED; the app sees the lock-wait timeout its driver would have raised.
    if (typeof command.onResult === "function") {
      const onResult = command.onResult;
      command.onResult = (error: unknown, ...rest: unknown[]) => {
        errorCode = errorCodeOf(error);
        if (error !== null && error !== undefined && adapter.timedOut()) {
          error = lockWaitTimeout(errorSqlOf(error) ?? sql);
        }
        onResult.call(command, error, ...rest);
      };
    } else {
      const emit = command.emit;
      command.emit = (event: string, ...args: unknown[]): boolean => {
        if (event === "error") {
          errorCode = errorCodeOf(args[0]);
          if (adapter.timedOut()) args[0] = lockWaitTimeout(errorSqlOf(args[0]) ?? sql);
        }
        return emit.call(command, event, ...args);
      };
    }
    command.once("end", () => adapter.done(errorCode));

    const submission: Submission = {
      sql,
      gated: isStatement,
      send: () => {
        addCommand.call(connection, command);
      },
      fail: (error) => failCommand(command, error),
    };
    handle = gated.submit(submission);
    if (finishedBeforeSend) handle.done(finishedError);
    return command;
  }

  /**
   * Ending or destroying a connection fails its queued statements here, not inside mysql2: a
   * statement parked by the gates would otherwise leave pool.end() waiting for the Quit behind it.
   * Commands the teardown itself adds (Quit) go straight to mysql2 again.
   */
  private wrapTeardown(connection: CoreConnection, gated: GatedConnection, addCommand: CoreConnection["addCommand"]): void {
    let closing = false;
    const close = (): void => {
      if (closing) return;
      closing = true;
      connection.addCommand = addCommand;
      gated.close(new Error(CONNECTION_CLOSING));
    };
    const end = connection.end;
    connection.end = (...args: unknown[]): unknown => {
      // A pooled connection's end() only releases it back (unless gracefulEnd); it is not teardown.
      if (!isPoolRelease(connection)) close();
      return end.apply(connection, args);
    };
    const destroy = connection.destroy;
    connection.destroy = (): unknown => {
      close();
      return destroy.call(connection);
    };
    if (typeof connection._realEnd === "function") {
      const realEnd = connection._realEnd;
      connection._realEnd = (...args: unknown[]): unknown => {
        close();
        return realEnd.apply(connection, args);
      };
    }
  }

  // --- the server-side view -------------------------------------------------------------------

  private makeProbe(): LockProbe {
    let monitor: CoreConnection | null = null;
    let owned = false;
    let closing = false;
    let pending = 0;
    const release = (): void => {
      const current = monitor;
      monitor = null;
      if (owned && current !== null) {
        try {
          current.destroy();
        } catch {
          // Best effort: the monitor exists only to observe.
        }
      }
      owned = false;
    };
    const open = (): CoreConnection => {
      if (monitor !== null) return monitor;
      if (this.monitorOption !== undefined) {
        const connection = coreConnection(this.monitorOption);
        if (connection === undefined) throw new Error("gateMysql2: options.monitor is not a mysql2 connection");
        monitor = connection;
        owned = false;
        return connection;
      }
      const config = this.config;
      const Connection = this.connectionClass;
      if (config === undefined || Connection === undefined) {
        throw new Error("gateMysql2: no mysql2 connection to build a lock monitor from (pass options.monitor)");
      }
      monitor = new Connection({ config: monitorConfig(config) });
      owned = true;
      return monitor;
    };
    const work = <T>(operation: () => Promise<T>): Promise<T> => {
      pending++;
      const promise = Promise.resolve().then(operation);
      const finish = (): void => {
        pending--;
        if (closing && pending === 0) release();
      };
      promise.then(finish, finish);
      return promise;
    };
    const snapshotOn = async (connection: CoreConnection): Promise<LockSnapshot> => {
      let rows: ReadonlyArray<Row>;
      let metadata: ReadonlyArray<Row>;
      try {
        [rows, metadata] = await Promise.all([
          runQuery(connection, ROW_LOCK_WAITS).then(rowsOf),
          runQuery(connection, METADATA_LOCK_WAITS).then(rowsOf),
        ]);
      } catch (error) {
        throw new Error(`gateMysql2: cannot read performance_schema to see lock waits: ${messageOf(error)}`);
      }
      const waiting = new Set<string>();
      const edges: Array<readonly [string, string]> = [];
      for (const row of [...rows, ...metadata]) {
        const waiter = row.waiter;
        if (waiter === null || waiter === undefined) continue;
        waiting.add(String(waiter));
        const holder = row.holder;
        if (holder !== null && holder !== undefined) edges.push([String(waiter), String(holder)]);
      }
      return { waiting, edges };
    };
    return {
      snapshot: () => work(() => snapshotOn(open())),
      interrupt: (serverId) =>
        work(async () => {
          if (!/^[1-9][0-9]*$/.test(serverId)) {
            throw new Error(`gateMysql2: refusing to KILL QUERY a connection id that is not a number: ${serverId}`);
          }
          await runQuery(open(), `KILL QUERY ${serverId}`);
        }),
      close: () => {
        if (closing) return;
        closing = true;
        // Let a KILL QUERY started by the teardown reach the server before the monitor goes.
        if (pending === 0) release();
      },
    };
  }
}

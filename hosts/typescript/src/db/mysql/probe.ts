/**
 * The lock probe the proxy's gates poll: `performance_schema` reads scoped to this proxy's own
 * upstream sessions, through one monitor session of its own.
 *
 * A host process owns its server, but a probe that asked the server about every wait would still
 * see another trial's connections (plan problem 5). So the adapter registers each upstream session
 * with `track` as it opens; a snapshot maps the server's `THREAD_ID`s back to those sessions and
 * drops every other wait. Waits are read from the whole tables and filtered here: a filter on
 * `LOCK_STATUS` is flat, while an `IN`-list of connection ids costs ~60 µs per id (spike S2).
 *
 * Row and gap waits are `data_locks` rows with `LOCK_STATUS = 'WAITING'`; `data_lock_waits` only
 * supplies the holder edge. Metadata waits (ALTER, DROP, GET_LOCK) are `metadata_locks` rows with
 * `LOCK_STATUS = 'PENDING'`; they have no holder to report, and a lone PENDING row is not a wait
 * by itself: under load a plain SELECT's request can be sampled or left PENDING with nothing
 * blocking it, so one counts only against a conflicting lock that two consecutive snapshots see.
 *
 * A monitor that dies is reopened on the next operation. `interrupt` waits for the `KILL QUERY`'s
 * own OK before it resolves: sending the victim's next command earlier lets the kill hit that
 * command instead (spike S3).
 */
import { MysqlServerError, type MysqlClient } from "./client.ts";
import type { LockProbe, LockSnapshot } from "../types.ts";

/** The session type `connectMysql` returns (see ./client.ts). */
export type MysqlSession = MysqlClient;

export interface ScopedLockProbe extends LockProbe {
  /** Starts watching an upstream session (its server connection id, as a string). Resolves once its THREAD_ID is known. */
  track(serverId: string): Promise<void>;
  /** Stops watching it (the session closed). */
  untrack(serverId: string): void;
}

export interface ScopedLockProbeOptions {
  /** Opens a monitor session; called lazily, and again whenever the previous one died. */
  readonly connect: () => Promise<MysqlSession>;
}

const CLOSED = "scopedLockProbe: the probe is closed";
const CONNECTION_ID = /^[1-9][0-9]*$/;

// Every row of these views is read and filtered in TypeScript (spike S2: the IN-list form is per-id
// expensive, while these are flat whatever the schema or pool size).
//
// A waiting row is attributed through the transaction's own GRANTED TABLE intention lock: InnoDB
// takes that lock before any record lock, on the transaction's own thread, and never converts a
// table lock on another thread. It must not use the transaction's record locks: after an implicit
// lock is converted, InnoDB stamps the holder's new record lock (and data_lock_waits'
// BLOCKING_THREAD_ID) with the *colliding* session's THREAD_ID (spike S2), which would report an
// innocent session waiting. DISTINCT keeps one row per transaction, not one per granted lock.
// information_schema.innodb_trx names the right connection too, but it is served from a ~100 ms
// cache, so a transaction that has just started waiting can be missing and one that has finished
// can still be listed; that cache must never decide what is waiting now.
const WAITING_ROWS =
  "SELECT DISTINCT COALESCE(g.THREAD_ID, l.THREAD_ID) FROM performance_schema.data_locks l " +
  "LEFT JOIN performance_schema.data_locks g ON g.ENGINE_TRANSACTION_ID = l.ENGINE_TRANSACTION_ID " +
  "AND g.LOCK_STATUS = 'GRANTED' AND g.LOCK_TYPE = 'TABLE' " +
  "WHERE l.LOCK_STATUS = 'WAITING'";
// The whole view: PENDING requests are judged in metadataWaits() against the GRANTED locks and
// earlier pending requests on the same object, and debounced across snapshots.
const METADATA_LOCKS =
  "SELECT OWNER_THREAD_ID, OBJECT_TYPE, OBJECT_SCHEMA, OBJECT_NAME, COLUMN_NAME, LOCK_TYPE, LOCK_STATUS " +
  "FROM performance_schema.metadata_locks WHERE LOCK_STATUS IN ('PENDING', 'GRANTED')";
// Both sides of an edge are attributed the same way: the transaction's own granted TABLE locks.
const WAIT_EDGES =
  "SELECT DISTINCT COALESCE(gr.THREAD_ID, w.REQUESTING_THREAD_ID), COALESCE(gb.THREAD_ID, w.BLOCKING_THREAD_ID) " +
  "FROM performance_schema.data_lock_waits w " +
  "LEFT JOIN performance_schema.data_locks gr ON gr.ENGINE_TRANSACTION_ID = w.REQUESTING_ENGINE_TRANSACTION_ID " +
  "AND gr.LOCK_STATUS = 'GRANTED' AND gr.LOCK_TYPE = 'TABLE' " +
  "LEFT JOIN performance_schema.data_locks gb ON gb.ENGINE_TRANSACTION_ID = w.BLOCKING_ENGINE_TRANSACTION_ID " +
  "AND gb.LOCK_STATUS = 'GRANTED' AND gb.LOCK_TYPE = 'TABLE'";

/**
 * The namespaces mdl.cc locks with its scoped strategy (the rest use the per-object strategy):
 * GLOBAL, TABLESPACE, SCHEMA, COMMIT, BACKUP_LOCK, RESOURCE_GROUPS, FOREIGN_KEY and
 * CHECK_CONSTRAINT, spelled as performance_schema spells them.
 */
const SCOPED_OBJECTS = new Set([
  "GLOBAL",
  "COMMIT",
  "TABLESPACE",
  "BACKUP LOCK",
  "SCHEMA",
  "RESOURCE_GROUPS",
  "FOREIGN KEY",
  "CHECK CONSTRAINT",
]);

// mdl.cc's m_granted_incompatible: the granted lock types a request type cannot share an object
// with. Indexed by the requested type, which is how performance_schema spells it.
const OBJECT_GRANTED: Readonly<Record<string, readonly string[]>> = {
  INTENTION_EXCLUSIVE: [],
  SHARED: ["EXCLUSIVE"],
  SHARED_HIGH_PRIO: ["EXCLUSIVE"],
  SHARED_READ: ["EXCLUSIVE", "SHARED_NO_READ_WRITE"],
  SHARED_WRITE: ["EXCLUSIVE", "SHARED_NO_READ_WRITE", "SHARED_NO_WRITE", "SHARED_READ_ONLY"],
  SHARED_WRITE_LOW_PRIO: ["EXCLUSIVE", "SHARED_NO_READ_WRITE", "SHARED_NO_WRITE", "SHARED_READ_ONLY"],
  SHARED_UPGRADABLE: ["EXCLUSIVE", "SHARED_NO_READ_WRITE", "SHARED_NO_WRITE", "SHARED_UPGRADABLE"],
  SHARED_READ_ONLY: ["EXCLUSIVE", "SHARED_NO_READ_WRITE", "SHARED_WRITE_LOW_PRIO", "SHARED_WRITE"],
  SHARED_NO_WRITE: [
    "EXCLUSIVE",
    "SHARED_NO_READ_WRITE",
    "SHARED_NO_WRITE",
    "SHARED_UPGRADABLE",
    "SHARED_WRITE_LOW_PRIO",
    "SHARED_WRITE",
  ],
  SHARED_NO_READ_WRITE: [
    "EXCLUSIVE",
    "SHARED_NO_READ_WRITE",
    "SHARED_NO_WRITE",
    "SHARED_READ_ONLY",
    "SHARED_UPGRADABLE",
    "SHARED_WRITE_LOW_PRIO",
    "SHARED_WRITE",
    "SHARED_READ",
  ],
  EXCLUSIVE: [
    "EXCLUSIVE",
    "SHARED_NO_READ_WRITE",
    "SHARED_NO_WRITE",
    "SHARED_READ_ONLY",
    "SHARED_UPGRADABLE",
    "SHARED_WRITE_LOW_PRIO",
    "SHARED_WRITE",
    "SHARED_READ",
    "SHARED_HIGH_PRIO",
    "SHARED",
  ],
};
// mdl.cc's m_waiting_incompatible[0]: the pending request types a request must queue behind.
const OBJECT_WAITING: Readonly<Record<string, readonly string[]>> = {
  INTENTION_EXCLUSIVE: [],
  SHARED: ["EXCLUSIVE"],
  SHARED_HIGH_PRIO: [],
  SHARED_READ: ["EXCLUSIVE", "SHARED_NO_READ_WRITE"],
  SHARED_WRITE: ["EXCLUSIVE", "SHARED_NO_READ_WRITE", "SHARED_NO_WRITE"],
  SHARED_WRITE_LOW_PRIO: ["EXCLUSIVE", "SHARED_NO_READ_WRITE", "SHARED_NO_WRITE", "SHARED_READ_ONLY"],
  SHARED_UPGRADABLE: ["EXCLUSIVE"],
  SHARED_READ_ONLY: ["EXCLUSIVE", "SHARED_NO_READ_WRITE", "SHARED_WRITE"],
  SHARED_NO_WRITE: ["EXCLUSIVE"],
  SHARED_NO_READ_WRITE: ["EXCLUSIVE"],
  EXCLUSIVE: [],
};
// The scoped matrix only knows INTENTION_EXCLUSIVE, SHARED and EXCLUSIVE.
const SCOPED_GRANTED: Readonly<Record<string, readonly string[]>> = {
  INTENTION_EXCLUSIVE: ["EXCLUSIVE", "SHARED"],
  SHARED: ["EXCLUSIVE", "INTENTION_EXCLUSIVE"],
  EXCLUSIVE: ["EXCLUSIVE", "SHARED", "INTENTION_EXCLUSIVE"],
};
const SCOPED_WAITING: Readonly<Record<string, readonly string[]>> = {
  INTENTION_EXCLUSIVE: ["EXCLUSIVE", "SHARED"],
  SHARED: ["EXCLUSIVE"],
  EXCLUSIVE: [],
};

/** One `metadata_locks` row. */
interface MetadataLock {
  /** One request's identity across snapshots: thread, object, column and type. */
  readonly key: string;
  /** The object the request is for: object type, schema, name and column. */
  readonly object: string;
  readonly objectType: string;
  readonly thread: number;
  readonly type: string;
  readonly status: "PENDING" | "GRANTED";
}

/** One monitor session's lifecycle: idle, opening, open, or closed for good. */
type MonitorState =
  | { readonly phase: "idle" }
  | { readonly phase: "opening"; readonly done: Promise<MysqlSession> }
  | { readonly phase: "open"; readonly session: MysqlSession }
  | { readonly phase: "closed" };

/** Creates a probe; sugar for `new ScopedProbe(opts.connect)`. */
export function scopedLockProbe(opts: ScopedLockProbeOptions): ScopedLockProbe {
  return new ScopedProbe(opts.connect);
}

class ScopedProbe implements ScopedLockProbe {
  private readonly connect: () => Promise<MysqlSession>;
  private state: MonitorState = { phase: "idle" };
  /** Server connection id → `performance_schema.threads.THREAD_ID`. */
  private readonly threadOf = new Map<string, number>();
  /** The reverse map, for attributing a snapshot's thread ids to server connections. */
  private readonly serverOf = new Map<number, string>();
  /** The PENDING metadata requests the previous snapshot saw, by `MetadataLock.key`. */
  private metadata: ReadonlySet<string> = new Set();
  /** Monitor operations run one at a time: a track is visible before the statement it makes room for. */
  private chain: Promise<unknown> = Promise.resolve();
  /** Sessions whose track is still resolving their THREAD_ID, keyed to a cancellation token. */
  private readonly tracking = new Map<string, { cancelled: boolean }>();
  private closing = false;
  private pending = 0;

  constructor(connect: () => Promise<MysqlSession>) {
    this.connect = connect;
  }

  track(serverId: string): Promise<void> {
    if (!CONNECTION_ID.test(serverId)) {
      return Promise.reject(new Error(`scopedLockProbe: "${serverId}" is not a server connection id`));
    }
    if (this.threadOf.has(serverId)) return Promise.resolve();
    const pending = { cancelled: false };
    this.tracking.set(serverId, pending);
    return this.operation(async (session) => {
      if (pending.cancelled) return;
      const result = await session.query(
        `SELECT THREAD_ID FROM performance_schema.threads WHERE PROCESSLIST_ID = ${serverId}`,
      );
      // The session closed while its thread id was resolving: never start watching it.
      if (pending.cancelled) return;
      const threadId = threadIdOf(result.rows[0]?.[0]);
      if (threadId === null) {
        throw new Error(`scopedLockProbe: no performance_schema thread for connection ${serverId}`);
      }
      this.threadOf.set(serverId, threadId);
      this.serverOf.set(threadId, serverId);
    }).finally(() => {
      if (this.tracking.get(serverId) === pending) this.tracking.delete(serverId);
    });
  }

  untrack(serverId: string): void {
    const pending = this.tracking.get(serverId);
    if (pending !== undefined) {
      pending.cancelled = true;
      this.tracking.delete(serverId);
    }
    const threadId = this.threadOf.get(serverId);
    if (threadId === undefined) return;
    this.threadOf.delete(serverId);
    this.serverOf.delete(threadId);
  }

  snapshot(): Promise<LockSnapshot> {
    return this.operation(async (session) => {
      const rows = await session.query(WAITING_ROWS);
      const metadata = await session.query(METADATA_LOCKS);
      const waits = await session.query(WAIT_EDGES);

      const waiting = new Set<string>();
      for (const row of rows.rows) {
        const threadId = threadIdOf(row[0]);
        const serverId = threadId === null ? undefined : this.serverOf.get(threadId);
        if (serverId !== undefined) waiting.add(serverId);
      }
      for (const threadId of this.metadataWaits(metadata.rows)) {
        const serverId = this.serverOf.get(threadId);
        if (serverId !== undefined) waiting.add(serverId);
      }

      const edges: Array<readonly [string, string]> = [];
      const seen = new Set<string>();
      for (const row of waits.rows) {
        const waiterThread = threadIdOf(row[0]);
        const holderThread = threadIdOf(row[1]);
        const waiter = waiterThread === null ? undefined : this.serverOf.get(waiterThread);
        const holder = holderThread === null ? undefined : this.serverOf.get(holderThread);
        if (waiter === undefined || holder === undefined || waiter === holder) continue;
        const key = `${waiter}>${holder}`;
        if (seen.has(key)) continue;
        seen.add(key);
        edges.push([waiter, holder]);
      }
      return { waiting, edges };
    });
  }

  /**
   * The threads whose PENDING metadata request is a wait. A request counts once the previous
   * snapshot saw the same request PENDING and another session conflicts with it: a GRANTED lock on
   * the object whose type the request cannot share, or an earlier PENDING request it must queue
   * behind. The debounce keeps a transient or stale PENDING row of a plain SELECT from counting.
   */
  private metadataWaits(rows: ReadonlyArray<readonly (string | null)[]>): number[] {
    const pending: MetadataLock[] = [];
    const keys = new Set<string>();
    const byObject = new Map<string, MetadataLock[]>();
    for (const row of rows) {
      const lock = metadataLockOf(row);
      if (lock === null) continue;
      if (lock.status === "PENDING") {
        pending.push(lock);
        keys.add(lock.key);
      }
      const group = byObject.get(lock.object);
      if (group === undefined) byObject.set(lock.object, [lock]);
      else group.push(lock);
    }
    const prior = this.metadata;
    this.metadata = keys;

    const threads: number[] = [];
    for (const lock of pending) {
      if (!prior.has(lock.key)) continue;
      const group = byObject.get(lock.object) ?? [];
      const blocked = group.some(
        (other) =>
          other.thread !== lock.thread &&
          (other.status === "GRANTED"
            ? incompatibleLock(lock, other, "granted")
            : prior.has(other.key) && incompatibleLock(lock, other, "waiting")),
      );
      if (blocked) threads.push(lock.thread);
    }
    return threads;
  }

  interrupt(serverId: string): Promise<void> {
    if (!CONNECTION_ID.test(serverId)) {
      return Promise.reject(
        new Error(`scopedLockProbe: refusing to KILL QUERY a connection id that is not a number: ${serverId}`),
      );
    }
    return this.operation(async (session) => {
      // The OK is the signal that the server has processed the kill: only then may the gates send
      // the victim's next command (spike S3: without it, 59% of next statements were hit).
      await session.query(`KILL QUERY ${serverId}`);
    });
  }

  close(): void {
    if (this.closing) return;
    this.closing = true;
    if (this.pending === 0) this.release();
  }

  /** Serializes and counts one monitor operation, reopening the monitor if the session died. */
  private operation<T>(work: (session: MysqlSession) => Promise<T>): Promise<T> {
    this.pending++;
    const result = this.serial(() => this.attempt(work));
    const finish = (): void => {
      this.pending--;
      if (this.closing && this.pending === 0) this.release();
    };
    result.then(finish, finish);
    return result;
  }

  private serial<T>(work: () => Promise<T>): Promise<T> {
    const result = this.chain.then(work, work);
    this.chain = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  private async attempt<T>(work: (session: MysqlSession) => Promise<T>): Promise<T> {
    const session = await this.session();
    try {
      return await work(session);
    } catch (error) {
      // A server error means the monitor is alive and answered; anything else is its connection
      // dying (the server restarted, the socket closed), so reopen once and retry.
      if (error instanceof MysqlServerError || this.closing) throw error;
      await this.discard();
      return work(await this.session());
    }
  }

  private async session(): Promise<MysqlSession> {
    const state = this.state;
    if (state.phase === "open") return state.session;
    if (state.phase === "closed" || this.closing) throw new Error(CLOSED);
    if (state.phase === "opening") return state.done;

    const done = this.connect();
    this.state = { phase: "opening", done };
    try {
      const session = await done;
      if (this.closing) {
        this.state = { phase: "closed" };
        await closeQuietly(session);
        throw new Error(CLOSED);
      }
      this.state = { phase: "open", session };
      return session;
    } catch (error) {
      if (this.state.phase === "opening" && this.state.done === done) this.state = { phase: "idle" };
      throw error;
    }
  }

  private async discard(): Promise<void> {
    const state = this.state;
    this.state = { phase: "idle" };
    if (state.phase === "open") await closeQuietly(state.session);
  }

  /** Ends the monitor once the operations that were in flight have finished. */
  private release(): void {
    const state = this.state;
    this.state = { phase: "closed" };
    if (state.phase === "open") void closeQuietly(state.session);
  }
}

function threadIdOf(value: string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const threadId = Number(value);
  return Number.isInteger(threadId) && threadId > 0 ? threadId : null;
}

function metadataLockOf(row: readonly (string | null)[]): MetadataLock | null {
  const thread = threadIdOf(row[0]);
  const objectType = row[1];
  const type = row[5];
  const status = row[6];
  if (thread === null || objectType === null || type === null) return null;
  if (status !== "PENDING" && status !== "GRANTED") return null;
  const schema = row[2] ?? "";
  const name = row[3] ?? "";
  // A COLUMN STATISTICS lock is on one column of a table: two columns conflict independently.
  const column = row[4] ?? "";
  return {
    key: `${thread}|${objectType}|${schema}|${name}|${column}|${type}`,
    object: `${objectType}|${schema}|${name}|${column}`,
    objectType,
    thread,
    type,
    status,
  };
}

/** Whether `request` must wait for `held`, in the namespace `request`'s object belongs to. */
function incompatibleLock(request: MetadataLock, held: MetadataLock, state: "granted" | "waiting"): boolean {
  const scoped = SCOPED_OBJECTS.has(request.objectType);
  const matrix = scoped
    ? state === "granted"
      ? SCOPED_GRANTED
      : SCOPED_WAITING
    : state === "granted"
      ? OBJECT_GRANTED
      : OBJECT_WAITING;
  return matrix[request.type]?.includes(held.type) ?? false;
}

async function closeQuietly(session: MysqlSession): Promise<void> {
  try {
    await session.close();
  } catch {
    // Best effort: the monitor only observes.
  }
}

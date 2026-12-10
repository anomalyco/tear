/**
 * The public MySQL proxy host: one owned `mysqld` per host process, one gated listener and one
 * ungated (admin) listener whose ports stay put for the life of the host, and a fresh set of gates
 * and a reset database per trial.
 *
 * `mysqlServer()` is lazy: the first `trial()` starts the server (running the setup callback once
 * against the template database), and every later `trial()` closes the previous one, resets the
 * app's database to the template, and binds fresh gates to the gated listener. The app connects to
 * `trial.url`; seeding and observation use `trial.adminUrl` or `trial.query`, which never become a
 * choice point. Return `trial.gates` from the host's scheduler.
 */
import { randomBytes } from "node:crypto";
import { declareExtraProcesses } from "../../processes.ts";
import { DbGates, type DbGatesOptions } from "../gates.ts";
import { connectMysql, type MysqlClient, type MysqlQueryResult } from "./client.ts";
import { scopedLockProbe, type ScopedLockProbe } from "./probe.ts";
import { MysqlProxyListener } from "./proxy.ts";
import { MysqlServer, type MysqlSetupTarget } from "./server.ts";

/** What the setup callback is given: an ungated URL into the template database, and its details. */
export interface MysqlTrialTarget {
  /** An ungated URL to the template database, for the app's migrations. */
  readonly url: string;
  readonly socketPath: string;
  readonly user: string;
  readonly database: string;
}

export interface MysqlHostOptions {
  /** Builds the template database once per host (the app's migrations and seed data). */
  readonly setup?: (target: MysqlTrialTarget) => Promise<void>;
  /** The database each trial gets (default `app`). */
  readonly database?: string;
  /** The account the app and the host log in as (default `root`). */
  readonly user?: string;
  /** Gate options shared by every trial (a trial may add its own). */
  readonly gates?: DbGatesOptions;
  /** Path to `mysqld`; defaults to `TEAR_MYSQLD`, then `mysqld` on `PATH`. */
  readonly binary?: string;
  /**
   * Extra `mysqld` arguments, appended last so they override tear's defaults (for example a bigger
   * `--innodb_buffer_pool_size`, or a smaller `--innodb_redo_log_capacity`). Default: none.
   */
  readonly mysqldArgs?: readonly string[];
  /**
   * Opt-in cross-process template cache key: a string you derive from what `setup` builds, such
   * as a hash of the migrations. The first host process with this key runs `setup` once and saves
   * the datadir (template database included); concurrent and later host processes with the same
   * key copy it instead of re-running `setup`. Change the key when the migrations change.
   * Default: no cache, every host process runs `setup`.
   */
  readonly templateKey?: string;
}

export interface MysqlTrialOptions {
  readonly gates?: DbGatesOptions;
}

/** One trial's app-facing endpoints and scheduler. */
export interface MysqlTrial {
  /** What the app connects to: the gated listener. */
  readonly url: string;
  /** The same database through the ungated listener (seeding, observation). */
  readonly adminUrl: string;
  /** The scheduler to return from the host's `scheduler`. */
  readonly gates: DbGates;
  /** An ungated query against the trial database (never a choice point). */
  query(sql: string): Promise<MysqlQueryResult>;
  /** Ends the trial's client connections, tears the gates down, and releases the probe. */
  close(): Promise<void>;
  /**
   * Drops the trial's client connections and retires their upstream sessions, without tearing the
   * gates down. Idempotent. The engine calls it through the trial's gates before the host's
   * `close`, so an app pool waiting on a blocked statement can finish instead of hanging.
   */
  abort(): Promise<void>;
}

const DEFAULT_DATABASE = "app";
const DEFAULT_USER = "root";

/** Makes a lazy MySQL proxy host; sugar for `new MysqlHost(opts)`. */
export function mysqlServer(options: MysqlHostOptions = {}): MysqlHost {
  return new MysqlHost(options);
}

export class MysqlHost {
  private readonly options: MysqlHostOptions;
  private server: MysqlServer | null = null;
  private gated: MysqlProxyListener | null = null;
  private admin: MysqlProxyListener | null = null;
  private starting: Promise<void> | null = null;
  private current: MysqlTrialSession | null = null;
  /** The password the app must send to both listeners, generated once per host process. */
  private readonly secret = randomBytes(24).toString("base64url");

  constructor(options: MysqlHostOptions = {}) {
    this.options = options;
    // The owned mysqld: describe reports the tests this process serves as two processes, so a
    // planner runs half as many of them at once.
    declareExtraProcesses(1);
  }

  get database(): string {
    return this.options.database ?? DEFAULT_DATABASE;
  }

  get user(): string {
    return this.options.user ?? DEFAULT_USER;
  }

  /**
   * Opens a trial: closes a previous one, resets the database to the template, ensures the app's
   * account exists, and binds fresh gates to the gated listener.
   */
  async trial(options: MysqlTrialOptions = {}): Promise<MysqlTrial> {
    await this.start();
    const server = this.requireServer();
    if (this.current !== null) await this.current.close();
    await server.ensureUser(this.user);
    await server.resetDatabase(this.database);

    const gates = new DbGates({ ...this.options.gates, ...options.gates });
    const probe = scopedLockProbe({
      connect: () => connectMysql({ socketPath: server.socketPath, user: this.user }),
    });
    const trial = new MysqlTrialSession(this, {
      gates,
      probe,
      database: this.database,
      user: this.user,
      socketPath: server.socketPath,
      url: this.urlFor(this.gated!, this.database),
      adminUrl: this.urlFor(this.admin!, this.database),
    });
    this.gated!.beginTrial({ gates, probe });
    this.current = trial;
    trial.registerAbort();
    return trial;
  }

  /** Stops the listeners and the owned server (idempotent). */
  async close(): Promise<void> {
    if (this.current !== null) await this.current.close();
    const listeners = [this.gated, this.admin];
    this.gated = null;
    this.admin = null;
    await Promise.all(listeners.map((listener) => listener?.close() ?? Promise.resolve()));
    const server = this.server;
    this.server = null;
    this.starting = null;
    await server?.stop();
  }

  /** The trial's own teardown: app connections first, then the gates and the probe. */
  async closeTrial(trial: MysqlTrialSession): Promise<void> {
    // An abort that is still retiring sessions owns the trial's KILLs; closing now would race them
    // into the next trial's reset.
    await trial.awaitAbort();
    if (this.current !== trial) {
      await trial.release();
      return;
    }
    this.current = null;
    // The admin listener is ungated but its clients still belong to the trial: none may linger.
    const sessions = [...(this.gated?.endTrial() ?? []), ...(this.admin?.endTrial() ?? [])];
    trial.gates.teardown();
    trial.probe.close();
    await trial.release();
    // Nothing the finished trial opened may survive into the next one: a leftover lock wait would
    // be observed as this trial's, and its decisions would change on replay.
    await this.requireServer().retireSessions(sessions);
  }

  /** Drops the trial's client connections now, so an app pool ending at a failed step cannot hang. */
  async abortTrial(trial: MysqlTrialSession): Promise<void> {
    if (this.current !== trial) return;
    const sessions = [...(this.gated?.endTrial() ?? []), ...(this.admin?.endTrial() ?? [])];
    try {
      await this.requireServer().retireSessions(sessions);
    } catch {
      // Aborting is best-effort: the failure that triggered it is the one worth reporting.
    }
  }

  private async start(): Promise<void> {
    if (this.server !== null) return;
    if (this.starting !== null) return this.starting;
    this.starting = this.launch();
    try {
      await this.starting;
    } catch (error) {
      this.starting = null;
      throw error;
    }
  }

  private async launch(): Promise<void> {
    const password = (): string => this.secret;
    const gated = new MysqlProxyListener({
      socketPath: () => this.requireServer().socketPath,
      password,
      gated: true,
    });
    const admin = new MysqlProxyListener({
      socketPath: () => this.requireServer().socketPath,
      password,
      gated: false,
    });
    let server: MysqlServer | null = null;
    try {
      await Promise.all([gated.listen(), admin.listen()]);
      this.gated = gated;
      this.admin = admin;
      const setup = this.options.setup;
      server = new MysqlServer({
        user: this.user,
        ...(this.options.binary === undefined ? {} : { binary: this.options.binary }),
        ...(this.options.mysqldArgs === undefined ? {} : { mysqldArgs: this.options.mysqldArgs }),
        ...(this.options.templateKey === undefined ? {} : { templateKey: this.options.templateKey }),
        ...(setup === undefined
          ? {}
          : {
              setup: (target: MysqlSetupTarget) =>
                setup({ url: this.urlFor(admin, target.database), ...target }),
            }),
      });
      this.server = server;
      await server.start();
    } catch (error) {
      this.gated = null;
      this.admin = null;
      this.server = null;
      await server?.stop();
      await Promise.all([gated.close(), admin.close()]);
      throw error;
    }
  }

  private requireServer(): MysqlServer {
    if (this.server === null) throw new Error("MySQL host is not started: call trial() first");
    return this.server;
  }

  private urlFor(listener: MysqlProxyListener, database: string): string {
    return (
      "mysql://" +
      encodeURIComponent(this.user) +
      ":" +
      encodeURIComponent(this.secret) +
      "@127.0.0.1:" +
      listener.port +
      "/" +
      encodeURIComponent(database)
    );
  }
}

class MysqlTrialSession implements MysqlTrial {
  readonly url: string;
  readonly adminUrl: string;
  readonly gates: DbGates;
  readonly probe: ScopedLockProbe;
  private readonly host: MysqlHost;
  private readonly database: string;
  private readonly user: string;
  private readonly socketPath: string;
  private session: MysqlClient | null = null;
  private closed = false;
  /** The one abort this trial runs; closing and the next trial await it. */
  private abortPromise: Promise<void> | null = null;
  /** Stops the gates' abort signal from reaching this trial again. */
  private unregisterAbort: (() => void) | null = null;

  constructor(
    host: MysqlHost,
    options: {
      readonly gates: DbGates;
      readonly probe: ScopedLockProbe;
      readonly database: string;
      readonly user: string;
      readonly socketPath: string;
      readonly url: string;
      readonly adminUrl: string;
    },
  ) {
    this.host = host;
    this.gates = options.gates;
    this.probe = options.probe;
    this.database = options.database;
    this.user = options.user;
    this.socketPath = options.socketPath;
    this.url = options.url;
    this.adminUrl = options.adminUrl;
  }

  async query(sql: string): Promise<MysqlQueryResult> {
    if (this.closed) throw new Error("MysqlTrial: the trial is closed");
    if (this.session === null) {
      this.session = await connectMysql({ socketPath: this.socketPath, user: this.user, database: this.database });
    }
    return this.session.query(sql);
  }

  /** Drops this trial's connections when the engine aborts the step through its gates. */
  registerAbort(): void {
    this.unregisterAbort?.();
    this.unregisterAbort = this.gates.onAbort(() => void this.abort());
  }

  /** Drops this trial's connections once, however often the engine aborts the step. */
  abort(): Promise<void> {
    this.abortPromise ??= this.host.abortTrial(this);
    return this.abortPromise;
  }

  /** Waits for an abort already in flight, so closing never races its session KILLs. */
  async awaitAbort(): Promise<void> {
    if (this.abortPromise !== null) await this.abortPromise;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.unregisterAbort?.();
    this.unregisterAbort = null;
    await this.host.closeTrial(this);
  }

  /** Closes the admin session; called by the host after the gates are down. */
  async release(): Promise<void> {
    const session = this.session;
    this.session = null;
    if (session !== null) await session.close().catch(() => {});
  }
}

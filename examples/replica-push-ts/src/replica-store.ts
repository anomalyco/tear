import { TaskHostScheduler } from "@anomaly/tear/host";

/** The link's task label: the primary's push to the replica. */
export const PUSH_LABEL = "primary>replica:push";

/** One replicated value. The primary bumps `version` on every write; the value is derived from it. */
export interface Entry {
  readonly key: string;
  readonly value: string;
  readonly version: number;
}

const valueOf = (key: string, version: number): string => `${key}-${version}`;

/** A primary and a lazy replica: every write queues a push that a scheduler chooses when to run. */
export class ReplicatedStore {
  readonly sched: TaskHostScheduler;
  private readonly key: string;
  private primary: Entry;
  private replica: Entry;
  private held = false;
  private readonly bug: string | undefined;

  constructor(opts: { key?: string; bug?: string; sched?: TaskHostScheduler } = {}) {
    this.key = opts.key ?? "value";
    this.primary = { key: this.key, value: valueOf(this.key, 0), version: 0 };
    this.replica = { ...this.primary };
    this.bug = opts.bug;
    this.sched = opts.sched ?? new TaskHostScheduler();
  }

  /** Applies a write at the primary and queues its push. The action carries no value: the version is the value. */
  write(): Entry {
    const version = this.primary.version + 1;
    this.primary = { key: this.key, value: valueOf(this.key, version), version };
    const entry = this.primary;
    void this.sched.defer(PUSH_LABEL, () => this.receive(entry));
    return entry;
  }

  /** Applies a push only if it is newer than what the replica has, unless the planted bug skips the check. */
  private receive(entry: Entry): void {
    if (this.bug !== "no-version-check" && entry.version <= this.replica.version) return;
    this.replica = entry;
  }

  /** The primary's current value; writes build on it. */
  latest(): Entry {
    return this.primary;
  }

  /** The replica's current value, without driving the link. */
  read(): Entry {
    return this.replica;
  }

  /** Whether the link is held: queued pushes wait for release. */
  isHeld(): boolean {
    return this.held;
  }

  /** Holds the link: queued pushes stay pending until release. */
  hold(): void {
    this.held = true;
    this.sched.hold(PUSH_LABEL);
  }

  /** Releases the link; the next settle runs the queued pushes. */
  release(): void {
    this.held = false;
    this.sched.release(PUSH_LABEL);
  }
}

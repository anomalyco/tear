/**
 * `test({...})`: one declaration for every test.
 *
 * A test composes hosts, each one starting and driving one real app, and adds the test logic:
 * the choices for the next step (`choices`), how an action is carried out (`act`), what to do
 * with each host reply (`reply`), and the invariants at quiet (`check`). State changes only in
 * `act` and `reply`; `check` is read-only.
 *
 * A test whose hosts are all local (`host({...})` from `@tear/host`, re-exported here) runs in
 * one host process. A test whose hosts are all process hosts (`js()`, `effectHost()`,
 * `browser()`, `cloudflare()`) runs in a driver process beside one process per host. Mixing the
 * two in one test is refused.
 *
 * ```ts
 * export default test<Act, { seats: number }>({
 *   id: "seat-booking",
 *   hosts: { client: clientHost, edge: edgeHost },
 *   links: { client: ["edge"], edge: ["payments"] },
 *   services: ["payments"],
 *   state: () => ({ seats: 0 }),
 *   choices: (w) => [...],
 *   reply: (w, sent, reply) => { ... },
 *   check: (w) => { ... },
 * });
 * ```
 */

import {
  env,
  extraProcesses,
  host,
  service,
  type Choice,
  type EnvPort,
  type Host,
  type HostCtx,
  type HostPort,
  type HostSpec,
  type ServicePort,
  type TestAction,
  type TestInfo,
} from "@tear/host";
import { coverRequirementsFromRecord, type CoverRequirement, type Delivery, type OpenCall, type SystemEvent } from "@tear/host/system";
import { isProcessHost, type Links, type ProcessHost } from "./hosts.ts";

export { env, host, service };
export type { Host, HostCtx, HostPort, HostSpec, ServicePort, TestAction, TestInfo };

/** A local host: one app in the test's own process (what `host({...})` declares). */
export type LocalHost<App = unknown, Action = unknown, Reply = unknown, Snap = unknown> = Host<App, Action, Reply, Snap>;

/** Whether `h` was declared with `host({...})` (`@tear/host`'s local host). */
export function isLocalHost(h: unknown): h is LocalHost<any, any, any, any> {
  return typeof h === "object" && h !== null && (h as { kind?: unknown }).kind === "tear-host";
}

/** One send a test made, as its `reply` hook receives it. */
export interface Sent<A = unknown> {
  /** The send's name, unique in the trial (`client#1`). */
  readonly id: string;
  /** The step the send was made in: 1 for the first step, the number failures print. */
  readonly step: number;
  readonly host: string;
  readonly action: A;
}

/** A test's hosts, by the key they are registered under. */
export type HostMap = Record<string, LocalHost<any, any, any, any> | ProcessHost>;

/** The app behind one of a test's local hosts. */
export type AppOf<X> = X extends Host<infer App, any, any, any> ? App : never;

/**
 * A process host that names its action and snapshot types (an `effectHost()`, for example):
 * the type-level fields the helpers below read. `nodeName` is the node's name when the host fixes
 * one, `""` when it fixes none (so it is named after the host's key, as `processHostNodes` does),
 * and the broad `string` when a name exists but isn't known statically (explicit type arguments,
 * or a name that is only a `string`).
 */
interface TypedProcessHost<Action = unknown, Snap = unknown, Name extends string = string> {
  readonly actionType?: Action;
  readonly snapshotType?: Snap;
  readonly nodeName?: Name;
}

/** Whether `T` is a union of more than one member. */
type IsUnion<T, U = T> = T extends unknown ? ([U] extends [T] ? false : true) : never;

/** One literal node name: the broad `string` and a union of names promise no key (`never`). */
type LiteralName<Name extends string> = string extends Name ? never : IsUnion<Name> extends true ? never : Name;

/** A host that fixes no node name (`""`): its node is named after the host's key. */
type NoName<Name extends string> = [Name] extends [""] ? true : false;

/**
 * The key a host's snapshot is stored under: its node's literal name, or its own key when the
 * node is named after it or fixes no name. A name that isn't one literal promises no known key:
 * it stays readable as `unknown` through {@link SnapshotsOf}'s node-name index signature, as do
 * dynamic nodes (Durable Objects, for example) and untyped process hosts.
 */
type SnapshotKey<K extends string, X> = X extends Host<any, any, any, any>
  ? K
  : X extends TypedProcessHost<any, any, infer Name>
    ? NoName<Name> extends true
      ? K
      : LiteralName<Name>
    : never;

/** A host's snapshot type, or `unknown` when its node's name isn't known statically. */
type SnapshotValue<X> = X extends Host<any, any, any, infer Snap>
  ? Snap
  : X extends TypedProcessHost<any, infer Snap, infer Name>
    ? NoName<Name> extends true
      ? Snap
      : [LiteralName<Name>] extends [never]
        ? unknown
        : Snap
    : unknown;

/** The actions one host takes: a local host's, or a process host's typed one (`unknown` otherwise). */
export type ActionOf<X> = X extends Host<any, infer Action, any, any>
  ? Action
  : X extends TypedProcessHost<infer Action, any, any>
    ? Action
    : unknown;

/**
 * The snapshots of a test's hosts, by node name: each statically known node's snapshot has its
 * host's type, and any other node name (a dynamic node, or one whose name isn't known statically)
 * is readable as `unknown`.
 */
export type SnapshotsOf<H extends HostMap> = {
  readonly [K in keyof H as SnapshotKey<K & string, H[K]>]: SnapshotValue<H[K]>;
} & { readonly [node: string]: unknown };

/** The apps of a test's local hosts, by name (empty when every host runs in its own process). */
export type AppsOf<H extends HostMap> = {
  readonly [K in keyof H as H[K] extends Host<any, any, any, any> ? K : never]: AppOf<H[K]>;
};

/** One host's send handle. */
export interface HostSend<A = unknown> {
  send(action: A): Sent<A>;
}

/** Every host's send handle, typed from its actions. */
export type HostHandles<H extends HostMap> = { readonly [K in keyof H]: HostPort<ActionOf<H[K]>> };

/** Every declared fake service's reply handle. */
export type ServiceHandles<S extends string> = { readonly [K in S]: ServicePort };

/** What a test sees of the trial at one step. The same object reaches `choices`, `act`, `reply` and `check`. */
export interface World<State = undefined, H extends HostMap = HostMap, Sv extends readonly string[] = readonly string[]> {
  state: State;
  /** 0 at boot, then 1, 2, … for each step. */
  readonly step: number;
  readonly seed: bigint;
  readonly bug?: string;
  readonly nowNs: bigint;
  /** Every node's snapshot at quiet, by node name: known nodes typed, any other node name `unknown`. */
  readonly snapshots: SnapshotsOf<H>;
  /** Every local host's app, by host name (empty when every host runs in its own process). */
  readonly apps: AppsOf<H>;
  /** The calls the app has open at its stand-in services. */
  readonly calls: readonly OpenCall[];
  /** The events emitted this step. */
  readonly events: readonly SystemEvent[];
  /** The messages the switch delivered this step; process hosts only. */
  readonly deliveries?: readonly Delivery[];
  /** Each host's send handle: `w.hosts.client.send(action)` records the send and returns it. */
  readonly hosts: HostHandles<H>;
  /** Each declared service's reply handle: `w.services.pay.reply(call, part)`. */
  readonly services: ServiceHandles<Sv[number]>;
  /** The environment's commands: `w.env.hold("client>edge")`, `w.env.advance(20)`, … */
  readonly env: EnvPort;
  /** Records an event at the current step. */
  emit(name: string, data?: unknown): void;
}

/** What `check` sees: the world plus `collect`, available only in check. */
export interface CheckWorld<State = undefined, H extends HostMap = HostMap, Sv extends readonly string[] = readonly string[]>
  extends World<State, H, Sv> {
  /** Records a label this check saw, in category "events" unless given. */
  collect(tag: string, category?: string): void;
}

/** `S` with every field read-only, one level deep at a time (`check`'s view of the state). */
export type DeepReadonly<T> = T extends (...args: never[]) => unknown
  ? T
  : T extends readonly (infer U)[]
    ? readonly DeepReadonly<U>[]
    : T extends object
      ? { readonly [K in keyof T]: DeepReadonly<T[K]> }
      : T;

/** A test's declaration: what `test()` takes. */
export interface TestSpec<Act = unknown, State = undefined, H extends HostMap = HostMap, Sv extends readonly string[] = readonly string[]> {
  /** Tolerated so `test({ ...base })` can spread another test. */
  readonly kind?: "tear-test";
  id: string;
  description?: string;
  /** Steps per run. */
  maxSteps?: number;
  /** The planted bug's name (`--plant-bug`). */
  bug?: string;
  /** The fake services the test answers, by name. */
  services?: Sv;
  /** Who may talk to whom; process hosts only. */
  links?: Links;
  /** How far time advances by itself at quiet, per step; process hosts only. `0`: never. */
  horizonMs?: number;
  /** Actions drawn per step, at least 2, all acted in the same tick: local hosts only. */
  concurrency?: number;
  /** Sends still pending at the trial's end are OK (else a pending-act failure). */
  allowPending?: boolean;
  /** Coverage requirements by label, in declaration order. */
  cover?: Record<string, number>;
  /** Every host the test composes: all local (`host()`) or all process hosts. */
  hosts: H;
  /** The JSON state made at `open`, kept between steps and sent to the test. */
  state?(): State;
  /** The legal actions now; synchronous, and read-only over the app. An empty list ends the trial. */
  choices(w: World<State, H, Sv>): Choice<Act>[];
  /** Carries the action out: sends, service replies and environment changes; may update `w.state`. */
  act?(w: World<State, H, Sv>, action: Act): void | Promise<void>;
  /** One call per host reply, in completion order; may update `w.state` and assert. */
  reply?(w: World<State, H, Sv>, sent: Sent<ActionOf<H[keyof H]>>, reply: unknown): void | Promise<void>;
  /** Read-only invariants at quiet, after boot and every step. */
  check?(w: CheckWorld<DeepReadonly<State>, H, Sv>): void | Promise<void>;
}

/** A test, as `test()` declares it. */
export interface Test<Act = unknown, State = undefined, H extends HostMap = HostMap, Sv extends readonly string[] = readonly string[]> {
  readonly kind: "tear-test";
  id: string;
  description?: string;
  maxSteps?: number;
  bug?: string;
  services?: string[];
  links?: Links;
  horizonMs?: number;
  concurrency?: number;
  allowPending?: boolean;
  cover?: Record<string, number>;
  readonly hosts: H;
  state?(): State;
  choices(w: World<State, H, Sv>): Choice<Act>[];
  act?(w: World<State, H, Sv>, action: Act): void | Promise<void>;
  reply?(w: World<State, H, Sv>, sent: Sent, reply: unknown): void | Promise<void>;
  check?(w: CheckWorld<DeepReadonly<State>, H, Sv>): void | Promise<void>;
}

/** Whether `v` is a test made by `test({...})`. */
export function isTest(v: unknown): v is Test {
  return typeof v === "object" && v !== null && (v as Test).kind === "tear-test";
}

/** Whether every host of `test` is local. */
export function isLocalTest(test: Test): boolean {
  return Object.values(test.hosts).every((h) => isLocalHost(h));
}

/** `test`'s metadata, as `describe` lists it. */
export function testInfo(test: Test<any, any, any, any>): TestInfo {
  if (!isLocalTest(test) && test.concurrency !== undefined) {
    throw new Error(`test "${test.id}": concurrency is for local hosts; a system runs one action per step`);
  }
  let cover: CoverRequirement[] | undefined;
  if (test.cover !== undefined) {
    cover = coverRequirementsFromRecord(test.cover, (message) => {
      throw new Error(`test "${test.id}": ${message}`);
    });
  }
  return {
    id: test.id,
    ...(test.description === undefined ? {} : { description: test.description }),
    ...(test.maxSteps === undefined ? {} : { maxSteps: test.maxSteps }),
    ...(test.bug === undefined ? {} : { bug: test.bug }),
    ...(test.services === undefined ? {} : { services: [...test.services] }),
    hosts: Object.keys(test.hosts),
    ...(test.concurrency === undefined ? {} : { concurrency: test.concurrency }),
    ...(test.allowPending === undefined ? {} : { allowPending: test.allowPending }),
    ...(cover === undefined || cover.length === 0 ? {} : { cover }),
    ...(extraProcesses() === 0 ? {} : { processes: 1 + extraProcesses() }),
  };
}

function checkName(what: string, value: unknown): void {
  if (typeof value !== "string" || value.length === 0) throw new Error(`${what} must be a non-empty string`);
}

function linksOf(what: string, links: unknown): Links {
  if (typeof links !== "object" || links === null || Array.isArray(links)) {
    throw new Error(`${what}: links must map each node to the nodes and services it may open`);
  }
  const out: Links = {};
  for (const [from, to] of Object.entries(links)) {
    if (!Array.isArray(to) || to.some((t) => typeof t !== "string" || t.length === 0)) {
      throw new Error(`${what}: links["${from}"] must be a list of node, pattern or service names`);
    }
    out[from] = [...to];
  }
  return out;
}

const RESERVED = new Set(["env", "shared"]);

/**
 * Throws when two process hosts would keep their files in one directory. A host's `dataDir` and
 * `recordDir` are `<trial>/<name>` with every character (code point, as in tear's
 * `host_dir_name`) but ASCII letters, digits, `-` and `_` replaced by `_`, compared without case
 * because macOS and Windows file systems ignore it; none may be empty (`<trial>` itself) or the
 * hosts' `sharedDir`, `<trial>/shared`.
 */
function refuseSharedHostDirs(what: string, names: readonly string[]): void {
  const caseFs = "on a case-insensitive file system (macOS, Windows)";
  const dirOf = (name: string) => name.replace(/[^A-Za-z0-9_-]/gu, "_");
  const taken = new Map<string, string>();
  for (const name of names) {
    if (name.length === 0) throw new Error(`${what}: host "": a host needs a name: its directory would be <trial> itself`);
    const dir = dirOf(name);
    const folded = dir.toLowerCase();
    if (folded === "shared") {
      throw new Error(
        `${what}: host ${JSON.stringify(name)}: the name is taken: every host's sharedDir is <trial>/shared, ` +
          `one directory with <trial>/${dir} ${caseFs}`,
      );
    }
    const other = taken.get(folded);
    if (other !== undefined) {
      const otherDir = dirOf(other);
      const pair = `hosts ${JSON.stringify(other)} and ${JSON.stringify(name)}`;
      throw new Error(
        otherDir === dir
          ? `${what}: ${pair} would share the directory <trial>/${dir}: a host's directory is its name ` +
              `with every character but ASCII letters, digits, '-' and '_' replaced by '_'; rename one`
          : `${what}: ${pair} would share a directory: <trial>/${otherDir} and <trial>/${dir} are one directory ` +
              `${caseFs}; rename one`,
      );
    }
    taken.set(folded, name);
  }
}

/** Declares a test. Export it as the default export of a `*.tear.ts` (or `*.tear.tsx`) file. */
/* @__NO_SIDE_EFFECTS__ */
export function test<
  Act = unknown,
  State = undefined,
  const H extends HostMap = HostMap,
  const Sv extends readonly string[] = readonly string[],
>(spec: TestSpec<Act, State, H, Sv>): Test<Act, State, H, Sv> {
  if (typeof spec !== "object" || spec === null) throw new Error("test(spec): spec must be an object");
  const what = `test "${typeof spec?.id === "string" && spec.id.length > 0 ? spec.id : "?"}"`;
  checkName(`${what}: id`, spec.id);
  if (spec.kind !== undefined && spec.kind !== "tear-test") {
    throw new Error(`${what}: kind must be "tear-test" (or left out)`);
  }
  if (typeof spec.choices !== "function") throw new Error(`${what}: choices must be a function`);
  for (const hook of ["act", "reply", "check", "state"] as const) {
    if (spec[hook] !== undefined && typeof spec[hook] !== "function") {
      throw new Error(`${what}: ${hook} must be a function`);
    }
  }
  if (spec.description !== undefined && typeof spec.description !== "string") {
    throw new Error(`${what}: description must be a string`);
  }
  if (spec.maxSteps !== undefined && (!Number.isSafeInteger(spec.maxSteps) || spec.maxSteps < 1)) {
    throw new Error(`${what}: maxSteps must be a whole number >= 1`);
  }
  if (spec.bug !== undefined) checkName(`${what}: bug`, spec.bug);
  if (spec.concurrency !== undefined && (!Number.isSafeInteger(spec.concurrency) || spec.concurrency < 2)) {
    throw new Error(`${what}: concurrency must be a whole number >= 2`);
  }
  if (spec.allowPending !== undefined && typeof spec.allowPending !== "boolean") {
    throw new Error(`${what}: allowPending must be true or false`);
  }
  let cover: Record<string, number> | undefined;
  if (spec.cover !== undefined) {
    coverRequirementsFromRecord(spec.cover, (message) => {
      throw new Error(`${what}: ${message}`);
    });
    cover = { ...spec.cover };
  }

  const hosts = spec.hosts;
  if (typeof hosts !== "object" || hosts === null || Array.isArray(hosts)) {
    throw new Error(`${what}: hosts must be an object of host({...}) values or process hosts`);
  }
  const names = Object.keys(hosts);
  if (names.length === 0) throw new Error(`${what} has no hosts`);
  let local = 0;
  let remote = 0;
  for (const name of names) {
    if (RESERVED.has(name)) throw new Error(`${what}: "${name}" is reserved`);
    const h = (hosts as Record<string, unknown>)[name];
    if (isLocalHost(h)) local++;
    else if (isProcessHost(h)) remote++;
    else {
      throw new Error(
        `${what}: host "${name}" is not a host: declare a local one with host({...}), or use js(), effectHost(), browser() or cloudflare()`,
      );
    }
  }
  if (local > 0 && remote > 0) {
    throw new Error(`${what}: hosts mix local and process hosts; a test's hosts are all local or all process`);
  }
  const allLocal = local === names.length;
  if (!allLocal) refuseSharedHostDirs(what, names);

  const services = spec.services === undefined ? undefined : [...spec.services];
  for (const s of services ?? []) {
    if (typeof s !== "string" || s.length === 0) throw new Error(`${what}: services must be a list of non-empty names`);
    if (RESERVED.has(s)) throw new Error(`"${s}" is reserved`);
    if (Object.prototype.hasOwnProperty.call(hosts, s)) throw new Error(`"${s}" is both a host and a fake service`);
  }
  if (allLocal) {
    if (spec.links !== undefined) throw new Error(`${what}: links are for process hosts`);
    if (spec.horizonMs !== undefined) throw new Error(`${what}: horizonMs is for process hosts`);
  } else if (spec.concurrency !== undefined) {
    throw new Error(`${what}: concurrency is for local hosts; a system runs one action per step`);
  }
  const links = spec.links === undefined ? undefined : linksOf(what, spec.links);
  if (spec.horizonMs !== undefined && (!Number.isInteger(spec.horizonMs) || spec.horizonMs < 0)) {
    throw new Error(`${what}: horizonMs must be a whole number of milliseconds >= 0, got ${String(spec.horizonMs)}`);
  }

  return Object.freeze({
    ...spec,
    kind: "tear-test" as const,
    ...(services === undefined ? {} : { services }),
    ...(links === undefined ? {} : { links }),
    ...(cover === undefined ? {} : { cover }),
  }) as Test<Act, State, H, Sv>;
}

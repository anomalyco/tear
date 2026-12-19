/**
 * `effectHost()` (plan §14.3): a host whose one node is an Effect app, wired through layers. The
 * app's own layers are composed with tear's (`tear.runtime`, `tear.httpClient`,
 * `tear.httpServer`) by the host's `layer` function, exactly as the app's `main` composes the
 * real ones; nothing else changes in the app.
 *
 * Everything runs on tear's runtime: the layer is built, and `act`, `observe` and every inbound
 * request run, on the node's `EffectHostScheduler` with `tear.runtime` as the fiber context
 * (`Effect.runForkWith`), so layer construction never touches Effect's default scheduler or a
 * global timer. The app's `Config` reads the node's `env` (`ConfigProvider.fromEnv`).
 */
import * as ConfigProvider from "effect/ConfigProvider";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Scope from "effect/Scope";
import {
  type ActOutcome,
  type PlatformAdapter,
  type RuntimeAdapter,
  SystemFailure,
  type VirtualClock,
} from "../../system/contract.ts";
import { serveSystem } from "../../system/dispatcher.ts";
import type { EffectHostContext, TearEffectLayers } from "../../system/effect-surface.ts";
import type { JsEngine } from "../../js/platform.ts";
import { tearHttpClientLayer } from "../../system/effect-layers.ts";
import {
  type Message,
  type NodeInfo,
  type Schedule,
  type ScheduleLog,
  type SystemEvent,
  type SystemOpenRequest,
  type WireMessage,
  emptyLog,
} from "../../system/protocol.ts";
import { tearHttpServerLayer } from "./http-server.ts";
import { NodeNet } from "./net.ts";
import { EffectRuntimeAdapter, effect } from "./runtime.ts";

/**
 * An Effect host's options: the app's layers composed with tear's, the effects that act on and
 * observe its node, and how the host runs. `act` and `observe` run on tear's runtime with the
 * built context, so they may use any service the layer outputs.
 *
 * @typeParam ROut - the services the composed layer outputs (keep `tear.runtime` and the
 *   app's storage with `Layer.provideMerge`)
 * @typeParam E - how building the layer can fail
 * @typeParam Snap - the node's snapshot
 * @typeParam Action - the model's actions for this node
 * @typeParam Result - what an action replies
 * @typeParam Name - the node's name, when the host fixes one. Broad by default (`string`), so
 *   annotations made before the name was in the type still compile; {@link effectHost} captures
 *   a literal name through inference
 */
export interface EffectHostOptions<ROut, E = never, Snap = unknown, Action = never, Result = unknown, Name extends string = string> {
  readonly layer: (tear: TearEffectLayers) => Layer.Layer<ROut, E, never>;
  /** The node's environment (`LLM_URL`, …), from the trial's addresses. */
  readonly env?: (ctx: EffectHostContext) => Record<string, string>;
  readonly act?: (action: Action, ctx: EffectHostContext) => Effect.Effect<Result, unknown, ROut>;
  /** The node's snapshot once quiet. Observes only. */
  readonly observe: (ctx: EffectHostContext) => Effect.Effect<Snap, unknown, ROut>;
  /**
   * The node's name (default: the one node `open` names for this host, named after its key). A
   * name that is definitely one literal is kept in the type, so `SnapshotsOf` keys the snapshot
   * by it; a name that may be `undefined` (`flag ? "edge" : undefined`) or is the broad `string`
   * isn't known statically: it promises no known key, and stays readable as `unknown` through
   * `SnapshotsOf`'s node-name index signature.
   */
  readonly name?: Name;
  /** The runtime adapter (default `effect()`; `effect({ patchBuiltins: true })` for a mixed host). */
  readonly runtime?: EffectRuntimeAdapter;
  /** How many settle rounds a turn may take before it fails as `no-quiet` (default 1000). */
  readonly maxRounds?: number;
  /**
   * The JavaScript engine the host process runs on (default `"bun"`): `"node"` starts it on
   * Node.js (`node`, or `TEAR_NODE`), as `js({ engine: "node" })` does.
   */
  readonly engine?: JsEngine;
}

/**
 * A host made by {@link effectHost}, shaped as `tear test`'s `SystemHost`: the platform adapter
 * (made on demand, so a host read before it starts reports one node named after the host), its
 * runtime, the modules to preload, and how to serve them.
 */
export interface EffectHost<Snap = unknown, Action = unknown, Name extends string = string> {
  readonly kind: "tear-effect-host";
  /** The model's actions (type-level only; never set at runtime), read by `ActionOf`. */
  readonly actionType?: Action;
  /** The node's snapshot (type-level only; never set at runtime), read by `SnapshotsOf`. */
  readonly snapshotType?: Snap;
  /**
   * The node's name when it fixes one: a literal, `""` when it names none, or the broad `string`
   * when the name isn't known statically (type-level only; never set at runtime), read by
   * `SnapshotsOf`.
   */
  readonly nodeName?: Name;
  /** The JavaScript engine the host process runs on (`EffectHostOptions.engine`). */
  readonly engine: JsEngine;
  readonly platform: () => EffectPlatform<Snap>;
  /** The platform adapter itself (tests and in-process harnesses). */
  readonly adapter: EffectPlatform<Snap>;
  readonly runtime: EffectRuntimeAdapter;
  /** The host's node, when it names one (else the host's name). */
  readonly nodes?: readonly string[];
  /**
   * `@tear/host/preload` and `@tear/host/preload-builtins`, so the raw primitives are saved and the
   * built-in modules wrapped before the app (or tear's own CLI) loads: seeded on a mixed host,
   * watched on a pure one.
   */
  readonly preload?: readonly string[];
  /** Serves the system protocol on the channel tear gave this process. */
  serve(): Promise<void>;
}

interface Trial<ROut> {
  readonly name: string;
  readonly ctx: EffectHostContext;
  readonly env: Readonly<Record<string, string>>;
  readonly runtime: EffectRuntimeAdapter;
  readonly clock: VirtualClock;
  net: NodeNet;
  built: Context.Context<ROut> | null;
  scope: Scope.Closeable | null;
  acts: number;
}

/** The platform adapter of an {@link effectHost}. */
export class EffectPlatform<Snap = unknown> implements PlatformAdapter {
  private trial: Trial<unknown> | null = null;
  private out: Message[] = [];

  // The options' service type is erased here: `effectHost` checked it against the layer's output.
  private readonly opts: EffectHostOptions<unknown, unknown, Snap, unknown, unknown>;

  constructor(
    opts: EffectHostOptions<unknown, unknown, Snap, unknown, unknown>,
  ) {
    this.opts = opts;
  }

  nodes(): NodeInfo[] {
    if (this.trial !== null) return [{ name: this.trial.name }];
    return this.opts.name === undefined ? [] : [{ name: this.opts.name }];
  }

  /** The node's in-band HTTP in the current trial (for tests). */
  get net(): NodeNet | null {
    return this.trial?.net ?? null;
  }

  /** The built context of the node's layer in the current trial (for tests). */
  get context(): Context.Context<unknown> | null {
    return this.trial?.built ?? null;
  }

  async open(req: SystemOpenRequest, runtime: RuntimeAdapter, clock: VirtualClock): Promise<void> {
    if (!(runtime instanceof EffectRuntimeAdapter)) {
      throw new SystemFailure("defect", "effectHost runs on the effect() runtime adapter");
    }
    const name = this.opts.name ?? req.nodes[0];
    if (name === undefined || (this.opts.name === undefined && req.nodes.length !== 1)) {
      runtime.uninstall();
      throw new SystemFailure("unknown-node", `an effectHost has one node, but open named ${req.nodes.length}`);
    }
    this.out = [];
    try {
      this.begin(req, runtime, clock, name);
    } catch (err) {
      // Failed before the trial existed, so close() can't end it: undo the runtime's install here.
      runtime.release(name);
      runtime.uninstall();
      throw err;
    }
    await this.build(this.trial!);
  }

  /** Sets up the trial's node, context and net (everything before its layer is built). */
  private begin(req: SystemOpenRequest, runtime: EffectRuntimeAdapter, clock: VirtualClock, name: string): void {
    const self = this;
    const ctx: EffectHostContext = {
      node: name,
      seed: req.seed,
      urls: req.urls,
      dataDir: req.dataDir,
      sharedDir: req.sharedDir ?? req.dataDir,
      recordDir: req.recordDir,
      bug: req.bug,
      get inFlight() {
        return self.trial?.net.inFlight() ?? 0;
      },
    };
    const env = this.opts.env?.(ctx) ?? {};
    runtime.attach(name);
    const net = this.makeNet(name, req.urls, runtime);
    this.trial = { name, ctx, env, runtime, clock, net, built: null, scope: null, acts: 0 };
  }

  async act(node: string, action: unknown, _schedule: Schedule | undefined): Promise<ActOutcome> {
    const t = await this.live(node);
    const act = this.opts.act;
    if (act === undefined) throw new SystemFailure("defect", `node ${node} has no act`);
    const built = t.built!;
    const eff = Effect.suspend(() => act(action, t.ctx)).pipe(Effect.provideContext(built));
    const ran = await this.turn(t, () => t.runtime.runEffect(t.name, eff, t.clock.nowNs()));
    if (ran.done) return { kind: "done", result: ran.value };
    t.acts += 1;
    return { kind: "pending", id: `${node}/act-${t.acts}`, settled: ran.result };
  }

  async deliver(node: string, item: WireMessage | "timers", _schedule: Schedule | undefined): Promise<void> {
    const t = await this.live(node);
    const work = item === "timers" ? Effect.void : Effect.sync(() => t.net.deliver(item));
    await this.turn(t, () => t.runtime.runEffect(t.name, work, t.clock.nowNs()));
  }

  async observe(node: string): Promise<unknown> {
    const t = this.known(node);
    if (t.built === null) return { evicted: true };
    // Observe in the default order, never on what's left of the last request's schedule.
    t.runtime.resetSchedule(t.name);
    const eff = Effect.suspend(() => this.opts.observe(t.ctx)).pipe(Effect.provideContext(t.built));
    const ran = await t.runtime.runEffect(t.name, eff, t.clock.nowNs(), { observe: true });
    if (!ran.done) throw new SystemFailure("settle-did-work", `observe on ${node} didn't finish at quiet: it waits on a timer or a peer`);
    return ran.value;
  }

  quiet(node: string): boolean {
    const t = this.trial;
    return t === null || t.name !== node || !t.net.busy;
  }

  evict(node: string): void {
    const t = this.known(node);
    // Memory and connections go; finalizers don't run (the runtime purges the fibers).
    t.built = null;
    t.scope = null;
    t.net.close();
    t.net = this.makeNet(t.name, t.ctx.urls, t.runtime);
  }

  async close(): Promise<void> {
    const t = this.trial;
    this.trial = null;
    if (t !== null) {
      // T81: Run Layer/Scope finalizers on normal trial close (evict() drops scope without finalizers).
      if (t.scope !== null) {
        const scope = t.scope;
        t.scope = null;
        try {
          await t.runtime.runEffect(t.name, Scope.close(scope, Exit.void), t.clock.nowNs());
        } catch {
          // Finalizer failure during teardown must still release the runtime and hooks.
        }
      }
      t.net.close();
      t.runtime.release(t.name);
      t.runtime.uninstall();
    }
    this.out = [];
  }

  drainOut(): Message[] {
    const out = this.out;
    this.out = [];
    return out;
  }

  drainEvents(): SystemEvent[] {
    return [];
  }

  drainNodes(): NodeInfo[] {
    return [];
  }

  drainDecisions(_node: string): ScheduleLog {
    // A plain Effect node's platform has no choice points of its own.
    return emptyLog();
  }

  private makeNet(name: string, urls: Readonly<Record<string, string>>, runtime: EffectRuntimeAdapter): NodeNet {
    const net = new NodeNet({ node: name, urls, send: (m) => this.out.push(m) });
    runtime.bindFetch(name, net.fetch);
    return net;
  }

  private known(node: string): Trial<unknown> {
    const t = this.trial;
    if (t === null || t.name !== node) throw new SystemFailure("unknown-node", `no node '${node}' on this host`);
    return t;
  }

  /** The node, rebuilt first if it was evicted. */
  private async live(node: string): Promise<Trial<unknown>> {
    const t = this.known(node);
    if (t.built === null) await this.build(t);
    return t;
  }

  /** Builds the node's layer on tear's runtime, as one turn (its boot traffic goes out). */
  private async build(t: Trial<unknown>): Promise<void> {
    const layers: TearEffectLayers = {
      runtime: t.runtime.runtimeLayer(t.name),
      httpClient: tearHttpClientLayer(t.net.fetch),
      httpServer: tearHttpServerLayer(t.net, t.name),
      dataDir: t.ctx.dataDir,
      sharedDir: t.ctx.sharedDir,
      recordDir: t.ctx.recordDir,
      urls: t.ctx.urls,
      env: t.env,
    };
    const layer = this.opts.layer(layers);
    const scope = Scope.makeUnsafe();
    t.scope = scope;
    const build = Layer.buildWithScope(layer, scope).pipe(
      Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: t.env })),
    );
    const ran = await this.turn(t, () => t.runtime.runEffect(t.name, build, t.clock.nowNs()));
    if (!ran.done) {
      throw new SystemFailure("no-quiet", `${t.name}'s layer didn't finish building at quiet: it waits on a timer or a peer`);
    }
    t.built = Context.add(ran.value, ConfigProvider.ConfigProvider, ConfigProvider.fromEnv({ env: t.env }));
  }

  /**
   * Runs one turn's work, then settles it: local work (body reads) completes and the fibers it
   * woke run, until the node is quiet; then the turn's stream chunks go out, one message per
   * connection, and traffic outside the system fails the request.
   */
  private async turn<A>(t: Trial<unknown>, work: () => Promise<A>): Promise<A> {
    let out: A;
    try {
      out = await work();
    } catch (err) {
      // Traffic outside the system is the failure, whatever the app made of the rejected fetch.
      const first = t.net.failures.shift();
      t.net.failures.length = 0;
      throw first ?? err;
    }
    const max = this.opts.maxRounds ?? 1000;
    for (let round = 0; ; round++) {
      if (!t.net.busy && t.runtime.quiet(t.name).idle) break;
      if (round >= max) throw new SystemFailure("no-quiet", `${t.name} didn't go quiet within ${max} rounds`);
      await t.runtime.within(t.name, () => t.net.settleLocal());
      await t.runtime.runEffect(t.name, Effect.void, t.clock.nowNs());
    }
    t.net.flush();
    const failure = t.net.failures.shift();
    if (failure !== undefined) {
      t.net.failures.length = 0;
      throw failure;
    }
    return out;
  }
}

/**
 * An Effect node (plan §14.3): the app's layers composed with tear's, and the effects that act on
 * and observe it. Returns the host's platform adapter and `effect()` runtime adapter.
 *
 * ```ts
 * export const serverHost = effectHost({
 *   layer: (tear) => ServerLive.pipe(
 *     Layer.provide(tear.httpServer),
 *     Layer.provide(tear.httpClient),
 *     Layer.provideMerge(tear.runtime),
 *   ),
 *   env: ({ urls }) => ({ LLM_URL: urls.llm }),
 *   observe: () => Sessions.use((s) => s.snapshot),
 * })
 * ```
 *
 * A `name` that is definitely there keeps its literal in the type, so `SnapshotsOf` keys the
 * snapshot by it. A name that only may be there (`name: flag ? "edge" : undefined`) isn't
 * definite, so it isn't captured: it promises no known key, and stays readable as `unknown`
 * through `SnapshotsOf`'s node-name index signature, as do the broad `string` and a call with
 * explicit type arguments (where inference can't see the name). A call with no `name` at all
 * keys the snapshot by the host's key, typed by `observe`.
 */
export function effectHost<
  ROut,
  E = never,
  Snap = unknown,
  Action = never,
  Result = unknown,
  const Name extends string = "",
>(opts: EffectHostOptions<ROut, E, Snap, Action, Result, Name> & { readonly name: Name }): EffectHost<Snap, Action, Name>;
export function effectHost<ROut, E = never, Snap = unknown, Action = never, Result = unknown>(
  opts: EffectHostOptions<ROut, E, Snap, Action, Result, "">,
): EffectHost<Snap, Action, "">;
export function effectHost<ROut, E = never, Snap = unknown, Action = never, Result = unknown>(
  opts: EffectHostOptions<ROut, E, Snap, Action, Result, string>,
): EffectHost<Snap, Action, string>;
export function effectHost<
  ROut,
  E = never,
  Snap = unknown,
  Action = never,
  Result = unknown,
  Name extends string = string,
>(opts: EffectHostOptions<ROut, E, Snap, Action, Result, Name>): EffectHost<Snap, Action, Name> {
  const engine = effectHostEngine(opts.engine);
  const runtime = opts.runtime ?? effect();
  const platform = new EffectPlatform<Snap>(opts as unknown as EffectHostOptions<unknown, unknown, Snap, unknown, unknown>);
  return {
    kind: "tear-effect-host",
    engine,
    platform: () => platform,
    adapter: platform,
    runtime,
    ...(opts.name === undefined ? {} : { nodes: [opts.name] }),
    // A pure host needs the built-ins wrapped too: an app's static `import { randomUUID } from
    // "node:crypto"` (or `node:net`) binds them for good on first import, past the escape watch.
    preload: ["@tear/host/preload", "@tear/host/preload-builtins"],
    serve: () => serveSystem(platform, runtime),
  };
}

function effectHostEngine(engine: unknown): JsEngine {
  if (engine === undefined) return "bun";
  if (engine === "bun" || engine === "node") return engine;
  throw new Error(`effectHost({ engine }): engine must be "bun" or "node", got ${JSON.stringify(engine)}`);
}

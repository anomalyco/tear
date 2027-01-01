/**
 * `cloudflare:workers`, which is built into workerd and not on npm. `DurableObject` and `env` work.
 * Every other name workerd exports is a placeholder: it can be imported, and using it fails the trial.
 */

import { createRequire } from "node:module";
import { dirname } from "node:path";
import { forgetAppModules, loadedModules } from "@tear/host/system";
import { isState } from "./state.ts";

type Env = Record<string, unknown>;

/** What an open trial gives the module. */
export interface ModuleHost {
  /** The `env` of the node whose code is running. */
  env(): Env;
  /** Fails the trial with the reason, and throws it. */
  unsupported(what: string): never;
}

/** Stands for the object `target` returns, which can change. */
function proxy(target: () => object): Env {
  return new Proxy({}, {
    get: (_, key) => Reflect.get(target(), key),
    set: (_, key, value) => Reflect.set(target(), key, value),
    has: (_, key) => Reflect.has(target(), key),
    deleteProperty: (_, key) => Reflect.deleteProperty(target(), key),
    ownKeys: () => Reflect.ownKeys(target()),
    defineProperty: (_, key, d) => Reflect.defineProperty(target(), key, d),
    getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(target(), key),
  });
}

/** Keeps the `ctx` and `env` it's constructed with, and refuses the same arguments as workerd, in its words. */
const durableObject = () =>
  class DurableObject {
    protected ctx: unknown;
    protected env: unknown;

    // Rest parameters, so its `length` is 0 as in workerd.
    constructor(...[ctx, env]: unknown[]) {
      const wrong = (n: number, type: string) => new TypeError(`Failed to construct 'DurableObjectBase': constructor parameter ${n} is not of type '${type}'.`);
      if (!isState(ctx)) throw wrong(1, "DurableObjectState");
      if ((typeof env !== "object" && typeof env !== "function") || env === null) throw wrong(2, "Object");
      this.ctx = ctx;
      this.env = env;
    }
  };

/** A method name, so using it does nothing by itself. */
const RESTORE = Symbol("cloudflare:workers:restore");

/**
 * A trial's `cloudflare:workers`. The function it returns makes an isolate's copy: each has its own
 * `env`, as an app can freeze it or change its prototype. The classes are the trial's, as isolates
 * share the app's other files, and a base class in one has to extend the Worker's `DurableObject`.
 */
export function workersModule(host: ModuleHost): () => Record<string, unknown> {
  const unsupported = (name: string): never => host.unsupported(`${name} from cloudflare:workers`);
  /** A class that can be extended but not constructed, so an app can define classes the test never uses. */
  const placeholderClass = (name: string) =>
    ({
      [name]: class {
        constructor() {
          unsupported(name);
        }
      },
    })[name]!;
  const shared = {
    DurableObject: durableObject(),
    WorkerEntrypoint: placeholderClass("WorkerEntrypoint"),
    WorkflowEntrypoint: placeholderClass("WorkflowEntrypoint"),
    RpcTarget: placeholderClass("RpcTarget"),
    RpcStub: placeholderClass("RpcStub"),
    RpcPromise: placeholderClass("RpcPromise"),
    RpcProperty: placeholderClass("RpcProperty"),
    ServiceStub: placeholderClass("ServiceStub"),
    waitUntil: () => unsupported("waitUntil"),
    withEnv: () => unsupported("withEnv"),
    withExports: () => unsupported("withExports"),
    withEnvAndExports: () => unsupported("withEnvAndExports"),
    abortIsolate: () => unsupported("abortIsolate"),
    exports: proxy(() => unsupported("exports")),
    cache: proxy(() => unsupported("cache")),
    tracing: proxy(() => unsupported("tracing")),
    restore: RESTORE,
  };
  return () => ({ ...shared, env: proxy(() => host.env()) });
}

const NAME = "cloudflare:workers";
const moduleCache = createRequire(import.meta.url).cache as Record<string, unknown>;
/** Makes the copy for the isolate that loads next. Unset until `cloudflare:workers` is registered. */
let makeCopy: (() => Record<string, unknown>) | undefined;
/** The files that have imported tear's since packages were last loaded again. */
const importers = new Set<string>();
/** The Workers whose project has a `cloudflare:workers` of its own. */
const withOwn = new Set<string>();

/** Whether the project has a `cloudflare:workers` of its own, from a tsconfig path or a Bun plugin. */
async function hasOwn(main: string): Promise<boolean> {
  try {
    Bun.resolveSync(NAME, dirname(main));
    return true;
  } catch {
    const before = loadedModules();
    const own = await import(NAME).then(() => true, () => false);
    // The trial loads it again, as it does the app's files.
    forgetAppModules(before);
    return own;
  }
}

/** Makes `cloudflare:workers` importable in this process, unless the project has its own. */
export async function registerModule(main: string): Promise<void> {
  if (makeCopy !== undefined || withOwn.has(main)) return;
  if (await hasOwn(main)) return void withOwn.add(main);
  makeCopy = () => ({});
  Bun.plugin({
    name: "tear-cloudflare-workers",
    setup: (build) => {
      // Not `build.module`, which doesn't say who imports it.
      const workers = { filter: /^workers$/, namespace: "cloudflare" };
      build.onResolve(workers, ({ importer }) => {
        importers.add(importer);
        return { path: "workers", namespace: "cloudflare" };
      });
      build.onLoad(workers, () => ({ exports: makeCopy!(), loader: "object" }));
    },
  });
}

/** Gives the isolate that loads next a copy from `make`. With `late`, only if the last copy was another trial's. */
export function serveModule(make: () => Record<string, unknown>, late = false): void {
  if (makeCopy === undefined || (late && makeCopy === make)) return;
  makeCopy = make;
  delete moduleCache[NAME];
}

/** The package files that trials have loaded. Never emptied: another open trial may load one again. */
const packageFiles = new Set<string>();

/**
 * Forgets the app's files that were loaded since `before`. Packages stay loaded, unless one of them
 * imported `cloudflare:workers`: it keeps the classes it got, so all of them are loaded again, also
 * those from earlier trials, which may have got it from a file they loaded late.
 */
export function forgetApp(before: Set<string>): void {
  for (const path of loadedModules()) {
    // A Worker's own file can be in a package. Each isolate loads it again anyway.
    if (!before.has(path) && path.includes("/node_modules/") && !path.includes("?tear-isolate=")) packageFiles.add(path);
  }
  // A file imported as `./room.js?v=2` is loaded under that path, but is the importer without the query.
  const packages = [...packageFiles].some((path) => importers.has(path.split("?")[0]!));
  if (packages) {
    for (const path of packageFiles) before.delete(path);
    importers.clear();
  }
  forgetAppModules(before, packages);
}

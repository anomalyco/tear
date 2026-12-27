import { createRequire } from "node:module";
import path from "node:path";
import type NodeEnvironmentType from "jest-environment-node";

function loadNodeEnvironment(): typeof NodeEnvironmentType {
  const anchors: Array<string | URL> = [
    import.meta.url,
    path.join(process.cwd(), "package.json"),
  ];
  for (const anchor of anchors) {
    try {
      const req = createRequire(anchor);
      try {
        return req("jest-environment-node") as typeof NodeEnvironmentType;
      } catch {
        // Fall through to transitive jest -> @jest/core -> jest-config lookup.
      }
      const queue: Array<ReturnType<typeof createRequire>> = [req];
      const seen = new Set<string>();
      for (const hop of ["jest", "@jest/core", "jest-config"]) {
        const nextQueue: Array<ReturnType<typeof createRequire>> = [];
        for (const cur of queue) {
          try {
            const hopPkg = cur.resolve(`${hop}/package.json`);
            if (seen.has(hopPkg)) continue;
            seen.add(hopPkg);
            const hopReq = createRequire(hopPkg);
            try {
              return hopReq("jest-environment-node") as typeof NodeEnvironmentType;
            } catch {
              nextQueue.push(hopReq);
            }
          } catch {
            // Hop not installed from this anchor.
          }
        }
        queue.push(...nextQueue);
      }
    } catch {
      // Anchor unusable.
    }
  }
  throw new Error(
    "@anomaly/tear/jest: could not resolve 'jest-environment-node'. Install 'jest' (or 'jest-environment-node') in your project.",
  );
}

const NodeEnvironment = loadNodeEnvironment();
import {
  TEAR_DEFAULT_EPOCH_NS,
  attachRealm,
  currentDstController,
  dst,
  fnv1a64,
  openComponent,
  openTest,
  openSystem,
  virtualPidForFile,
} from "@tear/host/dst";
import {
  extractRawRunnerOptions,
  parseRunnerOptions,
  resolveFailOnLeakedTimers,
  resolveIsolateMode,
  type TearJestRunnerOptions,
} from "./options.ts";

const BaseNodeEnvironment = (
  (NodeEnvironment as unknown as { TestEnvironment?: typeof NodeEnvironment }).TestEnvironment ??
  (NodeEnvironment as unknown as { default?: typeof NodeEnvironment }).default ??
  NodeEnvironment
);

const ROOT_DESCRIBE_BLOCK_NAME = "ROOT_DESCRIBE_BLOCK";
const CIRCUS_TIMEOUT_FN_RE = /^\(\)\s*=>\s*reject\(_makeTimeoutMessage\(/;
const CIRCUS_CALLER_FRAME_RE = /[\\/]jest-circus[\\/]|callAsyncCircusFn/;

interface CircusDescribeBlock {
  readonly type: "describeBlock";
  readonly name: string;
  readonly parent?: CircusDescribeBlock;
  readonly children: Array<CircusDescribeBlock | CircusTestEntry>;
  mode?: "skip" | "only" | "todo";
}

interface CircusTestEntry {
  readonly type: "test";
  readonly name: string;
  readonly parent?: CircusDescribeBlock;
  readonly errors: unknown[];
  readonly concurrent?: boolean;
  mode?: "skip" | "only" | "todo";
}

interface CircusState {
  readonly rootDescribeBlock?: CircusDescribeBlock;
  readonly hasFocusedTests?: boolean;
  readonly testNamePattern?: RegExp | null;
}

interface CircusEvent {
  readonly name: string;
  readonly test?: CircusTestEntry;
}

function fullNameOfTest(testEntry: CircusTestEntry): string {
  const parts: string[] = [];
  let cur: { readonly name: string; readonly parent?: CircusDescribeBlock } | undefined = testEntry;
  while (cur !== undefined && cur.name !== ROOT_DESCRIBE_BLOCK_NAME) {
    parts.unshift(cur.name);
    cur = cur.parent;
  }
  return parts.join(" ");
}

interface DiscoveredLeaf {
  readonly index: number;
  readonly entry: CircusTestEntry;
  readonly runnable: boolean;
}

function collectTestLeaves(
  root: CircusDescribeBlock,
  hasFocusedTests: boolean,
  testNamePattern: RegExp | null,
): DiscoveredLeaf[] {
  const leaves: DiscoveredLeaf[] = [];
  const walk = (block: CircusDescribeBlock, parentSkipped: boolean): void => {
    const blockSkipped = parentSkipped || block.mode === "skip";
    for (const child of block.children) {
      if (child.type === "describeBlock") {
        walk(child, blockSkipped);
      } else if (child.type === "test") {
        const index = leaves.length;
        const isTodo = child.mode === "todo";
        const isSkipped =
          blockSkipped ||
          child.mode === "skip" ||
          (hasFocusedTests && child.mode !== "only") ||
          (testNamePattern !== null && !testNamePattern.test(fullNameOfTest(child)));
        leaves.push({ index, entry: child, runnable: !isTodo && !isSkipped });
      }
    }
  };
  walk(root, false);
  return leaves;
}

function copyFunctionDescriptors(src: object, dest: object): void {
  for (const key of Reflect.ownKeys(src)) {
    if (key === "length" || key === "name" || key === "prototype") continue;
    const desc = Reflect.getOwnPropertyDescriptor(src, key);
    if (desc !== undefined) {
      Object.defineProperty(dest, key, desc);
    }
  }
}

/**
 * Remaps host-realm Error / DOMException instances into the Jest VM realm's
 * corresponding constructors so `expect(...).toThrow(RangeError)` and
 * `e instanceof Error` pass inside Jest's vm.Context.
 */
function remapErrorToVmRealm(
  err: unknown,
  vmGlobal: Record<string, unknown>,
  seen: Map<object, unknown> = new Map(),
): unknown {
  if (err === null || typeof err !== "object") return err;
  if (seen.has(err)) return seen.get(err);
  const VmError = vmGlobal["Error"] as ErrorConstructor | undefined;
  const VmDOMException = vmGlobal["DOMException"] as
    | (new (message?: string, name?: string) => Error)
    | undefined;

  if (typeof VmError === "function" && err instanceof VmError) return err;
  if (typeof VmDOMException === "function" && err instanceof VmDOMException) return err;

  if (
    typeof globalThis.DOMException === "function" &&
    err instanceof globalThis.DOMException &&
    typeof VmDOMException === "function"
  ) {
    const mapped = new VmDOMException(err.message, err.name);
    seen.set(err, mapped);
    if (err.stack !== undefined) {
      mapped.stack = err.stack;
    }
    return mapped;
  }

  if (err instanceof Error) {
    const VmAggregateError = vmGlobal["AggregateError"] as
      | (new (errors: Iterable<unknown>, message?: string) => AggregateError)
      | undefined;
    if (
      ((typeof AggregateError === "function" && err instanceof AggregateError) || err.name === "AggregateError") &&
      typeof VmAggregateError === "function"
    ) {
      const mapped = new VmAggregateError([], err.message) as AggregateError &
        Record<string, unknown>;
      seen.set(err, mapped);
      const rawErrors = (err as AggregateError).errors;
      mapped.errors = Array.isArray(rawErrors)
        ? rawErrors.map((item) => remapErrorToVmRealm(item, vmGlobal, seen))
        : [];
      if (err.stack !== undefined) {
        mapped.stack = err.stack;
      }
      const errRec = err as unknown as Record<string, unknown>;
      if ("code" in errRec) mapped["code"] = errRec["code"];
      if ("cause" in errRec) {
        Object.defineProperty(mapped, "cause", {
          value: remapErrorToVmRealm(errRec["cause"], vmGlobal, seen),
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
      for (const key of Object.keys(errRec)) {
        if (!(key in mapped)) {
          mapped[key] = errRec[key];
        }
      }
      return mapped;
    }
    const ctorMap: Record<string, unknown> = {
      RangeError: vmGlobal["RangeError"],
      TypeError: vmGlobal["TypeError"],
      SyntaxError: vmGlobal["SyntaxError"],
      URIError: vmGlobal["URIError"],
      ReferenceError: vmGlobal["ReferenceError"],
      EvalError: vmGlobal["EvalError"],
    };
    const Ctor = (typeof ctorMap[err.name] === "function" ? ctorMap[err.name] : VmError) as
      | ErrorConstructor
      | undefined;
    if (typeof Ctor === "function") {
      const mapped = new Ctor(err.message) as Error & Record<string, unknown>;
      seen.set(err, mapped);
      if (err.name && mapped.name !== err.name) {
        mapped.name = err.name;
      }
      if (err.stack !== undefined) {
        mapped.stack = err.stack;
      }
      const errRec = err as unknown as Record<string, unknown>;
      if ("code" in errRec) mapped["code"] = errRec["code"];
      if ("cause" in errRec) {
        Object.defineProperty(mapped, "cause", {
          value: remapErrorToVmRealm(errRec["cause"], vmGlobal, seen),
          enumerable: false,
          configurable: true,
          writable: true,
        });
      }
      for (const key of Object.keys(errRec)) {
        if (!(key in mapped)) {
          mapped[key] = errRec[key];
        }
      }
      return mapped;
    }
  }
  return err;
}

function wrapFnForVmRealm<T extends (...args: unknown[]) => unknown>(
  fn: T,
  vmGlobal: Record<string, unknown>,
  thisArg?: unknown,
): T {
  const wrapped = function (this: unknown, ...args: unknown[]): unknown {
    try {
      const res = fn.apply(thisArg !== undefined ? thisArg : this, args);
      if (
        res !== null &&
        (typeof res === "object" || typeof res === "function") &&
        typeof (res as PromiseLike<unknown>).then === "function"
      ) {
        return (res as Promise<unknown>).then(undefined, (err: unknown) => {
          throw remapErrorToVmRealm(err, vmGlobal);
        });
      }
      return res;
    } catch (err) {
      throw remapErrorToVmRealm(err, vmGlobal);
    }
  };
  copyFunctionDescriptors(fn, wrapped);
  return wrapped as unknown as T;
}

function wrapDstForVmRealm<T extends object>(
  targetDst: T,
  vmGlobal: Record<string, unknown>,
  wrapMethodResult?: (prop: string | symbol, value: unknown) => unknown,
): T {
  const wrapMethod = (prop: string | symbol, fn: (...args: unknown[]) => unknown) => {
    if (wrapMethodResult !== undefined) {
      return wrapFnForVmRealm(
        function (this: unknown, ...args: unknown[]): unknown {
          const res = fn.apply(targetDst, args);
          if (
            res !== null &&
            (typeof res === "object" || typeof res === "function") &&
            typeof (res as PromiseLike<unknown>).then === "function"
          ) {
            return (res as Promise<unknown>).then((resolved) =>
              wrapMethodResult(prop, resolved),
            );
          }
          return wrapMethodResult(prop, res);
        },
        vmGlobal,
        targetDst,
      );
    }
    return wrapFnForVmRealm(fn, vmGlobal, targetDst);
  };

  // Pre-wrap own function properties onto a fresh wrapper object so Object.freeze(session|standin)
  // freezes the already-wrapped VM-realm-remapping methods instead of exposing raw host functions.
  const shell: Record<string | symbol, unknown> = Object.create(Object.getPrototypeOf(targetDst));
  for (const key of Reflect.ownKeys(targetDst)) {
    const desc = Reflect.getOwnPropertyDescriptor(targetDst, key);
    if (!desc) continue;
    if ("value" in desc && typeof desc.value === "function") {
      Object.defineProperty(shell, key, {
        ...desc,
        value: wrapMethod(key, desc.value as (...args: unknown[]) => unknown),
      });
    } else if (desc.get || desc.set) {
      Object.defineProperty(shell, key, {
        enumerable: desc.enumerable,
        configurable: desc.configurable,
        get: desc.get
          ? () => {
              try {
                return desc.get!.call(targetDst);
              } catch (err) {
                throw remapErrorToVmRealm(err, vmGlobal);
              }
            }
          : undefined,
        set: desc.set
          ? (v: unknown) => {
              try {
                (desc.set as (this: unknown, value: unknown) => void).call(targetDst, v);
              } catch (err) {
                throw remapErrorToVmRealm(err, vmGlobal);
              }
            }
          : undefined,
      });
    } else {
      Object.defineProperty(shell, key, desc);
    }
  }
  return shell as T;
}

function wrapControllerForVmRealm<T extends object>(
  controller: T,
  vmGlobal: Record<string, unknown>,
): T {
  return new Proxy(controller, {
    get(target, prop) {
      let value: unknown;
      try {
        value = Reflect.get(target, prop, target);
      } catch (err) {
        throw remapErrorToVmRealm(err, vmGlobal);
      }
      if (typeof value !== "function") return value;
      const fn = value as (...args: unknown[]) => unknown;
      if (prop === "_suspendForOrchestrator") {
        return wrapFnForVmRealm(
          function (this: unknown, ...args: unknown[]): unknown {
            const restore = fn.apply(target, args);
            return typeof restore === "function"
              ? wrapFnForVmRealm(restore as (...a: unknown[]) => unknown, vmGlobal)
              : restore;
          },
          vmGlobal,
          target,
        );
      }
      return wrapFnForVmRealm(fn, vmGlobal, target);
    },
  });
}

function wrapStandinForVmRealm<T extends object>(standin: T, vmGlobal: Record<string, unknown>): T {
  return wrapDstForVmRealm(standin, vmGlobal, (prop, resolved) => {
    if (prop === "nextRequest" && resolved !== null && typeof resolved === "object") {
      return wrapDstForVmRealm(resolved as object, vmGlobal);
    }
    return resolved;
  });
}

/** @internal Exported for cross-realm unit tests. */
export function wrapSystemSessionForVmRealm<T extends object>(
  session: T,
  vmGlobal: Record<string, unknown>,
): T {
  return wrapDstForVmRealm(session, vmGlobal, (prop, resolved) => {
    if (prop === "service" && resolved !== null && typeof resolved === "object") {
      return wrapDstForVmRealm(resolved as object, vmGlobal);
    }
    if (prop === "actPending" && resolved !== null && typeof resolved === "object") {
      const rec = resolved as { settled?: unknown };
      if (
        rec.settled !== null &&
        rec.settled !== undefined &&
        (typeof rec.settled === "object" || typeof rec.settled === "function") &&
        typeof (rec.settled as PromiseLike<unknown>).then === "function"
      ) {
        const wrappedSettled = (rec.settled as Promise<unknown>).catch((err: unknown) => {
          throw remapErrorToVmRealm(err, vmGlobal);
        });
        // Preserve makeDeferred()'s unhandled-rejection guard without swallowing explicit awaits.
        wrappedSettled.catch(() => {});
        return {
          ...rec,
          settled: wrappedSettled,
        };
      }
    }
    return resolved;
  });
}

function wrapHostMethodOnObject(
  obj: Record<string, unknown> | undefined,
  prop: string,
  vmGlobal: Record<string, unknown>,
  restorers: Array<() => void>,
  customWrap?: (orig: (...args: unknown[]) => unknown) => (...args: unknown[]) => unknown,
): void {
  if (!obj || typeof obj[prop] !== "function") return;
  const orig = obj[prop] as (...args: unknown[]) => unknown;
  const desc = Reflect.getOwnPropertyDescriptor(obj, prop);
  if (desc && !desc.writable && !desc.configurable) return;
  const wrapped = customWrap ? customWrap(orig) : wrapFnForVmRealm(orig, vmGlobal, obj);
  Object.defineProperty(obj, prop, {
    value: wrapped,
    writable: desc?.writable ?? true,
    enumerable: desc?.enumerable ?? false,
    configurable: desc?.configurable ?? true,
  });
  restorers.push(() => {
    if (desc !== undefined) {
      Object.defineProperty(obj, prop, desc);
    } else {
      delete obj[prop];
    }
  });
}

export default class TearJestEnvironment extends BaseNodeEnvironment {
  private _detachRealm: (() => void) | null = null;
  private readonly _restoreWrappers: Array<() => void> = [];
  private readonly _relFile: string;
  private readonly _absFile: string;
  private readonly _options: TearJestRunnerOptions;
  private readonly _failOnLeakedTimers: boolean;
  private readonly _inertCircusTimers = new WeakSet<object>();
  private readonly _seenNames = new Map<string, number>();
  private _occurrenceByTest = new WeakMap<CircusTestEntry, number>();
  private _activeTest: CircusTestEntry | null = null;
  private readonly _rejectedTests = new WeakSet<CircusTestEntry>();

  constructor(...args: ConstructorParameters<typeof BaseNodeEnvironment>) {
    super(...args);
    const [config, context] = args;
    const rootDir = config.projectConfig.rootDir;
    this._absFile = path.resolve(context.testPath);
    this._relFile = path.relative(rootDir, this._absFile).replace(/\\/g, "/");
    const rawOpts = extractRawRunnerOptions(
      config.projectConfig as {
        testEnvironmentOptions?: Record<string, unknown>;
        globals?: Record<string, unknown>;
      },
    );
    this._options = parseRunnerOptions(rawOpts);
    this._failOnLeakedTimers = resolveFailOnLeakedTimers(this._options);
  }

  override async setup(): Promise<void> {
    await super.setup();
    const vmGlobal = this.global as unknown as Record<string, unknown>;
    this._detachRealm = attachRealm(vmGlobal);

    // Wrap host-realm API wrappers attached by attachRealm() so TypeError / RangeError /
    // DOMException thrown inside them are instances of the Jest VM realm's constructors.
    // Record descriptor restorers so teardown() restores shared outer singletons cleanly
    // BEFORE _detachRealm() runs.
    const restorers = this._restoreWrappers;
    wrapHostMethodOnObject(vmGlobal["Atomics"] as Record<string, unknown> | undefined, "wait", vmGlobal, restorers);
    wrapHostMethodOnObject(vmGlobal["Atomics"] as Record<string, unknown> | undefined, "waitAsync", vmGlobal, restorers);
    wrapHostMethodOnObject(vmGlobal["Atomics"] as Record<string, unknown> | undefined, "notify", vmGlobal, restorers);
    wrapHostMethodOnObject(vmGlobal["crypto"] as Record<string, unknown> | undefined, "getRandomValues", vmGlobal, restorers);
    wrapHostMethodOnObject(vmGlobal["crypto"] as Record<string, unknown> | undefined, "randomUUID", vmGlobal, restorers);
    wrapHostMethodOnObject(
      vmGlobal["AbortSignal"] as Record<string, unknown> | undefined,
      "timeout",
      vmGlobal,
      restorers,
      (orig) => {
        const abortSignalObj = vmGlobal["AbortSignal"];
        const wrapped = function timeout(this: unknown, ...args: unknown[]): unknown {
          let sig: unknown;
          try {
            sig = orig.apply(abortSignalObj, args);
          } catch (err) {
            throw remapErrorToVmRealm(err, vmGlobal);
          }
          if (sig !== null && typeof sig === "object") {
            const proto = Object.getPrototypeOf(sig);
            const reasonDesc = proto ? Reflect.getOwnPropertyDescriptor(proto, "reason") : undefined;
            if (reasonDesc && typeof reasonDesc.get === "function") {
              const origGet = reasonDesc.get;
              Object.defineProperty(sig, "reason", {
                get() {
                  return remapErrorToVmRealm(origGet.call(sig), vmGlobal);
                },
                enumerable: reasonDesc.enumerable ?? true,
                configurable: true,
              });
            }
          }
          return sig;
        };
        copyFunctionDescriptors(orig, wrapped);
        return wrapped;
      },
    );

    for (const timerKey of ["setInterval", "clearInterval", "setImmediate", "clearImmediate", "queueMicrotask"]) {
      wrapHostMethodOnObject(vmGlobal, timerKey, vmGlobal, restorers);
    }

    // Wrap vmGlobal.WeakRef so calling WeakRef() without `new` throws a VM-realm TypeError
    // while preserving `new WeakRef(target)` construction and `WeakRef.prototype`.
    const origWeakRef = vmGlobal["WeakRef"] as (new <T extends object>(target: T) => WeakRef<T>) | undefined;
    if (typeof origWeakRef === "function") {
      const weakRefDesc = Reflect.getOwnPropertyDescriptor(vmGlobal, "WeakRef");
      if (!weakRefDesc || weakRefDesc.writable || weakRefDesc.configurable) {
        const WrappedWeakRef = function WeakRef(this: unknown, ...args: unknown[]): unknown {
          try {
            if (new.target === undefined) {
              return (origWeakRef as unknown as (...a: unknown[]) => unknown)(...args);
            }
            const targetCtor =
              (new.target as unknown) === (WrappedWeakRef as unknown) ? origWeakRef : new.target;
            return Reflect.construct(origWeakRef, args, targetCtor);
          } catch (err) {
            throw remapErrorToVmRealm(err, vmGlobal);
          }
        };
        Object.defineProperty(WrappedWeakRef, "prototype", {
          value: origWeakRef.prototype,
          writable: false,
        });
        Object.defineProperty(vmGlobal, "WeakRef", {
          value: WrappedWeakRef,
          writable: weakRefDesc?.writable ?? true,
          enumerable: weakRefDesc?.enumerable ?? false,
          configurable: weakRefDesc?.configurable ?? true,
        });
        restorers.push(() => {
          if (weakRefDesc !== undefined) {
            Object.defineProperty(vmGlobal, "WeakRef", weakRefDesc);
          } else {
            delete vmGlobal["WeakRef"];
          }
        });
      }
    }

    const vmDst = wrapDstForVmRealm(dst, vmGlobal, (prop, resolved) => {
      if (prop === "standin" && resolved !== null && typeof resolved === "object") {
        return wrapStandinForVmRealm(resolved as object, vmGlobal);
      }
      return resolved;
    });
    vmGlobal["dst"] = vmDst;

    // Intercept jest-circus's internal per-test/per-hook timeout timer inside the VM realm
    // (two-gate check inspecting ONLY the immediate caller frame so user code cannot spoof it)
    // and return an inert no-op handle instead of arming a libuv timer on Ring 1's virtualized
    // CLOCK_MONOTONIC. Parent `watchdogMs` bounds real hangs.
    const virtualSetTimeout = vmGlobal["setTimeout"] as typeof globalThis.setTimeout | undefined;
    const virtualClearTimeout = vmGlobal["clearTimeout"] as typeof globalThis.clearTimeout | undefined;
    if (typeof virtualSetTimeout === "function" && typeof virtualClearTimeout === "function") {
      const inertTimers = this._inertCircusTimers;
      const createInertHandle = (): ReturnType<typeof globalThis.setTimeout> => {
        const handle = {
          ref() { return handle; },
          unref() { return handle; },
          refresh() { return handle; },
          hasRef() { return false; },
          [Symbol.toPrimitive]() { return 0; },
        };
        inertTimers.add(handle);
        return handle as unknown as ReturnType<typeof globalThis.setTimeout>;
      };

      const wrappedSetTimeout = function setTimeout(
        fn: (...args: unknown[]) => void,
        delay?: number,
        ...rest: unknown[]
      ) {
        if (
          rest.length === 0 &&
          typeof fn === "function" &&
          CIRCUS_TIMEOUT_FN_RE.test(Function.prototype.toString.call(fn))
        ) {
          const callerFrame = (new Error().stack ?? "").split("\n")[2] ?? "";
          if (CIRCUS_CALLER_FRAME_RE.test(callerFrame)) {
            return createInertHandle();
          }
        }
        try {
          return virtualSetTimeout(fn, delay, ...rest);
        } catch (err) {
          throw remapErrorToVmRealm(err, vmGlobal);
        }
      };
      copyFunctionDescriptors(virtualSetTimeout, wrappedSetTimeout);
      vmGlobal["setTimeout"] = wrappedSetTimeout;

      vmGlobal["clearTimeout"] = function clearTimeout(id: unknown) {
        if (id !== undefined && id !== null && typeof id === "object" && inertTimers.has(id)) {
          return;
        }
        try {
          return virtualClearTimeout(id as ReturnType<typeof setTimeout>);
        } catch (err) {
          throw remapErrorToVmRealm(err, vmGlobal);
        }
      };
    }

    const relFile = this._relFile;
    const absFile = this._absFile;
    const failOnLeakedTimers = this._failOnLeakedTimers;

    const vmOpenTest = wrapFnForVmRealm(
      (async (...args: Parameters<typeof openTest>) => {
        const session = await openTest(...args);
        return wrapDstForVmRealm(session, vmGlobal);
      }) as unknown as (...args: unknown[]) => unknown,
      vmGlobal,
    );

    const vmOpenSystem = wrapFnForVmRealm(
      (async (...args: Parameters<typeof openSystem>) => {
        const session = await openSystem(...args);
        return wrapSystemSessionForVmRealm(session, vmGlobal);
      }) as unknown as (...args: unknown[]) => unknown,
      vmGlobal,
    );

    const vmOpenComponent = wrapFnForVmRealm(
      (async (...args: Parameters<typeof openComponent>) => {
        const session = await openComponent(...args);
        return wrapSystemSessionForVmRealm(session, vmGlobal);
      }) as unknown as (...args: unknown[]) => unknown,
      vmGlobal,
    );

    let cachedCtrl: ReturnType<typeof currentDstController> = null;
    let cachedWrappedCtrl: ReturnType<typeof currentDstController> = null;
    const vmCurrentDstController = wrapFnForVmRealm(
      (() => {
        const ctrl = currentDstController();
        if (ctrl === null) {
          cachedCtrl = null;
          cachedWrappedCtrl = null;
          return null;
        }
        if (ctrl !== cachedCtrl) {
          cachedCtrl = ctrl;
          cachedWrappedCtrl = wrapControllerForVmRealm(ctrl, vmGlobal);
        }
        return cachedWrappedCtrl;
      }) as unknown as (...args: unknown[]) => unknown,
      vmGlobal,
    );

    Object.defineProperty(vmGlobal, "__tearDstBridge", {
      value: {
        dst: vmDst,
        TEAR_DEFAULT_EPOCH_NS,
        currentDstController: vmCurrentDstController,
        virtualPidForFile: wrapFnForVmRealm(
          virtualPidForFile as unknown as (...args: unknown[]) => unknown,
          vmGlobal,
        ),
        fnv1a64: wrapFnForVmRealm(
          fnv1a64 as unknown as (...args: unknown[]) => unknown,
          vmGlobal,
        ),
        openTest: vmOpenTest,
        openSystem: vmOpenSystem,
        openComponent: vmOpenComponent,
      },
      enumerable: false,
      configurable: true,
      writable: false,
    });

    Object.defineProperty(vmGlobal, "__tearDstHooks", {
      value: {
        relFile,
        lifecycleManaged: true,
        beginTest(fullName: string) {
          const ctrl = currentDstController();
          if (ctrl === null) {
            throw remapErrorToVmRealm(
              new Error("@tear/jest-runner: DstController not initialized in worker"),
              vmGlobal,
            );
          }
          ctrl._beginTest({ file: relFile, absFile, fullName });
        },
        async endTest() {
          const ctrl = currentDstController();
          if (ctrl === null) return;
          try {
            await ctrl._endTest({ failOnLeakedTimers });
          } catch (err) {
            throw remapErrorToVmRealm(err, vmGlobal);
          }
        },
      },
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }

  async handleTestEvent(event: CircusEvent, state: CircusState): Promise<void> {
    if (event.name === "run_start") {
      const root = state.rootDescribeBlock;
      if (root !== undefined) {
        const leaves = collectTestLeaves(
          root,
          Boolean(state.hasFocusedTests),
          state.testNamePattern ?? null,
        );
        // Pre-compute duplicate-title occurrence indices across the full file tree so
        // duplicate titles get distinct deterministic seeds in BOTH isolate:"file" and isolate:"test",
        // while single-occurrence titles keep their exact unmodified fullName (-t invariant).
        const occMap = new WeakMap<CircusTestEntry, number>();
        const counts = new Map<string, number>();
        for (const leaf of leaves) {
          if (leaf.entry.mode === "todo") continue;
          const name = fullNameOfTest(leaf.entry) || "(anonymous)";
          const n = counts.get(name) ?? 0;
          occMap.set(leaf.entry, n);
          counts.set(name, n + 1);
        }
        this._occurrenceByTest = occMap;

        const isolateControl = globalThis.__tearIsolateControl;
        if (isolateControl !== undefined) {
          if (isolateControl.action.mode === "discover") {
            isolateControl.discoveredIndices = leaves
              .filter((l) => l.runnable)
              .map((l) => l.index);
            for (const leaf of leaves) {
              if (leaf.entry.mode !== "todo") {
                leaf.entry.mode = "skip";
              }
            }
          } else if (isolateControl.action.mode === "runIndex") {
            const targetIdx = isolateControl.action.index;
            for (const leaf of leaves) {
              if (leaf.entry.mode !== "todo" && leaf.index !== targetIdx) {
                leaf.entry.mode = "skip";
              }
            }
          }
        }
      }
      return;
    }

    if (event.name === "test_started" && event.test !== undefined) {
      const isIsolateTest =
        globalThis.__tearIsolateControl !== undefined ||
        resolveIsolateMode(this._options) === "test";
      if (!isIsolateTest && (event.test.concurrent === true || this._activeTest !== null)) {
        this._rejectedTests.add(event.test);
        event.test.errors.push(
          new Error(
            '@tear/jest-runner: test.concurrent is not supported under isolate: "file"; use isolate: "test" or sequential test()',
          ),
        );
        return;
      }

      const ctrl = currentDstController();
      if (ctrl === null) {
        throw new Error("@tear/jest-runner: DstController not initialized in worker");
      }
      const rawFullName = fullNameOfTest(event.test) || "(anonymous)";
      let occ = this._occurrenceByTest.get(event.test);
      if (occ === undefined) {
        occ = this._seenNames.get(rawFullName) ?? 0;
        this._seenNames.set(rawFullName, occ + 1);
      }
      const seedName = occ > 0 ? `${rawFullName}#${occ}` : rawFullName;
      this._activeTest = event.test;
      ctrl._beginTest({ file: this._relFile, absFile: this._absFile, fullName: seedName });
      return;
    }

    if (event.name === "test_done" && event.test !== undefined) {
      if (this._rejectedTests.delete(event.test)) {
        return;
      }
      if (this._activeTest === event.test) {
        this._activeTest = null;
      }
      const ctrl = currentDstController();
      if (ctrl === null) return;
      try {
        await ctrl._endTest({ failOnLeakedTimers: this._failOnLeakedTimers });
      } catch (err) {
        event.test.errors.push(err);
      }
    }
  }

  override async teardown(): Promise<void> {
    this._activeTest = null;
    try {
      await currentDstController()?._endTest();
    } catch {
      // Safety net teardown if a test aborted outside test_done.
    }

    const vmGlobal = this.global as unknown as Record<string, unknown>;
    delete vmGlobal["dst"];
    delete vmGlobal["__tearDstBridge"];
    delete vmGlobal["__tearDstHooks"];

    for (let i = this._restoreWrappers.length - 1; i >= 0; i--) {
      this._restoreWrappers[i]!();
    }
    this._restoreWrappers.length = 0;

    this._detachRealm?.();
    this._detachRealm = null;
    await super.teardown();
  }
}

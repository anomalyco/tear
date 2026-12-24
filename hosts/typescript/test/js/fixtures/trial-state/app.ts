/** An app that leaves a global, an env var and a listener behind, and can clobber host state. */
const g = globalThis as unknown as {
  __db?: { rows: number };
  __hostGlobal?: string;
  __hostDelete?: string;
  __dupListener?: () => void;
  __order1?: () => void;
  fetch?: unknown;
  Date?: unknown;
  setTimeout?: unknown;
};

g.__db ??= { rows: 0 };
g.__db.rows += 1;
const envBefore = process.env.APP_MODE ?? null;
process.env.APP_MODE = "app";
process.on("SIGTERM", () => {});

export interface Snapshot {
  rows: number;
  envBefore: string | null;
  envNow: string | null;
  term: number;
  hostGlobal: string | null;
  hostDelete: string | null;
  hostVar: string | null;
  hostDeleteEnv: string | null;
  hostListenerCount: number;
  dupCount: number;
  addedCount: number;
}

export function snapshot(): Snapshot {
  return {
    rows: g.__db!.rows,
    envBefore,
    envNow: process.env.APP_MODE ?? null,
    term: process.listenerCount("SIGTERM"),
    hostGlobal: g.__hostGlobal ?? null,
    hostDelete: g.__hostDelete ?? null,
    hostVar: process.env.HOST_VAR ?? null,
    hostDeleteEnv: process.env.HOST_DELETE ?? null,
    hostListenerCount: process.listenerCount("tear-test-host"),
    dupCount: process.listenerCount("tear-test-dup"),
    addedCount: process.listenerCount("tear-test-added"),
  };
}

export function mutate(kind: string): unknown {
  if (kind === "mutate") {
    g.__hostGlobal = "clobbered";
    delete g.__hostDelete;
    process.env.HOST_VAR = "changed";
    delete process.env.HOST_DELETE;
    process.removeAllListeners("tear-test-host");
    process.on("tear-test-added", () => {});
    const dup = g.__dupListener!;
    process.on("tear-test-dup", dup);
    process.on("tear-test-dup", dup);
    return snapshot();
  }
  if (kind === "replaceEnv") {
    (process as unknown as { env: Record<string, string> }).env = { ONLY: "replaced" };
    return { only: process.env.ONLY ?? null, hostVar: process.env.HOST_VAR ?? null };
  }
  if (kind === "tear") {
    g.fetch = () => {
      throw new Error("clobbered");
    };
    g.Date = class {};
    delete g.setTimeout;
    process.removeAllListeners("unhandledRejection");
    return { date: typeof g.Date, setTimeout: typeof g.setTimeout };
  }
  if (kind === "newListener") {
    process.on("removeListener", () => {
      throw new Error("app removeListener ran during restore");
    });
    process.on("removeListener", () => {
      throw new Error("app removeListener ran during restore");
    });
    process.on("newListener", () => {
      throw new Error("app newListener ran during restore");
    });
    return "armed";
  }
  if (kind === "once") {
    process.once("SIGUSR2", () => {});
    return "armed";
  }
  if (kind === "emitOnce") {
    process.removeAllListeners("tear-test-host");
    const before = process.listenerCount("tear-test-host-once");
    process.emit("tear-test-host-once");
    return { before, after: process.listenerCount("tear-test-host-once") };
  }
  if (kind === "addTail") {
    process.on("tear-test-tail-a", () => {});
    process.prependListener("tear-test-tail-b", () => {});
    return "armed";
  }
  if (kind === "removeFirst") {
    process.removeListener("tear-test-order", g.__order1!);
    return process.listenerCount("tear-test-order");
  }
  if (kind === "readOnlyEnv") {
    Object.defineProperty(process, "env", { value: { ONLY: "replaced" }, writable: false, configurable: true });
    return { only: process.env.ONLY ?? null };
  }
  if (kind === "breakListeners") {
    g.__hostGlobal = "clobbered";
    process.env.HOST_VAR = "changed";
    process.on("tear-test-added", () => {});
    (process as unknown as { removeListener: () => never }).removeListener = () => {
      throw new Error("removeListener boom");
    };
    return "armed";
  }
  if (kind === "markExit") {
    const listener = () => {};
    (listener as unknown as Record<symbol, true>)[Symbol.for("@tear/host/listener")] = true;
    process.once("exit", listener);
    return "armed";
  }
  if (kind === "replaceEmit") {
    process.on("tear-test-emit", () => {});
    (process as unknown as { emit: () => never }).emit = () => {
      throw new Error("app emit ran");
    };
    return "armed";
  }
  if (kind === "replaceProcess") {
    g.__hostGlobal = "clobbered";
    process.env.HOST_VAR = "changed";
    process.on("tear-test-added", () => {});
    const real = process;
    (globalThis as unknown as { process: unknown }).process = {
      fake: true,
      nextTick: real.nextTick.bind(real),
      stdout: real.stdout,
      stderr: real.stderr,
    };
    return "armed";
  }
  return null;
}

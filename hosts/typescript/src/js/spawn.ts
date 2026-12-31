/**
 * Subprocesses through tear's switch (`js({ spawn: "shell" })`): `Bun.spawn` and
 * `node:child_process` `spawn`, `exec` and `execFile` send `POST <spawn service>/spawn` with the
 * command as JSON, and the service's answer is the process: a one-shot JSON body
 * (`{ exitCode, signal, stdout, stderr }`, or `{ error }` for a spawn that failed), or a stream of
 * NDJSON events (`{ stdout }`, `{ stderr }`, `{ exit, signal }`, `{ error }`). Killing the
 * process aborts the request (a `reset` the model sees as a cancelled call); a cut connection is
 * a `SIGKILL`. No real process ever starts, and the child's PID comes from a per-node counter.
 */
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { types } from "node:util";
import { type SpawnApi, trackLocalIo } from "../system/hooks.ts";
import { normalizeSignal, signalStatus } from "../system/signals.ts";

export { normalizeSignal, signalStatus };

/** What the subprocesses need from the platform. */
export interface SpawnPort {
  /** The spawn service's `/spawn` URL. */
  readonly url: string;
  /** The next child PID of the node. */
  pid(): number;
  /** Sends a request through the switch (the platform's `fetch`): the request takes its place at once. */
  fetch(input: string, init: RequestInit): Promise<Response>;
  /**
   * Fails the node's current request with what the app's code threw from a callback tear ran (a
   * listener, `onExit`, an `exec` callback), instead of an uncaught exception.
   */
  fail(err: unknown): void;
  /** Keeps a process open until it ends; the trial's close drops what's left. Returns its release. */
  track(p: TrackedProcess): () => void;
}

/** A running subprocess, as the platform keeps it until it ends. */
export interface TrackedProcess {
  readonly pid: number;
  /** `process.kill` on its PID: kills it with `signal`, a signal's name. */
  kill(signal: string): void;
  /** The trial closed: it never ends, and none of the app's callbacks run. */
  drop(): void;
}

/** The request body: the command, and the options only when given. */
export interface SpawnBody {
  cmd: string[];
  cwd?: string;
  env?: Record<string, string>;
  shell?: true | string;
  stdin?: string;
  stdinBytes?: string;
}

const utf8 = new TextEncoder();

function bytesOfField(text: unknown, base64: unknown): Uint8Array {
  if (typeof base64 === "string") return new Uint8Array(Buffer.from(base64, "base64"));
  if (typeof text === "string") return utf8.encode(text);
  return new Uint8Array(0);
}

/** `stdin` as text when it's valid UTF-8, else `stdinBytes` as base64. */
function stdinField(bytes: Uint8Array): Pick<SpawnBody, "stdin" | "stdinBytes"> {
  try {
    return { stdin: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes) };
  } catch {
    return { stdinBytes: Buffer.from(bytes).toString("base64") };
  }
}

function cwdOf(cwd: unknown): string | undefined {
  if (cwd instanceof URL) return fileURLToPath(cwd);
  if (typeof cwd === "string") return cwd;
  return undefined;
}

function envOf(env: unknown): Record<string, string> | undefined {
  if (env === undefined || env === null || typeof env !== "object") return undefined;
  const out: Record<string, string> = {};
  for (const key of Object.keys(env).sort()) {
    const v = (env as Record<string, unknown>)[key];
    if (v !== undefined) out[key] = String(v);
  }
  return out;
}

/** The request body, with only the options that were given. */
function body(cmd: string[], o: { cwd?: unknown; env?: unknown; shell?: unknown }): SpawnBody {
  const out: SpawnBody = { cmd };
  const cwd = cwdOf(o.cwd);
  if (cwd !== undefined) out.cwd = cwd;
  const env = envOf(o.env);
  if (env !== undefined) out.env = env;
  if (typeof o.shell === "string" && o.shell !== "") out.shell = o.shell;
  else if (o.shell) out.shell = true;
  return out;
}

/** An error with an errno-style `code`, as a failed spawn reports it. */
function spawnError(code: string, message: string | undefined, cmd: string[]): Error {
  return Object.assign(new Error(message ?? `spawn ${cmd[0] ?? ""} ${code}`), {
    code,
    syscall: `spawn ${cmd[0] ?? ""}`,
    path: cmd[0],
    spawnargs: cmd.slice(1),
  });
}

/** Where a run's output and end go. */
interface Sink {
  /** The service answered: the process started. */
  spawned(): void;
  stdout(bytes: Uint8Array): void;
  stderr(bytes: Uint8Array): void;
  exit(code: number | null, signal: string | null): void;
  error(err: Error): void;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * One subprocess's request through the switch, from the request to its exit. The request goes out
 * when the process starts, in call order; a body that needs reading first (`Bun.spawn`'s `stdin`
 * as a `Blob`) is streamed into the request, so it keeps its place and the node waits for it.
 */
class Run {
  private finished = false;
  private bodyError: unknown = undefined;
  private readonly controller = new AbortController();

  private readonly port: SpawnPort;
  private readonly cmd: string[];
  private readonly sink: Sink;

  constructor(
    port: SpawnPort,
    cmd: string[],
    sink: Sink,
  ) {
    this.port = port;
    this.cmd = cmd;
    this.sink = sink;
  }

  get done(): boolean {
    return this.finished;
  }

  start(request: SpawnBody | Promise<SpawnBody>): void {
    const init: RequestInit = { method: "POST", headers: { "content-type": "application/json" }, signal: this.controller.signal };
    if (request instanceof Promise) {
      const self = this;
      init.body = new ReadableStream<Uint8Array>({
        async pull(c) {
          try {
            c.enqueue(utf8.encode(JSON.stringify(await request)));
            c.close();
          } catch (err) {
            self.bodyError = err;
            c.error(err);
          }
        },
      });
      // Node's fetch refuses a streamed body without it.
      (init as RequestInit & { duplex?: "half" }).duplex = "half";
    } else {
      init.body = JSON.stringify(request);
    }
    let sent: Promise<Response>;
    try {
      sent = this.port.fetch(this.port.url, init);
    } catch (err) {
      sent = Promise.reject(err);
    }
    void this.go(sent);
  }

  /** Kills it: the request is aborted (a reset), and the process ends with `signal`. */
  kill(signal: string): boolean {
    if (this.finished) return false;
    this.finished = true;
    this.controller.abort(new DOMException("The process was killed", "AbortError"));
    this.call(() => this.sink.exit(null, signal));
    return true;
  }

  /** The trial closed: the request is dropped, and nothing of the app's runs again. */
  drop(): void {
    if (this.finished) return;
    this.finished = true;
    this.controller.abort(new DOMException("The trial closed", "AbortError"));
  }

  /** Runs the app's side of an event; what it throws fails the node's request. */
  private call(f: () => void): void {
    try {
      f();
    } catch (err) {
      this.port.fail(err);
    }
  }

  private end(f: () => void): void {
    if (this.finished) return;
    this.finished = true;
    this.call(f);
  }

  private async go(sent: Promise<Response>): Promise<void> {
    let res: Response;
    try {
      res = await sent;
    } catch (err) {
      if (this.bodyError !== undefined) {
        // The input couldn't be read: the process never started.
        const e = this.bodyError instanceof Error ? this.bodyError : new Error(String(this.bodyError));
        this.end(() => this.sink.error(e));
      } else if (err instanceof Error && err.name === "SystemFailure") {
        this.end(() => this.sink.error(err));
      } else {
        // A reset (a cut connection) before the answer: the process died.
        this.end(() => this.sink.exit(null, "SIGKILL"));
      }
      return;
    }
    if (this.finished) return;
    const streamed = res.ok && res.status !== 204 && res.body !== null && /ndjson/i.test(res.headers.get("content-type") ?? "");
    if (streamed) await this.stream(res);
    else await this.oneShot(res);
  }

  private async oneShot(res: Response): Promise<void> {
    let text: string;
    try {
      text = await res.text();
    } catch {
      this.end(() => this.sink.exit(null, "SIGKILL"));
      return;
    }
    if (this.finished) return;
    let j: unknown;
    try {
      j = text.trim() === "" ? {} : JSON.parse(text);
    } catch {
      j = undefined;
    }
    if (!isObject(j)) {
      this.end(() => this.sink.error(spawnError("EPROTO", `spawn ${this.cmd[0] ?? ""}: the spawn service's answer isn't a JSON object (${res.status})`, this.cmd)));
      return;
    }
    if (typeof j["error"] === "string" || !res.ok) {
      const code = typeof j["error"] === "string" ? j["error"] : "EPROTO";
      const message = typeof j["message"] === "string" ? j["message"] : res.ok ? undefined : `spawn ${this.cmd[0] ?? ""}: the spawn service answered ${res.status}`;
      this.end(() => this.sink.error(spawnError(code, message, this.cmd)));
      return;
    }
    const answer = j;
    this.end(() => {
      this.sink.spawned();
      const out = bytesOfField(answer["stdout"], answer["stdoutBytes"]);
      const err = bytesOfField(answer["stderr"], answer["stderrBytes"]);
      if (out.length > 0) this.sink.stdout(out);
      if (err.length > 0) this.sink.stderr(err);
      const signal = typeof answer["signal"] === "string" ? answer["signal"] : null;
      const code = typeof answer["exitCode"] === "number" ? answer["exitCode"] : answer["exitCode"] === null || signal !== null ? null : 0;
      this.sink.exit(code, signal);
    });
  }

  private async stream(res: Response): Promise<void> {
    this.call(() => this.sink.spawned());
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      let chunk: Awaited<ReturnType<typeof reader.read>>;
      try {
        chunk = await reader.read();
      } catch {
        // Cut mid-stream (or killed, which already ended it).
        this.end(() => this.sink.exit(null, "SIGKILL"));
        return;
      }
      if (chunk.done) {
        const rest = buffered + decoder.decode();
        if (rest.trim() !== "") this.event(rest);
        this.end(() => this.sink.exit(0, null));
        return;
      }
      buffered += decoder.decode(chunk.value, { stream: true });
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.trim() !== "") this.event(line);
      }
      if (this.finished) {
        // Exited or failed: the rest of the stream is ignored.
        reader.cancel().catch(() => {});
        return;
      }
    }
  }

  /** One NDJSON event; after an exit or an error the rest is ignored. */
  private event(line: string): void {
    if (this.finished) return;
    let e: unknown;
    try {
      e = JSON.parse(line);
    } catch {
      e = undefined;
    }
    if (!isObject(e)) {
      this.end(() => this.sink.error(spawnError("EPROTO", `spawn ${this.cmd[0] ?? ""}: a spawn service line isn't a JSON object: ${line.slice(0, 80)}`, this.cmd)));
      return;
    }
    if (typeof e["error"] === "string") {
      const code = e["error"];
      const message = typeof e["message"] === "string" ? e["message"] : undefined;
      this.end(() => this.sink.error(spawnError(code, message, this.cmd)));
      return;
    }
    const ev = e;
    if ("stdout" in ev || "stdoutBytes" in ev) this.call(() => this.sink.stdout(bytesOfField(ev["stdout"], ev["stdoutBytes"])));
    if ("stderr" in ev || "stderrBytes" in ev) this.call(() => this.sink.stderr(bytesOfField(ev["stderr"], ev["stderrBytes"])));
    if ("exit" in ev) {
      const signal = typeof ev["signal"] === "string" ? ev["signal"] : null;
      const code = typeof ev["exit"] === "number" ? ev["exit"] : null;
      this.end(() => this.sink.exit(code, signal));
    }
  }
}

/** Node's and Bun's `AbortError` (`code: "ABORT_ERR"`). */
class AbortError extends Error {
  readonly code = "ABORT_ERR";
  constructor(cause: unknown) {
    super("The operation was aborted", { cause });
    this.name = "AbortError";
  }
}

// ---------------------------------------------------------------------------------------------
// Bun.spawn

interface BunSpawnOptions {
  cmd?: string[];
  cwd?: string | URL;
  env?: Record<string, string | undefined>;
  stdin?: unknown;
  stdout?: unknown;
  stderr?: unknown;
  stdio?: unknown[];
  onExit?: (proc: unknown, exitCode: number | null, signalCode: string | null, error?: Error) => void;
  signal?: AbortSignal;
  killSignal?: string | number;
  timeout?: number;
}

/** The stdio strings `Bun.spawn` accepts; any other string is a `TypeError`, as in Bun. */
const BUN_STDIO = new Set(["pipe", "inherit", "ignore", "ipc", "overlapped"]);

function checkStdio(v: unknown): void {
  if (typeof v === "string" && !BUN_STDIO.has(v)) {
    throw Object.assign(new TypeError("stdio must be an array of 'inherit', 'pipe', 'ignore', Bun.file(pathOrFd), number, or null"), {
      code: "ERR_INVALID_ARG_TYPE",
    });
  }
}

type StdinField = Pick<SpawnBody, "stdin" | "stdinBytes">;

/** Upfront stdin (`Bun.spawn`'s `stdin` given data), as the request's `stdin`/`stdinBytes`. */
function upfrontStdin(stdin: unknown): StdinField | Promise<StdinField> | null {
  if (types.isAnyArrayBuffer(stdin)) return stdinField(new Uint8Array(stdin));
  if (ArrayBuffer.isView(stdin)) return stdinField(new Uint8Array(stdin.buffer, stdin.byteOffset, stdin.byteLength));
  // A Blob may be a file (`Bun.file`): reading it is the node's local I/O.
  if (stdin instanceof Blob || stdin instanceof Response || stdin instanceof Request) {
    return trackLocalIo(stdin.arrayBuffer()).then((b) => stdinField(new Uint8Array(b)));
  }
  if (stdin instanceof ReadableStream) return new Response(stdin).arrayBuffer().then((b) => stdinField(new Uint8Array(b)));
  return null;
}

/** A `FileSink`-shaped stdin: writes are accepted and not forwarded (the request already went out). */
function fileSink() {
  let open = true;
  const size = (chunk: unknown) =>
    typeof chunk === "string" ? utf8.encode(chunk).length : ArrayBuffer.isView(chunk) || types.isAnyArrayBuffer(chunk) ? chunk.byteLength : 0;
  return {
    write: (chunk: unknown) => (open ? size(chunk) : 0),
    flush: () => 0,
    end: () => {
      open = false;
      return 0;
    },
    start: () => {},
    close: () => {
      open = false;
    },
    ref: () => {},
    unref: () => {},
  };
}

/** `Bun.spawn(cmd, opts)` or `Bun.spawn({ cmd, ...opts })`, through the switch. */
export function bunSpawn(port: SpawnPort, args: unknown[]): unknown {
  const [a, b] = args;
  const opts: BunSpawnOptions = Array.isArray(a) ? ((b ?? {}) as BunSpawnOptions) : ((a ?? {}) as BunSpawnOptions);
  const cmd = (Array.isArray(a) ? a : (opts.cmd ?? [])).map(String);
  if (cmd.length === 0) throw new TypeError("Bun.spawn needs a command");
  const [stdinOpt, stdoutOpt, stderrOpt] = opts.stdio ?? [opts.stdin, opts.stdout, opts.stderr];
  for (const v of [stdinOpt, stdoutOpt, stderrOpt]) checkStdio(v);
  // An aborted signal: no process, no PID, as in Bun.
  if (opts.signal?.aborted) throw new AbortError(opts.signal.reason);
  const killSignal = normalizeSignal(opts.killSignal) ?? "SIGTERM";
  const piped = (v: unknown, fallback: string) => (v === undefined ? fallback : v) === "pipe";
  const input = upfrontStdin(stdinOpt);
  const base = body(cmd, opts);
  const request = input === null ? base : input instanceof Promise ? input.then((i) => ({ ...base, ...i })) : { ...base, ...input };

  const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
  const open = new Set<ReadableStreamDefaultController<Uint8Array>>();
  const stream = (on: boolean): [ReadableStream<Uint8Array> | null, ReadableStreamDefaultController<Uint8Array> | null] => {
    if (!on) return [null, null];
    let ctl!: ReadableStreamDefaultController<Uint8Array>;
    const s = new ReadableStream<Uint8Array>({
      start: (c) => {
        ctl = c;
      },
      cancel: () => {
        open.delete(ctl);
      },
    });
    streams.push(ctl);
    open.add(ctl);
    return [s, ctl];
  };
  const [stdout, outCtl] = stream(piped(stdoutOpt, "pipe"));
  const [stderr, errCtl] = stream(piped(stderrOpt, "inherit"));
  const closeAll = () => {
    for (const c of streams) {
      if (!open.delete(c)) continue;
      try {
        c.close();
      } catch {
        // Already closed.
      }
    }
  };
  const push = (c: ReadableStreamDefaultController<Uint8Array> | null, bytes: Uint8Array) => {
    if (c !== null && open.has(c) && bytes.length > 0) c.enqueue(bytes);
  };

  let resolveExited!: (code: number) => void;
  let rejectExited!: (err: unknown) => void;
  const exited = new Promise<number>((resolve, reject) => {
    resolveExited = resolve;
    rejectExited = reject;
  });
  // A spawn error rejects `exited`; it's never an unhandled rejection of its own.
  exited.catch(() => {});
  let timer: unknown = null;
  const cleanup = () => {
    release();
    if (timer !== null) clearTimeout(timer as ReturnType<typeof setTimeout>);
    timer = null;
    opts.signal?.removeEventListener("abort", onAbort);
  };
  const onExit = (code: number | null, signal: string | null, err: Error | undefined) => {
    try {
      opts.onExit?.(proc, code, signal, err);
    } catch (e) {
      port.fail(e);
    }
  };

  const proc = {
    pid: port.pid(),
    stdin: piped(stdinOpt, "ignore") ? fileSink() : null,
    stdout,
    readable: stdout,
    stderr,
    exited,
    exitCode: null as number | null,
    signalCode: null as string | null,
    killed: false,
    connected: false,
    /** Like Bun's: returns nothing. */
    kill(signal?: string | number): void {
      const name = normalizeSignal(signal);
      if (name !== null && run.kill(name)) proc.killed = true;
    },
    ref() {},
    unref() {},
    disconnect() {},
    send() {
      throw new Error("Bun.spawn under tear: the child has no IPC channel");
    },
    resourceUsage: () => undefined,
    get stdio() {
      return [proc.stdin, proc.stdout, proc.stderr];
    },
    [Symbol.dispose]() {
      proc.kill();
    },
    async [Symbol.asyncDispose]() {
      proc.kill();
      await exited.catch(() => {});
    },
  };

  const run = new Run(port, cmd, {
    spawned: () => {},
    stdout: (bytes) => push(outCtl, bytes),
    stderr: (bytes) => push(errCtl, bytes),
    exit: (code, signal) => {
      cleanup();
      closeAll();
      proc.exitCode = code;
      proc.signalCode = signal;
      onExit(code, signal, undefined);
      resolveExited(signal !== null ? signalStatus(signal) : (code ?? 0));
    },
    error: (err) => {
      cleanup();
      closeAll();
      onExit(null, null, err);
      rejectExited(err);
    },
  });
  // Dropped at the trial's close: it never ends, and none of the app's callbacks run.
  const release = port.track({
    pid: proc.pid,
    kill: (signal) => proc.kill(signal),
    drop: () => {
      run.drop();
      cleanup();
    },
  });
  function onAbort(): void {
    proc.kill(killSignal);
  }
  opts.signal?.addEventListener("abort", onAbort, { once: true });
  if (typeof opts.timeout === "number" && opts.timeout > 0) timer = setTimeout(() => proc.kill(killSignal), opts.timeout);
  run.start(request);
  return proc;
}

// ---------------------------------------------------------------------------------------------
// node:child_process

interface NodeSpawnOptions {
  cwd?: string | URL;
  env?: Record<string, string | undefined>;
  shell?: boolean | string;
  stdio?: unknown;
  signal?: AbortSignal;
  killSignal?: string | number;
  timeout?: number;
  argv0?: string;
}

/** A `ChildProcess`-shaped process answered by the spawn service. */
export class TearChildProcess extends EventEmitter {
  readonly pid: number;
  readonly stdin: PassThrough | null;
  readonly stdout: PassThrough | null;
  readonly stderr: PassThrough | null;
  readonly stdio: [PassThrough | null, PassThrough | null, PassThrough | null];
  readonly spawnfile: string;
  readonly spawnargs: string[];
  readonly connected = false;
  killed = false;
  exitCode: number | null = null;
  signalCode: string | null = null;
  private readonly run: Run;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly cleanups: (() => void)[] = [];
  private spawnEmitted = false;

  private readonly port: SpawnPort;

  constructor(
    port: SpawnPort,
    cmd: string[],
    opts: NodeSpawnOptions,
  ) {
    super();
    this.port = port;
    // Before the child takes a PID: an unknown signal leaves nothing behind.
    const killSignal = normalizeSignal(opts.killSignal) ?? "SIGTERM";
    this.spawnfile = cmd[0]!;
    this.spawnargs = cmd;
    this.pid = port.pid();
    const mode = (i: number) => {
      const s = opts.stdio;
      const v = typeof s === "string" ? s : Array.isArray(s) ? s[i] : undefined;
      return v === undefined || v === null || v === "pipe" || v === "overlapped";
    };
    this.stdin = mode(0) ? new PassThrough() : null;
    // Input written after the spawn isn't forwarded: the request already went out.
    this.stdin?.resume();
    this.stdout = mode(1) ? new PassThrough() : null;
    this.stderr = mode(2) ? new PassThrough() : null;
    this.stdio = [this.stdin, this.stdout, this.stderr];
    this.run = new Run(port, cmd, {
      // The answer comes in a later turn than the spawn, so listeners are on by then.
      spawned: () => this.spawned(),
      stdout: (bytes) => this.stdout?.write(Buffer.from(bytes)),
      stderr: (bytes) => this.stderr?.write(Buffer.from(bytes)),
      exit: (code, signal) => {
        // As in Node, a process that exits has spawned: a connection cut before the answer, or a
        // kill, still comes with `spawn` first (callers waiting on `spawn` or `error` never hang).
        // Only a spawn error has no `spawn`. Never on `kill()`'s stack: with the exit, after it, so
        // listeners added right after a same-turn `kill()` still get it, with `killed` set.
        this.cleanup();
        queueMicrotask(() => {
          this.safely(() => this.spawned());
          this.exited(code, signal);
        });
      },
      error: (err) => {
        this.cleanup();
        queueMicrotask(() => {
          // After `spawn` (a streamed answer that then failed) the process is gone: `exit` follows
          // the error, as Node always pairs `spawn` with `exit` before `close`.
          if (this.spawnEmitted) {
            try {
              this.safely(() => this.emit("error", err));
            } finally {
              this.exited(null, null);
            }
            return;
          }
          try {
            this.safely(() => this.emit("error", err));
          } finally {
            this.closeStreams().then(() => this.safely(() => this.emit("close", null, null)));
          }
        });
      },
    });
    const release = port.track({ pid: this.pid, kill: (signal) => void this.kill(signal), drop: () => this.drop() });
    this.cleanups.push(release);
    const signal = opts.signal;
    if (signal !== undefined) {
      const onAbort = () => {
        if (this.kill(killSignal)) {
          // Node's order: spawn, the AbortError, then exit and close.
          this.safely(() => this.spawned());
          this.safely(() => this.emit("error", new AbortError(signal.reason)));
        }
      };
      if (signal.aborted) {
        // Aborted already: nothing goes to the spawn service (no request, no connection taken).
        queueMicrotask(onAbort);
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
      this.cleanups.push(() => signal.removeEventListener("abort", onAbort));
    }
    if (typeof opts.timeout === "number" && opts.timeout > 0) {
      this.timer = setTimeout(() => {
        this.timer = null;
        this.kill(killSignal);
      }, opts.timeout);
    }
    this.run.start(body(cmd, opts));
  }

  kill(signal?: string | number): boolean {
    const name = normalizeSignal(signal);
    if (name === null) return !this.run.done;
    if (this.run.done) return false;
    // Set before the run ends, as Node sets it before any event of the kill.
    this.killed = true;
    return this.run.kill(name);
  }

  ref(): void {}
  unref(): void {}
  disconnect(): void {}
  send(): boolean {
    throw new Error("child_process under tear: the child has no IPC channel");
  }

  /** The trial closed: no event of this process reaches the app again. */
  private drop(): void {
    this.run.drop();
    this.cleanup();
  }

  private cleanup(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    for (const f of this.cleanups.splice(0)) f();
  }

  private spawned(): void {
    if (this.spawnEmitted) return;
    this.spawnEmitted = true;
    this.emit("spawn");
  }

  /** Emits to the app's listeners; what they throw fails the node's request. */
  private safely(f: () => void): void {
    try {
      f();
    } catch (err) {
      this.port.fail(err);
    }
  }

  private exited(code: number | null, signal: string | null): void {
    this.exitCode = code;
    this.signalCode = signal;
    try {
      this.safely(() => this.emit("exit", code, signal));
    } finally {
      this.closeStreams().then(() => this.safely(() => this.emit("close", code, signal)));
    }
  }

  /**
   * Ends stdout and stderr; resolves once every stream being read (flowing, or by `for await` or
   * `Readable.toWeb`) has ended or closed. A destroyed stream, or one nobody reads, isn't waited for.
   */
  private closeStreams(): Promise<void> {
    this.stdin?.end();
    const waits: Promise<void>[] = [];
    for (const s of [this.stdout, this.stderr]) {
      if (s === null || s.writableEnded || s.destroyed) continue;
      const read = s.readableFlowing === true || s.listenerCount("readable") > 0 || s.listenerCount("data") > 0;
      if (read && !s.readableEnded) {
        waits.push(
          new Promise((resolve) => {
            s.once("end", () => resolve());
            s.once("close", () => resolve());
          }),
        );
      }
      s.end();
    }
    return Promise.all(waits).then(() => {});
  }
}

/** `child_process.spawn(command, args?, options?)` through the switch. */
export function nodeSpawn(port: SpawnPort, args: unknown[]): TearChildProcess {
  const [file, b, c] = args;
  const list = Array.isArray(b) ? (b as unknown[]).map(String) : [];
  const opts = ((Array.isArray(b) || b === undefined || b === null ? c : b) ?? {}) as NodeSpawnOptions;
  if (typeof file !== "string" || file === "") throw new TypeError(`The "file" argument must be a non-empty string`);
  return new TearChildProcess(port, [file, ...list], opts);
}

interface ExecOptions extends NodeSpawnOptions {
  encoding?: BufferEncoding | "buffer" | null;
  maxBuffer?: number;
}

type ExecError = Error & { code?: unknown; killed?: boolean; signal?: string | null; cmd?: string };

type ExecCallback = (err: ExecError | null, stdout: string | Buffer, stderr: string | Buffer) => void;

/** `exec`'s and `execFile`'s shared part: collect the output, honour maxBuffer, call back once (the child does the timeout). */
function execChild(port: SpawnPort, cmd: string[], opts: ExecOptions, label: string, callback: ExecCallback | undefined): TearChildProcess {
  const child = new TearChildProcess(port, cmd, opts);
  const encoding = opts.encoding === undefined ? "utf8" : opts.encoding;
  const asBuffer = encoding === null || encoding === "buffer" || !Buffer.isEncoding(encoding);
  const maxBuffer = opts.maxBuffer ?? 1024 * 1024;
  const killSignal = normalizeSignal(opts.killSignal) ?? "SIGTERM";
  const out: Buffer[] = [];
  const err: Buffer[] = [];
  const size = { out: 0, err: 0 };
  let failure: ExecError | null = null;
  let done = false;
  const text = (parts: Buffer[]) => (asBuffer ? Buffer.concat(parts) : Buffer.concat(parts).toString(encoding as BufferEncoding));
  const finish = (code: number | null, signal: string | null) => {
    if (done) return;
    done = true;
    const stdout = text(out);
    const stderr = text(err);
    if (failure === null && code === 0 && signal === null) {
      callback?.(null, stdout, stderr);
      return;
    }
    const e: ExecError =
      failure ??
      Object.assign(new Error(`Command failed: ${label}\n${stderr.toString()}`), {
        code,
        killed: child.killed,
        signal,
        cmd: label,
      });
    callback?.(e, stdout, stderr);
  };
  const collect = (which: "out" | "err", parts: Buffer[]) => (d: Buffer) => {
    if (done || failure !== null) return;
    size[which] += d.length;
    if (size[which] > maxBuffer) {
      const over = d.subarray(0, d.length - (size[which] - maxBuffer));
      if (over.length > 0) parts.push(over);
      failure = Object.assign(new RangeError(`std${which} maxBuffer length exceeded`), { code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER", cmd: label });
      child.kill(killSignal);
      return;
    }
    parts.push(d);
  };
  child.stdout?.on("data", collect("out", out));
  child.stderr?.on("data", collect("err", err));
  child.on("close", (code: number | null, signal: string | null) => finish(code, signal));
  child.on("error", (e: Error) => {
    failure ??= e as ExecError;
    // An abort's error comes before the exit; a spawn error has no exit.
    if (e.name !== "AbortError") finish(null, null);
  });
  return child;
}

/** `child_process.exec(command, options?, callback?)` through the switch: the command runs in a shell. */
export function nodeExec(port: SpawnPort, args: unknown[]): TearChildProcess {
  const [command, b, c] = args;
  const callback = (typeof b === "function" ? b : c) as ExecCallback | undefined;
  const opts = (typeof b === "object" && b !== null ? b : {}) as ExecOptions;
  if (typeof command !== "string") throw new TypeError(`The "command" argument must be of type string`);
  return execChild(port, [command], { ...opts, shell: opts.shell || true }, command, callback);
}

/** `child_process.execFile(file, args?, options?, callback?)` through the switch. */
export function nodeExecFile(port: SpawnPort, args: unknown[]): TearChildProcess {
  const [file, ...rest] = args;
  if (typeof file !== "string" || file === "") throw new TypeError(`The "file" argument must be a non-empty string`);
  let list: string[] = [];
  let opts: ExecOptions = {};
  let callback: ExecCallback | undefined;
  for (const x of rest) {
    if (Array.isArray(x)) list = x.map(String);
    else if (typeof x === "function") callback = x as ExecCallback;
    else if (typeof x === "object" && x !== null) opts = x as ExecOptions;
  }
  const cmd = [file, ...list];
  return execChild(port, cmd, opts, cmd.join(" "), callback);
}

/** The API's call, through the switch. */
export function spawnThrough(port: SpawnPort, api: SpawnApi, args: unknown[]): unknown {
  switch (api) {
    case "Bun.spawn":
      return bunSpawn(port, args);
    case "node:child_process spawn":
      return nodeSpawn(port, args);
    case "node:child_process exec":
      return nodeExec(port, args);
    case "node:child_process execFile":
      return nodeExecFile(port, args);
  }
}

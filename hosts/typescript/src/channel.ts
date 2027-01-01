/**
 * The channel a host process talks to tear on: file descriptors 3 and 4 (`TEAR_CHANNEL_FDS`),
 * tear's socket (`TEAR_SOCKET`), or stdin and stdout for driving a host by hand.
 */
import { createConnection, Socket } from "node:net";
import { createReadStream, fstatSync, writeSync } from "node:fs";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import { SYSTEM_PROTOCOL_VERSION } from "./system/protocol.ts";
import { raw } from "./system/raw.ts";
import { thrownMessage } from "./system/thrown.ts";

/** What was thrown, as a message; never throws, whatever the value. */
function errorMessage(err: unknown): string {
  try {
    if (err instanceof Error && typeof err.message === "string") return err.message;
    if (typeof err === "object" && err !== null && "message" in err && err.message != null) return String(err.message);
  } catch {
    // Unreadable: thrownMessage says what it can.
  }
  return thrownMessage(err);
}

/** A connection to tear's socket after the hello: its lines, a frame sink, and `close`. */
export interface Dialed {
  lines: AsyncIterable<string>;
  write(frame: string): void;
  close(): void;
}

/**
 * The loopback TCP address `target` names, or undefined when it names an IPC socket path.
 * `tcp://HOST:PORT` or `HOST:PORT` with a numeric port, where HOST is 127.0.0.1, [::1] or
 * localhost; tear only ever listens on this machine, so anything else throws.
 */
function tcpTarget(target: string): { host: string; port: number } | undefined {
  const text = target.trim();
  const prefixed = text.startsWith("tcp://");
  let rest = prefixed ? text.slice("tcp://".length) : text;
  if (rest.endsWith("/")) rest = rest.slice(0, -1);
  // A value with a path separator (`/` or `\`), a leading `.`/`~`, or a Windows drive prefix
  // (like `D:`) is a socket path, not `HOST:PORT`: `/tmp/tear:1` and `D:\tmp\tear:1` are paths,
  // and must dial as such.
  if (
    !prefixed &&
    (rest.includes("/") ||
      rest.includes("\\") ||
      rest.startsWith(".") ||
      rest.startsWith("~") ||
      /^[A-Za-z]:/.test(rest))
  ) {
    return undefined;
  }
  let host: string | undefined;
  let port: string | undefined;
  const bracketed = /^\[(.+)\]:(\d+)$/.exec(rest);
  if (bracketed) {
    host = bracketed[1];
    port = bracketed[2];
  } else {
    const idx = rest.lastIndexOf(":");
    if (idx > 0 && /^\d+$/.test(rest.slice(idx + 1))) {
      host = rest.slice(0, idx);
      port = rest.slice(idx + 1);
    }
  }
  if (host === undefined || port === undefined) {
    if (prefixed) throw new Error(`TEAR_SOCKET ${target}: tcp:// needs an address like 127.0.0.1:54321`);
    return undefined;
  }
  const n = Number(port);
  if (!Number.isInteger(n) || n < 0 || n > 65535) {
    throw new Error(`TEAR_SOCKET ${target}: ${port} is not a TCP port (0-65535)`);
  }
  const loopback = host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
  if (!loopback) {
    throw new Error(
      `TEAR_SOCKET ${target}: a host dials a loopback address only (127.0.0.1:PORT, [::1]:PORT or localhost:PORT); reach another machine with adb reverse or a tunnel`,
    );
  }
  return { host: host === "localhost" ? "127.0.0.1" : host, port: n };
}

/** Upper bound (ms) to wait for a socket's final reply flush before giving up and exiting. */
const SOCKET_FLUSH_TIMEOUT_MS = 1_000;

function isPeerHangupError(err: Error): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === "ECONNRESET" || code === "EPIPE";
}

/**
 * Flushes buffered writes with `socket.end()` under a bounded timeout so a peer that stops
 * reading cannot keep the host alive forever. Once the last reply has been written, a peer
 * hang-up (`ECONNRESET`/`EPIPE` or socket close) is treated as a clean shutdown.
 */
function flushSocketEnd(socket: Socket, timeoutMs = SOCKET_FLUSH_TIMEOUT_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    let timedOut = false;
    let reportedError: Error | undefined;
    let timer: ReturnType<typeof raw.setTimeout> | undefined;
    const onTrailingError = (err: Error) => {
      if (timedOut || isPeerHangupError(err) || err === reportedError) return;
      throw err;
    };
    const attachTrailingError = () => {
      socket.on("error", onTrailingError);
      socket.once("close", () => socket.off("error", onTrailingError));
    };
    const nonHangupError = (err: Error | null | undefined): Error | undefined => {
      if (err == null || isPeerHangupError(err)) return undefined;
      return err;
    };
    if (socket.destroyed || socket.writableEnded) {
      const err = nonHangupError(socket.errored);
      reportedError = err;
      attachTrailingError();
      if (err !== undefined) reject(err);
      else resolve();
      return;
    }
    const finish = (err?: Error, closed = false) => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) {
        raw.clearTimeout(timer);
        timer = undefined;
      }
      reportedError = err;
      if (!closed) {
        // Absorb only expected peer hang-ups (or errors after our own timeout destroy, or an
        // error already rejected through `done()`) until `close` is actually emitted; let any
        // other unexpected socket error surface rather than swallowing it.
        attachTrailingError();
      }
      socket.off("error", onError);
      socket.off("close", onClose);
      if (err !== undefined) reject(err);
      else resolve();
    };
    const onError = (err: Error) => {
      finish(nonHangupError(err));
    };
    const onClose = () => {
      finish(nonHangupError(socket.errored), true);
    };
    timer = raw.setTimeout(() => {
      timedOut = true;
      finish();
      if (!socket.destroyed) socket.destroy();
    }, timeoutMs);
    socket.once("error", onError);
    socket.once("close", onClose);
    socket.end((err?: Error | null) => {
      finish(nonHangupError(err) ?? nonHangupError(socket.errored));
    });
  });
}

/**
 * Makes a channel flush/close idempotent: the first call runs `start` and observes its result
 * (including any rejection); later calls wait for the same flush to settle and resolve without
 * re-entering `flushSocketEnd`, attaching duplicate listeners, or re-rejecting an error that
 * has already been reported.
 */
function memoizeFlush(start: () => Promise<void>): () => Promise<void> {
  let first: Promise<void> | undefined;
  let settled: Promise<void> | undefined;
  return () => {
    if (first === undefined) {
      first = start();
      return first;
    }
    settled ??= first.then(
      () => {},
      () => {},
    );
    return settled;
  };
}

/** Internal dial helper that also exposes a bounded async flush for `serveChannel`. */
async function dialInternal(
  target: string,
  name: string,
  token: string | undefined = process.env["TEAR_SOCKET_TOKEN"],
): Promise<Dialed & { flushClose(): Promise<void> }> {
  // The hello is JSON tear reads as Unicode text: half a character (a lone surrogate) can't be sent.
  for (const [field, value] of [["name", name], ["token", token]] as const) {
    if (value !== undefined && !(value as string & { isWellFormed(): boolean }).isWellFormed()) {
      throw new Error(`dial: the host's ${field} holds half a character (a lone surrogate): ${JSON.stringify(value)}`);
    }
  }
  const tcp = tcpTarget(target);
  const socket = tcp
    ? createConnection({ host: tcp.host, port: tcp.port, allowHalfOpen: true })
    : createConnection(target);
  await new Promise<void>((resolve, reject) => {
    socket.once("connect", resolve);
    socket.once("error", reject);
  });
  // Nagle would batch a frame behind a delayed ACK and stall the next step.
  if (tcp) socket.setNoDelay(true);
  const hello: Record<string, unknown> = { v: SYSTEM_PROTOCOL_VERSION, hello: "host", name };
  if (token) hello["token"] = token;
  socket.write(JSON.stringify(hello) + "\n");
  const rl = createInterface({ input: socket, crlfDelay: Infinity });
  const flushClose = memoizeFlush(() => {
    rl.close();
    return flushSocketEnd(socket);
  });
  return {
    lines: rl,
    write: (frame) => {
      socket.write(frame);
    },
    close: () => {
      rl.close();
      socket.end();
    },
    flushClose,
  };
}

/**
 * Dials tear (`TEAR_SOCKET`) and says hello as host `name`: an IPC socket path, or a loopback
 * TCP address (`127.0.0.1:PORT`, `[::1]:PORT`, `localhost:PORT`, each with an optional
 * `tcp://` prefix), which is what `tear test --listen 127.0.0.1:0` prints. The hello carries
 * the run's token (`TEAR_SOCKET_TOKEN`, printed next to the address) so a listener takes this
 * host and not whatever dialed first.
 */
export async function dial(
  target: string,
  name: string,
  token: string | undefined = process.env["TEAR_SOCKET_TOKEN"],
): Promise<Dialed> {
  const conn = await dialInternal(target, name, token);
  return { lines: conn.lines, write: conn.write, close: conn.close };
}

/** Writes all of `frame` to `fd`: a write to a pipe may take only part of a large frame. */
function writeAll(fd: number, frame: string): void {
  const bytes = Buffer.from(frame, "utf8");
  let offset = 0;
  while (offset < bytes.length) offset += writeSync(fd, bytes, offset);
}

/** `TEAR_CHANNEL_FDS` ("3,4"): read requests from the first descriptor, write frames to the second. */
export function channelFds(value: string | undefined): [number, number] | undefined {
  const m = value?.match(/^\s*(\d+)\s*,\s*(\d+)\s*$/);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
}

/** Default grace delay (ms) before treating an overlapping `close` on a live channel as a timeout preemption. */
const DEFAULT_CHANNEL_PREEMPT_DELAY_MS = 40;

/** The channel tear gave this process: its request lines, a frame sink, and `done` to close it. */
export interface Channel {
  lines: AsyncIterable<string>;
  write(frame: string): void;
  done(): void | Promise<void>;
  /** True on tear's dedicated live request/reply channels; false on raw stdin/stdout or regular files. */
  readonly preemptClose?: boolean;
  /** Wall-clock yield (ms) before preempting an overlapping `close`, protecting pipelined writes. */
  readonly preemptDelayMs?: number;
}

/**
 * Opens the channel tear gave this process: `TEAR_CHANNEL_FDS` (consumed and unset, so processes
 * the app starts don't inherit it), else `TEAR_SOCKET`, else stdin and stdout.
 */
export async function openChannel(): Promise<Channel> {
  let lines: AsyncIterable<string>;
  let write: (frame: string) => void;
  let done: () => void | Promise<void>;
  let preemptClose = false;
  let preemptDelayMs = 0;
  const fds = channelFds(process.env["TEAR_CHANNEL_FDS"]);
  // Processes the app starts don't get this channel, so they mustn't be told they have it.
  delete process.env["TEAR_CHANNEL_FDS"];
  const channelAddr = process.env["TEAR_CHANNEL_ADDR"];
  delete process.env["TEAR_CHANNEL_ADDR"];
  const socketPath = process.env["TEAR_SOCKET"];
  if (fds) {
    const [input, output] = fds;
    const bunGlobal = (
      globalThis as { Bun?: { file?: (fd: number) => { stream: () => ReadableStream } } }
    ).Bun;
    // Use event-loop I/O instead of fs.createReadStream so reading the IPC channel never occupies
    // the sole worker thread under UV_THREADPOOL_SIZE=1 or libtear_det's "Bun Pool" gate.
    let inputStream: Readable;
    let keepAlive: ReturnType<typeof raw.setInterval> | undefined;
    const releaseKeepAlive = () => {
      if (keepAlive !== undefined) {
        raw.clearInterval(keepAlive);
        keepAlive = undefined;
      }
    };
    if (bunGlobal?.file) {
      // Bun's Readable.fromWeb(Bun.file(fd).stream()) can drop its event-loop ref after a
      // multi-pull (>64 KiB) frame; keep an explicit raw ref until the stream closes.
      keepAlive = raw.setInterval(() => {}, 60_000);
      inputStream = Readable.fromWeb(
        bunGlobal.file(input).stream() as unknown as Parameters<typeof Readable.fromWeb>[0],
      );
      inputStream.once("end", releaseKeepAlive);
      inputStream.once("close", releaseKeepAlive);
      inputStream.once("error", releaseKeepAlive);
    } else {
      try {
        inputStream = new Socket({ fd: input, readable: true, writable: false });
      } catch {
        // Fallback when fd is a regular file (net.Socket only accepts pipes/sockets).
        inputStream = createReadStream("", { fd: input });
      }
    }
    const rl = createInterface({ input: inputStream, crlfDelay: Infinity });
    lines = rl;
    write = (frame) => {
      writeAll(output, frame);
    };
    done = () => {
      releaseKeepAlive();
      rl.close();
      inputStream.destroy();
    };
    let inputIsFile = false;
    try {
      inputIsFile = fstatSync(input).isFile();
    } catch {
      inputIsFile = true;
    }
    preemptClose = !inputIsFile;
    preemptDelayMs = preemptClose ? DEFAULT_CHANNEL_PREEMPT_DELAY_MS : 0;
  } else if (channelAddr) {
    const idx = channelAddr.lastIndexOf(":");
    const host = idx > 0 ? channelAddr.slice(0, idx) : "127.0.0.1";
    const port = Number(idx > 0 ? channelAddr.slice(idx + 1) : channelAddr);
    const socket = createConnection({ host, port, allowHalfOpen: true });
    const releaseKeepAlive = () => {};
    const queue: string[] = [];
    let waiter:
      | { resolve: (r: IteratorResult<string>) => void; reject: (err: Error) => void }
      | undefined;
    let ended = false;
    let socketError: Error | undefined;
    let errorReported = false;
    let buf = "";
    const pushLine = (line: string) => {
      if (waiter !== undefined) {
        const w = waiter;
        waiter = undefined;
        w.resolve({ value: line, done: false });
      } else {
        queue.push(line);
      }
    };
    const finish = () => {
      if (ended) return;
      ended = true;
      releaseKeepAlive();
      if (buf.length > 0) {
        const rem = buf.endsWith("\r") ? buf.slice(0, -1) : buf;
        buf = "";
        pushLine(rem);
      }
      if (waiter !== undefined) {
        const w = waiter;
        waiter = undefined;
        w.resolve({ value: undefined, done: true });
      }
    };
    const fail = (err: Error) => {
      if (socketError !== undefined) return;
      socketError = err;
      ended = true;
      releaseKeepAlive();
      // Discard any unterminated fragment rather than emitting a truncated line on error.
      buf = "";
      if (waiter !== undefined) {
        const w = waiter;
        waiter = undefined;
        errorReported = true;
        w.reject(err);
      }
    };
    const onSocketError = (err: Error) => {
      if (isPeerHangupError(err)) {
        finish();
      } else {
        fail(err);
      }
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
      if (ended) return;
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        let line = buf.slice(0, nl);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        buf = buf.slice(nl + 1);
        pushLine(line);
      }
    });
    socket.once("end", finish);
    socket.once("close", finish);
    await new Promise<void>((resolve, reject) => {
      const onConnectError = (err: Error) => {
        socket.off("connect", onConnect);
        reject(err);
      };
      const onConnect = () => {
        socket.off("error", onConnectError);
        socket.on("error", onSocketError);
        socket.setNoDelay(true);
        resolve();
      };
      socket.once("connect", onConnect);
      socket.once("error", onConnectError);
    });
    lines = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<string>> {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
            if (socketError !== undefined && !errorReported) {
              errorReported = true;
              return Promise.reject(socketError);
            }
            if (ended) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve, reject) => {
              waiter = { resolve, reject };
            });
          },
        };
      },
    };
    write = (frame) => {
      socket.write(frame);
    };
    done = memoizeFlush(() => {
      if (socketError !== undefined) {
        if (!socket.destroyed) socket.destroy();
        if (!errorReported) {
          errorReported = true;
          return Promise.reject(socketError);
        }
        return Promise.resolve();
      }
      socket.off("error", onSocketError);
      finish();
      return flushSocketEnd(socket);
    });
    preemptClose = true;
    preemptDelayMs = DEFAULT_CHANNEL_PREEMPT_DELAY_MS;
  } else if (socketPath) {
    const conn = await dialInternal(socketPath, process.env["TEAR_HOST"] ?? "main");
    // The token is this host's credential, not the app's: its children must not inherit it.
    delete process.env["TEAR_SOCKET_TOKEN"];
    lines = conn.lines;
    write = conn.write;
    done = conn.flushClose;
    preemptClose = true;
    preemptDelayMs = DEFAULT_CHANNEL_PREEMPT_DELAY_MS;
  } else {
    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
    lines = rl;
    write = (frame) => {
      writeAll(1, frame);
    };
    done = () => rl.close();
  }
  return { lines, write, done, preemptClose, preemptDelayMs };
}

/** Runs `loop` on the process's channel, then exits: 0 when the lines end, 1 when it throws. */
export async function serveChannel(
  loop: (
    lines: AsyncIterable<string>,
    write: (frame: string) => void,
    options: { readonly preemptClose: boolean; readonly preemptDelayMs: number },
  ) => Promise<void>,
): Promise<void> {
  const { lines, write, done, preemptClose = false, preemptDelayMs = 0 } = await openChannel();
  try {
    await loop(lines, write, { preemptClose, preemptDelayMs });
    await done();
    raw.exit(0);
  } catch (err) {
    await Promise.resolve(done()).catch(() => {});
    process.stderr.write(`${errorMessage(err)}\n`);
    await new Promise<void>((resolve) => {
      process.stderr.write("", () => resolve());
    });
    raw.exit(1);
  }
}

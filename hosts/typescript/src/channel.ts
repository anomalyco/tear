/**
 * The channel a host process talks to tear on: file descriptors 3 and 4 (`TEAR_CHANNEL_FDS`),
 * tear's socket (`TEAR_SOCKET`), or stdin and stdout for driving a host by hand.
 */
import { createConnection, Socket } from "node:net";
import { createReadStream, writeSync } from "node:fs";
import { Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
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

/**
 * Calls `onLine` with each line of `input` until the returned function is called. Only `\n` ends a
 * line, and a `\r` before it is dropped: `node:readline` also ends lines at U+2028 and U+2029, which
 * JSON strings may hold unescaped.
 */
export function onLines(input: Readable, onLine: (line: string) => void): () => void {
  const decoder = new StringDecoder("utf8");
  let rest = "";
  const onData = (chunk: Buffer | string) => {
    const parts = decoder.write(chunk).split("\n");
    parts[0] = rest + parts[0]!;
    rest = parts.pop()!;
    for (const line of parts) onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
  };
  const onEnd = () => {
    if (rest !== "") onLine(rest);
  };
  input.on("data", onData);
  input.once("end", onEnd);
  return () => {
    input.off("data", onData);
    input.off("end", onEnd);
    input.pause();
  };
}

// Match readline's backpressure threshold. A chunk already delivered may exceed it.
const LINE_HIGH_WATER_MARK = 1024;

/** `input`'s lines in order, until it ends, fails or `close` is called. */
export function readLines(input: Readable): { lines: AsyncIterable<string>; close(): void } {
  const queue: string[] = [];
  let wake = () => {};
  let ended = false;
  let failure: Error | undefined;
  const stop = onLines(input, (line) => {
    queue.push(line);
    if (queue.length === LINE_HIGH_WATER_MARK) input.pause();
    wake();
  });
  const close = () => {
    if (ended) return;
    ended = true;
    stop();
    wake();
  };
  input.once("end", close);
  input.once("close", close);
  input.on("error", (err: Error) => {
    if (ended) return;
    failure = err;
    close();
  });
  async function* lines(): AsyncGenerator<string> {
    for (;;) {
      while (queue.length > 0) {
        const line = queue.shift()!;
        if (!ended && queue.length === LINE_HIGH_WATER_MARK - 1) input.resume();
        yield line;
      }
      if (failure) throw failure;
      if (ended) return;
      await new Promise<void>((resolve) => {
        wake = resolve;
      });
    }
  }
  return { lines: lines(), close };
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
  // A value with a path separator (or a leading `.`/`~`) is a socket path, not `HOST:PORT`:
  // `/tmp/tear:1` is a file, and must dial as one.
  if (!prefixed && (rest.includes("/") || rest.startsWith(".") || rest.startsWith("~"))) {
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
  const reader = readLines(socket);
  return {
    lines: reader.lines,
    write: (frame) => {
      socket.write(frame);
    },
    close: () => {
      reader.close();
      socket.end();
    },
  };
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

/** The channel tear gave this process: its request lines, a frame sink, and `done` to close it. */
export interface Channel {
  lines: AsyncIterable<string>;
  write(frame: string): void;
  done(): void | Promise<void>;
}

/**
 * Opens the channel tear gave this process: `TEAR_CHANNEL_FDS` (consumed and unset, so processes
 * the app starts don't inherit it), else `TEAR_SOCKET`, else stdin and stdout.
 */
export async function openChannel(): Promise<Channel> {
  let lines: AsyncIterable<string>;
  let write: (frame: string) => void;
  let done: () => void | Promise<void>;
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
    const reader = readLines(inputStream);
    lines = reader.lines;
    write = (frame) => {
      writeAll(output, frame);
    };
    done = () => {
      releaseKeepAlive();
      reader.close();
      inputStream.destroy();
    };
  } else if (channelAddr) {
    const idx = channelAddr.lastIndexOf(":");
    const host = idx > 0 ? channelAddr.slice(0, idx) : "127.0.0.1";
    const port = Number(idx > 0 ? channelAddr.slice(idx + 1) : channelAddr);
    const socket = createConnection({ host, port, allowHalfOpen: true });
    const releaseKeepAlive = () => {};
    const queue: string[] = [];
    let waiter: ((r: IteratorResult<string>) => void) | undefined;
    let ended = false;
    let buf = "";
    const pushLine = (line: string) => {
      if (waiter !== undefined) {
        const w = waiter;
        waiter = undefined;
        w({ value: line, done: false });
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
        w({ value: undefined, done: true });
      }
    };
    socket.setEncoding("utf8");
    socket.on("data", (chunk: string) => {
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
      socket.once("connect", () => {
        socket.setNoDelay(true);
        resolve();
      });
      socket.once("error", reject);
    });
    socket.once("error", finish);
    lines = {
      [Symbol.asyncIterator]() {
        return {
          next(): Promise<IteratorResult<string>> {
            if (queue.length > 0) return Promise.resolve({ value: queue.shift()!, done: false });
            if (ended) return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => {
              waiter = resolve;
            });
          },
        };
      },
    };
    write = (frame) => {
      socket.write(frame);
    };
    done = () =>
      new Promise<void>((resolve) => {
        finish();
        if (socket.destroyed || socket.writableEnded) {
          resolve();
          return;
        }
        const t = raw.setTimeout(resolve, 250);
        socket.end(() => {
          raw.clearTimeout(t);
          resolve();
        });
      });
  } else if (socketPath) {
    const conn = await dial(socketPath, process.env["TEAR_HOST"] ?? "main");
    // The token is this host's credential, not the app's: its children must not inherit it.
    delete process.env["TEAR_SOCKET_TOKEN"];
    lines = conn.lines;
    write = conn.write;
    done = conn.close;
  } else {
    const reader = readLines(process.stdin);
    lines = reader.lines;
    write = (frame) => {
      writeAll(1, frame);
    };
    done = reader.close;
  }
  return { lines, write, done };
}

/** Runs `loop` on the process's channel, then exits: 0 when the lines end, 1 when it throws. */
export async function serveChannel(
  loop: (lines: AsyncIterable<string>, write: (frame: string) => void) => Promise<void>,
): Promise<void> {
  const { lines, write, done } = await openChannel();
  try {
    await loop(lines, write);
    await done();
    raw.exit(0);
  } catch (err) {
    await done();
    process.stderr.write(`${errorMessage(err)}\n`);
    await new Promise<void>((resolve) => {
      process.stderr.write("", () => resolve());
    });
    raw.exit(1);
  }
}

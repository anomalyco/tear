/**
 * Deterministic local HTTP stand-in server for `@tear/host/dst`.
 *
 * Built on `node:http` + `dst.allowLoopbackPort(port)` with zero external dependencies.
 * Supports three modes:
 * 1. Scripted replay mode (`StandinExchange[]`): serves recorded responses in FIFO order.
 * 2. Hold-and-release mode (`spec === undefined`): holds incoming requests for explicit out-of-order
 *    `reply()` / `abort()` via `nextRequest()`.
 * 3. Programmable handler mode (`StandinHandler`): delegates directly to a user callback.
 */
import http from "node:http";
import type { Socket } from "node:net";
import { PassThrough } from "node:stream";
import { withoutGate } from "../builtins/async-boundary.ts";
import { rawMacrotask } from "../system/raw.ts";
import { fnv1a64 } from "./launcher.ts";

export interface StandinExchange {
  /** Expected HTTP method (case-insensitive). If omitted, any method matches. */
  readonly method?: string;
  /** Expected request URL path (including query string if present). If omitted, any path matches. */
  readonly path?: string;
  /** HTTP status code to send (defaults to 200). */
  readonly status?: number;
  /** HTTP response headers. */
  readonly headers?: Record<string, string | readonly string[]>;
  /** Raw response body (string or bytes). */
  readonly body?: string | Uint8Array;
  /** JSON response body (sets `content-type: application/json; charset=utf-8` if unset). */
  readonly json?: unknown;
}

export interface StandinReply {
  readonly status?: number;
  readonly headers?: Record<string, string | readonly string[]>;
  readonly body?: string | Uint8Array;
  readonly json?: unknown;
}

export interface RecordedStandinRequest {
  readonly method: string;
  readonly path: string;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: string;
  readonly rawBody: Uint8Array;
}

export interface HeldStandinRequest extends RecordedStandinRequest {
  /** Send an HTTP response to this held request. Throws if already settled or standin closed. */
  reply(response?: StandinReply): void;
  /** Abruptly destroy the underlying socket without sending a response. Throws if already settled or standin closed. */
  abort(): void;
}

export type StandinHandler = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void | Promise<void>;

export type StandinSpec = readonly StandinExchange[] | StandinHandler | undefined;

export interface DstStandin {
  readonly name: string;
  readonly url: string;
  readonly port: number;
  readonly requests: readonly RecordedStandinRequest[];
  nextRequest(): Promise<HeldStandinRequest>;
  assertExhausted(): void;
  close(): Promise<void>;
}

export interface StandinControllerBridge {
  allowLoopbackPort(port: number): () => void;
  _registerCleanup(fn: () => Promise<void> | void): () => void;
}

/** Each request's response, to tell whether it's still open. */
const RESPONSES = new WeakMap<RecordedStandinRequest, http.ServerResponse>();

/** Whether the app still waits for the rest of a request's answer. */
export function isOpenRequest(request: RecordedStandinRequest): boolean {
  const res = RESPONSES.get(request);
  return res !== undefined && !res.writableEnded && !res.destroyed;
}

function readRequestBody(req: http.IncomingMessage): Promise<Uint8Array> {
  return new Promise<Uint8Array>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
    });
    req.on("end", () => {
      const buf = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
      resolve(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
    });
    req.on("error", reject);
  });
}

function hasHeaderIgnoreCase(headers: Record<string, string | string[]>, name: string): boolean {
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) return true;
  }
  return false;
}

function virtualHttpDate(): string {
  return new Date(Date.now()).toUTCString();
}

function abortResponse(res: http.ServerResponse): void {
  const sock = res.socket;
  if (sock && typeof sock.resetAndDestroy === "function" && !sock.destroyed) {
    try {
      sock.resetAndDestroy();
    } catch {
      // Fall through to res.destroy().
    }
  }
  if (!res.destroyed) {
    try {
      res.destroy();
    } catch {
      // Already destroyed.
    }
  }
}

function resetSocket(socket: Socket): void {
  if (typeof socket.resetAndDestroy === "function" && !socket.destroyed) {
    try {
      socket.resetAndDestroy();
      return;
    } catch {
      // Fall through to socket.destroy().
    }
  }
  try {
    socket.destroy();
  } catch {
    // Already destroyed.
  }
}

const STREAM_PROXY_PROPS = new Set<string | symbol>([
  "on", "once", "addListener", "off", "removeListener", "removeAllListeners",
  "pipe", "unpipe", "read", "resume", "pause", "isPaused", "setEncoding",
  "readable", "readableEnded", "readableFlowing", "readableHighWaterMark",
  "readableLength", "readableObjectMode", "destroy", "destroyed",
  Symbol.asyncIterator,
]);

function replayableRequest(req: http.IncomingMessage, rawBody: Uint8Array): http.IncomingMessage {
  const stream = new PassThrough();
  if (rawBody.byteLength > 0) stream.write(Buffer.from(rawBody));
  stream.end();
  return new Proxy(req, {
    get(target, prop, receiver) {
      if (STREAM_PROXY_PROPS.has(prop)) {
        const val = Reflect.get(stream, prop, stream);
        return typeof val === "function" ? val.bind(stream) : val;
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === "function" ? val.bind(target) : val;
    },
  });
}

interface PreparedReply {
  status: number;
  headers: Record<string, string | string[]>;
  payload: string | Uint8Array;
}

// writeHead can store some headers before throwing, even while headersSent is false.
function prepareReply(reply: StandinReply): PreparedReply {
  const status = reply.status ?? 200;
  if (!Number.isInteger(status) || status < 100 || status > 999) {
    throw new RangeError(`Invalid status code: ${status}`);
  }
  const outHeaders: Record<string, string | string[]> = {};
  if (reply.headers !== undefined) {
    for (const [k, v] of Object.entries(reply.headers)) {
      http.validateHeaderName(k);
      const value = typeof v === "string" ? v : [...v];
      if (typeof value === "string") {
        http.validateHeaderValue(k, value);
      } else {
        for (const item of value) http.validateHeaderValue(k, item);
      }
      outHeaders[k] = value;
    }
  }
  let payload: string | Uint8Array;
  const json = reply.json;
  if (json !== undefined) {
    payload = JSON.stringify(json);
    if (payload === undefined) throw new TypeError("reply value cannot be serialized to JSON");
    if (!hasHeaderIgnoreCase(outHeaders, "content-type")) {
      outHeaders["content-type"] = "application/json; charset=utf-8";
    }
  } else if (reply.body !== undefined) {
    payload = reply.body;
  } else {
    payload = "";
  }
  if (!hasHeaderIgnoreCase(outHeaders, "connection")) {
    outHeaders["connection"] = "close";
  }
  if (!hasHeaderIgnoreCase(outHeaders, "date")) {
    outHeaders["date"] = virtualHttpDate();
  }
  return { status, headers: outHeaders, payload };
}

function replyErrorMessage(err: unknown): string {
  try {
    return err instanceof Error ? err.message : String(err);
  } catch {
    return "failed to send reply";
  }
}

function writeReply(res: http.ServerResponse, reply: PreparedReply): void {
  try {
    res.sendDate = false;
    res.writeHead(reply.status, reply.headers);
    res.end(reply.payload);
  } catch (err) {
    abortResponse(res);
    throw err;
  }
}

function sendScriptError(res: http.ServerResponse, message: string): void {
  res.sendDate = false;
  res.writeHead(500, {
    "content-type": "text/plain; charset=utf-8",
    connection: "close",
    date: virtualHttpDate(),
  });
  res.end(message);
}

export async function createStandin(
  controller: StandinControllerBridge,
  name: string,
  spec?: StandinSpec,
): Promise<DstStandin> {
  const mode: "scripted" | "handler" | "hold" =
    Array.isArray(spec) ? "scripted" : typeof spec === "function" ? "handler" : "hold";

  const exchanges: StandinExchange[] = mode === "scripted" ? [...(spec as readonly StandinExchange[])] : [];
  const handler: StandinHandler | null = mode === "handler" ? (spec as StandinHandler) : null;
  let exchangeIndex = 0;
  const scriptErrors: string[] = [];

  const requests: RecordedStandinRequest[] = [];
  const heldQueue: HeldStandinRequest[] = [];
  const waiterQueue: Array<{
    resolve: (req: HeldStandinRequest) => void;
    reject: (err: Error) => void;
  }> = [];
  const unsettledResponses = new Set<http.ServerResponse>();
  const openSockets = new Set<Socket>();

  let closed = false;
  let closePromise: Promise<void> | null = null;

  const handleHandlerError = (res: http.ServerResponse, err: unknown) => {
    if (!res.headersSent && !res.writableEnded) {
      const msg = err instanceof Error ? err.message : String(err);
      sendScriptError(res, `standin "${name}" handler error: ${msg}`);
    } else {
      abortResponse(res);
    }
  };

  const server = http.createServer((req, res) => {
    res.sendDate = false;
    const method = (req.method ?? "GET").toUpperCase();
    const reqPath = req.url ?? "/";
    const headers: Record<string, string | string[] | undefined> = { ...req.headers };

    if (mode === "handler" && handler !== null) {
      unsettledResponses.add(res);
      res.once("close", () => {
        unsettledResponses.delete(res);
      });
      void readRequestBody(req).then(
        (rawBody) => {
          const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(rawBody);
          const recorded: RecordedStandinRequest = { method, path: reqPath, headers, body, rawBody };
          requests.push(recorded);
          RESPONSES.set(recorded, res);
          if (closed) {
            abortResponse(res);
            return;
          }
          if (!res.headersSent && !res.hasHeader("date")) {
            res.setHeader("date", virtualHttpDate());
          }
          const wrappedReq = replayableRequest(req, rawBody);
          try {
            Promise.resolve(handler(wrappedReq, res)).catch((err: unknown) => {
              handleHandlerError(res, err);
            });
          } catch (err: unknown) {
            handleHandlerError(res, err);
          }
        },
        () => {
          abortResponse(res);
        },
      );
      return;
    }

    // In scripted mode, claim the FIFO slot synchronously on request arrival so concurrent
    // requests with different body sizes cannot swap exchange order while buffering bodies.
    const claimedSlot = mode === "scripted" ? exchangeIndex++ : -1;

    void readRequestBody(req).then(
      (rawBody) => {
        const body = new TextDecoder("utf-8", { ignoreBOM: true }).decode(rawBody);
        const recorded: RecordedStandinRequest = {
          method,
          path: reqPath,
          headers,
          body,
          rawBody,
        };
        requests.push(recorded);
        RESPONSES.set(recorded, res);

        if (closed) {
          if (!res.destroyed) res.destroy();
          return;
        }

        if (mode === "scripted") {
          if (claimedSlot >= exchanges.length) {
            const msg = `standin "${name}": unexpected request #${claimedSlot + 1} (${method} ${reqPath}); all ${exchanges.length} scripted exchange(s) already consumed`;
            scriptErrors.push(msg);
            sendScriptError(res, msg);
            return;
          }
          const expected = exchanges[claimedSlot]!;
          if (expected.method !== undefined && expected.method.toUpperCase() !== method) {
            const msg = `standin "${name}": exchange #${claimedSlot + 1} expected method ${expected.method.toUpperCase()} but got ${method} (${reqPath})`;
            scriptErrors.push(msg);
            sendScriptError(res, msg);
            return;
          }
          if (expected.path !== undefined && expected.path !== reqPath) {
            const msg = `standin "${name}": exchange #${claimedSlot + 1} expected path ${expected.path} but got ${reqPath} (${method})`;
            scriptErrors.push(msg);
            sendScriptError(res, msg);
            return;
          }
          let prepared: PreparedReply | undefined;
          try {
            prepared = prepareReply(expected);
            writeReply(res, prepared);
          } catch (err) {
            const reason = replyErrorMessage(err);
            const msg = `standin "${name}": exchange #${claimedSlot + 1}: ${reason}`;
            scriptErrors.push(msg);
            if (prepared === undefined) sendScriptError(res, msg);
          }
          return;
        }

        // Hold mode: enqueue until test calls nextRequest() and reply()/abort().
        let settled = false;
        unsettledResponses.add(res);
        res.once("close", () => {
          unsettledResponses.delete(res);
        });

        const held: HeldStandinRequest = {
          ...recorded,
          reply(response: StandinReply = {}) {
            if (closed) {
              throw new Error(`standin "${name}": cannot reply to ${method} ${reqPath} after standin is closed`);
            }
            if (settled) {
              throw new Error(`standin "${name}": request ${method} ${reqPath} already settled`);
            }
            settled = true;
            let prepared: PreparedReply;
            try {
              prepared = prepareReply(response);
            } catch (err) {
              settled = false;
              throw err;
            }
            unsettledResponses.delete(res);
            writeReply(res, prepared);
          },
          abort() {
            if (closed) {
              throw new Error(`standin "${name}": cannot abort ${method} ${reqPath} after standin is closed`);
            }
            if (settled) {
              throw new Error(`standin "${name}": request ${method} ${reqPath} already settled`);
            }
            settled = true;
            unsettledResponses.delete(res);
            abortResponse(res);
          },
        };

        const waiter = waiterQueue.shift();
        if (waiter !== undefined) {
          waiter.resolve(held);
        } else {
          heldQueue.push(held);
        }
      },
      () => {
        if (!res.destroyed) res.destroy();
      },
    );
  });

  // Avoid Node/Bun idle keep-alive/request timers lingering across test boundaries.
  server.keepAliveTimeout = 0;
  server.requestTimeout = 0;
  server.headersTimeout = 0;

  server.on("connection", (socket: Socket) => {
    openSockets.add(socket);
    socket.once("close", () => {
      openSockets.delete(socket);
    });
  });

  const basePort = 20_000 + Number(fnv1a64(`${process.pid}:${name}`) % 30_000n);
  const tryListen = (candidatePort: number): Promise<boolean> =>
    withoutGate(
      () =>
        new Promise<boolean>((resolve, reject) => {
          const onError = (err: NodeJS.ErrnoException) => {
            server.off("listening", onListening);
            if (candidatePort !== 0 && (err.code === "EADDRINUSE" || err.code === "EACCES")) {
              resolve(false);
            } else {
              reject(err);
            }
          };
          const onListening = () => {
            server.off("error", onError);
            resolve(true);
          };
          server.once("error", onError);
          server.once("listening", onListening);
          server.listen(candidatePort, "127.0.0.1");
        }),
    );

  let bound = false;
  for (let offset = 0; offset < 16 && !bound; offset++) {
    bound = await tryListen(basePort + offset);
  }
  if (!bound) {
    await tryListen(0);
  }

  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    server.close();
    throw new Error(`standin "${name}": failed to obtain loopback port`);
  }
  const port = addr.port;
  const url = `http://127.0.0.1:${port}`;

  let releasePort: (() => void) | null = null;
  try {
    releasePort = controller.allowLoopbackPort(port);
  } catch (err) {
    await withoutGate(() => new Promise<void>((resolve) => server.close(() => resolve())));
    throw err;
  }

  let unregisterCleanup: (() => void) | null = null;

  const close = (): Promise<void> => {
    if (closePromise !== null) return closePromise;
    closed = true;
    unregisterCleanup?.();
    unregisterCleanup = null;

    while (waiterQueue.length > 0) {
      const waiter = waiterQueue.shift()!;
      waiter.reject(new Error(`standin "${name}" closed before nextRequest() received a request`));
    }
    heldQueue.length = 0;

    for (const res of unsettledResponses) {
      try {
        abortResponse(res);
      } catch {
        // Already destroyed.
      }
    }
    unsettledResponses.clear();

    closePromise = (async () => {
      await withoutGate(
        () =>
          new Promise<void>((resolve) => {
            for (const socket of openSockets) {
              resetSocket(socket);
            }
            if (typeof server.closeAllConnections === "function") {
              server.closeAllConnections();
            }
            openSockets.clear();
            server.close(() => {
              releasePort?.();
              releasePort = null;
              resolve();
            });
          }),
      );
      // Let BuiltinsRuntime's ambientPump flush Node's socket-close setImmediate (emitCloseNT)
      // before close() resolves so failOnLeakedTimers never sees a stale ref'd immediate.
      await rawMacrotask();
      await rawMacrotask();
    })();
    return closePromise;
  };

  unregisterCleanup = controller._registerCleanup(() => close());

  return {
    name,
    url,
    port,
    requests,
    nextRequest(): Promise<HeldStandinRequest> {
      if (mode !== "hold") {
        return Promise.reject(new Error(`standin "${name}": nextRequest() is only available in hold mode (omit spec)`));
      }
      if (closed) {
        return Promise.reject(new Error(`standin "${name}": cannot await nextRequest() on a closed standin`));
      }
      const next = heldQueue.shift();
      if (next !== undefined) return Promise.resolve(next);
      return new Promise<HeldStandinRequest>((resolve, reject) => {
        waiterQueue.push({ resolve, reject });
      });
    },
    assertExhausted(): void {
      if (mode !== "scripted") {
        throw new Error(`standin "${name}": assertExhausted() is only valid in scripted mode`);
      }
      if (scriptErrors.length > 0) {
        throw new Error(scriptErrors.join("; "));
      }
      if (exchangeIndex < exchanges.length) {
        throw new Error(
          `standin "${name}": ${exchanges.length - exchangeIndex} of ${exchanges.length} scripted exchange(s) were not consumed`,
        );
      }
    },
    close,
  };
}

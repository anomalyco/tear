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
  /**
   * The oldest request not yet taken. An export passes the one the recorded run answered, "GET /search?q=ab",
   * when that run skipped others: number `occurrence`, from 0, of the `open` ones like it. Until that many have
   * come, the test waits, and stderr names the request.
   */
  nextRequest(recorded?: string, opts?: { occurrence?: number; open?: number }): Promise<HeldStandinRequest>;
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

/**
 * Waits until `done`, or long enough for a request that's on its way to arrive. It counts event-loop
 * turns because a test's clock may be frozen; 10,000 take about 20 ms.
 */
async function waitTurns(done: () => boolean): Promise<void> {
  for (let turn = 0; turn < 10_000 && !done(); turn++) await rawMacrotask();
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

function sendReply(res: http.ServerResponse, reply: StandinReply): void {
  res.sendDate = false;
  const status = reply.status ?? 200;
  const outHeaders: Record<string, string | string[]> = {};
  if (reply.headers !== undefined) {
    for (const [k, v] of Object.entries(reply.headers)) {
      outHeaders[k] = typeof v === "string" ? v : [...v];
    }
  }
  let payload: string | Uint8Array;
  if (reply.json !== undefined) {
    payload = JSON.stringify(reply.json);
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
  res.writeHead(status, outHeaders);
  res.end(payload);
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
  /** Hold mode's requests in arrival order: `request` once the body is read, `stalled` once it's not worth waiting for. */
  const heldQueue: Array<{ name: string; res: http.ServerResponse; request?: HeldStandinRequest; stalled?: boolean }> = [];
  const waiterQueue: Array<{
    recorded: string | undefined;
    occurrence: number;
    open: number;
    resolve: (req: HeldStandinRequest) => void;
    reject: (err: Error) => void;
  }> = [];
  /** Gives each waiting test the request it asked for, unless its body is still arriving. */
  const release = () => {
    for (const waiter of [...waiterQueue]) {
      const like = heldQueue.filter(
        (held) => (held.request !== undefined || !held.stalled) && held.name === (waiter.recorded ?? held.name),
      );
      // Until as many have come as in the recorded run, `occurrence` could pick another one.
      if (like.length < waiter.open) continue;
      const open = like.filter((held) => !held.res.destroyed);
      // With fewer open than in the recorded run, the app now cancels some, so count those too.
      const all = waiter.recorded === undefined || open.length < waiter.open;
      const held = (all ? like : open)[waiter.occurrence];
      if (held?.request === undefined) continue;
      heldQueue.splice(heldQueue.indexOf(held), 1);
      waiterQueue.splice(waiterQueue.indexOf(waiter), 1);
      waiter.resolve(held.request);
    }
  };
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
          const body = new TextDecoder().decode(rawBody);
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

    // Claim the FIFO slot synchronously on request arrival so concurrent requests with
    // different body sizes cannot swap order while buffering bodies.
    const claimedSlot = mode === "scripted" ? exchangeIndex++ : -1;
    const heldSlot: (typeof heldQueue)[number] = { name: `${method} ${reqPath}`, res };
    if (mode === "hold") {
      heldQueue.push(heldSlot);
      void waitTurns(() => heldSlot.request !== undefined || !heldQueue.includes(heldSlot)).then(() => {
        heldSlot.stalled = true;
        release();
      });
    }

    void readRequestBody(req).then(
      (rawBody) => {
        const body = new TextDecoder().decode(rawBody);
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
          sendReply(res, expected);
          return;
        }

        // Hold mode: enqueue until test calls nextRequest() and reply()/abort().
        let settled = false;
        unsettledResponses.add(res);
        res.once("close", () => {
          unsettledResponses.delete(res);
        });

        heldSlot.request = {
          ...recorded,
          reply(response: StandinReply = {}) {
            if (closed) {
              throw new Error(`standin "${name}": cannot reply to ${method} ${reqPath} after standin is closed`);
            }
            if (settled) {
              throw new Error(`standin "${name}": request ${method} ${reqPath} already settled`);
            }
            settled = true;
            unsettledResponses.delete(res);
            sendReply(res, response);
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

        release();
      },
      () => {
        if (!res.destroyed) res.destroy();
        // `tear test` never lists a request that ends mid-body.
        heldQueue.splice(heldQueue.indexOf(heldSlot), 1);
        release();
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
    nextRequest(recorded, { occurrence = 0, open = 1 } = {}): Promise<HeldStandinRequest> {
      if (mode !== "hold") {
        return Promise.reject(new Error(`standin "${name}": nextRequest() is only available in hold mode (omit spec)`));
      }
      if (closed) {
        return Promise.reject(new Error(`standin "${name}": cannot await nextRequest() on a closed standin`));
      }
      return new Promise<HeldStandinRequest>((resolve, reject) => {
        const waiter = { recorded, occurrence, open, resolve, reject };
        waiterQueue.push(waiter);
        release();
        if (recorded === undefined) return;
        void waitTurns(() => !waiterQueue.includes(waiter)).then(() => {
          if (!waiterQueue.includes(waiter)) return;
          const which = open > 1 ? ` (occurrence ${occurrence}, expected ${open} matching requests)` : "";
          const others = heldQueue.map((held) => held.name + (held.request === undefined ? " (body still arriving)" : ""));
          process.stderr.write(
            `standin "${name}": still waiting for ${recorded}${which}; unanswered: [${others.join(", ")}]\n`,
          );
        });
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

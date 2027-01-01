import { libuvErrno } from "../system/errno.ts";

/** Errors a peer reset rejects a switch `fetch` with: marked structurally, so node:http can tell them apart. */
const resets = new WeakSet<object>();

function markFetchReset<T extends Error>(err: T): T {
  resets.add(err);
  return err;
}

export function isFetchReset(err: unknown): boolean {
  return typeof err === "object" && err !== null && resets.has(err);
}

/** The shape of undici's error for a peer that closes its connection. */
class SocketError extends Error {
  readonly code = "UND_ERR_SOCKET";
  constructor() {
    super("other side closed");
    this.name = "SocketError";
  }
}

/**
 * The error a switch `fetch` fails with when its peer resets the connection: tear's message, with
 * the code the engine's own `fetch` gives for a lost connection (undici puts it on `cause`, Bun on
 * the error), so retry code that checks it takes the same branch.
 */
export function fetchResetError(message: string, engine: "bun" | "node"): TypeError {
  if (engine === "bun") return markFetchReset(Object.assign(new TypeError(message), { code: "ECONNRESET" }));
  const cause = new SocketError();
  return markFetchReset(new TypeError(message, { cause }));
}

/** The connect error behind each refused `fetch`, which `node:http` gives as it is. */
const refusals = new WeakMap<object, Error>();

export function refusalOf(err: unknown): Error | undefined {
  return typeof err === "object" && err !== null ? refusals.get(err) : undefined;
}

function refusalEndpoint(url: string): { address: string; port: number } {
  const parsed = new URL(url);
  // A URL's host is an IPv6 address in brackets, an IPv4 one in digits, or a name. (Not `isIP`: this
  // file loads before tear wraps `node:net`.)
  const { hostname } = parsed;
  const address = hostname.startsWith("[") ? hostname.slice(1, -1) : /^\d[\d.]+$/.test(hostname) ? hostname : "127.0.0.1";
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" || parsed.protocol === "wss:" ? 443 : 80;
  return { address, port };
}

/** The error of connecting to `url` when nothing is serving there. */
export function connectRefused(url: string) {
  const at = refusalEndpoint(url);
  return Object.assign(new Error(`connect ECONNREFUSED ${at.address}:${at.port}`), {
    errno: libuvErrno("ECONNREFUSED"),
    code: "ECONNREFUSED",
    syscall: "connect",
    ...at,
  });
}

/** The error a switch `fetch` to `url` fails with when its peer isn't serving, with the engine's code for it. */
export function fetchRefusedError(message: string, url: string, engine: "bun" | "node"): TypeError {
  const refusal = connectRefused(url);
  const err = engine === "bun" ? Object.assign(new TypeError(message), { code: refusal.code }) : new TypeError(message, { cause: refusal });
  refusals.set(err, refusal);
  return err;
}

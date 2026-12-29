import { isIP } from "node:net";
import { constants } from "node:os";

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
  const raw =
    parsed.hostname.startsWith("[") && parsed.hostname.endsWith("]")
      ? parsed.hostname.slice(1, -1)
      : parsed.hostname;
  const address = isIP(raw) !== 0 ? raw : "127.0.0.1";
  const port = parsed.port ? Number(parsed.port) : parsed.protocol === "https:" ? 443 : 80;
  return { address, port };
}

/** The error a switch `fetch` to `url` fails with when its peer isn't serving, with the engine's code for it. */
export function fetchRefusedError(message: string, url: string, engine: "bun" | "node"): TypeError {
  const at = refusalEndpoint(url);
  const refusal = Object.assign(new Error(`connect ECONNREFUSED ${at.address}:${at.port}`), {
    errno: -constants.errno.ECONNREFUSED,
    code: "ECONNREFUSED",
    syscall: "connect",
    ...at,
  });
  const err = engine === "bun" ? Object.assign(new TypeError(message), { code: refusal.code }) : new TypeError(message, { cause: refusal });
  refusals.set(err, refusal);
  return err;
}

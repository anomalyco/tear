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

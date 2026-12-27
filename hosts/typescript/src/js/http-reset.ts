/** Errors a peer reset rejects a switch `fetch` with: marked structurally, with no change to what callers see. */
const resets = new WeakSet<object>();

export function markFetchReset<T extends Error>(err: T): T {
  resets.add(err);
  return err;
}

export function isFetchReset(err: unknown): boolean {
  return typeof err === "object" && err !== null && resets.has(err);
}

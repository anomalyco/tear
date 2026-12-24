/** A factory app whose top-level state must stay across trials when `keepModules` is set. */
const g = globalThis as unknown as { __keepGlobal?: number };
g.__keepGlobal = (g.__keepGlobal ?? 0) + 1;
process.env.KEEP_VAR = "kept";
process.on("tear-test-keep", () => {});

export function create() {
  return {
    snapshot: () => ({
      keepGlobal: g.__keepGlobal ?? null,
      keepVar: process.env.KEEP_VAR ?? null,
      keepListener: process.listenerCount("tear-test-keep"),
    }),
  };
}

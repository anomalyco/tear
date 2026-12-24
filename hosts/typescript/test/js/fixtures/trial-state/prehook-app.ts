/** Snapshot of what a preload hook set on the process. */
const g = globalThis as unknown as { __preGlobal?: string; __preNow?: number; __preSaw?: string };
export const snapshot = () => ({
  hookGlobal: g.__preGlobal ?? null,
  hookNow: g.__preNow ?? null,
  hookSaw: g.__preSaw ?? null,
  hookEnv: process.env.PRE_ENV ?? null,
  hookListener: process.listenerCount("tear-test-pre"),
});

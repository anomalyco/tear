/** Leaves a global, an env variable and a listener behind, and undoes what the host file set up. */
const g = globalThis as unknown as { db?: { rows: number }; hostGlobal?: string; fetch?: unknown };
g.db ??= { rows: 0 };
g.db.rows++;
process.on("SIGTERM", () => {});

const seen = {
  rows: g.db.rows,
  term: process.listenerCount("SIGTERM"),
  mode: process.env.APP_MODE,
  hostGlobal: g.hostGlobal,
  hostListeners: process.listenerCount("host-event"),
  onceListeners: process.listenerCount("host-once"),
  tearListeners: process.listenerCount("tear-event"),
  hook: process.env.HOOK_SAW,
  fetch: typeof g.fetch,
};
export const snapshot = () => ({ ...seen, dbNow: typeof g.db });

process.env.APP_MODE = "app";
g.hostGlobal = "app";
delete g.fetch;
for (const event of ["host-event", "host-once", "tear-event"]) process.removeAllListeners(event);

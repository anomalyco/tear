/** The issue #309 leaking app: a global, an env change and a process listener. */
const g = globalThis as unknown as { __db?: { rows: number } };
g.__db ??= { rows: 0 };
g.__db.rows += 1;
process.env.APP_MODE = "started";
process.on("SIGTERM", () => {});
export const snapshot = () => ({
  rows: g.__db!.rows,
  mode: process.env.APP_MODE ?? null,
  term: process.listenerCount("SIGTERM"),
});

/** Keeps its rows on `globalThis`, as apps do to survive a hot reload, and is armed in half the trials. */
const g = globalThis as unknown as { db?: { rows: number } };
g.db ??= { rows: 0 };
g.db.rows++;
const armed = Math.random() < 0.5;
export const snapshot = () => ({ rows: g.db!.rows, armed });

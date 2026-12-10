/** A plain Bun app that answers every request with its own `process.pid`. */
export const server = Bun.serve({
  port: 4100,
  fetch: () => Response.json({ pid: process.pid }, { headers: { "x-server-pid": String(process.pid) } }),
});

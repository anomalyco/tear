/** A plain Bun app that answers every request with its query string. */
export const server = Bun.serve({
  port: 4101,
  fetch: (req) => Response.json({ search: new URL(req.url).search }),
});

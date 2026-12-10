/** A plain app whose module body calls Bun.serve: loaded as a js() host's `main`. */
export const server = Bun.serve({ port: 3000, fetch: () => new Response("from main") });

/** A plain Bun app that calls `Bun.gc()`: once it listens, as Elysia does, and before it reads a `WeakRef` it kept nothing else for. */
const dropped = new WeakRef({ kept: true });

export const server = Bun.serve({
  port: 4100,
  fetch() {
    const gc = Bun.gc(true);
    return Response.json({ gc, dropped: dropped.deref() ?? null });
  },
});

Bun.gc();

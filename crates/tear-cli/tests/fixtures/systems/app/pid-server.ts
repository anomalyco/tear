/** A plain Bun app that answers every request with its own `process.pid` and the client's address. */
export const server = Bun.serve({
  port: 4100,
  fetch(req, server) {
    const { address, family, port } = server.requestIP(req)!;
    return Response.json({ pid: process.pid, client: [address, family, port] }, { headers: { "x-server-pid": String(process.pid) } });
  },
});

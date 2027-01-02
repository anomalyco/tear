import { expect } from "bun:test";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { DbGates } from "../../src/db/gates.ts";
import {
  buildAuthenticationOk,
  buildBackendKeyData,
  buildPasswordMessage,
  buildReadyForQuery,
  buildStartupMessage,
  readBackendKeyData,
  readQuery,
  readStartupPacket,
  type BackendKey,
} from "../../src/db/postgres/protocol.ts";
import { PostgresProxyListener } from "../../src/db/postgres/proxy.ts";
import { postgresDialect } from "../../src/db/postgres/sql.ts";
import { Wire } from "./wire.ts";

interface PeerSession {
  port: number;
  upstream: net.Server;
  key: BackendKey;
  startup: Buffer;
}

export const peerKey = { processId: 4321, secret: 84 };

/** A PostgreSQL peer whose replies the test controls at each unit boundary. */
export async function withPeer(
  run: (client: Wire, peer: Wire, socket: net.Socket, gates: DbGates, session: PeerSession) => Promise<void>,
  options: {
    readonly waiting?: () => boolean;
    readonly interrupted?: (serverId: string) => void;
    readonly quietWindowMs?: number;
    readonly retireBackends?: (pids: readonly number[]) => Promise<void>;
  } = {},
): Promise<void> {
  const dir = mkdtempSync(join(process.env["TMPDIR"] || "/tmp", "peer-"));
  const socketPath = join(dir, "pg.sock");
  const upstream = net.createServer();
  const gates = new DbGates({ dialect: postgresDialect, quietWindowMs: options.quietWindowMs });
  const proxy = new PostgresProxyListener({ socketPath, user: "app", database: "app", password: "test", retireBackends: options.retireBackends });
  let client: Wire | undefined;
  let socket: net.Socket | undefined;
  try {
    upstream.listen(socketPath);
    await once(upstream, "listening");
    const accepted = once(upstream, "connection");
    proxy.beginTrial({
      gates,
      probe: {
        track: async () => {},
        untrack: async () => {},
        snapshot: async () => ({ waiting: new Set(options.waiting?.() ? ["4321"] : []), edges: [] }),
        interrupt: async (serverId) => {
          options.interrupted?.(serverId);
          return "sent";
        },
        pendingInterrupt: () => undefined,
        close: () => {},
      },
    });
    const port = await proxy.listen();
    client = await Wire.connect(port);
    client.send(buildStartupMessage([["user", "app"], ["database", "app"]]));
    expect((await client.next()).type).toBe("R");
    client.send(buildPasswordMessage("test"));

    [socket] = await accepted as [net.Socket];
    socket.setTimeout(2_500, () => socket?.destroy(new Error("Peer: socket timed out")));
    const peer = new Wire(socket);
    expect(readStartupPacket(await peer.startup())?.packet.kind).toBe("StartupMessage");
    peer.send(Buffer.concat([
      buildAuthenticationOk(),
      buildBackendKeyData(peerKey),
      buildReadyForQuery("I"),
    ]));
    // The proxy's session-start assert: the client is ready when the server answered it.
    await readPeerQuery(peer);
    peer.send(buildReadyForQuery("I"));
    const auth = buildAuthenticationOk();
    const ready = buildReadyForQuery("I");
    const startup = await client.bytes(auth.length + buildBackendKeyData(peerKey).length + ready.length);
    expect(startup.subarray(0, auth.length).equals(auth)).toBe(true);
    expect(startup[auth.length]).toBe("K".charCodeAt(0));
    const key = readBackendKeyData(startup.subarray(auth.length + 5, -ready.length));
    expect(startup.subarray(-ready.length).equals(ready)).toBe(true);
    await run(client, peer, socket, gates, { port, upstream, key, startup });
  } finally {
    client?.destroy();
    socket?.destroy();
    await proxy.close();
    gates.teardown();
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    rmSync(dir, { recursive: true, force: true });
  }
}

export async function readPeerQuery(peer: Wire): Promise<string> {
  const { type, body } = await peer.next();
  expect(type).toBe("Q");
  return readQuery(body);
}

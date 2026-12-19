import { afterEach, describe, expect, test } from "bun:test";
import net from "node:net";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CLIENT,
  COM,
  PacketReader,
  buildErr,
  buildOk,
  encodePacket,
  type Packet,
} from "../../src/db/mysql/protocol.ts";
import {
  buildGreeting,
  parseClientHandshake,
  type ClientHandshake,
} from "../../src/db/mysql/handshake.ts";
import { connectMysql, MysqlServerError, type MysqlClient } from "../../src/db/mysql/client.ts";
import { resultSet } from "./helpers.ts";

const GREETING_CAPS =
  CLIENT.PROTOCOL_41 |
  CLIENT.SECURE_CONNECTION |
  CLIENT.PLUGIN_AUTH |
  CLIENT.CONNECT_WITH_DB |
  CLIENT.LONG_FLAG |
  CLIENT.TRANSACTIONS |
  CLIENT.MULTI_RESULTS |
  CLIENT.PS_MULTI_RESULTS;

type LoginMode = "ok" | "switch" | "full";

class Reader {
  private readonly parser = new PacketReader();
  private readonly queue: Packet[] = [];
  private waiter: { readonly resolve: (packet: Packet) => void; readonly reject: (error: Error) => void } | null = null;
  private error: Error | null = null;

  constructor(socket: net.Socket) {
    socket.on("data", (chunk: Buffer) => {
      for (const packet of this.parser.push(chunk)) {
        const waiter = this.waiter;
        if (waiter !== null) {
          this.waiter = null;
          waiter.resolve(packet);
        } else this.queue.push(packet);
      }
    });
    socket.on("error", (error) => this.fail(error));
    socket.on("close", () => this.fail(new Error("fake server: closed")));
  }

  next(): Promise<Packet> {
    const packet = this.queue.shift();
    if (packet !== undefined) return Promise.resolve(packet);
    if (this.error !== null) return Promise.reject(this.error);
    return new Promise<Packet>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  private fail(error: Error): void {
    if (this.error === null) this.error = error;
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter !== null && this.error !== null) waiter.reject(this.error);
  }
}

interface FakeServer {
  readonly socketPath: string;
  close(): Promise<void>;
}

async function fakeServer(handler: (socket: net.Socket, reader: Reader) => Promise<void>): Promise<FakeServer> {
  const directory = await mkdtemp(join(tmpdir(), "tear-mysql-client-"));
  const socketPath = join(directory, "sock");
  const server = net.createServer((socket) => {
    const reader = new Reader(socket);
    handler(socket, reader).catch(() => socket.destroy());
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => resolve());
  });
  return {
    socketPath,
    async close(): Promise<void> {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(directory, { recursive: true, force: true });
    },
  };
}

async function greet(socket: net.Socket, reader: Reader, mode: LoginMode): Promise<ClientHandshake> {
  socket.write(
    buildGreeting({
      serverVersion: "8.0.0-fake",
      connectionId: 42,
      nonce: Buffer.alloc(20, 0x2a),
      capabilities: GREETING_CAPS,
      charset: 255,
      status: 0x0002,
    }),
  );
  const parsed = parseClientHandshake((await reader.next()).payload);
  if (parsed.kind !== "response") throw new Error("expected a handshake response");
  if (mode === "ok") {
    socket.write(buildOk(2));
  } else if (mode === "switch") {
    socket.write(
      encodePacket(2, Buffer.concat([Buffer.from([0xfe]), Buffer.from("caching_sha2_password\0"), Buffer.alloc(20, 1)])),
    );
    const reply = await reader.next();
    if (reply.payload.length !== 0) throw new Error("expected empty auth data");
    socket.write(buildOk(4));
  } else {
    socket.write(encodePacket(2, Buffer.from([0x01, 0x04])));
    const reply = await reader.next();
    if (!reply.payload.equals(Buffer.from([0x00]))) throw new Error("expected a single NUL for an empty password");
    socket.write(buildOk(4));
  }
  return parsed;
}

function sendResult(socket: net.Socket, columns: readonly string[], rows: ReadonlyArray<ReadonlyArray<string | null>>): void {
  socket.write(Buffer.concat(resultSet(columns, rows).map((packet) => packet.raw)));
}

const servers: FakeServer[] = [];

afterEach(async () => {
  for (const server of servers.splice(0)) await server.close();
});

describe("MySQL client over a Unix socket", () => {
  test("terminates a switch-auth handshake and reads a text result set", async () => {
    let seen: ClientHandshake | null = null;
    const server = await fakeServer(async (socket, reader) => {
      seen = await greet(socket, reader, "switch");
      for (;;) {
        const command = await reader.next();
        if (command.payload[0] === COM.QUIT) return;
        if (command.payload[0] !== COM.QUERY) throw new Error("unexpected command");
        sendResult(socket, ["n", "s", "z"], [["2", "héllo", null]]);
      }
    });
    servers.push(server);

    const client = await connectMysql({ socketPath: server.socketPath, user: "root", database: "cap" });
    try {
      expect(client.threadId).toBe(42);
      if (seen === null) throw new Error("the server did not see a handshake");
      const handshake = seen as ClientHandshake;
      if (handshake.kind !== "response") throw new Error("expected a response");
      expect(handshake.user).toBe("root");
      expect(handshake.database).toBe("cap");
      expect(handshake.authResponse.length).toBe(0);

      const result = await client.query("SELECT 1 + 1 AS n, 'héllo' AS s, NULL AS z");
      expect(result.columns).toEqual(["n", "s", "z"]);
      expect(result.rows).toEqual([["2", "héllo", null]]);
      expect(result.affectedRows).toBe(0);
      expect(result.status).toBe(0x0002);
    } finally {
      await client.close();
    }
  });

  test("full auth over the socket answers with just a NUL for an empty password", async () => {
    const server = await fakeServer(async (socket, reader) => {
      await greet(socket, reader, "full");
      for (;;) {
        const command = await reader.next();
        if (command.payload[0] === COM.QUIT) return;
      }
    });
    servers.push(server);
    const client = await connectMysql({ socketPath: server.socketPath, user: "root" });
    await client.close();
  });

  test("a handshake ERR rejects with MysqlServerError", async () => {
    const server = await fakeServer(async (socket, reader) => {
      socket.write(
        buildGreeting({
          serverVersion: "8.0.0-fake",
          connectionId: 42,
          nonce: Buffer.alloc(20, 0x2a),
          capabilities: GREETING_CAPS,
          charset: 255,
          status: 0x0002,
        }),
      );
      await reader.next();
      socket.write(buildErr(2, 1045, "28000", "Access denied for user 'root'"));
    });
    servers.push(server);
    await expect(connectMysql({ socketPath: server.socketPath, user: "root" })).rejects.toMatchObject({
      errno: 1045,
      sqlState: "28000",
    });
  });

  test("a server ERR becomes a MysqlServerError", async () => {
    const server = await fakeServer(async (socket, reader) => {
      await greet(socket, reader, "ok");
      for (;;) {
        const command = await reader.next();
        if (command.payload[0] === COM.QUIT) return;
        socket.write(buildErr(1, 1146, "42S02", "Table 'shop.missing' doesn't exist"));
      }
    });
    servers.push(server);
    const client = await connectMysql({ socketPath: server.socketPath, user: "root" });
    try {
      let error: unknown = null;
      try {
        await client.query("SELECT * FROM missing");
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(MysqlServerError);
      const serverError = error as MysqlServerError;
      expect(serverError.errno).toBe(1146);
      expect(serverError.sqlState).toBe("42S02");
      expect(serverError.message).toContain("doesn't exist");
    } finally {
      await client.close();
    }
  });

  test("queries are serialized on one connection", async () => {
    const received: string[] = [];
    const server = await fakeServer(async (socket, reader) => {
      await greet(socket, reader, "ok");
      for (;;) {
        const command = await reader.next();
        if (command.payload[0] === COM.QUIT) return;
        const sql = command.payload.subarray(1).toString("utf8");
        received.push(sql);
        sendResult(socket, ["n"], [[sql.endsWith("1") ? "1" : "2"]]);
      }
    });
    servers.push(server);
    const client = await connectMysql({ socketPath: server.socketPath, user: "root" });
    try {
      const [first, second] = await Promise.all([client.query("SELECT 1"), client.query("SELECT 2")]);
      expect(first.rows).toEqual([["1"]]);
      expect(second.rows).toEqual([["2"]]);
      expect(received).toEqual(["SELECT 1", "SELECT 2"]);
    } finally {
      await client.close();
    }
  });

  test("querying after close rejects", async () => {
    const server = await fakeServer(async (socket, reader) => {
      await greet(socket, reader, "ok");
      for (;;) {
        const command = await reader.next();
        if (command.payload[0] === COM.QUIT) return;
      }
    });
    servers.push(server);
    const client = await connectMysql({ socketPath: server.socketPath, user: "root" });
    await client.close();
    await expect(client.query("SELECT 1")).rejects.toThrow();
  });

  test("connecting to a missing socket rejects", async () => {
    await expect(connectMysql({ socketPath: "/tmp/tear-does-not-exist-mysql.sock", user: "root" })).rejects.toThrow();
  });

  test.skipIf(process.env.TEAR_MYSQL_SOCKET === undefined)("queries a real mysqld on TEAR_MYSQL_SOCKET", async () => {
    const socketPath = process.env.TEAR_MYSQL_SOCKET as string;
    const client: MysqlClient = await connectMysql({ socketPath, user: "root" });
    try {
      expect(client.threadId).toBeGreaterThan(0);
      const result = await client.query("SELECT 1 + 1 AS n, 'héllo' AS s, NULL AS z");
      expect(result.columns).toEqual(["n", "s", "z"]);
      expect(result.rows).toEqual([["2", "héllo", null]]);
      expect(result.status & 0x0002).toBe(0x0002);

      await expect(client.query("SELECT * FROM mysql.no_such_table_xyz")).rejects.toMatchObject({
        errno: 1146,
        sqlState: "42S02",
      });
    } finally {
      await client.close();
    }
  });
});

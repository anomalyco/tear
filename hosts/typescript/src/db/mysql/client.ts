/**
 * A minimal MySQL client over a Unix socket, for the proxy's monitor and admin sessions. It speaks
 * the text protocol only: connect, one statement at a time, and read the result set as strings.
 * The proxy itself never uses a driver library on the upstream leg.
 */
import net from "node:net";
import {
  CLIENT,
  COM,
  ProtocolError,
  encodePacket,
  isEofPayload,
  PacketReader,
  parseErr,
  parseEof,
  parseOk,
  readLenencInt,
  readLenencString,
  type Packet,
} from "./protocol.ts";
import {
  buildHandshakeResponse41,
  greetingCapabilities,
  parseGreeting,
  startUpstreamLogin,
  stepUpstreamLogin,
  upstreamCapabilities,
  type Greeting,
} from "./handshake.ts";
import { classifyCommand, ResponseTracker, type ResponseSummary } from "./response.ts";

/** An error the server answered with: its errno, SQL state and message are preserved. */
export class MysqlServerError extends Error {
  override readonly name = "MysqlServerError";
  readonly errno: number;
  readonly sqlState: string;

  constructor(errno: number, sqlState: string, message: string) {
    super(message);
    this.errno = errno;
    this.sqlState = sqlState;
  }
}

export interface MysqlConnectOptions {
  readonly socketPath: string;
  readonly user: string;
  readonly database?: string;
  /** The upstream account's password; the tear-owned server's accounts have none. */
  readonly password?: string;
}

export interface MysqlQueryResult {
  readonly columns: string[];
  /** Row values as text, or null for SQL NULL. */
  readonly rows: (string | null)[][];
  readonly affectedRows: number;
  readonly insertId: number;
  readonly status: number;
}

export interface MysqlClient {
  /** The server's connection id, as read from the greeting. */
  readonly threadId: number;
  query(sql: string): Promise<MysqlQueryResult>;
  close(): Promise<void>;
}

/** Connects, authenticates, and returns a client whose queries are serialized. */
export async function connectMysql(options: MysqlConnectOptions): Promise<MysqlClient> {
  const socket = net.connect({ path: options.socketPath });
  socket.setNoDelay(true);
  const reader = new PacketReaderQueue(socket);
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once("connect", () => resolve());
      socket.once("error", reject);
    });
    const greeting = parseGreeting((await reader.next()).payload);
    const capabilities = upstreamCapabilities(
      CLIENT.PROTOCOL_41 |
        CLIENT.SECURE_CONNECTION |
        CLIENT.PLUGIN_AUTH |
        CLIENT.LONG_FLAG |
        CLIENT.TRANSACTIONS |
        CLIENT.MULTI_RESULTS |
        CLIENT.PS_MULTI_RESULTS |
        (options.database !== undefined ? CLIENT.CONNECT_WITH_DB : 0),
      greetingCapabilities(greeting.capabilities),
    );
    socket.write(
      buildHandshakeResponse41(1, {
        capabilities,
        charset: greeting.charset,
        user: options.user,
        authResponse: Buffer.alloc(0),
        database: options.database,
        authPluginName: greeting.authPluginName,
      }),
    );

    let login = startUpstreamLogin(options.password ?? "");
    while (login.phase === "authenticating") {
      const result = stepUpstreamLogin(login, await reader.next());
      login = result.state;
      if (result.reply !== null) socket.write(result.reply);
    }
    if (login.phase === "failed") {
      socket.destroy();
      throw new MysqlServerError(login.error.errno, login.error.sqlState, login.error.message);
    }
    return new Client(socket, reader, greeting);
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

class Client implements MysqlClient {
  readonly threadId: number;
  private readonly socket: net.Socket;
  private readonly reader: PacketReaderQueue;
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(socket: net.Socket, reader: PacketReaderQueue, greeting: Greeting) {
    this.socket = socket;
    this.reader = reader;
    this.threadId = greeting.connectionId;
  }

  query(sql: string): Promise<MysqlQueryResult> {
    const run = this.chain.then(() => this.execute(sql));
    this.chain = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.reader.close(new Error("MysqlClient: closed"));
    await new Promise<void>((resolve) => {
      socketEnd(this.socket, encodePacket(0, Buffer.from([COM.QUIT])), resolve);
    });
  }

  private async execute(sql: string): Promise<MysqlQueryResult> {
    if (this.closed) throw new Error("MysqlClient: the connection is closed");
    const payload = Buffer.concat([Buffer.from([COM.QUERY]), Buffer.from(sql, "utf8")]);
    const tracker = new ResponseTracker(classifyCommand(payload));
    this.socket.write(encodePacket(0, payload));
    const packets: Packet[] = [];
    let summary: ResponseSummary | null = null;
    while (summary === null) {
      const packet = await this.reader.next();
      packets.push(packet);
      summary = tracker.push(packet);
    }
    return readQueryResult(packets, summary);
  }
}

function readQueryResult(packets: readonly Packet[], summary: ResponseSummary): MysqlQueryResult {
  if (summary.kind === "err") throw new MysqlServerError(summary.errno, summary.sqlState, summary.message);
  if (summary.kind === "local-infile") {
    throw new MysqlServerError(0, "HY000", "LOCAL INFILE is not supported by the proxy client");
  }
  if (summary.kind === "ok") {
    return {
      columns: [],
      rows: [],
      affectedRows: summary.affectedRows,
      insertId: summary.insertId,
      status: summary.status,
    };
  }
  if (summary.kind !== "eof") throw new ProtocolError("unexpected response to COM_QUERY: " + summary.kind);

  let result: MysqlQueryResult = { columns: [], rows: [], affectedRows: 0, insertId: 0, status: summary.status };
  let index = 0;
  while (index < packets.length) {
    const payload = packets[index].payload;
    if (isEofPayload(payload)) {
      index++;
      continue;
    }
    if (payload[0] === 0x00 || (payload[0] === 0xfe && payload.length >= 7)) {
      const ok = parseOk(payload);
      result = { columns: [], rows: [], affectedRows: ok.affectedRows, insertId: ok.insertId, status: ok.status };
      index++;
      continue;
    }
    if (payload[0] === 0xff) {
      const error = parseErr(payload);
      throw new MysqlServerError(error.errno, error.sqlState, error.message);
    }
    const count = readLenencInt(payload, 0);
    if (count.value === null || count.value <= 0) throw new ProtocolError("invalid result-set column count");
    index++;
    const columns: string[] = [];
    for (let i = 0; i < count.value; i++) {
      if (index >= packets.length) throw new ProtocolError("truncated result-set definition");
      columns.push(columnName(packets[index].payload));
      index++;
    }
    if (index < packets.length && isEofPayload(packets[index].payload) && packets[index].payload.length < 7) index++;

    const rows: (string | null)[][] = [];
    let status = summary.status;
    while (index < packets.length) {
      const row = packets[index].payload;
      if (isEofPayload(row)) {
        status = row.length < 7 ? parseEof(row).status : parseOk(row).status;
        index++;
        break;
      }
      if (row[0] === 0xff) {
        const error = parseErr(row);
        throw new MysqlServerError(error.errno, error.sqlState, error.message);
      }
      rows.push(readTextRow(row));
      index++;
    }
    result = { columns, rows, affectedRows: 0, insertId: 0, status };
  }
  return result;
}

function readTextRow(payload: Buffer): (string | null)[] {
  const values: (string | null)[] = [];
  let offset = 0;
  while (offset < payload.length) {
    const value = readLenencString(payload, offset);
    values.push(value.value);
    offset += value.size;
  }
  return values;
}

function columnName(payload: Buffer): string {
  let offset = 0;
  let name: string | null = null;
  for (let i = 0; i < 6; i++) {
    const field = readLenencString(payload, offset);
    offset += field.size;
    if (i === 4) name = field.value;
  }
  if (name === null) throw new ProtocolError("truncated column definition");
  return name;
}

function socketEnd(socket: net.Socket, data: Buffer, done: () => void): void {
  if (socket.destroyed) {
    done();
    return;
  }
  let finished = false;
  const finish = (): void => {
    if (finished) return;
    finished = true;
    done();
  };
  socket.once("close", finish);
  socket.end(data, finish);
}

/** The packet reader as an async queue: one waiter at a time, which is all a serialized client needs. */
class PacketReaderQueue {
  private readonly socket: net.Socket;
  private readonly parser = new PacketReader();
  private readonly queue: Packet[] = [];
  private waiter: { readonly resolve: (packet: Packet) => void; readonly reject: (error: Error) => void } | null = null;
  private error: Error | null = null;

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.feed(chunk));
    socket.on("error", (error) => this.close(error));
    socket.on("close", () => this.close(new Error("MysqlClient: the connection closed")));
  }

  next(): Promise<Packet> {
    const packet = this.queue.shift();
    if (packet !== undefined) return Promise.resolve(packet);
    if (this.error !== null) return Promise.reject(this.error);
    return new Promise<Packet>((resolve, reject) => {
      this.waiter = { resolve, reject };
    });
  }

  close(error: Error): void {
    if (this.error === null) this.error = error;
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter !== null && this.error !== null) waiter.reject(this.error);
  }

  private feed(chunk: Buffer): void {
    let packets: Packet[];
    try {
      packets = this.parser.push(chunk);
    } catch (error) {
      this.socket.destroy();
      this.close(error instanceof Error ? error : new Error(String(error)));
      return;
    }
    for (const packet of packets) {
      const waiter = this.waiter;
      if (waiter !== null) {
        this.waiter = null;
        waiter.resolve(packet);
      } else {
        this.queue.push(packet);
      }
    }
  }
}


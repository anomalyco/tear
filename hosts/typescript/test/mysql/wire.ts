/**
 * Raw MySQL wire helpers for the proxy's tests: a client that speaks packets instead of SQL (so a
 * test can send the commands mysql2 has no API for, like a cursor execute), and a scripted
 * upstream server that answers the handful of packets the relay needs. Both are test-only; the
 * relay itself is driven through its real listener.
 */
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  CLIENT,
  COM,
  PacketReader,
  buildOk,
  encodePacket,
  nextSequence,
  type Packet,
} from "../../src/db/mysql/protocol.ts";
import {
  buildGreeting,
  buildHandshakeResponse41,
  parseGreeting,
  type Greeting,
} from "../../src/db/mysql/handshake.ts";
import { ResponseTracker, classifyCommand, type ResponseSummary } from "../../src/db/mysql/response.ts";

export type WireTarget = { readonly host: string; readonly port: number } | { readonly path: string };

/** One end of a MySQL connection: framed packets in, framed packets out. */
export class Wire {
  readonly socket: net.Socket;
  private readonly reader = new PacketReader();
  private readonly packets: Packet[] = [];
  private readonly waiters: Array<{
    readonly resolve: (packet: Packet) => void;
    readonly reject: (error: Error) => void;
    readonly timer: ReturnType<typeof setTimeout>;
  }> = [];
  private failure: Error | null = null;
  private closedFlag = false;
  /** Called for every packet as it arrives, before a waiter sees it (the fake upstream records commands). */
  onPacket: ((packet: Packet) => void) | null = null;

  private constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on("data", (chunk: Buffer) => this.feed(chunk));
    socket.on("error", (error: Error) => this.fail(error));
    socket.on("close", () => {
      this.closedFlag = true;
      this.fail(new Error("wire: the peer closed"));
    });
  }

  /** Connects to a listener and returns once the socket is up. */
  static connect(target: WireTarget, timeoutMs = 5_000): Promise<Wire> {
    return new Promise<Wire>((resolve, reject) => {
      const socket =
        "path" in target ? net.connect({ path: target.path }) : net.connect({ host: target.host, port: target.port });
      const wire = new Wire(socket);
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error("wire: connect timed out"));
      }, timeoutMs);
      socket.once("connect", () => {
        clearTimeout(timer);
        resolve(wire);
      });
      socket.once("error", (error: Error) => {
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  /** Wraps an accepted socket (the fake upstream's side). */
  static attach(socket: net.Socket): Wire {
    return new Wire(socket);
  }

  /** The next packet, waiting for one if none is buffered. */
  next(timeoutMs = 2_000): Promise<Packet> {
    const packet = this.packets.shift();
    if (packet !== undefined) return Promise.resolve(packet);
    if (this.failure !== null) return Promise.reject(this.failure);
    return new Promise<Packet>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters.splice(
          this.waiters.findIndex((waiter) => waiter.timer === timer),
          1,
        );
        reject(new Error("wire: timed out waiting for a packet"));
      }, timeoutMs);
      this.waiters.push({ resolve, reject, timer });
    });
  }

  /** The next packet, or null when the peer closed without one. */
  async nextOrClose(timeoutMs = 2_000): Promise<Packet | null> {
    try {
      return await this.next(timeoutMs);
    } catch (error) {
      if (this.closedFlag) return null;
      throw error;
    }
  }

  /** Sends already-framed bytes (a greeting or a scripted response). */
  send(bytes: Buffer): void {
    this.socket.write(bytes);
  }

  /** Sends a command payload, framed at sequence 0. */
  command(payload: Buffer): void {
    this.send(encodePacket(0, payload));
  }

  /** Resolves when the socket closes. */
  closed(timeoutMs = 2_000): Promise<void> {
    if (this.closedFlag) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("wire: the peer stayed open")), timeoutMs);
      this.socket.once("close", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  end(): void {
    this.socket.end();
  }

  destroy(): void {
    this.socket.destroy();
  }

  private feed(chunk: Buffer): void {
    if (this.failure !== null && this.closedFlag) return;
    let packets: Packet[];
    try {
      packets = this.reader.push(chunk);
    } catch (error) {
      this.fail(error instanceof Error ? error : new Error(String(error)));
      this.socket.destroy();
      return;
    }
    for (const packet of packets) {
      this.onPacket?.(packet);
      this.deliver(packet);
    }
  }

  private deliver(packet: Packet): void {
    const waiter = this.waiters.shift();
    if (waiter === undefined) {
      this.packets.push(packet);
      return;
    }
    clearTimeout(waiter.timer);
    waiter.resolve(packet);
  }

  private fail(error: Error): void {
    if (this.failure === null) this.failure = error;
    for (const waiter of this.waiters.splice(0)) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  }
}

/** The greeting plus the packets the proxy answers with, once a raw client has logged in. */
export interface WireLogin {
  readonly wire: Wire;
  readonly greeting: Greeting;
  /** The final OK (the one after the fast-auth success, when the proxy sent it). */
  readonly ok: Packet;
  /** The [0x01, 0x03] fast-auth success packet, or null for an immediate OK. */
  readonly fastAuth: Packet | null;
}

/**
 * The caching_sha2_password fast-auth token a real client sends for `password` over `nonce`:
 * XOR(SHA256(pw), SHA256(SHA256(SHA256(pw)) + nonce)). The proxy checks this against its secret.
 */
export function authToken(password: string, nonce: Buffer): Buffer {
  const stage1 = createHash("sha256").update(password, "utf8").digest();
  const stage2 = createHash("sha256").update(stage1).digest();
  const stage3 = createHash("sha256").update(stage2).update(nonce.subarray(0, 20)).digest();
  return xorBytes(stage1, stage3);
}

/** The mysql_native_password token: XOR(SHA1(pw), SHA1(nonce + SHA1(SHA1(pw)))). */
export function nativeToken(password: string, nonce: Buffer): Buffer {
  const stage1 = createHash("sha1").update(password, "utf8").digest();
  const stage2 = createHash("sha1").update(stage1).digest();
  const stage3 = createHash("sha1").update(nonce.subarray(0, 20)).update(stage2).digest();
  return xorBytes(stage1, stage3);
}

function xorBytes(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length);
  for (let index = 0; index < a.length; index += 1) out[index] = a[index]! ^ b[index]!;
  return out;
}

export interface OpenWireOptions {
  /** The plugin the client names and proves its password with (default caching_sha2_password). */
  readonly plugin?: "caching_sha2_password" | "mysql_native_password";
}

/**
 * Connects, reads the greeting, sends a HandshakeResponse41 and returns once the proxy's login
 * finished. A caching_sha2_password fast-auth success arrives as AuthMoreData [0x01, 0x03] at the
 * next sequence, followed by the OK; mysql_native_password is answered with the OK alone.
 */
export async function openWire(
  target: WireTarget,
  user: string,
  database: string | null,
  password = "",
  options: OpenWireOptions = {},
): Promise<WireLogin> {
  const wire = await Wire.connect(target);
  const greetingPacket = await wire.next();
  const greeting = parseGreeting(greetingPacket.payload);
  const plugin = options.plugin ?? "caching_sha2_password";
  wire.send(
    buildHandshakeResponse41(1, {
      capabilities: greeting.capabilities,
      charset: greeting.charset,
      user,
      database,
      authPluginName: plugin,
      authResponse: plugin === "mysql_native_password" ? nativeToken(password, greeting.nonce) : authToken(password, greeting.nonce),
    }),
  );
  const first = await wire.next();
  if (first.payload.length === 2 && first.payload[0] === 0x01 && first.payload[1] === 0x03) {
    return { wire, greeting, ok: await wire.next(), fastAuth: first };
  }
  return { wire, greeting, ok: first, fastAuth: null };
}

/** Reads one command's whole response through the relay's own tracker. */
export async function readResponse(
  wire: Wire,
  command: Buffer,
  timeoutMs = 3_000,
): Promise<{ readonly summary: ResponseSummary; readonly packets: Packet[] }> {
  const tracker = new ResponseTracker(classifyCommand(command));
  const packets: Packet[] = [];
  for (;;) {
    const packet = await wire.next(timeoutMs);
    packets.push(packet);
    const summary = tracker.push(packet);
    if (summary !== null) return { summary, packets };
  }
}

/** The capabilities a fake upstream advertises; DEPRECATE_EOF proves the proxy masks it. */
export const FAKE_UPSTREAM_CAPABILITIES =
  CLIENT.LONG_PASSWORD |
  CLIENT.FOUND_ROWS |
  CLIENT.LONG_FLAG |
  CLIENT.CONNECT_WITH_DB |
  CLIENT.PROTOCOL_41 |
  CLIENT.TRANSACTIONS |
  CLIENT.SECURE_CONNECTION |
  CLIENT.MULTI_STATEMENTS |
  CLIENT.MULTI_RESULTS |
  CLIENT.PS_MULTI_RESULTS |
  CLIENT.PLUGIN_AUTH |
  CLIENT.CONNECT_ATTRS |
  CLIENT.DEPRECATE_EOF;

/** One accepted upstream session, as the scripted server sees it. */
export interface FakeSession {
  /** The server thread id this session's greeting carried. */
  readonly realId: number;
  readonly wire: Wire;
  /** Every command payload, in arrival order. */
  readonly commands: Buffer[];
  /** The client's HandshakeResponse41 payload. */
  readonly handshake: Buffer;
}

export interface FakeUpstreamOptions {
  /** Answers one command. The returned promise delays reading the next command. */
  readonly handle: (session: FakeSession, command: Buffer) => void | Promise<void>;
  /** Runs after the login OK; the track-close test closes the session here. */
  readonly afterLogin?: (session: FakeSession) => void;
  /** The first session's server thread id; later sessions count on from it. */
  readonly firstId?: number;
  readonly serverVersion?: string;
}

/** An in-process MySQL server that speaks only the packets the relay needs. */
export class FakeUpstream {
  readonly directory: string;
  readonly socketPath: string;
  readonly sessions: FakeSession[] = [];
  private readonly options: FakeUpstreamOptions;
  private readonly server: net.Server;
  private nextId: number;
  private closed = false;

  private constructor(directory: string, options: FakeUpstreamOptions) {
    this.directory = directory;
    this.socketPath = join(directory, "s");
    this.options = options;
    this.nextId = options.firstId ?? 1;
    this.server = net.createServer({ allowHalfOpen: false }, (socket) => this.accept(socket));
    this.server.on("error", () => {});
  }

  static async start(options: FakeUpstreamOptions): Promise<FakeUpstream> {
    const directory = mkdtempSync(join(tmpdir(), "tear-relay-"));
    const fake = new FakeUpstream(directory, options);
    await new Promise<void>((resolve, reject) => {
      fake.server.once("error", reject);
      fake.server.listen(fake.socketPath, () => {
        fake.server.off("error", reject);
        resolve();
      });
    });
    return fake;
  }

  /** Closes every session and the listener, and removes the socket's directory. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const session of this.sessions) session.wire.destroy();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
    rmSync(this.directory, { recursive: true, force: true });
  }

  private accept(socket: net.Socket): void {
    const wire = Wire.attach(socket);
    const state: { handshake: Buffer } = { handshake: Buffer.alloc(0) };
    const session: FakeSession = {
      realId: this.nextId++,
      wire,
      commands: [],
      get handshake(): Buffer {
        return state.handshake;
      },
    };
    this.sessions.push(session);
    wire.onPacket = (packet) => {
      if (state.handshake.length === 0 && packet.seq !== 0) {
        state.handshake = packet.payload;
        return;
      }
      session.commands.push(packet.payload);
    };
    void this.serve(session, wire).catch(() => {});
  }

  private async serve(session: FakeSession, wire: Wire): Promise<void> {
    wire.send(
      buildGreeting({
        serverVersion: this.options.serverVersion ?? "8.4.13-tear-fake",
        connectionId: session.realId,
        nonce: Buffer.from(("fake" + String(session.realId).padStart(16, "0")).slice(0, 20), "latin1"),
        capabilities: FAKE_UPSTREAM_CAPABILITIES,
        charset: 255,
        status: 0x0002,
      }),
    );
    const response = await wire.next();
    wire.send(buildOk(nextSequence(response.seq), {}));
    this.options.afterLogin?.(session);
    for (;;) {
      const packet = await wire.nextOrClose();
      if (packet === null) return;
      if (packet.payload[0] === COM.QUIT) {
        wire.end();
        return;
      }
      await this.options.handle(session, packet.payload);
    }
  }
}

/** A COM_STMT_EXECUTE payload; flags 0x01 asks the server for a read-only cursor. */
export function statementExecute(statementId: number, flags = 0): Buffer {
  const payload = Buffer.alloc(10);
  payload[0] = COM.STMT_EXECUTE;
  payload.writeUInt32LE(statementId, 1);
  payload[5] = flags;
  payload.writeUInt32LE(1, 6);
  return payload;
}

/** A COM_STMT_FETCH payload for `rows` rows of a cursor. */
export function statementFetch(statementId: number, rows: number): Buffer {
  const payload = Buffer.alloc(9);
  payload[0] = COM.STMT_FETCH;
  payload.writeUInt32LE(statementId, 1);
  payload.writeUInt32LE(rows, 5);
  return payload;
}

/** Resolves once `predicate` holds, polling on the test's own timer. */
export async function until(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("until: the condition did not hold");
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
}
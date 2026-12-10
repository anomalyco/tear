/**
 * The MySQL handshake: our own HandshakeV10 greeting, the client's HandshakeResponse41 (or an
 * SSLRequest), the capability policy between the two legs, and the upstream login exchange. Auth is
 * terminated on both legs: the proxy accepts the client's credentials, opens the upstream session
 * with an empty password over the Unix socket, and answers the client only once upstream is ready.
 */
import { createHash, timingSafeEqual } from "node:crypto";
import {
  CLIENT,
  ProtocolError,
  encodeLenencBytes,
  encodeLenencInt,
  encodePacket,
  nextSequence,
  parseErr,
  parseOk,
  readCString,
  readLenencBytes,
  readLenencInt,
  readLenencString,
  type ErrPacket,
  type OkPacket,
  type Packet,
} from "./protocol.ts";

/** The capabilities the proxy clears unconditionally: it forwards none of them. */
export const PROXY_CLEARED_CAPABILITIES =
  CLIENT.COMPRESS |
  CLIENT.ZSTD_COMPRESSION_ALGORITHM |
  CLIENT.SSL |
  CLIENT.LOCAL_FILES |
  CLIENT.QUERY_ATTRIBUTES |
  CLIENT.OPTIONAL_RESULTSET_METADATA |
  CLIENT.DEPRECATE_EOF |
  CLIENT.SESSION_TRACK |
  CLIENT.MULTI_FACTOR_AUTHENTICATION;

/** The plugin our greeting offers: over a Unix socket it needs no RSA and no TLS. */
export const PROXY_AUTH_PLUGIN = "caching_sha2_password";

/** The charset the proxy advertises when it has no upstream value (utf8mb4_0900_ai_ci). */
export const DEFAULT_CHARSET = 255;

/** A server greeting (HandshakeV10). */
export interface Greeting {
  readonly serverVersion: string;
  readonly connectionId: number;
  /** The 20-byte auth-plugin nonce (8 bytes of part one, then 12 of part two). */
  readonly nonce: Buffer;
  readonly capabilities: number;
  readonly charset: number;
  readonly status: number;
  readonly authPluginName: string;
}

/** Builds our HandshakeV10 greeting, framed at sequence 0. */
export function buildGreeting(input: {
  readonly serverVersion: string;
  readonly connectionId: number;
  readonly nonce: Buffer;
  readonly capabilities: number;
  readonly charset: number;
  readonly status: number;
}): Buffer {
  if (input.nonce.length < 20) throw new ProtocolError("the greeting nonce must be 20 bytes");
  const nonce = input.nonce.subarray(0, 20);
  const parts: Buffer[] = [
    Buffer.from([0x0a]),
    Buffer.from(input.serverVersion + "\0", "latin1"),
    uint32(input.connectionId),
    nonce.subarray(0, 8),
    Buffer.from([0x00]),
    uint16(input.capabilities & 0xffff),
    Buffer.from([input.charset]),
    uint16(input.status),
    uint16((input.capabilities >>> 16) & 0xffff),
    Buffer.from([21]),
    Buffer.alloc(10, 0),
    nonce.subarray(8, 20),
    Buffer.from([0x00]),
    Buffer.from(PROXY_AUTH_PLUGIN + "\0", "latin1"),
  ];
  return encodePacket(0, Buffer.concat(parts));
}

/** Parses a server greeting (HandshakeV10). */
export function parseGreeting(payload: Buffer): Greeting {
  let offset = 0;
  if (payload.length < 1) throw new ProtocolError("truncated greeting");
  if (payload[offset++] !== 0x0a) throw new ProtocolError("not a HandshakeV10 greeting");
  const version = readCString(payload, offset);
  offset += version.size;
  if (offset + 4 + 8 + 1 + 2 + 1 + 2 + 2 + 1 + 10 > payload.length) {
    throw new ProtocolError("truncated greeting");
  }
  const connectionId = payload.readUInt32LE(offset);
  offset += 4;
  const nonce1 = payload.subarray(offset, offset + 8);
  offset += 8;
  offset += 1;
  const capabilitiesLow = payload.readUInt16LE(offset);
  offset += 2;
  const charset = payload[offset++];
  const status = payload.readUInt16LE(offset);
  offset += 2;
  const capabilitiesHigh = payload.readUInt16LE(offset);
  offset += 2;
  const authLength = payload[offset++];
  offset += 10;

  const capabilities = ((capabilitiesHigh << 16) | capabilitiesLow) >>> 0;
  const secondLength = Math.max(13, (authLength || 21) - 8);
  const second = payload.subarray(offset, Math.min(payload.length, offset + secondLength));
  offset += second.length;
  const nonce = Buffer.concat([nonce1, second.subarray(0, 12)]).subarray(0, 20);

  let authPluginName = "mysql_native_password";
  if ((capabilities & CLIENT.PLUGIN_AUTH) !== 0 && offset < payload.length) {
    const end = payload.indexOf(0, offset);
    authPluginName = payload.subarray(offset, end < 0 ? payload.length : end).toString("latin1");
  }
  return { serverVersion: version.value, connectionId, nonce, capabilities, charset, status, authPluginName };
}

/** What a client sent after the greeting: credentials, or an SSLRequest we must refuse. */
export type ClientHandshake =
  | { readonly kind: "ssl-request"; readonly capabilities: number }
  | {
      readonly kind: "response";
      readonly capabilities: number;
      readonly maxPacketSize: number;
      readonly charset: number;
      readonly user: string;
      readonly authResponse: Buffer;
      readonly database: string | null;
      readonly authPluginName: string | null;
      readonly connectAttrs: Readonly<Record<string, string>>;
    };

/**
 * Reads a client HandshakeResponse41, or recognises an SSLRequest. The three auth-response
 * encodings (lenenc, one-byte length, NUL-terminated) follow the capability bits.
 */
export function parseClientHandshake(payload: Buffer): ClientHandshake {
  if (payload.length < 4) throw new ProtocolError("truncated handshake response");
  const capabilities = payload.readUInt32LE(0) >>> 0;
  if ((capabilities & CLIENT.SSL) !== 0) return { kind: "ssl-request", capabilities };

  if (payload.length < 32) throw new ProtocolError("truncated handshake response");
  const maxPacketSize = payload.readUInt32LE(4);
  const charset = payload[8];
  let offset = 9 + 23;

  const user = readCString(payload, offset);
  offset += user.size;

  let authResponse: Buffer;
  if ((capabilities & CLIENT.PLUGIN_AUTH_LENENC_CLIENT_DATA) !== 0) {
    const value = readLenencBytes(payload, offset);
    authResponse = value.value ?? Buffer.alloc(0);
    offset += value.size;
  } else if ((capabilities & CLIENT.SECURE_CONNECTION) !== 0) {
    if (offset >= payload.length) throw new ProtocolError("truncated auth response");
    const length = payload[offset++];
    if (offset + length > payload.length) throw new ProtocolError("truncated auth response");
    authResponse = payload.subarray(offset, offset + length);
    offset += length;
  } else {
    const value = readCString(payload, offset);
    authResponse = Buffer.from(value.value, "utf8");
    offset += value.size;
  }

  let database: string | null = null;
  if ((capabilities & CLIENT.CONNECT_WITH_DB) !== 0) {
    if (offset < payload.length) {
      const value = readCString(payload, offset);
      database = value.value;
      offset += value.size;
    } else {
      database = "";
    }
  }

  let authPluginName: string | null = null;
  if ((capabilities & CLIENT.PLUGIN_AUTH) !== 0 && offset < payload.length) {
    const end = payload.indexOf(0, offset);
    authPluginName = payload.subarray(offset, end < 0 ? payload.length : end).toString("latin1");
    offset = end < 0 ? payload.length : end + 1;
  }

  const connectAttrs: Record<string, string> = {};
  if ((capabilities & CLIENT.CONNECT_ATTRS) !== 0 && offset < payload.length) {
    const total = readLenencInt(payload, offset);
    offset += total.size;
    if (total.value !== null) {
      const end = Math.min(payload.length, offset + total.value);
      while (offset < end) {
        const key = readLenencString(payload, offset);
        offset += key.size;
        const value = readLenencString(payload, offset);
        offset += value.size;
        if (key.value !== null && value.value !== null) connectAttrs[key.value] = value.value;
      }
    }
  }

  return {
    kind: "response",
    capabilities,
    maxPacketSize,
    charset,
    user: user.value,
    authResponse,
    database,
    authPluginName,
    connectAttrs,
  };
}

/** Builds a HandshakeResponse41, framed at seq, with an empty auth response by default. */
export function buildHandshakeResponse41(
  seq: number,
  input: {
    readonly capabilities: number;
    readonly maxPacketSize?: number;
    readonly charset: number;
    readonly user: string;
    readonly authResponse?: Buffer;
    readonly database?: string | null;
    readonly authPluginName?: string | null;
    readonly connectAttrs?: Readonly<Record<string, string>>;
  },
): Buffer {
  const capabilities = input.capabilities >>> 0;
  const auth = input.authResponse ?? Buffer.alloc(0);
  const parts: Buffer[] = [
    uint32(capabilities),
    uint32(Math.min(input.maxPacketSize ?? 0x0100_0000, 0x4000_0000)),
    Buffer.from([input.charset]),
    Buffer.alloc(23, 0),
    Buffer.from(input.user + "\0", "utf8"),
  ];

  if ((capabilities & CLIENT.PLUGIN_AUTH_LENENC_CLIENT_DATA) !== 0) {
    parts.push(encodeLenencBytes(auth));
  } else if ((capabilities & CLIENT.SECURE_CONNECTION) !== 0) {
    if (auth.length > 0xff) throw new ProtocolError("auth response is longer than 255 bytes");
    parts.push(Buffer.from([auth.length]), auth);
  } else {
    if (auth.includes(0)) throw new ProtocolError("auth response contains a NUL byte");
    parts.push(auth, Buffer.from([0x00]));
  }

  if ((capabilities & CLIENT.CONNECT_WITH_DB) !== 0) {
    parts.push(Buffer.from((input.database ?? "") + "\0", "utf8"));
  }
  if ((capabilities & CLIENT.PLUGIN_AUTH) !== 0) {
    parts.push(Buffer.from((input.authPluginName ?? PROXY_AUTH_PLUGIN) + "\0", "latin1"));
  }
  if ((capabilities & CLIENT.CONNECT_ATTRS) !== 0) {
    const pairs: Buffer[] = [];
    for (const [key, value] of Object.entries(input.connectAttrs ?? {})) {
      const k = Buffer.from(key, "utf8");
      const v = Buffer.from(value, "utf8");
      pairs.push(encodeLenencInt(k.length), k, encodeLenencInt(v.length), v);
    }
    const body = Buffer.concat(pairs);
    parts.push(encodeLenencInt(body.length), body);
  }
  return encodePacket(seq, Buffer.concat(parts));
}

/** The auth plugins whose challenge-response token the proxy can check against its password. */
export const VERIFIABLE_AUTH_PLUGINS: readonly string[] = ["caching_sha2_password", "mysql_native_password"];

/** The plugin a client proves its password with; the proxy's reply shape depends on it. */
export type ClientAuthMechanism = "caching_sha2_password" | "mysql_native_password";

/**
 * The plugin a client's HandshakeResponse41 auth token proves it knows `password` with, or null.
 *
 * caching_sha2_password's fast auth is XOR(SHA256(pw), SHA256(SHA256(SHA256(pw)) + nonce));
 * mysql_native_password's is XOR(SHA1(pw), SHA1(nonce + SHA1(SHA1(pw)))). The plugin the client
 * names is checked first, then the other one, so a client that falls back to the native token still
 * authenticates. An empty response (a client sending no password), a wrong password or a token of
 * the wrong length fails. The matched plugin decides the reply: caching_sha2_password announces a
 * fast-auth success packet before its OK, which libmysqlclient-based clients require.
 */
export function verifyClientAuth(input: {
  readonly password: string;
  readonly nonce: Buffer;
  readonly plugin: string | null;
  readonly response: Buffer;
}): ClientAuthMechanism | null {
  const plugin = input.plugin;
  const order = plugin === "mysql_native_password" ? ["native", "sha2"] : ["sha2", "native"];
  const nonce = input.nonce.subarray(0, 20);
  for (const kind of order) {
    const expected = kind === "sha2" ? cachingSha2Token(input.password, nonce) : nativeToken(input.password, nonce);
    if (expected.length === input.response.length && timingSafeEqual(expected, input.response)) {
      return kind === "sha2" ? "caching_sha2_password" : "mysql_native_password";
    }
  }
  return null;
}

/** The [0x01, 0x03] packet MySQL 8.4 sends before its OK on a caching_sha2_password fast-auth success. */
export const CACHING_SHA2_FAST_AUTH_SUCCESS = Buffer.from([0x01, 0x03]);

/** Builds an AuthSwitchRequest: the plugin we want, its nonce, and a trailing NUL. */
export function buildAuthSwitchRequest(seq: number, plugin: string, nonce: Buffer): Buffer {
  const payload = Buffer.concat([
    Buffer.from([0xfe]),
    Buffer.from(plugin + "\0", "latin1"),
    nonce.subarray(0, 20),
    Buffer.from([0x00]),
  ]);
  return encodePacket(seq, payload);
}

function cachingSha2Token(password: string, nonce: Buffer): Buffer {
  const stage1 = createHash("sha256").update(password, "utf8").digest();
  const stage2 = createHash("sha256").update(stage1).digest();
  const stage3 = createHash("sha256").update(stage2).update(nonce).digest();
  return xor(stage1, stage3);
}

function nativeToken(password: string, nonce: Buffer): Buffer {
  const stage1 = createHash("sha1").update(password, "utf8").digest();
  const stage2 = createHash("sha1").update(stage1).digest();
  const stage3 = createHash("sha1").update(nonce).update(stage2).digest();
  return xor(stage1, stage3);
}

function xor(a: Buffer, b: Buffer): Buffer {
  const out = Buffer.allocUnsafe(a.length);
  for (let index = 0; index < a.length; index += 1) out[index] = a[index]! ^ b[index]!;
  return out;
}

/** The greeting's capability word: the upstream's advertised caps minus everything we cannot forward. */
export function greetingCapabilities(upstream: number): number {
  return (upstream & ~PROXY_CLEARED_CAPABILITIES) >>> 0;
}

/** The upstream response's capability word: exactly what the client asked for and our greeting offered. */
export function upstreamCapabilities(client: number, greeting: number): number {
  return (client & greeting) >>> 0;
}

/** The phase of the upstream login exchange. */
export type UpstreamLoginState =
  | { readonly phase: "authenticating"; readonly password: Buffer }
  | { readonly phase: "succeeded"; readonly ok: OkPacket }
  | { readonly phase: "failed"; readonly error: ErrPacket };

/** One step of the upstream login: the new state and any reply to send upstream now. */
export interface UpstreamLoginResult {
  readonly state: UpstreamLoginState;
  readonly reply: Buffer | null;
}

/** Starts the upstream login. The password is sent only when the server asks for full auth. */
export function startUpstreamLogin(password = ""): UpstreamLoginState {
  return { phase: "authenticating", password: Buffer.from(password, "utf8") };
}

/** A parsed AuthSwitchRequest: the plugin the server wants and its auth data. */
export function parseAuthSwitchRequest(payload: Buffer): {
  readonly pluginName: string;
  readonly authData: Buffer;
} {
  if (payload.length < 1 || payload[0] !== 0xfe) throw new ProtocolError("not an AuthSwitchRequest");
  const end = payload.indexOf(0, 1);
  if (end < 0) return { pluginName: payload.subarray(1).toString("latin1"), authData: Buffer.alloc(0) };
  return { pluginName: payload.subarray(1, end).toString("latin1"), authData: payload.subarray(end + 1) };
}

/**
 * Advances the upstream login: OK ends it, ERR fails it with the server's error, an
 * AuthSwitchRequest is answered with empty auth data, fast-auth success keeps reading, and full
 * auth over the Unix socket is answered with the password and a NUL. Replies carry the packet's
 * sequence id plus one.
 */
export function stepUpstreamLogin(state: UpstreamLoginState, packet: Packet): UpstreamLoginResult {
  if (state.phase !== "authenticating") throw new ProtocolError("the upstream login already finished");
  const payload = packet.payload;
  const head = payload[0];
  if (head === 0x00) return { state: { phase: "succeeded", ok: parseOk(payload) }, reply: null };
  if (head === 0xff) return { state: { phase: "failed", error: parseErr(payload) }, reply: null };
  if (head === 0xfe) {
    return { state, reply: encodePacket(nextSequence(packet.seq), Buffer.alloc(0)) };
  }
  if (head === 0x01) {
    if (payload.length < 2) throw new ProtocolError("truncated AuthMoreData");
    if (payload[1] === 0x03) return { state, reply: null };
    if (payload[1] === 0x04) {
      return { state, reply: encodePacket(nextSequence(packet.seq), Buffer.concat([state.password, Buffer.from([0x00])])) };
    }
    throw new ProtocolError("unknown AuthMoreData status " + payload[1]);
  }
  throw new ProtocolError("unexpected packet in the upstream login: 0x" + (head ?? 0).toString(16));
}

function uint16(value: number): Buffer {
  const out = Buffer.allocUnsafe(2);
  out.writeUInt16LE(value & 0xffff, 0);
  return out;
}

function uint32(value: number): Buffer {
  const out = Buffer.allocUnsafe(4);
  out.writeUInt32LE(value >>> 0, 0);
  return out;
}
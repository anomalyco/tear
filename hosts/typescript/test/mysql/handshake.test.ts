import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  CLIENT,
  PacketReader,
  buildErr,
  buildOk,
  encodePacket,
  parseOk,
} from "../../src/db/mysql/protocol.ts";
import {
  buildAuthSwitchRequest,
  buildGreeting,
  buildHandshakeResponse41,
  greetingCapabilities,
  parseAuthSwitchRequest,
  parseClientHandshake,
  parseGreeting,
  startUpstreamLogin,
  stepUpstreamLogin,
  upstreamCapabilities,
  verifyClientAuth,
} from "../../src/db/mysql/handshake.ts";
import { fixture, packet } from "./helpers.ts";

describe("greeting", () => {
  test("parses a real MySQL 8.4 HandshakeV10 captured from mysqld", () => {
    const raw = fixture("greeting");
    const greetingPacket = new PacketReader().push(raw)[0];
    expect(greetingPacket.seq).toBe(0);
    const greeting = parseGreeting(greetingPacket.payload);
    expect(greeting.serverVersion).toBe("8.4.13");
    expect(greeting.capabilities).toBe(0xdfff_ffff);
    expect(greeting.charset).toBe(255);
    expect(greeting.status).toBe(0x0002);
    expect(greeting.authPluginName).toBe("caching_sha2_password");
    expect(greeting.nonce.length).toBe(20);
    expect(greeting.nonce.some((byte) => byte !== 0)).toBe(true);
  });

  test("builds our HandshakeV10, which parses back with the 20-byte nonce and plugin", () => {
    const nonce = Buffer.from(Array.from({ length: 20 }, (_, i) => i + 1));
    const capabilities = greetingCapabilities(0xdfff_ffff);
    const raw = buildGreeting({
      serverVersion: "8.4.13",
      connectionId: 1_000_002,
      nonce,
      capabilities,
      charset: 255,
      status: 0x0002,
    });
    const greeting = parseGreeting(new PacketReader().push(raw)[0].payload);
    expect(greeting.serverVersion).toBe("8.4.13");
    expect(greeting.connectionId).toBe(1_000_002);
    expect(greeting.capabilities).toBe(capabilities);
    expect(greeting.charset).toBe(255);
    expect(greeting.status).toBe(0x0002);
    expect(greeting.authPluginName).toBe("caching_sha2_password");
    expect(greeting.nonce.equals(nonce)).toBe(true);
  });

  test("clears exactly the capabilities the proxy cannot forward", () => {
    const upstream = 0xdfff_ffff;
    const greeting = greetingCapabilities(upstream);
    for (const bit of [
      CLIENT.COMPRESS,
      CLIENT.ZSTD_COMPRESSION_ALGORITHM,
      CLIENT.SSL,
      CLIENT.LOCAL_FILES,
      CLIENT.QUERY_ATTRIBUTES,
      CLIENT.OPTIONAL_RESULTSET_METADATA,
      CLIENT.DEPRECATE_EOF,
      CLIENT.SESSION_TRACK,
      CLIENT.MULTI_FACTOR_AUTHENTICATION,
    ]) {
      expect(greeting & bit).toBe(0);
    }
    for (const bit of [CLIENT.PROTOCOL_41, CLIENT.SECURE_CONNECTION, CLIENT.PLUGIN_AUTH, CLIENT.MULTI_STATEMENTS]) {
      expect(greeting & bit).toBe(bit);
    }
    expect(greeting).toBe(0xc07f_f75f);
  });

  test("intersects the client's capability word with the greeting (mysql2 sets LOCAL_FILES unasked)", () => {
    // Planted bug: forwarding the client's word verbatim keeps LOCAL_FILES (and MFA) and offers the
    // server a capability the greeting refused. The spike measured clientCaps=0x103af3cf and the
    // server's word must lose both bits before it is sent upstream.
    const greeting = greetingCapabilities(0xdfff_ffff);
    const clientCaps = 0x103a_f3cf;
    const forwarded = upstreamCapabilities(clientCaps, greeting);
    expect(forwarded & CLIENT.LOCAL_FILES).toBe(0);
    expect(forwarded & CLIENT.MULTI_FACTOR_AUTHENTICATION).toBe(0);
    expect(forwarded).toBe(0x003a_f34f);
    expect(forwarded & CLIENT.PROTOCOL_41).toBe(CLIENT.PROTOCOL_41);
  });

  test("builds an AuthSwitchRequest carrying our plugin and nonce", () => {
    // Catches: a switch request without its nonce (the client cannot compute a token) or without
    // the trailing NUL the protocol requires.
    const nonce = Buffer.from("0123456789abcdefghij", "latin1");
    const packet = new PacketReader().push(buildAuthSwitchRequest(2, "caching_sha2_password", nonce))[0];
    expect(packet.seq).toBe(2);
    expect(packet.payload[0]).toBe(0xfe);
    const parsed = parseAuthSwitchRequest(packet.payload);
    expect(parsed.pluginName).toBe("caching_sha2_password");
    expect(parsed.authData.subarray(0, 20).equals(nonce)).toBe(true);
  });

  test("rejects a truncated greeting", () => {
    expect(() => parseGreeting(Buffer.from([0x0a]))).toThrow();
    expect(() => parseGreeting(Buffer.from([0x09]))).toThrow();
  });
});

describe("client handshake response", () => {
  test("parses the lenenc auth-response encoding with a database and connect attributes", () => {
    const caps =
      CLIENT.PROTOCOL_41 |
      CLIENT.SECURE_CONNECTION |
      CLIENT.PLUGIN_AUTH |
      CLIENT.PLUGIN_AUTH_LENENC_CLIENT_DATA |
      CLIENT.CONNECT_WITH_DB |
      CLIENT.CONNECT_ATTRS;
    const auth = Buffer.from(Array.from({ length: 20 }, (_, i) => i + 10));
    const raw = buildHandshakeResponse41(1, {
      capabilities: caps,
      charset: 255,
      user: "alice",
      authResponse: auth,
      database: "shop",
      authPluginName: "caching_sha2_password",
      connectAttrs: { _client_name: "mysql2", _pid: "42" },
    });
    const parsed = parseClientHandshake(new PacketReader().push(raw)[0].payload);
    expect(parsed.kind).toBe("response");
    if (parsed.kind !== "response") throw new Error("expected a response");
    expect(parsed.capabilities).toBe(caps);
    expect(parsed.charset).toBe(255);
    expect(parsed.user).toBe("alice");
    expect(parsed.authResponse.equals(auth)).toBe(true);
    expect(parsed.database).toBe("shop");
    expect(parsed.authPluginName).toBe("caching_sha2_password");
    expect(parsed.connectAttrs).toEqual({ _client_name: "mysql2", _pid: "42" });
  });

  test("parses the one-byte-length auth-response encoding", () => {
    const caps = CLIENT.PROTOCOL_41 | CLIENT.SECURE_CONNECTION;
    const auth = Buffer.from("hashed", "utf8");
    const raw = buildHandshakeResponse41(1, {
      capabilities: caps,
      charset: 45,
      user: "bob",
      authResponse: auth,
    });
    const parsed = parseClientHandshake(new PacketReader().push(raw)[0].payload);
    if (parsed.kind !== "response") throw new Error("expected a response");
    expect(parsed.user).toBe("bob");
    expect(parsed.authResponse.equals(auth)).toBe(true);
    expect(parsed.database).toBeNull();
    expect(parsed.authPluginName).toBeNull();
  });

  test("parses the NUL-terminated auth-response encoding", () => {
    const caps = CLIENT.PROTOCOL_41;
    const raw = buildHandshakeResponse41(1, {
      capabilities: caps,
      charset: 45,
      user: "carol",
      authResponse: Buffer.from("plain", "utf8"),
    });
    const parsed = parseClientHandshake(new PacketReader().push(raw)[0].payload);
    if (parsed.kind !== "response") throw new Error("expected a response");
    expect(parsed.user).toBe("carol");
    expect(parsed.authResponse.toString()).toBe("plain");
  });

  test("recognises an SSLRequest so the proxy can fail it clearly", () => {
    // TLS is not supported through the proxy: a 32-byte SSLRequest must never be parsed as
    // credentials (the bytes after it are a TLS ClientHello, not a MySQL packet).
    const payload = Buffer.alloc(32, 0);
    payload.writeUInt32LE(CLIENT.PROTOCOL_41 | CLIENT.SSL, 0);
    payload.writeUInt32LE(0x0100_0000, 4);
    payload[8] = 255;
    const parsed = parseClientHandshake(payload);
    expect(parsed).toEqual({ kind: "ssl-request", capabilities: CLIENT.PROTOCOL_41 | CLIENT.SSL });
  });

  test("builds the upstream response for the same user and database with an empty auth response", () => {
    const clientCaps =
      CLIENT.PROTOCOL_41 |
      CLIENT.SECURE_CONNECTION |
      CLIENT.PLUGIN_AUTH |
      CLIENT.CONNECT_WITH_DB |
      CLIENT.CONNECT_ATTRS |
      CLIENT.LOCAL_FILES;
    const caps = upstreamCapabilities(clientCaps, greetingCapabilities(0xdfff_ffff));
    const raw = buildHandshakeResponse41(1, {
      capabilities: caps,
      charset: 255,
      user: "root",
      database: "trial",
      authPluginName: "caching_sha2_password",
    });
    const parsed = parseClientHandshake(new PacketReader().push(raw)[0].payload);
    if (parsed.kind !== "response") throw new Error("expected a response");
    expect(parsed.capabilities).toBe(caps);
    expect(parsed.capabilities & CLIENT.LOCAL_FILES).toBe(0);
    expect(parsed.user).toBe("root");
    expect(parsed.database).toBe("trial");
    expect(parsed.authResponse.length).toBe(0);
    expect(parsed.authPluginName).toBe("caching_sha2_password");
    expect(parsed.maxPacketSize).toBe(0x0100_0000);
  });

  test("a truncated response is rejected", () => {
    expect(() => parseClientHandshake(Buffer.from([0x00, 0x00]))).toThrow();
    expect(() => parseClientHandshake(Buffer.from([CLIENT.PROTOCOL_41 & 0xff, 0]))).toThrow();
  });
});

describe("upstream login state machine", () => {
  test("OK ends the login", () => {
    const result = stepUpstreamLogin(startUpstreamLogin(), packet(2, parseOkPacketPayload(buildOk(2))));
    expect(result.state.phase).toBe("succeeded");
    expect(result.reply).toBeNull();
    if (result.state.phase !== "succeeded") throw new Error("expected success");
    expect(result.state.ok.status).toBe(0x0002);
  });

  test("ERR fails the login with the server's own error", () => {
    const err = new PacketReader().push(buildErr(2, 1045, "28000", "Access denied for user 'root'"))[0];
    const result = stepUpstreamLogin(startUpstreamLogin(), err);
    expect(result.state.phase).toBe("failed");
    if (result.state.phase !== "failed") throw new Error("expected failure");
    expect(result.state.error).toEqual({ errno: 1045, sqlState: "28000", message: "Access denied for user 'root'" });
  });

  test("an AuthSwitchRequest is answered with empty auth data at the next sequence", () => {
    const payload = Buffer.concat([
      Buffer.from([0xfe]),
      Buffer.from("caching_sha2_password\0", "latin1"),
      Buffer.alloc(20, 0x5a),
    ]);
    const switchRequest = packet(3, payload);
    expect(parseAuthSwitchRequest(switchRequest.payload)).toEqual({
      pluginName: "caching_sha2_password",
      authData: Buffer.alloc(20, 0x5a),
    });
    const result = stepUpstreamLogin(startUpstreamLogin(), switchRequest);
    expect(result.state.phase).toBe("authenticating");
    const reply = new PacketReader().push(result.reply!)[0];
    expect(reply.seq).toBe(4);
    expect(reply.payload.length).toBe(0);
  });

  test("fast-auth success keeps reading, then OK ends the login", () => {
    let result = stepUpstreamLogin(startUpstreamLogin(), packet(2, Buffer.from([0x01, 0x03])));
    expect(result.reply).toBeNull();
    expect(result.state.phase).toBe("authenticating");
    result = stepUpstreamLogin(result.state, packet(3, parseOkPacketPayload(buildOk(3))));
    expect(result.state.phase).toBe("succeeded");
  });

  test("full auth over a Unix socket sends the password and a NUL (just NUL when empty)", () => {
    const empty = stepUpstreamLogin(startUpstreamLogin(), packet(2, Buffer.from([0x01, 0x04])));
    const emptyReply = new PacketReader().push(empty.reply!)[0];
    expect(emptyReply.payload.equals(Buffer.from([0x00]))).toBe(true);
    expect(emptyReply.seq).toBe(3);

    const withPassword = stepUpstreamLogin(startUpstreamLogin("secret"), packet(2, Buffer.from([0x01, 0x04])));
    expect(new PacketReader().push(withPassword.reply!)[0].payload.toString()).toBe("secret\0");
  });

  test("sequence ids wrap at 255", () => {
    const result = stepUpstreamLogin(startUpstreamLogin(), packet(255, Buffer.from([0x01, 0x04])));
    expect(new PacketReader().push(result.reply!)[0].seq).toBe(0);
  });

  test("an unexpected packet and a finished login both fail loudly", () => {
    expect(() => stepUpstreamLogin(startUpstreamLogin(), packet(2, Buffer.from([0x02])))).toThrow();
    const success = stepUpstreamLogin(startUpstreamLogin(), packet(2, parseOkPacketPayload(buildOk(2))));
    expect(() => stepUpstreamLogin(success.state, packet(3, Buffer.from([0x00])))).toThrow();
  });
});

describe("client auth verification", () => {
  const nonce = Buffer.from("0123456789abcdefghij", "latin1");
  const password = "s3cret-pass";

  const sha = (algorithm: "sha1" | "sha256", ...parts: Buffer[]): Buffer => {
    const hash = createHash(algorithm);
    for (const part of parts) hash.update(part);
    return hash.digest();
  };
  const xor = (a: Buffer, b: Buffer): Buffer => Buffer.from(a.map((byte, index) => byte ^ b[index]!));
  const cachingSha2 = (pw: string): Buffer => {
    const one = sha("sha256", Buffer.from(pw));
    const two = sha("sha256", one);
    return xor(one, sha("sha256", two, nonce));
  };
  const native = (pw: string): Buffer => {
    const one = sha("sha1", Buffer.from(pw));
    const two = sha("sha1", one);
    return xor(one, sha("sha1", nonce, two));
  };

  test("accepts the caching_sha2_password fast-auth token and names its mechanism", () => {
    // Catches: checking the password only on the upstream leg, so any local client that knows the
    // URL's user is admitted without the secret. The mechanism decides the reply: a sha2 login gets
    // the fast-auth success packet before its OK, a native one the OK alone.
    expect(
      verifyClientAuth({
        password,
        nonce,
        plugin: "caching_sha2_password",
        response: cachingSha2(password),
      }),
    ).toBe("caching_sha2_password");
  });

  test("accepts the mysql_native_password token and a native fallback", () => {
    expect(
      verifyClientAuth({ password, nonce, plugin: "mysql_native_password", response: native(password) }),
    ).toBe("mysql_native_password");
    // An old client without PLUGIN_AUTH sends the native token though the greeting offered sha2.
    expect(verifyClientAuth({ password, nonce, plugin: null, response: native(password) })).toBe(
      "mysql_native_password",
    );
    // A client that names sha2 but falls back to the native token is answered with the OK alone.
    expect(
      verifyClientAuth({ password, nonce, plugin: "caching_sha2_password", response: native(password) }),
    ).toBe("mysql_native_password");
  });

  test("refuses a wrong password, a wrong nonce, an empty response and a plaintext password", () => {
    expect(
      verifyClientAuth({ password, nonce, plugin: "caching_sha2_password", response: cachingSha2("other") }),
    ).toBeNull();
    expect(
      verifyClientAuth({
        password,
        nonce,
        plugin: "caching_sha2_password",
        response: XOR_OF_SHA2_WITH_OTHER_NONCE,
      }),
    ).toBeNull();
    expect(
      verifyClientAuth({ password, nonce, plugin: "mysql_clear_password", response: Buffer.from(password) }),
    ).toBeNull();
    expect(
      verifyClientAuth({ password, nonce, plugin: "caching_sha2_password", response: Buffer.alloc(0) }),
    ).toBeNull();
  });
});

/** A sha2 token computed against a different nonce, for the wrong-nonce check. */
const XOR_OF_SHA2_WITH_OTHER_NONCE = (() => {
  const nonce = Buffer.from("xxxxxxxxxxxxxxxxxxxx", "latin1");
  const one = createHash("sha256").update("s3cret-pass").digest();
  const two = createHash("sha256").update(one).digest();
  const three = createHash("sha256").update(two).update(nonce).digest();
  return Buffer.from(one.map((byte, index) => byte ^ three[index]!));
})();

function parseOkPacketPayload(packetBytes: Buffer): Buffer {
  const parsed = new PacketReader().push(packetBytes)[0];
  parseOk(parsed.payload);
  return parsed.payload;
}
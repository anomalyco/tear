import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import {
  CLIENT,
  COM,
  PacketReader,
  buildErr,
  buildOk,
  encodePacket,
  parseErr,
  type Packet,
} from "../../src/db/mysql/protocol.ts";
import { DbGates } from "../../src/db/gates.ts";
import { MysqlProxyListener, RelayConnection } from "../../src/db/mysql/proxy.ts";
import type { ScopedLockProbe } from "../../src/db/mysql/probe.ts";
import { buildHandshakeResponse41, parseAuthSwitchRequest, parseGreeting } from "../../src/db/mysql/handshake.ts";
import {
  FakeUpstream,
  Wire,
  openWire,
  readResponse,
  authToken,
  nativeToken,
  statementExecute,
  until,
  type FakeUpstreamOptions,
  type WireTarget,
} from "./wire.ts";
import { fixture } from "./helpers.ts";

/*
 * The relay against a scripted upstream: no mysqld and no TEAR_MYSQLD, so this file runs in plain
 * `bun test`. Each scripted reply is a real server's captured bytes (test/fixtures/mysql) or a
 * packet the protocol helpers build; the client side speaks packets so it can send the commands
 * mysql2 has no API for.
 *
 * Every test names the planted relay bug it catches.
 */

/** The secret every scripted relay checks: the proxy terminates auth, so a client must know it. */
const PASSWORD = "relay-secret";

const query = (sql: string): Buffer => Buffer.concat([Buffer.from([COM.QUERY]), Buffer.from(sql, "utf8")]);
const prepare = (sql: string): Buffer =>
  Buffer.concat([Buffer.from([COM.STMT_PREPARE]), Buffer.from(sql, "utf8")]);
const ping = (): Buffer => Buffer.from([COM.PING]);

/** A probe that sees no waits: the gated relay tests only need the gates' ordering. */
function silentProbe(): ScopedLockProbe {
  return {
    track: async () => {},
    untrack: () => {},
    snapshot: async () => ({ waiting: new Set<string>(), edges: [] }),
    interrupt: async () => {},
    close: () => {},
  };
}

interface Relay {
  readonly upstream: FakeUpstream;
  readonly listener: MysqlProxyListener;
  readonly target: WireTarget;
  /** Present when the relay is gated, as the app's listener is (KILL rewriting needs the registry). */
  readonly gates: DbGates | null;
  close(): Promise<void>;
}

async function startRelay(options: FakeUpstreamOptions & { readonly gated?: boolean }): Promise<Relay> {
  const upstream = await FakeUpstream.start(options);
  const gated = options.gated === true;
  const listener = new MysqlProxyListener({ socketPath: () => upstream.socketPath, password: () => PASSWORD, gated });
  const port = await listener.listen();
  const gates = gated ? new DbGates({}) : null;
  if (gates !== null) listener.beginTrial({ gates, probe: silentProbe() });
  return {
    upstream,
    listener,
    target: { host: "127.0.0.1", port },
    gates,
    async close() {
      await listener.close();
      gates?.teardown();
      await upstream.close();
    },
  };
}

const bytesOf = (packets: readonly Packet[]): Buffer => Buffer.concat(packets.map((packet) => packet.raw));

describe("the relay against a scripted upstream", () => {
  test("greets from upstream, logs in, and relays a query's result byte for byte", async () => {
    // Catches: not attaching the upstream listener after the handshake (a query gets no reply) and
    // forwarding DEPRECATE_EOF so the server's framing no longer matches what the proxy tracks.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(fixture("select"));
      },
    });
    try {
      const { wire, greeting, ok } = await openWire(relay.target, "app", "app", PASSWORD);
      expect(greeting.serverVersion).toBe("8.4.13-tear-fake");
      expect(ok.payload[0]).toBe(0x00);

      const session = relay.upstream.sessions[0]!;
      expect(session.handshake.readUInt32LE(0) & CLIENT.DEPRECATE_EOF).toBe(0);
      expect(session.handshake.readUInt32LE(0) & CLIENT.SSL).toBe(0);

      const sql = "SELECT 1 AS a, 'héllo' AS b, NULL AS c";
      wire.command(query(sql));
      const { summary, packets } = await readResponse(wire, query(sql));
      expect(summary).toMatchObject({ kind: "eof", columns: 3, rows: 1, resultSets: 1 });
      expect(bytesOf(packets).equals(fixture("select"))).toBe(true);
      expect(session.commands).toHaveLength(1);
      expect(session.commands[0]!.subarray(1).toString("utf8")).toBe(sql);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a caching_sha2_password login is answered with fast-auth success before the OK", async () => {
    // Catches: answering OK at once. libmysqlclient-based clients (the mysql CLI, mysqlclient, PDO)
    // read sequence 2 inside caching_sha2_password's plugin and reject anything but [0x01, 0x03],
    // then expect the OK at sequence 3. mysql2 tolerates an immediate OK, so only raw bytes show it.
    const relay = await startRelay({ handle: () => {} });
    try {
      const wire = await Wire.connect(relay.target);
      const greeting = parseGreeting((await wire.next()).payload);
      wire.send(
        buildHandshakeResponse41(1, {
          capabilities: greeting.capabilities,
          charset: greeting.charset,
          user: "app",
          database: "app",
          authPluginName: "caching_sha2_password",
          authResponse: authToken(PASSWORD, greeting.nonce),
        }),
      );
      const fastAuth = await wire.next();
      expect(fastAuth.seq).toBe(2);
      expect([...fastAuth.payload]).toEqual([0x01, 0x03]);
      const ok = await wire.next();
      expect(ok.seq).toBe(3);
      expect(ok.payload[0]).toBe(0x00);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a mysql_native_password login is answered with one OK at sequence 2", async () => {
    // Catches: sending the fast-auth success packet to a native login (a native client would read
    // it as the OK and take its whole reply as garbage).
    const relay = await startRelay({ handle: () => {} });
    try {
      const wire = await Wire.connect(relay.target);
      const greeting = parseGreeting((await wire.next()).payload);
      wire.send(
        buildHandshakeResponse41(1, {
          capabilities: greeting.capabilities,
          charset: greeting.charset,
          user: "app",
          database: "app",
          authPluginName: "mysql_native_password",
          authResponse: nativeToken(PASSWORD, greeting.nonce),
        }),
      );
      const ok = await wire.next();
      expect(ok.seq).toBe(2);
      expect(ok.payload[0]).toBe(0x00);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a client naming another plugin is switched to caching_sha2_password and verified", async () => {
    // Catches: refusing a sha256_password or mysql_clear_password client with 1045 instead of asking
    // it to switch, and answering the switched login with the wrong packets or sequence ids.
    const relay = await startRelay({ handle: () => {} });
    try {
      const wire = await Wire.connect(relay.target);
      const greeting = parseGreeting((await wire.next()).payload);
      wire.send(
        buildHandshakeResponse41(1, {
          capabilities: greeting.capabilities,
          charset: greeting.charset,
          user: "app",
          database: "app",
          authPluginName: "sha256_password",
          authResponse: Buffer.alloc(0),
        }),
      );
      const switchRequest = await wire.next();
      expect(switchRequest.seq).toBe(2);
      expect(switchRequest.payload[0]).toBe(0xfe);
      const { pluginName, authData } = parseAuthSwitchRequest(switchRequest.payload);
      expect(pluginName).toBe("caching_sha2_password");
      expect(authData.length).toBeGreaterThanOrEqual(20);

      wire.send(encodePacket(3, authToken(PASSWORD, authData)));
      const fastAuth = await wire.next();
      expect(fastAuth.seq).toBe(4);
      expect([...fastAuth.payload]).toEqual([0x01, 0x03]);
      const ok = await wire.next();
      expect(ok.seq).toBe(5);
      expect(ok.payload[0]).toBe(0x00);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("an empty switched response is refused rather than accepted", async () => {
    // Catches: treating a switch reply with no token as a valid empty password. The host always has
    // a secret, so an empty response (from a client sending no password) must be refused.
    const relay = await startRelay({ handle: () => {} });
    try {
      const wire = await Wire.connect(relay.target);
      const greeting = parseGreeting((await wire.next()).payload);
      wire.send(
        buildHandshakeResponse41(1, {
          capabilities: greeting.capabilities,
          charset: greeting.charset,
          user: "app",
          database: "app",
          authPluginName: "mysql_clear_password",
          authResponse: Buffer.from(PASSWORD + "\0", "utf8"),
        }),
      );
      const switchRequest = await wire.next();
      expect(switchRequest.payload[0]).toBe(0xfe);
      wire.send(encodePacket(3, Buffer.alloc(0)));
      const refused = await wire.next();
      expect(parseErr(refused.payload)).toMatchObject({ errno: 1045, sqlState: "28000" });
      await wire.closed();
    } finally {
      await relay.close();
    }
  });

  test("a prepared execute is relayed, including the statement id", async () => {
    // Catches: STMT_EXECUTE classified as noreply (the client would wait forever) and a statement
    // id dropped from the relayed command.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.STMT_PREPARE) session.wire.send(fixture("prepare"));
        else if (command[0] === COM.STMT_EXECUTE) session.wire.send(fixture("binary-rows"));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const command = prepare("SELECT id, v, big FROM bint ORDER BY id");
      wire.command(command);
      const prepared = await readResponse(wire, command);
      expect(prepared.summary).toMatchObject({ kind: "prepared", statementId: 1 });
      wire.command(statementExecute(1));
      const executed = await readResponse(wire, statementExecute(1));
      expect(executed.summary).toMatchObject({ kind: "eof", columns: 3, rows: 2 });
      expect(bytesOf(executed.packets).equals(fixture("binary-rows"))).toBe(true);

      const session = relay.upstream.sessions[0]!;
      expect(session.commands).toHaveLength(2);
      expect(session.commands[1]!.readUInt32LE(1)).toBe(1);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a multi-statement result set is not complete until its last set", async () => {
    // Catches: completing a response after the first result set, which pumps the next command
    // upstream while the server is still answering this one.
    const relay = await startRelay({
      handle: async (session, command) => {
        if (command[0] !== COM.QUERY) {
          session.wire.send(buildOk(1));
          return;
        }
        if (command.subarray(1).toString("utf8") !== "SELECT 1 AS a; SELECT 2 AS b") {
          session.wire.send(buildOk(1));
          return;
        }
        const packets = new PacketReader().push(fixture("multi-results"));
        const middle = Math.ceil(packets.length / 2);
        session.wire.send(Buffer.concat(packets.slice(0, middle).map((packet) => packet.raw)));
        let overlapped = false;
        try {
          await until(() => session.commands.length >= 2, 40);
          overlapped = true;
        } catch {
          overlapped = false;
        }
        if (overlapped) testOverlap.push(true);
        session.wire.send(Buffer.concat(packets.slice(middle).map((packet) => packet.raw)));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const sql = "SELECT 1 AS a; SELECT 2 AS b";
      wire.command(query(sql));
      wire.command(query("PING"));
      const { summary, packets } = await readResponse(wire, query(sql));
      expect(summary).toMatchObject({ kind: "eof", resultSets: 2 });
      expect(bytesOf(packets).equals(fixture("multi-results"))).toBe(true);
      const second = await readResponse(wire, query("PING"));
      expect(second.summary.kind).toBe("ok");
      expect(testOverlap).toHaveLength(0);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("an error in the middle of a result set ends it and the connection keeps working", async () => {
    // Catches: waiting for a terminator after the ERR, and dropping the ERR's packets.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY && command.subarray(1).toString("utf8") === "CALL p_err()") {
          session.wire.send(fixture("call-err"));
        } else if (command[0] === COM.PING) {
          session.wire.send(buildOk(1));
        }
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const command = query("CALL p_err()");
      wire.command(command);
      const { summary, packets } = await readResponse(wire, command);
      expect(summary).toEqual({ kind: "err", errno: 1644, sqlState: "45000", message: "boom" });
      expect(bytesOf(packets).equals(fixture("call-err"))).toBe(true);

      wire.command(ping());
      expect((await readResponse(wire, ping())).summary.kind).toBe("ok");
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a refused command is answered locally and the connection keeps working", async () => {
    // Catches: forwarding COM_CHANGE_USER (the upstream would see it) or closing the connection
    // after the refusal.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.PING) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const changeUser = Buffer.concat([Buffer.from([COM.CHANGE_USER]), Buffer.from("other\0", "utf8")]);
      wire.command(changeUser);
      const refused = await wire.next();
      expect(parseErr(refused.payload)).toMatchObject({ errno: 1047, sqlState: "08S01" });
      expect(refused.seq).toBe(1);
      expect(relay.upstream.sessions[0]!.commands.some((command) => command[0] === COM.CHANGE_USER)).toBe(false);

      wire.command(ping());
      expect((await readResponse(wire, ping())).summary.kind).toBe("ok");
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a KILL of an unknown synthetic id is answered locally with 1094", async () => {
    // Catches: forwarding a KILL for a synthetic id upstream, where an id of that number could name
    // a real session; and offsetting the greeting id without answering a miss locally.
    const relay = await startRelay({
      gated: true,
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
        else if (command[0] === COM.PING) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire, greeting } = await openWire(relay.target, "app", "app", PASSWORD);
      relay.gates!.begin(undefined);
      expect(greeting.connectionId).toBeGreaterThanOrEqual(1_000_000);
      const kill = "/* closed */ KILL QUERY " + String(greeting.connectionId + 100);
      wire.command(query(kill));
      const refused = await wire.next();
      expect(parseErr(refused.payload)).toMatchObject({ errno: 1094, sqlState: "HY000" });
      expect(refused.payload.subarray(9).toString()).toBe("Unknown thread id: " + String(greeting.connectionId + 100));
      expect(relay.upstream.sessions[0]!.commands.some((command) => command[0] === COM.QUERY)).toBe(false);

      wire.command(ping());
      expect((await readResponse(wire, ping())).summary.kind).toBe("ok");
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a KILL of a live synthetic id is rewritten to that session's real id", async () => {
    // Catches: sending the synthetic id upstream (mysqld would answer 1094 and the blocked
    // statement would stay blocked) and losing a leading comment before the keyword.
    const relay = await startRelay({
      gated: true,
      firstId: 42,
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const victim = await openWire(relay.target, "app", "app", PASSWORD);
      const killer = await openWire(relay.target, "app", "app", PASSWORD);
      relay.gates!.begin(undefined);
      expect(victim.greeting.connectionId).toBe(1_000_001);
      expect(killer.greeting.connectionId).toBe(1_000_002);

      const kill = "/* trace */ KILL QUERY " + String(victim.greeting.connectionId);
      killer.wire.command(query(kill));
      expect((await readResponse(killer.wire, query(kill))).summary.kind).toBe("ok");
      const forwarded = relay.upstream.sessions[1]!.commands.map((command) => command.subarray(1).toString());
      expect(forwarded).toEqual(["KILL QUERY 42"]);
      victim.wire.destroy();
      killer.wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a KILL of a small real thread id is forwarded unchanged", async () => {
    // Catches: treating every KILL as synthetic and answering a real id locally.
    const relay = await startRelay({
      gated: true,
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      relay.gates!.begin(undefined);
      wire.command(query("KILL QUERY 7"));
      expect((await readResponse(wire, query("KILL QUERY 7"))).summary.kind).toBe("ok");
      expect(relay.upstream.sessions[0]!.commands.map((command) => command.subarray(1).toString())).toEqual([
        "KILL QUERY 7",
      ]);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a KILL of a closed synthetic connection stays local", async () => {
    // Catches: a registry that still resolves a destroyed connection, or a miss forwarded upstream.
    const relay = await startRelay({
      gated: true,
      firstId: 42,
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const first = await openWire(relay.target, "app", "app", PASSWORD);
      const closedId = first.greeting.connectionId;
      first.wire.destroy();
      await relay.upstream.sessions[0]!.wire.closed();

      const second = await openWire(relay.target, "app", "app", PASSWORD);
      relay.gates!.begin(undefined);
      second.wire.command(query("KILL QUERY " + String(closedId)));
      const refused = await second.wire.next();
      expect(parseErr(refused.payload).errno).toBe(1094);
      expect(
        relay.upstream.sessions[1]!.commands.some((command) => command[0] === COM.QUERY),
      ).toBe(false);
      second.wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("an ungated admin connection leaves the listener when it closes", async () => {
    // Catches: registering only gated connections, so an admin listener's live map (and its
    // sockets and buffers) grows for the life of the host process without bound.
    const relay = await startRelay({ handle: () => {} });
    try {
      const { wire, greeting } = await openWire(relay.target, "app", "app", PASSWORD);
      expect(relay.listener.lookup(greeting.connectionId)).toBeDefined();
      wire.destroy();
      await until(() => relay.listener.lookup(greeting.connectionId) === undefined);
    } finally {
      await relay.close();
    }
  });

  test("an admin connection's KILL is forwarded unchanged, never rewritten", async () => {
    // Catches: rewriting a KILL from the ungated listener against its own synthetic numbering,
    // which would redirect an administrator's KILL to some other real session.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const kill = query("KILL QUERY 1000001");
      wire.command(kill);
      expect((await readResponse(wire, kill)).summary.kind).toBe("ok");
      expect(relay.upstream.sessions[0]!.commands.map((command) => command.subarray(1).toString())).toEqual([
        "KILL QUERY 1000001",
      ]);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a SET of a lock timeout is re-asserted before the command is done", async () => {
    // Catches: no re-assertion (the app's one-second timeout would stay armed), and matching only a
    // short prefix: this SET names the variable far past 160 characters.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const sql = "SET @pad = '" + "x".repeat(200) + "', SESSION innodb_lock_wait_timeout = 1";
      wire.command(query(sql));
      expect((await readResponse(wire, query(sql))).summary.kind).toBe("ok");
      const session = relay.upstream.sessions[0]!;
      await until(() => session.commands.length >= 2);
      const reassert = session.commands[1]!.subarray(1).toString();
      expect(reassert).toBe(
        "SET SESSION innodb_lock_wait_timeout = 1073741824, SESSION lock_wait_timeout = 31536000",
      );
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a GLOBAL lock-timeout SET re-asserts the global maximum too", async () => {
    // Catches: resetting only the session variables after the app set a global one, which leaks a
    // short timer into every later connection and trial on the same server.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const sql = "SET GLOBAL lock_wait_timeout = 5";
      wire.command(query(sql));
      expect((await readResponse(wire, query(sql))).summary.kind).toBe("ok");
      const session = relay.upstream.sessions[0]!;
      await until(() => session.commands.length >= 2);
      const reassert = session.commands[1]!.subarray(1).toString();
      expect(reassert).toContain("SESSION innodb_lock_wait_timeout = 1073741824");
      expect(reassert).toContain("GLOBAL innodb_lock_wait_timeout = 1073741824");
      expect(reassert).toContain("GLOBAL lock_wait_timeout = 31536000");
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a := assignment of a lock timeout is re-asserted", async () => {
    // Catches: matching only `=`. The tokenizer emits `:=` as two punctuation tokens, so the
    // assignment was skipped and the app's one-second timer stayed armed.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const sql = "SET SESSION innodb_lock_wait_timeout := 1";
      wire.command(query(sql));
      expect((await readResponse(wire, query(sql))).summary.kind).toBe("ok");
      const session = relay.upstream.sessions[0]!;
      await until(() => session.commands.length >= 2);
      const reassert = session.commands[1]!.subarray(1).toString();
      expect(reassert).toBe(
        "SET SESSION innodb_lock_wait_timeout = 1073741824, SESSION lock_wait_timeout = 31536000",
      );
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("PERSIST and PERSIST_ONLY lock-timeout SETs re-assert the global maximum too", async () => {
    // Catches: treating PERSIST/PERSIST_ONLY like a session SET. They modify the global variable,
    // so the low timer leaks into every later connection and trial on the warm server.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      for (const sql of [
        "SET PERSIST innodb_lock_wait_timeout = 5",
        "SET @@persist.lock_wait_timeout = 5",
        "SET PERSIST_ONLY innodb_lock_wait_timeout = 5",
        "SET @@persist_only.lock_wait_timeout = 5",
      ]) {
        wire.command(query(sql));
        expect((await readResponse(wire, query(sql))).summary.kind).toBe("ok");
      }
      const session = relay.upstream.sessions[0]!;
      await until(() => session.commands.length >= 8);
      for (const reassert of session.commands.filter((command, index) => index % 2 === 1)) {
        const text = reassert.subarray(1).toString();
        expect(text).toContain("GLOBAL innodb_lock_wait_timeout = 1073741824");
        expect(text).toContain("GLOBAL lock_wait_timeout = 31536000");
      }
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a GLOBAL in another statement of a multi-statement query does not scope a session SET", async () => {
    // Catches: computing the scope once for the whole query. Re-asserting GLOBAL then fails on a
    // user without SYSTEM_VARIABLES_ADMIN, and the unrelated SET's session timer goes unreset.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const sql = "SET GLOBAL sql_mode = ''; SET SESSION lock_wait_timeout = 5";
      wire.command(query(sql));
      expect((await readResponse(wire, query(sql))).summary.kind).toBe("ok");
      const session = relay.upstream.sessions[0]!;
      await until(() => session.commands.length >= 2);
      const reassert = session.commands[1]!.subarray(1).toString();
      expect(reassert).toContain("SESSION lock_wait_timeout = 31536000");
      expect(reassert).not.toContain("GLOBAL");
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a bare SET and @@session assignment count, a user variable does not", async () => {
    // Catches: matching `SET` without looking at the assignment (a user variable is not the
    // server's session variable) and missing the bare and @@ forms.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const session = relay.upstream.sessions[0]!;
      for (const sql of ["SET lock_wait_timeout = 5", "SET @@session.innodb_lock_wait_timeout = 5"]) {
        wire.command(query(sql));
        expect((await readResponse(wire, query(sql))).summary.kind).toBe("ok");
      }
      // Each assignment and its re-assertion: four commands.
      await until(() => session.commands.length >= 4);
      wire.command(query("SET @lock_wait_timeout = 5"));
      expect((await readResponse(wire, query("SET @lock_wait_timeout = 5"))).summary.kind).toBe("ok");
      await new Promise((resolve) => setTimeout(resolve, 30));
      // The user variable is the fifth command, with no re-assertion behind it.
      expect(session.commands).toHaveLength(5);
      expect(session.commands[4]!.subarray(1).toString()).toBe("SET @lock_wait_timeout = 5");
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("an UPDATE whose string names a lock timeout is not re-asserted", async () => {
    // Catches: a regex over the whole statement, where `UPDATE ... SET name = 'lock_wait_timeout'`
    // matches and the injected SET resets ROW_COUNT() before the app reads it.
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] === COM.QUERY) session.wire.send(buildOk(1, { affectedRows: 1 }));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      const sql = "UPDATE items SET name = 'innodb_lock_wait_timeout' WHERE id = 1";
      wire.command(query(sql));
      expect((await readResponse(wire, query(sql))).summary).toMatchObject({ kind: "ok", affectedRows: 1 });
      await new Promise((resolve) => setTimeout(resolve, 30));
      expect(relay.upstream.sessions[0]!.commands).toHaveLength(1);
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a multi-statement query re-asserts even when a later statement fails", async () => {
    // Catches: skipping the re-assertion when the response ends in an error, although the first
    // statement already lowered the timer.
    const sql = "SET SESSION innodb_lock_wait_timeout = 1; SELECT * FROM missing";
    const relay = await startRelay({
      handle: (session, command) => {
        if (command[0] !== COM.QUERY) return;
        if (command.subarray(1).toString() === sql) {
          session.wire.send(buildOk(1, { status: 0x0008 | 0x0002 }));
          session.wire.send(buildErr(2, 1146, "42S02", "Table 'app.missing' doesn't exist"));
          return;
        }
        session.wire.send(buildOk(1));
      },
    });
    try {
      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      wire.command(query(sql));
      expect((await readResponse(wire, query(sql))).summary).toMatchObject({ kind: "err", errno: 1146 });
      const session = relay.upstream.sessions[0]!;
      await until(() => session.commands.length >= 2);
      expect(session.commands[1]!.subarray(1).toString()).toContain("SESSION innodb_lock_wait_timeout = 1073741824");
      wire.destroy();
    } finally {
      await relay.close();
    }
  });

  test("a client that does not know the password is refused before any upstream login", async () => {
    // Catches: trusting the client's user alone, so anything that can reach the proxy's port reads
    // the trial's data with the URL's username and no secret.
    const relay = await startRelay({ handle: () => {} });
    try {
      const wire = await Wire.connect(relay.target);
      const greeting = parseGreeting((await wire.next()).payload);
      wire.send(
        buildHandshakeResponse41(1, {
          capabilities: greeting.capabilities,
          charset: greeting.charset,
          user: "app",
          database: "app",
          authPluginName: greeting.authPluginName,
          authResponse: authToken("wrong password", greeting.nonce),
        }),
      );
      const refused = await wire.next();
      expect(parseErr(refused.payload)).toMatchObject({ errno: 1045, sqlState: "28000" });
      await wire.closed();
      // The proxy greets from upstream before it checks the client, but never logs in as it.
      expect(relay.upstream.sessions[0]?.handshake.length ?? 0).toBe(0);
    } finally {
      await relay.close();
    }
  });

  test("an SSLRequest is refused with access denied", async () => {
    // Catches: answering an SSLRequest with an OK, or waiting for a TLS handshake the proxy can
    // never finish.
    const relay = await startRelay({ handle: () => {} });
    try {
      const wire = await Wire.connect(relay.target);
      const greeting = new PacketReader().push((await wire.next()).raw)[0]!;
      const sslRequest = Buffer.alloc(32);
      sslRequest.writeUInt32LE(0x0000_0800 | 0x0000_0200, 0);
      wire.send(encodePacket(1, sslRequest));
      const refused = await wire.next();
      expect(parseErr(refused.payload)).toMatchObject({ errno: 1045, sqlState: "08004" });
      await wire.closed();
      expect(greeting.payload[0]).toBe(0x0a);
    } finally {
      await relay.close();
    }
  });

  test("a connection closed while the probe tracks it stays closed", async () => {
    // Catches: open() resuming after `probe.track` on a connection that already closed. It would
    // write an OK to the dead client and set the lifecycle back to `commands`, so a later
    // destroy() runs a second time and untracks the session twice. The probe side (forgetting a
    // session untracked while its track was in flight) is the probe's own fix.
    let release: () => void = () => {};
    const tracked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let trackedId: string | null = null;
    const untracked: string[] = [];
    const probe: ScopedLockProbe = {
      track: (id) => {
        trackedId = id;
        return tracked;
      },
      untrack: (id) => {
        untracked.push(id);
      },
      snapshot: async () => ({ waiting: new Set<string>(), edges: [] }),
      interrupt: async () => {},
      close: () => {},
    };
    const upstream = await FakeUpstream.start({
      firstId: 42,
      handle: () => {},
      afterLogin: (session) => {
        setTimeout(() => session.wire.end(), 20);
      },
    });
    const gates = new DbGates({});
    const client = new FakeClient();
    const connection = new RelayConnection({
      id: 1_000_001,
      client: client as unknown as Socket,
      socketPath: upstream.socketPath,
      password: () => PASSWORD,
      binding: { gates, probe },
      registry: null,
    });
    try {
      const opened = connection.open();
      await until(() => client.written.length === 1);
      const greeting = parseGreeting(new PacketReader().push(client.written[0]!)[0]!.payload);
      client.emit(
        "data",
        buildHandshakeResponse41(1, {
          capabilities: greeting.capabilities,
          charset: greeting.charset,
          user: "app",
          database: "app",
          authPluginName: greeting.authPluginName,
          authResponse: authToken(PASSWORD, greeting.nonce),
        }),
      );
      await until(() => trackedId === "42");
      await until(() => untracked.length === 1);
      release();
      await opened;

      connection.destroy();
      expect(client.written).toHaveLength(1);
      expect(untracked).toEqual(["42"]);
    } finally {
      connection.destroy();
      await upstream.close();
      gates.teardown();
    }
  });

  test("a client that closes at any phase closes its upstream session too", async () => {
    // Catches: a relay that leaves the upstream socket (and so a real mysqld session) open when
    // the client disappears during the handshake or mid-command.
    const relay = await startRelay({
      handle: () => {
        // Never answer: the client is meant to close with this command in flight.
        return new Promise(() => {});
      },
    });
    try {
      const sessions = relay.upstream.sessions;

      const beforeGreeting = await Wire.connect(relay.target);
      await until(() => sessions.length === 1);
      beforeGreeting.destroy();
      await sessions[0]!.wire.closed();

      const beforeResponse = await Wire.connect(relay.target);
      expect((await beforeResponse.next()).seq).toBe(0);
      await until(() => sessions.length === 2);
      beforeResponse.destroy();
      await sessions[1]!.wire.closed();

      const { wire } = await openWire(relay.target, "app", "app", PASSWORD);
      await until(() => sessions.length === 3);
      wire.command(query("SELECT SLEEP(10)"));
      await until(() => sessions[2]!.commands.length === 1);
      wire.destroy();
      await sessions[2]!.wire.closed();

      const quitting = await openWire(relay.target, "app", "app", PASSWORD);
      await until(() => sessions.length === 4);
      quitting.wire.command(Buffer.from([COM.QUIT]));
      await quitting.wire.closed();
      await sessions[3]!.wire.closed();
    } finally {
      await relay.close();
    }
  });
});

/** Overlap flags the multi-result test collects; module scope keeps the handler readable. */
const testOverlap: boolean[] = [];
/** The proxy's own socket, without a kernel: writes are recorded and a close is re-emitted. */
class FakeClient extends EventEmitter {
  readonly written: Buffer[] = [];

  setNoDelay(): void {}

  write(chunk: Buffer): boolean {
    this.written.push(chunk);
    return true;
  }

  destroy(): void {
    this.emit("close");
  }

  end(chunk?: Buffer): void {
    if (chunk !== undefined) this.write(chunk);
    this.emit("close");
  }
}
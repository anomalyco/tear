import { describe, expect, test } from "bun:test";
import {
  COM,
  PacketReader,
  SERVER_STATUS,
  buildErr,
  buildOk,
  encodeLenencInt,
  type Packet,
} from "../../src/db/mysql/protocol.ts";
import {
  ResponseTracker,
  classifyCommand,
  type Command,
  type CommandKind,
  type ResponseSummary,
} from "../../src/db/mysql/response.ts";
import {
  columnDefinition,
  eof,
  fixture,
  okEof,
  packet,
  randomChunks,
  resultSet,
  rng,
  textRow,
} from "./helpers.ts";

const query = (sql = "SELECT 1"): Buffer => Buffer.concat([Buffer.from([COM.QUERY]), Buffer.from(sql, "utf8")]);
const prepared = (sql = "SELECT 1"): Buffer =>
  Buffer.concat([Buffer.from([COM.STMT_PREPARE]), Buffer.from(sql, "utf8")]);
const statement = (command: number, id = 1): Buffer => {
  const payload = Buffer.alloc(5);
  payload[0] = command;
  payload.writeUInt32LE(id, 1);
  return payload;
};

function trackPackets(
  packets: readonly Packet[],
  command: Buffer,
  options?: { readonly deprecateEof?: boolean },
): { summary: ResponseSummary; packets: Packet[] } {
  const tracker = new ResponseTracker(classifyCommand(command), options);
  const seen: Packet[] = [];
  let summary: ResponseSummary | null = null;
  for (const [index, item] of packets.entries()) {
    seen.push(item);
    const result = tracker.push(item);
    if (result !== null) {
      expect(index).toBe(packets.length - 1);
      summary = result;
    }
  }
  expect(summary).not.toBeNull();
  return { summary: summary!, packets: seen };
}

function trackFixture(
  name: string,
  command: Buffer,
  options?: { readonly deprecateEof?: boolean },
): { summary: ResponseSummary; packets: Packet[] } {
  const raw = fixture(name);
  const packets = new PacketReader().push(raw);
  expect(Buffer.concat(packets.map((item) => item.raw)).equals(raw)).toBe(true);
  return trackPackets(packets, command, options);
}

describe("command classification", () => {
  test("maps every command the proxy handles to its kind", () => {
    const cases: ReadonlyArray<readonly [number, CommandKind]> = [
      [COM.QUERY, "gated"],
      [COM.STMT_EXECUTE, "gated"],
      [COM.STMT_FETCH, "gated"],
      [COM.RESET_CONNECTION, "gated"],
      [COM.STMT_PREPARE, "housekeeping"],
      [COM.PING, "housekeeping"],
      [COM.INIT_DB, "housekeeping"],
      [COM.SET_OPTION, "housekeeping"],
      [COM.STATISTICS, "housekeeping"],
      [COM.FIELD_LIST, "housekeeping"],
      [COM.STMT_RESET, "housekeeping"],
      [COM.STMT_CLOSE, "noreply"],
      [COM.STMT_SEND_LONG_DATA, "noreply"],
      [COM.QUIT, "quit"],
      [COM.CHANGE_USER, "refused"],
      [COM.BINLOG_DUMP, "refused"],
      [COM.TABLE_DUMP, "refused"],
      [COM.REGISTER_SLAVE, "refused"],
      [COM.BINLOG_DUMP_GTID, "refused"],
      [COM.CLONE, "refused"],
      [COM.DEBUG, "refused"],
      [0x7f, "refused"],
    ];
    for (const [command, kind] of cases) {
      const payload = Buffer.alloc(5);
      payload[0] = command;
      const classified = classifyCommand(payload);
      expect(classified.kind).toBe(kind);
      expect(classified.command).toBe(command);
    }
  });

  test("carries the SQL text of queries and prepares and the statement id of statement commands", () => {
    expect(classifyCommand(query("SELECT 1")).sql).toBe("SELECT 1");
    expect(classifyCommand(prepared("SELECT ?")).sql).toBe("SELECT ?");
    expect(classifyCommand(statement(COM.STMT_EXECUTE, 42)).statementId).toBe(42);
    expect(classifyCommand(statement(COM.STMT_FETCH, 43)).statementId).toBe(43);
    expect(classifyCommand(statement(COM.STMT_CLOSE, 44)).statementId).toBe(44);
    expect(classifyCommand(statement(COM.STMT_RESET, 45)).statementId).toBe(45);
    expect(classifyCommand(statement(COM.STMT_SEND_LONG_DATA, 46)).statementId).toBe(46);
    expect(classifyCommand(query()).name).toBe("COM_QUERY");
  });

  test("rejects an empty or truncated command", () => {
    expect(() => classifyCommand(Buffer.alloc(0))).toThrow();
    expect(() => classifyCommand(Buffer.from([COM.STMT_EXECUTE, 0x01]))).toThrow();
    expect(() => classifyCommand(Buffer.from([COM.STMT_CLOSE, 0x01, 0x00]))).toThrow();
  });
});

describe("response framing against real mysqld fixtures", () => {
  test("text result set", () => {
    // SELECT 1 AS a, 'héllo' AS b, NULL AS c
    const { summary } = trackFixture("select", query("SELECT 1 AS a, 'héllo' AS b, NULL AS c"));
    expect(summary).toEqual({ kind: "eof", status: 0x0002, warnings: 0, columns: 3, rows: 1, resultSets: 1 });
  });

  test("a row that starts with 0x00 (an empty-string column) is a row, not an OK packet", () => {
    // Planted bug: treating a 0x00 head as an OK/terminator completes the response at the row.
    const { summary, packets } = trackFixture("empty-row", query("SELECT '' AS e, 1 AS n"));
    expect(summary).toMatchObject({ kind: "eof", columns: 2, rows: 1 });
    expect(packets[4].payload[0]).toBe(0x00);
  });

  test("many text rows and NULL values", () => {
    const { summary } = trackFixture("text-rows", query("SELECT id, v FROM texts ORDER BY id"));
    expect(summary).toMatchObject({ kind: "eof", columns: 2, rows: 3 });
  });

  test("a result set with no rows still has the column EOF and the final EOF", () => {
    const { summary } = trackFixture("zero-rows", query("SELECT id FROM bint WHERE 0"));
    expect(summary).toMatchObject({ kind: "eof", columns: 1, rows: 0 });
  });

  test("a binary-protocol result set (rows start with the 0x00 binary-row header)", () => {
    const { summary, packets } = trackFixture("binary-rows", statement(COM.STMT_EXECUTE, 1));
    expect(summary).toMatchObject({ kind: "eof", columns: 3, rows: 2 });
    expect(packets[5].payload[0]).toBe(0x00);
    expect(packets[6].payload[0]).toBe(0x00);
  });

  test("a binary result with a parameter", () => {
    const { summary } = trackFixture("binary-param-result", statement(COM.STMT_EXECUTE, 3));
    expect(summary).toMatchObject({ kind: "eof", columns: 1, rows: 1 });
  });

  test("multiple result sets loop on SERVER_MORE_RESULTS_EXISTS", () => {
    // Planted bug: ignoring MORE_RESULTS completes after the first SELECT and leaves the second
    // result set's packets orphaned. The helper fails because completion is not on the last packet.
    const { summary } = trackFixture("multi-results", query("SELECT 1 AS a; SELECT 2 AS b"));
    expect(summary).toEqual({ kind: "eof", status: 0x0002, warnings: 0, columns: 1, rows: 1, resultSets: 2 });
  });

  test("an OK with SERVER_MORE_RESULTS_EXISTS is followed by another result", () => {
    // Planted bug: only checking MORE_RESULTS on EOF packets completes a multi-statement stream
    // after an INSERT-like result and leaves the next statement's packets orphaned.
    const ok = new PacketReader().push(
      buildOk(1, { status: SERVER_STATUS.MORE_RESULTS_EXISTS | SERVER_STATUS.AUTOCOMMIT }),
    )[0];
    const packets = [
      ok,
      packet(2, encodeLenencInt(1)),
      packet(3, columnDefinition("n")),
      eof(4),
      packet(5, textRow(["1"])),
      eof(6),
    ];
    expect(trackPackets(packets, query("INSERT INTO t VALUES (1); SELECT 1")).summary).toMatchObject({
      kind: "eof",
      resultSets: 2,
      rows: 1,
    });
  });

  test("a CALL with two result sets and a final OK", () => {
    const { summary } = trackFixture("call-two", query("CALL p_two()"));
    expect(summary).toEqual({
      kind: "ok",
      affectedRows: 0,
      insertId: 0,
      status: 0x0002,
      warnings: 0,
      info: "",
      resultSets: 3,
    });
  });

  test("an ERR in the middle of a response after a result set still ends it", () => {
    // Planted bug: only checking for ERR at the head treats the stored procedure's ERR as a row
    // and waits for a terminator that never comes.
    const { summary } = trackFixture("call-err", query("CALL p_err()"));
    expect(summary).toEqual({ kind: "err", errno: 1644, sqlState: "45000", message: "boom" });
  });

  test("an ERR after some rows of one result set ends it as an error", () => {
    // Planted bug: checking for ERR only at the head treats this packet as a row and the response
    // never completes.
    const packets = [
      packet(1, encodeLenencInt(1)),
      packet(2, columnDefinition("n")),
      eof(3),
      packet(4, textRow(["1"])),
      packet(5, buildErr(5, 1317, "HY000", "Query execution was interrupted").subarray(4)),
    ];
    expect(trackPackets(packets, query()).summary).toEqual({
      kind: "err",
      errno: 1317,
      sqlState: "HY000",
      message: "Query execution was interrupted",
    });
  });

  test("an ERR at the head", () => {
    const { summary } = trackFixture("err-head", query("SELECT FROM"));
    expect(summary).toMatchObject({ kind: "err", errno: 1064, sqlState: "42000" });
  });

  test("COM_STMT_PREPARE with column definitions and their EOF", () => {
    const { summary } = trackFixture("prepare", prepared("SELECT id, v, big FROM bint ORDER BY id"));
    expect(summary).toEqual({ kind: "prepared", statementId: 1, parameterCount: 0, columnCount: 3, warnings: 0 });
  });

  test("COM_STMT_PREPARE with parameter definitions, their EOF, then column definitions", () => {
    const { summary } = trackFixture("prepare-params", prepared("SELECT id FROM bint WHERE id = ?"));
    expect(summary).toEqual({ kind: "prepared", statementId: 3, parameterCount: 1, columnCount: 1, warnings: 0 });
  });

  test("COM_FIELD_LIST ends at its EOF and counts the definitions", () => {
    const { summary } = trackFixture(
      "field-list",
      Buffer.concat([Buffer.from([COM.FIELD_LIST]), Buffer.from("bint\0", "utf8")]),
    );
    expect(summary).toMatchObject({ kind: "eof", columns: 3, rows: 0 });
  });

  test("COM_STATISTICS is one text packet", () => {
    const { summary } = trackFixture("statistics", Buffer.from([COM.STATISTICS]));
    expect(summary.kind).toBe("statistics");
    if (summary.kind !== "statistics") throw new Error("expected statistics");
    expect(summary.text.startsWith("Uptime:")).toBe(true);
  });

  test("COM_SET_OPTION answers with an EOF, and PING/INIT_DB with an OK", () => {
    expect(trackFixture("set-option", Buffer.from([COM.SET_OPTION, 0, 0])).summary).toMatchObject({
      kind: "eof",
      status: 0x0002,
    });
    expect(trackFixture("ping", Buffer.from([COM.PING])).summary).toMatchObject({ kind: "ok", status: 0x0002 });
    expect(
      trackFixture("init-db", Buffer.concat([Buffer.from([COM.INIT_DB]), Buffer.from("cap\0")])).summary,
    ).toMatchObject({ kind: "ok" });
  });
});

describe("the 0xFE terminator rule", () => {
  test("a real 16 MiB row whose payload starts with 0xFE is a row, not a terminator", () => {
    // Captured from mysqld: SELECT REPEAT('a', 16777216) produces a 16,777,225-byte row payload
    // starting 0xFE (8-byte length 0x01000000). Planted bug: any 0xFE head ends the result set.
    const prefix = fixture("long-row-prefix");
    expect(prefix[0]).toBe(0xfe);
    expect(Number(prefix.readBigUInt64LE(1))).toBe(16_777_216);
    const row = Buffer.concat([prefix, Buffer.alloc(64, 0x61)]);
    const packets = [packet(1, encodeLenencInt(1)), packet(2, columnDefinition("big")), eof(3), packet(4, row), eof(5)];
    const { summary } = trackPackets(packets, query("SELECT REPEAT('a', 16777216)"));
    expect(summary).toMatchObject({ kind: "eof", columns: 1, rows: 1 });
  });

  test("a 9-byte 0xFE-leading row is still a row", () => {
    const row = Buffer.from([0xfe, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00]);
    const packets = [packet(1, encodeLenencInt(1)), packet(2, columnDefinition("big")), eof(3), packet(4, row), eof(5)];
    expect(trackPackets(packets, query()).summary).toMatchObject({ kind: "eof", rows: 1 });
  });

  test("a short 0xFE packet (under 9 bytes) is a terminator", () => {
    const terminator = packet(4, Buffer.from([0xfe, 0x00, 0x00, 0x02, 0x00, 0x00, 0x00]));
    const packets = [packet(1, encodeLenencInt(1)), packet(2, columnDefinition("n")), packet(3, textRow(["1"])), terminator];
    expect(trackPackets(packets, query()).summary).toMatchObject({ kind: "eof", rows: 1, status: 0x0002 });
  });
});

describe("DEPRECATE_EOF robustness", () => {
  test("a result set without a column EOF and with an OK-0xFE terminator", () => {
    const packets = [packet(1, encodeLenencInt(1)), packet(2, columnDefinition("n")), packet(3, textRow(["1"])), okEof(4)];
    expect(trackPackets(packets, query()).summary).toMatchObject({ kind: "eof", rows: 1, columns: 1, status: 0x0002 });
  });

  test("a zero-row DEPRECATE_EOF result set completes at the OK-0xFE packet", () => {
    const packets = [packet(1, encodeLenencInt(1)), packet(2, columnDefinition("n")), okEof(3)];
    expect(trackPackets(packets, query()).summary).toMatchObject({ kind: "eof", rows: 0, columns: 1 });
  });

  test("a DEPRECATE_EOF prepare omits both definition EOFs", () => {
    const packets = [
      packet(1, prepareOk(5, 1, 1)),
      packet(2, columnDefinition("?")),
      packet(3, columnDefinition("id")),
    ];
    expect(trackPackets(packets, prepared("SELECT id FROM bint WHERE id = ?"), { deprecateEof: true }).summary).toEqual({
      kind: "prepared",
      statementId: 5,
      parameterCount: 1,
      columnCount: 1,
      warnings: 0,
    });
  });

  test("the missing parameter EOF is auto-detected from the first column definition", () => {
    const packets = [
      packet(1, prepareOk(6, 1, 1)),
      packet(2, columnDefinition("?")),
      packet(3, columnDefinition("id")),
    ];
    expect(trackPackets(packets, prepared("SELECT id FROM bint WHERE id = ?")).summary).toMatchObject({
      kind: "prepared",
      statementId: 6,
    });
  });
});

describe("server-side cursors", () => {
  test("a read-only cursor's execute ends at its column EOF, before any rows", () => {
    // Captured from mysqld: COM_STMT_EXECUTE with CURSOR_TYPE_READ_ONLY answers with the column
    // count, the definitions and one EOF carrying SERVER_STATUS_CURSOR_EXISTS. Planted bug: the
    // column EOF only sets sawColumnEof and the tracker waits for a second EOF that never comes.
    const { summary } = trackFixture("cursor-execute", statement(COM.STMT_EXECUTE, 1));
    expect(summary).toEqual({
      kind: "eof",
      status: SERVER_STATUS.AUTOCOMMIT | SERVER_STATUS.CURSOR_EXISTS,
      warnings: 1,
      columns: 2,
      rows: 0,
      resultSets: 1,
    });
  });

  test("a fetch returns its rows and keeps the cursor open with CURSOR_EXISTS", () => {
    const { summary } = trackFixture("cursor-fetch", statement(COM.STMT_FETCH, 1));
    expect(summary).toMatchObject({ kind: "eof", columns: 0, rows: 2 });
    if (summary.kind !== "eof") throw new Error("expected a result set");
    expect(summary.status & SERVER_STATUS.CURSOR_EXISTS).toBe(SERVER_STATUS.CURSOR_EXISTS);
    expect(summary.status & SERVER_STATUS.LAST_ROW_SENT).toBe(0);
  });

  test("the last fetch ends with LAST_ROW_SENT instead of CURSOR_EXISTS", () => {
    const { summary } = trackFixture("cursor-fetch-last", statement(COM.STMT_FETCH, 1));
    expect(summary).toMatchObject({ kind: "eof", columns: 0, rows: 1 });
    if (summary.kind !== "eof") throw new Error("expected a result set");
    expect(summary.status & SERVER_STATUS.LAST_ROW_SENT).toBe(SERVER_STATUS.LAST_ROW_SENT);
    expect(summary.status & SERVER_STATUS.CURSOR_EXISTS).toBe(0);
  });
});

describe("housekeeping responses", () => {
  test("COM_STMT_FETCH sends rows then an EOF, with no column block", () => {
    const packets = [packet(1, Buffer.from([0x00, 0x00, 0x00, 0x00, 0x01])), eof(2)];
    expect(trackPackets(packets, statement(COM.STMT_FETCH, 9)).summary).toMatchObject({
      kind: "eof",
      rows: 1,
      columns: 0,
    });
  });

  test("a LOCAL INFILE request is reported as its own error kind", () => {
    const packets = [packet(1, Buffer.concat([Buffer.from([0xfb]), Buffer.from("data.csv", "utf8")]))];
    expect(trackPackets(packets, query("LOAD DATA LOCAL INFILE 'data.csv' INTO TABLE t")).summary).toEqual({
      kind: "local-infile",
      filename: "data.csv",
    });
  });

  test("a prepare answered with an ERR fails the same way", () => {
    const err = new PacketReader().push(buildErr(1, 1064, "42000", "bad prepare"))[0];
    expect(trackPackets([err], prepared("SELECT FROM")).summary).toMatchObject({ kind: "err", errno: 1064 });
  });

  test("a prepared statement with parameters and no columns consumes its parameter EOF", () => {
    const packets = [packet(1, prepareOk(7, 0, 2)), packet(2, columnDefinition("?")), packet(3, columnDefinition("?")), eof(4)];
    expect(trackPackets(packets, prepared("INSERT INTO t VALUES (?, ?)")).summary).toEqual({
      kind: "prepared",
      statementId: 7,
      parameterCount: 2,
      columnCount: 0,
      warnings: 0,
    });
  });
});

describe("chunking invariance", () => {
  const cases: ReadonlyArray<readonly [string, Buffer]> = [
    ["select", query()],
    ["empty-row", query()],
    ["text-rows", query()],
    ["zero-rows", query()],
    ["multi-results", query()],
    ["call-two", query()],
    ["call-err", query()],
    ["err-head", query()],
    ["prepare", prepared()],
    ["prepare-params", prepared()],
    ["binary-rows", statement(COM.STMT_EXECUTE, 1)],
    ["binary-param-result", statement(COM.STMT_EXECUTE, 3)],
    ["field-list", Buffer.concat([Buffer.from([COM.FIELD_LIST]), Buffer.from("bint\0")])],
    ["statistics", Buffer.from([COM.STATISTICS])],
    ["set-option", Buffer.from([COM.SET_OPTION, 0, 0])],
    ["ping", Buffer.from([COM.PING])],
    ["init-db", Buffer.concat([Buffer.from([COM.INIT_DB]), Buffer.from("cap\0")])],
  ];

  test("the tracker's verdict and packet stream do not depend on how bytes were chunked", () => {
    // Planted bug: a tracker that reads state from the chunk boundaries (or a PacketReader that
    // loses a partial frame) gives a different summary for the same bytes.
    for (const [name, command] of cases) {
      const raw = fixture(name);
      const whole = trackPackets(new PacketReader().push(raw), command);
      for (let iteration = 0; iteration < 8; iteration++) {
        const reader = new PacketReader();
        const tracker = new ResponseTracker(classifyCommand(command));
        const packets: Packet[] = [];
        let summary: ResponseSummary | null = null;
        for (const chunk of randomChunks(raw, rng(iteration + 17), 13)) {
          for (const item of reader.push(chunk)) {
            packets.push(item);
            const result = tracker.push(item);
            if (result !== null) summary = result;
          }
        }
        expect(summary).toEqual(whole.summary);
        expect(packets.map((item) => item.raw.toString("hex"))).toEqual(
          whole.packets.map((item) => item.raw.toString("hex")),
        );
      }
    }
  });

  test("a single-column result set built from scratch also parses the same split byte by byte", () => {
    const packets = resultSet(["n"], [["1"], [null]]);
    const raw = Buffer.concat(packets.map((item) => item.raw));
    const whole = trackPackets(packets, query());
    expect(whole.summary).toMatchObject({ kind: "eof", columns: 1, rows: 2 });
    const reader = new PacketReader();
    const tracker = new ResponseTracker(classifyCommand(query()));
    let summary: ResponseSummary | null = null;
    for (const byte of raw) {
      for (const item of reader.push(Buffer.from([byte]))) {
        summary = tracker.push(item) ?? summary;
      }
    }
    expect(summary).toEqual(whole.summary);
  });
});

function prepareOk(statementId: number, columnCount: number, parameterCount: number): Buffer {
  const payload = Buffer.alloc(12);
  payload[0] = 0x00;
  payload.writeUInt32LE(statementId, 1);
  payload.writeUInt16LE(columnCount, 5);
  payload.writeUInt16LE(parameterCount, 7);
  payload[9] = 0;
  payload.writeUInt16LE(0, 10);
  return payload;
}
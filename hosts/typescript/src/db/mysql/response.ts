/**
 * Command classification and response framing for the proxy. A command is classified once (gated,
 * housekeeping, no reply, quit or refused), then its reply is fed to a {@link ResponseTracker} one
 * logical packet at a time. The tracker is the only place that decides where a response ends, so
 * the proxy can hold a connection's next command until the whole reply (including every result set
 * and every prepared-statement definition block) has arrived.
 */
import {
  COM,
  ProtocolError,
  SERVER_STATUS,
  isEofPayload,
  parseEof,
  parseErr,
  parseOk,
  readLenencInt,
  type ErrPacket,
} from "./protocol.ts";

/** What the proxy does with a command. */
export type CommandKind = "gated" | "housekeeping" | "noreply" | "quit" | "refused";

/** A classified command: its kind, SQL text and statement id where they apply. */
export interface Command {
  readonly command: number;
  readonly name: string;
  readonly kind: CommandKind;
  /** The SQL text of COM_QUERY or COM_STMT_PREPARE. */
  readonly sql?: string;
  /** The statement id of COM_STMT_EXECUTE/FETCH/CLOSE/RESET/SEND_LONG_DATA. */
  readonly statementId?: number;
}

const COMMAND_NAMES: Readonly<Record<number, string>> = Object.fromEntries(
  Object.entries(COM).map(([name, value]) => [value, "COM_" + name]),
);

const GATED = new Set<number>([COM.QUERY, COM.STMT_EXECUTE, COM.STMT_FETCH, COM.RESET_CONNECTION]);
const HOUSEKEEPING = new Set<number>([
  COM.STMT_PREPARE,
  COM.PING,
  COM.INIT_DB,
  COM.SET_OPTION,
  COM.STATISTICS,
  COM.FIELD_LIST,
  COM.STMT_RESET,
]);
const NOREPLY = new Set<number>([COM.STMT_CLOSE, COM.STMT_SEND_LONG_DATA]);

/** Classifies a command packet payload (the first byte is the command). */
export function classifyCommand(payload: Buffer): Command {
  if (payload.length === 0) throw new ProtocolError("empty command packet");
  const command = payload[0];
  const name = COMMAND_NAMES[command] ?? "COM_0x" + command.toString(16).padStart(2, "0");
  const kind: CommandKind =
    command === COM.QUIT
      ? "quit"
      : GATED.has(command)
        ? "gated"
        : HOUSEKEEPING.has(command)
          ? "housekeeping"
          : NOREPLY.has(command)
            ? "noreply"
            : "refused";

  if (command === COM.QUERY || command === COM.STMT_PREPARE) {
    return { command, name, kind, sql: payload.subarray(1).toString("utf8") };
  }
  if (
    command === COM.STMT_EXECUTE ||
    command === COM.STMT_FETCH ||
    command === COM.STMT_CLOSE ||
    command === COM.STMT_RESET ||
    command === COM.STMT_SEND_LONG_DATA
  ) {
    if (payload.length < 5) throw new ProtocolError("truncated statement command");
    return { command, name, kind, statementId: payload.readUInt32LE(1) };
  }
  return { command, name, kind };
}

/** A completed response. */
export type ResponseSummary =
  | {
      readonly kind: "ok";
      readonly affectedRows: number;
      readonly insertId: number;
      readonly status: number;
      readonly warnings: number;
      readonly info: string;
      readonly resultSets: number;
    }
  | { readonly kind: "err"; readonly errno: number; readonly sqlState: string; readonly message: string }
  | {
      readonly kind: "eof";
      readonly status: number;
      readonly warnings: number;
      readonly columns: number;
      readonly rows: number;
      readonly resultSets: number;
    }
  | {
      readonly kind: "prepared";
      readonly statementId: number;
      readonly parameterCount: number;
      readonly columnCount: number;
      readonly warnings: number;
    }
  | { readonly kind: "statistics"; readonly text: string }
  | { readonly kind: "local-infile"; readonly filename: string };

export interface ResponseTrackerOptions {
  /**
   * The connection negotiated DEPRECATE_EOF, so the server omits the EOF after prepared-statement
   * parameter and column definitions. Result sets need no flag: their terminator is recognised by
   * shape. The proxy clears DEPRECATE_EOF, so this is for robustness against other relays.
   */
  readonly deprecateEof?: boolean;
}

interface PrepareBase {
  readonly statementId: number;
  readonly parameterCount: number;
  readonly columnCount: number;
  readonly warnings: number;
}

type Phase =
  | { readonly kind: "head" }
  | { readonly kind: "columns"; readonly remaining: number }
  | { readonly kind: "rows"; readonly sawColumnEof: boolean }
  | { readonly kind: "prepare-params"; readonly remaining: number; readonly base: PrepareBase }
  | { readonly kind: "prepare-params-eof"; readonly base: PrepareBase }
  | {
      readonly kind: "prepare-columns";
      readonly remaining: number;
      readonly base: PrepareBase;
      readonly finalEof: boolean;
    }
  | { readonly kind: "prepare-columns-eof"; readonly base: PrepareBase }
  | { readonly kind: "field-list"; readonly columns: number }
  | { readonly kind: "done"; readonly summary: ResponseSummary };

/**
 * Follows one command's reply to its end. Feed each logical packet to {@link push}; it returns the
 * summary on the packet that completes the response, and null for every earlier one.
 */
export class ResponseTracker {
  private phase: Phase = { kind: "head" };
  private rows = 0;
  private columns = 0;
  private resultSets = 0;
  private readonly deprecateEof: boolean;
  readonly command: Command;

  constructor(command: Command, options: ResponseTrackerOptions = {}) {
    this.command = command;
    if (command.kind === "noreply" || command.kind === "quit" || command.kind === "refused") {
      throw new ProtocolError("command " + command.name + " has no response to track");
    }
    this.deprecateEof = options.deprecateEof ?? false;
  }

  /** True once the response ended. */
  get done(): boolean {
    return this.phase.kind === "done";
  }

  /** The summary, once the response ended. */
  get summary(): ResponseSummary | null {
    return this.phase.kind === "done" ? this.phase.summary : null;
  }

  /** Feeds one logical packet; returns the summary when this packet completed the response. */
  push(packet: { readonly payload: Buffer }): ResponseSummary | null {
    if (this.phase.kind === "done") throw new ProtocolError("the response already completed");
    const payload = packet.payload;
    if (payload.length === 0) throw new ProtocolError("empty response packet");
    if (payload[0] === 0xff) return this.finishErr(parseErr(payload));

    switch (this.phase.kind) {
      case "head":
        return this.head(payload);
      case "columns":
        return this.column(payload);
      case "rows":
        return this.row(payload);
      case "prepare-params":
        return this.prepareParam(payload);
      case "prepare-params-eof":
        return this.prepareParamsEof(payload);
      case "prepare-columns":
        return this.prepareColumn(payload);
      case "prepare-columns-eof":
        return this.prepareColumnsEof(payload);
      case "field-list":
        return this.fieldList(payload);
    }
  }

  private head(payload: Buffer): ResponseSummary | null {
    switch (this.command.command) {
      case COM.STATISTICS:
        return this.finish({ kind: "statistics", text: payload.toString("utf8") });
      case COM.FIELD_LIST:
        if (isEofPayload(payload)) {
          if (payload.length < 7) {
            const eof = parseEof(payload);
            return this.finishEof(eof.status, eof.warnings, 0, 0);
          }
          const ok = parseOk(payload);
          return this.finishEof(ok.status, ok.warnings, 0, 0);
        }
        this.phase = { kind: "field-list", columns: 1 };
        return null;
      case COM.STMT_PREPARE:
        return this.prepareHead(payload);
      case COM.SET_OPTION:
        return this.simpleHead(payload);
      case COM.STMT_FETCH:
        // A cursor fetch sends rows only, terminated by EOF (or OK-0xFE); no column block.
        this.rows = 0;
        this.columns = 0;
        this.phase = { kind: "rows", sawColumnEof: true };
        return this.row(payload);
      default:
        return this.genericHead(payload);
    }
  }

  private genericHead(payload: Buffer): ResponseSummary | null {
    const head = payload[0];
    if (head === 0x00) return this.completeOk(payload);
    if (head === 0xfb) return this.finish({ kind: "local-infile", filename: payload.subarray(1).toString("utf8") });
    if (isEofPayload(payload)) {
      if (payload.length < 7) {
        const eof = parseEof(payload);
        return this.finishEof(eof.status, eof.warnings, 0, 0);
      }
      return this.completeOk(payload);
    }
    const count = readLenencInt(payload, 0);
    if (count.value === null || count.value <= 0) throw new ProtocolError("invalid result-set column count");
    this.rows = 0;
    this.columns = count.value;
    this.phase = { kind: "columns", remaining: count.value };
    return null;
  }

  private column(_payload: Buffer): ResponseSummary | null {
    if (this.phase.kind !== "columns") throw new ProtocolError("unexpected column definition");
    const remaining = this.phase.remaining - 1;
    this.phase = remaining === 0 ? { kind: "rows", sawColumnEof: false } : { kind: "columns", remaining };
    return null;
  }

  private row(payload: Buffer): ResponseSummary | null {
    if (this.phase.kind !== "rows") throw new ProtocolError("unexpected row");
    if (isEofPayload(payload)) {
      if (payload.length < 7) {
        const eof = parseEof(payload);
        if (!this.phase.sawColumnEof) {
          // A read-only cursor's COM_STMT_EXECUTE reply is the column block and this one EOF: no
          // rows, and the rows come later on COM_STMT_FETCH. CURSOR_EXISTS is the only sign the
          // response is over, since no second EOF follows.
          if ((eof.status & SERVER_STATUS.CURSOR_EXISTS) !== 0) {
            return this.finishEof(eof.status, eof.warnings, 0, this.columns);
          }
          this.phase = { kind: "rows", sawColumnEof: true };
          return null;
        }
        return this.finishEof(eof.status, eof.warnings);
      }
      const ok = parseOk(payload);
      return this.finishEof(ok.status, ok.warnings);
    }
    this.rows++;
    return null;
  }

  private simpleHead(payload: Buffer): ResponseSummary | null {
    if (payload[0] === 0x00) return this.completeOk(payload);
    if (isEofPayload(payload)) {
      if (payload.length < 7) {
        const eof = parseEof(payload);
        return this.finishEof(eof.status, eof.warnings, 0, 0);
      }
      return this.completeOk(payload);
    }
    throw new ProtocolError("unexpected response to " + this.command.name);
  }

  private prepareHead(payload: Buffer): ResponseSummary | null {
    if (payload[0] !== 0x00) throw new ProtocolError("unexpected response to COM_STMT_PREPARE");
    if (payload.length < 12) throw new ProtocolError("truncated COM_STMT_PREPARE response");
    const base: PrepareBase = {
      statementId: payload.readUInt32LE(1),
      columnCount: payload.readUInt16LE(5),
      parameterCount: payload.readUInt16LE(7),
      warnings: payload.readUInt16LE(10),
    };
    if (base.parameterCount > 0) this.phase = { kind: "prepare-params", remaining: base.parameterCount, base };
    else if (base.columnCount > 0) {
      this.phase = { kind: "prepare-columns", remaining: base.columnCount, base, finalEof: !this.deprecateEof };
    } else return this.finishPrepared(base);
    return null;
  }

  private prepareParam(_payload: Buffer): ResponseSummary | null {
    if (this.phase.kind !== "prepare-params") throw new ProtocolError("unexpected prepare parameter definition");
    const { base } = this.phase;
    const remaining = this.phase.remaining - 1;
    if (remaining > 0) {
      this.phase = { kind: "prepare-params", remaining, base };
      return null;
    }
    if (this.deprecateEof) {
      this.phase =
        base.columnCount > 0
          ? { kind: "prepare-columns", remaining: base.columnCount, base, finalEof: false }
          : { kind: "done", summary: this.preparedSummary(base) };
      return this.phase.kind === "done" ? this.phase.summary : null;
    }
    this.phase = { kind: "prepare-params-eof", base };
    return null;
  }

  private prepareParamsEof(payload: Buffer): ResponseSummary | null {
    if (this.phase.kind !== "prepare-params-eof") throw new ProtocolError("unexpected prepare parameter EOF");
    const { base } = this.phase;
    if (isEofPayload(payload)) {
      if (base.columnCount > 0) {
        this.phase = { kind: "prepare-columns", remaining: base.columnCount, base, finalEof: true };
        return null;
      }
      return this.finishPrepared(base);
    }
    // DEPRECATE_EOF: no EOF after parameters; this packet is already the first column definition.
    if (base.columnCount <= 0) throw new ProtocolError("expected an EOF after prepare parameter definitions");
    const remaining = base.columnCount - 1;
    if (remaining === 0) return this.finishPrepared(base);
    this.phase = { kind: "prepare-columns", remaining, base, finalEof: false };
    return null;
  }

  private prepareColumn(_payload: Buffer): ResponseSummary | null {
    if (this.phase.kind !== "prepare-columns") throw new ProtocolError("unexpected prepare column definition");
    const { base, finalEof } = this.phase;
    const remaining = this.phase.remaining - 1;
    if (remaining > 0) {
      this.phase = { kind: "prepare-columns", remaining, base, finalEof };
      return null;
    }
    if (finalEof) {
      this.phase = { kind: "prepare-columns-eof", base };
      return null;
    }
    return this.finishPrepared(base);
  }

  private prepareColumnsEof(payload: Buffer): ResponseSummary | null {
    if (this.phase.kind !== "prepare-columns-eof") throw new ProtocolError("unexpected prepare column EOF");
    const { base } = this.phase;
    if (!isEofPayload(payload)) throw new ProtocolError("expected an EOF after prepare column definitions");
    return this.finishPrepared(base);
  }

  private fieldList(payload: Buffer): ResponseSummary | null {
    if (this.phase.kind !== "field-list") throw new ProtocolError("unexpected field-list packet");
    if (isEofPayload(payload)) {
      if (payload.length < 7) {
        const eof = parseEof(payload);
        return this.finishEof(eof.status, eof.warnings, 0, this.phase.columns);
      }
      const ok = parseOk(payload);
      return this.finishEof(ok.status, ok.warnings, 0, this.phase.columns);
    }
    this.phase = { kind: "field-list", columns: this.phase.columns + 1 };
    return null;
  }

  private completeOk(payload: Buffer): ResponseSummary | null {
    const ok = parseOk(payload);
    this.resultSets++;
    if ((ok.status & SERVER_STATUS.MORE_RESULTS_EXISTS) !== 0) {
      this.rows = 0;
      this.columns = 0;
      this.phase = { kind: "head" };
      return null;
    }
    return this.finish({
      kind: "ok",
      affectedRows: ok.affectedRows,
      insertId: ok.insertId,
      status: ok.status,
      warnings: ok.warnings,
      info: ok.info,
      resultSets: this.resultSets,
    });
  }

  private finishEof(status: number, warnings: number): ResponseSummary | null;
  private finishEof(status: number, warnings: number, rows: number, columns: number): ResponseSummary | null;
  private finishEof(status: number, warnings: number, rows = this.rows, columns = this.columns): ResponseSummary | null {
    this.resultSets++;
    if ((status & SERVER_STATUS.MORE_RESULTS_EXISTS) !== 0) {
      this.rows = 0;
      this.columns = 0;
      this.phase = { kind: "head" };
      return null;
    }
    return this.finish({ kind: "eof", status, warnings, columns, rows, resultSets: this.resultSets });
  }

  private finishPrepared(base: PrepareBase): ResponseSummary {
    return this.finish(this.preparedSummary(base));
  }

  private preparedSummary(base: PrepareBase): ResponseSummary {
    return {
      kind: "prepared",
      statementId: base.statementId,
      parameterCount: base.parameterCount,
      columnCount: base.columnCount,
      warnings: base.warnings,
    };
  }

  private finishErr(error: ErrPacket): ResponseSummary {
    return this.finish({ kind: "err", errno: error.errno, sqlState: error.sqlState, message: error.message });
  }

  private finish(summary: ResponseSummary): ResponseSummary {
    this.phase = { kind: "done", summary };
    return summary;
  }
}
import { type FailureOrigin } from "./context.ts";

/** The health checks a property may turn off (§8.2); the other three always fail the run. */
export type SuppressibleHealthCheckCode = "FilterTooMuch" | "DataTooLarge" | "TooSlow";

export type HealthCheckCode =
  | SuppressibleHealthCheckCode
  | "FlakyFailure"
  | "UnexpectedPass"
  | "InsufficientCoverage";

function formatEscapedString(s: string): string {
  const base = JSON.stringify(s);
  let out = "";
  for (let i = 0; i < base.length; i++) {
    const code = base.charCodeAt(i);
    if (
      (code >= 0x7F && code <= 0x9F) ||
      (code >= 0x200B && code <= 0x200F) ||
      (code >= 0x2028 && code <= 0x202F) ||
      (code >= 0xD800 && code <= 0xDFFF) ||
      code === 0xFEFF ||
      code >= 0xFFF0
    ) {
      // Only escape raw BMP chars; valid astral pairs in JSON.stringify stay readable unless lone
      if (code >= 0xD800 && code <= 0xDBFF && i + 1 < base.length) {
        const next = base.charCodeAt(i + 1);
        if (next >= 0xDC00 && next <= 0xDFFF) {
          out += base[i]! + base[i + 1]!;
          i += 1;
          continue;
        }
      }
      out += "\\u" + code.toString(16).toUpperCase().padStart(4, "0");
    } else {
      out += base[i]!;
    }
  }
  return out;
}

/** Default `PBT_MAX_VALUE_CHARS` limit for one printed counterexample value (§12.2). */
export const DEFAULT_MAX_VALUE_CHARS = 10_000;

/**
 * Parses `PBT_MAX_VALUE_CHARS` (§12.1): a non-negative decimal integer, where `0` means no limit.
 * Returns `undefined` when unset or blank.
 */
export function parseMaxValueChars(raw: string | undefined): number | undefined {
  const trimmed = raw?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  if (!/^[0-9]+$/.test(trimmed) || !Number.isSafeInteger(Number(trimmed))) {
    throw new RangeError(
      "Invalid PBT_MAX_VALUE_CHARS '" + raw + "': expected a non-negative decimal integer (0 = no limit)",
    );
  }
  return Number(trimmed);
}

function envMaxValueChars(): number | undefined {
  try {
    return parseMaxValueChars(process.env.PBT_MAX_VALUE_CHARS);
  } catch {
    return undefined;
  }
}

/**
 * Cuts `text` to `maxChars` Unicode scalar values, ending it with `… (N more characters)` (§12.2).
 * `maxChars <= 0` disables the limit.
 */
export function truncateValueText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  const rest = chars.length - maxChars;
  return chars.slice(0, maxChars).join("") + "… (" + String(rest) + " more character" + (rest === 1 ? "" : "s") + ")";
}

/**
 * Prints a value in TypeScript-like syntax at full depth (no `[Object]` cut-off). Cycles print as
 * `[Circular]`; the caller limits overall length with `truncateValueText`.
 */
export function formatValue(val: unknown, ancestors: unknown[] = []): string {
  if (val === null) return "null";
  if (val === undefined) return "undefined";
  const t = typeof val;
  if (t === "boolean") return String(val);
  if (t === "bigint") return val.toString() + "n";
  if (t === "number") {
    if (Number.isNaN(val)) return "NaN";
    if (!Number.isFinite(val)) return (val as number) > 0 ? "Infinity" : "-Infinity";
    if (Object.is(val, -0)) return "-0.0";
    return String(val);
  }
  if (t === "string") return formatEscapedString(val as string);
  if (val instanceof Uint8Array) {
    const hex = Array.from(val, (b) => "0x" + b.toString(16).padStart(2, "0")).join(", ");
    return "Uint8Array [" + hex + "]";
  }
  if (val instanceof Uint16Array) {
    const hex = Array.from(val, (u) => "0x" + u.toString(16).padStart(4, "0")).join(", ");
    return "Uint16Array [" + hex + "]";
  }
  if (ArrayBuffer.isView(val)) {
    if (val instanceof DataView) {
      const hex = Array.from(
        new Uint8Array(val.buffer, val.byteOffset, val.byteLength),
        (b) => "0x" + b.toString(16).padStart(2, "0"),
      ).join(", ");
      return "DataView [" + hex + "]";
    }
    const name = (val as unknown as { constructor: { name: string } }).constructor.name;
    const items = Array.from(val as unknown as ArrayLike<unknown>, (x) => formatValue(x)).join(", ");
    return name + " [" + items + "]";
  }
  if (t !== "object") return String(val);
  if (ancestors.includes(val)) return "[Circular]";
  const inner = [...ancestors, val];
  if (Array.isArray(val)) {
    return "[" + val.map((x) => formatValue(x, inner)).join(", ") + "]";
  }
  if (val instanceof Set) {
    return "Set {" + Array.from(val, (x) => formatValue(x, inner)).join(", ") + "}";
  }
  if (val instanceof Map) {
    const entries = Array.from(
      val.entries(),
      ([k, v]) => formatValue(k, inner) + " => " + formatValue(v, inner),
    );
    return "Map {" + entries.join(", ") + "}";
  }
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? "Invalid Date" : val.toISOString();
  }
  if (val instanceof URL) return "URL(" + JSON.stringify(val.href) + ")";
  if (val instanceof RegExp) return "/" + val.source + "/" + val.flags;
  if (val instanceof Error) return val.name + ": " + val.message;
  const rec = val as Record<string, unknown>;
  const keys = Object.keys(rec);
  if (keys.length === 0) return "{}";
  const pairs = keys.map((k) => {
    const safeKey = /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(k) ? k : JSON.stringify(k);
    return safeKey + ": " + formatValue(rec[k], inner);
  });
  return "{ " + pairs.join(", ") + " }";
}

export interface SecondaryFailureSummary {
  readonly origin: FailureOrigin;
  readonly minimalArgs: readonly unknown[];
  readonly token: string;
  readonly errorMessage?: string;
}

export interface FailureReportDetails {
  readonly testName: string;
  readonly propertyId: string;
  readonly propertyTitle: string;
  readonly verdictLabel: string;
  readonly seed: bigint;
  readonly initialAtoms?: number;
  readonly minimalAtoms?: number;
  readonly shrinkTrials?: number;
  readonly shrinkElapsedSec?: number;
  readonly minimalArgs?: readonly unknown[];
  readonly failureCauseMessage?: string;
  readonly secondaryFailures?: readonly SecondaryFailureSummary[];
  readonly savedPath?: string | null;
  readonly token?: string | null;
  readonly testCommand: string;
  readonly statisticsTable?: string | null;
  /** Per-value character limit for printed counterexamples; `0` = no limit (§12.2). */
  readonly maxValueChars?: number;
}

export function formatFailureReport(d: FailureReportDetails): string {
  const lines: string[] = [];
  const limit = d.maxValueChars ?? envMaxValueChars() ?? DEFAULT_MAX_VALUE_CHARS;
  const show = (v: unknown): string => truncateValueText(formatValue(v), limit);

  // 1. Headline
  lines.push("✗ " + d.testName + " › " + d.propertyId + " " + JSON.stringify(d.propertyTitle));

  // 2. Verdict & Shrink Summary
  let summaryLine = "  Verdict: " + d.verdictLabel + " (seed: " + d.seed.toString() + ")";
  if (
    d.initialAtoms !== undefined &&
    d.minimalAtoms !== undefined &&
    d.shrinkTrials !== undefined
  ) {
    const secStr = (d.shrinkElapsedSec ?? 0).toFixed(2);
    summaryLine +=
      " — shrunk from " +
      String(d.initialAtoms) +
      " atoms to " +
      String(d.minimalAtoms) +
      " atoms in " +
      String(d.shrinkTrials) +
      " trials (" +
      secStr +
      "s)";
  }
  lines.push(summaryLine);
  if (d.failureCauseMessage) {
    const firstLine = d.failureCauseMessage.split("\n")[0]!;
    lines.push("  Error:   " + firstLine);
  }

  // 3. Minimal Counterexample
  if (d.minimalArgs && d.minimalArgs.length > 0) {
    lines.push("");
    lines.push("  Minimal counterexample:");
    if (d.minimalArgs.length === 1) {
      lines.push("    " + show(d.minimalArgs[0]));
    } else {
      for (let i = 0; i < d.minimalArgs.length; i++) {
        lines.push("    arg[" + String(i) + "]: " + show(d.minimalArgs[i]));
      }
    }
  }

  // 4. Secondary Harvested Failures
  if (d.secondaryFailures && d.secondaryFailures.length > 0) {
    lines.push("");
    lines.push("  Other failures discovered while shrinking:");
    for (let i = 0; i < d.secondaryFailures.length; i++) {
      const sec = d.secondaryFailures[i]!;
      const valStr =
        sec.minimalArgs.length === 1
          ? show(sec.minimalArgs[0])
          : truncateValueText("[" + sec.minimalArgs.map((x) => formatValue(x)).join(", ") + "]", limit);
      lines.push(
        "    - [" +
          sec.origin.property +
          "/" +
          sec.origin.operator +
          " (" +
          sec.origin.verdict +
          ")] minimal: " +
          valStr +
          "  token: " +
          sec.token,
      );
    }
  }

  // Optional statistics table
  if (d.statisticsTable) {
    lines.push("");
    for (const stLine of d.statisticsTable.split("\n")) {
      lines.push("  " + stLine);
    }
  }

  // 5. Persistence Line
  lines.push("");
  if (d.savedPath) {
    lines.push("  Saved to: " + d.savedPath);
  }

  // 6. Copy-Paste Replay Commands
  if (d.token) {
    lines.push("  Replay natively:  PBT_REPLAY=" + d.token + " " + d.testCommand);
  } else {
    lines.push("  Replay seed:      PBT_SEED=" + d.seed.toString() + " " + d.testCommand);
  }

  return lines.join("\n");
}

export class PropertyFailureError extends Error {
  /** The run's report (§12.4), set when the error leaves `check()` / `run()`. */
  public propertyReport?: import("./run-report.ts").PropertyReport;
  public readonly details: FailureReportDetails;
  public readonly origin: FailureOrigin;
  public readonly token: string | null;
  public readonly minimalArgs: readonly unknown[];

  constructor(origin: FailureOrigin, details: FailureReportDetails, cause?: unknown) {
    super(formatFailureReport(details), cause !== undefined ? { cause } : undefined);
    this.name = "PropertyFailureError";
    this.origin = origin;
    this.details = details;
    this.token = details.token ?? null;
    this.minimalArgs = details.minimalArgs ?? [];
  }
}

export class HealthCheckError extends Error {
  /** The run's report (§12.4), set when the error leaves `check()` / `run()`. */
  public propertyReport?: import("./run-report.ts").PropertyReport;
  public readonly code: HealthCheckCode;
  public readonly details: FailureReportDetails;
  public readonly token: string | null;

  constructor(code: HealthCheckCode, details: FailureReportDetails, cause?: unknown) {
    super(formatFailureReport(details), cause !== undefined ? { cause } : undefined);
    this.name = "HealthCheckError";
    this.code = code;
    this.details = details;
    this.token = details.token ?? null;
  }
}

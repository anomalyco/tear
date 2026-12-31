/**
 * Replies for stand-in services, as reply parts a test's service actions send: the same bytes as
 * the Rust codecs (`tear_mbt::services::codec`).
 */

/** One part of a stand-in service's reply: bytes to respond or stream, the end, or a cut. */
export type ReplyPart = { kind: "respond" | "send"; text?: string; bytes?: number[] } | { kind: "end" } | { kind: "cut" };

const REASONS: Record<number, string> = {
  200: "OK",
  201: "Created",
  204: "No Content",
  400: "Bad Request",
  401: "Unauthorized",
  404: "Not Found",
  429: "Too Many Requests",
  500: "Internal Server Error",
  502: "Bad Gateway",
  503: "Service Unavailable",
};

const statusLine = (status: number) => `HTTP/1.1 ${status} ${REASONS[status] ?? "Status"}\r\n`;
const utf8Length = (s: string) => new TextEncoder().encode(s).length;

function jsonText(value: unknown): string {
  const text = JSON.stringify(value);
  if (text === undefined) throw new TypeError("reply value cannot be serialized to JSON");
  return text;
}

/** Header lines: a header given several values is sent once per value, in order. */
export type ReplyHeaders = Record<string, string | readonly string[]>;

function headerLines(headers: ReplyHeaders): string {
  let out = "";
  for (const [k, v] of Object.entries(headers)) for (const one of typeof v === "string" ? [v] : v) out += `${k}: ${one}\r\n`;
  return out;
}

/** Whether `headers` sends at least one line named `name` (lowercase). */
const hasHeader = (headers: ReplyHeaders, name: string) =>
  Object.entries(headers).some(([key, v]) => key.toLowerCase() === name && (typeof v === "string" || v.length > 0));

/**
 * A complete response with `Content-Length` and `Connection: close`, unless `headers` already
 * has its own.
 */
export function response(status: number, body: string, headers: ReplyHeaders = {}): string {
  let out = statusLine(status) + headerLines(headers);
  if (!hasHeader(headers, "content-length")) out += `Content-Length: ${utf8Length(body)}\r\n`;
  if (!hasHeader(headers, "connection")) out += "Connection: close\r\n";
  return `${out}\r\n${body}`;
}

/**
 * A response as a test writes it: the status, one body (`json` or `text`, or neither for an
 * empty one), and any headers but `Content-Length`, `Transfer-Encoding` and `Connection`, which
 * are left out: tear frames the body. `w.services.<name>.reply(call, part)` accepts one of these
 * as well as a {@link ReplyPart}.
 */
export interface ResponseSpec {
  readonly status: number;
  readonly json?: unknown;
  readonly text?: string;
  readonly headers?: ReplyHeaders;
}

/** A response a stand-in service can answer with: a reply part, or a plain response. */
export type ServicePart = ReplyPart | ResponseSpec;

/** The one-shot reply part a {@link ResponseSpec} stands for. */
export function responsePart(spec: ResponseSpec): ReplyPart {
  if (typeof spec !== "object" || spec === null) throw new Error("a response must be an object");
  if (!Number.isInteger(spec.status) || spec.status < 100 || spec.status > 599) {
    throw new Error(`a response's status must be a whole number in 100..599, got ${String(spec.status)}`);
  }
  if (spec.json !== undefined && spec.text !== undefined) {
    throw new Error("a response has 'json' or 'text', not both");
  }
  const own = spec.headers;
  const headers: Record<string, string | string[]> = {};
  for (const [key, value] of Object.entries(typeof own === "object" && own !== null && !Array.isArray(own) ? own : {})) {
    // Dropped on purpose: response() frames a plain response, always with its Content-Length.
    if (["content-length", "transfer-encoding", "connection"].includes(key.toLowerCase())) continue;
    headers[key] = typeof value === "string" ? value : [...value];
  }
  let body = "";
  if (spec.json !== undefined) {
    body = jsonText(spec.json);
    if (!hasHeader(headers, "content-type")) headers["content-type"] = "application/json";
  } else if (spec.text !== undefined) {
    body = spec.text;
  }
  return { kind: "respond", text: response(spec.status, body, headers) };
}

/**
 * A service reply as the wire carries it: a builder's part unchanged, or a plain response made
 * into its one-shot part.
 */
export function normalizeReplyPart(part: ServicePart): ReplyPart {
  if (typeof part !== "object" || part === null) {
    throw new Error("a service reply must be a reply.* part or a { status, json | text } response");
  }
  if ("kind" in part) {
    if (part.kind !== "respond" && part.kind !== "send" && part.kind !== "end" && part.kind !== "cut") {
      throw new Error(`unknown reply part kind ${JSON.stringify((part as { kind: unknown }).kind)}`);
    }
    return part;
  }
  return responsePart(part as ResponseSpec);
}

/**
 * A chunked response head (`Transfer-Encoding: chunked` and `Connection: close`, unless `headers`
 * already has its own); send its body with `chunk` parts and end it with `{ kind: "end" }`.
 */
export function streamHead(status: number, headers: ReplyHeaders = {}): string {
  let out = statusLine(status) + headerLines(headers);
  if (!hasHeader(headers, "transfer-encoding")) out += "Transfer-Encoding: chunked\r\n";
  if (!hasHeader(headers, "connection")) out += "Connection: close\r\n";
  return `${out}\r\n`;
}

/** One HTTP/1.1 chunk (empty for empty text, so it never ends the stream early). */
export function chunk(text: string): string {
  return text === "" ? "" : `${utf8Length(text).toString(16)}\r\n${text}\r\n`;
}

export const reply: {
  json(status: number, body: unknown): ReplyPart;
  sseHead(): ReplyPart;
  sseJson(data: unknown): ReplyPart;
  ndjsonHead(): ReplyPart;
  ndjson(data: unknown): ReplyPart;
  shellExit(exitCode: number | null, opts?: { stdout?: string; stderr?: string; signal?: string | null }): ReplyPart;
  shellError(code: string, message?: string): ReplyPart;
  shellStreamHead(): ReplyPart;
  shellStdout(text: string): ReplyPart;
  shellStderr(text: string): ReplyPart;
  shellStreamExit(exitCode: number | null, signal?: string | null): ReplyPart;
  end(): ReplyPart;
  cut(): ReplyPart;
} = {
  /** Responds with a whole JSON body and closes. */
  json: (status: number, body: unknown): ReplyPart => ({
    kind: "respond",
    text: response(status, jsonText(body), { "content-type": "application/json" }),
  }),
  /** Starts a 200 Server-Sent Events stream. */
  sseHead: (): ReplyPart => ({
    kind: "send",
    text: streamHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" }),
  }),
  /** One Server-Sent Events frame carrying compact JSON. */
  sseJson: (data: unknown): ReplyPart => ({ kind: "send", text: chunk(`data: ${jsonText(data)}\n\n`) }),
  /** Starts a 200 newline-delimited JSON stream. */
  ndjsonHead: (): ReplyPart => ({ kind: "send", text: streamHead(200, { "content-type": "application/x-ndjson" }) }),
  /** One newline-delimited JSON line. */
  ndjson: (data: unknown): ReplyPart => ({ kind: "send", text: chunk(`${jsonText(data)}\n`) }),
  /**
   * A spawn service's whole answer (`js({ spawn })`): the process ran and exited, with its output.
   * `null` with a `signal` is a process a signal ended.
   */
  shellExit: (exitCode: number | null, opts: { stdout?: string; stderr?: string; signal?: string | null } = {}): ReplyPart =>
    reply.json(200, {
      exitCode,
      ...(opts.signal ? { signal: opts.signal } : {}),
      ...(opts.stdout === undefined ? {} : { stdout: opts.stdout }),
      ...(opts.stderr === undefined ? {} : { stderr: opts.stderr }),
    }),
  /** A spawn service's answer for a process that didn't start (`ENOENT`, `EACCES`): the spawn fails with that code. */
  shellError: (code: string, message?: string): ReplyPart => reply.json(200, { error: code, ...(message === undefined ? {} : { message }) }),
  /** Starts a spawn service's streamed answer: the process started; send output and its exit as lines. */
  shellStreamHead: (): ReplyPart => reply.ndjsonHead(),
  /** Output on the process's stdout, streamed. */
  shellStdout: (text: string): ReplyPart => reply.ndjson({ stdout: text }),
  /** Output on the process's stderr, streamed. */
  shellStderr: (text: string): ReplyPart => reply.ndjson({ stderr: text }),
  /** The streamed process exits (`null` with a `signal`: a signal ended it); end the response after it. */
  shellStreamExit: (exitCode: number | null, signal?: string | null): ReplyPart => reply.ndjson({ exit: exitCode, ...(signal ? { signal } : {}) }),
  /** Ends the response cleanly. */
  end: (): ReplyPart => ({ kind: "end" }),
  /** Cuts the connection. */
  cut: (): ReplyPart => ({ kind: "cut" }),
};

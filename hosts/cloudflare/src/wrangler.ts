/**
 * The wrangler config (`wrangler.toml`, `wrangler.jsonc` or `wrangler.json`), as much as the
 * `cloudflare()` platform reads: the Worker's `main`, its Durable Object, KV, D1, R2 and Queue
 * bindings, and its `vars`. A small TOML parser (tables, arrays of tables, inline
 * tables, arrays, strings, numbers, booleans, comments), so the adapter needs no dependency.
 */
import { readFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

export type TomlValue = string | number | boolean | TomlValue[] | { [key: string]: TomlValue };
export type TomlTable = { [key: string]: TomlValue };

/** A value in `wrangler.jsonc` or `wrangler.json`: what TOML has, and `null`. */
export type JsonValue = string | number | boolean | null | JsonValue[] | { [key: string]: JsonValue };
export type JsonTable = { [key: string]: JsonValue };

export class TomlError extends Error {
  constructor(message: string, line: number | null) {
    super(`wrangler.toml${line === null ? "" : ` line ${line}`}: ${message}`);
    this.name = "TomlError";
  }
}

/** A source location: 1-based line and 0-based character offset for file-order tie-breaking. */
interface Loc {
  readonly line: number;
  readonly offset: number;
}

/** Where a parsed table and its keys are in the file. The whole file is a table with no line of its own. */
interface Lines {
  readonly table: Loc | null;
  readonly keys: Map<string, Loc>;
}

/** The lines of the tables both parsers made, for `wranglerConfig`'s errors. */
const LINES = new WeakMap<object, Lines>();

/** The location of `table`'s `key`, or of `table` when it has no such key, if one is known. */
function locOf(table: JsonTable, key?: string): Loc | null {
  const lines = LINES.get(table);
  return (key === undefined ? undefined : lines?.keys.get(key)) ?? lines?.table ?? null;
}

/** An error about `table`'s `key`, or about `table` when it has no such key. It names a line only if one is known. */
function errorAt(message: string, table: JsonTable, key?: string): TomlError {
  return new TomlError(message, locOf(table, key)?.line ?? null);
}

/** Parses the TOML subset wrangler files use. */
export function parseToml(text: string): TomlTable {
  let i = 0;
  const newTable = (at: Loc | null): TomlTable => {
    const t: TomlTable = {};
    LINES.set(t, { table: at, keys: new Map() });
    return t;
  };
  const setKey = (t: TomlTable, k: string, v: TomlValue, at: Loc) => {
    Object.defineProperty(t, k, { value: v, writable: true, enumerable: true, configurable: true });
    LINES.get(t)!.keys.set(k, at);
  };
  const root = newTable(null);
  let current: TomlTable = root;
  let lines = 1;
  let counted = 0;
  const line = () => {
    for (; counted < i; counted++) if (text[counted] === "\n") lines++;
    return lines;
  };
  const loc = (): Loc => ({ line: line(), offset: i });
  const fail = (msg: string): never => {
    throw new TomlError(msg, line());
  };

  const skip = (newlines: boolean) => {
    for (;;) {
      const c = text[i];
      if (c === " " || c === "\t" || c === "\r" || (newlines && c === "\n")) i++;
      else if (c === "#") while (i < text.length && text[i] !== "\n") i++;
      else return;
    }
  };

  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      skip(false);
      const c = text[i];
      if (c === '"' || c === "'") parts.push(str());
      else {
        const m = /^[A-Za-z0-9_-]+/.exec(text.slice(i));
        if (m === null) fail("expected a key");
        parts.push(m![0]);
        i += m![0].length;
      }
      skip(false);
      if (text[i] !== ".") return parts;
      i++;
    }
  };

  const str = (): string => {
    const q = text[i]!;
    if (text.startsWith(q.repeat(3), i)) {
      i += 3;
      if (text[i] === "\r" && text[i + 1] === "\n") i += 2;
      else if (text[i] === "\n") i++;
      const end = text.indexOf(q.repeat(3), i);
      if (end === -1) fail("unterminated multi-line string");
      const raw = text.slice(i, end);
      i = end + 3;
      return q === '"' ? unescape(raw) : raw;
    }
    i++;
    let out = "";
    while (text[i] !== q) {
      if (i >= text.length || text[i] === "\n") fail("unterminated string");
      if (q === '"' && text[i] === "\\") {
        const n = text[i + 1] === "u" ? 6 : 2;
        out += unescape(text.slice(i, i + n));
        i += n;
        continue;
      }
      out += text[i++];
    }
    i++;
    return out;
  };

  const unescape = (s: string) =>
    s.replace(/\\(["\\bfnrt]|u[0-9a-fA-F]{4})/g, (_m, e: string) => {
      const map: Record<string, string> = { '"': '"', "\\": "\\", b: "\b", f: "\f", n: "\n", r: "\r", t: "\t" };
      return e.length === 1 ? map[e]! : String.fromCharCode(parseInt(e.slice(1), 16));
    });

  const value = (): TomlValue => {
    skip(false);
    const c = text[i];
    if (c === '"' || c === "'") return str();
    if (c === "[") {
      i++;
      const out: TomlValue[] = [];
      for (;;) {
        skip(true);
        if (text[i] === "]") {
          i++;
          return out;
        }
        out.push(value());
        skip(true);
        if (text[i] === ",") i++;
        else if (text[i] !== "]") fail("expected , or ] in an array");
      }
    }
    if (c === "{") {
      const out = newTable(loc());
      i++;
      skip(false);
      if (text[i] === "}") {
        i++;
        return out;
      }
      for (;;) {
        skip(false);
        const at = loc();
        const k = key();
        if (text[i] !== "=") fail("expected = in an inline table");
        i++;
        assign(out, k, value(), at);
        skip(false);
        if (text[i] === ",") i++;
        else if (text[i] === "}") {
          i++;
          return out;
        } else fail("expected , or } in an inline table");
      }
    }
    const m = /^(true|false|[+-]?[0-9][0-9_]*(\.[0-9_]+)?([eE][+-]?[0-9]+)?)/.exec(text.slice(i));
    if (m === null) return fail("unsupported value");
    i += m[0].length;
    if (m[0] === "true") return true;
    if (m[0] === "false") return false;
    return Number(m[0].replaceAll("_", ""));
  };

  const assign = (table: TomlTable, path: string[], v: TomlValue, at: Loc) => {
    let t = table;
    for (const p of path.slice(0, -1)) {
      const next = Object.hasOwn(t, p) ? t[p] : undefined;
      if (next === undefined) {
        const fresh = newTable(at);
        setKey(t, p, fresh, at);
        t = fresh;
      } else if (typeof next === "object" && !Array.isArray(next)) t = next;
      else fail(`${p} is not a table`);
    }
    const last = path.at(-1)!;
    if (Object.hasOwn(t, last)) fail(`duplicate key ${path.join(".")}`);
    setKey(t, last, v, at);
  };

  const tableAt = (path: string[], arrayOfTables: boolean, at: Loc): TomlTable => {
    let t = root;
    path.forEach((p, n) => {
      const isLast = n === path.length - 1;
      let next = Object.hasOwn(t, p) ? t[p] : undefined;
      if (isLast && arrayOfTables) {
        if (next === undefined) setKey(t, p, (next = []), at);
        if (!Array.isArray(next)) fail(`${p} is not an array of tables`);
        const fresh = newTable(at);
        (next as TomlValue[]).push(fresh);
        t = fresh;
        return;
      }
      if (next === undefined) setKey(t, p, (next = newTable(at)), at);
      if (Array.isArray(next)) next = next.at(-1)!;
      if (typeof next !== "object" || Array.isArray(next)) fail(`${p} is not a table`);
      t = next as TomlTable;
    });
    return t;
  };

  for (;;) {
    skip(true);
    if (i >= text.length) return root;
    const at = loc();
    if (text.startsWith("[[", i)) {
      i += 2;
      const k = key();
      if (!text.startsWith("]]", i)) fail("expected ]]");
      i += 2;
      current = tableAt(k, true, at);
    } else if (text[i] === "[") {
      i++;
      const k = key();
      if (text[i] !== "]") fail("expected ]");
      i++;
      current = tableAt(k, false, at);
    } else {
      const k = key();
      if (text[i] !== "=") fail("expected =");
      i++;
      assign(current, k, value(), at);
    }
    skip(false);
    if (i < text.length && text[i] !== "\n") fail("expected the end of the line");
  }
}

/** A Durable Object binding: `env[name]` is the namespace of class `className`. */
export interface DurableObjectBinding {
  readonly name: string;
  readonly className: string;
}

/** `kv_namespaces`: `env[binding]` is a KV namespace. */
export interface KvBinding {
  readonly binding: string;
  readonly id: string | null;
}

/** `d1_databases`: `env[binding]` is a D1 database. */
export interface D1Binding {
  readonly binding: string;
  readonly databaseName: string | null;
  readonly databaseId: string | null;
}

/** `r2_buckets`: `env[binding]` is an R2 bucket, which the `env` option has to supply. */
export interface R2Binding {
  readonly binding: string;
  readonly bucketName: string | null;
}

/** `queues.producers`: `env[binding]` sends to `queue`. */
export interface QueueProducer {
  readonly binding: string;
  readonly queue: string;
}

/** `queues.consumers`: the Worker's `queue()` handler consumes `queue`. */
export interface QueueConsumer {
  readonly queue: string;
  readonly maxBatchSize: number;
  /** Seconds to wait for a batch to fill before delivering a partial batch (0 = deliver immediately). */
  readonly maxBatchTimeout: number;
  /** Retries before a message is dead-lettered (or dropped). workerd's default is 3. */
  readonly maxRetries: number;
  readonly deadLetterQueue: string | null;
  /** Seconds before a retried message is delivered again. */
  readonly retryDelay: number;
}

/** `[[services]]`: `env[binding]` is a service binding forwarding `fetch()` to `service`. Its methods can't be called yet. */
export interface ServiceBinding {
  readonly binding: string;
  readonly service: string;
  readonly environment: string | null;
}

export interface WranglerConfig {
  readonly name: string | null;
  /** The Worker's entry module, absolute. */
  readonly main: string;
  readonly durableObjects: readonly DurableObjectBinding[];
  /** The Durable Object classes that `migrations` declares without SQLite storage (`new_classes`). */
  readonly legacyClasses: readonly string[];
  readonly vars: Readonly<Record<string, JsonValue>>;
  readonly kvNamespaces: readonly KvBinding[];
  readonly d1Databases: readonly D1Binding[];
  readonly r2Buckets: readonly R2Binding[];
  readonly queueProducers: readonly QueueProducer[];
  readonly queueConsumers: readonly QueueConsumer[];
  readonly services: readonly ServiceBinding[];
  /** The names of the Workflow bindings, which can't be used yet. */
  readonly workflows: readonly string[];
  readonly compatibilityDate: string | null;
  readonly compatibilityFlags: readonly string[];
}

/** What tear follows the Worker's compatibility date for, with workerd's dates and flags (its `compatibility-date.capnp`). */
const COMPATIBILITY = {
  /** A WebSocket's `binaryType` starts as `"blob"`, not `"arraybuffer"`. */
  blobMessages: { since: "2026-03-17", on: "websocket_standard_binary_type", off: "no_websocket_standard_binary_type" },
  /** The platform answers the peer's close of a WebSocket the app holds with `accept()`; before, only the app did. */
  autoReplyToClose: { since: "2026-04-07", on: "web_socket_auto_reply_to_close", off: "web_socket_manual_reply_to_close" },
  /** What a WebSocket's listener throws doesn't keep the event from the others, and in a `close` listener doesn't end the connection. */
  reportThrows: { since: "2026-09-15", on: "spec_compliant_dispatch_exceptions", off: "no_spec_compliant_dispatch_exceptions" },
} as const;

/** A date as workerd reads one: from 2000, and any day up to 31 in any month. */
const DATE = /^[2-9]\d{3}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])$/;

/**
 * Whether the Worker gets a behaviour: one of its flags says, or else its date does. Without a date
 * it gets the newest, as with `wrangler dev` (`wrangler deploy` needs a date). A date in the future
 * is fine, so a trial doesn't depend on the day it runs.
 */
export function compatible(config: Pick<WranglerConfig, "compatibilityDate" | "compatibilityFlags">, behaviour: keyof typeof COMPATIBILITY): boolean {
  const { since, on, off } = COMPATIBILITY[behaviour];
  const flags = config.compatibilityFlags;
  const date = config.compatibilityDate ?? since;
  if (!DATE.test(date)) throw new Error(`Invalid compatibility date: ${date}`);
  if (flags.includes(on) && flags.includes(off)) throw new Error(`Compatibility flags are mutually contradictory: ${on} vs ${off}`);
  return flags.includes(on) || (!flags.includes(off) && date >= since);
}

/**
 * Refuses a setting that is `null`, as Wrangler does: it can be left out, but not `null`. Only
 * values inside `vars` can be.
 */
function notNull(t: JsonTable, key: string, what = key): Exclude<JsonValue, null> | undefined {
  const v = t[key];
  if (v === null) throw errorAt(`${what} can't be null`, t, key);
  return v;
}

function isTable(v: JsonValue | undefined): v is JsonTable {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function tables(t: JsonTable, key: string, what = key): JsonTable[] {
  const v = t[key];
  if (v === undefined) return [];
  if (!Array.isArray(v) || !v.every(isTable)) throw errorAt(`${what} must be an array of tables`, t, key);
  return v;
}

function str(t: JsonTable, key: string, what: string): string {
  const v = t[key];
  if (typeof v !== "string") throw errorAt(`each ${what} needs ${key}`, t, key);
  return v;
}

function optStr(t: JsonTable, key: string, what?: string): string | null {
  const v = notNull(t, key, what === undefined ? key : `${what} ${key}`);
  return typeof v === "string" ? v : null;
}

function num(t: JsonTable, key: string, fallback: number, what: string): number {
  const v = notNull(t, key, `${what} ${key}`);
  return typeof v === "number" ? v : fallback;
}

export interface WranglerOptions {
  /**
   * The Worker's entry module, instead of (or overriding) the file's `main`. Relative paths
   * resolve against the file's directory, like `main` in the file. Must be a non-empty string.
   */
  readonly main?: string;
}

function mainEntry(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value : null;
}

/** The first binding name that appears more than once, if any. */
export function duplicateBindingName(names: readonly string[]): string | null {
  const seen = new Set<string>();
  for (const name of names) {
    if (seen.has(name)) return name;
    seen.add(name);
  }
  return null;
}

/** Reads a parsed wrangler file; relative paths resolve against `dir`, and `options.main` supplies or overrides its `main`. */
export function wranglerConfig(toml: JsonTable, dir: string, options: WranglerOptions = {}): WranglerConfig {
  const fileMain = notNull(toml, "main");
  const main = mainEntry(options.main === undefined ? fileMain : options.main);
  if (main === null) {
    if (options.main !== undefined) throw new TomlError('needs main = "<entry module>"', null);
    throw errorAt('needs main = "<entry module>"', toml, "main");
  }
  const name = notNull(toml, "name");
  /** Every binding's name and source location, in the order the sections are read here. */
  const declared: { readonly binding: string; readonly loc: Loc | null }[] = [];
  /** The name of a binding. Empty names are accepted, matching Wrangler and workerd. */
  const bindingName = (t: JsonTable, what: string, key = "binding"): string => {
    const binding = str(t, key, what);
    declared.push({ binding, loc: locOf(t, key) });
    return binding;
  };
  const dos = notNull(toml, "durable_objects");
  const objects = isTable(dos) ? dos : {};
  const raw = notNull(objects, "bindings", "durable_objects.bindings") ?? [];
  if (!Array.isArray(raw)) throw errorAt("durable_objects.bindings must be an array", objects, "bindings");
  const durableObjects = raw.map((b) => {
    const needs = "each durable_objects binding needs name and class_name";
    if (!isTable(b)) throw errorAt(needs, objects, "bindings");
    const binding = b["name"];
    const className = b["class_name"];
    if (typeof binding !== "string") throw errorAt(needs, b, "name");
    if (typeof className !== "string") throw errorAt(needs, b, "class_name");
    if (notNull(b, "script_name", `binding ${binding}: script_name`) !== undefined) {
      throw errorAt(`binding ${binding}: classes from another script aren't supported`, b, "script_name");
    }
    declared.push({ binding, loc: locOf(b, "name") });
    return { name: binding, className };
  });
  // As Wrangler works it out: one rename after another.
  const sqlite = new Map<JsonValue | undefined, boolean>();
  for (const m of tables(toml, "migrations")) {
    const classes = (key: string) => (Array.isArray(m[key]) ? m[key] : []);
    for (const c of classes("deleted_classes")) sqlite.delete(c);
    for (const { from, to } of tables(m, "renamed_classes", "migrations renamed_classes")) {
      const was = sqlite.get(from);
      sqlite.delete(from);
      if (was !== undefined) sqlite.set(to, was);
    }
    for (const c of classes("new_classes")) sqlite.set(c, false);
    for (const c of classes("new_sqlite_classes")) sqlite.set(c, true);
  }
  const vars: Record<string, JsonValue> = {};
  const v = notNull(toml, "vars");
  if (isTable(v)) {
    for (const [k, x] of Object.entries(v)) {
      declared.push({ binding: k, loc: locOf(v, k) });
      Object.defineProperty(vars, k, { value: x, writable: true, enumerable: true, configurable: true });
    }
  }
  const kvNamespaces = tables(toml, "kv_namespaces").map((t) => ({ binding: bindingName(t, "kv_namespaces entry"), id: optStr(t, "id", "kv_namespaces entry") }));
  const d1Databases = tables(toml, "d1_databases").map((t) => ({
    binding: bindingName(t, "d1_databases entry"),
    databaseName: optStr(t, "database_name", "d1_databases entry"),
    databaseId: optStr(t, "database_id", "d1_databases entry"),
  }));
  const r2Buckets = tables(toml, "r2_buckets").map((t) => ({ binding: bindingName(t, "r2_buckets entry"), bucketName: optStr(t, "bucket_name", "r2_buckets entry") }));
  const q = notNull(toml, "queues");
  const queues = isTable(q) ? q : {};
  const queueProducers = tables(queues, "producers", "queues.producers").map((t) => ({ binding: bindingName(t, "queues.producers entry"), queue: str(t, "queue", "queues.producers entry") }));
  const queueConsumers = tables(queues, "consumers", "queues.consumers").map((t) => {
    const maxBatchSize = num(t, "max_batch_size", 10, "queues.consumers");
    if (!Number.isInteger(maxBatchSize) || maxBatchSize <= 0) {
      throw errorAt(`queues.consumers max_batch_size must be a positive integer, got ${maxBatchSize}`, t, "max_batch_size");
    }
    const maxBatchTimeout = num(t, "max_batch_timeout", 0, "queues.consumers");
    if (!Number.isFinite(maxBatchTimeout) || maxBatchTimeout < 0) {
      throw errorAt(`queues.consumers max_batch_timeout must be non-negative, got ${maxBatchTimeout}`, t, "max_batch_timeout");
    }
    return {
      queue: str(t, "queue", "queues.consumers entry"),
      maxBatchSize,
      maxBatchTimeout,
      maxRetries: num(t, "max_retries", 3, "queues.consumers"),
      deadLetterQueue: optStr(t, "dead_letter_queue", "queues.consumers"),
      retryDelay: num(t, "retry_delay", 0, "queues.consumers"),
    };
  });
  const services = tables(toml, "services").map((t) => ({
    binding: bindingName(t, "services entry"),
    service: str(t, "service", "services entry"),
    environment: optStr(t, "environment", "services entry"),
  }));
  const workflows = tables(toml, "workflows").map((t) => bindingName(t, "workflows entry"));
  // The file can have its sections in any order, so the second of a name is found by source offset.
  // What has no source location goes first, so that the error names a line if it can.
  const names = new Set<string>();
  for (const { binding, loc } of declared.sort((a, b) => (a.loc?.offset ?? -1) - (b.loc?.offset ?? -1))) {
    if (names.has(binding)) throw new TomlError(`binding ${binding} is declared twice`, loc?.line ?? null);
    names.add(binding);
  }
  const rawFlags = toml["compatibility_flags"];
  const compatibilityFlags: string[] = [];
  if (rawFlags !== undefined) {
    if (!Array.isArray(rawFlags) || rawFlags.some((f) => typeof f !== "string")) {
      throw errorAt("compatibility_flags must be an array of strings", toml, "compatibility_flags");
    }
    compatibilityFlags.push(...(rawFlags as string[]));
  }
  return {
    name: typeof name === "string" ? name : null,
    main: resolve(dir, main),
    durableObjects,
    legacyClasses: [...sqlite].flatMap(([c, has]) => (typeof c === "string" && !has ? [c] : [])),
    vars,
    kvNamespaces,
    d1Databases,
    r2Buckets,
    queueProducers,
    queueConsumers,
    services,
    workflows,
    compatibilityDate: optStr(toml, "compatibility_date"),
    compatibilityFlags,
  };
}

/**
 * Notes the line of each table and key of `root`, which `JSON.parse` read from `json`. It keeps the
 * last of a key written twice, as `JSON.parse` does.
 */
function noteJsonLines(json: string, root: JsonValue): void {
  /** The arrays and tables open here, outermost first: what each was read as, and the index or key it's at (`null` before a key). */
  const open: { readonly value: JsonValue | undefined; at: number | string | null }[] = [];
  let line = 1;
  for (let i = 0; i < json.length; i++) {
    const c = json[i]!;
    const parent = open.at(-1);
    if (c === "\n" || (c === "\r" && json[i + 1] !== "\n")) line++;
    else if (c === "{" || c === "[") {
      const value =
        parent === undefined
          ? root
          : parent.value !== null && typeof parent.value === "object" && Object.hasOwn(parent.value, parent.at!)
            ? (parent.value as JsonTable)[parent.at!]
            : undefined;
      if (c === "{" && isTable(value)) LINES.set(value, { table: open.length === 0 ? null : { line, offset: i }, keys: new Map() });
      open.push({ value, at: c === "{" ? null : 0 });
    } else if (c === "}" || c === "]") open.pop();
    else if (c === "," && parent !== undefined) parent.at = typeof parent.at === "number" ? parent.at + 1 : null;
    else if (c === '"') {
      const start = i++;
      while (json[i] !== '"') i += json[i] === "\\" ? 2 : 1;
      if (parent?.at !== null) continue;
      parent.at = JSON.parse(json.slice(start, i + 1)) as string;
      if (isTable(parent.value)) LINES.get(parent.value)?.keys.set(parent.at, { line, offset: start });
    }
  }
}

/**
 * Parses JSON with comments and trailing commas, on Bun and Node. Comments and trailing commas
 * become spaces, so where Node says an error is stays right (Bun doesn't say). It's one pass over
 * the text, not a regular expression, which can take seconds to give up on a string or comment that
 * never ends. Strings are skipped whole, so `"https://…"` and `",]"` inside one are left alone.
 */
function parseJsonc(text: string): JsonValue {
  const source = text.replace(/^\uFEFF/, "");
  const chars = source.split("");
  const newline = (c: string) => c === "\r" || c === "\n";
  let last = ""; // the last character that isn't whitespace or in a comment
  let comma = -1; // where `last` is, when it's a comma that may be trailing
  let i = 0;
  while (i < chars.length) {
    const c = chars[i]!;
    if (c === "/" && chars[i + 1] === "/") {
      while (i < chars.length && !newline(chars[i]!)) chars[i++] = " ";
      continue;
    }
    if (c === "/" && chars[i + 1] === "*") {
      const end = source.indexOf("*/", i + 2);
      if (end === -1) break; // It never ends, so `JSON.parse` refuses the `/`.
      for (; i < end + 2; i++) if (!newline(chars[i]!)) chars[i] = " ";
      continue;
    }
    i++;
    if (c === " " || c === "\t" || newline(c)) continue;
    if (c === '"') {
      while (i < chars.length && chars[i] !== '"') i += chars[i] === "\\" ? 2 : 1;
      i++;
    }
    if (comma !== -1 && (c === "]" || c === "}")) chars[comma] = " ";
    // Only a comma after a value: `[,]` and `[1,,]` are still errors. (Every string includes "", so
    // a comma at the start doesn't count either.)
    comma = c === "," && !"[{,:".includes(last) ? i - 1 : -1;
    last = c;
  }
  const json = chars.join("");
  const value = JSON.parse(json) as JsonValue;
  noteJsonLines(json, value);
  return value;
}

/** Parses a JSON config, comments allowed. */
function parseJsonConfig(text: string): JsonTable {
  const config = parseJsonc(text);
  if (typeof config !== "object" || config === null || Array.isArray(config)) throw new Error("must be an object");
  return config;
}

/** Loads `wrangler.toml`, `wrangler.jsonc` or `wrangler.json` from `path`; `options.main` supplies or overrides its `main`. */
export function loadWrangler(path: string, options?: WranglerOptions): WranglerConfig {
  const text = readFileSync(path, "utf8");
  const dir = dirname(resolve(path));
  const isJson = /\.jsonc?$/i.test(path);
  if (!isJson) return wranglerConfig(parseToml(text), dir, options);
  try {
    return wranglerConfig(parseJsonConfig(text), dir, options);
  } catch (err) {
    // wranglerConfig's errors name wrangler.toml; name this file instead.
    const message = (err as Error).message;
    throw new Error(err instanceof TomlError ? message.replace("wrangler.toml", () => basename(path)) : `${basename(path)}: ${message}`);
  }
}

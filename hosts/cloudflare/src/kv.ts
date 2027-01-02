/**
 * KV namespaces (`kv_namespaces`): `get`, `getWithMetadata`, `put`, `delete` and `list`, kept in
 * `${dataDir}/kv/<binding>.sqlite` so a restarted host keeps them, with workerd's semantics
 * (results shaped as Miniflare's, the same validation errors).
 *
 * **Eventual consistency.** A write is seen at once by the node that made it. Another node
 * reading the key within {@link KV_STALE_MS} of the write may still see the value before it: that
 * read is a `platform:<node>` choice point, `kv <BINDING>/<key>: fresh` (the default, as Miniflare
 * behaves) or `kv <BINDING>/<key>: stale`. Once a node has seen a version it never sees an older
 * one. `list` is always fresh.
 */
import type { Database } from "bun:sqlite";
import { copyBufferBytes } from "./buffers.ts";
import { configureJournal, openDatabase } from "./sqlite.ts";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

/** How long after a write another node may still read the previous value. */
export const KV_STALE_MS = 60_000;

/** What a binding needs from the platform for the node calling it. */
export interface BindingContext {
  readonly node: string;
  nowNs(): bigint;
  /**
   * Runs `fn` as the node's I/O: it completes on a later settle round (never synchronously),
   * without closing a Durable Object's input gate.
   */
  io<T>(label: string, fn: () => T | Promise<T>): Promise<T>;
  /** A choice on the node's platform stream: the index of the picked label (0 by default). */
  choose(labels: readonly string[]): number;
}

interface Row {
  key: string;
  present: number;
  value: Uint8Array | null;
  metadata: string | null;
  expiration_ns: string | null;
  written_ns: string;
  writer: string;
  version: number;
  prev_present: number;
  prev_value: Uint8Array | null;
  prev_metadata: string | null;
  prev_expiration_ns: string | null;
}

type GetType = "text" | "json" | "arrayBuffer" | "stream";

export interface KVNamespace {
  get(key: string, options?: GetType | { type?: GetType; cacheTtl?: number }): Promise<unknown>;
  getWithMetadata(key: string, options?: GetType | { type?: GetType; cacheTtl?: number }): Promise<{ value: unknown; metadata: unknown; cacheStatus: null }>;
  put(
    key: string,
    value: string | ArrayBuffer | ArrayBufferView | ReadableStream,
    options?: { expiration?: number; expirationTtl?: number; metadata?: unknown },
  ): Promise<void>;
  delete(key: string): Promise<void>;
  list(options?: { prefix?: string; limit?: number; cursor?: string | null }): Promise<{
    keys: { name: string; expiration?: number; metadata?: unknown }[];
    list_complete: boolean;
    cursor?: string;
    cacheStatus: null;
  }>;
}

const encoder = new TextEncoder();
// workerd keeps a leading byte order mark in what it reads, so JSON that starts with one doesn't parse.
const decoder = new TextDecoder("utf-8", { ignoreBOM: true });

function checkKey(key: unknown, method: "GET" | "PUT" | "DELETE"): void {
  if (typeof key !== "string") throw new TypeError("Key name must be a string.");
  if (key === "") throw new TypeError("Key name cannot be empty.");
  if (key === "." || key === "..") throw new TypeError(`"${key}" is not allowed as a key name.`);
  const byteLen = encoder.encode(key).byteLength;
  if (byteLen > 512) {
    throw new Error(`KV ${method} failed: 414 UTF-8 encoded length of ${byteLen} exceeds key length limit of 512.`);
  }
}

const fatalDecoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function checkCacheTtl(options: GetType | { type?: GetType; cacheTtl?: number } | undefined): void {
  if (typeof options !== "object" || options === null || options.cacheTtl === undefined) return;
  const n = Number(options.cacheTtl);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 30) {
    throw new Error(`KV GET failed: 400 Invalid cache_ttl of ${options.cacheTtl}. Cache TTL must be at least 30.`);
  }
}

/** One namespace's file, shared by every node of the host. */
export class KvStore {
  readonly db: Database;
  /** The newest version of each key each node has seen. */
  private readonly seen = new Map<string, Map<string, number>>();

  readonly binding: string;
  readonly path: string;

  constructor(
    binding: string,
    path: string,
    fsync = false,
  ) {
    this.binding = binding;
    this.path = path;
    mkdirSync(dirname(path), { recursive: true });
    this.db = openDatabase(path, { create: true });
    configureJournal(this.db, fsync);
    this.db.run(
      `create table if not exists kv (key text primary key, present integer not null, value blob, metadata text, expiration_ns text, written_ns text not null, writer text not null, version integer not null, prev_present integer not null, prev_value blob, prev_metadata text, prev_expiration_ns text)`,
    );
  }

  close(): void {
    this.db.close();
  }

  /** Earliest pending expiration strictly after `nowNs`, or null (exposes KV expiry to `nextTimerNs`, T68). */
  nextExpirationNs(nowNs: bigint): bigint | null {
    const row = this.db
      .query<{ t: string | null }, [string]>(
        "select cast(min(cast(expiration_ns as integer)) as text) as t from kv where present = 1 and expiration_ns is not null and cast(expiration_ns as integer) > cast(?1 as integer)",
      )
      .get(nowNs.toString());
    return row?.t != null ? BigInt(row.t) : null;
  }

  private row(key: string): Row | null {
    return this.db.query<Row, [string]>("select * from kv where key = ?").get(key);
  }

  private write(key: string, value: Uint8Array | null, metadata: string | null, expirationNs: bigint | null, nowNs: bigint, writer: string): void {
    const old = this.row(key);
    const live = old !== null && old.present === 1 && (old.expiration_ns === null || BigInt(old.expiration_ns) > nowNs);
    this.db
      .query(
        `insert or replace into kv (key, present, value, metadata, expiration_ns, written_ns, writer, version, prev_present, prev_value, prev_metadata, prev_expiration_ns) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        key,
        value === null ? 0 : 1,
        value,
        metadata,
        expirationNs === null ? null : expirationNs.toString(),
        nowNs.toString(),
        writer,
        (old?.version ?? 0) + 1,
        live ? 1 : 0,
        live ? old!.value : null,
        live ? old!.metadata : null,
        live ? old!.expiration_ns : null,
      );
    this.saw(writer, key, (old?.version ?? 0) + 1);
  }

  private saw(node: string, key: string, version: number): void {
    let m = this.seen.get(node);
    if (m === undefined) this.seen.set(node, (m = new Map()));
    m.set(key, Math.max(m.get(key) ?? 0, version));
  }

  /** The value `node` reads now: the latest, or (a platform choice) the one before it. */
  private read(ctx: BindingContext, key: string): { value: Uint8Array; metadata: unknown } | null {
    const r = this.row(key);
    if (r === null) return null;
    const now = ctx.nowNs();
    const fresh = r.present === 1 && (r.expiration_ns === null || BigInt(r.expiration_ns) > now) ? { value: r.value!, metadata: r.metadata === null ? null : JSON.parse(r.metadata) } : null;
    const recent = now - BigInt(r.written_ns) < BigInt(KV_STALE_MS) * 1_000_000n;
    const seen = this.seen.get(ctx.node)?.get(key) ?? 0;
    if (r.writer !== ctx.node && recent && seen < r.version) {
      const stale =
        r.prev_present === 1 && (r.prev_expiration_ns === null || BigInt(r.prev_expiration_ns) > now)
          ? { value: r.prev_value!, metadata: r.prev_metadata === null ? null : JSON.parse(r.prev_metadata) }
          : null;
      const pick = ctx.choose([`kv ${this.binding}/${key}: fresh`, `kv ${this.binding}/${key}: stale`]);
      if (pick === 1) return stale;
    }
    this.saw(ctx.node, key, r.version);
    return fresh;
  }

  /** The namespace as `node` sees it (`env[binding]`). */
  namespace(ctx: BindingContext): KVNamespace {
    const label = (op: string) => `kv ${this.binding}: ${op}`;
    const typed = (bytes: Uint8Array | null, type: GetType): unknown => {
      if (bytes === null) return null;
      if (type === "json") return JSON.parse(decoder.decode(bytes));
      if (type === "arrayBuffer") return bytes.slice().buffer;
      if (type === "stream") return new Response(bytes.slice()).body;
      return decoder.decode(bytes);
    };
    const typeOf = (options: GetType | { type?: GetType; cacheTtl?: number } | undefined): GetType => {
      checkCacheTtl(options);
      const t = typeof options === "string" ? options : (options?.type ?? "text");
      if (!["text", "json", "arrayBuffer", "stream"].includes(t)) throw new TypeError(`Unknown response type. Possible types are "text", "arrayBuffer", "json", and "stream".`);
      return t;
    };
    const store = this;
    return {
      get(key, options) {
        try {
          checkKey(key, "GET");
          const type = typeOf(options);
          return ctx.io(label("get"), () => typed(store.read(ctx, key)?.value ?? null, type));
        } catch (err) {
          return Promise.reject(err);
        }
      },
      getWithMetadata(key, options) {
        try {
          checkKey(key, "GET");
          const type = typeOf(options);
          return ctx.io(label("get"), () => {
            const r = store.read(ctx, key);
            return { value: typed(r?.value ?? null, type), metadata: r?.metadata ?? null, cacheStatus: null };
          });
        } catch (err) {
          return Promise.reject(err);
        }
      },
      async put(key, value, options = {}) {
        checkKey(key, "PUT");
        // Read before anything is awaited: the options count as they are at the call.
        const { expirationTtl, expiration: expirationAt, metadata: md } = options;
        const metadata = md === undefined ? null : (JSON.stringify(md) ?? null);
        const raw = typeof value === "string" ? null : copyBufferBytes(value);
        const bytes =
          typeof value === "string"
            ? encoder.encode(value)
            : raw !== null
              ? raw
              : value instanceof ReadableStream
                ? new Uint8Array(await new Response(value).arrayBuffer())
                : null;
        if (bytes === null) throw new TypeError("KV put() accepts only strings, ArrayBuffers, ArrayBufferViews, and ReadableStreams as values.");
        const nowS = Number(ctx.nowNs() / 1_000_000_000n);
        let expiration: number | null = null;
        if (expirationTtl !== undefined) {
          const ttl = Number(expirationTtl);
          if (!Number.isFinite(ttl) || !Number.isInteger(ttl) || ttl < 60) {
            throw new Error(`KV PUT failed: 400 Invalid expiration_ttl of ${expirationTtl}. Expiration TTL must be at least 60.`);
          }
          expiration = nowS + ttl;
        } else if (expirationAt !== undefined) {
          const exp = Number(expirationAt);
          if (!Number.isFinite(exp) || !Number.isInteger(exp) || exp < nowS + 60) {
            throw new Error(`KV PUT failed: 400 Invalid expiration of ${expirationAt}. Expiration times must be at least 60 seconds in the future.`);
          }
          expiration = exp;
        }
        if (metadata !== null && encoder.encode(metadata).byteLength > 1024) throw new Error("KV PUT failed: 413 Metadata length exceeds limit of 1024 bytes.");
        return ctx.io(label("put"), () => store.write(key, bytes, metadata, expiration === null ? null : BigInt(expiration) * 1_000_000_000n, ctx.nowNs(), ctx.node));
      },
      delete(key) {
        try {
          checkKey(key, "DELETE");
          return ctx.io(label("delete"), () => store.write(key, null, null, null, ctx.nowNs(), ctx.node));
        } catch (err) {
          return Promise.reject(err);
        }
      },
      list(options = {}) {
        try {
          const limit = options.limit ?? 1000;
          if (!Number.isInteger(limit) || limit < 1 || limit > 1000) {
            return Promise.reject(new Error(`KV GET failed: 400 Invalid key_count_limit of ${limit}. Please specify an integer greater than 0 and less than or equal to 1000.`));
          }
          let after: string | null = null;
          if (options.cursor !== undefined && options.cursor !== null && options.cursor !== "") {
            if (typeof options.cursor !== "string") {
              return Promise.reject(new Error("KV GET failed: 400 Invalid cursor."));
            }
            try {
              after = fatalDecoder.decode(Uint8Array.from(atob(options.cursor), (c) => c.charCodeAt(0)));
            } catch {
              return Promise.reject(new Error("KV GET failed: 400 Invalid cursor."));
            }
          }
          const rawPrefix = options.prefix;
          const prefix = rawPrefix == null ? "" : `${rawPrefix}`;
          const prefixLen = encoder.encode(prefix).byteLength;
          if (prefixLen > 512) {
            return Promise.reject(new Error(`KV GET failed: 414 UTF-8 encoded length of ${prefixLen} exceeds key length limit of 512.`));
          }
          return ctx.io(label("list"), () => {
            const now = ctx.nowNs().toString();
            const rows = store.db
              .query<{ key: string; metadata: string | null; expiration_ns: string | null }, [string, number, string, string, number]>(
                `select key, metadata, expiration_ns from kv where present = 1 and substr(key, 1, ?2) = ?1 and (expiration_ns is null or cast(expiration_ns as integer) > cast(?3 as integer)) and key > ?4 order by key limit ?5`,
              )
              // SQLite's substr counts characters (code points), not UTF-16 units.
              .all(prefix, [...prefix].length, now, after ?? "", limit + 1);
            const page = rows.slice(0, limit);
            const keys = page.map((r) => ({
              name: r.key,
              ...(r.expiration_ns === null ? {} : { expiration: Number(BigInt(r.expiration_ns) / 1_000_000_000n) }),
              ...(r.metadata === null ? {} : { metadata: JSON.parse(r.metadata) as unknown }),
            }));
            const complete = rows.length <= limit;
            return complete
              ? { keys, list_complete: true, cacheStatus: null }
              : { keys, list_complete: false, cursor: btoa(String.fromCharCode(...encoder.encode(page.at(-1)!.key))), cacheStatus: null };
          });
        } catch (err) {
          return Promise.reject(err);
        }
      },
    };
  }

  /** Every live key and its text value, for `observe` (fresh, as of now). */
  entries(nowNs: bigint): Record<string, string> {
    const rows = this.db.query<{ key: string; value: Uint8Array; expiration_ns: string | null }, []>("select key, value, expiration_ns from kv where present = 1 order by key").all();
    const out: Record<string, string> = {};
    for (const r of rows) if (r.expiration_ns === null || BigInt(r.expiration_ns) > nowNs) out[r.key] = decoder.decode(r.value);
    return out;
  }
}

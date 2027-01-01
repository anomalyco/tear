// The real side: the probe app under workerd, booted through Miniflare from
// wrangler.toml. Each probe gets a fresh Miniflare and a fresh persistence
// directory; restart() disposes workerd and boots it again on the same
// directory, which is eviction of every object (memory dropped, storage kept).

import { mkdtempSync, rmSync } from "node:fs"
import { createRequire } from "node:module"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Miniflare, type MiniflareOptions } from "miniflare"
import { FrameQueue, driverTarget, type OutboundHandler, type ProbeDriver } from "./target.ts"

const root = join(import.meta.dir, "..")

interface WranglerConfig {
  name: string
  main: string
  compatibility_date: string
  durable_objects: { bindings: { name: string; class_name: string }[] }
  migrations: { new_sqlite_classes?: string[] }[]
  kv_namespaces?: { binding: string; id: string }[]
  d1_databases?: { binding: string; database_id: string }[]
  queues?: {
    producers?: { binding: string; queue: string }[]
    consumers?: { queue: string; max_batch_size?: number; max_batch_timeout?: number; max_retries?: number }[]
  }
}

// How long workerd leaves an idle object with only hibernatable WebSockets before evicting it.
export const HIBERNATE_AFTER_MS = 11_500

export async function loadWrangler(): Promise<WranglerConfig> {
  return Bun.TOML.parse(await Bun.file(join(root, "wrangler.toml")).text()) as WranglerConfig
}

// transform rewrites the app's source before it boots; tests use it to plant bugs.
export type Transform = (source: string) => string

async function options(
  persist: string,
  outbound: (req: Request) => Promise<Response>,
  transform: Transform,
): Promise<MiniflareOptions> {
  const config = await loadWrangler()
  const source = transform(await Bun.file(join(root, config.main)).text())
  const script = new Bun.Transpiler({ loader: "ts" }).transformSync(source)
  const sqlite = new Set(config.migrations.flatMap((m) => m.new_sqlite_classes ?? []))
  const objects = config.durable_objects.bindings
  return {
    resourcePersistencePath: persist,
    enableDevRegistry: false,
    workers: [
      {
        config: {
          name: config.name,
          compatibilityDate: config.compatibility_date,
          manifest: { mainModule: "worker.js", modules: { "worker.js": { type: "esm", contents: script } } },
          env: Object.fromEntries([
            ...objects.map((b) => [b.name, { type: "durable-object", worker: config.name, exportName: b.class_name }] as const),
            ...(config.kv_namespaces ?? []).map((b) => [b.binding, { type: "kv", id: b.id }] as const),
            ...(config.d1_databases ?? []).map((b) => [b.binding, { type: "d1", id: b.database_id }] as const),
            ...(config.queues?.producers ?? []).map((p) => [p.binding, { type: "queue", name: p.queue }] as const),
          ]),
          exports: Object.fromEntries(
            objects.map((b) => [
              b.class_name,
              { type: "durable-object", storage: sqlite.has(b.class_name) ? "sqlite" : "legacy-kv" } as const,
            ]),
          ),
          triggers: (config.queues?.consumers ?? []).map((c) => ({
            type: "queue",
            name: c.queue,
            maxBatchSize: c.max_batch_size,
            maxBatchTimeout: c.max_batch_timeout,
            maxRetries: c.max_retries,
          })),
        },
        dev: { outboundService: { type: "fetcher", handler: outbound as never } },
      },
    ],
  }
}

export async function openWorkerd(transform: Transform = (s) => s): Promise<ProbeDriver> {
  const persist = mkdtempSync(join(tmpdir(), "tear-cf-probes-"))
  let handler: OutboundHandler = () => Response.json({ error: "no outbound handler" }, { status: 502 })
  const outbound = async (req: Request) => handler(req)
  let opts: MiniflareOptions
  let mf: Miniflare
  try {
    opts = await options(persist, outbound, transform)
    mf = await boot(opts)
  } catch (error) {
    rmSync(persist, { recursive: true, force: true })
    throw error
  }
  return {
    async fetch(path, init) {
      const res = await mf.dispatchFetch(new URL(path, await mf.ready), init as never)
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers })
    },
    onOutbound(next) {
      handler = next
    },
    async restart() {
      await mf.dispose()
      mf = await boot(opts)
    },
    sleep: (ms) => Bun.sleep(ms),
    async websocket(path) {
      const res = await mf.dispatchFetch(new URL(path, await mf.ready), { headers: { Upgrade: "websocket" } })
      const ws = res.webSocket
      if (ws === null || ws === undefined) throw new Error(`no WebSocket from ${path}: ${res.status}`)
      const frames = new FrameQueue()
      ws.addEventListener("message", (e) => frames.push(String(e.data)))
      ws.addEventListener("close", (e) => frames.push(`close:${e.code}:${e.reason}`))
      ws.accept()
      return {
        send: (text) => ws.send(text),
        close: (code, reason) => ws.close(code, reason),
        next: (timeoutMs) => frames.next((ms) => Bun.sleep(ms), timeoutMs),
      }
    },
    hibernate: () => Bun.sleep(HIBERNATE_AFTER_MS),
    async close() {
      try {
        await mf.dispose()
        // Miniflare's server may still hold a zero-delay timer, which would fail the next trial in this process.
        await Bun.sleep(10)
      } finally {
        rmSync(persist, { recursive: true, force: true })
      }
    },
  }
}

async function boot(opts: MiniflareOptions): Promise<Miniflare> {
  const mf = new Miniflare(opts)
  try {
    await mf.ready
    return mf
  } catch (error) {
    await mf.dispose().catch(() => {})
    throw error
  }
}

export const workerdTarget = driverTarget("workerd", () => openWorkerd())

export async function versions(): Promise<Record<string, string>> {
  const requireFromMiniflare = createRequire(import.meta.resolve("miniflare"))
  const config = await loadWrangler()
  return {
    target: "workerd via Miniflare",
    miniflare: requireFromMiniflare("miniflare/package.json").version,
    workerd: requireFromMiniflare("workerd/package.json").version,
    compatibilityDate: config.compatibility_date,
  }
}

// The real side: the probe app under workerd, booted through Miniflare from
// wrangler.toml. Each probe gets a fresh Miniflare and a fresh persistence
// directory; restart() disposes workerd and boots it again on the same
// directory, which is eviction of every object (memory dropped, storage kept).

import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Miniflare, type MiniflareOptions } from "miniflare"
import { FrameQueue, driverTarget, type OutboundHandler, type ProbeDriver } from "./target.ts"

const root = join(import.meta.dir, "..")

interface WranglerConfig {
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
  return {
    modules: [{ type: "ESModule", path: "worker.js", contents: script }],
    compatibilityDate: config.compatibility_date,
    durableObjects: Object.fromEntries(
      config.durable_objects.bindings.map((b) => [
        b.name,
        { className: b.class_name, useSQLite: sqlite.has(b.class_name) },
      ]),
    ),
    durableObjectsPersist: persist,
    kvNamespaces: Object.fromEntries((config.kv_namespaces ?? []).map((b) => [b.binding, b.id])),
    kvPersist: persist,
    d1Databases: Object.fromEntries((config.d1_databases ?? []).map((b) => [b.binding, b.database_id])),
    d1Persist: persist,
    queueProducers: Object.fromEntries((config.queues?.producers ?? []).map((p) => [p.binding, p.queue])),
    queueConsumers: Object.fromEntries(
      (config.queues?.consumers ?? []).map((c) => [c.queue, { maxBatchSize: c.max_batch_size, maxBatchTimeout: c.max_batch_timeout, maxRetries: c.max_retries }]),
    ),
    outboundService: outbound as never,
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
      const res = await mf.dispatchFetch(`http://probe.tear.test${path}`, init as never)
      return new Response(await res.arrayBuffer(), { status: res.status, headers: res.headers as never })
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
      const res = await mf.dispatchFetch(`http://probe.tear.test${path}`, { headers: { Upgrade: "websocket" } })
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
  const pkg = (name: string) => Bun.file(join(root, "node_modules", name, "package.json")).json()
  const config = await loadWrangler()
  return {
    target: "workerd via Miniflare",
    miniflare: (await pkg("miniflare")).version,
    workerd: (await pkg("workerd")).version,
    compatibilityDate: config.compatibility_date,
  }
}

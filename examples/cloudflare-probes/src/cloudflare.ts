// The emulated side: the same probe app and wrangler.toml under @anomaly/tear-cloudflare (spike S3),
// driven in process through its SystemHostDispatcher by a small switch. Messages are delivered
// oldest first; the Worker's responses go back to the probe, outbound fetches to the probe's
// handler. sleep(ms) moves tear's clock and fires every timer (alarm) due on the way; restart()
// reopens the trial with restart: true on the same dataDir (every object evicted, storage kept).
//
// The switch never holds a lock across an outbound call: the handler runs on its own, and a
// driver.fetch it makes (request B) is queued and delivered by the same pump while request A
// waits on its outbound response.

import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { bytesOf, cloudflare } from "@anomaly/tear-cloudflare"
import { effect } from "@anomaly/tear/host/effect"
import {
  SystemHostDispatcher,
  TEAR_EPOCH_NS,
  rawMacrotask,
  webHeaders,
  type HeaderMap,
  type Message,
  type SystemReply,
  type SystemRequest,
  type WireMessage,
} from "@anomaly/tear/host/system"
import { FrameQueue, driverTarget, frameText, type OutboundHandler, type ProbeDriver } from "./target.ts"
import type { Transform } from "./workerd.ts"

const root = join(import.meta.dir, "..")
const MS = 1_000_000n

// The Worker's address, and the fake services the probe app calls with fetch.
export const URLS = {
  worker: "http://worker.tear.test",
  sync: "http://sync.tear.test",
  payments: "http://payments.tear.test",
}
// The emulated side's own name for the probe host (the requests' Host is the Worker's).
const FAKES = new Set(["sync", "payments"])

type Waiter = { resolve: (res: Response) => void; reject: (err: unknown) => void }

function headersOf(init: RequestInit["headers"] | Headers): HeaderMap {
  const out: Record<string, string> = {}
  new Headers(init).forEach((value, key) => (out[key] = value))
  return out
}

function textOf(body: RequestInit["body"]): string | null {
  if (body === undefined || body === null) return null
  if (typeof body === "string") return body
  throw new Error("the cloudflare probe driver sends string bodies only")
}

export async function openCloudflare(transform?: Transform): Promise<ProbeDriver> {
  const dataDir = mkdtempSync(join(tmpdir(), "tear-cf-probes-emu-"))
  let main: string | undefined
  if (transform !== undefined) {
    // A planted bug: the transformed app, as its own module (imports are cached by path).
    main = join(dataDir, "worker.ts")
    writeFileSync(main, transform(await Bun.file(join(root, "probes", "worker.ts")).text()))
  }
  const host = cloudflare({
    wrangler: join(root, "wrangler.toml"),
    ...(main === undefined ? {} : { main }),
    runtime: effect({ patchBuiltins: true }),
  })
  const dispatcher = new SystemHostDispatcher(host.adapter, host.runtime)

  let T = TEAR_EPOCH_NS
  let id = 0
  let seq = 0n
  let conns = 0
  let queue: WireMessage[] = []
  let timers: Record<string, bigint | null> = {}
  const waiting = new Map<string, Waiter>()
  let failure: Error | null = null
  let outbound: OutboundHandler = () => Response.json({ error: "no outbound handler" }, { status: 502 })
  let pumping: Promise<void> | null = null

  const fail = (error: Error) => {
    failure ??= error
    queue = []
    for (const w of waiting.values()) w.reject(failure)
    waiting.clear()
  }

  const sockets = new Map<string, { frames: FrameQueue; accepted: boolean; refused: number | null; closed: boolean }>()
  const objects = new Set<string>()
  const handle = async (req: SystemRequest): Promise<SystemReply> => {
    const reply = await dispatcher.handle(++id, req)
    for (const n of reply.nodes) objects.add(n.name)
    timers = reply.timers
    for (const m of reply.out) route(m)
    if (!reply.ok) fail(new Error(`@anomaly/tear-cloudflare ${req.op} failed: ${reply.error.kind}: ${reply.error.message}`))
    return reply
  }

  const enqueue = (m: Message) => {
    queue.push({ ...m, seq: ++seq } as WireMessage)
    kick()
  }

  const route = (m: Message) => {
    const ws = sockets.get(m.conn)
    if (m.to === "client" && ws !== undefined) {
      if (m.kind === "ws-accept") ws.accepted = true
      else if (m.kind === "ws-message") ws.frames.push("text" in m.body ? m.body.text : frameText(bytesOf(m.body)))
      else if (m.kind === "ws-close") {
        ws.frames.push(`close:${m.code}:${m.reason}`)
        // A WebSocket client answers a close with its own, as Miniflare's (and a browser's) does.
        if (!ws.closed) queue.push({ conn: m.conn, from: "client", to: "worker", kind: "ws-close", code: m.code, reason: m.reason, seq: ++seq } as WireMessage)
        ws.closed = true
      }
      else if (m.kind === "reset") ws.frames.push("close:1006:")
      else if (m.kind === "response") ws.refused = m.status
      return
    }
    if (m.to === "client") {
      const w = waiting.get(m.conn)
      if (w === undefined) return
      waiting.delete(m.conn)
      if (m.kind === "response" && "body" in m) {
        w.resolve(new Response(m.status === 204 ? null : bytesOf(m.body), { status: m.status, headers: webHeaders(m.headers) }))
      } else if (m.kind === "reset") w.reject(new Error(m.reason))
      else w.reject(new Error(`unexpected ${m.kind} to client`))
      return
    }
    if (FAKES.has(m.to)) {
      // Only requests reach a fake service; a reset (the caller was evicted) is dropped.
      if (m.kind === "request") serveOutbound(m)
      return
    }
    queue.push({ ...m, seq: ++seq } as WireMessage)
  }

  const serveOutbound = (m: Extract<Message, { kind: "request" }>) => {
    const hasBody = m.body !== null && m.method !== "GET" && m.method !== "HEAD"
    const request = new Request(m.url, { method: m.method, headers: m.headers, body: hasBody ? bytesOf(m.body!) : undefined })
    const reply = (async () => {
      const res = await outbound(request)
      return { status: res.status, headers: headersOf(res.headers), text: await res.text() }
    })()
    reply.then(
      (res) => enqueue({ conn: m.conn, from: m.to, to: m.from, kind: "response", status: res.status, headers: res.headers, body: { text: res.text } }),
      (error) => enqueue({ conn: m.conn, from: m.to, to: m.from, kind: "reset", reason: String(error) }),
    )
  }

  // Delivers queued messages oldest first until none is left. Never awaits anything but the
  // dispatcher, so a fetch from the outbound handler is picked up by the running pump.
  const kick = () => {
    if (pumping !== null || queue.length === 0 || failure !== null) return
    pumping = (async () => {
      try {
        while (queue.length > 0 && failure === null) {
          const m = queue.shift()!
          await handle({ op: "turn", node: m.to, nowNs: T, deliver: m, schedules: {} })
        }
      } finally {
        pumping = null
      }
    })()
  }

  // Waits until nothing is queued or being delivered, letting settled handlers enqueue their replies.
  const idle = async () => {
    for (;;) {
      while (pumping !== null) await pumping
      await rawMacrotask()
      if (pumping === null && (queue.length === 0 || failure !== null)) return
      kick()
    }
  }

  const open = async (restart: boolean) => {
    const reply = await dispatcher.handle(++id, { op: "open", seed: 1n, nowNs: T, nodes: ["worker"], urls: URLS, dataDir, bug: null, restart })
    if (!reply.ok) throw new Error(`@anomaly/tear-cloudflare open failed: ${reply.error.kind}: ${reply.error.message}`)
    timers = reply.timers
  }

  try {
    await open(false)
  } catch (error) {
    await dispatcher.handle(++id, { op: "close" }).catch(() => {})
    rmSync(dataDir, { recursive: true, force: true })
    throw error
  }

  const driver: ProbeDriver = {
    fetch(path, init) {
      if (failure !== null) return Promise.reject(failure)
      const conn = `client/${++conns}`
      const method = (init?.method ?? "GET").toUpperCase()
      const text = textOf(init?.body)
      const response = new Promise<Response>((resolve, reject) => waiting.set(conn, { resolve, reject }))
      enqueue({
        conn,
        from: "client",
        to: "worker",
        kind: "request",
        method,
        url: URLS.worker + path,
        headers: headersOf(init?.headers),
        body: text === null ? (method === "GET" || method === "HEAD" ? null : { text: "" }) : { text },
      })
      return response
    },
    onOutbound(handler) {
      outbound = handler
    },
    async restart() {
      await idle()
      queue = []
      await open(true)
    },
    // Virtual time: every timer due before T + ms fires at its own time, in order.
    async sleep(ms) {
      await idle()
      const target = T + BigInt(Math.round(ms)) * MS
      for (let fired = 0; failure === null; fired++) {
        let next: [string, bigint] | null = null
        for (const [node, at] of Object.entries(timers)) {
          if (at !== null && at <= target && (next === null || at < next[1])) next = [node, at]
        }
        if (next === null) break
        if (fired > 1000) throw new Error(`timers keep firing before ${target}`)
        if (next[1] > T) T = next[1]
        await handle({ op: "turn", node: next[0], nowNs: T, timers: true, schedules: {} })
        await idle()
      }
      T = target
      if (failure !== null) throw failure
    },
    async websocket(path) {
      if (failure !== null) throw failure
      const conn = `client/${++conns}`
      const state = { frames: new FrameQueue(), accepted: false, refused: null as number | null, closed: false }
      sockets.set(conn, state)
      enqueue({ conn, from: "client", to: "worker", kind: "ws-open", url: URLS.worker + path, protocols: [] })
      await idle()
      if (failure !== null) throw failure
      if (!state.accepted) throw new Error(`no WebSocket from ${path}: ${state.refused ?? "no answer"}`)
      const sleep = (ms: number) => driver.sleep(ms)
      return {
        send: (data) =>
          enqueue({ conn, from: "client", to: "worker", kind: "ws-message", body: typeof data === "string" ? { text: data } : { bytes: Buffer.from(data).toString("base64") } }),
        close: (code, reason) => {
          state.closed = true
          enqueue({ conn, from: "client", to: "worker", kind: "ws-close", code, reason })
        },
        next: (timeoutMs) => state.frames.next(sleep, timeoutMs),
      }
    },
    // Hibernation is eviction: memory goes; storage and accepted WebSockets stay.
    async hibernate() {
      await idle()
      for (const node of objects) await handle({ op: "evict", node, nowNs: T })
    },
    async close() {
      try {
        await idle()
        await dispatcher.handle(++id, { op: "close" })
      } finally {
        rmSync(dataDir, { recursive: true, force: true })
      }
    },
  }
  return driver
}

export const cloudflareTarget = driverTarget("@anomaly/tear-cloudflare", () => openCloudflare())

// A fake virtual-clock ProbeDriver: sleep resolves at once (time is virtual), and
// requests take a few microtask turns, the way an emulated multi-node round trip does.

import type { OutboundHandler, ProbeDriver } from "../src/target.ts"

export interface FakeOptions {
  alarmFires?: boolean
  turns?: number
}

export function fakeDriver(options: FakeOptions = {}) {
  const turns = options.turns ?? 3
  const log: string[] = []
  const storage = new Map<string, unknown>()
  let virtualMs = 0
  let sleeps = 0
  let outbound: OutboundHandler = () => Response.json({}, { status: 502 })
  const pump = async () => {
    for (let i = 0; i < turns; i++) await Promise.resolve()
  }

  const driver: ProbeDriver = {
    async fetch(path) {
      await pump()
      const route = path.split("/").slice(2).join("/").split("?")[0]
      const query = new URL("http://x" + path).searchParams
      switch (route) {
        case "gate/pay": {
          log.push("A:enter")
          const res = await outbound(
            new Request("http://payments.tear.test/charge", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ seat: "12A", amount: 42 }),
            }),
          )
          const receipt = await res.json()
          log.push("A:fetched")
          storage.set("receipt", receipt)
          return Response.json({ status: res.status, receipt, log: [...log] })
        }
        case "gate/hit":
          log.push("B:enter")
          return Response.json({ log: [...log] })
        case "gate/log":
          return Response.json({ log: [...log], receipt: storage.get("receipt") ?? null })
        case "alarm/set": {
          const delta = Number(query.get("delta"))
          storage.set("alarm", virtualMs + delta)
          storage.set("setAt", virtualMs)
          return Response.json({ pending: true, scheduledIn: delta })
        }
        case "alarm/state": {
          const alarm = storage.get("alarm") as number | undefined
          if (options.alarmFires && alarm !== undefined && alarm <= virtualMs) {
            storage.delete("alarm")
            storage.set("runs", ((storage.get("runs") as number) ?? 0) + 1)
          }
          const pending = storage.get("alarm") as number | undefined
          return Response.json({
            pending: pending !== undefined,
            scheduledIn: pending === undefined ? null : pending - (storage.get("setAt") as number),
            alarmRuns: storage.get("runs") ?? 0,
            alarmSawPending: storage.has("runs") ? false : null,
          })
        }
      }
      return Response.json({ error: "not found" }, { status: 404 })
    },
    onOutbound(handler) {
      outbound = handler
    },
    async restart() {},
    async sleep(ms) {
      sleeps += 1
      virtualMs += ms
    },
    async websocket() {
      throw new Error("the fake driver has no WebSockets")
    },
    async hibernate() {},
    async close() {},
  }
  return { driver, log, sleeps: () => sleeps, virtualMs: () => virtualMs }
}

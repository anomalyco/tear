import { describe, expect, test } from "bun:test";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { MS, T, drive, json, msg, ok } from "./helpers.ts";

/**
 * A server that stamps ids and times on everything: request ids from crypto.randomUUID, jitter
 * from Math.random, a UUIDv7 per session, and a debounced flush on a timer.
 */
function app() {
  return js<{ log: string[] }, { kind: "flush" }>({
    runtime: builtins(),
    start: (ctx) => {
      const log: string[] = [];
      let pending: ReturnType<typeof setTimeout> | null = null;
      Bun.serve({
        fetch: async (req) => {
          const id = crypto.randomUUID();
          const jitter = Math.floor(Math.random() * 100);
          log.push(`${new Date().toISOString()} ${req.method} ${new URL(req.url).pathname} ${id}`);
          ctx.emit("handled", { id, jitter, at: performance.now() });
          if (pending === null) pending = setTimeout(() => (log.push(`flush@${performance.now()}`), (pending = null)), 10 + jitter);
          const upstream = await fetch("http://llm.tear.test/v1/chat", { method: "POST", body: JSON.stringify({ id, v7: Bun.randomUUIDv7() }) });
          return Response.json({ id, jitter, upstream: await upstream.text() });
        },
      });
      return { log };
    },
    act: (a) => a.log.length,
    observe: (a) => ({ log: a.log }),
  });
}

async function trial(seed: bigint) {
  const h = drive(app(), "server");
  const replies: unknown[] = [];
  const keep = <R>(r: R) => (replies.push(json(r)), r);
  keep(ok(await h.open({ seed })));
  keep(ok(await h.deliver(msg.request("client/0", "client", "server", "POST", "http://server.tear.test/a", "{}"))));
  keep(ok(await h.deliver(msg.response("server/0", "llm", "server", "first"))));
  keep(ok(await h.deliver(msg.request("client/1", "client", "server", "POST", "http://server.tear.test/b", "{}"))));
  const pending = keep(ok(await h.deliver(msg.response("server/1", "llm", "server", "second"))));
  keep(ok(await h.timers(pending.nextTimerNs ?? T + MS)));
  const snap = keep(ok(await h.settle()));
  ok(await h.close());
  return { replies, snap: json(snap.result) };
}

describe("determinism", () => {
  test("two trials with one seed produce identical out, events, timers and ids; another seed differs", async () => {
    const a = await trial(1234n);
    const b = await trial(1234n);
    const c = await trial(99n);
    expect(b.replies).toEqual(a.replies);
    expect(JSON.stringify(c.replies)).not.toBe(JSON.stringify(a.replies));
    const log = a.snap.log as string[];
    expect(log[0]).toStartWith("2026-01-01T00:00:00.000Z POST /a ");
    expect(log.at(-1)).toMatch(/^flush@\d+$/);
    // The upstream request bodies carry the seeded ids.
    const turn = a.replies[1] as { out: { body: { text: string } }[]; events: { name: string; data: { id: string } }[] };
    const out = turn.out;
    expect(turn.events.map((e) => e.name)).toEqual(["handled"]);
    expect(turn.events[0]!.data.id).toBe(JSON.parse(out[0]!.body.text).id);
    expect(JSON.parse(out[0]!.body.text).id).toMatch(/^[0-9a-f-]{36}$/);
  });
});

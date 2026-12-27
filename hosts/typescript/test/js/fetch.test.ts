import { afterEach, describe, expect, test } from "bun:test";
import { js } from "../../src/js/index.ts";
import { bodyOf, bytesOf } from "../../src/js/body.ts";
import { builtins } from "../../src/builtins/index.ts";
import { drive, failed, json, msg, ok } from "./helpers.ts";

type A = { kind: string; [k: string]: unknown };

/** A plain client: each action is ordinary `fetch` code, results land in `seen`. */
function client() {
  const seen: unknown[] = [];
  const aborts = new Map<string, AbortController>();
  const host = js<{ seen: unknown[] }, A>({
    runtime: builtins(),
    start: () => ({ seen }),
    act: (app, a) => {
      const record = (p: Promise<unknown>) =>
        p.then((v) => app.seen.push(["ok", v]), (e: Error) => app.seen.push(["error", e.name, e.message]));
      switch (a.kind) {
        case "json":
          record(
            fetch("http://server.tear.test/session/s1/message", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ text: "hi" }),
            }).then(async (r) => [r.status, await r.json()]),
          );
          return "sent";
        case "sse":
          record(
            (async () => {
              const r = await fetch("http://server.tear.test/event");
              const reader = r.body!.getReader();
              const dec = new TextDecoder();
              for (;;) {
                const { done, value } = await reader.read();
                if (done) return "ended";
                app.seen.push(["chunk", dec.decode(value)]);
              }
            })(),
          );
          return "listening";
        case "sse-cancel":
          record(
            (async () => {
              const r = await fetch("http://server.tear.test/event");
              const reader = r.body!.getReader();
              await reader.read();
              await reader.cancel("user closed the panel");
              return "cancelled";
            })(),
          );
          return "listening";
        case "abortable": {
          const ac = new AbortController();
          aborts.set(a.name as string, ac);
          record(fetch("http://server.tear.test/slow", { signal: ac.signal }).then((r) => r.text()));
          return "sent";
        }
        case "abort":
          aborts.get(a.name as string)!.abort();
          return "aborted";
        case "elsewhere":
          record(fetch("https://example.com/api"));
          return "sent";
        case "seen":
          return app.seen.splice(0);
      }
      return null;
    },
    observe: (_app, ctx) => ({ inFlight: ctx.inFlight }),
  });
  return drive(host, "client");
}

let current: ReturnType<typeof client> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

describe("js(): fetch to a peer becomes a switch message", () => {
  test("a JSON request goes out as a request message; the response resolves the fetch", async () => {
    const h = (current = client());
    ok(await h.open());
    const sent = ok(await h.act({ kind: "json" }));
    expect(json(sent.out)).toEqual([
      {
        conn: "client/0",
        from: "client",
        to: "server",
        kind: "request",
        method: "POST",
        url: "http://server.tear.test/session/s1/message",
        headers: { "content-type": "application/json" },
        body: { text: '{"text":"hi"}' },
      },
    ]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 1 });
    ok(await h.deliver(msg.response("client/0", "server", "client", '{"ok":true}')));
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    expect(ok(await h.act({ kind: "seen" })).result).toEqual([["ok", [200, { ok: true }]]]);
  });

  test("a streamed response is a ReadableStream fed by chunk and end", async () => {
    const h = (current = client());
    ok(await h.open());
    ok(await h.act({ kind: "sse" }));
    ok(await h.deliver(msg.streamHead("client/0", "server", "client")));
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    ok(await h.deliver(msg.chunk("client/0", "server", "client", "data: 1\n\n")));
    ok(await h.deliver(msg.chunk("client/0", "server", "client", "data: 2\n\n")));
    ok(await h.deliver(msg.end("client/0", "server", "client")));
    expect(ok(await h.act({ kind: "seen" })).result).toEqual([
      ["chunk", "data: 1\n\n"],
      ["chunk", "data: 2\n\n"],
      ["ok", "ended"],
    ]);
  });

  test("an incoming reset rejects a waiting fetch and errors an open stream", async () => {
    const h = (current = client());
    ok(await h.open());
    ok(await h.act({ kind: "json" }));
    ok(await h.act({ kind: "sse" }));
    ok(await h.deliver(msg.streamHead("client/1", "server", "client")));
    ok(await h.deliver(msg.reset("client/0", "server", "client", "cut")));
    ok(await h.deliver(msg.reset("client/1", "server", "client", "cut")));
    expect(ok(await h.act({ kind: "seen" })).result).toEqual([
      ["error", "TypeError", "fetch failed: server reset the connection (cut)"],
      ["error", "TypeError", "fetch failed: server reset the connection (cut)"],
    ]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
  });

  test("cancelling a streamed body's ReadableStream sends reset", async () => {
    const h = (current = client());
    ok(await h.open());
    ok(await h.act({ kind: "sse-cancel" }));
    ok(await h.deliver(msg.streamHead("client/0", "server", "client")));
    const r = ok(await h.deliver(msg.chunk("client/0", "server", "client", "data: 1\n\n")));
    expect(json(r.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "reset", reason: "cancelled" }]);
    expect(ok(await h.act({ kind: "seen" })).result).toEqual([["ok", "cancelled"]]);
  });

  test("aborting the fetch's AbortSignal sends reset and rejects with the abort reason", async () => {
    const h = (current = client());
    ok(await h.open());
    ok(await h.act({ kind: "abortable", name: "a" }));
    expect(ok(await h.settle()).result).toEqual({ inFlight: 1 });
    const aborted = ok(await h.act({ kind: "abort", name: "a" }));
    expect(json(aborted.out)).toEqual([{ conn: "client/0", from: "client", to: "server", kind: "reset", reason: "aborted" }]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    expect(ok(await h.act({ kind: "seen" })).result).toEqual([["error", "AbortError", "The operation was aborted."]]);
    // A late response on the reset connection is dropped.
    ok(await h.deliver(msg.response("client/0", "server", "client", "late")));
    expect(ok(await h.act({ kind: "seen" })).result).toEqual([]);
  });

  test("fetch to an address outside open's urls fails the step as unhooked-traffic, even when the app catches it", async () => {
    const h = (current = client());
    ok(await h.open());
    const r = failed(await h.act({ kind: "elsewhere" }));
    expect(r.error.kind).toBe("unhooked-traffic");
    expect(r.error.message).toContain("fetch to GET https://example.com/api");
    expect(r.out).toEqual([]);
  });
});

describe("js(): message bodies", () => {
  test("a leading UTF-8 BOM is kept byte for byte", () => {
    const bom = new Uint8Array([0xef, 0xbb, 0xbf, 0x61]);
    const body = bodyOf(bom);
    expect(body).toEqual({ text: "\uFEFFa" });
    expect([...bytesOf(body)]).toEqual([...bom]);
  });
});

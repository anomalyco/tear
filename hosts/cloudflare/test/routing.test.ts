/**
 * The Worker routes to Durable Objects in-band: a stub's `fetch` is a request message from
 * `worker` to `do:<Class>/<name>`, and the node is reported (once) when its stub is first made.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { Rig, fixtureHost } from "./helpers.ts";

let rig: Rig | null = null;
afterEach(async () => {
  await rig?.close();
  rig = null;
});

describe("routing", () => {
  test("a stub request goes through the switch to a dynamic node reported in nodes", async () => {
    rig = new Rig(fixtureHost());
    const open = await rig.open();
    expect(open.ok).toBe(true);
    expect(rig.platform.nodes()).toEqual([{ name: "worker" }]);
    const c = rig.send("/counter/a/incr");
    const first = await rig.next();
    expect(first.ok).toBe(true);
    // The Worker's turn made the stub (the node) and sent the request to it.
    expect(first.nodes).toEqual([{ name: "do:Counter/a" }]);
    expect(first.out).toEqual([
      expect.objectContaining({ from: "worker", to: "do:Counter/a", kind: "request", method: "POST", url: "http://do.internal/incr" }),
    ]);
    // The object isn't instantiated until its first event is delivered.
    expect(rig.platform.inspect("do:Counter/a")!.instantiated).toBe(false);
    await rig.run();
    expect(rig.response(c)).toEqual({ status: 200, text: '{"n":1}' });
    const c2 = rig.send("/counter/a/incr");
    const replies = await rig.run();
    expect(replies.flatMap((r) => r.nodes)).toEqual([]);
    expect(rig.response(c2)!.text).toBe('{"n":2}');
    expect(rig.nodes).toEqual(["do:Counter/a"]);
    // A second name is a second node, with its own storage.
    const c3 = rig.send("/counter/b/incr");
    await rig.run();
    expect(rig.response(c3)!.text).toBe('{"n":1}');
    expect(rig.nodes).toEqual(["do:Counter/a", "do:Counter/b"]);
    expect(rig.platform.storageFile("do:Counter/a").get("n")).toBe(2);
    expect(rig.platform.storageFile("do:Counter/a").path.replace(/\\/g, "/")).toEndWith("/do/Counter/a.sqlite");
  });

  test("vars and extra env reach the Worker; newUniqueId is seeded by the trial", async () => {
    const ids = async (seed: bigint) => {
      const r = new Rig(fixtureHost());
      await r.open(seed);
      const hello = r.send("/hello", "GET");
      const u = r.send("/unique", "GET");
      await r.run();
      const out = { hello: r.response(hello)!.text, ids: JSON.parse(r.response(u)!.text) };
      await r.close();
      return out;
    };
    const a = await ids(7n);
    expect(a.hello).toBe("hi");
    expect(a.ids.a).toMatch(/^[0-9a-f]{64}$/);
    expect(a.ids.a).not.toBe(a.ids.b);
    expect(await ids(7n)).toEqual(a);
    expect((await ids(8n)).ids.a).not.toBe(a.ids.a);
  });

  test("act on the Worker: pending while the object answers, then done", async () => {
    rig = new Rig(fixtureHost());
    await rig.open();
    const act = await rig.handle({ op: "act", node: "worker", nowNs: rig.T, action: { path: "/counter/x/incr", method: "POST" }, schedules: {} });
    expect(act.ok && "pending" in act).toBe(true);
    const replies = await rig.run();
    expect(replies.flatMap((r) => r.done)).toEqual([{ id: act.id, result: { status: 200, body: { n: 1 } } }]);
  });

  test("a request to an address outside open.urls fails as unhooked-traffic", async () => {
    rig = new Rig(fixtureHost({ env: () => ({ PAYMENTS_URL: "http://evil.test" }) }));
    await rig.open();
    rig.send("/probe/p/fetch?tag=A");
    const replies = await rig.run();
    const failed = replies.find((r) => !r.ok);
    expect(failed).toBeDefined();
    expect(!failed!.ok && failed!.error).toEqual({
      kind: "unhooked-traffic",
      message: "do:Probe/p sent a request to http://evil.test/charge, which isn't a node or fake service of the system (open.urls)",
    });
  });
});

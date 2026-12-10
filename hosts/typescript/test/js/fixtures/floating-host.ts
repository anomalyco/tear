/**
 * Two in-process hosts (like the example's in-process harness), each on its own builtins()
 * runtime; one leaves a rejection unhandled. Prints what each request replied, as JSON.
 */
import { js } from "../../../src/js/index.ts";
import { builtins } from "../../../src/builtins/index.ts";
import { type SystemReply, TEAR_EPOCH_NS as T, raw } from "../../../src/system/index.ts";
const rawDelay = (ms: number) => new Promise<void>((r) => raw.setTimeout(r, ms));

type A = { kind: string };
const make = () =>
  js<null, A>({
    runtime: builtins(),
    start: () => null,
    act: (_app, a) => {
      if (a.kind === "floating") void Promise.reject(new Error("floating boom"));
      // Rejected by work tear can't see, after the request replied: the next request fails.
      if (a.kind === "late") raw.setTimeout(() => void Promise.reject(new Error("late boom")), 0);
      return "ok";
    },
  });

const brief = (r: SystemReply) => (r.ok ? { ok: true } : { ok: false, error: r.error });
const client = make().dispatcher();
const server = make().dispatcher();
let id = 1;
const open = (d: typeof client, node: string) =>
  d.handle(id++, { op: "open", seed: 1n, nowNs: T, nodes: [node], urls: {}, dataDir: "/tmp", bug: null, restart: false });
const act = (d: typeof client, node: string, kind: string) => d.handle(id++, { op: "act", node, nowNs: T, action: { kind }, schedules: {} });

const before = process.listenerCount("unhandledRejection");
await open(client, "client");
await open(server, "server");
const out: Record<string, unknown> = {};
out["floating"] = brief(await act(server, "server", "floating"));
out["siblingSettle"] = brief(await client.handle(id++, { op: "settle", node: "client", nowNs: T }));
out["siblingAct"] = brief(await act(client, "client", "noop"));
out["sameNodeNext"] = brief(await act(server, "server", "noop"));
await act(server, "server", "late");
await rawDelay(10);
out["late"] = brief(await act(server, "server", "noop"));
out["afterLate"] = brief(await act(server, "server", "noop"));
await client.handle(id++, { op: "close" });
let failedCycles = 0;
for (let i = 0; i < 10; i++) {
  await server.handle(id++, { op: "close" });
  await open(server, "server");
  if (!(await act(server, "server", "floating")).ok) failedCycles++;
}
await server.handle(id++, { op: "close" });
await open(server, "server");
out["fresh"] = brief(await act(server, "server", "noop"));
await server.handle(id++, { op: "close" });
out["listenersGrew"] = process.listenerCount("unhandledRejection") - before;
out["cyclesFailed"] = failedCycles;
console.log(JSON.stringify(out));

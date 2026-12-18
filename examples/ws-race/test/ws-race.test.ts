/**
 * The planted WebSocket race, end to end. In process: both hosts behind their dispatchers, with
 * the deliveries ordered by hand, show the two orders of the race against the test's own
 * `choices`, `reply` and `check`. Then the real `tear test` (`TEAR_BIN`, else a release build
 * in the repository's `target`, else `tear` on PATH): the race is found with `--schedule pct`,
 * shrinks to one action and one switch decision (the lobby bot's `ws-message` delivered before
 * the join's response), replays 10/10, runs the same twice, and the fixed app passes 200 runs.
 */
import { describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TestFailure, type CheckWorld } from "@anomaly/tear/mbt";
import { type Message, type SystemReply, type SystemRequest, TEAR_EPOCH_NS, type WireMessage } from "@anomaly/tear/host/system";
import room, { type Act } from "../room.system.ts";
import { USER, clientHost, type ClientSnap } from "../hosts/client.ts";
import { serverHost, type ServerSnap } from "../hosts/server.ts";

const ROOT = join(import.meta.dir, "..");
const URLS = { client: "http://client.tear.test", server: "http://server.tear.test" };

type Snapshots = Record<string, unknown>;
type RoomWorld = CheckWorld<undefined, typeof room.hosts>;

/** The world `choices` and `check` read: the two snapshots; the harness drives the hosts itself. */
function world(snapshots: Snapshots): RoomWorld {
  const unused = (): never => {
    throw new Error("the in-process harness acts on the hosts, not through the world");
  };
  return {
    state: undefined,
    step: 0,
    seed: 1n,
    nowNs: TEAR_EPOCH_NS,
    snapshots,
    apps: {},
    calls: [],
    events: [],
    hosts: { client: { send: unused }, server: { send: unused } },
    services: {},
    env: { hold: unused, release: unused, advance: unused, cut: unused, restart: unused, evict: unused },
    emit: unused,
    collect: unused,
  };
}

/** The identity a hook's failure reports; `undefined` when it passes. */
function failureOf(run: () => unknown): TestFailure | undefined {
  try {
    run();
    return undefined;
  } catch (err) {
    if (err instanceof TestFailure) return err;
    throw err;
  }
}

/** The test's own check over these snapshots; it throws its TestFailure. */
function check(snapshots: Snapshots): void {
  room.check?.(world(snapshots));
}

/** The failure the test's check throws for these snapshots. */
function checkFailure(snapshots: Snapshots): TestFailure {
  const failure = failureOf(() => check(snapshots));
  if (failure === undefined) throw new Error("the check passed");
  return failure;
}

/** The actions the test offers for these snapshots, as `client/<kind>`. */
function offered(snapshots: Snapshots): string[] {
  return room.choices(world(snapshots)).map((c) => ("action" in c ? `client/${c.action.client.kind}` : c.name));
}

describe("the test declaration", () => {
  test("room.system.ts names both hosts, the link and its test", () => {
    expect(room.kind).toBe("tear-test");
    expect(Object.keys(room.hosts)).toEqual(["client", "server"]);
    expect(room.links).toEqual({ client: ["server"] });
    expect(room.id).toBe("ws-room");
    expect(room.bug).toBe("ws-stale-presence");
  });

  test("reply holds every client send to its acknowledgement", () => {
    const sent = { id: "client#1", step: 1, host: "client", action: { kind: "join" } } as const;
    expect(failureOf(() => room.reply?.(world({}), sent, { sent: true }))).toBeUndefined();
    const failure = failureOf(() => room.reply?.(world({}), sent, { sent: false }));
    expect(failure?.failure.name).toBe("sent");
  });
});

/** Both hosts in this process, and a hand-ordered switch between them. */
async function pair(bug: string | null) {
  const dir = mkdtempSync(join(tmpdir(), "tear-ws-race-"));
  const hosts = { client: clientHost.dispatcher(), server: serverHost.dispatcher() };
  let id = 0;
  let seq = 0n;
  const queue: Message[] = [];
  const ok = (r: SystemReply) => {
    if (!r.ok) throw new Error(`${r.error.kind}: ${r.error.message}`);
    queue.push(...r.out);
    return r;
  };
  const send = async (node: "client" | "server", request: SystemRequest) => ok(await hosts[node].handle(++id, request));
  const deliver = (m: Message) =>
    send(m.to as "client" | "server", { op: "turn", node: m.to, nowNs: TEAR_EPOCH_NS, deliver: { ...m, seq: ++seq } as WireMessage, schedules: {} });
  /** Delivers queued messages, oldest first, except that `first` (a predicate) jumps the queue once. */
  const settle = async (first?: (m: Message) => boolean) => {
    let jumped = false;
    while (queue.length > 0) {
      let i = 0;
      if (first !== undefined && !jumped) {
        const j = queue.findIndex(first);
        if (j >= 0 && queue.some((m, k) => k < j && m.to === queue[j]!.to)) {
          i = j;
          jumped = true;
        }
      }
      const [m] = queue.splice(i, 1);
      await deliver(m!);
    }
  };
  for (const node of ["server", "client"] as const) {
    await send(node, { op: "open", seed: 1n, nowNs: TEAR_EPOCH_NS, nodes: [node], urls: URLS, dataDir: join(dir, node), bug, restart: false });
  }
  await settle();
  const observe = async () => {
    const out: Snapshots = {};
    for (const node of ["client", "server"] as const) {
      out[node] = (await send(node, { op: "settle", node, nowNs: TEAR_EPOCH_NS }) as { result?: unknown }).result;
    }
    return out;
  };
  const act = async (action: Act["client"]) => send("client", { op: "act", node: "client", nowNs: TEAR_EPOCH_NS, action, schedules: {} });
  const joinRoom = async () => act({ kind: "join" });
  const leaveRoom = async () => act({ kind: "leave" });
  const say = async (text: string) => act({ kind: "say", text });
  const close = async () => {
    await hosts.client.handle(++id, { op: "close" });
    await hosts.server.handle(++id, { op: "close" });
    rmSync(dir, { recursive: true, force: true });
  };
  return { settle, observe, join: joinRoom, leave: leaveRoom, say, close };
}

const botFirst = (m: Message) => m.kind === "ws-message" && "body" in m && "text" in m.body && m.body.text.includes('"rev":2');

describe("the race, in process", () => {
  test("choices read the client's real view; delivered as sent, the buggy client agrees with the room", async () => {
    const p = await pair("ws-stale-presence");
    const before = await p.observe();
    expect(offered(before)).toEqual(["client/join", "client/say"]);
    await p.join();
    await p.settle();
    const after = await p.observe();
    expect(offered(after)).toEqual(["client/leave", "client/say"]);
    expect((after.client as ClientSnap).members).toEqual([USER, "lobby-bot"]);
    expect((after.server as ServerSnap).members).toEqual([USER, "lobby-bot"]);
    check(after);
    await p.say("hi");
    await p.settle();
    const chat = await p.observe();
    expect((chat.client as ClientSnap).transcript).toEqual([`${USER}: hi`]);
    expect((chat.server as ServerSnap).transcript).toEqual([`${USER}: hi`]);
    check(chat);
    await p.close();
  });

  test("with the bot's update first, the buggy client shows the join response's older room and the check fails", async () => {
    const p = await pair("ws-stale-presence");
    await p.join();
    await p.settle(botFirst);
    const snap = await p.observe();
    expect((snap.client as ClientSnap).members).toEqual([USER]);
    expect((snap.server as ServerSnap).members).toEqual([USER, "lobby-bot"]);
    const failure = checkFailure(snap);
    expect(failure.failure.name).toBe("presence-agrees");
    expect(failure.failure.expected).toEqual([USER, "lobby-bot"]);
    expect(failure.failure.observed).toEqual([USER]);
    await p.close();
  });

  test("the fixed client ignores the older revision in either order", async () => {
    const p = await pair(null);
    await p.join();
    await p.settle(botFirst);
    const snap = await p.observe();
    expect((snap.client as ClientSnap).members).toEqual([USER, "lobby-bot"]);
    check(snap);
    await p.leave();
    await p.settle(botFirst);
    const left = await p.observe();
    expect((left.client as ClientSnap).members).toEqual([]);
    expect((left.server as ServerSnap).members).toEqual([]);
    check(left);
    await p.close();
  });
});

/** Whether `bin` is a tear that runs systems (`tear test <FILE.system.ts>`): an older one doesn't. */
function runsSystems(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 && r.stdout.toString().includes(".system.ts");
  } catch {
    return false;
  }
}

/**
 * The tear to run: `TEAR_BIN` as given, else the repository's own build, else `tear` on PATH, as
 * long as it runs systems. None of them: the real-binary test is skipped.
 */
function findTear(): string | null {
  const env = process.env["TEAR_BIN"];
  if (env !== undefined && env !== "") return env;
  const candidates = ["target/release", "target/debug"].map((dir) => join(ROOT, "..", "..", dir, "tear")).filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(runsSystems) ?? null;
}

const TEAR = findTear();

interface Report {
  status: string;
  failure?: {
    origin: { operator: string };
    kind: { kind: string; name?: string };
    replayToken?: string;
    steps: { tag: string; streams?: { stream: string; decisions: { pick: number; among: string[] }[] }[] }[];
  } | null;
  twice?: { same: boolean };
}

function tear(args: string[]): { code: number; report: Report } {
  const bin = TEAR!;
  const r = Bun.spawnSync([bin, "test", "room.system.ts", ...args, "--json"], { cwd: ROOT, stdout: "pipe", stderr: "pipe" });
  const text = r.stdout.toString();
  try {
    return { code: r.exitCode ?? -1, report: JSON.parse(text) as Report };
  } catch {
    throw new Error(`tear ${args.join(" ")} printed no report:\n${text}\n${r.stderr.toString()}`);
  }
}

describe.skipIf(TEAR === null)("the race under the real tear test", () => {
  test(
    "found with pct, shrunk to one switch decision (the ws-message first), replayed 10/10 and twice; the fixed app passes 200 runs",
    () => {
      const found = tear(["--plant-bug", "--schedule", "pct", "--runs", "200"]);
      expect(found.code).toBe(1);
      expect(found.report.status).toBe("fail");
      const f = found.report.failure!;
      expect(f.kind.kind).toBe("assert");
      expect(f.kind.name).toBe("presence-agrees");
      expect(f.origin.operator.startsWith("assert:presence-agrees")).toBe(true);
      expect(f.steps.map((s) => s.tag)).toEqual(["client/join"]);
      const decisions = f.steps.flatMap((s) => s.streams ?? []).flatMap((s) => s.decisions.map((d) => ({ stream: s.stream, label: d.among[d.pick] })));
      expect(decisions).toEqual([{ stream: "switch", label: "server>client:ws-message WS /ws?name" }]);

      const token = f.replayToken!;
      const fingerprint = (r: { code: number; report: Report }) => JSON.stringify({ code: r.code, status: r.report.status, operator: r.report.failure?.origin.operator, steps: r.report.failure?.steps });
      const first = tear(["--plant-bug", "--replay", token]);
      expect(first.code).toBe(1);
      expect(first.report.status).toBe("fail");
      expect(first.report.failure?.origin.operator).toBe(f.origin.operator);
      for (let i = 1; i < 10; i++) expect(fingerprint(tear(["--plant-bug", "--replay", token]))).toBe(fingerprint(first));

      expect(tear(["--plant-bug", "--replay", token, "--twice"]).report.twice?.same).toBe(true);
      const fixed = tear(["--schedule", "pct", "--runs", "200"]);
      expect(fixed.code).toBe(0);
      expect(fixed.report.status).toBe("pass");
      expect(fixed.report.failure).toBeNull();
      expect(tear(["--schedule", "pct", "--runs", "20", "--twice"]).report.twice?.same).toBe(true);
    },
    300_000,
  );
});

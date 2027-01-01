/** A hand-driven switch around one `browser()` host: the tests play its peers. */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Message, type SystemHostDispatcher, type SystemReply, type SystemRequest, TEAR_EPOCH_NS, type WireMessage, encodeSystemReply } from "@tear/host/system";
import { sharedBrowser } from "../src/index.ts";

export const EPOCH = TEAR_EPOCH_NS;
export const MS = 1_000_000n;
/** A data directory for test trials (the browser host writes nothing to it). */
export const DATA_DIR = join(tmpdir(), "tear-browser-test-data");
export const URLS = { web: "http://web.tear.test", server: "http://server.tear.test" };

export type OkReply = Extract<SystemReply, { ok: true }> & { result?: unknown };

export interface Harness {
  now: bigint;
  /** Every message the page sent, in order. */
  readonly sent: Message[];
  open(opts?: { seed?: bigint; recordDir?: string; restart?: boolean; node?: string }): Promise<OkReply>;
  act(action: unknown, at?: bigint): Promise<SystemReply>;
  timers(at: bigint): Promise<OkReply>;
  deliver(m: { readonly conn: string; readonly kind: string; readonly [k: string]: unknown }, at?: bigint): Promise<OkReply>;
  /** `deliver`, its reply as it came (a failure included). */
  deliverRaw(m: { readonly conn: string; readonly kind: string; readonly [k: string]: unknown }, at?: bigint): Promise<SystemReply>;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  observe<T = any>(): Promise<T>;
  close(): Promise<void>;
}

export function ok(r: SystemReply): OkReply {
  if (!r.ok) throw new Error(`${r.error.kind}: ${r.error.message}`);
  return r as OkReply;
}

/** Every reply must survive the wire, as tear reads it: a value the protocol can't carry fails here. */
function sent(r: SystemReply): SystemReply {
  encodeSystemReply(r);
  return r;
}

export function harness(host: { dispatcher(): SystemHostDispatcher }): Harness {
  const inner = host.dispatcher();
  const d = { handle: async (id: number, req: SystemRequest) => sent(await inner.handle(id, req)) };
  let id = 0;
  let seq = 0n;
  let node = "web";
  const h: Harness = {
    now: EPOCH,
    sent: [],
    async open(opts = {}) {
      node = opts.node ?? "web";
      h.now = EPOCH;
      const req: SystemRequest = {
        op: "open",
        seed: opts.seed ?? 1n,
        nowNs: h.now,
        nodes: [node],
        urls: { ...URLS, [node]: `http://${node}.tear.test` },
        dataDir: DATA_DIR,
        ...(opts.recordDir === undefined ? {} : { recordDir: opts.recordDir }),
        bug: null,
        restart: opts.restart ?? false,
      };
      const r = ok(await d.handle(++id, req));
      h.sent.push(...r.out);
      return r;
    },
    async act(action, at) {
      if (at !== undefined) h.now = at;
      const r = await d.handle(++id, { op: "act", node, nowNs: h.now, action, schedules: {} });
      h.sent.push(...r.out);
      return r;
    },
    async timers(at) {
      h.now = at;
      const r = ok(await d.handle(++id, { op: "turn", node, nowNs: h.now, timers: true, schedules: {} }));
      h.sent.push(...r.out);
      return r;
    },
    async deliver(m, at) {
      return ok(await h.deliverRaw(m, at));
    },
    async deliverRaw(m, at) {
      if (at !== undefined) h.now = at;
      const wire = { from: "server", ...m, to: node, seq: ++seq } as unknown as WireMessage;
      const r = await d.handle(++id, { op: "turn", node, nowNs: h.now, deliver: wire, schedules: {} });
      h.sent.push(...r.out);
      return r;
    },
    async observe<T>() {
      const r = ok(await d.handle(++id, { op: "settle", node, nowNs: h.now }));
      return r.result as T;
    },
    async close() {
      ok(await d.handle(++id, { op: "close" }));
      h.sent.length = 0;
    },
  };
  return h;
}

let beforeShimTail: Promise<unknown> = Promise.resolve();

/** Runs `script` before tear's own in every page that `run` opens. Serialized across concurrent callers. */
export function beforeShim<T>(script: string, run: () => Promise<T>): Promise<T> {
  const next = beforeShimTail.then(async () => {
    const chromium = await sharedBrowser();
    const { newContext } = chromium;
    chromium.newContext = async (options) => {
      const context = await newContext.call(chromium, options);
      await context.addInitScript({ content: script });
      return context;
    };
    try {
      return await run();
    } finally {
      chromium.newContext = newContext;
    }
  });
  beforeShimTail = next.catch(() => {});
  return next;
}

/** Lists running processes with (pid, ppid, command line) on Unix and Windows. */
export function listProcesses(): { pid: number; ppid: number; args: string }[] {
  const out =
    process.platform === "win32"
      ? Bun.spawnSync(
          [
            "powershell",
            "-NoProfile",
            "-Command",
            'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId) $($_.CommandLine)" }',
          ],
          { stdout: "pipe" },
        ).stdout.toString()
      : Bun.spawnSync(["ps", "-eo", "pid=,ppid=,args="], { stdout: "pipe" }).stdout.toString();
  return out
    .split(/\r?\n/)
    .map((l) => /^\s*(\d+)\s+(\d+)\s*(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => ({ pid: Number(m[1]), ppid: Number(m[2]), args: m[3]! }));
}

/** Chromium browser processes (the ones Playwright drives over a pipe) whose parent is this process. */
export function chromiumProcesses(parentPid: number = process.pid): number[] {
  return listProcesses()
    .filter((r) => r.ppid === parentPid && r.args.includes("--remote-debugging-pipe"))
    .map((r) => r.pid);
}

/** Every headless-shell process on the machine started by this process, its children included. */
export function chromiumTree(): number[] {
  const rows = listProcesses();
  const mine = new Set<number>([process.pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) if (!mine.has(r.pid) && mine.has(r.ppid)) {
      mine.add(r.pid);
      grew = true;
    }
  }
  return rows.filter((r) => r.pid !== process.pid && mine.has(r.pid) && /headless_shell|chrome/.test(r.args)).map((r) => r.pid);
}

export async function waitFor(check: () => boolean, ms = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < ms) {
    if (check()) return true;
    await Bun.sleep(25);
  }
  return check();
}

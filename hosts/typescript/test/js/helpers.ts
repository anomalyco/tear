/**
 * Drives one `js()` host the way tear does: every request and reply goes over the wire format,
 * and messages are numbered the way the switch numbers them.
 */
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { type JsHost, rawNet } from "../../src/js/index.ts";
import {
  type Message,
  type SystemReply,
  type SystemRequest,
  TEAR_EPOCH_NS,
  type WireMessage,
  decodeSystemReply,
  decodeSystemRequest,
  encodeSystemReply,
  encodeSystemRequest,
} from "../../src/system/index.ts";

export const T = TEAR_EPOCH_NS;
export const MS = 1_000_000n;

export type Ok = Extract<SystemReply, { ok: true }> & { readonly result?: unknown; readonly pending?: true };

export function ok(reply: SystemReply): Ok {
  if (!reply.ok) throw new Error(`expected ok, got ${reply.error.kind}: ${reply.error.message}`);
  return reply as Ok;
}

export function failed(reply: SystemReply): Extract<SystemReply, { ok: false }> {
  if (reply.ok) throw new Error(`expected a failure, got ok: ${JSON.stringify(reply, (_k, v) => (typeof v === "bigint" ? String(v) : v))}`);
  return reply;
}

export const URLS = {
  client: "http://client.tear.test",
  server: "http://server.tear.test",
  llm: "http://llm.tear.test",
};

export function drive(host: JsHost<any, any, any>, node: string) {
  const dispatcher = host.dispatcher();
  let id = 1;
  let seq = 0n;
  let now = T;
  const send = async (request: SystemRequest): Promise<SystemReply> => {
    const decoded = decodeSystemRequest(encodeSystemRequest(id++, request));
    const reply = await dispatcher.handle(decoded.id, decoded.request);
    return decodeSystemReply(encodeSystemReply(reply));
  };
  const number = (m: Message): WireMessage => ({ ...m, seq: ++seq });
  return {
    host,
    dispatcher,
    send,
    number,
    get now() {
      return now;
    },
    open: (opts: { seed?: bigint; bug?: string | null; urls?: Record<string, string>; dataDir?: string; sharedDir?: string; recordDir?: string; restart?: boolean } = {}) => {
      now = T;
      return send({
        op: "open",
        seed: opts.seed ?? 7n,
        nowNs: T,
        nodes: [node],
        urls: opts.urls ?? URLS,
        dataDir: opts.dataDir ?? "/tmp/opencode/tear-bun-trial",
        ...(opts.sharedDir === undefined ? {} : { sharedDir: opts.sharedDir }),
        ...(opts.recordDir === undefined ? {} : { recordDir: opts.recordDir }),
        bug: opts.bug ?? null,
        restart: opts.restart ?? false,
      });
    },
    act: (action: unknown) => send({ op: "act", node, nowNs: now, action, schedules: {} }),
    deliver: (m: Message) => send({ op: "turn", node, nowNs: now, deliver: number(m), schedules: {} }),
    timers: (at: bigint) => {
      now = at;
      return send({ op: "turn", node, nowNs: at, timers: true, schedules: {} });
    },
    settle: () => send({ op: "settle", node, nowNs: now }),
    close: () => send({ op: "close" }),
  };
}

/** A response, chunk, end or reset from `from` to `to` on `conn`. */
export const msg = {
  response: (conn: string, from: string, to: string, body: string, status = 200, headers: Record<string, string> = {}): Message => ({
    conn, from, to, kind: "response", status, headers: { "content-type": "application/json", ...headers }, body: { text: body },
  }),
  streamHead: (conn: string, from: string, to: string, headers: Record<string, string> = { "content-type": "text/event-stream" }): Message => ({
    conn, from, to, kind: "response", status: 200, headers, stream: true,
  }),
  chunk: (conn: string, from: string, to: string, text: string): Message => ({ conn, from, to, kind: "chunk", body: { text } }),
  end: (conn: string, from: string, to: string): Message => ({ conn, from, to, kind: "end" }),
  reset: (conn: string, from: string, to: string, reason = "cut"): Message => ({ conn, from, to, kind: "reset", reason }),
  request: (conn: string, from: string, to: string, method: string, url: string, body: string | null = null, headers: Record<string, string> = {}): Message => ({
    conn, from, to, kind: "request", method, url, headers, body: body === null ? null : { text: body },
  }),
};

export const json = (v: unknown) => JSON.parse(JSON.stringify(v, (_k, x) => (typeof x === "bigint" ? String(x) : x)));

const SRC = join(import.meta.dir, "..", "..", "src");
/** How host processes start: raw primitives captured, then the built-ins wrapped, then the host. */
export const PRELOADS = ["--preload", join(SRC, "system", "preload.ts"), "--preload", join(SRC, "js", "index.ts")];

/** The `node` the Node host processes run on (`TEAR_NODE`, as tear reads it). */
export const NODE = process.env["TEAR_NODE"] || "node";

/** How a Node host process starts, as tear starts one: the node loader, then the same preloads. */
export const NODE_IMPORTS = nodeImports(SRC);

/** `node`'s flags for a Node host whose `@tear/host` sources are at `src` (`--import` takes URLs, as tear passes them). */
export function nodeImports(src: string): string[] {
  const url = (...p: string[]) => pathToFileURL(join(src, ...p)).href;
  return ["--no-warnings=ExperimentalWarning", "--import", url("system", "node-loader.mjs"), "--import", url("system", "preload.ts"), "--import", url("js", "index.ts")];
}

/** A host process speaking the system protocol on stdin and stdout. */
export function spawnHost(file: string, args: string[] = [], cwd?: string, before: string[] = []) {
  return hostProcess([process.execPath, ...before.flatMap((p) => ["--preload", p]), ...PRELOADS, file, ...args], cwd);
}

/** A host process on real Node.js (`js({ engine: "node" })`), speaking the system protocol on stdin and stdout. */
export function spawnNodeHost(file: string, args: string[] = [], cwd?: string, imports: string[] = NODE_IMPORTS) {
  return hostProcess([NODE, ...imports, file, ...args], cwd);
}

function hostProcess(argv: string[], cwd?: string) {
  const proc = rawNet.spawn!(argv, { stdin: "pipe", stdout: "pipe", stderr: "pipe", cwd }) as unknown as {
    stdin: { write(s: string): void; flush(): void; end(): void };
    stdout: ReadableStream<Uint8Array>;
    stderr: ReadableStream<Uint8Array>;
    exited: Promise<number>;
    kill(): void;
  };
  const waiting = new Map<number, (r: SystemReply) => void>();
  const failing = new Map<number, (err: Error) => void>();
  const stray: string[] = [];
  let id = 1;
  let gone = false;
  const stderr = new Response(proc.stderr).text();
  void (async () => {
    const dec = new TextDecoder();
    let buf = "";
    for await (const bytes of proc.stdout) {
      buf += dec.decode(bytes, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.startsWith("{")) {
          stray.push(line);
          continue;
        }
        const reply = decodeSystemReply(line);
        waiting.get(reply.id)?.(reply);
        waiting.delete(reply.id);
        failing.delete(reply.id);
      }
    }
    // The process is gone: a request it never answered fails with its output, instead of hanging.
    gone = true;
    const why = new Error(`the host process exited without answering: ${await stderr}`);
    for (const fail of failing.values()) fail(why);
    failing.clear();
  })();
  return {
    stray,
    stderr,
    send(request: SystemRequest): Promise<SystemReply> {
      const n = id++;
      return new Promise((resolve, reject) => {
        if (gone) return reject(new Error("the host process has exited"));
        waiting.set(n, resolve);
        failing.set(n, reject);
        proc.stdin.write(encodeSystemRequest(n, request));
        proc.stdin.flush();
      });
    },
    async exit(): Promise<number> {
      proc.stdin.end();
      return proc.exited;
    },
  };
}

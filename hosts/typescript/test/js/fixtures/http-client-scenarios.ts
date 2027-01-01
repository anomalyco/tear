/**
 * node:http client scenarios, run against a real local server (mode `real`, under Node) or as a
 * `js()` host process (modes `client` / `server`). The same table runs in both, so the real run
 * is the reference for the tear run's event order and errors.
 */
import { getEventListeners } from "node:events";
import { Readable, Stream, pipeline } from "node:stream";
import { parse } from "node:url";

const mode = process.argv[2];
// Loaded only when this file runs as a process: the test imports it for the table, and node:http
// linked there would reach the tests of the in-process hosts.
let http!: typeof import("node:http");
if (mode === "real" || mode === "client" || mode === "server") http = (await import("node:http")).default;

interface State {
  ac?: AbortController;
}
interface Ctx {
  mark: (ev: string) => void;
  after: (ms: number, fn: () => void) => void;
}
interface Scenario {
  route: string;
  ms?: number;
  opts?: Record<string, unknown> | ((s: State) => Record<string, unknown>);
  args?: (url: string) => unknown[]; // what the request is called with, instead of its URL and `opts`
  noEnd?: boolean;
  noResponseListener?: boolean;
  unread?: boolean; // attach res listeners but never read the body
  settle?: number; // wait after the request's `close` before the scenario is done (default 350 ms)
  setup?: (req: any, c: Ctx, s: State) => void;
  onResponse?: (res: any, req: any, c: Ctx, s: State) => void;
}

/** Pipes `text` through an old-style stream, as form-data does. */
const pipeOld = (text: string, into: any) => {
  const old = new Stream();
  old.pipe(into);
  old.emit("data", text);
  old.emit("end");
};
const boom = (code = "CUSTOM") => Object.assign(new Error("boom"), { code });
const destroyInAborted = (res: any, c: Ctx) => res.once("aborted", () => (c.mark(`destroyed=${res.destroyed}`), res.destroy()));
const destroyOnTimeout = (req: any) => req.on("timeout", () => req.destroy());
const destroyLater = (ms: number, req: any, c: Ctx, err?: Error) =>
  c.after(ms, () => (c.mark("call destroy"), req.destroy(err)));
const abortLater = (ms: number, req: any, c: Ctx) => c.after(ms, () => (c.mark("call abort"), req.abort()));
const withSignal = (s: State) => ({ signal: (s.ac = new AbortController()).signal });
const checkSignalDetached = (req: any, c: Ctx, s: State) =>
  req.on("close", () =>
    c.after(400, () => {
      c.mark(`signal.listeners=${getEventListeners(s.ac!.signal, "abort").length}`);
      c.mark("signal.abort");
      s.ac!.abort();
    }),
  );

/** Runs `fn` 400 ms after the first chunk of a response that never ends. */
const midBody = (fn: NonNullable<Scenario["onResponse"]>): Scenario => ({
  route: "/hold",
  onResponse: (res, req, c, s) => res.once("data", () => c.after(400, () => (c.mark("act"), fn(res, req, c, s)))),
});
/** Runs `fn` once the whole response has arrived, with nobody reading it. */
const unread = (fn: NonNullable<Scenario["onResponse"]>): Scenario => ({
  route: "/ok",
  unread: true,
  onResponse: (res, req, c, s) => c.after(400, () => (c.mark(`complete=${res.complete}`), fn(res, req, c, s))),
});

/** A request made with `args`. The server answers with what it got. */
const echo = (args: NonNullable<Scenario["args"]>): Scenario => ({ route: "/echo", args });
const withLogin = (url: string, login: string) => url.replace("//", `//${login}@`);

export const SCENARIOS: Record<string, Scenario> = {
  "timeout-wait-no-destroy": { route: "/slow", ms: 1300, opts: { timeout: 500 } },
  "timeout-destroy-on-timeout": { route: "/slow", ms: 1500, opts: { timeout: 500 }, setup: destroyOnTimeout },
  "timeout-during-body": { route: "/slowstream", ms: 1500, opts: { timeout: 500 } },
  "timeout-during-body-destroy-on-timeout": { route: "/slowstream", ms: 1500, opts: { timeout: 500 }, setup: destroyOnTimeout },
  "setTimeout-cb": { route: "/slow", ms: 1500, setup: (req, c) => (req.setTimeout(500, () => c.mark("req.timeoutCb")), destroyOnTimeout(req)) },
  "setTimeout-0-with-timeout-option": { route: "/slow", ms: 1200, opts: { timeout: 500 }, setup: (req) => req.setTimeout(0) },
  "setTimeout-reset-later-call": {
    route: "/slow",
    ms: 1800,
    setup: (req, c) => {
      req.setTimeout(400, () => c.mark("req.timeoutCb-early"));
      req.setTimeout(900, () => c.mark("req.timeoutCb-late"));
      destroyOnTimeout(req);
    },
  },
  "timeout-cleared-after-success": { route: "/ok", opts: { timeout: 500 }, settle: 900 },
  "timeout-reset-by-activity": { route: "/chunks", opts: { timeout: 1100 } },
  "signal-already-aborted": { route: "/ok", opts: { signal: AbortSignal.abort() } },
  "signal-aborted-later": { route: "/slow", ms: 1500, opts: withSignal, setup: (_r, c, s) => c.after(400, () => (c.mark("signal.abort"), s.ac!.abort())) },
  "signal-detached-read": { route: "/ok", opts: withSignal, settle: 800, setup: checkSignalDetached },
  "signal-detached-unread": { route: "/ok", noResponseListener: true, opts: withSignal, settle: 800, setup: checkSignalDetached },
  "destroy-before-end": { route: "/ok", noEnd: true, setup: (req, c) => destroyLater(400, req, c) },
  "destroy-err-before-end": { route: "/ok", noEnd: true, setup: (req, c) => destroyLater(400, req, c, boom()) },
  "destroy-waiting": { route: "/slow", ms: 1500, setup: (req, c) => destroyLater(400, req, c) },
  "destroy-waiting-err": { route: "/slow", ms: 1500, setup: (req, c) => destroyLater(400, req, c, boom()) },
  "destroy-after-response": midBody((_res, req) => req.destroy()),
  "destroy-err-after-response": midBody((_res, req) => req.destroy(boom())),
  "lost-before-response": { route: "/cut" },
  "lost-mid-body": { route: "/cutmid", ms: 400 },
  "res-destroy-streamed": midBody((res) => res.destroy()),
  "res-destroy-with-error-streamed": midBody((res, _req, c) => (res.destroy(boom()), c.mark("returned"))),
  "res-destroy-err-twice": midBody((res) => (res.destroy(boom()), res.destroy(boom()))),
  "res-destroy-err-unheard": midBody((res) => (res.removeAllListeners("error"), res.destroy(boom()))),
  "res-destroy-null": midBody((res) => res.destroy(null)),
  "destroy-req-then-res": midBody((res, req) => (req.destroy(), res.destroy())),
  "destroy-req-then-res-err": midBody((res, req) => (req.destroy(), res.destroy(boom()))),
  "destroy-req-err-then-res-err": midBody((res, req) => (req.destroy(boom("REQ")), res.destroy(boom("RES")))),
  "res-destroy-in-aborted": midBody((res, _req, c) => (destroyInAborted(res, c), res.destroy())),
  "req-destroy-res-destroy-in-aborted": midBody((res, req, c) => (destroyInAborted(res, c), req.destroy())),
  "lost-res-destroy-in-aborted": { route: "/cutmid", ms: 400, onResponse: (res, _req, c) => destroyInAborted(res, c) },
  "res-destroy-err-in-end": { route: "/ok", onResponse: (res) => res.once("end", () => res.destroy(boom())) },
  "close-after-success": { route: "/ok" },
  "no-response-listener": { route: "/ok", noResponseListener: true },
  "unread-res-destroy": unread((res) => res.destroy()),
  "unread-req-destroy": unread((_res, req) => req.destroy()),
  "unread-req-destroy-err": unread((_res, req) => req.destroy(boom())),
  "unread-req-abort": unread((_res, req) => req.abort()),
  "unread-signal-abort": { ...unread((_res, _req, _c, s) => s.ac!.abort()), opts: withSignal },
  "abort-before-end": { route: "/ok", noEnd: true, setup: (req, c) => (c.mark("call abort"), req.abort()) },
  "abort-waiting": { route: "/slow", ms: 1500, setup: (req, c) => abortLater(400, req, c) },
  "abort-after-response": midBody((_res, req) => req.abort()),
  "write-restarts-timeout": {
    route: "/buffered",
    noEnd: true,
    opts: { method: "POST", timeout: 1000 },
    setup: (req, c) => {
      req.write("a");
      c.after(650, () => req.write("b"));
      c.after(1300, () => req.end("c"));
    },
  },
  "old-style-stream-pipe": { route: "/old", noEnd: true, opts: { method: "POST" }, setup: (req) => pipeOld("a", req) },
  "readable-pipe": { route: "/old", noEnd: true, opts: { method: "POST" }, setup: (req) => Readable.from(["a"]).pipe(req) },
  "pipeline": { route: "/old", noEnd: true, opts: { method: "POST" }, setup: (req, c) => pipeline(Readable.from(["a"]), req, (err) => c.mark(`pipeline(${err})`)) },
  "timeout-two-pauses": { route: "/pauses", opts: { timeout: 500 } },
  "setTimeout-after-timeout": { route: "/slow", ms: 1800, opts: { timeout: 500 }, setup: (req) => req.once("timeout", () => req.setTimeout(500)) },
  "timeout-too-long": { route: "/slow", ms: 1300, opts: { timeout: 2 ** 31 } },
  "timeout-invalid": {
    route: "/ok",
    setup: (req, c) => {
      const attempt = (fn: () => void) => {
        try {
          fn();
          c.mark("accepted");
        } catch (e) {
          c.mark(fmtErr(e));
        }
      };
      for (const timeout of [NaN, -1, Infinity, "100"] as number[]) {
        attempt(() => req.setTimeout(timeout));
        attempt(() => http.request("http://server.tear.test", { timeout }));
      }
    },
  },
  "options-url-parse": echo((url) => [parse(withLogin(url, "u%40:p"))]),
  "options-null": echo((url) => [url, { signal: null, method: null, protocol: null, headers: null, host: null, agent: null }]),
  "options-over-url": echo((url) => {
    const { hostname, port, pathname, search } = new URL(url);
    return ["http://u:p@elsewhere.test:9/x", { host: "other.test", hostname, port, path: pathname + search, method: "put" }];
  }),
  "options-auth": echo((url) => [withLogin(url, "u:p"), { auth: "ü:%40" }]),
  "options-login": echo((url) => [withLogin(url, "%C3%BC"), { headers: { Authorization: "" } }]),
  "options-login-under-header": echo((url) => [withLogin(url, "u:p"), { headers: { AUTHORIZATION: ["mine"] } }]),
  "options-login-under-list": echo((url) => [withLogin(url, "u:p"), { headers: ["Host", "x.test"] }]),
};

const fmtErr = (e: any): string => (e ? `${e.name}/${e.code ?? "-"}/${JSON.stringify(e.message)}` : "none");

// Server routes and event log, shared by the real server and the js() server host.

function handler(slog: (id: string, ev: string) => void): (req: any, res: any) => void {
  return (req, res) => {
    const u = new URL(req.url ?? "/", "http://x");
    const id = u.searchParams.get("id") ?? "";
    const route = u.pathname;
    const ms = Number(u.searchParams.get("ms") ?? 400);
    req.on("aborted", () => slog(id, "req.aborted"));
    req.on("close", () => slog(id, "req.close"));
    res.on("close", () => slog(id, `res.close ended=${res.writableEnded}`));
    res.on("finish", () => slog(id, "res.finish"));
    if (route === "/ok") res.end("ok");
    else if (route === "/echo") res.end(`${req.method} ${req.url} ${req.headers.authorization}`);
    else if (route === "/slow") setTimeout(() => res.end("slow"), ms);
    else if (route === "/slowstream") slowStream(res, ms);
    else if (route === "/hold") res.writeHead(200, { "content-type": "text/plain" }).write("a");
    else if (route === "/buffered") {
      req.resume().on("end", () => res.end("ok"));
    } else if (route === "/old") {
      let body = "";
      req.on("data", (c: Buffer) => (body += c)).on("end", () => pipeOld(`got ${body}`, res));
    } else if (route === "/pauses") {
      res.writeHead(200, { "content-type": "text/plain" }).write("a");
      setTimeout(() => res.write("b"), 900);
      setTimeout(() => res.end("c"), 1800);
    } else if (route === "/chunks") {
      res.writeHead(200, { "content-type": "text/plain" });
      let n = 0;
      const iv = setInterval(() => (res.write("x"), ++n === 4 ? (clearInterval(iv), res.end()) : undefined), 500);
      res.on("close", () => clearInterval(iv));
    } else if (route === "/cut") req.socket.destroy();
    else if (route === "/cutmid") {
      res.writeHead(200, { "content-type": "text/plain" }).write("a");
      setTimeout(() => res.destroy(), ms);
    }
    else res.writeHead(404).end();
  };
}
const slowStream = (res: any, ms: number) => {
  res.writeHead(200, { "content-type": "text/plain" }).write("a");
  setTimeout(() => res.end("b"), ms);
};

// Client scenarios.

interface ClientApp {
  events: string[];
  t0: number;
  done: boolean;
  req: any;
  res: any;
  guard: any;
  finish?: () => void;
}

function finalOf(app: ClientApp) {
  const { req, res } = app;
  return {
    reqDestroyed: req?.destroyed,
    reqAborted: req?.aborted,
    res: res ? { complete: res.complete, aborted: res.aborted, errored: res.errored ? fmtErr(res.errored) : null, destroyed: res.destroyed } : null,
  };
}

function startClient(app: ClientApp, name: string, def: Scenario, base: string) {
  app.events = [];
  const events = app.events;
  app.t0 = Date.now();
  app.done = false;
  app.req = undefined;
  app.res = undefined;
  const state: State = {};
  const mark = (ev: string) => events.push(`${ev}@${Date.now() - app.t0}`);
  const after = (ms: number, fn: () => void) => setTimeout(fn, ms);
  const ctx: Ctx = { mark, after };
  let finished = false;
  const fin = () => {
    if (finished) return;
    finished = true;
    clearTimeout(app.guard);
    app.done = true;
    app.finish?.();
  };
  const opts = typeof def.opts === "function" ? def.opts(state) : (def.opts ?? {});
  const url = `${base}${def.route}?id=${encodeURIComponent(name)}&ms=${def.ms ?? 0}`;
  const onResponse = (r: any) => {
    app.res = r;
    mark("req.response");
    if (def.unread !== true) {
      r.on("data", (c: Buffer) => mark(`res.data(${c.toString()})`));
      r.on("end", () => mark("res.end"));
    }
    r.on("aborted", () => mark("res.aborted"));
    r.on("error", (e: Error) => mark(`res.error(${fmtErr(e)})`));
    r.on("close", () => mark("res.close"));
    def.onResponse?.(r, req, ctx, state);
  };
  const args = def.args?.(url) ?? [url, opts];
  const req: any = (http.request as any)(...args, ...(def.noResponseListener === true ? [] : [onResponse]));
  app.req = req;
  req.on("timeout", () => mark("req.timeout"));
  req.on("error", (e: Error) => mark(`req.error(${fmtErr(e)})`));
  req.on("aborted", () => mark("req.aborted"));
  req.on("abort", () => mark("req.abort"));
  req.on("finish", () => mark("req.finish"));
  req.on("close", () => {
    mark("req.close");
    after(def.settle ?? 350, fin);
  });
  def.setup?.(req, ctx, state);
  app.guard = setTimeout(fin, 4000);
  if (def.noEnd !== true) req.end();
}

// Real mode: one process, real local server, real timers; scenarios run concurrently.

async function runReal() {
  const serverEvents = new Map<string, string[]>();
  const server = http.createServer(
    handler((id, ev) => {
      if (!serverEvents.has(id)) serverEvents.set(id, []);
      serverEvents.get(id)!.push(ev);
    }),
  );
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const entries = await Promise.all(
    Object.entries(SCENARIOS).map(async ([name, def]) => {
      serverEvents.set(name, []);
      const app: ClientApp = { events: [], t0: 0, done: false, req: undefined, res: undefined, guard: null };
      const done = new Promise<void>((resolve) => (app.finish = resolve));
      startClient(app, name, def, base);
      await done;
      return [name, { events: app.events, final: { ...finalOf(app), server: serverEvents.get(name) ?? [] } }] as const;
    }),
  );
  server.close();
  server.closeAllConnections?.();
  console.log(JSON.stringify(Object.fromEntries(entries)));
}

// ---------------------------------------------------------------------------------------------

if (mode === "real") await runReal();
else if (mode === "client") {
  const app: ClientApp = { events: [], t0: 0, done: false, req: undefined, res: undefined, guard: null };
  const { js } = await import("../../../src/js/index.ts");
  await js({
    start: () => app,
    act: (_app, action: { kind: string; name?: string }) => {
      if (action.kind === "start") return startClient(app, action.name!, SCENARIOS[action.name!]!, "http://server.tear.test"), "ok";
      if (action.kind === "log") return { events: app.events.slice(), done: app.done, final: finalOf(app) };
      return null;
    },
    observe: () => null,
  }).serve();
} else if (mode === "server") {
  const events = new Map<string, string[]>();
  const slog = (id: string, ev: string) => (events.get(id) ?? events.set(id, []).get(id)!).push(ev);
  const { js } = await import("../../../src/js/index.ts");
  await js({
    checks: false,
    start: () => (http.createServer(handler(slog)).listen(80), null),
    act: (_app, action: { kind: string; name?: string }) => (action.kind === "log" ? { events: events.get(action.name ?? "") ?? [] } : null),
    observe: () => null,
  }).serve();
}

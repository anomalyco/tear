/**
 * node:http client scenarios, run against a real local server (mode `real`, under Node) or as a
 * `js()` host process (modes `client` / `server`). The same table runs in both, so the real run
 * is the reference for the tear run's event order and errors.
 */
import { getEventListeners } from "node:events";
import http from "node:http";

type JsFactory = typeof import("../../../src/js/index.ts")["js"];
const mode = process.argv[2];
let js: JsFactory | undefined;
if (mode !== "real") ({ js } = await import("../../../src/js/index.ts"));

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
  noEnd?: boolean;
  noResponseListener?: boolean;
  unread?: boolean; // attach res listeners but never read the body
  noReqErrorListener?: boolean;
  settle?: number; // wait after the request's `close` before the scenario is done (default 350 ms)
  setup?: (req: any, c: Ctx, s: State) => void;
  onResponse?: (res: any, req: any, c: Ctx, s: State) => void;
}

const boom = () => Object.assign(new Error("boom"), { code: "CUSTOM" });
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

const SCENARIOS: Record<string, Scenario> = {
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
  "destroy-after-response": { route: "/hold", onResponse: (res, req, c) => res.once("data", () => destroyLater(400, req, c)) },
  "destroy-err-after-response": { route: "/hold", onResponse: (res, req, c) => res.once("data", () => destroyLater(400, req, c, boom())) },
  "lost-before-response": { route: "/cut" },
  "lost-mid-body": { route: "/cutmid", ms: 400 },
  "res-destroy-streamed": { route: "/hold", onResponse: (res, _r, c) => res.once("data", () => c.after(400, () => (c.mark("call res.destroy"), res.destroy()))) },
  "res-destroy-with-error-streamed": {
    route: "/hold",
    onResponse: (res, _r, c) =>
      res.once("data", () =>
        c.after(400, () => {
          c.mark("call res.destroy");
          res.destroy(boom());
          c.mark("returned");
        }),
      ),
  },
  "close-after-success": { route: "/ok" },
  "no-response-listener": { route: "/ok", noResponseListener: true },
  "destroy-unread-complete": {
    route: "/ok",
    unread: true,
    onResponse: (res, _r, c) => c.after(400, () => (c.mark(`complete=${res.complete}`), res.destroy())),
  },
  "abort-before-end": { route: "/ok", noEnd: true, setup: (req, c) => (c.mark("call abort"), req.abort()) },
  "abort-waiting": { route: "/slow", ms: 1500, setup: (req, c) => abortLater(400, req, c) },
  "abort-after-response": { route: "/hold", onResponse: (res, req, c) => res.once("data", () => abortLater(400, req, c)) },
  "destroy-req-then-res": {
    route: "/hold",
    onResponse: (res, req, c) =>
      res.once("data", () =>
        c.after(400, () => {
          c.mark("call req.destroy");
          req.destroy();
          c.mark("call res.destroy");
          res.destroy();
        }),
      ),
  },
  "destroy-res-then-req": {
    route: "/hold",
    onResponse: (res, req, c) =>
      res.once("data", () =>
        c.after(400, () => {
          c.mark("call res.destroy");
          res.destroy();
          c.mark("call req.destroy");
          req.destroy();
        }),
      ),
  },
  "destroy-unread-finished": {
    route: "/ok",
    unread: true,
    onResponse: (res, req, c) =>
      c.after(400, () => {
        c.mark(`complete=${res.complete}`);
        c.mark("call req.destroy");
        req.destroy();
      }),
  },
  "destroy-err-unread-finished": {
    route: "/ok",
    unread: true,
    onResponse: (res, req, c) =>
      c.after(400, () => {
        c.mark(`complete=${res.complete}`);
        c.mark("call req.destroy");
        req.destroy(boom());
      }),
  },
  "signal-abort-unread-finished": {
    route: "/ok",
    unread: true,
    opts: withSignal,
    onResponse: (res, _req, c, s) =>
      c.after(400, () => {
        c.mark(`complete=${res.complete}`);
        c.mark("signal.abort");
        s.ac!.abort();
      }),
  },
  "write-pieces-no-timeout": {
    route: "/buffered",
    noEnd: true,
    opts: { method: "POST", timeout: 1000 },
    setup: (req, c) => {
      req.write("a");
      c.after(650, () => req.write("b"));
      c.after(1300, () => req.write("c"));
      c.after(1950, () => {
        req.write("d");
        req.end();
      });
    },
  },
  "write-pause-before-end": {
    route: "/buffered",
    noEnd: true,
    opts: { method: "POST", timeout: 500 },
    setup: (req, c) => {
      req.write("a");
      c.after(900, () => {
        c.mark("end");
        req.end();
      });
    },
  },
  "res-destroy-err-twice": {
    route: "/hold",
    onResponse: (res, _r, c) =>
      res.once("data", () =>
        c.after(400, () => {
          c.mark("call res.destroy");
          res.destroy(boom());
          c.mark(`destroyed=${res.destroyed}`);
          res.destroy(boom());
        }),
      ),
  },
  "res-destroy-err-no-listener": {
    route: "/hold",
    noReqErrorListener: true,
    onResponse: (res, req, c) =>
      res.once("data", () =>
        c.after(400, () => {
          c.mark("call res.destroy");
          try {
            res.destroy(boom());
            c.mark("returned");
          } catch (e) {
            c.mark(`threw=${fmtErr(e)}`);
          }
          req.on("error", (e: Error) => c.mark(`req.error-late(${fmtErr(e)})`));
        }),
      ),
  },
  "timeout-two-pauses": { route: "/pauses", opts: { timeout: 500 } },
  "setTimeout-after-timeout": {
    route: "/slow",
    ms: 1800,
    opts: { timeout: 500 },
    setup: (req, c) => {
      let n = 0;
      req.on("timeout", () => {
        c.mark(`timeout-handler=${++n}`);
        if (n === 1) {
          c.mark("setTimeout-after");
          req.setTimeout(500);
        }
      });
    },
  },
  "abort-unread-finished": {
    route: "/ok",
    unread: true,
    onResponse: (res, req, c) =>
      c.after(400, () => {
        c.mark(`complete=${res.complete}`);
        c.mark("call abort");
        req.abort();
      }),
  },
  "destroy-in-timeout-handler": {
    route: "/slow",
    ms: 1500,
    opts: { timeout: 500 },
    setup: (req, c) =>
      req.on("timeout", () => {
        c.mark("in timeout");
        req.destroy();
      }),
  },
  "destroy-in-data-handler": {
    route: "/hold",
    onResponse: (res, req, c) =>
      res.once("data", () => {
        c.mark("in data");
        req.destroy();
      }),
  },
  "destroy-in-aborted-handler": {
    route: "/cutmid",
    ms: 400,
    onResponse: (res, req, c) =>
      res.once("aborted", () => {
        c.mark("in aborted");
        req.destroy();
      }),
  },
};
for (const [label, value] of [["NaN", NaN], ["negative", -1], ["Infinity", Infinity], ["string", "100"]] as const) {
  SCENARIOS[`timeout-invalid-setTimeout-${label}`] = {
    route: "/ok",
    setup: (req, c) => {
      try {
        req.setTimeout(value as any);
        c.mark("setTimeout=ok");
      } catch (e) {
        c.mark(`throw=${fmtErr(e)}`);
      }
    },
  };
  SCENARIOS[`timeout-invalid-option-${label}`] = { route: "/ok", opts: { timeout: value as any } };
}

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
    else if (route === "/slow") setTimeout(() => res.end("slow"), ms);
    else if (route === "/slowstream") slowStream(res, ms);
    else if (route === "/hold") res.writeHead(200, { "content-type": "text/plain" }).write("a");
    else if (route === "/buffered") {
      req.on("data", () => {});
      req.on("end", () => res.end("ok"));
    } else if (route === "/pauses") {
      res.writeHead(200, { "content-type": "text/plain" }).write("a");
      setTimeout(() => res.write("b"), 900);
      setTimeout(() => res.end("c"), 1800);
    }
    else if (route === "/chunks") {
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
    reqDestroyed: req ? req.destroyed : null,
    reqAborted: req ? req.aborted : null,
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
  let req: any;
  try {
    req = def.noResponseListener === true ? http.request(url, opts) : http.request(url, opts, onResponse);
  } catch (e) {
    mark(`throw=${fmtErr(e)}`);
    fin();
    return;
  }
  app.req = req;
  req.on("timeout", () => mark("req.timeout"));
  if (def.noReqErrorListener !== true) req.on("error", (e: Error) => mark(`req.error(${fmtErr(e)})`));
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
  await js!({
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
  await js!({
    checks: false,
    start: () => (http.createServer(handler(slog)).listen(80), null),
    act: (_app, action: { kind: string; name?: string }) => (action.kind === "log" ? { events: events.get(action.name ?? "") ?? [] } : null),
    observe: () => null,
  }).serve();
} else {
  console.error("usage: http-client-scenarios.ts real|client|server");
  process.exit(2);
}

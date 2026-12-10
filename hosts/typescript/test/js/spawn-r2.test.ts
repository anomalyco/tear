/**
 * Regressions from the review of `js({ spawn })`: failures in app callbacks fail the request
 * (never an uncaught exception), the spawn request goes out synchronously in call order, a closed
 * trial's processes never reach the next one, `close` waits for a reader that isn't flowing,
 * malformed answers are `EPROTO`, `spawn`'s `timeout` and 3-argument form, and `Bun.spawn`'s
 * `kill`, `stdin` and aborted-signal behaviour as in real Bun.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { MS, T, URLS, drive, failed, json, msg, ok } from "./helpers.ts";

const require = createRequire(import.meta.url);
const cp = () => require("node:child_process") as typeof import("node:child_process");

const SHELL_URLS = { ...URLS, shell: "http://shell.tear.test" };
const SPAWN_URL = "http://shell.tear.test/spawn";

interface App {
  log: unknown[];
}

/** What outlives a trial: a signal, a stream controller (the app's module state, on a warm host). */
const leftovers: { ac?: AbortController; stdin?: ReadableStreamDefaultController<Uint8Array>; child?: { kill(): unknown } } = {};

type Script = (app: App, a: Record<string, unknown>, ctx: { inFlight: number }) => unknown;

const SCRIPTS: Record<string, Script> = {
  "spawn-then-fetch": (app, _a, ctx) => {
    Bun.spawn(["first"]);
    const inFlight = ctx.inFlight;
    void fetch("http://server.tear.test/second").catch(() => {});
    return inFlight;
  },
  "cp-then-fetch": (_app, _a, ctx) => {
    cp().spawn("first").on("error", () => {});
    const inFlight = ctx.inFlight;
    void fetch("http://server.tear.test/second").catch(() => {});
    return inFlight;
  },
  "blob-then-bytes": () => {
    const p1 = Bun.spawn(["first-blob"], { stdin: new Blob(["a"]) });
    const p2 = Bun.spawn(["second"], { stdin: new Uint8Array([98]) });
    return [p1.pid, p2.pid];
  },
  "open-stdin": () => {
    const stdin = new ReadableStream<Uint8Array>({
      start: (c) => {
        leftovers.stdin = c;
      },
    });
    Bun.spawn(["from-trial-1"], { stdin });
    return "spawned";
  },
  "close-old-stdin": () => {
    leftovers.stdin!.enqueue(new TextEncoder().encode("late"));
    leftovers.stdin!.close();
    return "closed";
  },
  "abortable-child": (app) => {
    const ac = new AbortController();
    leftovers.ac = ac;
    const child = cp().spawn("sleep", ["60"], { signal: ac.signal });
    leftovers.child = child;
    child.on("error", (e) => app.log.push(["error", e.name]));
    child.on("exit", (c, s) => app.log.push(["exit", c, s]));
    child.on("close", (c, s) => app.log.push(["close", c, s]));
    return child.pid;
  },
  "abort-old": () => {
    leftovers.ac!.abort();
    leftovers.child!.kill();
    return "aborted";
  },
  "for-await": (app) => {
    const child = cp().spawn("cat");
    let seen = "";
    void (async () => {
      for await (const chunk of child.stdout!) seen += String(chunk);
    })();
    child.on("close", (code) => app.log.push(["close", code, seen]));
    return child.pid;
  },
  destroyed: (app) => {
    const child = cp().spawn("cat");
    child.stdout!.on("data", () => {});
    child.stdout!.destroy();
    child.on("close", (code) => app.log.push(["close", code]));
    return child.pid;
  },
  "cp-log": (app) => {
    const child = cp().spawn("x");
    child.stdout!.on("data", (d: Buffer) => app.log.push(["stdout", String(d)]));
    child.on("error", (e: NodeJS.ErrnoException) => app.log.push(["error", e.code]));
    child.on("close", (c, s) => app.log.push(["close", c, s]));
    return child.pid;
  },
  "cp-timeout": (app) => {
    const child = cp().spawn("sleep", ["60"], { timeout: 500 });
    child.on("exit", (c, s) => app.log.push(["exit", c, s, child.killed]));
    return child.pid;
  },
  "cp-undefined-args": () => {
    cp().spawn("pwd", undefined as unknown as string[], { cwd: "/repo" });
    cp().spawn("pwd", null as unknown as string[], { cwd: "/srv" });
    return "spawned";
  },
  "bun-kill": () => {
    const p = Bun.spawn(["sleep", "60"]);
    return [p.kill() === undefined, p.kill() === undefined, p.killed, p.readable === p.stdout];
  },
  "bun-stdin-string": (_app, a) => {
    try {
      Bun.spawn(["cat"], { stdin: a["stdin"] as never });
      return "spawned";
    } catch (e) {
      return [(e as Error).name, (e as NodeJS.ErrnoException).code];
    }
  },
  "bun-aborted": () => {
    const ac = new AbortController();
    ac.abort();
    let thrown: unknown[] = [];
    try {
      Bun.spawn(["sleep", "60"], { signal: ac.signal });
    } catch (e) {
      thrown = [(e as Error).name, (e as NodeJS.ErrnoException).code];
    }
    return [thrown, Bun.spawn(["next"]).pid];
  },
  log: (app) => app.log.splice(0),
};

function host() {
  return drive(
    js<App, Record<string, unknown>>({
      runtime: builtins(),
      spawn: "shell",
      start: () => ({ log: [] }),
      act: (app, a, ctx) => SCRIPTS[a["kind"] as string]!(app, a, ctx),
    }),
    "client",
  );
}

let current: ReturnType<typeof host> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

async function opened() {
  const h = (current = host());
  ok(await h.open({ urls: SHELL_URLS }));
  return h;
}

const reset = (conn: string) => ({ conn, from: "client", to: "shell", kind: "reset", reason: "aborted" });
const answer = (conn: string, v: unknown) => msg.response(conn, "shell", "client", JSON.stringify(v));
const urlsOf = (out: readonly unknown[]) => (json(out) as { conn: string; url?: string; kind: string }[]).map((m) => `${m.conn} ${m.kind} ${m.url ?? ""}`);

describe("B2: the spawn request goes out at once, in call order", () => {
  test("Bun.spawn then fetch: the spawn is client/0 and in flight at once", async () => {
    const h = await opened();
    const r = ok(await h.act({ kind: "spawn-then-fetch" }));
    expect(r.result).toBe(1);
    expect(urlsOf(r.out)).toEqual([`client/0 request ${SPAWN_URL}`, "client/1 request http://server.tear.test/second"]);
  });

  test("child_process.spawn then fetch: the same", async () => {
    const h = await opened();
    const r = ok(await h.act({ kind: "cp-then-fetch" }));
    expect(r.result).toBe(1);
    expect(urlsOf(r.out)).toEqual([`client/0 request ${SPAWN_URL}`, "client/1 request http://server.tear.test/second"]);
  });

  test("a Blob stdin keeps its place: the first spawn is client/0", async () => {
    const h = await opened();
    const r = ok(await h.act({ kind: "blob-then-bytes" }));
    expect(r.result).toEqual([60000, 60001]);
    const bodies = (json(r.out) as { conn: string; body: { text: string } }[]).map((m) => [m.conn, JSON.parse(m.body.text)]);
    expect(bodies).toEqual([
      ["client/0", { cmd: ["first-blob"], stdin: "a" }],
      ["client/1", { cmd: ["second"], stdin: "b" }],
    ]);
  });

  test("a stdin stream that never ends fails the request, and never reaches the next trial", async () => {
    const h = await opened();
    const f = failed(await h.act({ kind: "open-stdin" }));
    expect(f.error.kind).toBe("defect");
    expect(f.error.message).toContain("wasn't read by the time the node was quiet");
    await h.close();
    ok(await h.open({ urls: SHELL_URLS }));
    const r = ok(await h.act({ kind: "close-old-stdin" }));
    expect(r.out).toEqual([]);
  });

  test("a process open when the trial closes is dropped: aborting it later does nothing", async () => {
    const h = await opened();
    ok(await h.act({ kind: "abortable-child" }));
    const app1 = h.host.appInstance!;
    await h.close();
    ok(await h.open({ urls: SHELL_URLS }));
    const r = ok(await h.act({ kind: "abort-old" }));
    expect(r.out).toEqual([]);
    expect(app1.log).toEqual([]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([]);
  });
});

describe("B1: a failing app callback fails the request, never the host process", () => {
  test("a spawn error with no error listener", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-undefined-args" }));
    const f = failed(await h.deliver(answer("client/0", { error: "ENOENT" })));
    expect(f.error.message).toContain("ENOENT");
  });
});

describe("B3: close waits for every reader", () => {
  test("for await over stdout sees the output before close", async () => {
    const h = await opened();
    ok(await h.act({ kind: "for-await" }));
    ok(await h.deliver(answer("client/0", { stdout: "abc" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["close", 0, "abc"]]);
  });

  test("a destroyed stdout doesn't hold close back", async () => {
    const h = await opened();
    ok(await h.act({ kind: "destroyed" }));
    ok(await h.deliver(answer("client/0", { stdout: "abc" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["close", 0]]);
  });
});

describe("SF1: malformed answers are EPROTO", () => {
  for (const line of ["null", "42", '"str"', "[1]"]) {
    test(`an NDJSON line ${line}`, async () => {
      const h = await opened();
      ok(await h.act({ kind: "cp-log" }));
      ok(await h.deliver(msg.streamHead("client/0", "shell", "client", { "content-type": "application/x-ndjson" })));
      ok(await h.deliver(msg.chunk("client/0", "shell", "client", `${line}\n`)));
      expect(ok(await h.act({ kind: "log" })).result).toEqual([["error", "EPROTO"], ["close", null, null]]);
    });
  }

  test("a 500 NDJSON answer", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-log" }));
    ok(await h.deliver(msg.response("client/0", "shell", "client", '{"stdout":"x"}\n', 500, { "content-type": "application/x-ndjson" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["error", "EPROTO"], ["close", null, null]]);
  });

  test("a 204 NDJSON answer is an exit 0 with no output", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-log" }));
    ok(await h.deliver({ conn: "client/0", from: "shell", to: "client", kind: "response", status: 204, headers: { "content-type": "application/x-ndjson" }, body: { text: "" } }));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["close", 0, null]]);
  });
});

describe("SF2: child_process.spawn's timeout and 3-argument form", () => {
  test("timeout kills the child on tear's clock", async () => {
    const h = await opened();
    const r = ok(await h.act({ kind: "cp-timeout" }));
    expect(r.nextTimerNs).toBe(T + 500n * MS);
    const fired = ok(await h.timers(T + 500n * MS));
    expect(json(fired.out)).toEqual([reset("client/0")]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["exit", null, "SIGTERM", true]]);
  });

  test("spawn(file, undefined | null, options) keeps the options", async () => {
    const h = await opened();
    const r = ok(await h.act({ kind: "cp-undefined-args" }));
    expect((json(r.out) as { body: { text: string } }[]).map((m) => JSON.parse(m.body.text))).toEqual([
      { cmd: ["pwd"], cwd: "/repo" },
      { cmd: ["pwd"], cwd: "/srv" },
    ]);
  });
});

describe("SF3 and SF4: Bun.spawn as real Bun", () => {
  test("kill() returns undefined; readable is stdout", async () => {
    const h = await opened();
    const r = ok(await h.act({ kind: "bun-kill" }));
    expect(r.result).toEqual([true, true, true, true]);
    // Killed in the turn it started, before its request went out: nothing reaches the service.
    expect(r.out).toEqual([]);
  });

  test("a string stdin other than pipe, inherit, ignore, ipc or overlapped is a TypeError", async () => {
    const h = await opened();
    expect(ok(await h.act({ kind: "bun-stdin-string", stdin: "hello" })).result).toEqual(["TypeError", "ERR_INVALID_ARG_TYPE"]);
    const ipc = ok(await h.act({ kind: "bun-stdin-string", stdin: "ipc" }));
    expect(ipc.result).toBe("spawned");
    expect(JSON.parse((json(ipc.out)[0] as { body: { text: string } }).body.text)).toEqual({ cmd: ["cat"] });
  });

  test("an aborted signal throws AbortError at once, sends nothing and takes no PID", async () => {
    const h = await opened();
    const r = ok(await h.act({ kind: "bun-aborted" }));
    expect(r.result).toEqual([["AbortError", "ABORT_ERR"], 60000]);
    expect(urlsOf(r.out)).toEqual([`client/0 request ${SPAWN_URL}`]);
  });
});

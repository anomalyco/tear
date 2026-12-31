/**
 * `js({ spawn: "shell" })`: async subprocesses (`Bun.spawn`, `node:child_process` `spawn`, `exec`,
 * `execFile`) become `POST http://shell.tear.test/spawn` requests through tear's switch, answered by
 * a fake service (one-shot JSON or streamed NDJSON). Synchronous spawns, `fork`, traffic between
 * turns and hosts without `spawn` still fail as `unhooked-traffic`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { promisify } from "node:util";
import { runInNewContext } from "node:vm";
import { js } from "../../src/js/index.ts";
import { effect } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import type { RuntimeAdapter } from "../../src/system/index.ts";
import { MS, T, URLS, drive, failed, json, msg, ok } from "./helpers.ts";

const require = createRequire(import.meta.url);
type CP = typeof import("node:child_process");
const cp = () => require("node:child_process") as CP;

const SHELL_URLS = { ...URLS, shell: "http://shell.tear.test" };
const SPAWN_URL = "http://shell.tear.test/spawn";

/** "ab" in a buffer of another realm (tear refuses `node:vm` inside a trial) and in a shared one. */
const BUFFERS = { foreign: runInNewContext("Uint8Array.of(97, 98).buffer") as ArrayBuffer, shared: new SharedArrayBuffer(2) };
new Uint8Array(BUFFERS.shared).set([97, 98]);
/** A detached buffer of another realm, and a view on one of this realm. */
const DETACHED = [runInNewContext("new ArrayBuffer(2)") as ArrayBuffer, new DataView(new ArrayBuffer(2))];
for (const data of DETACHED) {
  const buffer = (ArrayBuffer.isView(data) ? data.buffer : data) as ArrayBuffer;
  structuredClone(buffer, { transfer: [buffer] });
}

type A = { kind: string; [k: string]: unknown };

interface App {
  log: unknown[];
  procs: Map<string, any>;
}

const text = (s: ReadableStream<Uint8Array> | null | undefined) => (s ? new Response(s).text() : Promise.resolve(null));

/** Each action is ordinary subprocess code; what happens lands in `log`. */
const SCRIPTS: Record<string, (app: App, a: A) => unknown> = {
  "bun-run": (app, a) => {
    const opts = { ...((a["opts"] ?? {}) as Record<string, unknown>) };
    // Actions arrive as JSON: the stdin data is made here.
    const input = a["input"] as { text?: string; bytes?: number[]; blob?: string; buffer?: keyof typeof BUFFERS; detached?: number } | undefined;
    if (input?.text !== undefined) opts["stdin"] = new TextEncoder().encode(input.text);
    if (input?.bytes !== undefined) opts["stdin"] = new Uint8Array(input.bytes);
    if (input?.blob !== undefined) opts["stdin"] = new Blob([input.blob]);
    if (input?.buffer !== undefined) opts["stdin"] = BUFFERS[input.buffer];
    if (input?.detached !== undefined) opts["stdin"] = DETACHED[input.detached];
    const p = Bun.spawn(a["cmd"] as string[], opts as never);
    app.procs.set((a["name"] as string) ?? "p", p);
    (async () => {
      const [out, err] = await Promise.all([text(p.stdout as never), text(p.stderr as never)]);
      const code = await p.exited;
      app.log.push(["done", out, err, code, p.exitCode, p.signalCode, p.killed]);
    })().catch((e: NodeJS.ErrnoException) => app.log.push(["error", e.code, e.message]));
    return p.pid;
  },
  "bun-write": () => {
    const { stdin } = Bun.spawn(["cat"], { stdin: "pipe" });
    return Object.values(BUFFERS).map((b) => stdin.write(b));
  },
  "bun-object": (app, a) => {
    const p = Bun.spawn({ cmd: a["cmd"] as string[], stdout: "pipe", stderr: "pipe" });
    (async () => app.log.push(["done", await text(p.stdout), await p.exited]))();
    return p.pid;
  },
  "bun-stream": (app, a) => {
    const p = Bun.spawn(a["cmd"] as string[], {
      stdout: "pipe",
      stderr: "pipe",
      onExit: (_p, code, signal, err) => void app.log.push(["onExit", code, signal, err === undefined ? null : String(err)]),
    });
    app.procs.set((a["name"] as string) ?? "p", p);
    const dec = new TextDecoder();
    const pump = async (name: string, s: ReadableStream<Uint8Array>) => {
      for await (const chunk of s) app.log.push([name, dec.decode(chunk)]);
      app.log.push([`${name} end`]);
    };
    void pump("out", p.stdout);
    void pump("err", p.stderr);
    p.exited.then((code) => app.log.push(["exited", code, p.exitCode, p.signalCode]));
    return p.pid;
  },
  "bun-abortable": (app, a) => {
    const ac = new AbortController();
    const p = Bun.spawn(a["cmd"] as string[], { stdout: "pipe", signal: ac.signal });
    app.procs.set("ac", ac);
    p.exited.then((code) => app.log.push(["exited", code, p.exitCode, p.signalCode, p.killed]));
    return p.pid;
  },
  abort: (app) => {
    (app.procs.get("ac") as AbortController).abort();
    return "aborted";
  },
  kill: (app, a) => {
    const p = app.procs.get((a["name"] as string) ?? "p");
    return [p.kill(a["signal"] as never), p.kill(a["signal"] as never)];
  },
  "cp-spawn": (app, a) => {
    const opts = { ...((a["opts"] ?? {}) as Record<string, unknown>) };
    if (typeof opts["cwdUrl"] === "string") opts["cwd"] = new URL(opts["cwdUrl"]);
    delete opts["cwdUrl"];
    const child = cp().spawn(a["file"] as string, (a["args"] ?? []) as string[], opts as never);
    app.procs.set((a["name"] as string) ?? "p", child);
    child.on("spawn", () => app.log.push(["spawn"]));
    child.stdout?.on("data", (d: Buffer) => app.log.push(["stdout", d.toString()]));
    child.stderr?.on("data", (d: Buffer) => app.log.push(["stderr", d.toString()]));
    child.stdout?.on("end", () => app.log.push(["stdout end"]));
    child.on("exit", (code, signal) => app.log.push(["exit", code, signal]));
    child.on("close", (code, signal) => app.log.push(["close", code, signal]));
    child.on("error", (err: NodeJS.ErrnoException) => app.log.push(["error", err.name, err.code ?? null]));
    return { pid: child.pid, stdout: child.stdout === null, stdin: child.stdin === null, spawnargs: child.spawnargs, spawnfile: child.spawnfile };
  },
  "cp-kill": (app, a) => {
    const child = app.procs.get((a["name"] as string) ?? "p");
    const first = child.kill(a["signal"] as never);
    return [first, child.killed, child.kill()];
  },
  exec: (app, a) => {
    cp().exec(a["command"] as string, (a["opts"] ?? {}) as never, (err, stdout, stderr) =>
      app.log.push(["exec", err === null ? null : { code: (err as { code?: unknown }).code ?? null, killed: err.killed ?? null, signal: err.signal ?? null, message: err.message }, stdout, stderr]),
    );
    return "sent";
  },
  "exec-promise": (app, a) => {
    promisify(cp().exec)(a["command"] as string).then(
      (r) => app.log.push(["resolved", r]),
      (e: Error & { code?: unknown; stdout?: unknown; stderr?: unknown }) => app.log.push(["rejected", e.code, e.stdout, e.stderr]),
    );
    return "sent";
  },
  execFile: (app, a) => {
    cp().execFile(a["file"] as string, (a["args"] ?? []) as string[], (err, stdout, stderr) =>
      app.log.push(["execFile", err === null ? null : (err as { code?: unknown }).code, stdout, stderr]),
    );
    return "sent";
  },
  "execFile-promise": (app, a) => {
    promisify(cp().execFile)(a["file"] as string, (a["args"] ?? []) as string[], { cwd: "/srv" }).then((r) => app.log.push(["resolved", r]));
    return "sent";
  },
  "cp-kill-at-once": (app, a) => {
    const child = cp().spawn(a["file"] as string, (a["args"] ?? []) as string[]);
    // Killed in the turn it started, before any listener is on: they all still fire, in order.
    const killed = child.kill("SIGTERM");
    child.on("spawn", () => app.log.push(["spawn", child.killed]));
    child.on("exit", (code, signal) => app.log.push(["exit", code, signal]));
    child.on("close", (code, signal) => app.log.push(["close", code, signal]));
    child.on("error", (err: NodeJS.ErrnoException) => app.log.push(["error", err.name]));
    return killed;
  },
  "cp-watch-killed": (app, a) => {
    const child = cp().spawn(a["file"] as string, (a["args"] ?? []) as string[]);
    app.procs.set("p", child);
    child.on("spawn", () => app.log.push(["spawn", child.killed]));
    child.on("exit", (code, signal) => app.log.push(["exit", code, signal]));
    child.on("close", (code, signal) => app.log.push(["close", code, signal]));
    return child.pid;
  },
  "cp-pre-aborted": (app, a) => {
    const ac = new AbortController();
    ac.abort();
    return SCRIPTS["cp-spawn"]!(app, { ...a, opts: { signal: ac.signal } });
  },
  "cp-abortable": (app, a) => {
    const ac = new AbortController();
    app.procs.set("ac", ac);
    return SCRIPTS["cp-spawn"]!(app, { ...a, opts: { signal: ac.signal } });
  },
  sync: (_app, a) => {
    const m = cp();
    const ways: Record<string, () => unknown> = {
      "Bun.spawnSync": () => Bun.spawnSync(["ls"]),
      "node:child_process spawnSync": () => m.spawnSync("ls"),
      "node:child_process execSync": () => m.execSync("ls"),
      "node:child_process execFileSync": () => m.execFileSync("ls"),
      "node:child_process fork": () => m.fork("./worker.js"),
    };
    ways[a["api"] as string]!();
    return "escaped";
  },
  leak: (app, a) => {
    // Called by the test between turns (a leaked callback).
    const ways: Record<string, () => unknown> = {
      "Bun.spawn": () => Bun.spawn(["ls"]),
      "node:child_process spawn": () => cp().spawn("ls"),
      "node:child_process exec": () => cp().exec("ls"),
    };
    try {
      ways[a["api"] as string]!();
      return "escaped";
    } catch (err) {
      app.log.push(["leak", (err as Error).name, (err as Error).message]);
      return "refused";
    }
  },
  log: (app) => app.log.splice(0),
};

function host(opts: { spawn?: string; runtime?: RuntimeAdapter } = {}) {
  return drive(
    js<App, A>({
      runtime: opts.runtime ?? builtins(),
      ...(opts.spawn === undefined ? {} : { spawn: opts.spawn }),
      start: () => ({ log: [], procs: new Map() }),
      act: (app, a) => SCRIPTS[a.kind]!(app, a),
      observe: (_app, ctx) => ({ inFlight: ctx.inFlight }),
    }),
    "client",
  );
}

let current: ReturnType<typeof host> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
});

async function opened(opts: { spawn?: string; runtime?: RuntimeAdapter; urls?: Record<string, string> } = { spawn: "shell" }) {
  const h = (current = host(opts));
  ok(await h.open({ urls: opts.urls ?? SHELL_URLS }));
  return h;
}

const spawnRequest = (conn: string, body: unknown) => ({
  conn,
  from: "client",
  to: "shell",
  kind: "request",
  method: "POST",
  url: SPAWN_URL,
  headers: { "content-type": "application/json" },
  body: { text: JSON.stringify(body) },
});

const ndjson = (conn: string) => msg.streamHead(conn, "shell", "client", { "content-type": "application/x-ndjson" });
const line = (conn: string, v: unknown) => msg.chunk(conn, "shell", "client", `${JSON.stringify(v)}\n`);
const oneShot = (conn: string, v: unknown, status = 200) => msg.response(conn, "shell", "client", JSON.stringify(v), status);

describe("js() without spawn: every subprocess still fails as unhooked-traffic", () => {
  for (const [api, run] of [
    ["Bun.spawn", { kind: "bun-run", cmd: ["git", "status"] }],
    ["node:child_process spawn", { kind: "cp-spawn", file: "git", args: ["status"] }],
    ["node:child_process exec", { kind: "exec", command: "git status" }],
    ["node:child_process execFile", { kind: "execFile", file: "git", args: ["status"] }],
  ] as const) {
    test(api, async () => {
      const h = await opened({});
      const r = failed(await h.act(run));
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toStartWith(`client: ${api} to git status`);
    });
  }
});

describe("js({ spawn }): Bun.spawn through the switch", () => {
  test("a one-shot JSON answer: the request carries the command, stdout and the exit code come back", async () => {
    const h = await opened();
    const sent = ok(await h.act({ kind: "bun-run", cmd: ["git", "status"], opts: { stdout: "pipe", stderr: "pipe" } }));
    expect(sent.result).toBe(60000);
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["git", "status"] })]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 1 });
    ok(await h.deliver(oneShot("client/0", { exitCode: 0, stdout: "clean\n", stderr: "warn\n" })));
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["done", "clean\n", "warn\n", 0, 0, null, false]]);
  });

  test("Bun.spawn({ cmd }) and the defaults: exit 0 and empty output", async () => {
    const h = await opened();
    const sent = ok(await h.act({ kind: "bun-object", cmd: ["true"] }));
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["true"] })]);
    ok(await h.deliver(oneShot("client/0", {})));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["done", "", 0]]);
  });

  test("a non-zero exit, bytes as base64, and stderr not piped is null", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-run", cmd: ["grep", "x"] }));
    ok(await h.deliver(oneShot("client/0", { exitCode: 1, stdoutBytes: Buffer.from("hé").toString("base64"), stderr: "dropped" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["done", "hé", null, 1, 1, null, false]]);
  });

  test("cwd, env (sorted, only when given) and upfront stdin go in the request body", async () => {
    const h = await opened();
    const sent = ok(
      await h.act({
        kind: "bun-run",
        cmd: ["sh", "-c", "cat"],
        opts: { cwd: "/repo", env: { ZED: "1", ALPHA: "a" } },
        input: { text: "hello" },
      }),
    );
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["sh", "-c", "cat"], cwd: "/repo", env: { ALPHA: "a", ZED: "1" }, stdin: "hello" })]);
    const bin = ok(await h.act({ kind: "bun-run", cmd: ["xxd"], input: { bytes: [0xff, 0x00, 0xfe] } }));
    expect(json(bin.out)).toEqual([spawnRequest("client/1", { cmd: ["xxd"], stdinBytes: Buffer.from([0xff, 0x00, 0xfe]).toString("base64") })]);
    for (const [i, buffer] of Object.keys(BUFFERS).entries()) {
      const sent = ok(await h.act({ kind: "bun-run", cmd: ["cat"], input: { buffer } }));
      expect(json(sent.out)).toEqual([spawnRequest(`client/${i + 2}`, { cmd: ["cat"], stdin: "ab" })]);
    }
    for (const detached of DETACHED.keys()) {
      const sent = ok(await h.act({ kind: "bun-run", cmd: ["cat"], input: { detached } }));
      expect(json(sent.out)).toEqual([spawnRequest(`client/${detached + 4}`, { cmd: ["cat"], stdin: "" })]);
    }
    expect(ok(await h.act({ kind: "bun-write" })).result).toEqual([2, 2]);
  });

  test("a stdin starting with a UTF-8 BOM keeps its bytes", async () => {
    const h = await opened();
    const bom = [0xef, 0xbb, 0xbf, 0x61];
    const sent = ok(await h.act({ kind: "bun-run", cmd: ["cat"], input: { bytes: bom } }));
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["cat"], stdin: "\uFEFFa" })]);
  });

  test("a Blob as stdin is read before the request goes out", async () => {
    const h = await opened();
    const sent = ok(await h.act({ kind: "bun-run", cmd: ["wc"], input: { blob: "from a blob" } }));
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["wc"], stdin: "from a blob" })]);
  });

  test("child PIDs count from 60000 per node and start over every trial", async () => {
    const h = await opened();
    expect(ok(await h.act({ kind: "bun-run", cmd: ["a"] })).result).toBe(60000);
    expect(ok(await h.act({ kind: "cp-spawn", file: "b" })).result).toMatchObject({ pid: 60001 });
    expect(ok(await h.act({ kind: "bun-run", cmd: ["c"] })).result).toBe(60002);
    await h.close();
    ok(await h.open({ urls: SHELL_URLS }));
    expect(ok(await h.act({ kind: "bun-run", cmd: ["a"] })).result).toBe(60000);
  });

  test("NDJSON streams stdout and stderr in order, lines split across chunks, then the exit", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-stream", cmd: ["make"] }));
    ok(await h.deliver(ndjson("client/0")));
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    ok(await h.deliver(line("client/0", { stdout: "building\n" })));
    const half = JSON.stringify({ stderr: "warning\n" });
    ok(await h.deliver(msg.chunk("client/0", "shell", "client", half.slice(0, 5))));
    ok(await h.deliver(msg.chunk("client/0", "shell", "client", `${half.slice(5)}\n${JSON.stringify({ stdoutBytes: Buffer.from("done\n").toString("base64") })}\n`)));
    ok(await h.deliver(line("client/0", { exit: 2 })));
    ok(await h.deliver(msg.end("client/0", "shell", "client")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["out", "building\n"],
      ["err", "warning\n"],
      ["out", "done\n"],
      ["onExit", 2, null, null],
      ["exited", 2, 2, null],
      ["out end"],
      ["err end"],
    ]);
  });

  test("a stream that ends without an exit line exits 0", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-stream", cmd: ["true"] }));
    ok(await h.deliver(ndjson("client/0")));
    ok(await h.deliver(msg.end("client/0", "shell", "client")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["onExit", 0, null, null], ["exited", 0, 0, null], ["out end"], ["err end"]]);
  });

  test("a cut stream is a SIGKILL: exited is 137", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-stream", cmd: ["make"] }));
    ok(await h.deliver(ndjson("client/0")));
    ok(await h.deliver(line("client/0", { stdout: "partial" })));
    ok(await h.deliver(msg.reset("client/0", "shell", "client")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["out", "partial"],
      ["onExit", null, "SIGKILL", null],
      ["exited", 137, null, "SIGKILL"],
      ["out end"],
      ["err end"],
    ]);
  });

  test("a connection cut before the answer: exited is 137, onExit gets SIGKILL, the streams end", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-stream", cmd: ["make"] }));
    ok(await h.deliver(msg.reset("client/0", "shell", "client")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["onExit", null, "SIGKILL", null],
      ["exited", 137, null, "SIGKILL"],
      ["out end"],
      ["err end"],
    ]);
    expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
  });

  for (const [signal, name, code] of [
    [undefined, "SIGTERM", 143],
    [9, "SIGKILL", 137],
    ["SIGINT", "SIGINT", 130],
    [1, "SIGHUP", 129],
  ] as const) {
    test(`kill(${signal ?? ""}) resets the request and exits ${code}`, async () => {
      const h = await opened();
      ok(await h.act({ kind: "bun-stream", cmd: ["sleep", "60"] }));
      ok(await h.deliver(ndjson("client/0")));
      const killed = ok(await h.act({ kind: "kill", ...(signal === undefined ? {} : { signal }) }));
      // Bun's kill returns nothing.
      expect(killed.result).toEqual([null, null]);
      expect(json(killed.out)).toEqual([{ conn: "client/0", from: "client", to: "shell", kind: "reset", reason: "aborted" }]);
      expect(ok(await h.act({ kind: "log" })).result).toEqual([["onExit", null, name, null], ["exited", code, null, name], ["out end"], ["err end"]]);
      expect(ok(await h.settle()).result).toEqual({ inFlight: 0 });
    });
  }

  test("kill before the answer arrives: the waiting request is reset", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-stream", cmd: ["sleep", "60"] }));
    const killed = ok(await h.act({ kind: "kill", signal: "SIGTERM" }));
    expect(json(killed.out)).toEqual([{ conn: "client/0", from: "client", to: "shell", kind: "reset", reason: "aborted" }]);
    // The answer crossing the reset is dropped.
    ok(await h.deliver(oneShot("client/0", { exitCode: 0 })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["onExit", null, "SIGTERM", null], ["exited", 143, null, "SIGTERM"], ["out end"], ["err end"]]);
  });

  test("an AbortSignal kills it", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-abortable", cmd: ["sleep", "60"] }));
    const aborted = ok(await h.act({ kind: "abort" }));
    expect(json(aborted.out)).toEqual([{ conn: "client/0", from: "client", to: "shell", kind: "reset", reason: "aborted" }]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["exited", 143, null, "SIGTERM", true]]);
  });

  test("a spawn error rejects exited with its code", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-run", cmd: ["nope"] }));
    ok(await h.deliver(oneShot("client/0", { error: "ENOENT", message: "Executable not found in $PATH: \"nope\"" }, 404)));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["error", "ENOENT", "Executable not found in $PATH: \"nope\""]]);
  });

  test("a spawn error mid-stream", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-run", cmd: ["nope"] }));
    ok(await h.deliver(ndjson("client/0")));
    ok(await h.deliver(line("client/0", { error: "EACCES" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["error", "EACCES", "spawn nope EACCES"]]);
  });
});

describe("js({ spawn }): node:child_process through the switch", () => {
  test("spawn: a ChildProcess with spawn, data, end, exit and close", async () => {
    const h = await opened();
    const cwdUrl = process.platform === "win32" ? "file:///C:/repo/" : "file:///repo/";
    const wantCwd = process.platform === "win32" ? "C:\\repo\\" : "/repo/";
    const sent = ok(await h.act({ kind: "cp-spawn", file: "git", args: ["log", "-1"], opts: { cwdUrl, env: { B: "2", A: "1" } } }));
    expect(sent.result).toEqual({ pid: 60000, stdout: false, stdin: false, spawnargs: ["git", "log", "-1"], spawnfile: "git" });
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["git", "log", "-1"], cwd: wantCwd, env: { A: "1", B: "2" } })]);
    ok(await h.deliver(oneShot("client/0", { exitCode: 0, stdout: "abc123\n", stderr: "hint\n" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["spawn"],
      ["stdout", "abc123\n"],
      ["stderr", "hint\n"],
      ["exit", 0, null],
      ["stdout end"],
      ["close", 0, null],
    ]);
  });

  test("stdio ignore: no streams; shell: true goes in the request", async () => {
    const h = await opened();
    const sent = ok(await h.act({ kind: "cp-spawn", file: "ls", opts: { stdio: "ignore", shell: true } }));
    expect(sent.result).toMatchObject({ stdout: true, stdin: true });
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["ls"], shell: true })]);
    ok(await h.deliver(oneShot("client/0", { exitCode: 3, stdout: "ignored" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn"], ["exit", 3, null], ["close", 3, null]]);
  });

  test("kill: exit and close with the signal, the request reset; a second kill is a no-op", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-spawn", file: "sleep", args: ["60"] }));
    ok(await h.deliver(ndjson("client/0")));
    ok(await h.deliver(line("client/0", { stdout: "tick\n" })));
    const killed = ok(await h.act({ kind: "cp-kill", signal: "SIGINT" }));
    expect(killed.result).toEqual([true, true, false]);
    expect(json(killed.out)).toEqual([{ conn: "client/0", from: "client", to: "shell", kind: "reset", reason: "aborted" }]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn"], ["stdout", "tick\n"], ["exit", null, "SIGINT"], ["stdout end"], ["close", null, "SIGINT"]]);
  });

  test("an aborted signal: spawn, an AbortError, then exit and close with SIGTERM", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-abortable", file: "sleep", args: ["60"] }));
    const aborted = ok(await h.act({ kind: "abort" }));
    expect(json(aborted.out)).toEqual([{ conn: "client/0", from: "client", to: "shell", kind: "reset", reason: "aborted" }]);
    // No answer came, but the process ends, so it spawned first (Node's order for an abort after the spawn).
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["spawn"],
      ["error", "AbortError", "ABORT_ERR"],
      ["exit", null, "SIGTERM"],
      ["stdout end"],
      ["close", null, "SIGTERM"],
    ]);
  });

  test("an already-aborted signal: nothing sent; spawn, an AbortError, then exit and close with SIGTERM", async () => {
    const h = await opened();
    const sent = ok(await h.act({ kind: "cp-pre-aborted", file: "sleep", args: ["60"] }));
    expect(json(sent.out)).toEqual([]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["spawn"],
      ["error", "AbortError", "ABORT_ERR"],
      ["exit", null, "SIGTERM"],
      ["stdout end"],
      ["close", null, "SIGTERM"],
    ]);
  });

  test("kill() before any listener, in the spawn's turn: spawn (killed already true), exit, close", async () => {
    const h = await opened();
    expect(ok(await h.act({ kind: "cp-kill-at-once", file: "sleep", args: ["60"] })).result).toBe(true);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn", true], ["exit", null, "SIGTERM"], ["close", null, "SIGTERM"]]);
  });

  test("kill() before the answer, in a later turn: spawn never runs on kill()'s stack, and sees killed", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-watch-killed", file: "sleep", args: ["60"] }));
    expect(ok(await h.act({ kind: "cp-kill", signal: "SIGINT" })).result).toEqual([true, true, false]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn", true], ["exit", null, "SIGINT"], ["close", null, "SIGINT"]]);
  });

  test("a spawn error: error with its code, no spawn event (only a process that starts emits spawn)", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-spawn", file: "nope" }));
    ok(await h.deliver(oneShot("client/0", { error: "ENOENT" })));
    const log = ok(await h.act({ kind: "log" })).result as unknown[][];
    expect(log[0]).toEqual(["error", "Error", "ENOENT"]);
    expect(log.some((e) => e[0] === "spawn")).toBe(false);
  });

  test("a connection cut before the answer is a SIGKILL: spawn, then exit and close", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-spawn", file: "sleep" }));
    ok(await h.deliver(msg.reset("client/0", "shell", "client")));
    // As in Node, every exit comes after a spawn: code waiting on spawn or error never hangs.
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn"], ["exit", null, "SIGKILL"], ["stdout end"], ["close", null, "SIGKILL"]]);
  });

  test("a connection cut after the headers, before the body ends, is a SIGKILL with spawn first", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-spawn", file: "sleep" }));
    ok(await h.deliver(msg.streamHead("client/0", "shell", "client", { "content-type": "application/json" })));
    ok(await h.deliver(msg.reset("client/0", "shell", "client")));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn"], ["exit", null, "SIGKILL"], ["stdout end"], ["close", null, "SIGKILL"]]);
  });

  test("kill before the answer: spawn, then exit and close with the signal", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-spawn", file: "sleep", args: ["60"] }));
    expect(ok(await h.act({ kind: "cp-kill", signal: "SIGTERM" })).result).toEqual([true, true, false]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["spawn"], ["exit", null, "SIGTERM"], ["stdout end"], ["close", null, "SIGTERM"]]);
  });

  test("exec: one command with shell: true; the callback gets stdout and stderr", async () => {
    const h = await opened();
    const sent = ok(await h.act({ kind: "exec", command: "echo hi | wc -c" }));
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["echo hi | wc -c"], shell: true })]);
    ok(await h.deliver(oneShot("client/0", { stdout: "3\n", stderr: "" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["exec", null, "3\n", ""]]);
  });

  test("exec: a failing command's error has its code", async () => {
    const h = await opened();
    ok(await h.act({ kind: "exec", command: "false" }));
    ok(await h.deliver(oneShot("client/0", { exitCode: 1, stderr: "boom\n" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["exec", { code: 1, killed: false, signal: null, message: "Command failed: false\nboom\n" }, "", "boom\n"]]);
  });

  test("exec: a timeout on tear's clock kills it with SIGTERM", async () => {
    const h = await opened();
    const sent = ok(await h.act({ kind: "exec", command: "sleep 60", opts: { timeout: 1000 } }));
    expect(sent.nextTimerNs).toBe(T + 1000n * MS);
    const fired = ok(await h.timers(T + 1000n * MS));
    expect(json(fired.out)).toEqual([{ conn: "client/0", from: "client", to: "shell", kind: "reset", reason: "aborted" }]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["exec", { code: null, killed: true, signal: "SIGTERM", message: "Command failed: sleep 60\n" }, "", ""]]);
  });

  test("promisify(exec) resolves { stdout, stderr } and rejects with them", async () => {
    const h = await opened();
    ok(await h.act({ kind: "exec-promise", command: "pwd" }));
    ok(await h.deliver(oneShot("client/0", { stdout: "/srv\n" })));
    ok(await h.act({ kind: "exec-promise", command: "false" }));
    ok(await h.deliver(oneShot("client/1", { exitCode: 2, stdout: "o", stderr: "e" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["resolved", { stdout: "/srv\n", stderr: "" }],
      ["rejected", 2, "o", "e"],
    ]);
  });

  test("execFile and promisify(execFile): file and args, no shell", async () => {
    const h = await opened();
    const sent = ok(await h.act({ kind: "execFile", file: "git", args: ["rev-parse", "HEAD"] }));
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["git", "rev-parse", "HEAD"] })]);
    ok(await h.deliver(oneShot("client/0", { stdout: "abc\n" })));
    const p = ok(await h.act({ kind: "execFile-promise", file: "ls", args: ["-a"] }));
    expect(json(p.out)).toEqual([spawnRequest("client/1", { cmd: ["ls", "-a"], cwd: "/srv" })]);
    ok(await h.deliver(oneShot("client/1", { stdout: ".\n" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["execFile", null, "abc\n", ""],
      ["resolved", { stdout: ".\n", stderr: "" }],
    ]);
  });
});

describe("js({ spawn }): what stays refused", () => {
  for (const api of [
    "Bun.spawnSync",
    "node:child_process spawnSync",
    "node:child_process execSync",
    "node:child_process execFileSync",
    "node:child_process fork",
  ]) {
    test(`${api} still fails as unhooked-traffic`, async () => {
      const h = await opened();
      const r = failed(await h.act({ kind: "sync", api }));
      expect(r.error.kind).toBe("unhooked-traffic");
      expect(r.error.message).toStartWith(`client: ${api} to `);
    });
  }

  test("a spawn service that isn't a node or service of the system is an escape", async () => {
    const h = await opened({ spawn: "shell", urls: URLS });
    const r = failed(await h.act({ kind: "bun-run", cmd: ["ls"] }));
    expect(r.error.kind).toBe("unhooked-traffic");
    expect(r.error.message).toContain("Bun.spawn to ls");
  });

  for (const api of ["Bun.spawn", "node:child_process spawn", "node:child_process exec"]) {
    test(`${api} between turns is refused, never a real process`, async () => {
      const h = await opened();
      ok(await h.act({ kind: "log" }));
      const app = h.host.appInstance!;
      const refused = SCRIPTS["leak"]!(app, { kind: "leak", api });
      expect(refused).toBe("refused");
      expect((app.log[0] as unknown[]).slice(0, 2)).toEqual(["leak", "SystemFailure"]);
      expect(String((app.log[0] as unknown[])[2])).toContain("while no turn is active");
      const next = failed(await h.act({ kind: "log" }));
      expect(next.error.kind).toBe("unhooked-traffic");
    });
  }
});

describe("js({ spawn }) on effect({ patchBuiltins: true })", () => {
  test("Bun.spawn and exec go through the switch", async () => {
    const h = await opened({ spawn: "shell", runtime: effect({ patchBuiltins: true }) });
    const sent = ok(await h.act({ kind: "bun-run", cmd: ["echo", "x"], opts: { stdout: "pipe" } }));
    expect(sent.result).toBe(60000);
    expect(json(sent.out)).toEqual([spawnRequest("client/0", { cmd: ["echo", "x"] })]);
    ok(await h.deliver(oneShot("client/0", { stdout: "x\n" })));
    ok(await h.act({ kind: "exec", command: "uname", opts: { timeout: 50 } }));
    ok(await h.deliver(oneShot("client/1", { stdout: "Linux\n" })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([
      ["done", "x\n", null, 0, 0, null, false],
      ["exec", null, "Linux\n", ""],
    ]);
  });
});

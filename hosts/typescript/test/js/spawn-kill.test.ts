/**
 * `process.kill` while a trial is open: a virtual child of `js({ spawn })` (by its PID, or `-pid`
 * for its process group) is killed through the switch, an exited one is `ESRCH`, and every other
 * PID (a real process, `0`, `-1`, the host itself with a real signal) fails as `unhooked-traffic`:
 * the OS `kill` is never called. Also `js({ env })` unsetting an inherited variable.
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { join } from "node:path";
import { getSystemErrorMap } from "node:util";
import { Effect } from "effect";
import { js } from "../../src/js/index.ts";
import { effect, effectHost } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { virtualPid } from "../../src/system/hooks.ts";
import { Driver } from "../effect-system/helpers.ts";
import { T, URLS, drive, failed, json, msg, ok, spawnHost } from "./helpers.ts";

const require = createRequire(import.meta.url);
const cp = () => require("node:child_process") as typeof import("node:child_process");

const SHELL_URLS = { ...URLS, shell: "http://shell.tear.test" };
/** The first child PID: above every host's virtual PID (10000..59999). */
const FIRST = 60000;

// What reaches `process.kill` while tear's hook isn't installed: recorded, never sent to the OS.
// tear's raw `kill` was captured before this runs, so it isn't stubbed here: in-process cases
// only use signal 0, and real signals to foreign PIDs are tested in a host process whose raw
// `kill` is a stub (`fixtures/kill-spy-preload.ts`).
const realKill = process.kill;
const osKills: unknown[][] = [];
beforeAll(() => {
  process.kill = ((pid: number, signal?: string | number) => {
    osKills.push([pid, signal]);
    return true;
  }) as typeof process.kill;
});
afterAll(() => {
  process.kill = realKill;
});

interface App {
  log: unknown[];
  pid?: number;
}

type Script = (app: App, a: Record<string, unknown>) => unknown;

const SCRIPTS: Record<string, Script> = {
  "cp-sleep": (app) => {
    const child = cp().spawn("sleep", ["60"]);
    child.on("exit", (c, s) => app.log.push(["exit", c, s]));
    child.on("close", (c, s) => app.log.push(["close", c, s]));
    app.pid = child.pid;
    return child.pid;
  },
  "bun-sleep": (app) => {
    const p = Bun.spawn(["sleep", "60"]);
    void p.exited.then((status) => app.log.push(["exited", status, p.signalCode, p.killed]));
    app.pid = p.pid;
    return p.pid;
  },
  kill: (_app, a) => {
    try {
      return { returned: process.kill(a["pid"] as number, a["signal"] as string | number | undefined) };
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      return { name: err.name, code: err.code ?? null, errno: err.errno ?? null, syscall: err.syscall ?? null, message: err.message };
    }
  },
  "kill-self": (_app, a) => process.kill(process.pid, a["signal"] as string | number),
  "self-pid": () => process.pid,
  "cp-kill-string-0": () => {
    const child = cp().spawn("sleep", ["60"]);
    try {
      return child.kill("0" as never);
    } catch (e) {
      return { code: (e as NodeJS.ErrnoException).code };
    }
  },
  "bad-kill-signal": () => {
    let code: unknown = null;
    try {
      cp().spawn("sleep", ["60"], { killSignal: "NOTASIG" as never });
    } catch (e) {
      code = (e as NodeJS.ErrnoException).code;
    }
    return [code, Bun.spawn(["next"]).pid];
  },
  log: (app) => app.log.splice(0),
};

function host(stop?: (app: App) => void) {
  return drive(
    js<App, Record<string, unknown>>({
      runtime: builtins(),
      spawn: "shell",
      start: () => ({ log: [] }),
      act: (app, a) => SCRIPTS[a["kind"] as string]!(app, a),
      ...(stop === undefined ? {} : { stop }),
    }),
    "client",
  );
}

let current: ReturnType<typeof host> | null = null;
afterEach(async () => {
  await current?.close();
  current = null;
  osKills.length = 0;
});

async function opened(stop?: (app: App) => void) {
  const h = (current = host(stop));
  ok(await h.open({ urls: SHELL_URLS }));
  return h;
}

const reset = (conn: string) => ({ conn, from: "client", to: "shell", kind: "reset", reason: "aborted" });
const answer = (conn: string, v: unknown) => msg.response(conn, "shell", "client", JSON.stringify(v));
const ESRCH_ERRNO = [...getSystemErrorMap()].find(([, [name]]) => name === "ESRCH")?.[0] ?? -3;
const esrch = (pid: number) => ({ name: "Error", code: "ESRCH", errno: ESRCH_ERRNO, syscall: "kill", message: `kill ESRCH ${pid}` });

describe("process.kill on the trial's virtual children", () => {
  test("signal 0 probes a running child (true) and an exited one throws ESRCH", async () => {
    const h = await opened();
    expect(ok(await h.act({ kind: "cp-sleep" })).result).toBe(FIRST);
    const probe = ok(await h.act({ kind: "kill", pid: FIRST, signal: 0 }));
    expect(probe.result).toEqual({ returned: true });
    expect(probe.out).toEqual([]);
    expect(ok(await h.act({ kind: "kill", pid: -FIRST, signal: 0 })).result).toEqual({ returned: true });
    ok(await h.deliver(answer("client/0", { exitCode: 0 })));
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["exit", 0, null], ["close", 0, null]]);
    expect(ok(await h.act({ kind: "kill", pid: FIRST, signal: 0 })).result).toEqual(esrch(FIRST));
    expect(ok(await h.act({ kind: "kill", pid: -FIRST, signal: "SIGTERM" })).result).toEqual(esrch(-FIRST));
    expect(osKills).toEqual([]);
  });

  test("process.kill(-pid, 'SIGTERM') kills the child's process group: a reset, exit and close with SIGTERM", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-sleep" }));
    const r = ok(await h.act({ kind: "kill", pid: -FIRST, signal: "SIGTERM" }));
    expect(r.result).toEqual({ returned: true });
    expect(json(r.out)).toEqual([reset("client/0")]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["exit", null, "SIGTERM"], ["close", null, "SIGTERM"]]);
    expect(ok(await h.act({ kind: "kill", pid: FIRST, signal: 0 })).result).toEqual(esrch(FIRST));
    expect(osKills).toEqual([]);
  });

  test("process.kill(pid) kills a Bun.spawn child with SIGTERM by default", async () => {
    const h = await opened();
    ok(await h.act({ kind: "bun-sleep" }));
    const r = ok(await h.act({ kind: "kill", pid: FIRST }));
    expect(r.result).toEqual({ returned: true });
    expect(json(r.out)).toEqual([reset("client/0")]);
    expect(ok(await h.act({ kind: "log" })).result).toEqual([["exited", 143, "SIGTERM", true]]);
    expect(osKills).toEqual([]);
  });

  test("the host's stop can kill a running child's process group", async () => {
    const h = await opened((app) => {
      process.kill(-app.pid!, "SIGTERM");
    });
    ok(await h.act({ kind: "cp-sleep" }));
    const app = h.host.appInstance as App;
    current = null;
    ok(await h.close());
    expect(app.log).toContainEqual(["exit", null, "SIGTERM"]);
    expect(osKills).toEqual([]);
  });
});

describe("every other process.kill fails as unhooked-traffic and never reaches the OS", () => {
  // Signal 0 here: a real signal to these is tested in a host process whose raw kill is a stub.
  for (const pid of [999999, -999999, -1, 0, FIRST + 1]) {
    test(`process.kill(${pid}, 0)`, async () => {
      const h = await opened();
      ok(await h.act({ kind: "cp-sleep" }));
      // The app swallows the error; the request still fails.
      const f = failed(await h.act({ kind: "kill", pid, signal: 0 }));
      expect(f.error.kind).toBe("unhooked-traffic");
      expect(f.error.message).toContain("process.kill");
      expect(osKills).toEqual([]);
    });
  }

  test("the host itself: signal 0 is true", async () => {
    const h = await opened();
    expect(ok(await h.act({ kind: "kill-self", signal: 0 })).result).toBe(true);
    expect(failed(await h.act({ kind: "kill", pid: -virtualPid("client"), signal: 0 })).error.kind).toBe("unhooked-traffic");
    expect(osKills).toEqual([]);
  });

  test("a pid that isn't a 32-bit integer is ERR_INVALID_ARG_TYPE", async () => {
    const h = await opened();
    for (const pid of [String(FIRST), 1.5, Number.NaN, 1e25, 2 ** 31, -(2 ** 31) - 1]) {
      const r = ok(await h.act({ kind: "kill", pid, signal: 0 }));
      expect(r.result).toMatchObject({ name: "TypeError", code: "ERR_INVALID_ARG_TYPE" });
    }
    expect((ok(await h.act({ kind: "kill", signal: 0 })).result as { message: string }).message).toBe('The "pid" argument must be of type number. Received undefined');
    expect(osKills).toEqual([]);
  });

  test("only numeric 0 is the liveness probe: the string '0' or an unknown signal is ERR_UNKNOWN_SIGNAL", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-sleep" }));
    for (const [pid, signal] of [[FIRST, "0"], [-FIRST, "NOTASIG"], [virtualPid("client"), "0"], [virtualPid("client"), "NOTASIG"], [999999, "0"]] as const) {
      const r = ok(await h.act({ kind: "kill", pid, signal }));
      expect(r.result).toMatchObject({ name: "TypeError", code: "ERR_UNKNOWN_SIGNAL", message: `Unknown signal: ${signal}` });
    }
    // The child is still running.
    expect(ok(await h.act({ kind: "kill", pid: FIRST, signal: 0 })).result).toEqual({ returned: true });
    expect(ok(await h.act({ kind: "cp-kill-string-0" })).result).toMatchObject({ code: "ERR_UNKNOWN_SIGNAL" });
    expect(osKills).toEqual([]);
  });

  test("an invalid killSignal throws before the child takes a PID: none is left behind", async () => {
    const h = await opened();
    expect(ok(await h.act({ kind: "bad-kill-signal" })).result).toEqual(["ERR_UNKNOWN_SIGNAL", FIRST]);
    // The PID the failed spawn would have had belongs to the next child; nothing else is tracked.
    expect(failed(await h.act({ kind: "kill", pid: FIRST + 1, signal: 0 })).error.kind).toBe("unhooked-traffic");
  });

  test("child PIDs never collide with the host's own PID", async () => {
    // A node whose virtual PID is where child PIDs used to start.
    let name = "n";
    for (let i = 0; virtualPid(name) !== 20000; i++) name = `n${i}`;
    const h = (current = drive(
      js<App, Record<string, unknown>>({
        runtime: builtins(),
        spawn: "shell",
        start: () => ({ log: [] }),
        act: (app, a) => SCRIPTS[a["kind"] as string]!(app, a),
      }),
      name,
    ) as ReturnType<typeof host>);
    ok(await h.open({ urls: SHELL_URLS }));
    const self = ok(await h.act({ kind: "self-pid" })).result;
    expect(self).toBe(20000);
    const pid = ok(await h.act({ kind: "cp-sleep" })).result as number;
    expect(pid).not.toBe(self);
    expect(pid).toBeGreaterThan(59999);
    ok(await h.deliver(msg.response(`${name}/0`, "shell", name, JSON.stringify({ exitCode: 0 }))));
    expect(ok(await h.act({ kind: "kill-self", signal: 0 })).result).toBe(true);
    expect(osKills).toEqual([]);
  });

  test("between turns, even a running child's kill is refused and fails the next request", async () => {
    const h = await opened();
    ok(await h.act({ kind: "cp-sleep" }));
    let thrown: unknown = null;
    try {
      process.kill(-FIRST, 0);
    } catch (e) {
      thrown = e;
    }
    expect((thrown as Error).message).toContain("while no turn is active");
    expect((thrown as Error).message).not.toContain("not a subprocess");
    const f = failed(await h.act({ kind: "log" }));
    expect(f.error.kind).toBe("unhooked-traffic");
    expect(f.error.message).toContain("process.kill");
    expect(osKills).toEqual([]);
  });

  test("outside any trial, process.kill is the original", async () => {
    const h = await opened();
    expect(process.kill).not.toBe(realKill);
    await h.close();
    current = null;
    process.kill(424242, 0);
    expect(osKills).toEqual([[424242, 0]]);
  });
});

describe("process.kill in a host process never calls the OS kill", () => {
  test("a process-group kill of a child, and a foreign PID, under the preloads", async () => {
    const spy = join(import.meta.dir, "fixtures", "kill-spy-preload.ts");
    const h = spawnHost(join(import.meta.dir, "fixtures", "spawn-host.ts"), [], undefined, [spy]);
    const act = (way: string) => h.send({ op: "act", node: "solo", nowNs: T, action: { way }, schedules: {} });
    ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: SHELL_URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false }));
    expect(ok(await act("sleep")).result).toBe(FIRST);
    const killed = ok(await act("kill group"));
    expect(killed.result).toBe(true);
    expect(killed.out.map((m) => `${m.kind} ${m.to}`)).toEqual(["reset shell"]);
    expect(ok(await act("log")).result).toEqual([["exit", null, "SIGTERM"]]);
    // Real signals to every PID that isn't the trial's child: refused, and the stub never called.
    for (const way of ["kill -1", "kill 0", "kill 999999", "kill self", "kill self group"]) {
      const foreign = await act(way);
      expect([way, foreign.ok ? "ok" : foreign.error.kind]).toEqual([way, "unhooked-traffic"]);
    }
    await h.send({ op: "close" });
    expect(await h.exit()).toBe(0);
    expect(await h.stderr).not.toContain("os kill");
  });
});

describe("process.kill on an exited child has libuv's errno on Windows", () => {
  const WINDOWS_ERRNO = join(import.meta.dir, "fixtures", "windows-errno-preload.ts");
  const ESRCH = { code: "ESRCH", errno: -4040, syscall: "kill" };

  test("a child of js({ spawn })", async () => {
    const h = spawnHost(join(import.meta.dir, "fixtures", "spawn-host.ts"), [], undefined, [WINDOWS_ERRNO]);
    const act = (way: string) => h.send({ op: "act", node: "solo", nowNs: T, action: { way }, schedules: {} });
    try {
      ok(await h.send({ op: "open", seed: 1n, nowNs: T, nodes: ["solo"], urls: SHELL_URLS, dataDir: "/tmp/opencode/tear-bun-trial", bug: null, restart: false }));
      ok(await act("sleep"));
      expect(ok(await act("probe sleeper")).result).toBe(true);
      ok(await act("kill group"));
      expect(ok(await act("probe sleeper")).result).toEqual(ESRCH);
      ok(await h.send({ op: "close" }));
    } finally {
      await h.exit();
    }
  });

  test("a real subprocess of a dst test", () => {
    const seen = execFileSync("bun", ["--preload", WINDOWS_ERRNO, join(import.meta.dir, "fixtures", "dst-exited-kill.ts")], { encoding: "utf8" });
    expect(JSON.parse(seen)).toEqual(ESRCH);
  });
});

describe("process.kill on effect() runtimes", () => {
  test("js({ runtime: effect({ patchBuiltins: true }), spawn }): a child is killed in a turn, refused between turns", async () => {
    const h = drive(
      js<App, Record<string, unknown>>({
        runtime: effect({ patchBuiltins: true }),
        spawn: "shell",
        start: () => ({ log: [] }),
        act: (app, a) => SCRIPTS[a["kind"] as string]!(app, a),
      }),
      "client",
    );
    try {
      ok(await h.open({ urls: SHELL_URLS }));
      ok(await h.act({ kind: "cp-sleep" }));
      ok(await h.act({ kind: "cp-sleep" }));
      const r = ok(await h.act({ kind: "kill", pid: -FIRST, signal: "SIGTERM" }));
      expect(r.result).toEqual({ returned: true });
      expect(json(r.out)).toEqual([reset("client/0")]);
      expect(() => process.kill(FIRST + 1, 0)).toThrow(/process\.kill/);
      expect(failed(await h.act({ kind: "log" })).error.kind).toBe("unhooked-traffic");
    } finally {
      await h.close();
    }
    expect(osKills).toEqual([]);
  });

  test("effectHost({ runtime: effect({ patchBuiltins: true }) }): the self probe, and ERR_UNKNOWN_SIGNAL", async () => {
    const node = new Driver(
      effectHost({
        runtime: effect({ patchBuiltins: true }),
        layer: (tear) => tear.runtime,
        act: (a: unknown) =>
          Effect.sync(() => {
            const { pid, signal } = a as { pid?: number; signal: string | number };
            try {
              return process.kill(pid ?? process.pid, signal);
            } catch (e) {
              return (e as NodeJS.ErrnoException).code;
            }
          }),
        observe: () => Effect.succeed(null),
      }),
      "mixed",
    );
    try {
      ok(await node.open());
      expect(ok(await node.act({ signal: 0 })).result).toBe(true);
      expect(ok(await node.act({ signal: "NOTASIG" })).result).toBe("ERR_UNKNOWN_SIGNAL");
      expect(ok(await node.act({ signal: "0" })).result).toBe("ERR_UNKNOWN_SIGNAL");
      expect(failed(await node.act({ pid: 999999, signal: 0 })).error.kind).toBe("unhooked-traffic");
    } finally {
      await node.close();
    }
    expect(osKills).toEqual([]);
  });

  test("a pure effectHost() (watch mode): a swallowed process.kill still fails the turn", async () => {
    const node = new Driver(
      effectHost({
        layer: (tear) => tear.runtime,
        act: () =>
          Effect.sync(() => {
            try {
              process.kill(FIRST, 0);
            } catch {
              // Swallowed.
            }
            return "swallowed";
          }),
        observe: () => Effect.succeed(null),
      }),
      "pure",
    );
    try {
      ok(await node.open());
      const f = failed(await node.act({}));
      expect(f.error.kind).toBe("unhooked-traffic");
      expect(f.error.message).toContain("process.kill");
    } finally {
      await node.close();
    }
    expect(osKills).toEqual([]);
  });
});

describe("js({ env }) unsets a variable mapped to undefined", () => {
  test("unset during the trial, restored after close", async () => {
    process.env["TEAR_TEST_UNSET_ME"] = "original";
    delete process.env["TEAR_TEST_SET_ME"];
    const h = drive(
      js<null, string>({
        runtime: builtins(),
        env: () => ({ TEAR_TEST_UNSET_ME: undefined, TEAR_TEST_SET_ME: "ok" }),
        start: () => null,
        act: () => [process.env["TEAR_TEST_UNSET_ME"] ?? null, "TEAR_TEST_UNSET_ME" in process.env, process.env["TEAR_TEST_SET_ME"] ?? null],
      }),
      "solo",
    );
    ok(await h.open());
    expect(ok(await h.act("env")).result).toEqual([null, false, "ok"]);
    ok(await h.close());
    expect(process.env["TEAR_TEST_UNSET_ME"]).toBe("original");
    expect("TEAR_TEST_SET_ME" in process.env).toBe(false);
    delete process.env["TEAR_TEST_UNSET_ME"];
  });
});

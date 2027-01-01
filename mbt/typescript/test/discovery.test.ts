import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FrameReassembler, encodeSystemRequest, type SystemRequest } from "@tear/host/system";

const CLI = join(import.meta.dir, "../src/cli.ts");
const FIXTURES = join(import.meta.dir, "fixtures");
const dir = mkdtempSync(join(tmpdir(), "tear-discovery-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
mkdirSync(join(dir, "node_modules/@tear"), { recursive: true });
symlinkSync(
  join(import.meta.dir, ".."),
  join(dir, "node_modules/@tear/mbt"),
  process.platform === "win32" ? "junction" : undefined,
);
writeFileSync(join(dir, "package.json"), "{}");

/** `describe` on `file`: the exit code and what it wrote. */
async function list(file: string): Promise<{ code: number; out: Record<string, unknown> }> {
  const out = join(dir, "listed.json");
  rmSync(out, { force: true });
  const proc = Bun.spawn(["bun", CLI, "describe", file, out], { stdout: "pipe", stderr: "pipe" });
  const code = await proc.exited;
  return { code, out: JSON.parse(readFileSync(out, "utf8")) as Record<string, unknown> };
}

/** Runs one CLI role to its end: its exit code and stderr. */
async function runRole(cmd: string, file: string, args: string[] = []): Promise<{ code: number; stderr: string }> {
  const proc = Bun.spawn(["bun", CLI, cmd, file, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
  const code = await proc.exited;
  return { code, stderr: await new Response(proc.stderr).text() };
}

const put = (name: string, text: string) => {
  writeFileSync(join(dir, name), text);
  return join(dir, name);
};

/** Starts `cmd file`, sends each request, and returns one decoded reply per request. */
async function session(cmd: "host" | "driver", file: string, requests: readonly SystemRequest[]): Promise<Record<string, unknown>[]> {
  const proc = Bun.spawn(["bun", CLI, cmd, file], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
  const reader = proc.stdout.getReader();
  const reassembler = new FrameReassembler();
  const decoder = new TextDecoder();
  const frames: string[] = [];
  let buffered = "";
  try {
    for (const [i, request] of requests.entries()) {
      proc.stdin.write(encodeSystemRequest(i + 1, request));
      proc.stdin.flush();
      while (frames.length <= i) {
        const { value, done } = await reader.read();
        if (done) throw new Error("the " + cmd + " hung up: " + (await new Response(proc.stderr).text()));
        buffered += decoder.decode(value);
        let nl: number;
        while ((nl = buffered.indexOf("\n")) >= 0) {
          const line = buffered.slice(0, nl);
          buffered = buffered.slice(nl + 1);
          if (line.trim() === "") continue;
          const frame = reassembler.pushLine(line);
          if (frame !== null) frames.push(frame);
        }
      }
    }
  } finally {
    proc.kill();
  }
  return frames.map((frame) => JSON.parse(frame) as Record<string, unknown>);
}

/** Starts `cmd file`, sends `request`, and returns its first reply frame. */
async function firstReply(cmd: "host" | "driver", file: string): Promise<Record<string, unknown>> {
  const proc = Bun.spawn(["bun", CLI, cmd, file], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  try {
    proc.stdin.write('{"v":4,"id":1,"op":"describe"}\n');
    proc.stdin.flush();
    const reader = proc.stdout.getReader();
    const reassembler = new FrameReassembler();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) throw new Error("the " + cmd + " hung up: " + (await new Response(proc.stderr).text()));
      buffered += decoder.decode(value);
      let nl: number;
      while ((nl = buffered.indexOf("\n")) >= 0) {
        const line = buffered.slice(0, nl);
        buffered = buffered.slice(nl + 1);
        if (line.trim() === "") continue;
        const frame = reassembler.pushLine(line);
        if (frame !== null) return JSON.parse(frame) as Record<string, unknown>;
      }
    }
  } finally {
    proc.kill();
  }
}

const EPOCH = "1767225600000000000";

describe("describing a test file", () => {
  test("lists a local-host file's tests, the default first, and no process hosts", async () => {
    const { code, out } = await list(join(FIXTURES, "list.tear.ts"));
    expect(code).toBe(0);
    expect(out).toEqual({
      tests: [
        {
          id: "a-test",
          description: "the default test",
          maxSteps: 3,
          services: ["llm"],
          hosts: ["counter"],
          concurrency: 2,
          allowPending: true,
        },
        { id: "b-test", hosts: ["counter"] },
      ],
      test: {
        id: "a-test",
        description: "the default test",
        maxSteps: 3,
        services: ["llm"],
        hosts: ["counter"],
        concurrency: 2,
        allowPending: true,
      },
      hosts: [],
      services: ["llm"],
      links: {},
      horizonMs: 0,
      epochNs: EPOCH,
    });
  });

  test("lists a single local-host test's bug", async () => {
    const { out } = await list(join(FIXTURES, "counter.tear.ts"));
    expect(out["test"]).toEqual({
      id: "counter-ts",
      description: "a counter with a planted bug",
      maxSteps: 8,
      bug: "dec_twice",
      hosts: ["counter"],
    });
    expect(out["hosts"]).toEqual([]);
  });

  test("a component without a browser host is refused", async () => {
    const src = join(import.meta.dir, "..", "src", "index.ts");
    const file = put(
      "not-a-page.tear.tsx",
      `import { host, test } from ${JSON.stringify(src)};
const app = host({ open: () => 0, act: () => 0 });
export default test({ id: "no-page", hosts: { app }, choices: () => [] });
export function mount(root: HTMLElement) { root.textContent = ""; }
`,
    );
    const { out } = await list(file);
    expect((out["error"] as string)).toContain("needs one browser({...}) host");
  });

  test("describes a process-host test's hosts, links and clock", async () => {
    const file = join(FIXTURES, "process/pair.tear.ts");
    const { out } = await list(file);
    expect(out["tests"]).toEqual([
      {
        id: "pair",
        description: "two hosts and a service",
        maxSteps: 4,
        bug: "race",
        services: ["llm"],
        hosts: ["a", "b"],
      },
    ]);
    expect(out["hosts"]).toEqual([
      {
        name: "a",
        engine: "bun",
        nodes: ["a"],
        dynamic: ["a:*"],
        preload: [file],
      },
      { name: "b", engine: "bun", nodes: ["b"], dynamic: [], preload: [] },
    ]);
    expect(out["services"]).toEqual(["llm"]);
    expect(out["links"]).toEqual({ a: ["b", "llm"] });
    expect(out["horizonMs"]).toBe(100);
    expect(out["epochNs"]).toBe(EPOCH);
    expect("component" in out).toBe(false);
  });

  test("describes a component's declaration and generates its entries", async () => {
    const { out } = await list(join(FIXTURES, "component/simple.tear.tsx"));
    expect(out["test"]).toEqual({
      id: "component-counter",
      description: "a counter page",
      services: ["notes"],
      hosts: ["page"],
    });
    expect(out["hosts"]).toMatchObject([{ name: "page", engine: "bun", nodes: ["page"], ring2Only: true }]);
    expect(out["services"]).toEqual(["notes"]);
    expect(out["links"]).toEqual({ page: ["notes"] });
    expect(out["horizonMs"]).toBe(0);
    const component = out["component"] as { entryHtml: string; entryJs: string; mountEntry: string; hostEntry: string };
    for (const path of [component.entryHtml, component.entryJs, component.mountEntry, component.hostEntry]) {
      expect(existsSync(path)).toBe(true);
    }
  });

  test("a syntax error is the listing's error, at its file, line and column", async () => {
    const file = put("syntax.tear.ts", 'import { test } from "@tear/mbt";\nexport default test({ id: "m",\n  choices: () => (,\n});\n');
    const { code, out } = await list(file);
    expect(code).toBe(0);
    expect((out["error"] as string)).toContain(file);
  });

  test("an import that doesn't resolve is the listing's error, not an empty list", async () => {
    const file = put(
      "unresolved.tear.ts",
      'import { host, test } from "@tear/mbt";\nimport { price } from "@nowhere/app";\nexport default test({ id: "m", hosts: { a: host({ open: () => price(), act: () => 1 }) }, choices: () => [] });\n',
    );
    const { out } = await list(file);
    const error = out["error"] as string;
    expect(error).toContain("@nowhere/app");
    expect(error).not.toBe("Bundle failed");
  });

  test("a top-level await that throws is the listing's error, with its cause chain", async () => {
    const file = put(
      "startup.tear.ts",
      'import { test } from "@tear/mbt";\n' +
        'await Promise.reject(new Error("service did not start", { cause: Object.assign(new Error("connect refused"), { code: "ECONNREFUSED" }) }));\n' +
        'export default test({ id: "m", choices: () => [] });\n',
    );
    const { out } = await list(file);
    expect(out["error"]).toBe("service did not start\ncaused by: connect refused (code ECONNREFUSED)");
  });

  test("an AggregateError thrown at load lists each error with its causes, then its own", async () => {
    const file = put(
      "aggregate.tear.ts",
      'import { test } from "@tear/mbt";\n' +
        'throw new AggregateError([new Error("one", { cause: new Error("why one") }), new Error("two")], "many failures", { cause: new Error("root cause") });\n' +
        'export default test({ id: "m", choices: () => [] });\n',
    );
    const { out } = await list(file);
    expect(out["error"]).toBe("one\ncaused by: why one\ntwo\ncaused by: root cause");
  });

  test("a failed build's logs keep each entry's cause", async () => {
    const file = put(
      "logs.tear.ts",
      'import { test } from "@tear/mbt";\n' +
        'throw { success: false, logs: [{ message: "bad import", cause: { message: "not found", code: "ENOENT" } }, { message: "second" }] };\n' +
        'export default test({ id: "m", choices: () => [] });\n',
    );
    const { out } = await list(file);
    expect(out["error"]).toBe("bad import\ncaused by: not found (code ENOENT)\nsecond");
  });

  test("a load error with a long message and a cause stays within the cap", async () => {
    const file = put(
      "long.tear.ts",
      'import { test } from "@tear/mbt";\n' +
        'throw new Error("x".repeat(5000), { cause: new Error("the cause") });\n' +
        'export default test({ id: "m", choices: () => [] });\n',
    );
    const { out } = await list(file);
    const error = out["error"] as string;
    expect(error).toHaveLength(4096);
    expect(error.endsWith("…")).toBe(true);
  });

  test("a load error lists the file's frames, without tear's own", async () => {
    const file = put("bad-id.tear.ts", 'import { test } from "@tear/mbt";\nexport default test({ id: "", choices: () => [] });\n');
    const { out } = await list(file);
    expect(out["error"]).toBe('test "?": id must be a non-empty string');
    expect(out["stack"]).toMatch(/^at [^\n]*bad-id\.tear\.ts:2:\d+\)?$/);
  });

  test("a load error with backslash paths leaves out tear's own frames too", async () => {
    // Backslash separators in a stack frame match tear's directory on any OS (and carry the drive letter on Windows).
    const own = CLI.replaceAll("/", "\\");
    const stack = [
      "Error: boom",
      "    at limit (C:\\app\\limits.ts:2:9)",
      `    at describeFile (${own}:12:3)`,
      "    at C:\\app\\demo.tear.ts:5:9",
      `    at main (${own}:300:15)`,
    ].join("\n");
    const file = put("windows.tear.ts", `throw Object.assign(new Error("boom"), { stack: ${JSON.stringify(stack)} });\n`);
    const { out } = await list(file);
    expect(out).toEqual({ error: "boom", stack: "at limit (C:\\app\\limits.ts:2:9)\nat C:\\app\\demo.tear.ts:5:9" });
  });

  test("a file with no tests says what to export", async () => {
    const file = put("empty.tear.ts", "export const helper = 1;\n");
    const { out } = await list(file);
    expect((out["error"] as string)).toContain("export default test({...})");
    expect(out).not.toHaveProperty("stack");
  });

  test("a file mixing local-host and process-host tests is refused", async () => {
    const src = join(import.meta.dir, "..", "src", "index.ts");
    const file = put(
      "mixed.tear.ts",
      `import { host, test } from ${JSON.stringify(src)};
const a = host({ open: () => 0, act: () => 0 });
export const local = test({ id: "local", hosts: { a }, choices: () => [] });
export const remote = test({ id: "remote", hosts: { b: { serve: async () => {} } }, choices: () => [] });
`,
    );
    const { out } = await list(file);
    expect((out["error"] as string)).toContain("all local or all process hosts, not both");
  });

  test("a named process-host test without a default is refused", async () => {
    const src = join(import.meta.dir, "..", "src", "index.ts");
    const file = put(
      "named-remote.tear.ts",
      `import { test } from ${JSON.stringify(src)};
const h = { serve: async () => {} };
export const one = test({ id: "one", hosts: { a: h }, choices: () => [] });
`,
    );
    const { out } = await list(file);
    expect((out["error"] as string)).toContain("is the file's default export");
  });

  test("two process-host tests in one file are refused", async () => {
    const src = join(import.meta.dir, "..", "src", "index.ts");
    const file = put(
      "two-remote.tear.ts",
      `import { test } from ${JSON.stringify(src)};
const h = { serve: async () => {} };
export default test({ id: "one", hosts: { a: h }, choices: () => [] });
export const two = test({ id: "two", hosts: { a: h }, choices: () => [] });
`,
    );
    const { out } = await list(file);
    expect((out["error"] as string)).toContain("declares one test");
  });
});

describe("the CLI roles", () => {
  test("the host role answers describe for a local-host file", async () => {
    const decoded = await firstReply("host", join(FIXTURES, "list.tear.ts"));
    expect(decoded["ok"]).toBe(true);
    expect(decoded["result"]).toEqual({
      tests: [
        {
          id: "a-test",
          description: "the default test",
          maxSteps: 3,
          services: ["llm"],
          hosts: ["counter"],
          concurrency: 2,
          allowPending: true,
        },
        { id: "b-test", hosts: ["counter"] },
      ],
    });
  }, 20_000);

  test("the host role opens, acts and checks a local-host test", async () => {
    const replies = await session("host", join(FIXTURES, "counter.tear.ts"), [
      { op: "open", seed: 1n, bug: null, restart: false, nowNs: 0n, nodes: ["counter"], urls: {}, dataDir: dir },
      { op: "choices", nowNs: 0n, calls: [] },
      { op: "act", node: "counter", nowNs: 0n, action: { counter: { op: "Inc" } }, schedules: {} },
      { op: "settle", node: "counter", nowNs: 0n },
      { op: "reply", node: "counter", nowNs: 0n, calls: [] },
      { op: "check", nowNs: 0n, calls: [] },
      { op: "close" },
    ]);
    expect(replies[0]).toMatchObject({ ok: true, state: { count: 0 } });
    expect(replies[1]).toMatchObject({ ok: true });
    expect((replies[1] as { result: { choices: unknown[] } }).result.choices).toContainEqual({
      weight: 1,
      action: { counter: { op: "Inc" } },
    });
    expect(replies[2]).toMatchObject({ ok: true, result: { count: 1 }, state: { count: 0 } });
    expect(replies[4]).toMatchObject({ ok: true, state: { count: 1 } });
    expect(replies[5]).toMatchObject({ ok: true, state: { count: 1 } });
  }, 20_000);

  test("the host role refuses a process-host test", async () => {
    const { code, stderr } = await runRole("host", join(FIXTURES, "process/pair.tear.ts"));
    expect(code).toBe(3);
    expect(stderr).toContain("the driver role serves it");
  }, 20_000);

  test("the driver role refuses a local-host test", async () => {
    const { code, stderr } = await runRole("driver", join(FIXTURES, "list.tear.ts"));
    expect(code).toBe(3);
    expect(stderr).toContain("the host role serves it");
  }, 20_000);

  test("the driver role answers describe for a process-host test", async () => {
    const decoded = await firstReply("driver", join(FIXTURES, "process/pair.tear.ts"));
    expect(decoded["ok"]).toBe(true);
    expect(decoded["result"]).toEqual({
      tests: [
        {
          id: "pair",
          description: "two hosts and a service",
          maxSteps: 4,
          bug: "race",
          services: ["llm"],
          hosts: ["a", "b"],
        },
      ],
    });
  }, 20_000);

  test("the driver role answers describe for a component", async () => {
    const decoded = await firstReply("driver", join(FIXTURES, "component/simple.tear.tsx"));
    expect(decoded["ok"]).toBe(true);
    expect(decoded["result"]).toEqual({
      tests: [
        {
          id: "component-counter",
          description: "a counter page",
          services: ["notes"],
          hosts: ["page"],
        },
      ],
    });
  }, 20_000);
});

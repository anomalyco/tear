import { describe, expect, test as bun } from "bun:test";
import { declareExtraProcesses, extraProcesses } from "@tear/host";
import {
  TestFailure,
  assert,
  choice,
  env,
  expect as tearExpect,
  fail,
  g,
  generated,
  host,
  isLocalHost,
  isTest,
  knownBug,
  service,
  test,
  testInfo,
} from "../src/index.ts";

const counter = host<{ n: number }, { op: "Inc" }, number, { n: number }>({
  open: () => ({ n: 0 }),
  act: (app) => {
    app.n += 1;
    return app.n;
  },
  observe: (app) => ({ n: app.n }),
});

const remote = { serve: async () => {} };

describe("test()", () => {
  bun("declares a test and keeps its metadata", () => {
    const t = test({
      id: "counter",
      description: "counts",
      maxSteps: 4,
      bug: "race",
      services: ["llm"],
      hosts: { counter },
      choices: () => [choice({ op: "Inc" })],
    });
    expect(isTest(t)).toBe(true);
    expect(t.kind).toBe("tear-test");
    expect(t.id).toBe("counter");
    expect(t.description).toBe("counts");
    expect(t.maxSteps).toBe(4);
    expect(t.bug).toBe("race");
    expect(t.services).toEqual(["llm"]);
    expect(t.links).toBeUndefined();
    expect(t.horizonMs).toBeUndefined();
    expect(t.concurrency).toBeUndefined();
    expect(t.allowPending).toBeUndefined();
    expect(Object.isFrozen(t)).toBe(true);
  });

  bun("a process-host test keeps its links, horizon and allowPending", () => {
    const t = test({
      id: "pair",
      services: ["llm"],
      hosts: { a: remote, b: remote },
      links: { a: ["b", "llm"] },
      horizonMs: 0,
      allowPending: true,
      choices: () => [],
    });
    expect(t.horizonMs).toBe(0);
    expect(t.concurrency).toBeUndefined();
    expect(t.allowPending).toBe(true);
    expect(t.links).toEqual({ a: ["b", "llm"] });
    expect(isLocalHost(t.hosts["a"])).toBe(false);
  });

  bun("describe counts the processes a host process declares beside itself", () => {
    const before = extraProcesses();
    declareExtraProcesses(1);
    const t = test({ id: "mysql", hosts: { counter }, choices: () => [] });
    expect(testInfo(t).processes).toBe(1 + before + 1);
    const plain = test({ id: "plain", hosts: { counter }, choices: () => [] });
    expect(testInfo(plain).processes).toBe(1 + before + 1);
  });

  bun("a process-host test refuses concurrency", () => {
    expect(() =>
      test({ id: "pair", hosts: { a: remote, b: remote }, concurrency: 3, choices: () => [] }),
    ).toThrow("concurrency is for local hosts");
  });

  bun("spreads another test: kind is tolerated and hooks compose", () => {
    const base = test({
      id: "base",
      hosts: { counter },
      state: () => ({ seen: 0 }),
      choices: () => [choice({ op: "Inc" })],
    });
    const triaged = test({
      ...base,
      id: "base-triaged",
      check(w) {
        base.check?.(w);
        assert(w.state.seen >= 0, "seen");
      },
    });
    expect(triaged.id).toBe("base-triaged");
    expect(triaged.kind).toBe("tear-test");
    expect(typeof triaged.check).toBe("function");
  });

  bun("types the world from its hosts", () => {
    const t = test<{ counter: { op: "Inc" } }, { seen: number }, { counter: typeof counter }>({
      id: "typed",
      hosts: { counter },
      state: () => ({ seen: 0 }),
      choices: (w) => {
        const n: number = w.apps.counter.n;
        const snap: { n: number } = w.snapshots.counter;
        return n >= 0 && snap.n >= 0 ? [choice({ counter: { op: "Inc" } })] : [];
      },
      reply: (w, sent) => {
        const op: "Inc" = sent.action.op;
        w.state.seen += op === "Inc" ? 1 : 0;
      },
      check: (w) => {
        // @ts-expect-error check receives a read-only state
        w.state.seen += 1;
        w.apps.counter.n;
      },
    });
    expect(t.id).toBe("typed");
  });

  bun("refuses what can't run", () => {
    const bad = (spec: unknown) => () => test(spec as never);
    expect(bad({ id: "" })).toThrow("id must be a non-empty string");
    expect(bad({ id: "x" })).toThrow("choices must be a function");
    expect(bad({ id: "x", choices: () => [], hosts: {} })).toThrow("has no hosts");
    expect(bad({ id: "x", choices: () => [], hosts: {}, maxSteps: 0 })).toThrow("maxSteps must be a whole number >= 1");
    expect(bad({ id: "x", choices: () => [], hosts: {}, bug: "" })).toThrow("bug must be a non-empty string");
    expect(bad({ id: "x", choices: () => [], hosts: { counter }, services: [""] })).toThrow("services must be a list of non-empty names");
    expect(bad({ id: "x", choices: () => [], hosts: { counter }, links: {} })).toThrow("links are for process hosts");
    expect(bad({ id: "x", choices: () => [], hosts: { counter }, horizonMs: 5 })).toThrow("horizonMs is for process hosts");
    expect(bad({ id: "x", choices: () => [], hosts: { a: remote }, concurrency: 1 })).toThrow("concurrency must be a whole number >= 2");
    expect(bad({ id: "x", choices: () => [], hosts: { a: remote }, concurrency: 1.5 })).toThrow("concurrency must be a whole number >= 2");
    expect(bad({ id: "x", choices: () => [], hosts: { a: remote }, allowPending: "yes" })).toThrow("allowPending must be true or false");
    expect(bad({ id: "x", choices: () => [], hosts: { env: remote } })).toThrow('"env" is reserved');
    expect(bad({ id: "x", choices: () => [], hosts: { shared: remote } })).toThrow('"shared" is reserved');
    expect(bad({ id: "x", choices: () => [], hosts: { a: remote }, services: ["a"] })).toThrow("both a host and a fake service");
    expect(bad({ id: "x", choices: () => [], hosts: { a: {} } })).toThrow('host "a" is not a host');
    expect(bad({ id: "x", choices: () => [], hosts: { a: remote, counter } })).toThrow("mix local and process hosts");
    expect(bad({ id: "x", choices: () => [], hosts: { a: remote }, links: { a: "b" } })).toThrow("links");
    expect(bad({ id: "x", choices: () => [], hosts: { a: remote }, horizonMs: -1 })).toThrow("horizonMs");
    expect(bad({ id: "x", choices: () => [], hosts: { a: remote }, check: 1 })).toThrow("check must be a function");
  });

  // A process host keeps its files in <trial>/<name>, every character but ASCII letters, digits,
  // "-" and "_" replaced by "_": two hosts named alike would overwrite each other's files.
  bun("refuses process hosts that would share a directory, naming both", () => {
    const refusal = (a: string, b: string) => () =>
      test({ id: "x", choices: () => [], hosts: { [a]: remote, [b]: remote } } as never);
    const sameDir = (a: string, b: string, dir: string) =>
      `test "x": hosts ${JSON.stringify(a)} and ${JSON.stringify(b)} would share the directory <trial>/${dir}: ` +
      `a host's directory is its name with every character but ASCII letters, digits, '-' and '_' replaced by '_'; rename one`;
    expect(refusal("服务器", "客户端")).toThrow(sameDir("服务器", "客户端", "___"));
    expect(refusal("api.v1", "api_v1")).toThrow(sameDir("api.v1", "api_v1", "api_v1"));
    expect(refusal("a b", "a_b")).toThrow(sameDir("a b", "a_b", "a_b"));
    expect(refusal("x/y", "x_y")).toThrow(sameDir("x/y", "x_y", "x_y"));
    // A character outside the BMP is one "_", as tear names the directory, not one per UTF-16 unit.
    expect(refusal("😀", "_")).toThrow(sameDir("😀", "_", "_"));
    expect(refusal("😀", "🎉")).toThrow(sameDir("😀", "🎉", "_"));
    expect(refusal("", "a")).toThrow(`test "x": host "": a host needs a name: its directory would be <trial> itself`);
    // One directory on macOS and Windows, refused everywhere so a system runs the same on each.
    expect(refusal("Api", "api")).toThrow(
      `test "x": hosts "Api" and "api" would share a directory: <trial>/Api and <trial>/api are one directory ` +
        `on a case-insensitive file system (macOS, Windows); rename one`,
    );
    expect(refusal("a", "Shared")).toThrow(
      `test "x": host "Shared": the name is taken: every host's sharedDir is <trial>/shared, ` +
        `one directory with <trial>/Shared on a case-insensitive file system (macOS, Windows)`,
    );
  });

  bun("takes process hosts with directories of their own, and local hosts named alike", () => {
    const takes = (hosts: Record<string, unknown>) => test({ id: "x", choices: () => [], hosts } as never).id;
    for (const names of [["alpha", "beta"], ["a", "a_b"], ["a-b", "a_b"], ["api_v1", "api_v2"], ["shared-a", "sharedb"], ["😀", "__"]]) {
      expect(takes(Object.fromEntries(names.map((n) => [n, remote])))).toBe("x");
    }
    // Local hosts run in the test's own process and get no directory each.
    expect(takes({ "api.v1": counter, api_v1: counter, Api: counter })).toBe("x");
  });
});

describe("host()", () => {
  bun("declares a local host and keeps its hooks", () => {
    const h = host({
      open: () => 0,
      act: (app: number) => app + 1,
      observe: (app: number) => ({ app }),
      clock: "virtual",
      maxTrials: 3,
    });
    expect(isLocalHost(h)).toBe(true);
    expect(h.kind).toBe("tear-host");
    expect(h.maxTrials).toBe(3);
    expect(h.clock).toBe("virtual");
    expect(Object.isFrozen(h)).toBe(true);
  });

  bun("refuses what can't run", () => {
    expect(() => host({ open: () => 0 } as never)).toThrow("act must be a function");
    expect(() => host({ act: () => 0 } as never)).toThrow("open must be a function");
    expect(() => host({ open: () => 0, act: () => 0, clock: "wall" as never })).toThrow('clock must be "virtual"');
    expect(() => host({ open: () => 0, act: () => 0, maxTrials: 0 })).toThrow("maxTrials must be a whole number >= 1");
    expect(() => host({ open: () => 0, act: () => 0, observe: 1 as never })).toThrow("observe must be a function");
  });
});

describe("env and service action builders", () => {
  bun("build the { env: change } actions a test's choices use", () => {
    expect(env.hold("a>b")).toEqual({ env: { kind: "hold", link: "a>b" } });
    expect(env.release("a>b")).toEqual({ env: { kind: "release", link: "a>b" } });
    expect(env.advance(0)).toEqual({ env: { kind: "advance", by: { ms: 0 } } });
    expect(env.cut("a>b")).toEqual({ env: { kind: "cut", between: ["a", "b"] } });
    expect(env.restart("edge")).toEqual({ env: { kind: "restart", host: "edge" } });
    expect(env.evict("edge")).toEqual({ env: { kind: "evict", node: "edge" } });
    expect(() => env.cut("a")).toThrow('link "from>to"');
    expect(() => env.advance(-1)).toThrow("ms must be a finite number of ms, 0 or more");
  });

  bun("service builds the { <service>: { call, part } } action", () => {
    expect(service("llm", "llm#1", { kind: "end" })).toEqual({ llm: { call: "llm#1", part: { kind: "end" } } });
    expect(() => service("", "llm#1", { kind: "end" })).toThrow("non-empty service name");
    expect(() => service("llm", "", { kind: "end" })).toThrow("non-empty call id");
  });
});

describe("re-exports", () => {
  bun("keeps the host's assertions and generators", () => {
    expect(typeof tearExpect).toBe("function");
    expect(typeof assert).toBe("function");
    expect(typeof fail).toBe("function");
    expect(typeof knownBug).toBe("function");
    expect(typeof TestFailure).toBe("function");
    expect(g.int(1, 3).desc).toEqual({ kind: "int", min: 1, max: 3 });
    const generatedChoice = generated("note", g.object({ op: "Note" as const, text: g.alphanumeric() }), 10);
    expect("name" in generatedChoice && generatedChoice.name).toBe("note");
    expect(generatedChoice.weight).toBe(10);
    expect("gen" in generatedChoice ? generatedChoice.gen.desc : undefined).toEqual({
      kind: "object",
      fields: { op: { kind: "const", value: "Note" }, text: { kind: "string", charset: "alphanumeric" } },
    });
  });
});

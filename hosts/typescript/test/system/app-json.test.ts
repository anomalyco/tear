import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createContext, runInContext } from "node:vm";
import {
  type DriverWorld,
  ProtocolError,
  type SystemReply,
  appJson,
  encodeDriverReply,
  encodeDriverRequest,
  encodeSystemReply,
  encodeSystemRequest,
} from "../../src/system/protocol.ts";

const BIGINT = "a bigint inside an app value can't be sent as JSON; convert it first";

/** A boxed bigint, from any realm; reads no trap of a proxy. */
function boxedBigint(v: unknown): boolean {
  if (typeof v !== "object" || v === null) return false;
  try {
    BigInt.prototype.valueOf.call(v);
    return true;
  } catch {
    return false;
  }
}

/**
 * The naive reference: one stringify with a replacer that refuses a bigint. It also refuses a
 * boxed one, which the old replacer let through to the engine's own TypeError: the one deliberate
 * difference.
 */
function naive(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (typeof v === "bigint" || boxedBigint(v)) throw new ProtocolError(BIGINT);
    return v;
  });
}

/** The text or the error, and every call the encoding made into the app's code, in order. */
type Outcome = { text: string | undefined; calls: string[] } | { error: string; message: string; calls: string[] };

function outcome(encode: (value: unknown) => string, make: (calls: string[]) => unknown): Outcome {
  const calls: string[] = [];
  const value = make(calls);
  calls.length = 0; // only the encoding's own calls
  try {
    return { text: encode(value), calls };
  } catch (e) {
    return { error: (e as Error).constructor.name, message: (e as Error).message, calls };
  }
}

/** mulberry32: a small seeded generator, so a failing case names its seed. */
function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One other realm for every foreign value: a context per value is slow and heavy. */
const realm = createContext({});
const foreign = (code: string): unknown => runInContext(code, realm);

const raw = (json: string): unknown => (JSON as unknown as { rawJSON(text: string): unknown }).rawJSON(json);
const wave = "hello\u{1F44B}";
const strings = ["", "a", wave, wave.slice(0, 6), "\uDC4B", "\\ud83d", 'q"uote', "line\nbreak", "\u0000", " ", "é"];
const keys = ["a", "b", "", "toJSON", "__proto__", "0", wave, wave.slice(0, 6), 'k"ey'];

/**
 * Any value an app might put in a frame, including the ones JSON refuses or drops and app code
 * that answers differently each time it is called. Each call into that code is logged in `calls`.
 * `kinds` collects which shapes were built.
 */
function gen(next: () => number, depth: number, calls: string[], kinds: Set<string>): unknown {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const kind =
    <T>(name: string, make: () => T): (() => T) =>
    () => {
      kinds.add(name);
      return make();
    };
  const leaves: (() => unknown)[] = [
    kind("null", () => null),
    kind("undefined", () => undefined),
    kind("boolean", () => next() < 0.5),
    kind("number", () => pick([0, -0, 1, -1.5, 2 ** 53 + 2, 1e21, Number.NaN, Infinity, -Infinity, Number.MAX_VALUE])),
    kind("string", () => pick(strings)),
    kind("bigint", () => pick([0n, 1n, -(2n ** 70n)])),
    kind("boxed bigint", () => Object(pick([1n, 0n]))),
    kind("boxed bigint from another realm", () => foreign("Object(3n)")),
    kind("boxed string", () => new String(pick(strings))),
    kind("boxed number", () => new Number(pick([1, Number.NaN]))),
    kind("boxed boolean", () => new Boolean(false)),
    kind("date", () => new Date(Math.floor(next() * 1e12))),
    kind("invalid date", () => new Date(Number.NaN)),
    kind("symbol", () => Symbol("s")),
    kind("function", () => () => 1),
    kind("raw JSON", () => raw(pick(['"x"', "1", "null", '"\\ud83d"']))),
    kind("string from another realm", () => foreign("new String('realm')")),
    kind("map", () => new Map([[1, 2]])),
    kind("typed array", () => new Uint8Array([1, 2])),
  ];
  if (depth <= 0 || next() < 0.35) return pick(leaves)();
  const child = () => gen(next, depth - 1, calls, kinds);
  const containers: (() => unknown)[] = [
    kind("array", () => Array.from({ length: Math.floor(next() * 4) }, child)),
    kind("array with holes", () => {
      const holes: unknown[] = [];
      holes[2] = child();
      return holes;
    }),
    kind("object", () => Object.fromEntries(Array.from({ length: Math.floor(next() * 4) }, () => [pick(keys), child()]))),
    kind("toJSON", () => {
      const v = child();
      return {
        toJSON: (key: string) => {
          calls.push(`toJSON ${key}`);
          return v;
        },
      };
    }),
    kind("symbol key", () => ({ [Symbol("hidden")]: child(), shown: child() })),
    kind("getter that throws", () => {
      const o: Record<string, unknown> = { before: child() };
      Object.defineProperty(o, "boom", {
        enumerable: true,
        get: () => {
          calls.push("get boom");
          throw new RangeError("getter threw");
        },
      });
      return o;
    }),
    kind("cycle", () => {
      const o: Record<string, unknown> = { a: child() };
      o["self"] = o;
      return o;
    }),
    kind("inherited bigint", () => Object.assign(Object.create({ inherited: 1n }), { own: child() })),
    // App code that answers differently on a later call: a second walk over the value would show.
    kind("getter that changes", () => {
      const first = pick<unknown>([1n, "x", "\uDC4B"]);
      const then = child();
      let reads = 0;
      return {
        get x() {
          calls.push(`get x ${reads}`);
          return reads++ === 0 ? first : then;
        },
      };
    }),
    kind("getter that throws once", () => {
      const then = child();
      let reads = 0;
      return {
        get x() {
          calls.push(`get x ${reads}`);
          if (reads++ === 0) throw new RangeError("once");
          return then;
        },
      };
    }),
    kind("toJSON that changes", () => {
      const then = child();
      let runs = 0;
      return {
        toJSON: () => {
          calls.push(`toJSON ${runs}`);
          return runs++ === 0 ? 2n : then;
        },
      };
    }),
    kind("proxy", () => {
      const target = { a: child(), b: child() };
      return new Proxy(target, {
        get: (t, k, r) => {
          if (typeof k === "string") calls.push(`proxy get ${k}`);
          return Reflect.get(t, k, r);
        },
        ownKeys: (t) => {
          calls.push("proxy ownKeys");
          return Reflect.ownKeys(t);
        },
      });
    }),
  ];
  return pick(containers)();
}

const CASES = 20_000;

describe("appJson gives the naive bigint-refusing stringify's exact text or error, in one walk", () => {
  test(`for ${CASES} generated app values, with every call into app code the same`, () => {
    const kinds = new Set<string>();
    const outcomes = new Set<string>();
    for (let seed = 1; seed <= CASES; seed++) {
      // Each side gets its own value, built the same way, so app code that counts its calls can't leak between them.
      const want = outcome(naive, (calls) => gen(rng(seed), 4, calls, kinds));
      const got = outcome(appJson, (calls) => gen(rng(seed), 4, calls, new Set()));
      if (JSON.stringify(got) !== JSON.stringify(want)) {
        throw new Error(`seed ${seed}: got ${JSON.stringify(got)}, want ${JSON.stringify(want)}`);
      }
      outcomes.add("error" in want ? `${want.error}: ${want.message.slice(0, 20)}` : want.calls.length > 0 ? "text after app code" : "text");
    }
    // Fixture guards: if the generator stopped producing these, the comparison would pass vacuously.
    expect([...kinds].sort()).toEqual([
      "array",
      "array with holes",
      "bigint",
      "boolean",
      "boxed bigint",
      "boxed bigint from another realm",
      "boxed boolean",
      "boxed number",
      "boxed string",
      "cycle",
      "date",
      "function",
      "getter that changes",
      "getter that throws",
      "getter that throws once",
      "inherited bigint",
      "invalid date",
      "map",
      "null",
      "number",
      "object",
      "proxy",
      "raw JSON",
      "string",
      "string from another realm",
      "symbol",
      "symbol key",
      "toJSON",
      "toJSON that changes",
      "typed array",
      "undefined",
    ]);
    expect([...outcomes].sort()).toEqual([
      "ProtocolError: a bigint inside an a",
      "RangeError: getter threw",
      "RangeError: once",
      "TypeError: JSON.stringify canno", // a cycle
      "text",
      "text after app code",
    ]);
  }, 60_000); // about 0.4 s alone; a shared, loaded machine can take ten times that

  test("a bigint's own toJSON runs before the check, in both", () => {
    const proto = BigInt.prototype as unknown as { toJSON?: () => string };
    proto.toJSON = function () {
      return `${this}n`;
    };
    try {
      for (const value of [1n, { n: 2n }, [3n, Object(4n)]]) {
        expect(outcome(appJson, () => value)).toEqual(outcome(naive, () => value));
      }
      expect(appJson({ n: 2n })).toBe('{"n":"2n"}');
    } finally {
      delete proto.toJSON;
    }
  });

  /** What `appJson` threw, compared by identity: reading its fields could run the app's code. */
  const thrown = (value: unknown): unknown => {
    try {
      appJson(value);
    } catch (e) {
      return e;
    }
    throw new Error("appJson didn't throw");
  };
  const throwing = (e: unknown) => ({
    get x(): never {
      throw e;
    },
  });

  test("an app error is thrown as it is, the same object, without reading it", () => {
    for (const e of [new RangeError("JSON.stringify cannot serialize BigInt."), new TypeError("mine"), foreign("new TypeError('Do not know how to serialize a BigInt')"), "a string", 7, null]) {
      expect(thrown(throwing(e))).toBe(e);
    }
    // A proxy as the thrown value: none of its traps run, and a trap that throws can't replace it.
    let traps = 0;
    const proxy = new Proxy(new TypeError("JSON.stringify cannot serialize BigInt."), {
      get: (t, k) => (traps++, Reflect.get(t, k)),
      getPrototypeOf: () => {
        traps++;
        throw new Error("trap");
      },
      getOwnPropertyDescriptor: (t, k) => (traps++, Reflect.getOwnPropertyDescriptor(t, k)),
    });
    expect(thrown(throwing(proxy))).toBe(proxy);
    expect(traps).toBe(0);
    // A TypeError whose message is a getter: it isn't run.
    let reads = 0;
    const getter = Object.defineProperty(new TypeError(), "message", {
      get: () => (reads++, "JSON.stringify cannot serialize BigInt."),
    });
    expect(thrown(throwing(getter))).toBe(getter);
    expect(reads).toBe(0);
  });

  test("app code that changes globals while it is encoded can't change how an error is read", () => {
    // An inherited `value` getter: a descriptor's `value` is read only when it is its own.
    const accessor = Object.defineProperty(new TypeError(), "message", { get: () => "mine" });
    Object.defineProperty(Object.prototype, "value", {
      configurable: true,
      get() {
        throw new Error("ran app code");
      },
    });
    try {
      expect(thrown(throwing(accessor))).toBe(accessor);
    } finally {
      delete (Object.prototype as { value?: unknown }).value;
    }
    // A getter that swaps the global TypeError before handing over a bigint.
    const original = globalThis.TypeError;
    try {
      const e = thrown({
        get n() {
          (globalThis as { TypeError: unknown }).TypeError = class extends Error {};
          return 1n;
        },
      });
      globalThis.TypeError = original;
      expect(e).toBeInstanceOf(ProtocolError);
      expect((e as Error).message).toBe(BIGINT);
    } finally {
      globalThis.TypeError = original;
    }
  });

  test("known difference: an app's own TypeError worded exactly like the engine's bigint error is refused as a bigint", () => {
    // The engine's error carries no mark of where it was thrown, so this one can't be told apart.
    expect(thrown(throwing(new TypeError("JSON.stringify cannot serialize BigInt.")))).toEqual(new ProtocolError(BIGINT));
    expect(thrown({ get x() { return JSON.stringify({ n: 1n }); } })).toEqual(new ProtocolError(BIGINT));
  });

  test("off Bun's Error.isError (Node, browsers, workerd), frames keep the replacer, so nothing changes there", () => {
    // Error.isError is what tells the engine's errors from a proxy without running a trap; without it,
    // appJson is exactly the old JSON.stringify(value, rejectBigint).
    const script = `
      delete Error.isError;
      const { appJson } = await import(${JSON.stringify(new URL("../../src/system/protocol.ts", import.meta.url).pathname)});
      const out = (f) => { try { return "sent " + f(); } catch (e) { return e; } };
      const traps = [];
      const proxy = new Proxy(new TypeError("JSON.stringify cannot serialize BigInt."), {
        get: (t, k, r) => (traps.push(String(k)), Reflect.get(t, k, r)),
        getPrototypeOf: (t) => (traps.push("getPrototypeOf"), Reflect.getPrototypeOf(t)),
        getOwnPropertyDescriptor: (t, k) => (traps.push(String(k)), Reflect.getOwnPropertyDescriptor(t, k)),
      });
      console.log(out(() => appJson({ get x() { throw proxy; } })) === proxy, traps.length);
      const boxed = out(() => appJson({ n: Object(1n) }));
      console.log(boxed.constructor.name, boxed.message);
      const plain = out(() => appJson({ n: 1n }));
      console.log(plain.constructor.name, plain.message);
    `;
    const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    expect(run.stdout.trim().split("\n")).toEqual([
      "true 0",
      "TypeError JSON.stringify cannot serialize BigInt.", // the old replacer's result, unchanged
      `ProtocolError ${BIGINT}`,
    ]);
  });

  test("on Node, a stand-in `Bun` global neither breaks the import nor turns the fast path on", () => {
    const protocol = JSON.stringify(new URL("../../src/system/protocol.ts", import.meta.url).pathname);
    const probe = (setup: string) => {
      const script = `${setup}
        const { appJson } = await import(${protocol});
        try { appJson({ n: 1n }); console.log("sent"); } catch (e) { console.log(e.constructor.name); }
        try { appJson({ n: Object(1n) }); console.log("sent"); } catch (e) { console.log(e.constructor.name); }`;
      const run = spawnSync(process.env["TEAR_NODE"] || "node", ["--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script], { encoding: "utf8" });
      return (run.stdout + run.stderr).trim().split("\n");
    };
    // Either way: the old replacer, so a plain bigint is the ProtocolError and a boxed one the engine's TypeError.
    const old = ["ProtocolError", "TypeError"];
    expect(probe(`Object.defineProperty(globalThis, "Bun", { get() { throw new Error("touched"); } });`)).toEqual(old);
    expect(probe(`globalThis.Bun = {}; Error.isError = (e) => e instanceof Error;`)).toEqual(old);
  });

  test("a BigInt.prototype.toJSON present while the module loads doesn't change how a bigint is refused later", () => {
    const script = `
      BigInt.prototype.toJSON = () => "ok";
      const { appJson } = await import(${JSON.stringify(new URL("../../src/system/protocol.ts", import.meta.url).pathname)});
      delete BigInt.prototype.toJSON;
      try { appJson({ n: 1n }); console.log("sent"); } catch (e) { console.log(e.constructor.name + ": " + e.message); }
    `;
    const run = spawnSync(process.execPath, ["-e", script], { encoding: "utf8" });
    expect(run.stdout.trim()).toBe(`ProtocolError: ${BIGINT}`);
  });
});

describe("every frame encoder still refuses a bigint, and half a character, as before", () => {
  const cut = wave.slice(0, 6);
  const reply = (state: unknown): SystemReply => ({
    id: 1,
    ok: true,
    result: null,
    idle: true,
    out: [],
    nextTimerNs: null,
    timers: {},
    events: [],
    done: [],
    decisions: { platform: { decisions: [], forced: 0 }, runtime: { decisions: [], forced: 0 } },
    nodes: [],
    state,
  });
  const world: DriverWorld = { step: 1, snapshots: {}, calls: [], events: [], deliveries: [], nowNs: 0n };
  const encoders: [string, (app: unknown) => string][] = [
    ["system request", (app) => encodeSystemRequest(1, { op: "act", node: "a", nowNs: 1n, action: app, schedules: {} })],
    ["system reply", (app) => encodeSystemReply(reply(app))],
    ["driver request", (app) => encodeDriverRequest(1, { op: "act", world, actions: [app] })],
    ["driver reply", (app) => encodeDriverReply({ id: 1, ok: true, result: app })],
  ];

  for (const [name, encode] of encoders) {
    test(name, () => {
      const refused = (app: unknown): unknown => {
        try {
          encode(app);
        } catch (e) {
          return e;
        }
        throw new Error("the encoder didn't throw");
      };
      const isBigintError = (e: unknown) => {
        expect(e).toBeInstanceOf(ProtocolError);
        expect((e as Error).message).toBe(BIGINT);
      };
      isBigintError(refused({ n: 1n }));
      // The bigint check runs while encoding, the half-character check on the line after it: the bigint is named first.
      isBigintError(refused({ label: cut, n: 1n }));
      expect(refused({ label: cut })).toBeInstanceOf(ProtocolError);
      expect(() => encode({ label: cut })).toThrow(/holds half a character \(a lone surrogate\)/);
      expect(encode({ label: wave, gone: undefined, at: { toJSON: () => "now" } })).toContain(`{"label":"${wave}","at":"now"}`);
      // A getter is read once: a bigint on its first read is refused even if a second read would send.
      let reads = 0;
      isBigintError(
        refused({
          get x() {
            return reads++ === 0 ? 1n : 7;
          },
        }),
      );
      expect(reads).toBe(1);
    });
  }
});

import path from "node:path";
import { describe, expect, test } from "@jest/globals";
import { dst, openTest } from "@tear/host/dst";

/** A test over one local host, driven by the action it takes. */
function singleHostTest(id, host) {
  return {
    kind: "tear-test",
    id,
    hosts: { app: { kind: "tear-host", clock: "virtual", ...host } },
    choices: () => [],
    act(w, action) {
      w.hosts.app.send(action);
    },
  };
}

describe("Round-4 W4 Jest regressions", () => {
  test("R4-19: worker sandbox path uses canonical deterministic hash directory", () => {
    const sandboxDir = path.basename(path.dirname(dst.dataDir));
    expect(sandboxDir).toMatch(/^tear-dst-[0-9a-f]{16}$/);
  });

  test("R4-54: Object.freeze(dst) does not violate Proxy invariants and frozen standin/session still remap errors", async () => {
    expect(() => Object.freeze(dst)).toThrow(TypeError);
    // dst remains completely usable after failed freeze attempt
    expect(typeof dst.nowMs()).toBe("number");

    const api = await dst.standin("freeze-check", [{ status: 200, body: "ok" }]);
    Object.freeze(api);
    let standinErr;
    try {
      api.assertExhausted();
    } catch (e) {
      standinErr = e;
    }
    expect(standinErr).toBeInstanceOf(Error);
    await api.close();

    const h = await openTest(
      singleHostTest("frozen-host", {
        open: () => ({}),
        act: () => {
          throw new RangeError("frozen-host-err");
        },
      }),
    );
    Object.freeze(h);
    let hostErr;
    try {
      await h.act("boom");
    } catch (e) {
      hostErr = e;
    }
    expect(hostErr).toBeInstanceOf(RangeError);
    await h.close();
  });

  test("R4-55: AggregateError and its .errors array are remapped into Jest VM realm", async () => {
    const h = await openTest(
      singleHostTest("aggregate-error", {
        open: () => ({}),
        act: () => {
          throw new AggregateError([new TypeError("inner-1"), new RangeError("inner-2")], "agg-msg");
        },
      }),
    );
    let caught;
    try {
      await h.act("go");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect(caught.message).toBe("agg-msg");
    expect(Array.isArray(caught.errors)).toBe(true);
    expect(caught.errors).toHaveLength(2);
    expect(caught.errors[0]).toBeInstanceOf(TypeError);
    expect(caught.errors[1]).toBeInstanceOf(RangeError);
    await h.close();
  });

  test("R4-56: escape error from Jest VM-wrapped global cites user test file, not environment.ts", () => {
    const sab = new SharedArrayBuffer(4);
    const i32 = new Int32Array(sab);
    let caught;
    try {
      Atomics.wait(i32, 0, 0, 10);
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught.message).not.toContain("environment.ts");
    expect(caught.message).toContain("r4-w4.dst.test.mjs");
  });

  test("R4-58: openTest carries act(), round(), and observe() values across the Jest VM realm", async () => {
    const h = await openTest({
      kind: "tear-test",
      id: "cross-realm-values",
      concurrency: 2,
      hosts: {
        app: {
          kind: "tear-host",
          clock: "virtual",
          open: () => ({ n: 0 }),
          act: (app) => ({ n: ++app.n, nested: { ok: true } }),
          observe: (app) => ({ n: app.n }),
        },
      },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    });
    expect(await h.act("go")).toEqual({ n: 1, nested: { ok: true } });

    expect(await h.round(["go", "go"])).toEqual([
      { n: 2, nested: { ok: true } },
      { n: 3, nested: { ok: true } },
    ]);

    expect(await h.observe()).toEqual({ n: 3 });
    await h.close();
  });

  test("cyclic error cause and AggregateError.errors remap cleanly without stack overflow", async () => {
    const h = await openTest(
      singleHostTest("cyclic-error", {
        open: () => ({}),
        act: () => {
          const inner = new TypeError("cyclic-inner");
          const agg = new AggregateError([inner], "cyclic-agg");
          inner.cause = agg;
          agg.cause = inner;
          throw agg;
        },
      }),
    );
    let caught;
    try {
      await h.act("boom");
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(AggregateError);
    expect(caught.errors[0]).toBeInstanceOf(TypeError);
    expect(caught.cause).toBe(caught.errors[0]);
    expect(caught.errors[0].cause).toBe(caught);
    await h.close();
  });
});

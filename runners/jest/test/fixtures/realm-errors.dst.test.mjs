import { beforeAll, expect, test } from "@jest/globals";
import { currentDstController as runnerCurrentDstController, dst, openTest as runnerOpenTest } from "@tear/jest-runner";
import { currentDstController, openTest } from "@tear/host/dst";

let beforeAllSeedErr = null;
beforeAll(() => {
  try {
    void dst.seed;
  } catch (err) {
    beforeAllSeedErr = err;
  }
});

test("t06-05 / t10-05: dst.* and realm-attached errors are VM-realm Error instances", async () => {
  expect(beforeAllSeedErr).toBeInstanceOf(Error);
  expect(typeof beforeAllSeedErr.message).toBe("string");
  expect(typeof beforeAllSeedErr.stack).toBe("string");

  expect(() => dst.allowLoopbackPort(0)).toThrow(RangeError);
  expect(() => globalThis.dst.allowLoopbackPort(0)).toThrow(RangeError);
  expect(() => dst.configure({ seed: NaN })).toThrow(RangeError);
  await expect(dst.advanceMs(-1)).rejects.toBeInstanceOf(RangeError);
  await expect(globalThis.dst.advanceMs(-1)).rejects.toBeInstanceOf(Error);

  expect(() => Atomics.waitAsync(new Float32Array(new SharedArrayBuffer(16)), 0, 0, 5)).toThrow(TypeError);
  expect(() => Atomics.waitAsync(new Int32Array(new SharedArrayBuffer(16)), 99, 0, 5)).toThrow(RangeError);
  expect(() => crypto.getRandomValues(new Float32Array(4))).toThrow(DOMException);
  try {
    crypto.getRandomValues(new Float32Array(4));
  } catch (err) {
    expect(err).toBeInstanceOf(DOMException);
    expect(err.name).toBe("TypeMismatchError");
  }
  expect(() => crypto.getRandomValues(new Uint8Array(65537))).toThrow(DOMException);
  try {
    crypto.getRandomValues(new Uint8Array(65537));
  } catch (err) {
    expect(err).toBeInstanceOf(DOMException);
    expect(err.name).toBe("QuotaExceededError");
  }

  expect(() => AbortSignal.timeout(-1)).toThrow(TypeError);
  const sig = AbortSignal.timeout(10);
  await dst.advanceMs(20);
  expect(sig.aborted).toBe(true);
  expect(sig.reason).toBeInstanceOf(DOMException);
  expect(sig.reason.name).toBe("TimeoutError");

  expect(() => setInterval(null, 10)).toThrow(TypeError);
  expect(() => setImmediate(null)).toThrow(TypeError);
  expect(() => queueMicrotask(null)).toThrow(TypeError);
  expect(() => WeakRef({})).toThrow(TypeError);
  const target = { ok: true };
  const wr = new WeakRef(target);
  expect(wr.deref()).toBe(target);

  // @tear/host/dst and @tear/jest-runner bridge: openTest (including returned session methods
  // act/round/observe/close) executes in .mjs without a transform and throws VM-realm
  // Error/RangeError instances.
  for (const fnOpenTest of [openTest, runnerOpenTest]) {
    const minimalTest = {
      kind: "tear-test",
      id: "realm-minimal",
      hosts: {
        app: {
          kind: "tear-host",
          open: () => ({ n: 0 }),
          act: (app) => ({ n: ++app.n }),
        },
      },
      choices: () => [],
      act(w, action) {
        w.hosts.app.send(action);
      },
    };
    await expect(fnOpenTest(minimalTest, { trial: -1 })).rejects.toBeInstanceOf(RangeError);
    const h = await fnOpenTest(minimalTest);
    expect(await h.act(null)).toEqual({ n: 1 });
    expect(await h.round([null, null])).toEqual([{ n: 2 }, { n: 3 }]);
    expect(await h.observe()).toBeNull();
    await h.close();
    await expect(h.act(null)).rejects.toBeInstanceOf(Error);
    await expect(h.observe()).rejects.toBeInstanceOf(Error);
  }

  // dst.standin() + HeldStandinRequest: non-function properties preserved and sync/async errors
  // remapped to VM-realm Error instances.
  const holdStandin = await dst.standin("hold-api");
  expect(holdStandin.name).toBe("hold-api");
  expect(typeof holdStandin.url).toBe("string");
  expect(typeof holdStandin.port).toBe("number");
  expect(Array.isArray(holdStandin.requests)).toBe(true);
  expect(() => holdStandin.assertExhausted()).toThrow(Error);

  const reqPromise = holdStandin.nextRequest();
  const fetchPromise = fetch(`${holdStandin.url}/ping`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ hello: "world" }),
  });
  const held = await reqPromise;
  expect(held.method).toBe("POST");
  expect(held.path).toBe("/ping");
  expect(typeof held.headers).toBe("object");
  expect(held.body).toBe(JSON.stringify({ hello: "world" }));
  expect(held.rawBody).toBeInstanceOf(Uint8Array);
  held.reply({ status: 200, json: { pong: true } });
  const resp = await fetchPromise;
  expect(resp.status).toBe(200);
  expect(await resp.json()).toEqual({ pong: true });
  expect(() => held.reply({ status: 200 })).toThrow(Error);
  expect(() => held.abort()).toThrow(Error);
  await holdStandin.close();
  await expect(holdStandin.nextRequest()).rejects.toBeInstanceOf(Error);

  const scriptedStandin = await dst.standin("scripted-api", [
    { method: "GET", path: "/health", status: 200, body: "ok" },
  ]);
  await expect(scriptedStandin.nextRequest()).rejects.toBeInstanceOf(Error);
  expect(() => scriptedStandin.assertExhausted()).toThrow(Error);
  await scriptedStandin.close();
});

test("currentDstController() proxy is stable, supports suspend/restore with real-time hosts, and remaps errors", async () => {
  const ctrl = currentDstController();
  expect(ctrl).not.toBeNull();
  expect(currentDstController()).toBe(ctrl);
  expect(runnerCurrentDstController()).toBe(ctrl);

  expect(() => ctrl.allowLoopbackPort(0)).toThrow(RangeError);
  expect(() => ctrl.configure({ seed: NaN })).toThrow(RangeError);
  expect(() => ctrl._beginTest({ file: "dup.test.mjs", fullName: "dup" })).toThrow(Error);
  await expect(ctrl.advanceMs(-1)).rejects.toBeInstanceOf(RangeError);

  const restoreOuter = ctrl._suspendForOrchestrator();
  const restoreInner = ctrl._suspendForOrchestrator();
  restoreInner();
  restoreInner(); // double restore must be a no-op while restoreOuter is still active

  const realTimeTest = {
    kind: "tear-test",
    id: "realm-realtime",
    hosts: {
      app: {
        kind: "tear-host",
        open: () => ({ ticks: 0 }),
        act: async (app) => {
          await new Promise((r) => setTimeout(r, 10));
          return { ticks: ++app.ticks };
        },
      },
    },
    choices: () => [],
    act: (w, action) => { w.hosts.app.send(action); },
  };
  const handle = await openTest(realTimeTest);
  expect(await handle.act(null)).toEqual({ ticks: 1 });
  await handle.close();

  restoreOuter();
  restoreOuter(); // double restore after active count returns to zero is also a no-op

  let fired = false;
  setTimeout(() => { fired = true; }, 50);
  await Promise.resolve();
  expect(fired).toBe(false);
  expect(dst.pendingTimerCount()).toBeGreaterThanOrEqual(1);
  await dst.advanceMs(50);
  expect(fired).toBe(true);
});

test("a known bug from any hook of a VM-realm test reaches dst.expectKnownBug()", async () => {
  // What knownBug() throws when Jest loads the test file: TestFailure is the VM realm's own class.
  class TestFailure extends Error {
    name = "TestFailure";
    failure = { name: "late", message: "known bug: late", knownBug: true };
  }
  const late = () => {
    throw new TestFailure();
  };
  const app = { kind: "tear-host", open: () => ({}), act: () => null };
  const base = { kind: "tear-test", id: "realm-known-bug", choices: () => [], act: (w, action) => { w.hosts.app.send(action); } };
  for (const hooks of [{ act: late }, { reply: late }, { check: (w) => { if (w.step > 0) late(); } }, { hosts: { app: { ...app, act: late } } }]) {
    const h = await openTest({ ...base, hosts: { app }, ...hooks });
    await dst.expectKnownBug("late", () => h.act(null));
    await h.close();
  }
});

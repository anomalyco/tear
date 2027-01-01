/**
 * A WebSocket listener's registration, and what it throws: the socket registers and drops a
 * listener exactly when a native EventTarget does (once, removeEventListener, an aborted signal,
 * whatever an earlier abort listener did), and an async listener's rejection is reported for the
 * dispatch that invoked it.
 */
import { expect, test } from "bun:test";
import { installHooks, uninstallHooks } from "@tear/host";
import { TearWebSocket, installPlatformGlobals, uninstallPlatformGlobals } from "../src/websocket.ts";

/** Runs a scenario on the socket and on a native target: both must count the same calls. */
function bothWays(run: (make: () => EventTarget) => number): { socket: number; native: number } {
  return { socket: run(() => new TearWebSocket("pair")), native: run(() => new EventTarget()) };
}

/** Registers with a signal, drops the registration one way, re-registers without one, aborts. */
function afterAbort(target: EventTarget, drop: "once" | "remove"): number {
  let calls = 0;
  const abort = new AbortController();
  const listener = () => {
    calls += 1;
  };
  target.addEventListener("message", listener, { once: drop === "once", signal: abort.signal });
  target.dispatchEvent(new Event("message"));
  if (drop === "remove") target.removeEventListener("message", listener);
  target.addEventListener("message", listener);
  abort.abort();
  target.dispatchEvent(new Event("message"));
  return calls;
}

test("a once listener runs once, as EventTarget's", () => {
  const counts = bothWays((make) => {
    const target = make();
    let calls = 0;
    target.addEventListener("message", () => { calls += 1; }, { once: true });
    target.dispatchEvent(new Event("message"));
    target.dispatchEvent(new Event("message"));
    return calls;
  });
  expect(counts).toEqual({ socket: 1, native: 1 });
});

test("removeEventListener drops the registration, capture included, as EventTarget's", () => {
  const dropped = bothWays((make) => {
    const target = make();
    let calls = 0;
    const listener = () => { calls += 1; };
    target.addEventListener("message", listener, { capture: true });
    target.removeEventListener("message", listener, { capture: true });
    target.dispatchEvent(new Event("message"));
    return calls;
  });
  expect(dropped).toEqual({ socket: 0, native: 0 });
  const wrongCapture = bothWays((make) => {
    const target = make();
    let calls = 0;
    const listener = () => { calls += 1; };
    target.addEventListener("message", listener, { capture: true });
    target.removeEventListener("message", listener, { capture: false });
    target.dispatchEvent(new Event("message"));
    return calls;
  });
  expect(wrongCapture).toEqual({ socket: 1, native: 1 });
});

test("aborting the signal of a dropped registration leaves a later one on the socket, as EventTarget's", () => {
  for (const drop of ["once", "remove"] as const) {
    expect({ socket: afterAbort(new TearWebSocket("pair"), drop), native: afterAbort(new EventTarget(), drop) }).toEqual({ socket: 2, native: 2 });
  }
});

test("an abort listener that dispatches first sees the registration already gone, as on EventTarget", () => {
  const counts = bothWays((make) => {
    const target = make();
    let calls = 0;
    const abort = new AbortController();
    abort.signal.addEventListener("abort", () => { target.dispatchEvent(new Event("message")); });
    target.addEventListener("message", () => { calls += 1; }, { signal: abort.signal });
    abort.abort();
    target.dispatchEvent(new Event("message"));
    return calls;
  });
  expect(counts).toEqual({ socket: 0, native: 0 });
});

test("an abort listener that stops the abort event still drops the registration, as on EventTarget", () => {
  const ws = new TearWebSocket("pair");
  let calls = 0;
  const abort = new AbortController();
  abort.signal.addEventListener("abort", (ev) => { ev.stopImmediatePropagation(); });
  ws.addEventListener("message", () => { calls += 1; }, { signal: abort.signal });
  abort.abort();
  // The target removed the wrapper; the map must let its entry go too, not hold every dead
  // registration for the socket's life because the earlier listener stopped our hook.
  expect(ws.listenerCount()).toBe(0);
  ws.dispatchEvent(new Event("message"));
  expect(calls).toBe(0);

  const native = new EventTarget();
  let nativeCalls = 0;
  const nativeAbort = new AbortController();
  nativeAbort.signal.addEventListener("abort", (ev) => { ev.stopImmediatePropagation(); });
  native.addEventListener("message", () => { nativeCalls += 1; }, { signal: nativeAbort.signal });
  nativeAbort.abort();
  native.dispatchEvent(new Event("message"));
  expect(nativeCalls).toBe(calls);
});

test("a stopped abort event leaves no stale registration to block a new one, as on EventTarget", () => {
  const ws = new TearWebSocket("pair");
  let calls = 0;
  const abort = new AbortController();
  abort.signal.addEventListener("abort", (ev) => { ev.stopImmediatePropagation(); });
  const listener = () => { calls += 1; };
  ws.addEventListener("message", listener, { signal: abort.signal });
  abort.abort();
  // Gone before the re-registration, whether or not anything looks at the map lazily: the new one
  // is the only entry, not a duplicate of a stale one.
  expect(ws.listenerCount()).toBe(0);
  // The signal took its registration; a new one without it must run, and start counting here.
  ws.addEventListener("message", listener);
  expect(ws.listenerCount()).toBe(1);
  ws.dispatchEvent(new Event("message"));
  expect(calls).toBe(1);

  const native = new EventTarget();
  let nativeCalls = 0;
  const nativeAbort = new AbortController();
  nativeAbort.signal.addEventListener("abort", (ev) => { ev.stopImmediatePropagation(); });
  const nativeListener = () => { nativeCalls += 1; };
  native.addEventListener("message", nativeListener, { signal: nativeAbort.signal });
  nativeAbort.abort();
  native.addEventListener("message", nativeListener);
  native.dispatchEvent(new Event("message"));
  expect(nativeCalls).toBe(calls);
});

test("a thousand stopped aborts leave nothing in the map", () => {
  const ws = new TearWebSocket("pair");
  let calls = 0;
  const aborts: AbortController[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const abort = new AbortController();
    // Stopped before the socket's own hook, as an app's first abort listener may: none of these
    // entries may stay in the map.
    abort.signal.addEventListener("abort", (ev) => { ev.stopImmediatePropagation(); });
    ws.addEventListener("message", () => { calls += 1; }, { signal: abort.signal });
    aborts.push(abort);
  }
  expect(ws.listenerCount()).toBe(1000);
  for (const abort of aborts) abort.abort();
  expect(ws.listenerCount()).toBe(0);
  ws.dispatchEvent(new Event("message"));
  expect(calls).toBe(0);

  // The socket still dispatches, and drops, registrations made after all of that.
  ws.addEventListener("message", () => { calls += 1; }, { once: true });
  ws.dispatchEvent(new Event("message"));
  expect(calls).toBe(1);
  expect(ws.listenerCount()).toBe(0);
});

test("a once listener that re-registers itself during its run keeps that registration, as on EventTarget", () => {
  const counts = bothWays((make) => {
    const target = make();
    let calls = 0;
    const listener = () => {
      calls += 1;
      if (calls < 3) target.addEventListener("message", listener, { once: true });
    };
    target.addEventListener("message", listener, { once: true });
    for (let i = 0; i < 4; i += 1) target.dispatchEvent(new Event("message"));
    return calls;
  });
  expect(counts).toEqual({ socket: 3, native: 3 });
});

test("every dropped registration leaves the socket's map: a thousand one-shots, then a thousand aborts", () => {
  const ws = new TearWebSocket("pair");
  let calls = 0;
  for (let i = 0; i < 1000; i += 1) {
    ws.addEventListener("message", () => { calls += 1; }, { once: true });
  }
  expect(ws.listenerCount()).toBe(1000);
  ws.dispatchEvent(new Event("message"));
  expect(calls).toBe(1000);
  expect(ws.listenerCount()).toBe(0);

  const aborts: AbortController[] = [];
  for (let i = 0; i < 1000; i += 1) {
    const abort = new AbortController();
    ws.addEventListener("message", () => { calls += 1; }, { signal: abort.signal });
    aborts.push(abort);
  }
  expect(ws.listenerCount()).toBe(1000);
  for (const abort of aborts) abort.abort();
  expect(ws.listenerCount()).toBe(0);

  // The socket still dispatches to a registration made after all of that.
  ws.addEventListener("message", () => { calls += 1; }, { once: true });
  ws.dispatchEvent(new Event("message"));
  expect(calls).toBe(1001);
  expect(ws.listenerCount()).toBe(0);
});

test("an old signal's abort leaves the listener's later registration in the map", () => {
  const ws = new TearWebSocket("pair");
  let calls = 0;
  const abort = new AbortController();
  const listener = () => { calls += 1; };
  ws.addEventListener("message", listener, { signal: abort.signal });
  ws.removeEventListener("message", listener);
  ws.addEventListener("message", listener);
  expect(ws.listenerCount()).toBe(1);
  abort.abort();
  expect(ws.listenerCount()).toBe(1);
  ws.dispatchEvent(new Event("message"));
  expect(calls).toBe(1);
});

test("an async listener's rejection reaches the reporter kept after its dispatch ended", async () => {
  const ws = new TearWebSocket("pair");
  const failed: unknown[] = [];
  ws.captureListenerErrors((err) => failed.push(err));
  ws.addEventListener("message", async () => {
    throw new Error("async boom");
  });
  ws.dispatchEvent(new MessageEvent("message", { data: "x" }));
  // Nothing was thrown synchronously, the dispatch is over, and its errors have been taken.
  expect(ws.takeListenerErrors()).toEqual([]);
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(failed).toHaveLength(1);
  expect(String(failed[0])).toContain("async boom");
});

test("a late rejection keeps the reporter of the dispatch that invoked its listener", async () => {
  const ws = new TearWebSocket("pair");
  const failed: string[] = [];
  let failMessage!: (err: Error) => void;
  let failClose!: (err: Error) => void;
  const messageDone = new Promise<never>((_, reject) => { failMessage = reject; });
  const closeDone = new Promise<never>((_, reject) => { failClose = reject; });
  ws.captureListenerErrors((err) => failed.push(`message:${String(err)}`));
  ws.addEventListener("message", () => messageDone);
  ws.dispatchEvent(new MessageEvent("message", { data: "x" }));
  expect(ws.takeListenerErrors()).toEqual([]);

  // A later dispatch replaces the socket's reporter before the first listener rejects.
  ws.captureListenerErrors((err) => failed.push(`close:${String(err)}`));
  ws.addEventListener("close", () => closeDone);
  ws.dispatchEvent(new Event("close"));
  expect(ws.takeListenerErrors()).toEqual([]);

  failClose(new Error("close boom"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(failed).toEqual(["close:Error: close boom"]);

  failMessage(new Error("late message boom"));
  await new Promise((resolve) => setTimeout(resolve, 0));
  expect(failed).toEqual(["close:Error: close boom", "message:Error: late message boom"]);
});

test("WebSocket and a socket have both of workerd's names for each ready state", () => {
  installPlatformGlobals();
  try {
    for (const target of [WebSocket, WebSocket.prototype, new TearWebSocket("pair")]) {
      expect(["", "READY_STATE_"].map((prefix) => ["CONNECTING", "OPEN", "CLOSING", "CLOSED"].map((name) => Reflect.get(target, prefix + name)))).toEqual([
        [0, 1, 2, 3],
        [0, 1, 2, 3],
      ]);
    }
  } finally {
    uninstallPlatformGlobals();
  }
});

for (const first of ["the platform", "the hooks"]) {
  test(`undoing the WebSocket.prototype patch leaves both classes as they were when ${first} came first and went first`, () => {
    const holder = {};
    const native = WebSocket;
    installHooks(holder);
    const hooked = WebSocket;
    uninstallHooks(holder);
    const members = () => [native, native.prototype, hooked, hooked.prototype].map((target) => Object.getOwnPropertyDescriptors(target));
    const before = members();
    const platform = [installPlatformGlobals, uninstallPlatformGlobals] as const;
    const hooks = [() => installHooks(holder), () => uninstallHooks(holder)] as const;
    const [a, b] = first === "the platform" ? [platform, hooks] : [hooks, platform];
    a[0]();
    b[0]();
    a[1]();
    b[1]();
    expect(members()).toEqual(before);
  });
}

test.each([true, false])("what a listener throws on the app's own dispatch goes to the app before the date, and is only reported from it (throwStops: %s)", (throwStops) => {
  installPlatformGlobals(() => 0n, { binaryType: "blob", halfOpen: false, throwStops });
  try {
    const ws = new TearWebSocket("pair");
    const ran: string[] = [];
    const reported: unknown[] = [];
    const err = new Error("planned");
    ws.addEventListener("app", () => { throw err; }, { once: true });
    ws.addEventListener("app", () => void ran.push("next"));
    ws.addEventListener("message", () => {
      for (let i = 0; i < 2; i += 1) {
        try {
          ran.push(String(ws.dispatchEvent(new Event("app"))));
        } catch (e) {
          ran.push(e === err ? "threw" : "another error");
        }
      }
      throw "its own";
    });
    ws.captureListenerErrors((e) => reported.push(e));
    ws.receive({ text: "x" });
    expect(ran).toEqual(throwStops ? ["threw", "next", "true"] : ["next", "true", "next", "true"]);
    expect(reported).toEqual(throwStops ? [] : [err]);
    // Only what the message's own listener threw ends its connection.
    expect(ws.takeListenerErrors()).toEqual(["its own"]);
  } finally {
    uninstallPlatformGlobals();
  }
});

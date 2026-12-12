/**
 * A WebSocket listener's registration, and what it throws: aborting the signal a registration was
 * made with removes only that registration, and an async listener's rejection is kept for its
 * owner to report.
 */
import { expect, test } from "bun:test";
import { TearWebSocket } from "../src/websocket.ts";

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

test("aborting the signal of a dropped registration leaves a later one on the socket, as EventTarget's", () => {
  for (const drop of ["once", "remove"] as const) {
    expect(afterAbort(new TearWebSocket("pair"), drop)).toBe(2);
    expect(afterAbort(new EventTarget(), drop)).toBe(2);
  }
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

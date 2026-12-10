/**
 * A seat that charges through a payment that is still on its way: `pay` replies `pending` and
 * settles on the host's next timer, so the test's `reply` hook sees the payment later.
 */
import { serveChannel } from "@tear/host";
import { emptyLog, serveSystemOn, SystemHostDispatcher } from "@tear/host/system";

export const seatHost = {
  nodes: ["seat"],
  serve() {
    let paid = false;
    let settle: ((value: unknown) => void) | undefined;
    let now: bigint = 0n;
    const platform = {
      nodes: () => [{ name: "seat" }],
      async open(_req: any, _runtime: any, clock: any) {
        paid = false;
        settle = undefined;
        now = clock.nowNs();
      },
      async act(_node: string, action: any) {
        if (action.kind === "pay") {
          const done = new Promise<unknown>((resolve) => {
            settle = resolve;
          });
          return { kind: "pending", id: "pay", settled: done };
        }
        return { kind: "done", result: { paid } };
      },
      async deliver(_node: string, item: any) {
        if (item === "timers" && settle !== undefined) {
          paid = true;
          const done = settle;
          settle = undefined;
          done({ paid: true });
        }
      },
      async observe() {
        return { paid };
      },
      async close() {},
      quiet() {
        return true;
      },
      nextTimerNs() {
        return settle === undefined ? null : now + 10_000_000n;
      },
      drainDecisions: () => emptyLog(),
      drainOut: () => [],
      drainEvents: () => [],
      drainNodes: () => [],
    };
    const runtime = {
      install() {},
      begin() {},
      run: async (_node: string, fn: () => Promise<unknown>) => ({ kind: "settled", value: await fn() }),
      quiet: () => ({ idle: true, nextTimerNs: null }),
      drainDecisions: () => emptyLog(),
    };
    const dispatcher = new SystemHostDispatcher(platform as any, runtime as any);
    return serveChannel((lines, write) => serveSystemOn(dispatcher, lines, write));
  },
};

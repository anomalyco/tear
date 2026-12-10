/**
 * Storage-operation coalescing: while nothing waits at the gate, a chain of storage operations
 * completes without a settle round per operation (far fewer runtime runs), with the same results;
 * with a request waiting at the gate, operations still complete one per round, so the gate's
 * openings (and the platform's choices) are what they were.
 */
import { describe, expect, test } from "bun:test";
import { log } from "./fixtures/log.ts";
import { Rig, fixtureHost } from "./helpers.ts";

async function counted(coalesce: boolean, run: (rig: Rig) => Promise<void>): Promise<{ runs: number; rig: Rig }> {
  const host = fixtureHost({ coalesce });
  const rig = new Rig(host);
  await rig.open();
  const runtime = host.runtime as { run: (...a: unknown[]) => Promise<unknown> };
  const original = runtime.run.bind(runtime);
  let runs = 0;
  runtime.run = (...a: unknown[]) => {
    runs += 1;
    return original(...a);
  };
  try {
    await run(rig);
  } finally {
    runtime.run = original;
  }
  return { runs, rig };
}

describe("coalescing", () => {
  test("a chain of operations on an idle gate takes no runtime run per operation, same result", async () => {
    const chain = async (rig: Rig) => {
      // /txn: two transactions of puts and gets, then two gets: a dozen operations in a chain.
      const c = rig.send("/probe/k/txn");
      await rig.run();
      expect(JSON.parse(rig.response(c)!.text)).toEqual({ t: 1, u: null });
    };
    log.length = 0;
    const on = await counted(true, chain);
    await on.rig.close();
    log.length = 0;
    const off = await counted(false, chain);
    await off.rig.close();
    // About one runtime run per operation saved (the /txn chain issues eight, one after another).
    // The first transaction's commit completes on a settle round of its own (after its caller
    // resumes, as workerd's commit does), so coalescing takes one run more for it.
    expect(off.runs - on.runs).toBeGreaterThanOrEqual(6);
    expect(on.runs).toBeLessThanOrEqual(9);
  });

  test("with a request waiting at the gate, operations still go one per round (the gate holds between them)", async () => {
    for (const coalesce of [true, false]) {
      log.length = 0;
      const { rig } = await counted(coalesce, async (rig) => {
        rig.send("/probe/g2/storage?tag=A");
        rig.send("/probe/g2/storage?tag=B");
        await rig.run();
      });
      // A's get and put hold the gate; B gets in only when A awaits its charge.
      expect(log).toEqual(["A:enter", "A:got", "A:put", "B:enter", "B:got", "B:put"]);
      await rig.close();
    }
  });
});

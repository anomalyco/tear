// In-process cost of schedule control per step: `bun bench.ts [iterations]`.
import type { Schedule } from "@anomaly/tear/host";
import { WalletApp } from "./wallet-host.ts";
import type { WalletAction } from "./wallet.ts";

const iterations = Number(process.argv[2] ?? 2000);
const modes: [string, boolean, Schedule | undefined][] = [
  ["effect-default-scheduler", false, undefined],
  ["controlled-default-order", true, { replay: [] }],
  ["controlled-random", true, { strategy: "random", seed: 1n }],
  ["controlled-pct", true, { strategy: "pct", seed: 1n, depth: 2 }],
];
const bugs = { lostUpdate: false, doubleHold: false };

for (const [name, control, schedule] of modes) {
  const app = new WalletApp(bugs, control);
  let decisions = 0;
  // What the host library does per step: begin, act, settle, observe, read the log.
  const step = async (action: WalletAction) => {
    if (schedule) app.sched?.begin(schedule);
    await app.act(action);
    await app.sched?.settle([]);
    app.observe();
    decisions += app.sched?.log().decisions.length ?? 0;
  };
  await step({ Deposit: { amount: 1_000_000 } });
  for (let i = 0; i < 200; i++) await step({ Purchase: { price: 1 } });
  decisions = 0;
  const t = performance.now();
  for (let i = 0; i < iterations; i++) {
    await step(i % 2 === 0 ? { Purchase: { price: 1 } } : { Withdraw: { amount: 1 } });
  }
  const us = ((performance.now() - t) * 1000) / iterations;
  console.log(
    JSON.stringify({
      kind: "bench",
      mode: name,
      iterations,
      usPerStep: Number(us.toFixed(1)),
      decisionsPerStep: decisions / iterations,
    }),
  );
  app.sched?.teardown();
}

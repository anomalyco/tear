/**
 * Per-step cost of rare-path-ts run by `tear test`, and runs to the first find.
 *
 *   bun bench/measure.ts        (TEAR_BIN: the tear to measure; default: tear on PATH)
 *
 * Seed 7, 200 runs of 24 steps, no shrinking, on the fixed app. Times are wall-clock around the
 * `tear test` process, so they include starting tear and the host process.
 */

const FILE = `${import.meta.dir}/../rare-path.tear.ts`;

async function tearTest(...args: string[]): Promise<Record<string, any>> {
  const proc = Bun.spawn([process.env["TEAR_BIN"] ?? "tear", "--json", "test", FILE, "rare-path-ts", ...args], {
    stdout: "pipe",
    stderr: "inherit",
  });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return JSON.parse(out);
}

await tearTest("--seed", "7", "--runs", "5", "--no-shrink"); // warm: bun's caches
const samples: number[] = [];
let steps = 0;
for (let i = 0; i < 5; i++) {
  const started = Bun.nanoseconds();
  const rep = await tearTest("--seed", "7", "--runs", "200", "--max-steps", "24", "--no-shrink");
  const elapsedMs = Number(Bun.nanoseconds() - started) / 1e6;
  steps = rep["totalSteps"];
  samples.push((elapsedMs * 1000) / steps);
}
samples.sort((a, b) => a - b);
console.log(`${steps} steps per run of 200; µs per step wall-clock, 5 samples: ${samples.map((s) => s.toFixed(0)).join(", ")} (median ${samples[2]!.toFixed(0)})`);

const runs: number[] = [];
for (const seed of [1, 2, 3, 4, 5]) {
  const found = await tearTest("--seed", String(seed), "--runs", "5000", "--max-steps", "24", "--plant-bug", "--no-shrink");
  runs.push(found["runs"]);
}
console.log(`runs to first find, seeds 1-5 (no shrinking): ${runs.join(", ")}`);

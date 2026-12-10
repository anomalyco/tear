// Records golden/workerd.json from real workerd: runs every probe three times,
// refuses to write unless the three runs agree and every probe check holds.

import { join } from "node:path"
import { checkProbe, probeIds, runAllProbes, stable, type GoldenFile, type ProbeId, type Trace } from "./target.ts"
import { versions, workerdTarget } from "./workerd.ts"

const rounds = 3
const results: Trace[][] = []
for (let round = 1; round <= rounds; round++) {
  const runs = await runAllProbes(workerdTarget)
  results.push(runs.map((r) => r.trace))
  for (const run of runs) {
    console.log(`round ${round} ${run.trace.probe}: boot ${run.bootMs.toFixed(0)} ms, run ${run.runMs.toFixed(0)} ms`)
  }
}

const problems: string[] = []
for (const [i, id] of probeIds.entries()) {
  const first = results[0]![i]!
  if (results.some((round) => stable(round[i]) !== stable(first))) problems.push(`${id}: runs disagree`)
  for (const failure of checkProbe(first)) problems.push(`${id}: ${failure}`)
}
if (problems.length > 0) {
  console.error(problems.join("\n"))
  for (const [i, id] of probeIds.entries()) console.error(id, JSON.stringify(results[0]![i], null, 2))
  process.exit(1)
}

const golden: GoldenFile = {
  recordedFrom: await versions(),
  traces: Object.fromEntries(probeIds.map((id, i) => [id, results[0]![i]!])) as Record<ProbeId, Trace>,
}
await Bun.write(join(import.meta.dir, "..", "golden", "workerd.json"), JSON.stringify(golden, null, 2) + "\n")
console.log(`wrote golden/workerd.json (${rounds} agreeing runs)`)

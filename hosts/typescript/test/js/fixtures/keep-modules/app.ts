/** A factory app for `js({ keepModules })`: its top level counts its evaluations, its state lives in `createApp`. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const counter = globalThis as unknown as { __tearKeepModulesLoads?: { count: number } };
counter.__tearKeepModulesLoads ??= { count: 0 };
counter.__tearKeepModulesLoads.count += 1;
/** How many times this module's top level ran in this process. */
export const evaluations = counter.__tearKeepModulesLoads.count;

/** Module-level state: with `keepModules` it lives as long as the process. */
export const loaded = { trials: 0 };

/** Captured at evaluation, so a kept module calls the first trial's references in later trials. */
const topFetch = globalThis.fetch;
const topNow = Date.now;
const topRandom = Math.random;

export interface App {
  readonly hits: number;
  readonly opened: { dataDir: string; sharedDir: string; recordDir: string | undefined; seed: string };
  readonly boot: { now: number; random: number; topNow: number; topRandom: number; evaluations: number; trialsOfModule: number };
  ask(): Promise<unknown>;
}

export function createApp(ctx: { urls: Readonly<Record<string, string>>; dataDir: string; sharedDir: string; recordDir?: string; seed: bigint }): App {
  loaded.trials += 1;
  let hits = 0;
  writeFileSync(join(ctx.dataDir, "boot.txt"), `seed ${ctx.seed}`);
  Bun.serve({
    port: 0,
    fetch: (req) => {
      hits += 1;
      return Response.json({ path: new URL(req.url).pathname, hits, now: Date.now(), random: Math.random() });
    },
  });
  return {
    get hits() {
      return hits;
    },
    opened: { dataDir: ctx.dataDir, sharedDir: ctx.sharedDir, recordDir: ctx.recordDir, seed: String(ctx.seed) },
    boot: { now: Date.now(), random: Math.random(), topNow: topNow(), topRandom: topRandom(), evaluations, trialsOfModule: loaded.trials },
    ask: async () => (await topFetch(`${ctx.urls["llm"]}/ask`)).json(),
  };
}

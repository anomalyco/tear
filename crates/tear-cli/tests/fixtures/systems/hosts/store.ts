import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { messageHost } from "./kit.ts";

/** Module-level state: only a new process starts it over. */
let writes = 0;

export const storeHost = messageHost("store", (ctx) => {
  // A fresh trial resets the app; a restart doesn't, so only a respawned process gets 0 here.
  if (!ctx.restart) writes = 0;
  const marker = join(ctx.dataDir, "marker");
  return {
    act(a: any) {
      if (a.kind !== "write") throw new Error("unknown action");
      writes += 1;
      writeFileSync(marker, String(process.pid));
      return { writes };
    },
    deliver() {},
    observe() {
      const written = existsSync(marker) ? readFileSync(marker, "utf8") : null;
      return { writes, marker: written !== null, samePid: written === String(process.pid), restarted: ctx.restart };
    },
  };
});

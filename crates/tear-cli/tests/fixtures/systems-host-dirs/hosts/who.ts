/** A js() host that writes its own name to a file in its dataDir and shows what the file says. */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { js } from "@tear/host/js";
import { builtins } from "@tear/host/builtins";

export const who = (name: string) =>
  js<{ file: string }, { kind: "touch" }, string>({
    runtime: builtins(),
    start: (ctx) => {
      const file = join(ctx.dataDir, "who.txt");
      writeFileSync(file, name);
      return { file };
    },
    act: (app) => {
      writeFileSync(app.file, name);
      return null;
    },
    observe: (app) => readFileSync(app.file, "utf8"),
  });

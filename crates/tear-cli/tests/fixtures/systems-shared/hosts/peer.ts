/** A js() host keeping a note in the trial's shared directory, on `builtins()`. */
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { js, type JsContext } from "@tear/host/js";
import { builtins } from "@tear/host/builtins";

type PeerAct = { kind: "write"; text: string } | { kind: "read" };
export interface Seen {
  sharedDir: string;
  dataDir: string;
  entries: string[];
}

export const peerHost = () =>
  js<{ ctx: JsContext }, PeerAct, Seen>({
    runtime: builtins(),
    start: (ctx) => ({ ctx }),
    act: (app, a) => {
      const note = join(app.ctx.sharedDir, "note");
      if (a.kind === "write") {
        writeFileSync(note, a.text);
        return "written";
      }
      return readFileSync(note, "utf8");
    },
    observe: (app) => ({
      sharedDir: app.ctx.sharedDir,
      dataDir: app.ctx.dataDir,
      entries: readdirSync(app.ctx.sharedDir).sort(),
    }),
  });

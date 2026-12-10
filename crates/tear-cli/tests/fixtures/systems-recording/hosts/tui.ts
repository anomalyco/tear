/**
 * A terminal UI host: its screen (a box with the node's text and tear's clock) is captured as
 * styled spans at boot, after each keystroke and whenever tear observes it, and drawn as PNGs by
 * `@tear/host/record` when the trial closes: in `stop`, or, for a host made with `{ stop: false }`,
 * as its process exits. Not recording, the recorder does nothing.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { js, type JsContext } from "@tear/host/js";
import { builtins } from "@tear/host/builtins";
import { createTerminalSpanRecorder, type TerminalFrame, type TerminalSpanRecorder, TextAttributes } from "@tear/host/record";

interface Snap {
  text: string;
}

type TuiAct = { kind: "type"; text: string };

interface App {
  ctx: JsContext;
  rec: TerminalSpanRecorder;
}

const EPOCH_MS = 1_767_225_600_000;
const W = 36;
const ACCENT = [97, 175, 239] as const;
const MUTED = [128, 132, 145] as const;

const nowNs = () => BigInt(Date.now()) * 1_000_000n;
const file = (app: App) => join(app.ctx.dataDir, "text");
const text = (app: App) => (existsSync(file(app)) ? readFileSync(file(app), "utf8") : "");

function screen(app: App, status: string): TerminalFrame {
  const pad = (s: string) => s + " ".repeat(Math.max(0, W - 2 - s.length));
  const clock = `T+${((Date.now() - EPOCH_MS) / 1000).toFixed(3)}s`;
  return {
    cols: W,
    rows: 5,
    lines: [
      { spans: [{ text: "┌─ ", fg: MUTED }, { text: app.ctx.node, fg: ACCENT, attributes: TextAttributes.BOLD }, { text: " " + "─".repeat(W - 5 - app.ctx.node.length) + "┐", fg: MUTED }] },
      { spans: [{ text: "│", fg: MUTED }, { text: pad(" > " + text(app) + "█") }, { text: "│", fg: MUTED }] },
      { spans: [{ text: "│", fg: MUTED }, { text: pad(" " + status), fg: [152, 195, 121] }, { text: "│", fg: MUTED }] },
      { spans: [{ text: "│", fg: MUTED }, { text: pad(" " + clock), fg: MUTED, attributes: TextAttributes.DIM }, { text: "│", fg: MUTED }] },
      { spans: [{ text: "└" + "─".repeat(W - 2) + "┘", fg: MUTED }] },
    ],
  };
}

export const tuiHost = (opts: { stop?: boolean } = {}) =>
  js<App, TuiAct, Snap>({
    runtime: builtins(),
    start: (ctx) => {
      const app = { ctx, rec: createTerminalSpanRecorder(ctx.recordDir, { node: ctx.node }) };
      const what = ctx.restart ? "restarted" : "boot";
      app.rec.capture(nowNs(), screen(app, what), what);
      return app;
    },
    act: (app, a) => {
      const before = text(app);
      const dropped = app.ctx.bug === "drop-x" && app.ctx.node === "tui2" && a.text === "x" && before.includes("x");
      const after = dropped ? before : before + a.text;
      writeFileSync(file(app), after);
      app.rec.capture(nowNs(), screen(app, `typed ${JSON.stringify(a.text)}`), `type ${a.text}`);
      return after;
    },
    observe: (app) => {
      app.rec.capture(nowNs(), screen(app, "quiet"), "quiet");
      return { text: text(app) };
    },
    ...(opts.stop === false
      ? {}
      : {
          stop: async (app: App) => {
            await app.rec.finish();
          },
        }),
  });

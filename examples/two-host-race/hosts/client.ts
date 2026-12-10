/**
 * The client node: the plain app in `app/client.ts`, its `fetch` intercepted, on the default `builtins()` runtime.
 * Under `tear test chat.system.ts --record <DIR>`, it also records what a terminal client would
 * show (the transcript and the busy indicator) whenever tear observes it, drawn as PNGs when the
 * trial closes (`tear view <DIR>` plays them); otherwise the recorder does nothing.
 */
import { js } from "@anomaly/tear/host/js";
import { createTerminalSpanRecorder, type TerminalFrame, type TerminalSpanRecorder, TextAttributes } from "@anomaly/tear/host/record";
import type { Client, ClientState } from "../app/client.ts";

/** One action the client node takes: submit a prompt, or Esc. */
export type ClientAction = { kind: "type"; text: string } | { kind: "esc" };

/** What the client node shows when observed. */
export interface ClientSnapshot {
  busy: boolean;
  transcript: string[];
  /** A prompt is on its way to the server (the app's own guard, as `submit` sees it). */
  sending: boolean;
  inFlight: number;
  /**
   * The latest busy-to-idle transition: when the server's `session.idle` frame arrived, and when
   * the busy indicator went off (null until it does), in virtual milliseconds.
   */
  idle: { receivedAt: number; shownAt: number | null } | null;
}

interface App {
  client: Client;
  rec: TerminalSpanRecorder;
}

const COLS = 48;
const GRAY = [128, 132, 145] as const;

function screen(s: ClientState): TerminalFrame {
  const row = (text: string) => text.slice(0, COLS).padEnd(COLS);
  const lines: TerminalFrame["lines"][number][] = [
    { spans: [{ text: row(" chat "), fg: [20, 20, 24], bg: [97, 175, 239], attributes: TextAttributes.BOLD }] },
    ...s.transcript.slice(-6).map((t) => ({ spans: [{ text: row(" " + t) }] })),
  ];
  while (lines.length < 7) lines.push({ spans: [{ text: row("") }] });
  lines.push({ spans: [{ text: row(s.busy ? " ● working…" : " ○ idle"), fg: s.busy ? [229, 192, 123] : GRAY }] });
  return { cols: COLS, rows: lines.length, lines };
}

export const clientHost = js<App, ClientAction, ClientSnapshot>({
  start: async (ctx) => ({
    client: (await import("../app/client.ts")).createClient({
      serverUrl: ctx.urls["server"]!,
      bug: ctx.bug,
      onEvent: (name, data) => ctx.emit(name, data),
    }),
    rec: createTerminalSpanRecorder(ctx.recordDir, { node: ctx.node }),
  }),
  act: ({ client }, a) => (a.kind === "type" ? client.submit(a.text) : client.abort()),
  observe: ({ client, rec }, ctx) => {
    rec.capture(BigInt(Date.now()) * 1_000_000n, screen(client.state));
    return {
      busy: client.state.busy,
      transcript: [...client.state.transcript],
      sending: client.state.sending,
      inFlight: ctx.inFlight,
      idle: client.state.idle === null ? null : { ...client.state.idle },
    };
  },
  stop: async ({ rec }) => {
    await rec.finish();
  },
});

export default clientHost;

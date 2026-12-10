/**
 * A small chat client, written as plain TypeScript: no tear imports. It follows the server's
 * events over Server-Sent Events, applies them in 10 ms UI batches (like a TUI coalescing
 * renders), and sends prompts and aborts with ordinary `fetch`.
 *
 * Three planted bugs, selected by `bug`:
 *
 * - `response-clobbers-sse`: the prompt's HTTP response marks the session not busy. Normally the
 *   response lands before the server's `session.busy` event and is harmless; when the event wins
 *   the race, the response clobbers it and the client shows idle while the server works.
 * - `abort-before-prompt`: Esc sends the abort at once, even while the prompt itself hasn't been
 *   acknowledged. If the abort reaches the server first, the server (idle) ignores it, then runs
 *   the prompt the user meant to cancel. The fix waits for the prompt's response first.
 * - `slow-idle-flush`: the client shows the server's idle 150 ms after its frame arrives, past
 *   the 100 ms a prompt's stream end allows.
 */

type Update =
  | { type: "session.busy"; sessionID: string }
  | { type: "session.idle"; sessionID: string; receivedAt?: number }
  | { type: "message.delta"; sessionID: string; delta: string }
  | { type: "message.done"; sessionID: string; text: string }
  | { type: "server.connected" }
  | { type: "prompt.acked" };

export interface ClientOptions {
  serverUrl: string;
  sessionID?: string;
  bug?: string | null;
  /** Called with UI-level events (`idle` when the busy indicator goes off). */
  onEvent?: (name: string, data?: unknown) => void;
}

export interface ClientState {
  busy: boolean;
  transcript: string[];
  connected: boolean;
  /** A prompt is on its way to the server (its response hasn't arrived). */
  sending: boolean;
  /**
   * The latest transition from busy to idle: when the `session.idle` frame arrived, and when
   * the busy indicator went off (null until it does), in virtual milliseconds.
   */
  idle: { receivedAt: number; shownAt: number | null } | null;
}

export interface Client {
  readonly state: ClientState;
  submit(text: string): { submitted: boolean };
  abort(): { aborting: boolean };
}

export function createClient(opts: ClientOptions): Client {
  const sessionID = opts.sessionID ?? "s1";
  const bug = opts.bug ?? null;
  const state: ClientState = { busy: false, transcript: [], connected: false, sending: false, idle: null };
  let batch: Update[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let sending: Promise<unknown> | null = null;

  const enqueue = (u: Update) => {
    batch.push(u);
    flushTimer ??= setTimeout(flush, 10);
  };

  function flush(): void {
    flushTimer = null;
    const updates = batch;
    batch = [];
    for (const u of updates) apply(u);
  }

  function apply(u: Update): void {
    if ("sessionID" in u && u.sessionID !== sessionID) return;
    switch (u.type) {
      case "session.busy":
        state.busy = true;
        break;
      case "session.idle": {
        if (!state.busy) break;
        // The first arrival of a still-unshown idle starts the UI's deadline; later ones keep it.
        if (state.idle === null || state.idle.shownAt !== null) {
          state.idle = { receivedAt: u.receivedAt ?? Date.now(), shownAt: null };
        }
        const show = () => {
          state.idle = state.idle === null ? null : { ...state.idle, shownAt: Date.now() };
          opts.onEvent?.("idle");
          state.busy = false;
        };
        // BUG slow-idle-flush: the idle UI flush is 150 ms late, well past what the stream's end
        // allows.
        if (bug === "slow-idle-flush") {
          setTimeout(show, 150);
          break;
        }
        show();
        break;
      }
      case "message.done":
        state.transcript.push(`assistant: ${u.text}`);
        break;
      case "prompt.acked":
        // BUG response-clobbers-sse: the response says nothing about busy-ness.
        if (bug === "response-clobbers-sse") state.busy = false;
        break;
    }
  }

  async function listen(): Promise<void> {
    const res = await fetch(`${opts.serverUrl}/event`, { headers: { accept: "text/event-stream" } });
    state.connected = true;
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const frames = (buffered + decoder.decode(value, { stream: true })).split("\n\n");
      buffered = frames.pop() ?? "";
      for (const frame of frames) {
        const data = frame.split("\n").filter((l) => l.startsWith("data:")).map((l) => l.slice(5).trimStart()).join("\n");
        if (data === "") continue;
        const update = JSON.parse(data) as Update;
        // A frame's arrival, not its batch's flush, is when the UI's deadline starts.
        if (update.type === "session.idle") update.receivedAt = Date.now();
        enqueue(update);
      }
    }
    state.connected = false;
  }

  listen().catch(() => {
    state.connected = false;
  });

  const post = (path: string, body?: unknown) =>
    fetch(`${opts.serverUrl}/session/${sessionID}/${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}),
    }).then((r) => r.json());

  return {
    state,
    submit(text) {
      if (state.busy || sending !== null) return { submitted: false };
      state.transcript.push(`user: ${text}`);
      state.sending = true;
      const p = post("message", { text }).then(() => enqueue({ type: "prompt.acked" }));
      sending = p;
      p.catch(() => {}).finally(() => {
        if (sending === p) {
          sending = null;
          state.sending = false;
        }
      });
      return { submitted: true };
    },
    abort() {
      if (!state.busy && sending === null) return { aborting: false };
      const send = () => post("abort").catch(() => {});
      // BUG abort-before-prompt: the abort may overtake the prompt it cancels.
      if (bug === "abort-before-prompt" || sending === null) void send();
      else void sending.then(send, send);
      return { aborting: true };
    },
  };
}

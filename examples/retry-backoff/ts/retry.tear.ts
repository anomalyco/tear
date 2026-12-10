/**
 * retry-backoff in TypeScript: one test composes the real chat app as a local host, offers the
 * actions it has now plus replies to the LLM call it holds open, sends the chosen one and checks
 * the transcript the app reports.
 *
 * Cutting the first call before any text makes the app retry once, after a 500 ms backoff. The
 * host's `settle` treats the backoff as quiet, so the next step lands inside it and an interrupt
 * must finish the entry as `"aborted"`. The planted bug (`orphan_row`) leaves it unfinished, so
 * the Read that follows sees a transcript the oracle disagrees with.
 *
 *   tear test examples/retry-backoff/ts/retry.tear.ts --plant-bug --runs 40
 */

import { choice, expect, host, reply, test, type Choice, type ReplyPart } from "@anomaly/tear/mbt";
import { ChatApp } from "./chat-app.ts";
import type { Act, ChatAction, Obs, Oracle, Snapshot } from "./retry.types.ts";

/** The planted bug: interrupting during the backoff leaves the reply unfinished. */
export const BUG = "orphan_row";

/** The chat app, in this test's own process. */
export const chatHost = host<ChatApp, ChatAction, Obs, Snapshot>({
  open(ctx) {
    const llm = ctx.services["llm"];
    if (llm === undefined) throw new Error("open didn't give the llm service");
    return new ChatApp(llm, ctx.bug === BUG);
  },
  act(app, action) {
    switch (action.op) {
      case "Send":
        app.send(action.text);
        return "Accepted";
      case "Interrupt":
        return app.interrupt() ? "Interrupted" : "NothingToInterrupt";
      case "Read":
        return { entries: structuredClone(app.entries), busy: app.phase !== "idle" };
    }
  },
  observe: (app) => app.snapshot(),
  settle: (app) => app.quiet(),
  close: (app) => app.stop(),
});

/** Updates the oracle with one reply part the test answered a call with. */
function recordPart(state: Oracle, part: ReplyPart): void {
  if (part.kind === "send") {
    if ((part.text ?? "").includes("data: ")) state.text = true;
    return;
  }
  const last = state.finished.length - 1;
  if (part.kind === "end") {
    state.finished[last] = "done";
    state.busy = false;
  } else if (part.kind === "cut") {
    if (state.attempt === 0 && !state.text) {
      // The app retries after the backoff; the entry stays unfinished until the retry ends.
      state.attempt = 1;
      state.text = false;
    } else {
      state.finished[last] = "error";
      state.busy = false;
    }
  }
}

export default test<Act, Oracle, { chat: typeof chatHost }>({
  id: "retry-backoff-ts",
  description: "chat app retrying a dropped model call once after a backoff",
  maxSteps: 10,
  bug: BUG,
  services: ["llm"],
  hosts: { chat: chatHost },

  state: (): Oracle => ({ finished: [], busy: false, attempt: 0, text: false, interrupted: false }),

  choices(w) {
    const app = w.apps.chat;
    const out: Choice<Act>[] = [];
    if (app.phase === "idle") {
      out.push(choice<Act>({ chat: { op: "Send", text: "hi" } }, 3));
      out.push(choice<Act>({ chat: { op: "Send", text: "why?" } }, 3));
    }
    for (const call of w.calls) {
      if (call.service !== "llm") continue;
      if (app.streaming) {
        out.push(choice<Act>({ llm: { call: call.id, part: reply.sseJson({ delta: "Hel" }) } }, 2));
        out.push(choice<Act>({ llm: { call: call.id, part: reply.end() } }));
      } else {
        out.push(choice<Act>({ llm: { call: call.id, part: reply.sseHead() } }, 2));
      }
      out.push(choice<Act>({ llm: { call: call.id, part: reply.cut() } }, 3));
    }
    out.push(choice<Act>({ chat: { op: "Interrupt" } }));
    out.push(choice<Act>({ chat: { op: "Read" } }, 2));
    return out;
  },

  act(w, action) {
    if ("llm" in action) {
      recordPart(w.state, action.llm.part);
      w.services.llm.reply(action.llm.call, action.llm.part);
      return;
    }
    switch (action.chat.op) {
      case "Send":
        w.state.finished.push(null);
        w.state.busy = true;
        w.state.attempt = 0;
        w.state.text = false;
        w.hosts.chat.send(action.chat);
        return;
      case "Interrupt":
        w.state.interrupted = w.state.busy;
        if (w.state.busy) {
          w.state.finished[w.state.finished.length - 1] = "aborted";
          w.state.busy = false;
        }
        w.hosts.chat.send(action.chat);
        return;
      case "Read":
        w.hosts.chat.send(action.chat);
        return;
    }
  },

  reply(w, sent, reply) {
    const observed = reply as Obs;
    switch (sent.action.op) {
      case "Send":
        expect(observed, "accepted").toEqual("Accepted");
        return;
      case "Interrupt":
        expect(observed, "interrupt-agrees").toEqual(w.state.interrupted ? "Interrupted" : "NothingToInterrupt");
        return;
      case "Read": {
        const read = observed as { entries: { finished: string | null }[]; busy: boolean };
        expect({ finished: read.entries.map((entry) => entry.finished), busy: read.busy }, "transcript").toEqual({
          finished: w.state.finished,
          busy: w.state.busy,
        });
        return;
      }
    }
  },

  check(w) {
    expect(w.apps.chat.entries.length, "entry-count").toEqual(w.state.finished.length);
  },
});

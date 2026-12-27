/**
 * An app that charges through a stand-in service, and the planted bug that ignores the answer.
 * A test drives it locally; its export must run the stand-in request, answer it, and still call
 * the test's act for the service step. As in `tear test`, that act runs before the answer: it
 * still finds the call open, and check doesn't.
 */

import { assert, choice, host, reply, test, type Choice, type ReplyPart } from "@tear/mbt";

type Act = { op: "Charge" } | { llm: { call: string; part: ReplyPart } };

interface App {
  url: string;
  reply: string;
  busy: boolean;
  bug: boolean;
  response: Promise<Response> | null;
  done: Promise<void> | null;
  responded: boolean;
}

interface Snap {
  reply: string;
  busy: boolean;
}

export const chargeHost = host<App, Act, Snap, Snap>({
  open(ctx) {
    const url = ctx.services["llm"];
    if (url === undefined) throw new Error("open didn't give the llm service");
    return { url, reply: "", busy: false, bug: ctx.bug === "ignore-answer", response: null, done: null, responded: false };
  },
  act(app, action) {
    if ("llm" in action) return app.reply;
    app.busy = true;
    app.response = fetch(app.url + "/charge", { method: "POST", body: "seat-1" });
    app.done = app.response.then(async (res) => {
      app.responded = true;
      const body = JSON.parse(await res.text()) as { ok?: boolean };
      app.reply = app.bug || body.ok !== true ? "declined" : "ok";
      app.busy = false;
    });
    return "started";
  },
  async settle(app) {
    if (app.done === null) return;
    for (let i = 0; i < 20 && !app.responded; i++) await new Promise((resolve) => setTimeout(resolve, 5));
    if (app.responded) await app.done;
  },
  observe: (app) => ({ reply: app.reply, busy: app.busy }),
});

export default test<Act, undefined, { charge: typeof chargeHost }>({
  id: "service-export",
  description: "a charge answered by a stand-in service",
  maxSteps: 4,
  bug: "ignore-answer",
  services: ["llm"],
  hosts: { charge: chargeHost },

  choices(w) {
    if (w.apps.charge.reply === "" && !w.apps.charge.busy) return [choice<Act>({ op: "Charge" })];
    const out: Choice<Act>[] = [];
    for (const call of w.calls) {
      if (call.service === "llm") out.push(choice<Act>({ llm: { call: call.id, part: reply.json(200, { ok: true }) } }));
    }
    return out;
  },

  act(w, action) {
    if ("llm" in action) {
      assert(w.calls.some((call) => call.id === action.llm.call), "act-sees-call", action.llm.call + " isn't open");
      w.services.llm.reply(action.llm.call, action.llm.part);
      return;
    }
    w.hosts.charge.send(action);
  },

  check(w) {
    if (w.apps.charge.reply === "") return;
    assert(w.apps.charge.reply === "ok", "charge-answer", "the app recorded " + w.apps.charge.reply);
    assert(w.calls.length === 0, "answered-call", "still open: " + w.calls.map((call) => call.id).join());
  },
});

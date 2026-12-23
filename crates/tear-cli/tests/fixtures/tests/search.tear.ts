/**
 * A search box that shows whichever answer arrives last, so a late answer to the first query
 * overwrites the second's. Both requests have the same method and path.
 */

import { assert, choice, host, reply, test, type ReplyPart } from "@tear/mbt";

type Act = { op: "Search"; q: string } | { api: { call: string; part: ReplyPart } };
type App = { url: string; latest: string; shown: string; answered: number };

const ui = host<App, Act, null, App>({
  open: (ctx) => ({ url: ctx.services["api"]!, latest: "", shown: "", answered: 0 }),
  act(app, action) {
    if ("api" in action) return null;
    const { q } = action;
    app.latest = q;
    void fetch(`${app.url}/search`, { method: "POST", body: q }).then(() => {
      app.shown = q;
      app.answered += 1;
    }, () => {});
    return null;
  },
  settle: () => new Promise((resolve) => setTimeout(resolve, 50)),
  observe: (app) => ({ ...app }),
});

export default test<Act, undefined, { ui: typeof ui }>({
  id: "search-ts",
  maxSteps: 4,
  services: ["api"],
  hosts: { ui },
  choices(w) {
    const next = { "": "a", a: "ab" }[w.snapshots.ui.latest];
    return [
      ...(next === undefined ? [] : [choice<Act>({ op: "Search", q: next })]),
      ...w.calls.map((call) => choice<Act>({ api: { call: call.id, part: reply.json(200, {}) } })),
    ];
  },
  act(w, action) {
    if ("api" in action) w.services.api.reply(action.api.call, action.api.part);
    else w.hosts.ui.send(action);
  },
  check(w) {
    const { latest, shown, answered } = w.snapshots.ui;
    if (answered === 2) assert(shown === latest, "latest-wins", `shows ${shown} for ${latest}`);
  },
});

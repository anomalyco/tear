/**
 * A search box that shows whichever answer arrives last, so a late answer to the first query
 * overwrites the second's. It probes the service when it opens, on a connection that sends no request.
 */

import { once } from "node:events";
import { connect } from "node:net";
import { assert, choice, host, reply, test, type ReplyPart } from "@tear/mbt";

type Act = { op: "Search"; q: string } | { api: { call: string; part: ReplyPart } };

interface Snap {
  latest: string;
  shown: string;
  answered: number;
}

const QUERIES = ["a", "ab"];

const ui = host<Snap & { url: string }, Act, null, Snap>({
  async open(ctx) {
    const url = ctx.services["api"];
    if (url === undefined) throw new Error("open didn't give the api service");
    const probe = connect(Number(new URL(url).port), "127.0.0.1");
    await once(probe, "connect");
    probe.destroy();
    return { url, latest: "", shown: "", answered: 0 };
  },
  act(app, action) {
    if ("api" in action) return null;
    const { q } = action;
    app.latest = q;
    void fetch(`${app.url}/search?q=${q}`).then(async (res) => {
      await res.text();
      app.shown = q;
      app.answered += 1;
    }, () => {});
    return null;
  },
  settle: () => new Promise((resolve) => setTimeout(resolve, 50)),
  observe: ({ latest, shown, answered }) => ({ latest, shown, answered }),
});

export default test<Act, undefined, { ui: typeof ui }>({
  id: "search-ts",
  maxSteps: 4,
  services: ["api"],
  hosts: { ui },

  choices(w) {
    const next = QUERIES[QUERIES.indexOf(w.snapshots.ui.latest) + 1];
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
    if (answered === QUERIES.length) assert(shown === latest, "latest-wins", `shows ${shown} for ${latest}`);
  },
});

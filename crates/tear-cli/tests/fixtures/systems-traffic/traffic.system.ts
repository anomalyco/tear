/** A scripted trial with one of each thing a recording lists: a held, a released and a delivered request, a timer, faults and a restart. */
import { choice, expect, test, type Choice } from "@tear/mbt";
import { js } from "@tear/host/js";
import { pidServerHost } from "./hosts/pid-server.ts";

type Act =
  | { client: { kind: "ask" } }
  | { env: { kind: "hold" | "release"; link: string } }
  | { env: { kind: "advance"; by: { ms: number } } }
  | { env: { kind: "restart"; host: string } };

const link = "client>server";
const script: Act[] = [
  { env: { kind: "hold", link } },
  { client: { kind: "ask" } },
  { env: { kind: "release", link } },
  { env: { kind: "advance", by: { ms: 1000 } } },
  { client: { kind: "ask" } },
  { env: { kind: "restart", host: "server" } },
];

const client = js<{ server: string; answers: number; ticks: number }, { kind: "ask" }>({
  start(ctx) {
    const app = { server: ctx.urls["server"]!, answers: 0, ticks: 0 };
    setTimeout(() => (app.ticks += 1), 1000);
    return app;
  },
  act(app) {
    void fetch(`${app.server}/pid`, { method: "POST", body: JSON.stringify({ text: "x".repeat(300) }) }).then(() => (app.answers += 1));
    return {};
  },
  observe: ({ answers, ticks }) => ({ answers, ticks }),
});

export default test({
  hosts: { client, server: pidServerHost },
  links: { client: ["server"] },
  id: "traffic",
  maxSteps: script.length,
  state: () => ({ phase: 0 }),
  choices: (w): Choice<Act>[] => (w.state.phase < script.length ? [choice(script[w.state.phase]!)] : []),
  act(w, action) {
    if ("client" in action) w.hosts.client.send(action.client);
    else if (action.env.kind === "hold") w.env.hold(action.env.link);
    else if (action.env.kind === "release") w.env.release(action.env.link);
    else if (action.env.kind === "advance") w.env.advance(action.env.by.ms);
    else w.env.restart(action.env.host);
    w.state.phase += 1;
  },
  check(w) {
    const { phase } = w.state;
    expect(w.snapshots.client, "client").toEqual({ answers: phase < 3 ? 0 : phase < 5 ? 1 : 2, ticks: phase < 4 ? 0 : 1 });
  },
});

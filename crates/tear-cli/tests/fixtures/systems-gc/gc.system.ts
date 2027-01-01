// A js() host whose app calls Bun.gc(): it does nothing, and the app's WeakRef keeps its target.
import { choice, expect, test, type Choice } from "@tear/mbt";
import { js } from "@tear/host/js";
import type * as App from "./app/gc-server.ts";

type Act = { client: "ask" };

const client = js<string, "ask">({
  start: (ctx) => ctx.urls["server"]!,
  act: async (server) => (await fetch(server)).json(),
  observe: () => ({}),
});
const server = js<typeof App>({ main: new URL("./app/gc-server.ts", import.meta.url), observe: () => ({}) });

export default test({
  hosts: { client, server },
  links: { client: ["server"] },
  id: "gc",
  maxSteps: 2,
  choices: (): Choice<Act>[] => [choice({ client: "ask" })],
  act(w, action) {
    w.hosts.client.send(action.client);
  },
  reply(_w, _sent, reply) {
    expect(reply, "reply").toEqual({ gc: 0, dropped: { kept: true } });
  },
  check() {},
});

/**
 * The chat-room test: people join one room at once, and the test answers the fake `profiles`
 * service's calls in any order. The room must never hold more members than its limit.
 */
import { cloudflare } from "@anomaly/tear-cloudflare";
import { js } from "@anomaly/tear/host/js";
import { type CheckWorld, assert, choice, reply, test } from "@anomaly/tear/mbt";

const PEOPLE = ["ann", "ben", "cat"] as const;
type Person = (typeof PEOPLE)[number];

type Act = { readonly client: Person } | { readonly profiles: { readonly call: string; readonly part: unknown } };

export const client = js<{ url: string; asked: Person[] }, Person, { readonly asked: readonly Person[] }>({
  start: (ctx) => ({ url: ctx.urls["worker"]!, asked: [] }),
  act: async (app, person) => {
    app.asked.push(person);
    return (await fetch(`${app.url}/lobby/${person}`)).text();
  },
  observe: (app) => ({ asked: [...app.asked] }),
});

export const worker = cloudflare({
  wrangler: new URL("./wrangler.toml", import.meta.url),
  env: ({ urls, bug }) => ({ PROFILES_URL: urls["profiles"], PLANTED_BUG: bug ?? "" }),
  observe: (node, cf) => (node === "worker" ? {} : [...cf.storageFile(node).list({ prefix: "member:" }).keys()]),
});

type Hosts = { client: typeof client; worker: typeof worker };

export default test<Act, undefined, Hosts, ["profiles"]>({
  id: "chat-room",
  description: "people join a room with a limit, through a Durable Object's methods",
  maxSteps: 6,
  bug: "check-before-fetch",
  // A join may still be waiting for its profile when the steps run out.
  allowPending: true,
  hosts: { client, worker },
  links: { client: ["worker"], worker: ["do:Room/*"], "do:Room/*": ["profiles"] },
  services: ["profiles"],
  choices: (w) => [
    ...PEOPLE.filter((person) => !w.snapshots.client.asked.includes(person)).map((person) => choice({ client: person })),
    ...w.calls.map((call) => choice({ profiles: { call: call.id, part: reply.json(200, {}) } })),
  ],
  check(w: CheckWorld<undefined, Hosts, ["profiles"]>) {
    const members = (w.snapshots["do:Room/lobby"] ?? []) as string[];
    assert(members.length <= Number(worker.adapter.wrangler.vars["MAX_MEMBERS"]), "over-limit", `the room holds ${members.join(", ")}`);
  },
});

// Type-level tests, checked by `tsc --noEmit` (bun run typecheck); nothing here runs.
// Each `@ts-expect-error` line must fail to compile, so a regression that makes it compile fails tsc.
import { test, type ActionOf, type SnapshotsOf } from "@anomaly/tear/mbt";
import { effectHost } from "@anomaly/tear/host/effect";
import { Effect, Layer } from "effect";
import { ChatClient, type ClientView } from "../app/client.ts";
import { clientHost } from "../hosts/client.ts";

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
function expectType<T>(): <V>(value: V & (Equal<V, T> extends true ? unknown : never)) => void {
  return () => {};
}

type ClientAction = { kind: "submit"; text: string };

// An effectHost names the action it takes and the snapshot it observes.
expectType<ClientAction>()(null as unknown as ActionOf<typeof clientHost>);
expectType<ClientView>()(null as unknown as SnapshotsOf<{ client: typeof clientHost }>["client"]);

// A host that names its node: its snapshot lives under the node's name, not the host's key.
const edgeHost = effectHost({
  name: "edge",
  layer: (tear) => ChatClient.layer.pipe(Layer.provide(tear.httpClient), Layer.provideMerge(tear.runtime)),
  act: (a: ClientAction) => ChatClient.use((c) => c.submit(a.text)),
  observe: () => ChatClient.use((c) => c.view),
});
expectType<ClientView>()(null as unknown as SnapshotsOf<{ client: typeof edgeHost }>["edge"]);

// A call with explicit type arguments (the shape written before the name was in the type) still
// compiles: the name can't be captured without inference, so the snapshot falls back to unknown.
const edgeExplicit = effectHost<never>({
  name: "edge",
  layer: () => Layer.empty,
  observe: () => Effect.succeed(0),
});
expectType<unknown>()(null as unknown as SnapshotsOf<{ client: typeof edgeExplicit }>["client"]);

test({
  id: "effect-host-types",
  hosts: { client: clientHost },
  choices: (w) => {
    const view: ClientView = w.snapshots.client;
    const sent = w.hosts.client.send({ kind: "submit", text: "hi" });
    expectType<ClientAction>()(sent.action);
    // @ts-expect-error an action the host doesn't take
    w.hosts.client.send({ kind: "nope" });
    return view.inFlight > 0 ? [] : [];
  },
});

test({
  id: "named-node-types",
  hosts: { client: edgeHost },
  choices: (w) => {
    // The host is registered as "client", but its node is named "edge", so the snapshot is too.
    const view: ClientView = w.snapshots.edge;
    // The host key is not a typed snapshot; through the node-name index it is unknown.
    expectType<unknown>()(w.snapshots.client);
    // @ts-expect-error an unknown snapshot has no typed fields
    w.snapshots.client.inFlight;
    // Any other node name, such as a dynamic Durable Object, is readable as unknown too.
    expectType<unknown>()(w.snapshots["do:Inventory/concert-42"]);
    const sent = w.hosts.client.send({ kind: "submit", text: "hi" });
    expectType<ClientAction>()(sent.action);
    // @ts-expect-error a named node keeps its action type: the host's send takes only its actions
    w.hosts.client.send({ kind: "nope" });
    return view.inFlight > 0 || sent.id.length > 0 ? [] : [];
  },
});

// A name that is only sometimes there is no name to keep: with `name: flag ? "edge" : undefined`
// the false branch names no node, so the host's node is its key (`client`) and the snapshot is
// unknown. Capturing `"edge"` would promise a snapshot the false branch never provides.
declare const flag: boolean;
const maybeEdgeHost = effectHost({
  name: flag ? ("edge" as const) : undefined,
  layer: (tear) => ChatClient.layer.pipe(Layer.provide(tear.httpClient), Layer.provideMerge(tear.runtime)),
  act: (a: ClientAction) => ChatClient.use((c) => c.submit(a.text)),
  observe: () => ChatClient.use((c) => c.view),
});

test({
  id: "optional-name-types",
  hosts: { client: maybeEdgeHost },
  choices: (w) => {
    // The name isn't definite, so no typed "edge" snapshot is promised; both names read as unknown.
    expectType<unknown>()(w.snapshots.edge);
    expectType<unknown>()(w.snapshots.client);
    return [];
  },
});

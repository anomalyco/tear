// Type-level tests, checked by `tsc --noEmit` (`bun run typecheck`); nothing here runs.
import { js } from "@tear/host/js";
import type { SnapshotsOf } from "../src/index.ts";

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
function expectType<T>(): <V>(value: V & (Equal<V, T> extends true ? unknown : never)) => void {
  return () => {};
}

const client = js({
  start: () => ({ n: 0 }),
  act: (app: { n: number }, action: { op: "inc" }) => {
    app.n += 1;
    return app.n;
  },
  observe: (app: { n: number }) => ({ n: app.n }),
});

// A js() host with no node option is named after its host key, and its snapshot is typed by observe.
expectType<{ n: number }>()(null as unknown as SnapshotsOf<{ client: typeof client }>["client"]);

// A literal node option names the node: the snapshot is under the node's name, not the host's key.
const named = js({
  node: "clientnode",
  start: () => ({ n: 0 }),
  act: (app: { n: number }, action: { op: "inc" }) => {
    app.n += 1;
    return app.n;
  },
  observe: (app: { n: number }) => ({ n: app.n }),
});
expectType<{ n: number }>()(null as unknown as SnapshotsOf<{ client: typeof named }>["clientnode"]);
declare const namedSnapshots: SnapshotsOf<{ client: typeof named }>;
expectType<unknown>()(namedSnapshots.client);
expectType<unknown>()(namedSnapshots["do:Inventory/concert-42"]);

// A node option that isn't one definite literal promises no typed node key; names read as unknown.
declare const flag: boolean;
const maybeNamed = js({
  node: flag ? ("edge" as const) : undefined,
  start: () => ({ n: 0 }),
  observe: (app: { n: number }) => ({ n: app.n }),
});
declare const maybeSnapshots: SnapshotsOf<{ client: typeof maybeNamed }>;
expectType<unknown>()(maybeSnapshots.edge);
expectType<unknown>()(maybeSnapshots.client);

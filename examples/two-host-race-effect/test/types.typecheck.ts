// Type-level tests, checked by `tsc --noEmit` (bun run typecheck); nothing here runs.
// Each `@ts-expect-error` line must fail to compile, so a regression that makes it compile fails tsc.
import { test, type ActionOf, type SnapshotsOf } from "@anomaly/tear/mbt";
import type { ClientView } from "../app/client.ts";
import { clientHost } from "../hosts/client.ts";

type Equal<A, B> = (<X>() => X extends A ? 1 : 2) extends <X>() => X extends B ? 1 : 2 ? true : false;
function expectType<T>(): <V>(value: V & (Equal<V, T> extends true ? unknown : never)) => void {
  return () => {};
}

type ClientAction = { kind: "submit"; text: string };

// An effectHost names the action it takes and the snapshot it observes.
expectType<ClientAction>()(null as unknown as ActionOf<typeof clientHost>);
expectType<ClientView>()(null as unknown as SnapshotsOf<{ client: typeof clientHost }>["client"]);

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

import { choice, expect, host, test } from "../../../../../mbt/typescript/src/index.ts";

interface Store {
  open: boolean;
  commits: number;
  bug: boolean;
}

type Action = { op: "begin" } | { op: "commit" } | { op: "note" };

interface Ref {
  commits: number;
}

const storeHost = host<Store, Action, { commits: number; open: boolean }, { commits: number; open: boolean }>({
  open: (ctx) => ({ open: false, commits: 0, bug: ctx.bug === "commit-drops" }),
  act(store, a) {
    if (a.op === "begin") store.open = true;
    if (a.op === "commit") {
      store.open = false;
      store.commits += 1;
      if (store.bug && store.commits === 2) store.commits -= 1;
    }
    return { commits: store.commits, open: store.open };
  },
  observe: (store) => ({ commits: store.commits, open: store.open }),
});

export default test<Action, Ref>({
  id: "ts-upload",
  description: "commits behind an open store, with notes in between",
  maxSteps: 12,
  bug: "commit-drops",
  hosts: { store: storeHost },
  state: () => ({ commits: 0 }),
  choices: (w) => [
    w.apps.store.open ? choice({ op: "commit" }, 3) : choice({ op: "begin" }, 1),
    choice({ op: "note" }, 6),
  ],
  act(w, a) {
    w.hosts.store.send(a);
    if (a.op === "commit") w.state.commits += 1;
  },
  check(w) {
    expect(w.apps.store.commits, "commits-agree").toEqual(w.state.commits);
  },
});

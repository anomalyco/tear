import { host, serveTests, type Test } from "../../src/index.ts";

const counter = host<{ n: number }, number, number, { n: number }>({
  open: () => ({ n: 0 }),
  act: (app, by) => {
    app.n += by;
    return app.n;
  },
  observe: (app) => ({ n: app.n }),
});

const t1: Test<number, undefined, { app: typeof counter }> = {
  kind: "tear-test",
  id: "tcp-counter",
  hosts: { app: counter },
  choices: () => [],
  act(w, action) {
    w.hosts.app.send(action);
  },
};

await serveTests([t1]);

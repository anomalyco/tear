/** A counter component with a planted bug, driven by a small in-process host. */
import { assert, choice, test } from "@tear/mbt";
import { serveChannel } from "@tear/host";
import { emptyLog, serveSystemOn, SystemHostDispatcher } from "@tear/host/system";

interface Snap {
  count: number;
}
interface Ref {
  count: number;
}

const uiHost = {
  kind: "tear-browser-host" as const,
  ring2Only: true,
  build: ["sh", "-c", "printf '<!doctype html><p>ok</p>' > \"$TEAR_OUT/index.html\""],
  serve() {
    let count = 0;
    let bug = false;
    const platform = {
      nodes: () => [{ name: "ui" }],
      async open(req: any) {
        count = 0;
        bug = req.bug === "skip-count";
      },
      async act() {
        if (!(bug && count === 1)) count += 1;
        return { kind: "done", result: count };
      },
      async deliver() {},
      async observe() {
        return { count };
      },
      async close() {},
      quiet() {
        return true;
      },
      drainDecisions: () => emptyLog(),
      drainOut: () => [],
      drainEvents: () => [],
      drainNodes: () => [],
    };
    const runtime = {
      install() {},
      begin() {},
      run: async (_node: string, fn: () => Promise<unknown>) => ({ kind: "settled", value: await fn() }),
      quiet: () => ({ idle: true, nextTimerNs: null }),
      drainDecisions: () => emptyLog(),
    };
    const dispatcher = new SystemHostDispatcher(platform as any, runtime as any);
    return serveChannel((lines, write) => serveSystemOn(dispatcher, lines, write));
  },
};

export default test<{ ui: "inc" }, Ref>({
  id: "component-counter",
  description: "a counter component with a planted bug",
  bug: "skip-count",
  maxSteps: 4,
  hosts: { ui: uiHost },
  state: (): Ref => ({ count: 0 }),
  choices: () => [choice({ ui: "inc" })],
  act(w, action) {
    w.hosts.ui.send(action.ui);
    w.state.count += 1;
  },
  check(w) {
    assert((w.snapshots.ui as Snap).count === w.state.count, "count-agrees", "the component's count is behind");
  },
});

export function mount(root: HTMLElement) {
  root.textContent = "counter";
}

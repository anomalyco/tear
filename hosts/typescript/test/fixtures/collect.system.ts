import { assert, choice, test, type Choice } from "@tear/mbt";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";

interface Go {
  /** The hook that collects `labels`. */
  at: "act" | "reply" | "check";
  labels: [tag: string, category?: string][];
  /** What `w.seed` must be, in every hook. */
  seed: string;
}

const app = js<{ n: number }, Go, { n: number }>({
  runtime: builtins(),
  start: () => ({ n: 0 }),
  act: (a) => ({ n: ++a.n }),
  observe: (a) => ({ n: a.n }),
});

function run(w: { readonly seed: bigint }, hook: Go["at"], go: Go | null): void {
  if (go === null) return;
  assert(w.seed === BigInt(go.seed), "seed", `${hook} read ${typeof w.seed} ${String(w.seed)}`);
  // Only check's world has collect in its type; the other hooks must refuse it.
  if (go.at === hook) for (const [tag, category] of go.labels) (w as unknown as { collect(tag: string, category?: string): void }).collect(tag, category);
}

export default test({
  id: "collect",
  maxSteps: 2,
  hosts: { app },
  state: (): { go: Go | null } => ({ go: null }),
  choices: (): Choice<{ app: Go }>[] => [choice({ app: { at: "check", labels: [["ran"]], seed: "1" } })],
  act(w, a) {
    w.state.go = a.app;
    run(w, "act", a.app);
    w.hosts.app.send(a.app);
  },
  reply: (w) => run(w, "reply", w.state.go),
  check(w) {
    if (w.step === 0) w.collect("boot");
    run(w, "check", w.state.go as Go | null);
  },
});

import { type CheckWorld, type ServicePart, test, type World } from "@tear/mbt";
import sse from "./sse.system.ts";

/** Each part the test's `act` was given, and the step it was given in. */
export const parts: ServicePart[] = [];
export const steps: number[] = [];
/** The headers of each response the app got. */
export const heads: unknown[] = [];

type Act = { app: "ask" } | { llm: { call: string; part: ServicePart } };

/** `sse.system.ts` with an `act` of its own, which passes on a copy of each part. */
export default test<Act>({
  id: "sse-parts",
  hosts: (sse as unknown as { hosts: any }).hosts,
  links: { app: ["llm"] },
  services: ["llm"],
  maxSteps: 4,
  choices: () => [],
  act(w: World, a: Act) {
    if ("app" in a) {
      w.hosts["app"]!.send(a.app);
      return;
    }
    parts.push(a.llm.part);
    steps.push(w.step);
    w.services["llm"]!.reply(a.llm.call, { ...a.llm.part });
  },
  check(w: CheckWorld) {
    for (const d of w.deliveries ?? []) {
      const p = d.payload as { kind: string; headers?: unknown };
      if (d.from === "llm" && p.kind === "response") heads.push(p.headers);
    }
  },
});

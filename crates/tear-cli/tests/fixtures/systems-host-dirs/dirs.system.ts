// Two js() hosts named by $A and $B (alpha and beta by default), each keeping its own name in a
// file in its dataDir: a host that reads the other's name shares its dataDir.
import { choice, expect, test } from "@tear/mbt";
import { who } from "./hosts/who.ts";

const A = process.env["A"] ?? "alpha";
const B = process.env["B"] ?? "beta";

export default test<Record<string, { kind: "touch" }>, null>({
  id: "own-data-dirs",
  maxSteps: 2,
  hosts: { [A]: who(A), [B]: who(B) },
  choices: () => [choice({ [A]: { kind: "touch" } }), choice({ [B]: { kind: "touch" } })],
  check(w) {
    const seen = w.snapshots as Record<string, string>;
    expect(seen[A], `${A} reads its own file`).toEqual(A);
    expect(seen[B], `${B} reads its own file`).toEqual(B);
  },
});

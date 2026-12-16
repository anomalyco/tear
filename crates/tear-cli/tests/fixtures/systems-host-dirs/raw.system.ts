// dirs.system.ts's two hosts declared without test(), as an @anomaly/tear older than the tear
// binary would describe them: tear itself must refuse hosts that would share a directory.
import { choice, expect } from "@tear/mbt";
import { who } from "./hosts/who.ts";

const A = process.env["A"] ?? "alpha";
const B = process.env["B"] ?? "beta";

export default Object.freeze({
  kind: "tear-test" as const,
  id: "own-data-dirs-raw",
  maxSteps: 2,
  hosts: { [A]: who(A), [B]: who(B) },
  choices: () => [choice({ [A]: { kind: "touch" } }), choice({ [B]: { kind: "touch" } })],
  check(w: { snapshots: Record<string, unknown> }) {
    expect(w.snapshots[A], `${A} reads its own file`).toEqual(A);
    expect(w.snapshots[B], `${B} reads its own file`).toEqual(B);
  },
});

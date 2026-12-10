/** `process.pid` is the node's own while a deterministic runtime is active, the real one after. */
import { afterEach, describe, expect, test } from "bun:test";
import { js } from "../../src/js/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { raw } from "../../src/system/index.ts";
import { drive, ok } from "./helpers.ts";

/** What tear derives a PID from: 32-bit FNV-1a of the name, into 10000..59999. */
function expectedPid(name: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < name.length; i++) {
    h ^= name.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return 10000 + (h % 50000);
}

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

function host(node: string) {
  const h = drive(
    js<null, { kind: string }>({
      runtime: builtins(),
      start: () => null,
      act: () => process.pid,
      observe: () => ({ pid: process.pid }),
    }),
    node,
  );
  open.push(h);
  return h;
}

describe("js(): a deterministic process.pid", () => {
  test("each node reads its own PID, the same in every trial, and the real one comes back after", async () => {
    const realPid = process.pid;
    expect(raw.pid).toBe(realPid);
    const seen: Record<string, number[]> = { alpha: [], beta: [] };
    for (let trial = 0; trial < 2; trial++) {
      for (const node of ["alpha", "beta"] as const) {
        const h = host(node);
        ok(await h.open());
        seen[node]!.push(ok(await h.act({ kind: "pid" })).result as number);
        await h.close();
        open = [];
        expect(process.pid).toBe(realPid);
      }
    }
    expect(seen["alpha"]).toEqual([expectedPid("alpha"), expectedPid("alpha")]);
    expect(seen["beta"]).toEqual([expectedPid("beta"), expectedPid("beta")]);
    expect(expectedPid("alpha")).not.toBe(expectedPid("beta"));
    expect(Object.getOwnPropertyDescriptor(process, "pid")).toMatchObject({ value: realPid });
  });
});

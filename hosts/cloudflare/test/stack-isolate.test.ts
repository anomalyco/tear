/**
 * A failure's stack doesn't name the isolate's module cache-buster (`?tear-isolate=<trial>…`):
 * it counts the host process's trials, so two trials failing the same way report the same stack
 * whatever ran before them on the host (`--jobs`, `--replay`, `--twice`).
 */
import { expect, test } from "bun:test";
import { effect } from "@tear/host/effect";
import { cloudflare } from "../src/index.ts";
import { Rig } from "./helpers.ts";

const THROWING = new URL("./fixtures/fidelity/throwing.toml", import.meta.url);

/** The stack of the first failed reply of one trial: the Worker's module throws as it loads. */
async function failedStack(rig: Rig): Promise<string | undefined> {
  try {
    await rig.open();
    rig.send("/");
    await rig.run();
  } catch {
    // open itself failed: its reply is recorded.
  }
  const failed = rig.replies.find((r) => !r.ok);
  await rig.close();
  expect(failed !== undefined && !failed.ok && failed.error.message).toBe("top-level boom");
  return failed !== undefined && !failed.ok ? failed.error.stack : undefined;
}

test("two trials on one host report byte-identical stacks, with no tear-isolate query", async () => {
  const host = cloudflare({ wrangler: THROWING, runtime: effect({ patchBuiltins: true }) });
  const first = await failedStack(new Rig(host));
  const second = await failedStack(new Rig(host));
  expect(first).toBeString();
  expect(first!.split("\n")[0]).toMatch(/^at load \(file:\/\/\/.*\/throwing\.ts:11:3\)$/);
  expect(first).toContain("at boom (");
  expect(first).not.toContain("tear-isolate");
  expect(second).toBe(first);
});

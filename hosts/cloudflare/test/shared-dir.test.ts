/**
 * A system trial's shared directory reaches a Cloudflare host: `env(ctx)` gets it as
 * `ctx.sharedDir` and an Effect Durable Object's `layer` as `tear.sharedDir`; opened without one,
 * as outside a system, both are the host's `dataDir`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { efx } from "./fixtures/efx.ts";
import { log } from "./fixtures/log.ts";
import { Rig, URLS, fixtureHost } from "./helpers.ts";

let rig: Rig | undefined;
afterEach(async () => {
  await rig?.close();
  rig = undefined;
  log.length = 0;
});

function host(seen: Record<string, string>) {
  return fixtureHost({
    pure: true,
    env: (ctx) => {
      seen["ctx"] = ctx.sharedDir;
      return { PAYMENTS_URL: URLS.payments };
    },
    durableObjects: {
      Efx: {
        ...efx,
        layer: (tear, state, env) => {
          seen["layers"] = tear.sharedDir;
          return efx.layer(tear, state, env);
        },
      },
    },
  });
}

describe("sharedDir on a Cloudflare host", () => {
  test("env(ctx) and an Effect Durable Object's layers get the trial's shared directory", async () => {
    const seen: Record<string, string> = {};
    rig = new Rig(host(seen));
    await rig.open(1n, undefined, false, "/tmp/opencode/trial/shared");
    rig.send("/efx/e/incr");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(seen).toEqual({ ctx: "/tmp/opencode/trial/shared", layers: "/tmp/opencode/trial/shared" });
  });

  test("opened without one, both are the host's dataDir", async () => {
    const seen: Record<string, string> = {};
    rig = new Rig(host(seen));
    await rig.open();
    rig.send("/efx/e/incr");
    await rig.run();
    expect(seen).toEqual({ ctx: rig.dataDir, layers: rig.dataDir });
  });
});

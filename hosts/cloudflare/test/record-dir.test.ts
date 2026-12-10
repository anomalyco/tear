/**
 * `tear test --record` reaches a Cloudflare host: `env(ctx)` gets the host's recording directory
 * as `ctx.recordDir` and an Effect Durable Object's `layer` as `tear.recordDir`; opened without
 * one (tear isn't recording), both are `undefined`.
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

function host(seen: Record<string, string | undefined>) {
  return fixtureHost({
    pure: true,
    env: (ctx) => {
      seen["ctx"] = ctx.recordDir;
      return { PAYMENTS_URL: URLS.payments };
    },
    durableObjects: {
      Efx: {
        ...efx,
        layer: (tear, state, env) => {
          seen["layers"] = tear.recordDir;
          return efx.layer(tear, state, env);
        },
      },
    },
  });
}

describe("recordDir on a Cloudflare host", () => {
  test("env(ctx) and an Effect Durable Object's layers get the host's recording directory", async () => {
    const seen: Record<string, string | undefined> = {};
    rig = new Rig(host(seen));
    await rig.open(1n, undefined, false, "/tmp/opencode/trial/shared", "/tmp/opencode/rec/worker");
    rig.send("/efx/e/incr");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    expect(seen).toEqual({ ctx: "/tmp/opencode/rec/worker", layers: "/tmp/opencode/rec/worker" });
  });

  test("opened without one, both are undefined", async () => {
    const seen: Record<string, string | undefined> = {};
    rig = new Rig(host(seen));
    await rig.open();
    rig.send("/efx/e/incr");
    await rig.run();
    expect(seen).toEqual({ ctx: undefined, layers: undefined });
  });
});

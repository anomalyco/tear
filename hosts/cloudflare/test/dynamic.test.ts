/** The host's dynamic node patterns, as Stage 1b's `SystemHost.dynamic` reads them (review B1). */
import { describe, expect, test } from "bun:test";
import { fixtureHost } from "./helpers.ts";

describe("B1: dynamic node patterns", () => {
  test("cloudflare() lists a do:<Class>/* pattern for every bound class, as SystemHost.dynamic", () => {
    const host = fixtureHost();
    expect(Array.isArray(host.dynamic)).toBe(true);
    expect(host.dynamic).toEqual(["do:Counter/*", "do:Probe/*", "do:Gated/*", "do:Echo/*", "do:Efx/*"]);
    // What Stage 1b's describeSystem does with it.
    expect([...(host.dynamic ?? [])]).toEqual(["do:Counter/*", "do:Probe/*", "do:Gated/*", "do:Echo/*", "do:Efx/*"]);
  });
});

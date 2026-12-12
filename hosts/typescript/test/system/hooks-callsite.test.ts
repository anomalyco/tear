import { describe, expect, test } from "bun:test";
import { callSite } from "../../src/system/hooks.ts";

const APP = "at SecureRandom.uuidV4Unsafe (/app/src/core/front/outbox/outbox.ts:123:27)";

function stack(...frames: string[]): string {
  return ["Error", ...frames].join("\n");
}

describe("callSite", () => {
  test("skips tear's own frames in the repo's src layout", () => {
    expect(
      callSite(
        stack(
          "at callSite (/repo/hosts/typescript/src/system/hooks.ts:461:17)",
          "at escapeOn (/repo/hosts/typescript/src/system/hooks.ts:487:42)",
          APP,
        ),
      ),
    ).toBe(APP);
  });

  test("skips tear's own frames in the published package's dist layout", () => {
    expect(
      callSite(
        stack(
          "at callSite (/app/node_modules/@anomaly/tear/dist/host/system/hooks.js:287:23)",
          "at escapeOn (/app/node_modules/@anomaly/tear/dist/host/system/hooks.js:310:15)",
          "at randomUUID (/app/node_modules/@anomaly/tear/dist/host/builtins/runtime.js:120:9)",
          "at setup (/app/node_modules/@anomaly/tear/dist/runners/bun/preload.js:44:5)",
          APP,
        ),
      ),
    ).toBe(APP);
  });

  test("still reports an app frame under its own dist directory", () => {
    const app = "at run (/app/dist/app.js:10:3)";
    expect(callSite(stack("at callSite (/app/node_modules/@anomaly/tear/dist/host/system/hooks.js:287:23)", app))).toBe(app);
  });
});

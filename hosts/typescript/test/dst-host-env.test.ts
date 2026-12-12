import { describe, expect, test } from "bun:test";
import { passthroughEnv } from "../src/dst/host-env.ts";

describe("passthroughEnv", () => {
  test("nothing passes when TEAR_PASSTHROUGH_ENV is unset or blank", () => {
    expect(passthroughEnv({ FOO: "bar" })).toEqual({});
    expect(passthroughEnv({ FOO: "bar", TEAR_PASSTHROUGH_ENV: " , " })).toEqual({});
  });

  test("only the named variables pass, with the parent's values", () => {
    expect(
      passthroughEnv({
        TEAR_PASSTHROUGH_ENV: "FOO, BAZ,MISSING",
        FOO: "bar",
        BAZ: "qux",
        OTHER: "no",
      }),
    ).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  test("BUN_OPTIONS is appended to tear's own value, not replaced", () => {
    expect(
      passthroughEnv(
        {
          TEAR_PASSTHROUGH_ENV: "BUN_OPTIONS",
          BUN_OPTIONS: "--preload=/tmp/tracer.js",
        },
        "--conditions=@custom/source",
      ),
    ).toEqual({ BUN_OPTIONS: "--conditions=@custom/source --preload=/tmp/tracer.js" });
  });

  test("BUN_OPTIONS is the parent's value when tear has none", () => {
    expect(
      passthroughEnv({
        TEAR_PASSTHROUGH_ENV: "BUN_OPTIONS",
        BUN_OPTIONS: "--preload=/tmp/tracer.js",
      }),
    ).toEqual({ BUN_OPTIONS: "--preload=/tmp/tracer.js" });
  });
});

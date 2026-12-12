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

  test("a named canonical variable replaces the value the child already has", () => {
    expect(
      passthroughEnv(
        { TEAR_PASSTHROUGH_ENV: "TZ", TZ: "Pacific/Auckland" },
        { TZ: "UTC" },
      ),
    ).toEqual({ TZ: "Pacific/Auckland" });
  });

  test("BUN_OPTIONS is appended to the child's own options, not replaced", () => {
    expect(
      passthroughEnv(
        {
          TEAR_PASSTHROUGH_ENV: "BUN_OPTIONS",
          BUN_OPTIONS: "--preload=/tmp/tracer.js",
        },
        { BUN_OPTIONS: "--conditions=@custom/source" },
      ),
    ).toEqual({ BUN_OPTIONS: "--conditions=@custom/source --preload=/tmp/tracer.js" });
  });

  test("BUN_OPTIONS is the parent's value when the child has none", () => {
    expect(
      passthroughEnv({
        TEAR_PASSTHROUGH_ENV: "BUN_OPTIONS",
        BUN_OPTIONS: "--preload=/tmp/tracer.js",
      }),
    ).toEqual({ BUN_OPTIONS: "--preload=/tmp/tracer.js" });
  });

  test("LD_PRELOAD keeps the native shim before the parent's tracer", () => {
    expect(
      passthroughEnv(
        { TEAR_PASSTHROUGH_ENV: "LD_PRELOAD", LD_PRELOAD: "/tmp/stamp.so" },
        { LD_PRELOAD: "/lib/libtear_det.so" },
      ),
    ).toEqual({ LD_PRELOAD: "/lib/libtear_det.so:/tmp/stamp.so" });
  });

  test("a preload the child already has is not given twice", () => {
    expect(
      passthroughEnv(
        {
          TEAR_PASSTHROUGH_ENV: "LD_PRELOAD",
          LD_PRELOAD: "/lib/libtear_det.so:/tmp/stamp.so",
        },
        { LD_PRELOAD: "/lib/libtear_det.so:/tmp/stamp.so" },
      ),
    ).toEqual({ LD_PRELOAD: "/lib/libtear_det.so:/tmp/stamp.so" });
  });
});

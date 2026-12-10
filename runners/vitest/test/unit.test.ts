import { describe, expect, test } from "vitest";
import { tearPool } from "../src/index.ts";

describe("stock unit project coexistence", () => {
  test("does not receive TEAR_SHM_PATH or libtear_det LD_PRELOAD and validates pool option bounds", () => {
    expect(process.env["TEAR_SHM_PATH"]).toBeUndefined();
    expect(process.env["LD_PRELOAD"] ?? "").not.toContain("tear_det");
    expect(2 + 2).toBe(4);
    expect(() => tearPool({ seed: -1 })).toThrow(RangeError);
    expect(() => tearPool({ seed: 1n << 64n })).toThrow(RangeError);
    expect(() => tearPool({ epochMs: 1.5 })).toThrow(RangeError);
    expect(() => tearPool({ epochMs: 18_446_744_073_710 })).toThrow(RangeError);
    expect(() => tearPool({ epochNs: -1n })).toThrow(RangeError);
    expect(() => tearPool({ epochNs: 1n << 64n })).toThrow(RangeError);
  });
});

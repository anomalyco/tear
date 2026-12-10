import { describe, expect, test } from "vitest";

describe("isolate: test dynamic import reset", () => {
  test("first test mutates dynamically imported singleton", async () => {
    const mod = await import("./isolate-test-singleton.ts");
    expect(mod.state.count).toBe(0);
    mod.state.count = 42;
    expect(mod.state.count).toBe(42);
  });

  test("second test sees freshly reset dynamic import singleton", async () => {
    const mod = await import("./isolate-test-singleton.ts");
    expect(mod.state.count).toBe(0);
  });
});

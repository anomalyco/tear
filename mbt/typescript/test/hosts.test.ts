import { describe, expect, test } from "bun:test";
import { isProcessHost, linkAllows, processHostEngine, processHostMaxTrials, processHostNodes } from "../src/index.ts";

describe("process host helpers", () => {
  test("a host is what serves itself or has a platform and a runtime", () => {
    expect(isProcessHost({ serve: async () => {} })).toBe(true);
    expect(isProcessHost({ platform: {}, runtime: {} })).toBe(true);
    expect(isProcessHost({ platform: {} })).toBe(false);
    expect(isProcessHost({ open: () => 0, act: () => 0 })).toBe(false);
    expect(isProcessHost(null)).toBe(false);
  });

  test("explicit nodes, a platform's nodes, or the host's name", () => {
    expect(processHostNodes("edge", { nodes: ["a", "b"], serve: async () => {} })).toEqual(["a", "b"]);
    expect(processHostNodes("tui", { serve: async () => {} })).toEqual(["tui"]);
    const platform = { nodes: () => [] as { name: string }[] };
    expect(processHostNodes("client", { platform: platform as never, runtime: {} as never })).toEqual(["client"]);
    expect(processHostNodes("edge", { platform: { nodes: () => [{ name: "worker" }] } as never, runtime: {} as never })).toEqual([
      "worker",
    ]);
    // A platform factory isn't called: the host's name.
    expect(processHostNodes("tui", { platform: () => ({}) as never, runtime: {} as never })).toEqual(["tui"]);
  });

  test("maxTrials is undefined, or a whole number >= 1", () => {
    expect(processHostMaxTrials("a", { serve: async () => {} })).toBeUndefined();
    expect(processHostMaxTrials("a", { serve: async () => {}, maxTrials: 2 })).toBe(2);
    for (const bad of [0, -1, 1.5, Number.NaN]) {
      expect(() => processHostMaxTrials("a", { serve: async () => {}, maxTrials: bad })).toThrow(
        `host "a": maxTrials must be a whole number >= 1, got ${String(bad)}`,
      );
    }
  });

  test("engine is bun by default, node when named, and nothing else", () => {
    expect(processHostEngine("a", { serve: async () => {} })).toBe("bun");
    expect(processHostEngine("a", { serve: async () => {}, engine: "node" })).toBe("node");
    expect(processHostEngine("a", { serve: async () => {}, engine: "bun" })).toBe("bun");
    expect(() => processHostEngine("a", { serve: async () => {}, engine: "deno" as never })).toThrow(
      'host "a": engine must be "bun" or "node", got "deno"',
    );
  });

  test("links allow patterns for nodes created on demand", () => {
    const links = { worker: ["do:Inventory/*"], "do:Inventory/*": ["payments"] };
    expect(linkAllows(links, "worker", "do:Inventory/concert-42")).toBe(true);
    expect(linkAllows(links, "do:Inventory/a", "payments")).toBe(true);
    expect(linkAllows(links, "worker", "payments")).toBe(false);
    expect(linkAllows({ "a|b": ["c"] }, "b", "c")).toBe(true);
  });
});

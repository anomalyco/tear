/** The page's randomness comes from (trial seed, node): the same for the same pair, apart otherwise. */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const PAGE = `<!doctype html><script>
window.draws = {
  random: [Math.random(), Math.random(), Math.random()],
  bytes: Array.from(crypto.getRandomValues(new Uint8Array(8))),
  words: Array.from(crypto.getRandomValues(new Uint32Array(2))),
  uuid: crypto.randomUUID(),
};
</script>`;

interface Draws {
  random: number[];
  bytes: number[];
  words: number[];
  uuid: string;
}

const host = browser<void, null, Draws>({ html: PAGE, observe: (page) => page.evaluate(() => (globalThis as unknown as { draws: Draws }).draws) });

async function draws(seed: bigint, node = "web"): Promise<Draws> {
  const h = harness(host);
  await h.open({ seed, node });
  const d = await h.observe<Draws>();
  await h.close();
  return d;
}

describe("seeded randomness", () => {
  test("Math.random, crypto.getRandomValues and crypto.randomUUID repeat for one seed and node", async () => {
    const a = await draws(7n);
    const b = await draws(7n);
    expect(a).toEqual(b);
    for (const r of a.random) expect(r >= 0 && r < 1).toBe(true);
    expect(new Set(a.random).size).toBe(3);
    expect(a.uuid).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  test("another seed, or another node, draws other values", async () => {
    const a = await draws(7n);
    const b = await draws(8n);
    const c = await draws(7n, "admin");
    expect(b.random).not.toEqual(a.random);
    expect(b.uuid).not.toBe(a.uuid);
    expect(c.random).not.toEqual(a.random);
    expect(c.bytes).not.toEqual(a.bytes);
  });
});

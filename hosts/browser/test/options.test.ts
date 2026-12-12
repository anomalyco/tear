/** Options: observe must only observe, failOnPageError, and maxTrials. */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const PAGE = "<!doctype html><script>window.boom = () => { throw new Error('page boom'); };</script>";

describe("options", () => {
  test("an observe that runs app code fails as settle-did-work", async () => {
    const host = browser({ html: PAGE, observe: (page) => page.evaluate(() => void setTimeout(() => {}, 10)) });
    const h = harness(host);
    await h.open();
    await expect(h.observe()).rejects.toThrow("settle-did-work");
    await h.close();
  });

  test("an uncaught page error fails the request as a defect, unless failOnPageError is false", async () => {
    for (const failOnPageError of [true, false]) {
      const host = browser<void, null>({
        html: PAGE,
        failOnPageError,
        act: (page) => page.evaluate(() => void setTimeout(() => (globalThis as unknown as { boom(): void }).boom(), 0)),
      });
      const h = harness(host);
      await h.open();
      const r = await h.act(null);
      if (failOnPageError) {
        expect(r.ok).toBe(false);
        if (!r.ok) expect([r.error.kind, r.error.message.includes("page boom")]).toEqual(["defect", true]);
      } else {
        expect(r.ok).toBe(true);
      }
      await h.close();
    }
  });

  test("deviceScaleFactor sets the page devicePixelRatio, default 1", async () => {
    for (const [option, expected] of [[undefined, 1], [1.5, 1.5], [3, 3]] as const) {
      const host = browser<number, null>({
        html: PAGE,
        ...(option === undefined ? {} : { deviceScaleFactor: option }),
        act: (page) => page.evaluate(() => (globalThis as unknown as { devicePixelRatio: number }).devicePixelRatio),
      });
      const h = harness(host);
      await h.open();
      const r = ok(await h.act(null));
      expect(r.result).toBe(expected);
      await h.close();
    }
  });

  test("deviceScaleFactor must be a positive number", () => {
    expect(() => browser({ html: PAGE, deviceScaleFactor: 0 })).toThrow("positive number");
    expect(() => browser({ html: PAGE, deviceScaleFactor: -1.5 })).toThrow("positive number");
    expect(() => browser({ html: PAGE, deviceScaleFactor: Number.NaN })).toThrow("positive number");
    expect(() => browser({ html: PAGE, deviceScaleFactor: Number.POSITIVE_INFINITY })).toThrow("positive number");
  });

  test("maxTrials is checked and passed to tear", () => {
    expect(browser({ html: PAGE, maxTrials: 3 }).maxTrials).toBe(3);
    expect(browser({ html: PAGE }).maxTrials).toBeUndefined();
    expect(() => browser({ html: PAGE, maxTrials: 0 })).toThrow("whole number >= 1");
    expect(() => browser({ html: PAGE, maxTrials: 1.5 })).toThrow("whole number >= 1");
  });
});

/** Options: observe must only observe, failOnPageError, and maxTrials. */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { harness } from "./helpers.ts";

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

  test("crossOriginIsolated boots the page cross-origin isolated, with SharedArrayBuffer", async () => {
    for (const crossOriginIsolated of [true, false]) {
      const host = browser<void, null, unknown[]>({
        html: PAGE,
        crossOriginIsolated,
        observe: (page) =>
          page.evaluate(() => [(globalThis as { crossOriginIsolated?: boolean }).crossOriginIsolated, typeof SharedArrayBuffer]),
      });
      const h = harness(host);
      await h.open();
      expect(await h.observe<unknown[]>()).toEqual(
        crossOriginIsolated ? [true, "function"] : [false, "undefined"],
      );
      await h.close();
    }
  });

  test("a caller-set Content-Type header wins over the inferred MIME type", async () => {
    for (const headers of [{ "CoNtEnT-TyPe": "text/html; charset=windows-1252" }, undefined]) {
      const host = browser<void, null, string>({
        html: PAGE,
        headers,
        observe: (page) => page.evaluate(() => (globalThis as unknown as { document: { characterSet: string } }).document.characterSet),
      });
      const h = harness(host);
      await h.open();
      expect(await h.observe<string>()).toBe(headers === undefined ? "UTF-8" : "windows-1252");
      await h.close();
    }
  });

  test("maxTrials is checked and passed to tear", () => {
    expect(browser({ html: PAGE, maxTrials: 3 }).maxTrials).toBe(3);
    expect(browser({ html: PAGE }).maxTrials).toBeUndefined();
    expect(() => browser({ html: PAGE, maxTrials: 0 })).toThrow("whole number >= 1");
    expect(() => browser({ html: PAGE, maxTrials: 1.5 })).toThrow("whole number >= 1");
  });
});

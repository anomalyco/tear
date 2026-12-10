/** S3-08: a response's repeated headers reach the page as the browser's Headers combine them. */
import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { harness } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const APP = `window.log = []; window.S = "http://server.tear.test";`;

const host = browser<void, string, unknown[]>({
  files: { "index.html": '<!doctype html><script src="/app.js"></script>', "app.js": APP },
  act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: unknown[] }).log),
});

const headers = { "content-type": "text/plain", "set-cookie": ["session=abc; Path=/", "theme=dark; Path=/"], "x-many": ["a", "b"] };

describe("repeated headers", () => {
  test("fetch and XMLHttpRequest read a repeated header combined; Set-Cookie stays hidden, as in a browser", async () => {
    const h = harness(host);
    await h.open();
    await h.act("fetch(S + '/a').then((r) => log.push(['fetch', r.headers.get('x-many'), r.headers.get('set-cookie'), r.headers.get('content-type')]));");
    await h.deliver({ conn: "web/0", kind: "response", status: 200, headers, body: { text: "ok" } });
    await h.act("const x = new XMLHttpRequest(); x.open('GET', S + '/b'); x.onload = () => log.push(['xhr', x.getResponseHeader('x-many'), x.getResponseHeader('set-cookie')]); x.send();");
    await h.deliver({ conn: "web/1", kind: "response", status: 200, headers, body: { text: "ok" } });
    expect(await h.observe<unknown[]>()).toEqual([
      ["fetch", "a, b", null, "text/plain"],
      ["xhr", "a, b", null],
    ]);
    await h.close();
  });
});

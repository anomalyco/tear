/**
 * The web node: the plain page in `app/web/` running in headless Chromium, its clock, randomness,
 * `fetch` and `EventSource` tear's. A say types into the page and clicks Send.
 */
import { browser } from "@anomaly/tear-browser";

/** Typing a message into the page and sending it. */
export interface WebAction {
  kind: "say";
  text: string;
}

/** What the page shows at quiet: its connection, messages and posts waiting for a reply. */
export interface WebSnapshot {
  connected: boolean;
  messages: string[];
  pending: number;
}

export const webHost = browser<void, WebAction, WebSnapshot>({
  dir: new URL("../app/web/", import.meta.url),
  url: (ctx) => `/?server=${encodeURIComponent(ctx.urls["server"]!)}${ctx.bug === null ? "" : `&bug=${ctx.bug}`}`,
  viewport: { width: 640, height: 480 },
  act: async (page, a) => {
    await page.fill("#text", a.text);
    await page.click("#send");
    return { sent: true };
  },
  observe: (page) =>
    page.evaluate(() => {
      const doc = (globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<{ className: string; childNodes: ArrayLike<{ textContent: string | null }> }>; getElementById(id: string): { dataset: Record<string, string> } } }).document;
      const rows = Array.from(doc.querySelectorAll("#log li"));
      return {
        connected: doc.getElementById("status").dataset["connected"] === "true",
        messages: rows.filter((r) => r.className !== "pending").map((r) => r.childNodes[1]?.textContent ?? ""),
        pending: rows.filter((r) => r.className === "pending").length,
      };
    }),
});

export default webHost;

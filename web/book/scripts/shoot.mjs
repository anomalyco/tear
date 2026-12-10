// Screenshots of the book for design review.
// usage: node scripts/shoot.mjs [path...]   (URL and OUT env vars override the defaults)
import playwright from "playwright";
import { mkdirSync } from "node:fs";

const BASE = process.env.URL || "http://localhost:5180/tear-docs/";
const OUT = process.env.OUT || "/tmp/opencode/book-shots";
const CHROME = process.env.CHROME || "/root/.cache/ms-playwright/chromium-1223/chrome-linux64/chrome";
const FULL = process.env.FULL === "1";
mkdirSync(OUT, { recursive: true });

const pages = process.argv.slice(2).length ? process.argv.slice(2) : [""];
const VIEWS = { desktop: { width: 1440, height: 900 }, mobile: { width: 390, height: 844 } };
const browser = await playwright.chromium.launch({ executablePath: CHROME });

for (const path of pages) {
  for (const [view, viewport] of Object.entries(VIEWS)) {
    for (const theme of ["dark", "light"]) {
      const ctx = await browser.newContext({ viewport, deviceScaleFactor: view === "mobile" ? 2 : 1, colorScheme: theme });
      await ctx.addInitScript((t) => localStorage.setItem("starlight-theme", t), theme);
      const page = await ctx.newPage();
      page.on("pageerror", (e) => console.log("pageerror", path, e.message));
      await page.goto(BASE + path, { waitUntil: "networkidle" });
      await page.evaluate(() => document.fonts.ready);
      const name = (path.replace(/\/$/, "").replace(/\//g, "-") || "home") + "-" + view + "-" + theme;
      await page.screenshot({ path: OUT + "/" + name + ".png", fullPage: FULL });
      console.log("shot", name);
      await ctx.close();
    }
  }
}
await browser.close();

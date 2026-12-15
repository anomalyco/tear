import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { launchErrorWithInstallHint } from "../src/chromium.ts";

const require = createRequire(import.meta.url);
const pkgPath = require.resolve("playwright-core/package.json");
const cliPath = join(dirname(pkgPath), "cli.js");
const browsers = JSON.parse(readFileSync(join(dirname(pkgPath), "browsers.json"), "utf8")) as {
  browsers: { name: string; revision: string }[];
};
const revision = browsers.browsers.find((b) => b.name === "chromium-headless-shell")!.revision;

describe("missing Chromium launch error", () => {
  test("names tear-browser's own playwright-core cli and browsers.json revision", () => {
    const expected = `/browsers/chromium_headless_shell-${revision}/chrome-headless-shell-linux64/chrome-headless-shell`;
    const original = new Error(
      `browserType.launch: Executable doesn't exist at ${expected}\n╔════════════════════════════════════════════════════════════╗\n║ Looks like Playwright was just installed or updated.       ║\n║ Please run the following command to download new browsers: ║\n║     npx playwright install                                 ║\n╚════════════════════════════════════════════════════════════╝`,
    );
    const rewritten = launchErrorWithInstallHint(original);
    expect(rewritten).toBeInstanceOf(Error);
    const err = rewritten as Error & { cause?: unknown };
    expect(isAbsolute(cliPath)).toBe(true);
    expect(err.message).toContain(cliPath);
    expect(err.message).toContain(`node "${cliPath}" install chromium-headless-shell`);
    expect(err.message).toContain(`chromium_headless_shell-${revision}`);
    expect(err.message).toContain(expected);
    expect(err.message).not.toContain("npx playwright install");
    expect(err.cause).toBe(original);
  });

  test("leaves non-missing-executable errors unchanged", () => {
    const original = new Error("browserType.launch: Target page, context or browser has been closed");
    expect(launchErrorWithInstallHint(original)).toBe(original);
    expect(launchErrorWithInstallHint("boom")).toBe("boom");
  });
});

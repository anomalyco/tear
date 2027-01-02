import { describe, expect, test } from "bun:test";
import { isAppModule } from "../../src/system/app-modules.ts";

describe("isAppModule", () => {
  const POSIX_HOST = "/repo/hosts/typescript/src";
  const WIN_HOST = "D:\\Proj\\tear\\hosts\\typescript\\src";

  test("keeps node_modules across POSIX, Windows backslash, mixed separators, and Windows casing", () => {
    expect(isAppModule("/app/node_modules/counter/index.js", POSIX_HOST, false)).toBe(false);
    expect(isAppModule("C:\\work\\app\\node_modules\\counter\\index.js", WIN_HOST, true)).toBe(false);
    expect(isAppModule("C:\\work\\app/node_modules\\counter/index.js", WIN_HOST, true)).toBe(false);
    expect(isAppModule("C:\\work\\app\\NODE_MODULES\\counter\\index.js", WIN_HOST, true)).toBe(false);
    expect(isAppModule("node_modules\\counter\\index.js", WIN_HOST, true)).toBe(false);
  });

  test("resets ordinary app files whose names contain node_modules as a substring", () => {
    expect(isAppModule("C:\\work\\app\\my_node_modules_helper.ts", WIN_HOST, true)).toBe(true);
    expect(isAppModule("C:\\work\\app\\node_modules_extra\\index.ts", WIN_HOST, true)).toBe(true);
    expect(isAppModule("/app/my_node_modules/helper.ts", POSIX_HOST, false)).toBe(true);
    expect(isAppModule("C:\\work\\app\\worker.ts?next=/node_modules/counter/index.js", WIN_HOST, true)).toBe(true);
  });

  test("keeps tear's own host sources without matching sibling directories", () => {
    expect(isAppModule("/repo/hosts/typescript/src/system/hooks.ts", POSIX_HOST, false)).toBe(false);
    expect(isAppModule("/repo/hosts/typescript/src2/app.ts", POSIX_HOST, false)).toBe(true);
    expect(isAppModule("/repo/hosts/typescript/SRC/app.ts", POSIX_HOST, false)).toBe(true);

    expect(isAppModule("D:\\Proj\\tear\\hosts\\typescript\\src\\system\\hooks.ts", WIN_HOST, true)).toBe(false);
    expect(isAppModule("d:/proj/TEAR/hosts/typescript/src/js/platform.ts", WIN_HOST, true)).toBe(false);
    expect(isAppModule("D:\\Proj\\tear\\hosts\\typescript\\src2\\app.ts", WIN_HOST, true)).toBe(true);
    expect(isAppModule("D:\\Proj\\tear\\hosts\\typescript\\src-extra\\app.ts", WIN_HOST, true)).toBe(true);
  });

  test("keeps native .node addons (case-insensitive on Windows) and resets app files", () => {
    expect(isAppModule("/app/native/addon.node", POSIX_HOST, false)).toBe(false);
    expect(isAppModule("/app/native/addon.node#frag", POSIX_HOST, false)).toBe(false);
    expect(isAppModule("C:\\work\\app\\native\\addon.node", WIN_HOST, true)).toBe(false);
    expect(isAppModule("C:\\work\\app\\native\\addon.node#frag", WIN_HOST, true)).toBe(false);
    expect(isAppModule("C:\\work\\app\\native\\addon.NODE", WIN_HOST, true)).toBe(false);
    expect(isAppModule("C:\\work\\app\\native\\addon.NODE?v=1", WIN_HOST, true)).toBe(false);
    expect(isAppModule("C:\\work\\app\\native\\addon.NODE?v=1#frag", WIN_HOST, true)).toBe(false);

    expect(isAppModule("C:\\work\\app\\count.ts", WIN_HOST, true)).toBe(true);
    expect(isAppModule("C:\\work\\app\\worker.ts?tear-isolate=1.worker.0", WIN_HOST, true)).toBe(true);
  });

  test("handles Windows extended-length paths (\\\\?\\ and \\\\?\\UNC\\) without truncating at ?", () => {
    const UNC_HOST = "\\\\server\\share\\hosts\\typescript\\src";

    expect(isAppModule("\\\\?\\C:\\work\\app\\node_modules\\counter\\index.js", WIN_HOST, true)).toBe(false);
    expect(isAppModule("\\\\?\\UNC\\server\\share\\app\\node_modules\\counter\\index.js", UNC_HOST, true)).toBe(false);
    expect(isAppModule("\\\\?\\D:\\Proj\\tear\\hosts\\typescript\\src\\system\\hooks.ts", WIN_HOST, true)).toBe(false);
    expect(isAppModule("\\\\?\\UNC\\server\\share\\hosts\\typescript\\src\\system\\hooks.ts", UNC_HOST, true)).toBe(false);

    expect(isAppModule("\\\\?\\C:\\work\\app\\app.ts", WIN_HOST, true)).toBe(true);
    expect(isAppModule("\\\\?\\UNC\\server\\share\\app\\app.ts", UNC_HOST, true)).toBe(true);
  });
});

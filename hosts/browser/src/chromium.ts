/**
 * The one headless Chromium (`chrome-headless-shell`) a host process runs: launched on the first
 * trial with Ring-2 determinism flags, shared by every trial after it (each in a fresh, isolated
 * `BrowserContext` whose per-trial RNG seed lives in `shim.js`), and closed when the host stops
 * serving, on `SIGINT` and `SIGTERM`, and as the process exits. Playwright connects over
 * `--remote-debugging-pipe` (fds 3/4): no TCP port is bound, so it works cleanly inside Linux
 * `CLONE_NEWNET`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Browser } from "playwright-core";

const KEY = Symbol.for("@tear/browser/chromium");
const CANONICAL_V8_SEED = 1337;

interface Shared {
  launching: Promise<Browser> | null;
  browser: Browser | null;
  launches: number;
  hooked: boolean;
}

/** One per process, even if this module is loaded twice. */
function shared(): Shared {
  const holder = globalThis as unknown as Record<symbol, Shared | undefined>;
  const existing = holder[KEY];
  if (existing !== undefined) return existing;
  const fresh: Shared = { launching: null, browser: null, launches: 0, hooked: false };
  Object.defineProperty(globalThis, KEY, { value: fresh, enumerable: false });
  return fresh;
}

/** Whether CDP `HeadlessExperimental.beginFrame` / `--enable-begin-frame-control` is supported on this OS. */
export function beginFrameControlEnabled(): boolean {
  return process.platform !== "darwin";
}

/** Chromium reads only the last `--disable-features`, so tear's has to repeat Playwright's. */
const PLAYWRIGHT_DISABLED_FEATURES = [
  "AvoidUnnecessaryBeforeUnloadCheckSync", "DestroyProfileOnBrowserClose", "HttpsUpgrades",
  "HttpsFirstBalancedModeAutoEnable", "LensOverlay", "MediaRouter", "PaintHolding",
  "SuppressFullscreenFromUnfocusedView", "ThirdPartyStoragePartitioning", "AvoidCorsURLLoaderRestartOnRedirect",
  "TcpPortRandomizationWin", "OptimizationHints", "NetworkTimeServiceQuerying", "AimEnabled", "PreconnectToSearch",
  "msForceBrowserSignIn", "msEdgeUpdateLaunchServicesPreferredVersion",
];

/**
 * Ring-2 launch arguments for stock `chrome-headless-shell`: deterministic compositor, single
 * raster thread, SwiftShader software WebGL, unhinted/non-LCD sRGB text, canonical V8
 * `--predictable --predictable-gc-schedule --random-seed=1337 --hash-seed=1337` (so warm Trial k
 * and cold `--replay` of Trial k see the exact same V8 heap/hash/GC physics while per-trial RNG
 * streams are seeded per context in `shim.js`), and `--enable-begin-frame-control` on Linux &
 * Windows (omitted on macOS where Chromium rejects `enableBeginFrameControl` with `-32000`).
 */
export function chromiumArgs(): string[] {
  const args = [
    "--deterministic-mode",
    "--disable-threaded-animation",
    "--num-raster-threads=1",
    "--disable-accelerated-2d-canvas",
    "--use-gl=angle",
    "--use-angle=swiftshader",
    "--enable-unsafe-swiftshader",
    "--font-render-hinting=none",
    "--disable-font-subpixel-positioning",
    "--disable-lcd-text",
    "--force-color-profile=srgb",
    "--force-device-scale-factor=1",
    "--hide-scrollbars",
    "--mute-audio",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    `--js-flags=--predictable --predictable-gc-schedule --random-seed=${CANONICAL_V8_SEED} --hash-seed=${CANONICAL_V8_SEED}`,
  ];
  if (beginFrameControlEnabled()) {
    args.push("--enable-begin-frame-control", "--run-all-compositor-stages-before-draw");
    // During a scroll Chromium would hold a frame until the page's clock, which is paused, passes the frame's time.
    args.push(`--disable-features=${[...PLAYWRIGHT_DISABLED_FEATURES, "WaitForLateScrollEvents"].join(",")}`);
  }
  // macOS bounces a page that is scrolled past its edge. Chromium animates that on the clock that tear pauses, so it never
  // ends, and blocks frames and input. Only this macOS setting turns it off. Its value is an argument of its own: an empty
  // one means no, and is the only one that Playwright lets through without a "-", which macOS wouldn't read.
  if (process.platform === "darwin") args.push("-NSScrollViewRubberbanding", "");
  return args;
}

/** Hermetic Linux fontconfig file (UID-scoped in tmpdir, written atomically). */
function linuxFontconfigFile(): string | undefined {
  if (process.platform !== "linux") return undefined;
  if (process.env["FONTCONFIG_FILE"]) return process.env["FONTCONFIG_FILE"];
  const fontDirs = ["/usr/share/fonts/Adwaita", "/usr/share/fonts/truetype/dejavu", "/usr/share/fonts"].filter((d) => existsSync(d));
  if (fontDirs.length === 0) return undefined;
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  const base = join(tmpdir(), `tear-fontconfig-${uid}`);
  const cacheDir = join(base, "fc-cache");
  const confPath = join(base, "fonts.conf");
  try {
    mkdirSync(cacheDir, { recursive: true });
    if (!existsSync(confPath)) {
      const dirsXml = fontDirs.map((d) => `  <dir>${d}</dir>`).join("\n");
      const xml = [
        '<?xml version="1.0"?>',
        '<!DOCTYPE fontconfig SYSTEM "urn:fontconfig:fonts.dtd">',
        "<fontconfig>",
        dirsXml,
        `  <cachedir>${cacheDir}</cachedir>`,
        '  <match target="font">',
        '    <edit name="antialias" mode="assign"><bool>true</bool></edit>',
        '    <edit name="hinting" mode="assign"><bool>false</bool></edit>',
        '    <edit name="hintstyle" mode="assign"><const>hintnone</const></edit>',
        '    <edit name="rgba" mode="assign"><const>none</const></edit>',
        '    <edit name="lcdfilter" mode="assign"><const>lcdnone</const></edit>',
        "  </match>",
        "</fontconfig>",
        "",
      ].join("\n");
      const tmpPath = `${confPath}.${process.pid}.tmp`;
      writeFileSync(tmpPath, xml, "utf8");
      renameSync(tmpPath, confPath);
    }
    return confPath;
  } catch {
    return undefined;
  }
}

function launchEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  // Defense-in-depth: never inject Ring-1 libtear_det into Chromium (breaks Chromium sandbox).
  delete env["LD_PRELOAD"];
  delete env["DYLD_INSERT_LIBRARIES"];
  delete env["LD_AUDIT"];
  delete env["TEAR_SHM_PATH"];
  delete env["TEAR_DET_LIB"];
  env["TEAR_NO_CHILD_PRELOAD"] = "1";
  env["TZ"] = "UTC";
  env["LC_ALL"] = "C";
  env["LANG"] = "en_US.UTF-8";
  const fc = linuxFontconfigFile();
  if (fc !== undefined) env["FONTCONFIG_FILE"] = fc;
  return env;
}

interface PlaywrightCoreInfo {
  readonly cliPath: string;
  readonly version?: string;
  readonly revision?: string;
}

/** The playwright-core package that this copy of @anomaly/tear-browser resolves (it can be nested under it). */
function resolvedPlaywrightCore(): PlaywrightCoreInfo | undefined {
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve("playwright-core/package.json");
    const dir = dirname(pkgPath);
    let version: string | undefined;
    let revision: string | undefined;
    try {
      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { readonly version?: unknown };
      if (typeof pkg.version === "string") version = pkg.version;
    } catch {
      // The version is only extra context; the cli path and revision still help.
    }
    try {
      const browsers = JSON.parse(readFileSync(join(dir, "browsers.json"), "utf8")) as {
        readonly browsers?: readonly { readonly name?: unknown; readonly revision?: unknown }[];
      };
      const shell = browsers.browsers?.find((b) => b.name === "chromium-headless-shell");
      if (typeof shell?.revision === "string") revision = shell.revision;
      else if (typeof shell?.revision === "number") revision = String(shell.revision);
    } catch {
      // Without browsers.json the original error still names the expected executable path.
    }
    return {
      cliPath: join(dir, "cli.js"),
      ...(version === undefined ? {} : { version }),
      ...(revision === undefined ? {} : { revision }),
    };
  } catch {
    return undefined;
  }
}

/**
 * Playwright's missing-executable error tells users to run `npx playwright install`, which installs
 * the project's hoisted Playwright revision instead of the one @anomaly/tear-browser pins. Replace
 * its banner with the exact command for tear-browser's own playwright-core, keeping the original
 * error as the cause. Any other error is returned unchanged.
 */
export function launchErrorWithInstallHint(err: unknown): unknown {
  if (!(err instanceof Error)) return err;
  const match = /Executable doesn't exist at ([^\r\n]+)/.exec(err.message);
  if (match === null) return err;
  const expected = match[1]!.trim();
  const firstLine = err.message.split(/\r?\n/, 1)[0] ?? `Executable doesn't exist at ${expected}`;
  const core = resolvedPlaywrightCore();
  const lines = [firstLine];
  if (core?.revision !== undefined) {
    const version = core.version === undefined ? "" : ` (${core.version})`;
    lines.push(
      `@anomaly/tear-browser's playwright-core${version} expects chromium-headless-shell revision ${core.revision} (browsers.json: chromium_headless_shell-${core.revision}). Expected executable: ${expected}`,
    );
  } else {
    lines.push(`Expected executable: ${expected}`);
  }
  if (core === undefined) {
    lines.push(
      `Install it with the cli.js of the playwright-core resolved from @anomaly/tear-browser:`,
      `    node "<path to playwright-core>/cli.js" install chromium-headless-shell`,
    );
  } else {
    lines.push(
      `Install it with the playwright-core that @anomaly/tear-browser uses:`,
      `    node "${core.cliPath}" install chromium-headless-shell`,
    );
  }
  return new Error(lines.join("\n"), { cause: err });
}

/** The process's Chromium, launched if it isn't running (reused across trials, each in a fresh BrowserContext). */
export async function sharedBrowser(): Promise<Browser> {
  const s = shared();
  if (s.launching !== null) await s.launching.catch(() => undefined);
  if (s.browser !== null && s.browser.isConnected()) {
    return s.browser;
  }
  hookExit(s);
  s.launching = (async () => {
    const { chromium } = await import("playwright-core");
    // Playwright launches chrome-headless-shell over --remote-debugging-pipe (fds 3/4) by default.
    let browser: Browser;
    try {
      browser = await chromium.launch({
        headless: true,
        args: chromiumArgs(),
        env: launchEnv(),
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
      });
    } catch (err) {
      throw launchErrorWithInstallHint(err);
    }
    s.launches += 1;
    s.browser = browser;
    browser.on("disconnected", () => {
      if (s.browser === browser) s.browser = null;
    });
    return browser;
  })();
  try {
    return await s.launching;
  } finally {
    s.launching = null;
  }
}

/** How many times this process launched Chromium (1 for a host that never lost it). */
export function browserLaunches(): number {
  return shared().launches;
}

/** Whether this process has a Chromium running. */
export function browserRunning(): boolean {
  const b = shared().browser;
  return b !== null && b.isConnected();
}

/** Closes the process's Chromium, if one runs; the next trial launches a fresh one. */
export async function closeSharedBrowser(): Promise<void> {
  const s = shared();
  const pending = s.launching;
  if (pending !== null) await pending.catch(() => undefined);
  const b = s.browser;
  s.browser = null;
  if (b !== null) await b.close().catch(() => undefined);
}

function hookExit(s: Shared): void {
  if (s.hooked) return;
  s.hooked = true;
  for (const [signal, code] of [
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const) {
    const listener = () => {
      void closeSharedBrowser().finally(() => process.exit(code));
    };
    (listener as unknown as Record<symbol, true>)[Symbol.for("@tear/host/listener")] = true;
    process.once(signal, listener);
  }
  // On a plain `process.exit`, Playwright's own exit hook kills the browser it launched, synchronously.
}

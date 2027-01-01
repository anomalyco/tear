/**
 * The `browser()` platform adapter: one node whose app runs in a page of the host process's one
 * headless Chromium (`chrome-headless-shell`). Ambient clocks, timers, rAF, animations and V8
 * GC/hashing are driven natively by Ring-2 CDP `Emulation.setVirtualTimePolicy`,
 * `HeadlessExperimental.beginFrame`, and V8 `--predictable --random-seed=1337`. The app's own
 * files are served at `http://<node>.tear.localhost/` (native W3C Secure Context over plain HTTP),
 * and its `fetch`, `XMLHttpRequest`, `EventSource` and `WebSocket` to peers become messages
 * through tear's switch.
 */
import { readFileSync } from "node:fs";
import type { CDPSession, Frame, BrowserContext as PwContext, Page, Route } from "playwright-core";
import { createFrameSeriesRecorder, type FrameSeriesRecorder } from "@tear/host/record";
import {
  type ActOutcome,
  type Message,
  type NodeInfo,
  type PlatformAdapter,
  type Ran,
  type RuntimeAdapter,
  type RuntimeQuiet,
  type Schedule,
  type ScheduleLog,
  SystemFailure,
  type SystemEvent,
  type SystemOpenRequest,
  type VirtualClock,
  type WireMessage,
  emptyLog,
  thrownMessage,
} from "@tear/host/system";
import { beginFrameControlEnabled, sharedBrowser } from "./chromium.ts";
import { StaticSite } from "./static.ts";

/** What a host's hooks get about the node and the trial. */
export interface BrowserContext {
  readonly node: string;
  /** The app's own origin, `http://<node>.tear.localhost/`, where its files are served. */
  readonly appUrl: string;
  /** Every peer's and fake service's base URL, by name (`{ server: "http://server.tear.test" }`). */
  readonly urls: Readonly<Record<string, string>>;
  readonly dataDir: string;
  /** The directory every host of the system trial shares (see `js()`'s `sharedDir`). */
  readonly sharedDir: string;
  /** Where this host's recording goes under `tear test --record <DIR>`; `undefined` otherwise. */
  readonly recordDir?: string;
  /** The planted bug this trial runs with, if any. */
  readonly bug: string | null;
  readonly seed: bigint;
  readonly restart: boolean;
  /** tear's clock `T`, in Unix-epoch nanoseconds. */
  nowNs(): bigint;
  /** Records a history event on the node, stamped with tear's clock. */
  emit(name: string, data?: unknown): void;
  /** Takes a screenshot into the recording now (when tear is recording and `record` isn't off). */
  frame(label?: string): Promise<void>;
}

export interface BrowserOptions<App = void, Action = unknown, Snap = unknown> {
  /** Inline HTML document served at `http://<node>.tear.localhost/`. */
  readonly html?: string;
  /** A static directory on disk served at `http://<node>.tear.localhost/`. */
  readonly dir?: string | URL;
  /** An in-memory file map (`{ "index.html": "...", "app.js": "..." }`) served at `http://<node>.tear.localhost/`. */
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  /** Serve index.html for unknown paths without an extension under `http://<node>.tear.localhost/` (default false). */
  readonly spa?: boolean;
  /**
   * Serve the app cross-origin isolated (default false): every response from the app's own origin
   * carries `Cross-Origin-Opener-Policy: same-origin` and
   * `Cross-Origin-Embedder-Policy: require-corp`, so `crossOriginIsolated` is true and
   * `SharedArrayBuffer` exists. Opt-in because isolation changes how apps feature-detect.
   */
  readonly crossOriginIsolated?: boolean;
  /**
   * How `navigator.serviceWorker.register` is refused (default `"block"`). A real service worker
   * runs on its own OS thread, off tear's clock, so it is never run: `"block"` records the call as
   * an `unhooked-traffic` escape and fails the trial even when the page catches the rejection.
   * `"stub"` is for pages whose service worker is a best-effort shell (a PWA offline cache):
   * `register` still rejects with a `SecurityError`, but records no escape, so a caught rejection
   * is non-fatal (an unhandled one still fails as a page defect).
   */
  readonly serviceWorkers?: "block" | "stub";
  /** Extra response headers sent with every file served from the app's own origin. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Initial URL path and query relative to `http://<node>.tear.localhost/` (default `"/"`). */
  readonly url?: string | ((ctx: BrowserContext) => string);
  /** Viewport size (default `{ width: 1280, height: 800 }`). */
  readonly viewport?: { readonly width: number; readonly height: number };
  /** An extra init script, run after tear's determinism shim and before the app's scripts. */
  readonly initScript?: string | ((ctx: BrowserContext) => string);
  /** Seeds or sets up the app once the page has loaded and gone quiet. */
  readonly start?: (page: Page, ctx: BrowserContext) => App | Promise<App>;
  /** Performs one model action on the page; its result is the action's reply. */
  readonly act?: (page: Page, action: Action, ctx: BrowserContext, app: App) => unknown | Promise<unknown>;
  /** Reads the settled UI's state from the page. Observe only: it must not run app code. */
  readonly observe?: (page: Page, ctx: BrowserContext, app: App) => Snap | Promise<Snap>;
  /** Tears down before the trial's browser context closes. */
  readonly stop?: (page: Page, ctx: BrowserContext, app: App) => void | Promise<void>;
  /** Record PNG screenshots into `ctx.recordDir` when `tear test --record` is on (default true). */
  readonly record?: boolean;
  /** Trials one host process serves before tear starts a fresh one (see `js()`'s `maxTrials`). */
  readonly maxTrials?: number;
  /** Uncaught errors and unhandled rejections in the page fail the request as a defect (default true). */
  readonly failOnPageError?: boolean;
  /**
   * How the page sees WebGPU (default `"gpu-less"`): `"gpu-less"` keeps
   * `navigator.gpu` present with `requestAdapter()` resolving `null`, like a
   * machine with no GPU, so feature detection falls back instead of failing
   * the trial; `"absent"` removes `navigator.gpu` entirely, for apps that
   * branch on `'gpu' in navigator`; `"refuse"` fails any `navigator.gpu`
   * access as `webgpu-refused`, its own failure identity (not a network
   * escape). The GPU-less profile is synthetic and fixed: preferred canvas
   * format `rgba8unorm`, no WGSL language features.
   */
  readonly webgpu?: "gpu-less" | "absent" | "refuse";
}

/** One report from the page, through the `__tear_send` binding. */
type Report =
  | { readonly t: "msg"; readonly pseq: number; readonly doc: string; readonly conn: number; readonly to: string; readonly m: Record<string, unknown> }
  | { readonly t: "escape"; readonly pseq: number; readonly doc: string; readonly api: string; readonly destination: string; readonly kind?: "unhooked-traffic" | "unhooked-time" | "webgpu-refused" }
  | { readonly t: "error"; readonly pseq: number; readonly doc: string; readonly message: string; readonly stack: string };

/** What the shim's `settled` / `deliver` reports. */
interface Settled {
  readonly nextTimerNs: string | null;
  readonly nextRafMs: number | null;
  readonly nextHeldMs?: number | null;
  readonly nextAnimMs?: number | null;
  readonly nextPendingTimerMs?: number | null;
  readonly needsAnimFrame?: boolean;
  readonly pendingViewTransitions?: number;
  readonly sent: number;
  readonly doc: string;
  readonly activity: number;
  readonly pending?: number;
  readonly hasObservers?: boolean;
}

interface PageState {
  readonly activity: number;
  readonly sent: number;
  readonly doc: string;
  readonly nextConn: number;
  readonly nextTimerSeq?: number;
  readonly nextRafSeq?: number;
  readonly waiting: number;
  readonly waitingTimers?: number;
  readonly waitingRafs?: number;
}

const DEFAULT_VIEWPORT = { width: 1280, height: 800 } as const;
const ACT_POLL_MS = 100;
const ACT_STILL_MS = 1_500;
const REPORT_TIMEOUT_MS = 10_000;
const CALL_TIMEOUT_MS = Number(process.env["TEAR_CALL_TIMEOUT_MS"]);
/** Frames are drawn one after another. `end` rejects those that aren't answered yet, and no more are drawn from this queue. */
const frameQueue = () => {
  let end!: (reason: Error) => void;
  const ended = new Promise<never>((_, reject) => { end = reject; });
  ended.catch(() => {});
  return { last: Promise.resolve() as Promise<unknown>, ended, end };
};
/** Half of tear's call timeout (10 s unless set, at most a day), so a clock step that never ends is reported before tear gives up on the host. */
const CLOCK_TIMEOUT_MS = (Number.isFinite(CALL_TIMEOUT_MS) && CALL_TIMEOUT_MS > 0 ? Math.min(CALL_TIMEOUT_MS, 86_400_000) : 10_000) / 2;
const SETTLE_ROUNDS = 20;
const GONE_WAIT_MS = 1_000;
const NAVIGATION_WAIT_MS = 2_000;
const HELD_TIMER_WAIT_MS = 5_000;
/** How long an advance in which a navigation got stuck can go on waiting for others: tear's call timeout less 500 ms to finish the call, or half of a timeout under a second. */
const STUCK_ADVANCE_MS = Math.max(CLOCK_TIMEOUT_MS, 2 * CLOCK_TIMEOUT_MS - 500);
const MAX_RAF_STEPS = 64;
const MAX_VIRTUAL_CHUNK_MS = 7 * 24 * 60 * 60 * 1000;
const NS_PER_MS = 1_000_000n;

/** Whether a due timer is still held, or a pending navigation's id and the document whose due timer it holds. */
type MoreHeld = boolean | { readonly navigation: string; readonly holding: string | null };
type ShimGlobal = {
  __tear?: {
    settled(): Promise<Settled>;
    deliver(r: unknown): Promise<Settled>;
    sync(tNs: string | null): void;
    pinned?(): string | null;
    markClock(): void;
    clockMoved(): boolean;
    documentSettled(): boolean;
    state(from: number, fromTimer?: number, fromRaf?: number): PageState;
    setCeiling(ms: number, inAct: boolean): void;
    flushHeld(targetMs: number): MoreHeld | Promise<MoreHeld>;
    cancelTimerNavigation(url: string): void;
    hasObservers?(): boolean;
    needsAnimFrame?(): boolean;
    pendingViewTransitions?(): number;
    ownSoonestAnimMs?(): number | null;
  };
  __tearIsDetWorker?: boolean;
  __tearPinClock?: (nsStr: string | null, baseVirtualMs?: number, baseRawMs?: number) => number;
  __tearSyncAnimations?: (nowMs?: number, clearDirty?: boolean) => void;
  __tearArmRafs?: (upToMs?: number) => void;
  __tearFlushObservers?: (nowMs?: number) => void;
  __tearFlushFrame?: (upToMs?: number) => void;
  __tearWaitCompositorCommit?: () => Promise<void>;
  __tearWaitFrame?: () => Promise<void>;
};

let shimSource: string | null = null;

/** The page's determinism shim, as a function expression taking the trial's configuration. */
export function shimScript(): string {
  shimSource ??= readFileSync(new URL("./page/shim.js", import.meta.url), "utf8");
  return shimSource;
}

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const realDelay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** The runtime side of a `browser()` host: the page owns its tasks, so this only reports its next timer. */
export class BrowserRuntime implements RuntimeAdapter {
  private readonly timer: (node: string) => bigint | null;

  constructor(timer: (node: string) => bigint | null) {
    this.timer = timer;
  }
  install(_seed: bigint, _clock: VirtualClock): void {}
  begin(_node: string, _schedule: Schedule | undefined): void {}
  async run<A>(_node: string, invoke: () => A | Promise<A>, _nowNs: bigint): Promise<Ran<A>> {
    return { done: true, value: await invoke() };
  }
  quiet(node: string): RuntimeQuiet {
    return { idle: true, nextTimerNs: this.timer(node) };
  }
  drainDecisions(_node: string): ScheduleLog {
    return emptyLog();
  }
}

export class BrowserPlatform<App = void, Action = unknown, Snap = unknown> implements PlatformAdapter {
  readonly runtime: BrowserRuntime;
  private resolvedSite: StaticSite | null = null;
  private node: string | null = null;
  private clock: VirtualClock | null = null;
  private opened: SystemOpenRequest | null = null;
  private context: PwContext | null = null;
  private pageRef: Page | null = null;
  private cdp: CDPSession | null = null;
  /** Settles once no virtual-time step is in flight. */
  private clockStep: Promise<void> = Promise.resolve();
  private readonly popupCdps = new Map<Page, CDPSession>();
  private readonly popupInits = new Set<Promise<void>>();
  /** When the host first saw each pending navigation, by id. */
  private readonly navigatingSince = new Map<string, number>();
  /** Real time at which the current advance started. */
  private advanceStart = 0;
  /** Whether a navigation that started in this advance got stuck. Replacing one again and again could then use up tear's call timeout. */
  private advanceStuck = false;
  private baseFrameTicksMs = 1000;
  /** tear's virtual clock in ms (never drifts from T). */
  private virtualMs = 0;
  private virtualElapsedMs = 0;
  private frameTickSeq = 0;
  /** Whether a `start` or `act` hook is running. */
  private hookRunning = false;
  /** How long a `start` or `act` hook may run. */
  private readonly actTimeoutMs = 30_000;
  private frames = frameQueue();
  /** What the running hook waits for that needs frames in a window, and whether they have to be displayed. */
  private waiting = new Set<{ page: Page; displayed: boolean }>();
  /** Each window's document, and whether it has had a frame. Chromium drops input to it before that. */
  private documents = new WeakMap<Page, { drawn: boolean; drawing?: Promise<void> }>();
  private app: App | undefined;
  private started = false;
  private nextTimer: bigint | null = null;
  private topTimer: bigint | null = null;
  private frameTimers = new Map<string, bigint | null>();
  private outbox: Message[] = [];
  private events: SystemEvent[] = [];
  private failures: SystemFailure[] = [];
  private inbox: Report[] = [];
  private taken = new Map<string, number>();
  private docOrder: string[] = [];
  private liveDoc: string | null = null;
  private readonly retiredDocs = new Set<string>();
  private readonly docFrames = new Map<string, Frame>();
  private readonly frameDocs = new Map<Frame, string>();
  private readonly openConns = new Map<string, { readonly doc: string; readonly to: string }>();
  private readonly toWire = new Map<string, string>();
  private readonly toPage = new Map<string, { doc: string; conn: number }>();
  private nextConn = 0;
  private docSeq = 0;
  private recorder: FrameSeriesRecorder | null = null;
  private lastPng: Uint8Array | null = null;
  private inFlightRoutes = 0;
  private routeSeq = 0;
  private routeChain: Promise<void> = Promise.resolve();
  private clockUnpinned: { virtualMs: number; rawMs: number } | null = null;
  /** The time the windows were last pinned to. During a step it can be ahead of `virtualMs`. */
  private pinnedNs: string | null = null;
  private subframeDocChains = new WeakMap<Frame, Promise<void>>();
  private readonly heldFrames = new Map<Frame, number>();
  private readonly frameNavGen = new Map<Frame, number>();
  private readonly heldWaiters = new Map<Frame, Set<() => void>>();
  private readonly ctx: BrowserContext;

  readonly options: BrowserOptions<App, Action, Snap>;

  constructor(options: BrowserOptions<App, Action, Snap>) {
    if (options.serviceWorkers !== undefined && options.serviceWorkers !== "block" && options.serviceWorkers !== "stub") {
      throw new Error(
        `browser({ serviceWorkers }): serviceWorkers must be "block" or "stub", got ${String(options.serviceWorkers)}`,
      );
    }
    this.options = options;
    this.runtime = new BrowserRuntime((node) => (node === this.node ? this.nextTimer : null));
    const self = this;
    this.ctx = {
      get node() {
        return self.nodeName();
      },
      get appUrl() {
        return self.appUrl();
      },
      get urls() {
        return self.opened?.urls ?? {};
      },
      get dataDir() {
        return self.opened?.dataDir ?? "";
      },
      get sharedDir() {
        return self.opened?.sharedDir ?? self.opened?.dataDir ?? "";
      },
      get recordDir() {
        return self.opened?.recordDir;
      },
      get bug() {
        return self.opened?.bug ?? null;
      },
      get seed() {
        return self.opened?.seed ?? 0n;
      },
      get restart() {
        return self.opened?.restart ?? false;
      },
      nowNs: () => this.now(),
      emit(name: string, data?: unknown) {
        self.events.push({ node: self.nodeName(), name, tNs: self.now(), ...(data === undefined ? {} : { data }) });
      },
      frame: (label?: string) => this.frame(label ?? "frame"),
    };
  }

  /** The context the hooks get. */
  get hookContext(): BrowserContext {
    return this.ctx;
  }

  /** The trial's page, while a trial is open. */
  get page(): Page | null {
    return this.pageRef;
  }

  /** The started app (`start`'s result). */
  get appInstance(): App | undefined {
    return this.app;
  }

  private nodeName(): string {
    if (this.node === null) throw new Error("browser(): the host has no node until tear opens a trial");
    return this.node;
  }

  private now(): bigint {
    if (this.clock === null) throw new Error("browser(): no trial is open");
    return this.clock.nowNs();
  }

  /** Native W3C Secure Context over plain HTTP (`http://<node>.tear.localhost`). */
  private appOrigin(): string {
    return `http://${this.nodeName()}.tear.localhost`;
  }

  private appUrl(): string {
    return `${this.appOrigin()}/`;
  }

  private livePage(): Page {
    if (this.pageRef === null) throw new SystemFailure("not-open", "browser(): no trial is open");
    return this.pageRef;
  }

  nodes(): NodeInfo[] {
    return this.node === null ? [] : [{ name: this.node }];
  }

  async open(req: SystemOpenRequest, runtime: RuntimeAdapter, clock: VirtualClock): Promise<void> {
    if (runtime !== this.runtime) throw new Error("browser(): opened with a runtime other than its own");
    if (this.opened !== null) await this.close();
    if (req.nodes.length !== 1) {
      throw new SystemFailure("unknown-node", `browser() hosts one node; open names ${req.nodes.length} (${req.nodes.join(", ")})`);
    }
    // The app's files, resolved before the page asks for them: a host with no source fails the
    // open, not a route handler. Outside a page role nothing is served, so nothing is resolved.
    this.site();
    this.node = req.nodes[0]!;
    this.opened = req;
    this.clock = clock;
    try {
      await this.request(() => this.boot(req));
    } catch (err) {
      await this.close().catch(() => {});
      throw err;
    }
  }

  private async boot(req: SystemOpenRequest): Promise<void> {
    const o = this.options;
    const node = this.nodeName();
    if (o.record !== false && req.recordDir !== undefined) {
      this.recorder = createFrameSeriesRecorder(req.recordDir, { node });
    }
    const browser = await sharedBrowser();
    // Gate 4: ServiceWorkers run on an unvirtualized OS thread with unshimmed BoringSSL rdrand,
    // so block them at the BrowserContext level and refuse navigator.serviceWorker.register loudly.
    const context = await browser.newContext({
      viewport: o.viewport ?? DEFAULT_VIEWPORT,
      deviceScaleFactor: 1,
      timezoneId: "UTC",
      locale: "en-US",
      colorScheme: "light",
      reducedMotion: "no-preference",
      serviceWorkers: "block",
      acceptDownloads: false,
    });
    this.context = context;
    context.on("requestfailed", (request) => {
      if (this.context !== context || !request.isNavigationRequest()) return;
      // A superseded navigation can fail after its replacement has already started.
      // Only use this path for responses Chromium cannot commit as a document.
      const response = request.existingResponse();
      const status = response?.status();
      const headers = response?.headers();
      if (status !== 204 && status !== 205 &&
          !/^attachment(?:\s*;|$)/i.test(headers?.["content-disposition"] ?? "") &&
          !/^application\/octet-stream(?:\s*;|$)/i.test(headers?.["content-type"] ?? "")) return;
      let original = request;
      for (let previous = original.redirectedFrom(); previous !== null; previous = original.redirectedFrom()) original = previous;
      try {
        void request.frame().evaluate((url) => (globalThis as unknown as ShimGlobal).__tear?.cancelTimerNavigation(url), original.url()).catch(() => {});
      } catch { /* A popup's first request can fail before it has a frame. */ }
    });
    context.on("download", (download) => {
      if (this.context !== context) return;
      // Playwright doesn't say which frame started the download; the shim ignores a URL that isn't its own pending navigation.
      for (const frame of download.page().frames()) {
        void frame.evaluate((url) => (globalThis as unknown as ShimGlobal).__tear?.cancelTimerNavigation(url), download.url()).catch(() => {});
      }
    });
    await context.route("**/*", (route) => (this.context === context ? this.serve(route) : route.abort("blockedbyclient").catch(() => {})));
    await context.routeWebSocket(/.*/, (ws) => {
      if (this.context === context) this.escape("WebSocket (native)", ws.url());
      void ws.close({ code: 1008, reason: "unhooked-traffic" }).catch(() => {});
    });
    await context.exposeBinding("__tear_send", (source, json: string) => {
      if (this.context === context) this.receive(json, source.frame);
    });
    const routes = Object.entries(req.urls)
      .filter(([name]) => name !== node)
      .map(([name, base]) => ({ name, base }));
    const initialNs = this.now();
    const cfg = {
      node,
      serviceWorkers: o.serviceWorkers ?? "block",
      seed: req.seed.toString(),
      nowNs: initialNs.toString(),
      appOrigin: this.appOrigin(),
      routes,
      macMode: !beginFrameControlEnabled(),
      webgpu: o.webgpu ?? "gpu-less",
    };
    await context.addInitScript({ content: `(${shimScript()})(${JSON.stringify(cfg)});` });
    const extra = typeof o.initScript === "function" ? o.initScript(this.ctx) : o.initScript;
    if (extra !== undefined) await context.addInitScript({ content: extra });

    if (beginFrameControlEnabled()) this.watchTouch(context);
    const page = await context.newPage();
    if (beginFrameControlEnabled()) this.watchWindow(page);
    this.pageRef = page;
    const cdp = await context.newCDPSession(page);
    this.cdp = cdp;
    this.watchDocument(page, cdp);
    this.virtualMs = Number(initialNs / NS_PER_MS);
    this.virtualElapsedMs = 0;
    this.frameTickSeq = 0;
    context.on("page", (popup) => {
      if (this.context !== context || popup === this.pageRef) return;
      if (beginFrameControlEnabled()) {
        this.watchWindow(popup);
        this.drawBeforeInput(popup);
      }
      const init = this.configurePopupPage(context, popup).finally(() => {
        this.popupInits.delete(init);
      });
      this.popupInits.add(init);
    });

    await cdp.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" }).catch(() => {});
    await cdp.send("Emulation.setLocaleOverride", { locale: "en-US" }).catch(() => {});
    await cdp.send("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: 2 }).catch(() => {});
    await cdp.send("Page.enable").catch(() => {});
    await cdp.send("Animation.enable").catch(() => {});
    await cdp.send("Animation.setPlaybackRate", { playbackRate: 0 }).catch(() => {});

    // Pause Blink VirtualTime at the trial's exact epoch and seed baseFrameTicksMs from CDP's virtualTimeTicksBase.
    const vtRes = (await cdp.send("Emulation.setVirtualTimePolicy", {
      policy: "pause",
      initialVirtualTime: this.virtualMs / 1000,
    })) as { virtualTimeTicksBase?: number };
    this.baseFrameTicksMs = Math.ceil(vtRes.virtualTimeTicksBase ?? 0) + 1000;

    const path = typeof o.url === "function" ? o.url(this.ctx) : (o.url ?? "/");
    const target = new URL(path, this.appUrl());
    if (target.origin !== this.appOrigin()) throw new Error(`browser({ url }): ${path} isn't under ${this.appUrl()}`);

    // Navigate while granting 0.01ms virtual-time pulses until load finishes at T0.
    // Await any in-flight advanceBudget after nav resolves so CDP VirtualTime policies never overlap.
    let navDone = false;
    const nav = page.goto(target.href, { waitUntil: "load" }).finally(() => {
      navDone = true;
    });
    let inFlightPulse: Promise<void> | null = null;
    while (!navDone) {
      const policy = this.heldFrames.size > 0 ? "advance" : "pauseIfNetworkFetchesPending";
      inFlightPulse = this.advanceBudget(0.01, policy, 100);
      await Promise.race([nav, inFlightPulse]);
      if (!navDone) await Promise.race([nav, realDelay(5)]);
    }
    if (inFlightPulse !== null) await inFlightPulse.catch(() => {});
    await nav;
    // Fire initial BeginFrame + __tearSyncAnimations() at T0 (no user rAF flush);
    // if parse-time animations exist, run a second BeginFrame at T0 so animationstart dispatches at T0.
    const hadBootAnims = await this.anyFrameNeedsAnimFrame();
    await this.syncAndBeginFrame(false, true, undefined, false, hadBootAnims);
    if (hadBootAnims) {
      await this.pulsePinned(this.now());
      await this.syncAndBeginFrame(false, true, undefined, false, true);
    }
    await this.advance();
    if (o.start !== undefined) {
      const before = await this.state();
      this.app = await this.finish(node, "start", before, o.start(page, this.ctx));
      await this.advance();
    }
    this.started = true;
    await this.frame("boot");
  }

  async act(node: string, action: unknown, _schedule: Schedule | undefined): Promise<ActOutcome> {
    this.check(node);
    const run = this.options.act;
    if (run === undefined) throw new SystemFailure("defect", `browser(): host ${node} has no act`);
    if (!this.started) throw new SystemFailure("defect", `browser(): node ${node}'s page hasn't finished starting`);
    const called = Date.now();
    return this.request(async () => {
      await this.advance();
      const before = await this.state();
      const result = await this.finish(node, "act", before, run(this.livePage(), action as Action, this.ctx, this.app as App), called);
      await this.advance();
      await this.frame(`act ${short(action)}`);
      return { kind: "done", result: result === undefined ? null : result };
    });
  }

  /**
   * Drives a `start` or `act` hook to completion while holding `setTimeout(..., 0)` via
   * `inAct = true`, pumping pinned 0.01ms VirtualTime pulses (so MessageChannel, IndexedDB,
   * CacheStorage, and navigations resolve cleanly) and BeginFrame (so Playwright actionability
   * checks such as `page.click` succeed).
   */
  private async finish<T>(node: string, hook: "start" | "act", before: PageState, work: T | Promise<T>, called?: number): Promise<T> {
    let from = before.nextConn;
    let fromTimer = before.nextTimerSeq ?? 0;
    let fromRaf = before.nextRafSeq ?? 0;
    let baselineDoc = before.doc;
    this.hookRunning = true;
    await this.setCeilingAll(this.virtualMs, true);
    const box: { done: boolean; value?: T; error?: unknown; failed?: boolean } = { done: false };
    const p = Promise.resolve(work).then(
      (value) => {
        box.done = true;
        box.value = value;
      },
      (error: unknown) => {
        box.done = true;
        box.failed = true;
        box.error = error;
      },
    );
    const started = Date.now();
    const { actTimeoutMs } = this;
    const timedOut = new SystemFailure("defect", `browser(): ${hook} on ${node} didn't finish in ${actTimeoutMs} ms`);
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Chromium can leave a frame unanswered, so waiting for frames ends with the hook's time.
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(timedOut);
        this.endFrames(timedOut);
      }, actTimeoutMs);
    });
    timeout.catch(() => {});
    let last: PageState | null = null;
    let stillSince = started;
    let finished = false;
    try {
      while (!box.done) {
        await Promise.race([this.pulsePinned(this.now()).catch(() => {}), timeout]);
        if (box.done) break;
        if (beginFrameControlEnabled()) await Promise.race([this.plainFrames(), timeout]);
        await Promise.race([p, realDelay(ACT_POLL_MS)]);
        if (box.done) break;
        if (Date.now() - started > actTimeoutMs) {
          p.catch(() => {});
          throw timedOut;
        }
        let now: PageState | null;
        try {
          now = await this.peek(from, fromTimer, fromRaf);
        } catch {
          now = null;
        }
        if (box.done) break;
        if (now !== null && now.doc !== baselineDoc) {
          baselineDoc = now.doc;
          from = 0;
          fromTimer = 0;
          fromRaf = 0;
          try {
            now = await this.peek(from, fromTimer, fromRaf);
          } catch {
            now = null;
          }
          if (box.done) break;
        }
        if (now === null || last === null || now.activity !== last.activity || now.sent !== last.sent || now.doc !== last.doc) {
          last = now;
          stillSince = Date.now();
          continue;
        }
        if (now.waiting > 0 && Date.now() - stillSince >= ACT_STILL_MS) {
          p.catch(() => {});
          throw new SystemFailure(
            "defect",
            `browser(): ${hook} on ${node} is still running while the page waits on ${now.waiting} connection(s) it opened through the switch: tear delivers their replies only after the ${hook} returns. Don't await network results in ${hook} (start the work, return, and read the result in observe).`,
          );
        }
        const blockedTimers = now.waitingTimers ?? 0;
        const blockedRafs = now.waitingRafs ?? 0;
        if ((blockedTimers > 0 || blockedRafs > 0) && Date.now() - stillSince >= ACT_STILL_MS) {
          p.catch(() => {});
          const what =
            blockedTimers > 0 && blockedRafs > 0
              ? `${blockedTimers} timer(s) and ${blockedRafs} requestAnimationFrame callback(s)`
              : blockedTimers > 0
                ? `${blockedTimers} timer(s)`
                : `${blockedRafs} requestAnimationFrame callback(s)`;
          throw new SystemFailure(
            "defect",
            `browser(): ${hook} on ${node} is still running while the page waits on ${what}: tear holds timers and animation frames while act/start runs and advances them only after the hook returns. Don't await setTimeout or requestAnimationFrame in act/start (trigger the action, return, and let tear advance virtual time).`,
          );
        }
      }
      // Timers stay held for this frame, as they are for the frames of a slower act.
      if (!box.failed) await this.releaseHeldTasks(timeout, hook, called);
      finished = !box.failed;
    } finally {
      clearTimeout(timer);
      if (!finished) this.endFrames(new Error(`the ${hook} hook failed`), this.frames.last);
      this.waiting = new Set();
      this.hookRunning = false;
      await this.setCeilingAll(this.virtualMs, false).catch(() => {});
    }
    if (box.failed) throw box.error;
    return box.value as T;
  }

  /**
   * After a click or key press, Chromium holds most of a window's tasks until its next frame, or for 50 ms
   * (`DeferRendererTasksAfterInput`). The clock is paused, so draw that frame once the hook ends. It syncs no
   * animations and runs no rAF callbacks: `advance()` does that at the stops where they are due.
   */
  private async releaseHeldTasks(timeout: Promise<never>, hook: "start" | "act", called?: number): Promise<void> {
    this.hookRunning = false;
    if (beginFrameControlEnabled()) {
      await Promise.race([this.pulsePinned(this.now()).catch(() => {}), timeout]);
      await Promise.race([this.plainFrames(), timeout]);
    } else {
      await this.popupsReady();
      const waiting = new Set([this.livePage(), ...this.popupCdps.keys()].filter((w) => !w.isClosed()));
      const frames = Promise.all(Array.from(waiting, (w) =>
        w.evaluate(() => (globalThis as unknown as ShimGlobal).__tearWaitFrame?.()).catch(() => {}).finally(() => waiting.delete(w)),
      ));
      // tear's own call timeout ends an act without naming a cause, so this ends before it, counted from when tear called.
      // An act that took nearly that long still gets 200 ms for its frame, or what is left less 100 ms, but at least 50 ms.
      const now = Date.now();
      const since = called ?? now;
      const until = Math.max(since + STUCK_ADVANCE_MS, now + Math.max(50, Math.min(200, since + 2 * CLOCK_TIMEOUT_MS - 100 - now)));
      while (waiting.size > 0) {
        if (Date.now() > until) throw new SystemFailure("defect", `browser(): Chromium drew no frame after the ${hook} hook`);
        await this.pulsePinned(this.now()).catch(() => {});
        if (waiting.size > 0) await Promise.race([frames, realDelay(8)]);
        // Chromium draws no frame while a view transition's callback runs. `advance()` waits for the page's, not a popup's.
        for (const w of waiting) {
          if (w !== this.pageRef && await this.inFrame(w.mainFrame(), () => ((globalThis as unknown as ShimGlobal).__tear?.pendingViewTransitions?.() ?? 0) > 0, null)) waiting.delete(w);
        }
      }
    }
    await this.pulsePinned(this.now()).catch(() => {});
  }

  /**
   * Draws a plain frame in the page, and stops when its hook times out. Popups get one when the hook ends, and before that
   * only while something waits for it: a frame changes the order of a popup's tasks, which would depend on how long an act takes.
   * `firstFrame()` draws a new document's own.
   */
  private async plainFrames(): Promise<void> {
    const frames = this.frames;
    if (this.cdp !== null) await this.plainFrame(this.livePage(), this.cdp);
    for (const [popup, pCdp] of this.popupCdps) {
      if (frames !== this.frames) return;
      if (!popup.isClosed() && (!this.hookRunning || (this.waitsIn(popup) && !this.documents.get(popup)?.drawing))) await this.plainFrame(popup, pCdp);
    }
  }

  private async plainFrame(page: Page, cdp: CDPSession): Promise<void> {
    this.frameTickSeq += 1;
    const frameTimeTicks = this.baseFrameTicksMs + this.virtualElapsedMs + this.frameTickSeq * 0.01;
    await this.beginFrame(cdp, { frameTimeTicks, noDisplayUpdates: !this.waitsIn(page, true) }).catch(() => {});
  }

  /** Draws one frame at a time: Chromium's GPU process exits when frames of two windows overlap. */
  private beginFrame(cdp: CDPSession, options: { frameTimeTicks: number; noDisplayUpdates?: boolean; screenshot?: { format: "png" } }): Promise<{ screenshotData?: string }> {
    const frames = this.frames;
    const frame = frames.last.then(() => {
      if (frames !== this.frames) return frames.ended;
      const page = cdp === this.cdp ? this.pageRef : [...this.popupCdps].find(([, session]) => session === cdp)?.[0];
      if (!page) throw new Error("the window is closed");
      const document = this.documents.get(page);
      return cdp.send("HeadlessExperimental.beginFrame", options).then((drawn) => {
        if (document !== undefined) document.drawn = true;
        return drawn;
      });
    });
    frames.last = frame.catch(() => {});
    return Promise.race([frame, frames.ended]);
  }

  /** After a hook fails, the next frame still waits for `last`. After a timeout it can't, as Chromium may never answer. */
  private endFrames(reason: Error, last: Promise<unknown> = Promise.resolve()): void {
    this.frames.end(reason);
    this.frames = { ...frameQueue(), last };
  }

  /** Playwright's "framenavigated" also fires for history.replaceState, which keeps the document. */
  private watchDocument(page: Page, cdp: CDPSession): void {
    cdp.on("Page.frameNavigated", (e) => { if (e.frame.parentId === undefined) this.documents.set(page, { drawn: false }); });
  }

  private async firstFrame(page: Page): Promise<void> {
    const document = this.documents.get(page);
    if (document === undefined || (document.drawn && !document.drawing)) return;
    const first = async () => {
      const { ended } = this.frames;
      await Promise.race([this.popupsReady(), ended]);
      const cdp = page === this.pageRef ? this.cdp : this.popupCdps.get(page);
      if (!cdp) return;
      // Right after a reload, Chromium can answer a frame that the new document had no part in. A frame it did take part in is
      // the last one, as more would change the order of its tasks.
      const until = Date.now() + 2000;
      const handle = page.evaluateHandle(() => {
        const frame = { drawn: false };
        void (globalThis as unknown as ShimGlobal).__tearWaitFrame!().then(() => { frame.drawn = true; });
        return frame;
      }).catch(() => null);
      try {
        const own = await Promise.race([handle, ended]);
        do await Promise.race([this.plainFrame(page, cdp), ended]);
        while (Date.now() < until && await Promise.race([own?.evaluate((frame) => !frame.drawn).catch(() => false), ended]));
      } finally {
        void handle.then((own) => own?.dispose()).catch(() => {});
      }
    };
    await (document.drawing ??= first().finally(() => { delete document.drawing; }));
  }

  /**
   * Chromium passes a wheel or touch event on only after a displayed frame. A displayed frame also runs view transitions
   * and reports paint timings, which would depend on how long an act takes, so plain frames are displayed only while one waits.
   */
  private async whileWaiting<T>(page: Page, displayed: boolean, input: Promise<T>): Promise<T> {
    const { waiting } = this;
    const wait = { page, displayed };
    waiting.add(wait);
    try {
      return await input;
    } finally {
      waiting.delete(wait);
    }
  }

  private waitsIn(page: Page, displayed = false): boolean {
    return [...this.waiting].some((wait) => wait.page === page && (wait.displayed || !displayed));
  }

  private watchWindow(page: Page): void {
    this.documents.set(page, { drawn: false });
    const wheel = page.mouse.wheel.bind(page.mouse);
    page.mouse.wheel = (deltaX, deltaY) => {
      const { waiting } = this;
      return this.whileWaiting(page, true, this.firstFrame(page).then(() => wheel(deltaX, deltaY)).then(() => this.commitScroll(page, waiting)));
    };
  }

  /**
   * Until a displayed frame commits a scroll, Chromium scrolls by the same distance again at every frame.
   * `waiting` is replaced when its hook ends, which ends this too.
   */
  private async commitScroll(page: Page, waiting: typeof this.waiting): Promise<void> {
    let committed = false;
    const commit = page.evaluate(() => (globalThis as unknown as ShimGlobal).__tearWaitCompositorCommit?.()).catch(() => {}).finally(() => { committed = true; });
    while (!committed && waiting === this.waiting) {
      await this.plainFrames();
      if (!committed) await Promise.race([commit, realDelay(8)]);
    }
  }

  /** `browser()` has no touch option, so tests send touches over CDP. */
  private watchTouch(context: PwContext): void {
    const newSession = context.newCDPSession.bind(context);
    context.newCDPSession = async (target) => {
      const session = await newSession(target);
      const page = "mainFrame" in target ? target : target.page();
      const proto = Object.getPrototypeOf(session) as { send(...args: [method: string, params?: object, options?: object]): Promise<never> };
      const send = (method: string, params?: object, options?: object) => {
        const sent = proto.send.call(session, method, params, options);
        const type = (params as { type?: string } | undefined)?.type;
        if (method === "Input.dispatchMouseEvent" && type === "mouseMoved") return this.whileWaiting(page, false, sent);
        if (method !== "Input.dispatchTouchEvent") return sent;
        const { waiting } = this;
        const moved = type === "touchMove";
        return this.whileWaiting(page, true, moved ? sent.then((r) => this.commitScroll(page, waiting).then(() => r)) : sent);
      };
      session.send = (method: string, params?: object, options?: object) => {
        const lost = page === this.pageRef ? /^Input\.dispatchTouchEvent$/ : /^Input\.dispatch(Key|Mouse|Touch)Event$/;
        return lost.test(method) ? this.firstFrame(page).then(() => send(method, params, options)) : send(method, params, options);
      };
      return session;
    };
  }

  /**
   * Chromium drops a popup's keys and clicks until the first frame of its document, so these wait for one. Calls that
   * arrive without it don't, as a frame changes the order of the popup's tasks.
   */
  private drawBeforeInput(popup: Page): void {
    const wrap = (target: object, names: string[], around: (send: () => Promise<unknown>, args: unknown[]) => Promise<unknown>) => {
      const methods = target as Record<string, (...args: unknown[]) => Promise<unknown>>;
      for (const name of names) {
        const send = methods[name]?.bind(target);
        if (send !== undefined) methods[name] = (...args) => around(() => send(...args), args);
      }
    };
    const afterFrame = (send: () => Promise<unknown>) => this.firstFrame(popup).then(send);
    const watch = (target: object) => {
      // These wait until the element has stayed in place for two frames.
      wrap(target, ["click", "dblclick", "hover", "check", "uncheck", "tap", "dragAndDrop", "scrollIntoViewIfNeeded", "waitForElementState"], (send) => this.whileWaiting(popup, false, afterFrame(send)));
      wrap(target, ["press", "type"], afterFrame);
      // Playwright empties a field with the Delete key.
      wrap(target, ["fill"], (send, args) => (args.includes("") ? afterFrame(send) : send()));
      wrap(target, ["$", "$$", "waitForSelector"], async (send) => {
        const found = await send();
        for (const handle of Array.isArray(found) ? found : [found]) if (handle) watch(handle);
        return found;
      });
    };
    popup.frames().forEach(watch);
    popup.on("frameattached", watch);
    wrap(popup.keyboard, ["down", "up", "press", "type"], afterFrame);
    wrap(popup.mouse, ["down", "up", "click"], afterFrame);
    // Chromium answers a mouse move at the next frame.
    wrap(popup.mouse, ["move"], (send) => this.whileWaiting(popup, false, afterFrame(send)));
  }

  async deliver(node: string, item: WireMessage | "timers", _schedule: Schedule | undefined): Promise<void> {
    this.check(node);
    await this.request(async () => {
      if (item === "timers") {
        await this.advance();
        return;
      }
      if (item.kind === "request" || item.kind === "ws-open") {
        throw new SystemFailure("protocol", `browser(): node ${node} is a page and takes no inbound connections (a ${item.kind} from ${item.from})`);
      }
      const target = this.toPage.get(item.conn);
      if (target === undefined) throw new SystemFailure("protocol", `node ${node} has no connection ${item.conn} for a ${item.kind}`);
      if (!this.retiredDocs.has(target.doc) && (item.kind === "end" || item.kind === "reset" || item.kind === "ws-close" || (item.kind === "response" && !("stream" in item && item.stream)))) {
        this.openConns.delete(item.conn);
      }
      const { seq: _seq, conn: _conn, from: _from, to: _to, ...payload } = item;
      const report = { doc: target.doc, conn: target.conn, m: payload };
      await this.advanceVirtualTime(this.now());
      const frame = this.docFrames.get(target.doc);
      if (frame === undefined || frame === this.pageRef?.mainFrame() || this.retiredDocs.has(target.doc)) {
        let settled = await this.evaluate<Settled, unknown>((r) => (globalThis as unknown as Required<ShimGlobal>).__tear.deliver(r), report);
        for (let i = 0; i < 16; i++) {
          await this.pulsePinned(this.now());
          const next = await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null);
          const moved = next.activity !== settled.activity || next.sent !== settled.sent;
          settled = next;
          if ((next.pending ?? 0) === 0 && !moved && i >= 1) break;
        }
        settled = await this.drainPending(settled);
        await this.drainViewTransitions(this.virtualMs, this.now());
        settled = await this.drainPending(
          await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null),
        );
        const deliverNeedsAnim = await this.anyFrameNeedsAnimFrame(settled.needsAnimFrame);
        if ((await this.anyFrameHasObservers(settled.hasObservers)) || deliverNeedsAnim) {
          await this.syncAndBeginFrame(false, true, undefined, false, deliverNeedsAnim);
          await this.pulsePinned(this.now());
          if (deliverNeedsAnim) {
            await this.syncAndBeginFrame(false, true, undefined, false, true);
            await this.pulsePinned(this.now());
          }
          await this.flushHeldAll(this.virtualMs);
          settled = await this.drainPending(
            await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null),
          );
        }
        await this.took(settled);
        await this.settleOthers(settled.activity);
        await this.sweep();
        return;
      }
      const top = await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null);
      await this.took(top);
      const settled = await this.inFrame<Settled, unknown>(frame, (r) => (globalThis as unknown as ShimGlobal).__tear?.deliver(r) ?? null, report);
      await this.pulsePinned(this.now());
      await this.drainViewTransitions(this.virtualMs, this.now());
      const subNeedsAnim = await this.anyFrameNeedsAnimFrame(top.needsAnimFrame || settled?.needsAnimFrame);
      if ((await this.anyFrameHasObservers(top.hasObservers || settled?.hasObservers)) || subNeedsAnim) {
        await this.syncAndBeginFrame(false, true, undefined, false, subNeedsAnim);
        await this.pulsePinned(this.now());
        if (subNeedsAnim) {
          await this.syncAndBeginFrame(false, true, undefined, false, true);
          await this.pulsePinned(this.now());
        }
        await this.flushHeldAll(this.virtualMs);
      }
      if (settled !== null) await this.settledIn(frame, settled);
      await this.settleOthers(top.activity, true);
      await this.sweep();
    });
  }

  async observe(node: string): Promise<unknown> {
    this.check(node);
    const observe = this.options.observe;
    return this.request(async () => {
      const page = this.livePage();
      let snap: unknown = null;
      const t = this.now().toString();
      const restore = (BigInt(this.virtualMs) * NS_PER_MS).toString();
      const others = await this.otherFrames();
      const before = await this.evaluate<PageState, string>((at) => {
        const tear = (globalThis as unknown as Required<ShimGlobal>).__tear;
        tear.sync(at);
        return tear.state(0);
      }, t);
      for (const frame of others) await this.inFrame<void, string>(frame, (at) => (globalThis as unknown as ShimGlobal).__tear?.sync(at), t);
      let restored = false;
      let othersRestored = false;
      try {
        if (observe !== undefined) {
          snap = await observe(page, this.ctx, this.app as App);
          const after = await this.evaluate<PageState, string>((at) => {
            const tear = (globalThis as unknown as Required<ShimGlobal>).__tear;
            const st = tear.state(0);
            tear.sync(at);
            return st;
          }, restore);
          restored = true;
          if (after.activity !== before.activity || after.doc !== before.doc) {
            throw new SystemFailure("settle-did-work", `browser(): observe on ${node} ran app code in the page (its timers, network or events changed)`);
          }
        } else {
          await this.evaluate<void, string>((at) => (globalThis as unknown as Required<ShimGlobal>).__tear.sync(at), restore);
          restored = true;
        }
        for (const frame of others) await this.inFrame<void, string>(frame, (at) => (globalThis as unknown as ShimGlobal).__tear?.sync(at), restore);
        othersRestored = true;
        await this.frame("observe");
      } finally {
        if (!restored) {
          await this.evaluate<void, string>((at) => (globalThis as unknown as Required<ShimGlobal>).__tear.sync(at), restore).catch(() => {});
        }
        if (!othersRestored) {
          for (const frame of others) await this.inFrame<void, string>(frame, (at) => (globalThis as unknown as ShimGlobal).__tear?.sync(at), restore);
        }
      }
      return snap === undefined ? null : snap;
    });
  }

  quiet(_node: string): boolean {
    return true;
  }

  evict(node: string): void {
    throw new SystemFailure("protocol", `browser() nodes can't be evicted (${node})`);
  }

  async close(): Promise<void> {
    let failure: unknown;
    const stop = this.options.stop;
    try {
      if (stop !== undefined && this.started && this.pageRef !== null) await stop(this.pageRef, this.ctx, this.app as App);
    } catch (err) {
      failure = new SystemFailure("defect", `browser(): stop on node ${this.node} failed: ${thrownMessage(err)}`, { cause: err });
    }
    try {
      this.recorder?.finishSync();
    } catch (err) {
      failure ??= err;
    }
    this.popupInits.clear();
    for (const pCdp of this.popupCdps.values()) await pCdp.detach().catch(() => {});
    this.popupCdps.clear();
    const cdp = this.cdp;
    this.cdp = null;
    if (cdp !== null) await cdp.detach().catch(() => {});
    const context = this.context;
    this.context = null;
    this.pageRef = null;
    if (context !== null) await context.close().catch(() => {});
    this.recorder = null;
    this.lastPng = null;
    this.opened = null;
    this.clock = null;
    this.app = undefined;
    this.started = false;
    this.hookRunning = false;
    this.endFrames(new Error("the trial is over"));
    this.waiting = new Set();
    this.nextTimer = null;
    this.topTimer = null;
    this.frameTimers = new Map();
    this.outbox = [];
    this.events = [];
    this.failures = [];
    this.inbox = [];
    this.taken = new Map();
    this.docOrder = [];
    this.liveDoc = null;
    this.retiredDocs.clear();
    this.docFrames.clear();
    this.frameDocs.clear();
    this.openConns.clear();
    this.toWire.clear();
    this.toPage.clear();
    this.nextConn = 0;
    this.docSeq = 0;
    this.routeChain = Promise.resolve();
    this.clockUnpinned = null;
    this.pinnedNs = null;
    this.subframeDocChains = new WeakMap();
    this.heldFrames.clear();
    this.navigatingSince.clear();
    this.frameNavGen.clear();
    for (const waiters of this.heldWaiters.values()) {
      for (const wake of waiters) wake();
    }
    this.heldWaiters.clear();
    this.node = null;
    if (failure !== undefined) throw failure;
  }

  drainOut(): Message[] {
    const out = this.outbox;
    this.outbox = [];
    return out;
  }

  drainEvents(): SystemEvent[] {
    const e = this.events;
    this.events = [];
    return e;
  }

  drainNodes(): NodeInfo[] {
    return [];
  }

  drainDecisions(_node: string): ScheduleLog {
    return emptyLog();
  }

  // -----------------------------------------------------------------------------------------------
  // CDP VirtualTime & BeginFrame driving

  private async advanceOneCdp(
    cdp: CDPSession,
    budgetMs: number,
    policy: "advance" | "pauseIfNetworkFetchesPending",
    timeoutMs: number,
    tolerateError: boolean,
  ): Promise<void> {
    await this.popupsReady();
    let ended = false;
    let resumed = false;
    // A window's new document pauses its clock again. If this step's window shares that clock, resume it.
    // Playwright's "framenavigated" also fires for history.replaceState, which pauses nothing.
    const resume = async (e: { frame: { parentId?: string } }) => {
      if (e.frame.parentId !== undefined) return;
      await cdp.send("Runtime.evaluate", { expression: "0" }); // An expiry already on its way arrives first.
      if (ended) return;
      resumed = true;
      await cdp.send("Emulation.setVirtualTimePolicy", { policy });
    };
    const onNavigated = (e: { frame: { parentId?: string } }) => void resume(e).catch(() => {});
    const others = [this.cdp, ...this.popupCdps.values()].filter((s): s is CDPSession => s !== null && s !== cdp);
    const done = new Promise<void>((resolve, reject) => {
      const finish = () => {
        cleanup();
        resolve();
      };
      const fail = (err: unknown) => {
        cleanup();
        reject(err);
      };
      const timer = setTimeout(() => {
        if (budgetMs < 1) return finish(); // A pulse: the clock doesn't depend on it.
        const popup = [...this.popupCdps].find(([, s]) => s === cdp)?.[0];
        const who = cdp === this.cdp ? "the page" : `the popup ${popup?.url() ?? "(closed)"}`;
        fail(new SystemFailure("defect", `browser(): the clock of ${who} didn't advance by ${budgetMs} ms in ${timeoutMs} ms`));
      }, timeoutMs);
      const cleanup = () => {
        ended = true;
        clearTimeout(timer);
        cdp.off("Emulation.virtualTimeBudgetExpired", finish);
        cdp.off("close", finish);
        for (const other of others) other.off("Page.frameNavigated", onNavigated);
      };
      cdp.on("Emulation.virtualTimeBudgetExpired", finish);
      cdp.on("close", finish);
      for (const other of others) other.on("Page.frameNavigated", onNavigated);
      cdp.send("Emulation.setVirtualTimePolicy", { policy, budget: budgetMs }).catch(tolerateError ? finish : fail);
    });
    this.clockStep = done.catch(() => {});
    await done;
    // The step may have ended just before it was resumed.
    if (resumed) await cdp.send("Emulation.setVirtualTimePolicy", { policy: "pause" }).catch(() => {});
  }

  private async anyPopupLoading(): Promise<boolean> {
    const settled = await Promise.all(Array.from(this.popupCdps.keys(), (popup) =>
      this.inFrame(popup.mainFrame(), () => (globalThis as unknown as ShimGlobal).__tear?.documentSettled(), null)));
    return settled.some((s) => s !== true);
  }

  private async popupsReady(): Promise<void> {
    while (this.popupInits.size > 0) await Promise.all(Array.from(this.popupInits));
  }

  private async advanceBudget(budgetMs: number, policy: "advance" | "pauseIfNetworkFetchesPending" = "advance", timeoutMs = CLOCK_TIMEOUT_MS, pinNs: string | null = null): Promise<void> {
    const cdp = this.cdp;
    if (cdp === null || budgetMs <= 0) return;
    let remaining = budgetMs;
    while (remaining > 0) {
      const chunk = remaining > MAX_VIRTUAL_CHUNK_MS ? MAX_VIRTUAL_CHUNK_MS : remaining;
      remaining -= chunk;
      // A popup that opens during these steps starts with the next ones.
      await this.popupsReady();
      const popups = Array.from(this.popupCdps);
      const isPulse = chunk < 1;
      if (!isPulse) await Promise.all(popups.map(([popup]) => this.inFrame(popup.mainFrame(), () => (globalThis as unknown as ShimGlobal).__tear?.markClock(), null)));
      // One at a time: a same-origin popup shares its opener's clock, and the first of two
      // overlapping steps to finish pauses it, so the other never expires.
      await this.advanceOneCdp(cdp, chunk, policy, timeoutMs, false);
      // The popups' steps can also finish the page's async work, so every window must show the new time.
      if (popups.length > 0 && remaining === 0 && pinNs !== null) await this.pinAllFrames(pinNs);
      for (const [popup, pCdp] of popups) {
        // Moving a shared clock again could run the timers of a popup that is still opening.
        if (!isPulse && (await this.inFrame(popup.mainFrame(), () => (globalThis as unknown as ShimGlobal).__tear?.clockMoved(), null))) continue;
        await this.advanceOneCdp(pCdp, chunk, policy, timeoutMs, true);
      }
    }
  }

  /** Drains async queues (IndexedDB, CacheStorage, MessageChannel, DetWorker) with 0.000ms clock drift. */
  private async pulsePinned(targetNs: bigint): Promise<void> {
    if (this.cdp === null) return;
    const pinStr = targetNs.toString();
    await this.pinAllFrames(pinStr);
    await this.advanceBudget(0.01, "advance", 250);
    await this.pinAllFrames(pinStr);
  }

  private async pinAllFrames(nsStr: string | null): Promise<void> {
    if (this.pageRef === null) return;
    if (nsStr === null) {
      const baseVirtualMs = Math.round(this.virtualMs);
      const rawMs = await this.pageRef
        .evaluate((b: number) => (globalThis as unknown as ShimGlobal).__tearPinClock?.(null, b) ?? null, baseVirtualMs)
        .catch(() => null);
      this.clockUnpinned = { virtualMs: baseVirtualMs, rawMs: typeof rawMs === "number" ? rawMs : baseVirtualMs };
      for (const f of await this.otherFrames()) {
        await this.inFrame<void, number>(
          f,
          (b) => {
            (globalThis as unknown as ShimGlobal).__tearPinClock?.(null, b);
          },
          baseVirtualMs,
        );
      }
      return;
    }
    this.clockUnpinned = null;
    this.pinnedNs = nsStr;
    await this.pageRef.evaluate((v: string) => (globalThis as unknown as ShimGlobal).__tearPinClock?.(v), nsStr).catch(() => {});
    for (const f of await this.otherFrames()) {
      await this.inFrame<void, string>(
        f,
        (v) => {
          (globalThis as unknown as ShimGlobal).__tearPinClock?.(v);
        },
        nsStr,
      );
    }
  }

  private async setCeilingAll(ms: number, inAct: boolean): Promise<void> {
    if (this.pageRef === null) return;
    const arg = [ms, inAct] as const;
    await this.pageRef.evaluate(([m, a]) => (globalThis as unknown as ShimGlobal).__tear?.setCeiling(m, a), arg).catch(() => {});
    for (const f of await this.otherFrames()) {
      await this.inFrame<void, readonly [number, boolean]>(f, ([m, a]) => (globalThis as unknown as ShimGlobal).__tear?.setCeiling(m, a), arg);
    }
  }

  private async flushHeldAll(targetMs: number): Promise<void> {
    const page = this.pageRef;
    if (page === null) return;
    const flush = (m: number) => (globalThis as unknown as ShimGlobal).__tear?.flushHeld(m);
    const frames = [page.mainFrame(), ...(await this.otherFrames())];
    // Chromium commits or cancels a navigation in real time. Later stops must not overtake it.
    for (let waiting = true; waiting; ) {
      waiting = false;
      for (const frame of frames) {
        // Each batch shares a deadline and realm. The shim stops if that document is navigating.
        let more: MoreHeld | null;
        do {
          more = await this.inFrame(frame, flush, targetMs);
        } while (more === true);
        if (!more) continue;
        const since = this.navigatingSince.get(more.navigation) ?? Date.now();
        this.navigatingSince.set(more.navigation, since);
        const waited = Date.now() - since;
        if (more.holding !== null && waited > HELD_TIMER_WAIT_MS) {
          throw new SystemFailure("defect", `browser(): a timer in ${more.holding} is due, but a navigation of that page or one around it has neither replaced it nor ended in ${HELD_TIMER_WAIT_MS} ms`);
        }
        const left = this.advanceStuck ? this.advanceStart + STUCK_ADVANCE_MS - Date.now() : Infinity;
        if (more.holding !== null || (waited <= NAVIGATION_WAIT_MS && left > 0)) waiting = true;
        // One left over from an earlier advance doesn't limit this one's waits.
        else if (since >= this.advanceStart) this.advanceStuck = true;
      }
      if (!waiting) break;
      // Frames served one after another need Blink to run before the next one can load.
      if (this.heldFrames.size > 0) await this.pulsePinned(BigInt(Math.round(this.virtualMs)) * NS_PER_MS);
      await realDelay(2);
    }
  }

  /** Configures CDP emulation overrides, VirtualTime, and initial clock pin for newly opened popups (including noopener / target=_blank). */
  private async configurePopupPage(context: PwContext, popup: Page): Promise<void> {
    try {
      const pCdp = await context.newCDPSession(popup);
      this.watchDocument(popup, pCdp);
      await pCdp.send("Emulation.setTimezoneOverride", { timezoneId: "UTC" }).catch(() => {});
      await pCdp.send("Emulation.setLocaleOverride", { locale: "en-US" }).catch(() => {});
      await pCdp.send("Emulation.setHardwareConcurrencyOverride", { hardwareConcurrency: 2 }).catch(() => {});
      await pCdp.send("Page.enable").catch(() => {});
      await pCdp.send("Animation.enable").catch(() => {});
      await pCdp.send("Animation.setPlaybackRate", { playbackRate: 0 }).catch(() => {});
      await this.clockStep; // Pausing a shared clock would cut the step short.
      await pCdp.send("Emulation.setVirtualTimePolicy", {
        policy: "pause",
        initialVirtualTime: this.virtualMs / 1000,
      }).catch(() => {});
      if (this.context !== context || popup.isClosed()) {
        await pCdp.detach().catch(() => {});
        return;
      }
      this.popupCdps.set(popup, pCdp);
      popup.once("close", () => {
        const s = this.popupCdps.get(popup);
        if (s !== undefined) {
          this.popupCdps.delete(popup);
          void s.detach().catch(() => {});
        }
      });
    } catch {}
    if (this.context !== context || popup.isClosed()) return;
    if (this.clockUnpinned !== null) {
      await popup.evaluate((b: number) => (globalThis as unknown as ShimGlobal).__tearPinClock?.(null, b), this.clockUnpinned.virtualMs).catch(() => {});
    } else {
      const pinStr = this.pinnedNs ?? (BigInt(Math.round(this.virtualMs)) * NS_PER_MS).toString();
      await popup.evaluate((v: string) => (globalThis as unknown as ShimGlobal).__tearPinClock?.(v), pinStr).catch(() => {});
    }
    // Playwright can report a popup after the hook that opened it has ended, too late for that hook's frame.
    const cdp = this.popupCdps.get(popup);
    if (cdp !== undefined && !this.hookRunning && beginFrameControlEnabled()) await this.plainFrame(popup, cdp);
  }

  /** Arms due rAF callbacks (<= upToMs) on the main page, its subframes, and BeginFrame-controlled popups. */
  private async armRafsAll(upToMs: number): Promise<void> {
    const page = this.pageRef;
    if (page === null) return;
    await page.evaluate((m: number) => (globalThis as unknown as ShimGlobal).__tearArmRafs?.(m), upToMs).catch(() => {});
    for (const f of await this.otherFrames()) {
      const fp = f.page();
      if (fp === page || this.popupCdps.has(fp)) {
        await this.inFrame<void, number>(f, (m) => (globalThis as unknown as ShimGlobal).__tearArmRafs?.(m), upToMs);
      }
    }
  }

  /** Advances Blink VirtualTime to `targetNs`, stepping to `min(rafMs, heldMs, animMs, timerMs)` so held timers, animation boundaries, mid-jump timer-born animations, and rAFs fire in exact causal order. */
  private async advanceVirtualTime(targetNs: bigint): Promise<void> {
    const targetMs = Number(targetNs / NS_PER_MS);
    this.advanceStart = Date.now();
    this.advanceStuck = false;
    let lastZeroDeltaPulse: { atMs: number; activity: number } | null = null;
    let bumpedNoOpActivity: number | null = null;
    for (let step = 0; step < MAX_RAF_STEPS * 4; step++) {
      const { rafMs, heldMs, animMs, timerMs, activity } = await this.soonestStops();
      let effectiveTimerMs = timerMs;
      if (effectiveTimerMs !== null && effectiveTimerMs <= this.virtualMs) {
        if (bumpedNoOpActivity !== null && activity === bumpedNoOpActivity) {
          effectiveTimerMs = null;
        } else if (
          lastZeroDeltaPulse !== null &&
          lastZeroDeltaPulse.atMs === this.virtualMs &&
          lastZeroDeltaPulse.activity === activity
        ) {
          effectiveTimerMs = this.virtualMs + 4;
          bumpedNoOpActivity = activity;
        }
      }
      let nextStopMs: number | null = null;
      for (const candidate of [rafMs, heldMs, animMs, effectiveTimerMs]) {
        if (candidate !== null && (nextStopMs === null || candidate < nextStopMs)) nextStopMs = candidate;
      }
      if (nextStopMs === null || nextStopMs > targetMs) break;
      await this.setCeilingAll(nextStopMs, false);
      const stepDelta = Math.max(0, nextStopMs - this.virtualMs);
      if (stepDelta > 0) {
        lastZeroDeltaPulse = null;
        // A popup that is still loading starts at this time, not the next stop's.
        if (await this.anyPopupLoading()) await this.pulsePinned(BigInt(Math.round(this.virtualMs)) * NS_PER_MS);
        await this.pinAllFrames(null);
        const pinNs = (BigInt(Math.round(this.virtualMs + stepDelta)) * NS_PER_MS).toString();
        await this.advanceBudget(stepDelta, "advance", CLOCK_TIMEOUT_MS, pinNs);
        this.virtualMs += stepDelta;
        this.virtualElapsedMs += stepDelta;
        await this.pinAllFrames(pinNs);
      }
      await this.flushHeldAll(nextStopMs);
      const stopNs = BigInt(Math.round(this.virtualMs)) * NS_PER_MS;
      const isRafStop = rafMs !== null && rafMs <= nextStopMs;
      const isAnimStop = animMs !== null && animMs <= nextStopMs;
      const isZeroDeltaTimerStop = stepDelta === 0 && effectiveTimerMs !== null && effectiveTimerMs <= nextStopMs;
      if (isRafStop) {
        if (beginFrameControlEnabled()) {
          await this.armRafsAll(nextStopMs);
        }
        const hadAnim = isAnimStop || (await this.anyFrameNeedsAnimFrame());
        await this.syncAndBeginFrame(false, false, nextStopMs, false, hadAnim);
        await this.drainViewTransitions(nextStopMs, stopNs);
        const postAnim = await this.anyFrameNeedsAnimFrame();
        if (hadAnim || postAnim) {
          await this.syncAndBeginFrame(false, true, nextStopMs, false, true);
          await this.pulsePinned(stopNs);
          if (postAnim) {
            await this.syncAndBeginFrame(false, true, nextStopMs, false, true);
            await this.pulsePinned(stopNs);
          }
          await this.flushHeldAll(nextStopMs);
          await this.drainViewTransitions(nextStopMs, stopNs);
        }
      } else {
        await this.drainViewTransitions(nextStopMs, stopNs);
        if (isAnimStop || (await this.anyFrameNeedsAnimFrame())) {
          await this.syncAndBeginFrame(false, true, nextStopMs, false, true);
          await this.pulsePinned(stopNs);
          await this.syncAndBeginFrame(false, true, nextStopMs, false, true);
          await this.pulsePinned(stopNs);
          await this.flushHeldAll(nextStopMs);
          await this.drainViewTransitions(nextStopMs, stopNs);
        } else if (isZeroDeltaTimerStop) {
          lastZeroDeltaPulse = { atMs: this.virtualMs, activity };
          await this.pulsePinned(stopNs);
          await this.flushHeldAll(nextStopMs);
          await this.drainViewTransitions(nextStopMs, stopNs);
          if (await this.anyFrameNeedsAnimFrame()) {
            await this.syncAndBeginFrame(false, true, nextStopMs, false, true);
            await this.pulsePinned(stopNs);
            await this.syncAndBeginFrame(false, true, nextStopMs, false, true);
            await this.pulsePinned(stopNs);
            await this.flushHeldAll(nextStopMs);
            await this.drainViewTransitions(nextStopMs, stopNs);
          }
        }
      }
    }
    await this.setCeilingAll(targetMs, false);
    // No stop ends these steps, so windows keep the old time, and a page that loads meanwhile starts at it.
    let remaining = targetMs - this.virtualMs;
    if (remaining > 0) {
      if (remaining <= MAX_VIRTUAL_CHUNK_MS) {
        await this.pinAllFrames(null);
        await this.advanceBudget(remaining);
        this.virtualMs += remaining;
        this.virtualElapsedMs += remaining;
      } else {
        while (remaining > 0) {
          if (!(await this.anyFrameHasPendingTimer())) {
            this.virtualMs += remaining;
            this.virtualElapsedMs += remaining;
            break;
          }
          const chunk = remaining > MAX_VIRTUAL_CHUNK_MS ? MAX_VIRTUAL_CHUNK_MS : remaining;
          await this.pinAllFrames(null);
          await this.advanceBudget(chunk);
          this.virtualMs += chunk;
          this.virtualElapsedMs += chunk;
          remaining -= chunk;
          await this.pinAllFrames((BigInt(Math.round(this.virtualMs)) * NS_PER_MS).toString());
        }
      }
    }
    await this.pinAllFrames(targetNs.toString());
    await this.flushHeldAll(targetMs);
    await this.pulsePinned(targetNs);
    await this.flushHeldAll(targetMs);
  }

  private async anyFrameHasPendingTimer(): Promise<boolean> {
    const top = await this.evaluate<boolean, null>(
      () => (globalThis as unknown as Required<ShimGlobal>).__tear.settled().then((s) => s.nextTimerNs !== null),
      null,
    ).catch(() => true);
    if (top) return true;
    for (const f of await this.otherFrames()) {
      const has = await this.inFrame<boolean, null>(
        f,
        () => (globalThis as unknown as ShimGlobal).__tear?.settled().then((s) => s.nextTimerNs !== null) ?? false,
        null,
      );
      if (has === true) return true;
    }
    return false;
  }

  private async soonestStops(): Promise<{ rafMs: number | null; heldMs: number | null; animMs: number | null; timerMs: number | null; activity: number }> {
    type Stops = { rafMs: number | null; heldMs: number | null; animMs: number | null; timerMs: number | null; activity: number };
    const top = await this.evaluate<Stops, null>(
      () =>
        (globalThis as unknown as Required<ShimGlobal>).__tear.settled().then((s) => ({
          rafMs: s.nextRafMs,
          heldMs: s.nextHeldMs ?? null,
          animMs: s.nextAnimMs ?? null,
          timerMs: s.nextPendingTimerMs ?? null,
          activity: s.activity,
        })),
      null,
    ).catch(() => ({ rafMs: null, heldMs: null, animMs: null, timerMs: null, activity: 0 }));
    let { rafMs, heldMs, animMs, timerMs, activity } = top;
    for (const f of await this.otherFrames()) {
      const r = await this.inFrame<Stops, null>(
        f,
        () =>
          (globalThis as unknown as ShimGlobal).__tear?.settled().then((s) => ({
            rafMs: s.nextRafMs,
            heldMs: s.nextHeldMs ?? null,
            animMs: s.nextAnimMs ?? null,
            timerMs: s.nextPendingTimerMs ?? null,
            activity: s.activity,
          })) ?? null,
        null,
      );
      if (r === null) continue;
      if (r.rafMs !== null && (rafMs === null || r.rafMs < rafMs)) rafMs = r.rafMs;
      if (r.heldMs !== null && (heldMs === null || r.heldMs < heldMs)) heldMs = r.heldMs;
      if (r.animMs !== null && (animMs === null || r.animMs < animMs)) animMs = r.animMs;
      if (r.timerMs !== null && (timerMs === null || r.timerMs < timerMs)) timerMs = r.timerMs;
      activity += r.activity;
    }
    return { rafMs, heldMs, animMs, timerMs, activity };
  }

  /** Fires one deterministic compositor frame via BeginFrame (Linux/Win) or __tearFlushFrame + compositor commit (macOS). */
  private async syncAndBeginFrame(
    capturePng: boolean,
    observersOnly = false,
    upToMs?: number,
    allowDisplayUpdates = false,
    waitCommitInMacMode = false,
  ): Promise<Uint8Array | null> {
    const cdp = this.cdp;
    const page = this.pageRef;
    if (cdp === null || page === null) return null;
    const atMs = upToMs ?? Math.round(this.virtualMs);
    const flushOnlyObservers = observersOnly || capturePng;
    await page.evaluate((m: number) => (globalThis as unknown as ShimGlobal).__tearSyncAnimations?.(m, true), atMs).catch(() => {});
    for (const f of await this.otherFrames()) {
      await this.inFrame<void, number>(f, (m) => (globalThis as unknown as ShimGlobal).__tearSyncAnimations?.(m, true), atMs);
    }
    if (beginFrameControlEnabled()) {
      this.frameTickSeq += 1;
      const ticks = this.baseFrameTicksMs + this.virtualElapsedMs + this.frameTickSeq * 0.01;
      const res = await this.beginFrame(cdp, {
        frameTimeTicks: ticks,
        ...(capturePng ? { screenshot: { format: "png" } } : allowDisplayUpdates ? {} : { noDisplayUpdates: true }),
      });
      // Popup pages (window.open) have their own compositor not driven by this.cdp's BeginFrame;
      // drive their BeginFrame via popupCdps when available, falling back to direct flush otherwise.
      if (!capturePng && this.context !== null && this.context.pages().length > 1) {
        const popupOpts = allowDisplayUpdates
          ? { frameTimeTicks: ticks }
          : { frameTimeTicks: ticks, noDisplayUpdates: true };
        const handledPopups = new Set<Page>();
        for (const [p, pCdp] of this.popupCdps) {
          if (p.isClosed()) continue;
          const ok = await this.beginFrame(pCdp, popupOpts)
            .then(() => true)
            .catch(() => false);
          if (ok) handledPopups.add(p);
        }
        const arg = [flushOnlyObservers, atMs] as const;
        for (const f of await this.otherFrames()) {
          const fp = f.page();
          if (fp !== page && !handledPopups.has(fp)) {
            await this.inFrame<void, readonly [boolean, number]>(
              f,
              ([only, m]) => {
                const g = globalThis as unknown as ShimGlobal;
                if (only) g.__tearFlushObservers?.(m);
                else g.__tearFlushFrame?.(m);
              },
              arg,
            );
          }
        }
      }
      if (capturePng && res.screenshotData) {
        return new Uint8Array(Buffer.from(res.screenshotData, "base64"));
      }
      return null;
    }
    // macOS path: omit BeginFrameControl, flush deterministic rAF/observers/animations, then
    // pump pinned micro-pulses around compositor commit (when animation/scroll-timeline/ViewTransition
    // or screenshot requires a Blink frame) and Page.captureScreenshot.
    const needCommit = capturePng || allowDisplayUpdates || waitCommitInMacMode;
    const prevTopPin = needCommit
      ? await page.evaluate(() => (globalThis as unknown as ShimGlobal).__tear?.pinned?.() ?? null).catch(() => null)
      : null;
    const prevOtherPins = new Map<Frame, string | null>();
    if (needCommit) {
      for (const f of await this.otherFrames()) {
        prevOtherPins.set(f, await this.inFrame<string | null, null>(f, () => (globalThis as unknown as ShimGlobal).__tear?.pinned?.() ?? null, null));
      }
    }
    const pinNs = capturePng ? this.now() : BigInt(atMs) * NS_PER_MS;
    await this.pinAllFrames(pinNs.toString());
    try {
      const arg = [flushOnlyObservers, atMs] as const;
      await page
        .evaluate(([only, m]: readonly [boolean, number]) => {
          const g = globalThis as unknown as ShimGlobal;
          if (only) g.__tearFlushObservers?.(m);
          else g.__tearFlushFrame?.(m);
        }, arg)
        .catch(() => {});
      for (const f of await this.otherFrames()) {
        await this.inFrame<void, readonly [boolean, number]>(
          f,
          ([only, m]) => {
            const g = globalThis as unknown as ShimGlobal;
            if (only) g.__tearFlushObservers?.(m);
            else g.__tearFlushFrame?.(m);
          },
          arg,
        );
      }
      if (!needCommit) return null;
      let commitDone = false;
      const commitP = page
        .evaluate(() => (globalThis as unknown as ShimGlobal).__tearWaitCompositorCommit?.())
        .catch(() => {})
        .finally(() => {
          commitDone = true;
        });
      while (!commitDone) {
        await this.pulsePinned(pinNs).catch(() => {});
        if (!commitDone) await Promise.race([commitP, realDelay(8)]);
      }
      if (!capturePng) return null;
      let shotDone = false;
      const shotP = cdp.send("Page.captureScreenshot", { format: "png" }).finally(() => {
        shotDone = true;
      });
      while (!shotDone) {
        await this.pulsePinned(pinNs).catch(() => {});
        if (!shotDone) await Promise.race([shotP, realDelay(8)]);
      }
      const shot = await shotP;
      return new Uint8Array(Buffer.from(shot.data, "base64"));
    } finally {
      if (needCommit) {
        const baseVirtualMs = Math.round(this.virtualMs);
        const topRaw = await page
          .evaluate(([v, b]: readonly [string | null, number]) => (globalThis as unknown as ShimGlobal).__tearPinClock?.(v, b) ?? null, [prevTopPin, baseVirtualMs] as const)
          .catch(() => null);
        this.clockUnpinned = prevTopPin === null ? { virtualMs: baseVirtualMs, rawMs: typeof topRaw === "number" ? topRaw : baseVirtualMs } : null;
        this.pinnedNs = prevTopPin;
        for (const [f, v] of prevOtherPins) {
          await this.inFrame<void, readonly [string | null, number]>(
            f,
            ([p, b]) => {
              (globalThis as unknown as ShimGlobal).__tearPinClock?.(p, b);
            },
            [v, baseVirtualMs],
          );
        }
      } else {
        await this.pinAllFrames(null);
      }
    }
  }

  /** Captures a bit-exact PNG of the current settled page without firing user rAF callbacks. */
  async capturePng(): Promise<Uint8Array> {
    const png = await this.syncAndBeginFrame(true, true);
    if (png !== null) return png;
    return new Uint8Array(await this.livePage().screenshot({ type: "png" }));
  }

  // -----------------------------------------------------------------------------------------------
  // Page lifecycle, frames & reports

  private check(node: string): void {
    if (this.opened === null) throw new SystemFailure("not-open", "browser(): no trial is open");
    if (node !== this.node) throw new SystemFailure("unknown-node", `browser(): this host's node is ${this.node}, not ${node}`);
  }

  private async request<T>(work: () => Promise<T>): Promise<T> {
    let value: T | undefined;
    let error: unknown;
    let failed = false;
    try {
      value = await work();
    } catch (err) {
      failed = true;
      error = err;
    }
    this.takeReports();
    const failure = this.failures.find((f) => f.kind === "unhooked-traffic" || f.kind === "unhooked-time" || f.kind === "webgpu-refused") ?? this.failures[0];
    this.failures = [];
    if (failure !== undefined) throw failure;
    if (failed) throw error;
    return value as T;
  }

  private async anyFrameHasObservers(topHas?: boolean): Promise<boolean> {
    if (topHas) return true;
    for (const f of await this.otherFrames()) {
      const has = await this.inFrame<boolean, null>(f, () => Boolean((globalThis as unknown as ShimGlobal).__tear?.hasObservers?.()), null);
      if (has === true) return true;
    }
    return false;
  }

  private async anyFrameNeedsAnimFrame(topNeeds?: boolean): Promise<boolean> {
    if (topNeeds) return true;
    const top = await this.evaluate<boolean, null>(
      () => Boolean((globalThis as unknown as ShimGlobal).__tear?.needsAnimFrame?.()),
      null,
    ).catch(() => false);
    if (top) return true;
    for (const f of await this.otherFrames()) {
      const needs = await this.inFrame<boolean, null>(
        f,
        () => Boolean((globalThis as unknown as ShimGlobal).__tear?.needsAnimFrame?.()),
        null,
      );
      if (needs === true) return true;
    }
    return false;
  }

  private async anyFrameHasPendingViewTransitions(topCount?: number): Promise<boolean> {
    if (topCount !== undefined) {
      if (topCount > 0) return true;
    } else {
      const top = await this.evaluate<number, null>(
        () => (globalThis as unknown as ShimGlobal).__tear?.pendingViewTransitions?.() ?? 0,
        null,
      ).catch(() => 0);
      if (top > 0) return true;
    }
    for (const f of await this.otherFrames()) {
      const count = await this.inFrame<number, null>(
        f,
        () => (globalThis as unknown as ShimGlobal).__tear?.pendingViewTransitions?.() ?? 0,
        null,
      );
      if ((count ?? 0) > 0) return true;
    }
    return false;
  }

  private async drainViewTransitions(upToMs: number, pinNs: bigint): Promise<void> {
    for (let vtRound = 0; vtRound < 8 && (await this.anyFrameHasPendingViewTransitions()); vtRound++) {
      await this.syncAndBeginFrame(false, true, upToMs, true);
      await this.pulsePinned(pinNs);
      await this.flushHeldAll(upToMs);
    }
  }

  /**
   * Drains tracked in-page async work (worker/module boot, MessageChannel, body encoding) at pinned `T`.
   * Exits cleanly after bounded quiet pulses once `inFlightRoutes === 0` and `(routeSeq, activity, sent)`
   * are unchanged, so a module worker's top-level `await` on a peer switch `fetch` or `setTimeout`
   * does not stall the turn waiting for external `deliver()` / `timers()`.
   */
  private async drainPending(initial: Settled): Promise<Settled> {
    let settled = initial;
    const deadline = Date.now() + 10_000;
    let quiet = 0;
    let prevRoute = this.routeSeq;
    let prevAct = settled.activity;
    let prevSent = settled.sent;
    while ((settled.pending ?? 0) > 0 && Date.now() < deadline) {
      await this.pulsePinned(this.now());
      settled = await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null);
      if ((settled.pending ?? 0) === 0) break;
      const moved = this.routeSeq !== prevRoute || settled.activity !== prevAct || settled.sent !== prevSent;
      if (this.inFlightRoutes > 0 || moved) {
        quiet = 0;
        prevRoute = this.routeSeq;
        prevAct = settled.activity;
        prevSent = settled.sent;
      } else {
        quiet += 1;
        if (quiet >= 10) break;
      }
      if (this.inFlightRoutes > 0) await realDelay(2);
    }
    return settled;
  }

  /** Advances CDP VirtualTime to tear's `T`, drains async queues and subframes, and updates nextTimerNs. */
  private async advance(): Promise<void> {
    await this.advanceVirtualTime(this.now());
    let settled = await this.drainPending(
      await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null),
    );
    await this.drainViewTransitions(this.virtualMs, this.now());
    settled = await this.drainPending(
      await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null),
    );
    const needsAnim = await this.anyFrameNeedsAnimFrame(settled.needsAnimFrame);
    if ((await this.anyFrameHasObservers(settled.hasObservers)) || needsAnim) {
      await this.syncAndBeginFrame(false, true, undefined, false, needsAnim);
      await this.pulsePinned(this.now());
      if (needsAnim) {
        await this.syncAndBeginFrame(false, true, undefined, false, true);
        await this.pulsePinned(this.now());
      }
      await this.flushHeldAll(this.virtualMs);
      settled = await this.drainPending(
        await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null),
      );
    } else {
      const atMs = Math.round(this.virtualMs);
      await this.pageRef?.evaluate((m: number) => (globalThis as unknown as ShimGlobal).__tearSyncAnimations?.(m), atMs).catch(() => {});
      for (const f of await this.otherFrames()) {
        await this.inFrame<void, number>(f, (m) => (globalThis as unknown as ShimGlobal).__tearSyncAnimations?.(m), atMs);
      }
    }
    await this.took(settled);
    await this.settleOthers(settled.activity);
    await this.sweep();
  }

  /**
   * Every frame of the trial's windows except the main frame and hidden `DetWorker` iframes
   * (Spike-Review P1 Fix 2: skip `__tearIsDetWorker` iframes in the frame-settle loop).
   */
  private async otherFrames(): Promise<Frame[]> {
    const context = this.context;
    const page = this.pageRef;
    if (context === null || page === null) return [];
    const main = page.mainFrame();
    const frames: Frame[] = [];
    for (const p of context.pages()) {
      if (p.isClosed()) continue;
      for (const f of p.frames()) {
        if (f === main || f.isDetached() || this.heldFrames.has(f)) continue;
        const isWorker = await this.inFrame<boolean, null>(f, () => Boolean((globalThis as unknown as ShimGlobal).__tearIsDetWorker), null);
        if (isWorker === true) continue;
        frames.push(f);
      }
    }
    return frames;
  }

  private holdFrame(frame: Frame): number {
    this.heldFrames.set(frame, (this.heldFrames.get(frame) ?? 0) + 1);
    const gen = (this.frameNavGen.get(frame) ?? 0) + 1;
    this.frameNavGen.set(frame, gen);
    const waiters = this.heldWaiters.get(frame);
    if (waiters !== undefined) {
      this.heldWaiters.delete(frame);
      for (const wake of waiters) wake();
    }
    return gen;
  }

  private releaseFrame(frame: Frame): void {
    const count = this.heldFrames.get(frame) ?? 0;
    if (count <= 1) this.heldFrames.delete(frame);
    else this.heldFrames.set(frame, count - 1);
  }

  private async inFrame<R, A>(frame: Frame, fn: (arg: A) => R | null | undefined | Promise<R | null | undefined>, arg: A): Promise<R | null> {
    if (this.heldFrames.has(frame)) return null;
    let wakeRef: (() => void) | null = null;
    const heldPromise = new Promise<null>((resolve) => {
      wakeRef = () => resolve(null);
      let set = this.heldWaiters.get(frame);
      if (set === undefined) {
        set = new Set();
        this.heldWaiters.set(frame, set);
      }
      set.add(wakeRef);
    });
    const evalPromise = frame
      .evaluate(fn as (arg: unknown) => unknown, arg as unknown)
      .then((r) => (r === undefined ? null : (r as R | null)))
      .catch(() => null);
    try {
      return await Promise.race([evalPromise, heldPromise]);
    } finally {
      if (wakeRef !== null) {
        const set = this.heldWaiters.get(frame);
        if (set !== undefined) {
          set.delete(wakeRef);
          if (set.size === 0) this.heldWaiters.delete(frame);
        }
      }
    }
  }

  private async settleOthers(topActivity: number, forceTop = false): Promise<void> {
    const initial = await this.otherFrames();
    if (!forceTop && initial.length === 0 && this.heldFrames.size === 0 && this.inFlightRoutes === 0) {
      this.frameTimers = new Map();
      this.nextTimer = this.soonestTimer();
      return;
    }
    const seenAct = new Map<string, number>();
    const seenSent = new Map<string, number>();
    let topAct = topActivity;
    let topSent: number | null = null;
    let prevRoute = this.routeSeq;
    let stateRounds = 0;
    let pendingQuiet = 0;
    const deadline = Date.now() + 10_000;
    let timers = new Map<string, bigint | null>();
    let quiet = false;
    while (!quiet && stateRounds < SETTLE_ROUNDS && Date.now() < deadline) {
      let stateMoved = false;
      let anyPending = false;
      timers = new Map();
      for (const frame of await this.otherFrames()) {
        const settled = await this.inFrame<Settled, null>(frame, () => (globalThis as unknown as ShimGlobal).__tear?.settled() ?? null, null);
        if (settled === null) continue;
        await this.settledIn(frame, settled);
        if (seenAct.get(settled.doc) !== settled.activity || seenSent.get(settled.doc) !== settled.sent) {
          stateMoved = true;
        }
        if ((settled.pending ?? 0) > 0) anyPending = true;
        seenAct.set(settled.doc, settled.activity);
        seenSent.set(settled.doc, settled.sent);
        timers.set(settled.doc, settled.nextTimerNs === null ? null : BigInt(settled.nextTimerNs));
      }
      await this.pulsePinned(this.now());
      const settled = await this.evaluate<Settled, null>(() => (globalThis as unknown as Required<ShimGlobal>).__tear.settled(), null);
      await this.took(settled);
      if (settled.activity !== topAct || (topSent !== null && settled.sent !== topSent)) {
        stateMoved = true;
      }
      if ((settled.pending ?? 0) > 0) anyPending = true;
      topAct = settled.activity;
      topSent = settled.sent;
      const routeMoved = this.inFlightRoutes > 0 || this.heldFrames.size > 0 || this.routeSeq !== prevRoute;
      prevRoute = this.routeSeq;
      if (stateMoved) {
        stateRounds += 1;
        pendingQuiet = 0;
      } else if (routeMoved) {
        pendingQuiet = 0;
        if (this.inFlightRoutes > 0 || this.heldFrames.size > 0) await realDelay(2);
      } else if (anyPending) {
        pendingQuiet += 1;
        if (pendingQuiet >= 10) quiet = true;
      } else {
        quiet = true;
      }
    }
    if (!quiet) throw new SystemFailure("defect", `browser(): the page's frames didn't go quiet in ${SETTLE_ROUNDS} rounds`);
    this.frameTimers = timers;
    this.nextTimer = this.soonestTimer();
  }

  private soonestTimer(): bigint | null {
    let next = this.topTimer;
    for (const [doc, n] of this.frameTimers) if (n !== null && !this.retiredDocs.has(doc) && (next === null || n < next)) next = n;
    return next;
  }

  private async settledIn(frame: Frame, settled: Settled): Promise<void> {
    this.docFrames.set(settled.doc, frame);
    this.sighted(settled.doc);
    const prev = this.frameDocs.get(frame);
    this.frameDocs.set(frame, settled.doc);
    if (prev !== undefined && prev !== settled.doc) {
      await realDelay(1);
      this.takeReports(settled.doc);
      const at = this.docOrder.indexOf(settled.doc);
      this.retireDocs(this.docOrder.slice(0, at).filter((d) => this.docFrames.get(d) === frame));
    }
    await this.arrive(settled);
  }

  private async sweep(): Promise<void> {
    const gone = new Map<Frame, boolean>();
    const docs: string[] = [];
    for (const [doc, frame] of this.docFrames) {
      if (this.retiredDocs.has(doc)) continue;
      let g = gone.get(frame);
      if (g === undefined) {
        g = await this.frameGone(frame);
        gone.set(frame, g);
      }
      if (g) docs.push(doc);
    }
    if (docs.length === 0) return;
    await realDelay(1);
    this.takeReports();
    this.retireDocs(docs);
    this.nextTimer = this.soonestTimer();
  }

  private async frameGone(frame: Frame): Promise<boolean> {
    if (this.pageRef !== null && frame === this.pageRef.mainFrame()) return false;
    if (frame.isDetached() || frame.page().isClosed()) return true;
    const closed = await this.inFrame<boolean, null>(frame, () => (globalThis as unknown as { closed: boolean }).closed, null);
    if (closed !== null) return closed;
    const started = Date.now();
    while (Date.now() - started < GONE_WAIT_MS) {
      if (frame.isDetached() || frame.page().isClosed()) return true;
      await realDelay(5);
    }
    return false;
  }

  private async arrive(settled: Settled): Promise<void> {
    this.sighted(settled.doc);
    const started = Date.now();
    while (this.arrived(settled.doc) < settled.sent) {
      if (Date.now() - started > REPORT_TIMEOUT_MS) {
        throw new SystemFailure("defect", `browser(): only ${this.arrived(settled.doc)} of a subframe's or window's ${settled.sent} reports arrived`);
      }
      await realDelay(1);
    }
    this.takeReports();
  }

  private state(): Promise<PageState> {
    return this.evaluate<PageState, number>((from) => (globalThis as unknown as Required<ShimGlobal>).__tear.state(from), 0);
  }

  private async peek(from: number, fromTimer = 0, fromRaf = 0): Promise<PageState> {
    return (await this.livePage().evaluate(
      ([f, ft, fr]) => (globalThis as unknown as Required<ShimGlobal>).__tear.state(f, ft, fr),
      [from, fromTimer, fromRaf] as const,
    )) as PageState;
  }

  private async evaluate<R, A = unknown>(fn: (arg: A) => R | Promise<R>, arg: A): Promise<R> {
    const page = this.livePage();
    for (let attempt = 0; ; attempt++) {
      try {
        return (await page.evaluate(fn as (arg: unknown) => R | Promise<R>, arg as unknown)) as R;
      } catch (err) {
        const msg = messageOf(err);
        const navigated = /Execution context was destroyed|navigat|__tear is undefined|Cannot read properties of undefined \(reading '(settled|deliver|state|sync)'\)/.test(msg);
        if (!navigated || attempt >= 5) throw new SystemFailure("defect", `browser(): the page failed: ${msg}`);
        await page.waitForLoadState("load").catch(() => {});
      }
    }
  }

  private async took(settled: Settled): Promise<void> {
    this.topTimer = settled.nextTimerNs === null ? null : BigInt(settled.nextTimerNs);
    this.nextTimer = this.soonestTimer();
    this.sighted(settled.doc);
    const started = Date.now();
    while (this.arrived(settled.doc) < settled.sent) {
      if (Date.now() - started > REPORT_TIMEOUT_MS) {
        throw new SystemFailure("defect", `browser(): only ${this.arrived(settled.doc)} of the page's ${settled.sent} reports arrived`);
      }
      await realDelay(1);
    }
    const main = this.pageRef?.mainFrame();
    if (main !== undefined) {
      this.docFrames.set(settled.doc, main);
      this.frameDocs.set(main, settled.doc);
    }
    if (this.liveDoc !== null && this.liveDoc !== settled.doc) {
      await realDelay(1);
      this.takeReports(settled.doc);
      this.retire(settled.doc);
    }
    this.liveDoc = settled.doc;
    this.takeReports();
  }

  private retire(live: string): void {
    const at = this.docOrder.indexOf(live);
    this.retireDocs(
      this.docOrder.slice(0, at).filter((doc) => {
        const frame = this.docFrames.get(doc);
        return frame === undefined || this.pageRef === null || frame.page() === this.pageRef;
      }),
    );
  }

  private retireDocs(docs: readonly string[]): void {
    for (const doc of docs) this.retiredDocs.add(doc);
    for (const [wire, info] of this.openConns) {
      if (!this.retiredDocs.has(info.doc)) continue;
      this.openConns.delete(wire);
      this.outbox.push({ conn: wire, from: this.nodeName(), to: info.to, kind: "reset", reason: "navigated" } as unknown as Message);
    }
  }

  private sighted(doc: string): void {
    if (!this.docOrder.includes(doc)) this.docOrder.push(doc);
  }

  private arrived(doc: string): number {
    let n = this.taken.get(doc) ?? 0;
    for (const r of this.inbox) if (r.doc === doc) n++;
    return n;
  }

  private receive(json: string, frame?: Frame): void {
    if (this.opened === null) return;
    try {
      const r = JSON.parse(json) as Report;
      if (this.retiredDocs.has(r.doc)) return;
      this.sighted(r.doc);
      if (frame !== undefined && !this.docFrames.has(r.doc)) this.docFrames.set(r.doc, frame);
      this.inbox.push(r);
    } catch (err) {
      this.failures.push(new SystemFailure("defect", `browser(): a report from the page couldn't be read: ${messageOf(err)}`));
    }
  }

  private takeReports(before?: string): void {
    if (this.inbox.length === 0) return;
    const rank = (r: Report) => this.docOrder.indexOf(r.doc);
    const limit = before === undefined ? Infinity : this.docOrder.indexOf(before);
    const reports = this.inbox.filter((r) => rank(r) < limit);
    this.inbox = this.inbox.filter((r) => rank(r) >= limit);
    for (const r of reports.sort((a, b) => rank(a) - rank(b) || a.pseq - b.pseq)) this.take(r);
  }

  private take(r: Report): void {
    this.taken.set(r.doc, (this.taken.get(r.doc) ?? 0) + 1);
    if (this.retiredDocs.has(r.doc)) return;
    switch (r.t) {
      case "msg": {
        const key = `${r.doc}:${r.conn}`;
        let wire = this.toWire.get(key);
        if (wire === undefined) {
          wire = `${this.nodeName()}/${this.nextConn++}`;
          this.toWire.set(key, wire);
          this.toPage.set(wire, { doc: r.doc, conn: r.conn });
        }
        const kind = r.m["kind"];
        if (kind === "request" || kind === "ws-open") this.openConns.set(wire, { doc: r.doc, to: r.to });
        else if (kind === "reset" || kind === "ws-close") this.openConns.delete(wire);
        this.outbox.push({ conn: wire, from: this.nodeName(), to: r.to, ...r.m } as unknown as Message);
        break;
      }
      case "escape":
        this.escape(r.api, r.destination, r.kind ?? "unhooked-traffic");
        break;
      case "error":
        if (this.options.failOnPageError !== false) {
          this.failures.push(new SystemFailure("defect", `browser(): the page on node ${this.nodeName()} threw: ${r.message}${r.stack === "" ? "" : `\n${r.stack}`}`));
        }
        break;
    }
  }

  private escape(api: string, destination: string, kind: "unhooked-traffic" | "unhooked-time" | "webgpu-refused" = "unhooked-traffic"): void {
    if (kind === "webgpu-refused") {
      this.failures.push(
        new SystemFailure(
          "webgpu-refused",
          `${this.node ?? "(no node)"}: the page used WebGPU (navigator.gpu), which webgpu: "refuse" refuses`,
        ),
      );
      return;
    }
    if (kind === "unhooked-time") {
      this.failures.push(
        new SystemFailure(
          "unhooked-time",
          `${this.node ?? "(no node)"}: ${api} (${destination}) is blocked by tear (unhooked-time)`,
        ),
      );
      return;
    }
    if (api === "serviceWorker") {
      // No traffic happened: registration itself is refused, because a service worker would run
      // on an unvirtualized OS thread. Name the stub opt-in for best-effort registrations.
      this.failures.push(
        new SystemFailure(
          "unhooked-traffic",
          `${this.node ?? "(no node)"}: serviceWorker register(${destination}) is blocked by tear: a service worker runs on an unvirtualized OS thread, off tear's clock (for a best-effort registration the page catches, pass serviceWorkers: "stub" to browser())`,
        ),
      );
      return;
    }
    const allowed = Object.entries(this.opened?.urls ?? {})
      .filter(([name]) => name !== this.node)
      .map(([, url]) => url);
    this.failures.push(
      new SystemFailure(
        "unhooked-traffic",
        `${this.node ?? "(no node)"}: ${api} to ${destination} escapes tear's network (this page reaches ${allowed.join(", ") || "no peers"} through fetch, XMLHttpRequest, EventSource and WebSocket, and its own files at ${this.node === null ? "http://<node>.tear.localhost/" : this.appUrl()})`,
      ),
    );
  }

  private enqueueRoute<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.routeChain.then(fn, fn);
    this.routeChain = run.then(
      () => {},
      () => {},
    );
    return run;
  }

  private enqueueSubframeDoc<T>(parent: Frame, fn: () => Promise<T>): Promise<T> {
    const prev = this.subframeDocChains.get(parent) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    this.subframeDocChains.set(
      parent,
      run.then(
        () => {},
        () => {},
      ),
    );
    return run;
  }

  private async waitForSubframeReady(frame: Frame, seq: number, gen: number): Promise<void> {
    const deadline = Date.now() + 2000;
    while (this.context !== null && !frame.isDetached() && this.frameNavGen.get(frame) === gen && Date.now() < deadline) {
      const ready = await this.inFrame<boolean, number>(
        frame,
        (expected) => (globalThis as unknown as { __tearDocReady?: number }).__tearDocReady === expected,
        seq,
      );
      if (ready === true || this.frameNavGen.get(frame) !== gen) return;
      await realDelay(2);
    }
  }

  /** The app's files, read from the host's options the first time they are served. */
  private site(): StaticSite {
    return (this.resolvedSite ??= new StaticSite(this.options));
  }

  /** Answers the page's own origin from the app's files; every other request is refused. */
  private async serve(route: Route): Promise<void> {
    this.inFlightRoutes += 1;
    try {
      const request = route.request();
      let url: URL;
      try {
        url = new URL(request.url());
      } catch {
        await this.enqueueRoute(() => route.abort("blockedbyclient").catch(() => {}));
        return;
      }
      if (this.node !== null && url.origin === this.appOrigin()) {
        const s = this.site().lookup(url.pathname);
        const isHtmlDoc = s.status === 200 && request.resourceType() === "document" && s.contentType.startsWith("text/html");
        let frame: Frame | null = null;
        let parent: Frame | null = null;
        if (isHtmlDoc) {
          try {
            frame = request.frame();
            parent = frame.parentFrame();
          } catch {
            frame = null;
            parent = null;
          }
        }
        const respond = async (): Promise<number | null> => {
          let body: string | Buffer = typeof s.body === "string" ? s.body : Buffer.from(s.body);
          let docSeq: number | null = null;
          if (isHtmlDoc) {
            const seq = this.docSeq++;
            docSeq = seq;
            const text = typeof s.body === "string" ? s.body : Buffer.from(s.body).toString("utf8");
            const pinNs = this.pinnedNs ?? (BigInt(Math.round(this.virtualMs)) * NS_PER_MS).toString();
            const pinCall =
              this.clockUnpinned !== null
                ? `window.__tearPinClock(null,${this.clockUnpinned.virtualMs},${this.clockUnpinned.rawMs})`
                : `window.__tearPinClock("${pinNs}")`;
            const readyHook = parent !== null ? `window.__tearDocReady=0;document.addEventListener("DOMContentLoaded",function(){window.__tearDocReady=${seq};},{once:true});` : "";
            const tag = `<script>window.__tearDocSeed&&window.__tearDocSeed(${seq});${readyHook}if(!window.opener&&window.top===window&&window.__tearPinClock)${pinCall};</script>`;
            const m = /^\s*<!doctype[^>]*>/i.exec(text);
            body = m ? text.slice(0, m[0].length) + tag + text.slice(m[0].length) : tag + text;
          }
          // A caller-set Content-Type (any casing) wins; Playwright would otherwise overwrite it
          // with the inferred MIME type passed as `contentType`.
          const callerContentType = Object.keys(s.headers ?? {}).some((name) => name.toLowerCase() === "content-type");
          await this.enqueueRoute(() =>
            route
              .fulfill({ status: s.status, ...(callerContentType ? {} : { contentType: s.contentType }), headers: s.headers, body })
              .catch(() => {}),
          );
          return docSeq;
        };
        if (isHtmlDoc && frame !== null && parent !== null) {
          const targetFrame = frame;
          const gen = this.holdFrame(targetFrame);
          let released = false;
          const release = () => {
            if (!released) {
              released = true;
              this.releaseFrame(targetFrame);
            }
          };
          try {
            await this.enqueueSubframeDoc(parent, async () => {
              let seq: number | null = null;
              try {
                seq = await respond();
              } finally {
                release();
              }
              if (seq !== null && this.frameNavGen.get(targetFrame) === gen) {
                await this.waitForSubframeReady(targetFrame, seq, gen);
              }
            });
          } finally {
            release();
          }
        } else {
          await respond();
        }
        return;
      }
      this.escape(`${request.resourceType()} request`, `${request.method()} ${request.url()}`);
      await this.enqueueRoute(() => route.abort("blockedbyclient").catch(() => {}));
    } finally {
      this.inFlightRoutes -= 1;
      this.routeSeq += 1;
    }
  }

  /** A bit-exact PNG screenshot into the recording, unless it's the same as the last one. */
  private async frame(label: string): Promise<void> {
    if (this.recorder === null || this.pageRef === null) return;
    const png = await this.capturePng();
    const last = this.lastPng;
    if (last !== null && last.length === png.length && Buffer.from(last).equals(Buffer.from(png))) return;
    this.lastPng = png;
    this.recorder.pushPng(this.now(), png, { label });
  }
}

/** An action, shortened for a frame's label. */
function short(action: unknown): string {
  let s: string;
  try {
    s = JSON.stringify(action) ?? String(action);
  } catch {
    s = String(action);
  }
  return s.length > 80 ? `${s.slice(0, 77)}...` : s;
}

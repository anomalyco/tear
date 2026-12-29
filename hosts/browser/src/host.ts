import { serveChannel } from "@tear/host";
import { SystemHostDispatcher, serveSystemOn } from "@tear/host/system";
import { closeSharedBrowser } from "./chromium.ts";
import { type BrowserBuild, type BrowserHostOptions, wrapComponentInitScript } from "./component.ts";
import { type BrowserContext, type BrowserOptions, BrowserPlatform, type BrowserRuntime } from "./platform.ts";
import { componentBuild } from "./static.ts";

/**
 * A `browser()` host, shaped as `tear test`'s `SystemHost`: its platform adapter and runtime, and
 * how to serve them. Serving closes the process's Chromium when tear hangs up.
 */
export class BrowserHost<Snap = unknown, App = unknown, Action = unknown> {
  readonly kind = "tear-browser-host" as const;
  /** The model's actions (type-level only; never set at runtime), read by `ActionOf`. */
  declare readonly actionType?: Action;
  /** The node's snapshot (type-level only; never set at runtime), read by `SnapshotsOf`. */
  declare readonly snapshotType?: Snap;
  /** A browser host names no node (`""`): its node is named after its host key, read by `SnapshotsOf`. */
  declare readonly nodeName?: "";
  /** Browser hosts use Ring-2 CDP determinism, never Ring-1 libtear_det preload. */
  readonly ring2Only = true as const;
  readonly runtime: BrowserRuntime;
  /** The trials a host process serves before a fresh one starts (`BrowserOptions.maxTrials`). */
  readonly maxTrials?: number;
  /** Component test build specification (`BrowserHostOptions.build`). */
  readonly build?: BrowserBuild;
  readonly platform: () => BrowserPlatform<App, Action, Snap>;
  private readonly rawOptions: BrowserHostOptions<App, Action, Snap>;
  private readonly adapter: BrowserPlatform<App, Action, Snap>;
  private activeAdapter: BrowserPlatform<App, Action, Snap>;

  constructor(options: BrowserHostOptions<App, Action, Snap>) {
    this.rawOptions = options;
    let resolved: BrowserOptions<App, Action, Snap> = options;
    if (options.html === undefined && options.dir === undefined && options.files === undefined) {
      const componentOut = process.env["TEAR_COMPONENT_OUT"];
      if (componentOut !== undefined && componentOut !== "") {
        resolved = {
          ...options,
          ...componentBuild(componentOut),
          initScript: wrapComponentInitScript(options.initScript),
        };
      } else if (process.env["TEAR_ROLE"] === "discover" && process.env["TEAR_COMPONENT"] === "1") {
        // Component discovery reads metadata (build, maxTrials) before running the build.
        resolved = { ...options, html: "<!doctype html>" };
      }
      // Outside a component test, leave html/dir/files unset: serving the page fails, not the
      // host's construction (the driver and system-host roles only read the host's metadata).
    }
    this.adapter = new BrowserPlatform(resolved);
    this.activeAdapter = this.adapter;
    this.runtime = this.adapter.runtime;
    this.platform = () => this.adapter;
    if (options.build !== undefined) this.build = options.build;
    if (options.maxTrials !== undefined) {
      if (!Number.isSafeInteger(options.maxTrials) || options.maxTrials < 1) {
        throw new Error(`browser({ maxTrials }): maxTrials must be a whole number >= 1, got ${String(options.maxTrials)}`);
      }
      this.maxTrials = options.maxTrials;
    }
  }

  /** The context the hooks get. */
  get context(): BrowserContext {
    return this.activeAdapter.hookContext;
  }

  /** A dispatcher speaking the system protocol for this host (tests and in-process harnesses). */
  dispatcher(): SystemHostDispatcher {
    return new SystemHostDispatcher(this.adapter, this.runtime);
  }

  /**
   * A fresh dispatcher bound to a specific component build `outDir`, safe to call repeatedly
   * across sessions on a cached ES module without mutating `process.env.TEAR_COMPONENT_OUT`.
   */
  componentDispatcher(outDir: string): SystemHostDispatcher {
    const usesComponentBuild =
      this.rawOptions.html === undefined &&
      this.rawOptions.dir === undefined &&
      this.rawOptions.files === undefined;
    const resolved: BrowserOptions<App, Action, Snap> = usesComponentBuild
      ? {
          ...this.rawOptions,
          ...componentBuild(outDir),
          initScript: wrapComponentInitScript(this.rawOptions.initScript),
        }
      : this.rawOptions;
    const adapter = new BrowserPlatform(resolved);
    this.activeAdapter = adapter;
    return new SystemHostDispatcher(adapter, adapter.runtime);
  }

  /**
   * Serves the system protocol on the channel tear gave this process; when tear hangs up, closes
   * the open trial and Chromium before the process exits.
   */
  serve(): Promise<void> {
    const dispatcher = this.dispatcher();
    return serveChannel(async (lines, write, opts) => {
      try {
        await serveSystemOn(dispatcher, lines, write, opts);
      } finally {
        await this.adapter.close().catch(() => {});
        await closeSharedBrowser();
      }
    });
  }
}

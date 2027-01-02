/**
 * The `frame-series` recording format every host shares, and a recorder for hosts that already
 * have images (a browser's or a GUI's screenshots).
 *
 * A host's recording directory (`ctx.recordDir`, `<DIR>/<host>` under `tear test --record <DIR>`)
 * holds, per series:
 *
 * - `frames/0000.png`, `frames/0001.png`, ...: the images, in order;
 * - `frames.jsonl`: a line per image, `{"seq":0,"tNs":"1767225600000000000","file":"frames/0000.png","w":900,"h":864,"label":"boot"}`,
 *   `tNs` being tear's virtual clock when it was taken and `file` relative to the directory;
 * - `artifacts.json`: `[{"node","kind":"frame-series","mime","path":"frames.jsonl","meta":{"width","height","frames"}}]`,
 *   one entry per series, which `tear` collects into the recording's `manifest.json`.
 *
 * Files are written with plain synchronous `node:fs` calls, which tear doesn't count as the app's
 * local I/O, and only when the recorder finishes (or its process exits, as at `env.restart`), so a
 * recording changes nothing about the trial. A series written by an earlier process of the same
 * trial (before an `env.restart`) is continued, not overwritten.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pngSize } from "./png.ts";
import { addTearListener, removeTearListener } from "../system/tear-listener.ts";

/** A time on tear's virtual clock, in Unix-epoch nanoseconds (`ctx`'s clock, or `Date.now() * 1e6`). */
export type Nanos = bigint | number | string;

/** The MIME type of a `frame-series` artifact's index (`frames.jsonl`). */
export const FRAME_SERIES_MIME = "application/vnd.tear.frame-series+jsonl";

/** One line of `frames.jsonl`. */
export interface FrameRecord {
  readonly seq: number;
  readonly tNs: string;
  /** The image, relative to the recording directory. */
  readonly file: string;
  readonly w: number;
  readonly h: number;
  readonly label?: string;
}

/** One entry of `artifacts.json`. */
export interface ArtifactEntry {
  readonly node: string;
  readonly kind: string;
  readonly mime: string;
  /** Relative to the recording directory. */
  readonly path: string;
  readonly meta?: Readonly<Record<string, unknown>>;
}

/** What a finished series holds. */
export interface FrameSeriesSummary {
  readonly node: string;
  /** Its `frames.jsonl`, relative to the recording directory. */
  readonly path: string;
  /** Every frame of the series, an earlier process's included. */
  readonly frames: number;
  readonly width: number;
  readonly height: number;
}

export interface FrameSeriesOptions {
  /** The node the frames show (default: `TEAR_HOST`, else `"app"`). */
  readonly node?: string;
  /**
   * The series' name: its index is `<name>.jsonl` and its images `<name>/NNNN.<ext>`
   * (default `"frames"`). Give each series its own when a host records more than one.
   */
  readonly name?: string;
}

export type ImageFormat = "png" | "webp" | "jpeg";

const EXT: Record<ImageFormat, string> = { png: "png", webp: "webp", jpeg: "jpg" };

/** An image waiting to be written. */
export interface PendingImage {
  readonly tNs: string;
  readonly bytes: Uint8Array;
  readonly format: ImageFormat;
  readonly w: number;
  readonly h: number;
  readonly label?: string;
}

/** A time as the decimal string `frames.jsonl` keeps. */
export function nanos(t: Nanos): string {
  if (typeof t === "bigint") {
    if (t < 0n) throw new RangeError(`a time in nanoseconds must be >= 0, got ${t}`);
    return t.toString();
  }
  if (typeof t === "number") {
    if (!Number.isFinite(t) || t < 0) throw new RangeError(`a time in nanoseconds must be a finite number >= 0, got ${t}`);
    return BigInt(Math.round(t)).toString();
  }
  if (!/^\d+$/.test(t)) throw new RangeError(`a time in nanoseconds must be decimal digits, got ${JSON.stringify(t)}`);
  return t;
}

/** A frame's width or height: a whole number of pixels, at least 1. */
export function sizeOf(what: string, n: number): number {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`a frame's ${what} is a whole number of pixels >= 1, got ${n}`);
  return n;
}

export function defaultNode(): string {
  return process.env["TEAR_HOST"] || "app";
}

export function checkName(name: string): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name)) throw new RangeError(`a series name is letters, digits, '.', '_' and '-', got ${JSON.stringify(name)}`);
  return name;
}

/**
 * Appends `images` to the series `name` in `dir`, after whatever an earlier process of the trial
 * wrote, and records the series in `artifacts.json`. Synchronous, so it can run as a process exits.
 */
export function writeSeries(dir: string, name: string, node: string, images: readonly PendingImage[]): FrameSeriesSummary {
  mkdirSync(join(dir, name), { recursive: true });
  const index = join(dir, `${name}.jsonl`);
  let { seq, width, height } = written(dir, name);
  let lines = "";
  for (const img of images) {
    const file = `${name}/${String(seq).padStart(4, "0")}.${EXT[img.format]}`;
    const dest = join(dir, file);
    const tmp = `${dest}.tmp.${process.pid}`;
    writeFileSync(tmp, img.bytes);
    renameSync(tmp, dest);
    const rec: FrameRecord = { seq, tNs: img.tNs, file, w: img.w, h: img.h, ...(img.label === undefined ? {} : { label: img.label }) };
    lines += JSON.stringify(rec) + "\n";
    width = Math.max(width, img.w);
    height = Math.max(height, img.h);
    seq++;
  }
  if (lines !== "" || !existsSync(index)) appendFileSync(index, lines);
  const summary: FrameSeriesSummary = { node, path: `${name}.jsonl`, frames: seq, width, height };
  declareArtifact(dir, {
    node,
    kind: "frame-series",
    mime: FRAME_SERIES_MIME,
    path: summary.path,
    meta: { width, height, frames: seq },
  });
  return summary;
}

/** What an earlier process wrote of the series `name` in `dir`: the next `seq` and the largest frame. */
export function written(dir: string, name: string): { seq: number; width: number; height: number } {
  const index = join(dir, `${name}.jsonl`);
  let seq = 0;
  let width = 0;
  let height = 0;
  if (existsSync(index)) {
    for (const line of readFileSync(index, "utf8").split("\n")) {
      if (line.trim() === "") continue;
      const r = JSON.parse(line) as FrameRecord;
      seq = Math.max(seq, r.seq + 1);
      width = Math.max(width, r.w);
      height = Math.max(height, r.h);
    }
  }
  return { seq, width, height };
}

/** Each series' latest recorder in this process, by directory and name: how to retire it. */
const claims = new Map<string, () => void>();

/**
 * Makes a new recorder the one for the series `name` in `dir`, `retire` dropping its unwritten
 * frames. When nothing of the series is on disk (tear cleared the directory for a new trial, or
 * for another attempt of the same replay) the last recorder's unwritten frames belong to a run
 * that's over: it's retired, so a warm host that never finishes doesn't write two runs into one
 * series as it exits.
 */
export function claimSeries(dir: string, name: string, retire: () => void): void {
  const key = `${resolve(dir)}\0${name}`;
  const last = claims.get(key);
  if (last !== undefined && !existsSync(join(dir, `${name}.jsonl`)) && !existsSync(join(dir, `${name}.pending.jsonl`))) last();
  claims.set(key, retire);
}

/** Adds `entry` to `dir`'s `artifacts.json`, replacing one at the same path. */
export function declareArtifact(dir: string, entry: ArtifactEntry): void {
  const file = join(dir, "artifacts.json");
  let entries: ArtifactEntry[] = [];
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
      if (Array.isArray(parsed)) entries = parsed as ArtifactEntry[];
    } catch {
      entries = [];
    }
  }
  entries = entries.filter((e) => e.path !== entry.path);
  entries.push(entry);
  const tmp = `${file}.tmp.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(entries, null, 2) + "\n");
  renameSync(tmp, file);
}

/** Records images a host already has (screenshots) as a `frame-series`. */
export interface FrameSeriesRecorder {
  /** Whether tear is recording (the host got a `recordDir`); if not, every call does nothing. */
  readonly enabled: boolean;
  /** Frames this recorder holds, not yet written. */
  readonly pending: number;
  /** Adds a PNG taken at `tNs`; its size is read from the PNG when `meta` doesn't give it. */
  pushPng(tNs: Nanos, png: Uint8Array, meta?: { readonly width?: number; readonly height?: number; readonly label?: string }): void;
  /** Adds a PNG, WebP or JPEG image taken at `tNs`. */
  pushImage(tNs: Nanos, bytes: Uint8Array, meta: { readonly format: ImageFormat; readonly width: number; readonly height: number; readonly label?: string }): void;
  /** Writes the frames, `frames.jsonl` and `artifacts.json`; `undefined` when not recording. */
  finish(): Promise<FrameSeriesSummary | undefined>;
  /** `finish`, synchronously. */
  finishSync(): FrameSeriesSummary | undefined;
}

/**
 * A recorder writing into `recordDir` (`ctx.recordDir`): a no-op when it's `undefined`.
 *
 * ```ts
 * const rec = createFrameSeriesRecorder(ctx.recordDir, { node: ctx.node });
 * rec.pushPng(tNs, pngBytes, { label: "after login" });
 * await rec.finish(); // in the host's stop()
 * ```
 */
export function createFrameSeriesRecorder(recordDir: string | undefined, options: FrameSeriesOptions = {}): FrameSeriesRecorder {
  const name = checkName(options.name ?? "frames");
  const node = options.node ?? defaultNode();
  let queue: PendingImage[] = [];
  const onExit = (): void => {
    flush();
  };
  let listening = false;
  const unlisten = (): void => {
    if (listening) {
      removeTearListener("exit", onExit);
      listening = false;
    }
  };
  if (recordDir !== undefined) {
    claimSeries(recordDir, name, () => {
      queue = [];
      unlisten();
    });
  }
  const flush = (): FrameSeriesSummary | undefined => {
    if (recordDir === undefined) return undefined;
    unlisten();
    const images = queue;
    queue = [];
    return writeSeries(recordDir, name, node, images);
  };
  const streamLive = (): boolean => process.env["TEAR_RECORD_STREAM"] === "1";
  const push = (img: PendingImage): void => {
    if (recordDir === undefined) return;
    if (streamLive()) {
      writeSeries(recordDir, name, node, [img]);
      return;
    }
    queue.push(img);
    // A process stopped without finishing (`env.restart`) still writes what it took.
    if (!listening) {
      addTearListener("exit", onExit, { once: true });
      listening = true;
    }
  };
  return {
    enabled: recordDir !== undefined,
    get pending() {
      return queue.length;
    },
    pushPng(tNs, png, meta = {}) {
      if (recordDir === undefined) return;
      const dims = meta.width !== undefined && meta.height !== undefined ? { width: meta.width, height: meta.height } : pngSize(png);
      if (dims === undefined) throw new TypeError("pushPng: not a PNG (and no width and height given)");
      push({ tNs: nanos(tNs), bytes: png.slice(), format: "png", w: sizeOf("width", dims.width), h: sizeOf("height", dims.height), ...(meta.label === undefined ? {} : { label: meta.label }) });
    },
    pushImage(tNs, bytes, meta) {
      if (recordDir === undefined) return;
      push({ tNs: nanos(tNs), bytes: bytes.slice(), format: meta.format, w: sizeOf("width", meta.width), h: sizeOf("height", meta.height), ...(meta.label === undefined ? {} : { label: meta.label }) });
    },
    finish: async () => flush(),
    finishSync: flush,
  };
}

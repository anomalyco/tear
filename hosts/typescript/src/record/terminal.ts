/**
 * Recording a terminal UI: a host captures the screen as styled spans while the trial runs (in
 * memory, no I/O), and the recorder draws each capture as a PNG with an embedded 8x16 bitmap font
 * (or the host's own `render`) when it finishes, so a TUI's recording is the same `frame-series` a
 * GUI's screenshots make.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { FONT_HEX } from "./font.ts";
import { type FrameSeriesOptions, type FrameSeriesSummary, type Nanos, type PendingImage, checkName, claimSeries, defaultNode, nanos, sizeOf, writeSeries, written } from "./frames.ts";
import { encodePng, pngSize } from "./png.ts";
import { addTearListener, removeTearListener } from "../system/tear-listener.ts";

/** A color: red, green, blue and an optional alpha, each 0..255. */
export type TerminalColor = readonly [number, number, number, number?];

/** A run of text in one style. */
export interface TerminalSpan {
  readonly text: string;
  readonly fg?: TerminalColor;
  readonly bg?: TerminalColor;
  /** A bitmask of {@link TextAttributes}. */
  readonly attributes?: number;
  /** The cells it takes (default: its characters' widths, wide ones counting 2). */
  readonly width?: number;
}

/** A terminal screen: `rows` lines of `cols` cells. */
export interface TerminalFrame {
  readonly cols: number;
  readonly rows: number;
  readonly lines: readonly { readonly spans: readonly TerminalSpan[] }[];
  /** The cursor's cell, drawn inverted when given. */
  readonly cursor?: { readonly x: number; readonly y: number; readonly visible?: boolean };
}

/** Span attributes, as terminal UI libraries number them. */
export const TextAttributes = {
  BOLD: 1,
  DIM: 2,
  ITALIC: 4,
  UNDERLINE: 8,
  BLINK: 16,
  INVERSE: 32,
  HIDDEN: 64,
  STRIKETHROUGH: 128,
} as const;

export interface TerminalRenderOptions {
  /** Pixels per font pixel (default 2: a cell is 16x32 pixels). */
  readonly scale?: number;
  /** Empty space around the screen, in font pixels (default 8). */
  readonly padding?: number;
  /** The colors of text and background where a span gives none. */
  readonly theme?: { readonly fg?: TerminalColor; readonly bg?: TerminalColor };
}

const CELL_W = 8;
const CELL_H = 16;
const DEFAULT_FG: TerminalColor = [222, 222, 222];
const DEFAULT_BG: TerminalColor = [18, 18, 22];

interface Glyph {
  /** 8 or 16. */
  readonly w: number;
  /** A row per font pixel row, most significant bit leftmost. */
  readonly rows: readonly number[];
}

let font: Map<number, Glyph> | undefined;

function glyphs(): Map<number, Glyph> {
  if (font !== undefined) return font;
  font = new Map();
  for (const entry of FONT_HEX.split(" ")) {
    if (entry.length < 4) continue;
    const cp = parseInt(entry.slice(0, 4), 16);
    const bits = entry.slice(4);
    const per = bits.length === 64 ? 4 : 2;
    const rows: number[] = [];
    for (let i = 0; i < bits.length; i += per) rows.push(parseInt(bits.slice(i, i + per), 16));
    font.set(cp, { w: per * 4, rows });
  }
  return font;
}

/** The cells a character takes: 0 (combining), 1 or 2 (wide). */
export function cellWidth(cp: number): 0 | 1 | 2 {
  if (cp === 0x200b || cp === 0x200c || cp === 0x200d || cp === 0x2060 || cp === 0xfeff) return 0;
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x1ab0 && cp <= 0x1aff) || (cp >= 0x20d0 && cp <= 0x20ff) || (cp >= 0xfe00 && cp <= 0xfe0f) || (cp >= 0xfe20 && cp <= 0xfe2f)) return 0;
  if (cp < 0x1100) return 1;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    cp === 0x231a || cp === 0x231b || (cp >= 0x23e9 && cp <= 0x23ec) || cp === 0x23f0 || cp === 0x23f3 ||
    cp === 0x25fd || cp === 0x25fe || cp === 0x2614 || cp === 0x2615 || (cp >= 0x2648 && cp <= 0x2653) ||
    cp === 0x267f || cp === 0x2693 || cp === 0x26a1 || cp === 0x26aa || cp === 0x26ab || cp === 0x26bd || cp === 0x26be ||
    cp === 0x26c4 || cp === 0x26c5 || cp === 0x26ce || cp === 0x26d4 || cp === 0x26ea || cp === 0x26f2 || cp === 0x26f3 ||
    cp === 0x26f5 || cp === 0x26fa || cp === 0x26fd || cp === 0x2705 || cp === 0x270a || cp === 0x270b || cp === 0x2728 ||
    cp === 0x274c || cp === 0x274e || (cp >= 0x2753 && cp <= 0x2755) || cp === 0x2757 || (cp >= 0x2795 && cp <= 0x2797) ||
    cp === 0x27b0 || cp === 0x27bf || cp === 0x2b1b || cp === 0x2b1c || cp === 0x2b50 || cp === 0x2b55 ||
    (cp >= 0x2e80 && cp <= 0x303e) || (cp >= 0x3041 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe30 && cp <= 0xfe4f) || (cp >= 0xff00 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) || (cp >= 0x1f900 && cp <= 0x1f9ff) || (cp >= 0x1f680 && cp <= 0x1f6ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function rgb(c: TerminalColor | undefined, under: readonly [number, number, number]): [number, number, number] {
  if (c === undefined) return [under[0], under[1], under[2]];
  const a = c[3] === undefined ? 255 : Math.max(0, Math.min(255, c[3]));
  const mix = (v: number, u: number) => Math.round((Math.max(0, Math.min(255, v)) * a + u * (255 - a)) / 255);
  return [mix(c[0], under[0]), mix(c[1], under[1]), mix(c[2], under[2])];
}

/** A rendered screen: `width * height * 3` bytes of RGB. */
export interface RenderedTerminal {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8Array;
}

/** Draws `frame` with the bitmap font. */
export function renderTerminalFrame(frame: TerminalFrame, options: TerminalRenderOptions = {}): RenderedTerminal {
  const s = Math.max(1, Math.floor(options.scale ?? 2));
  const pad = Math.max(0, Math.floor(options.padding ?? 8)) * s;
  const cols = Math.max(1, Math.floor(frame.cols));
  const rows = Math.max(1, Math.floor(frame.rows));
  const cw = CELL_W * s;
  const ch = CELL_H * s;
  const width = cols * cw + 2 * pad;
  const height = rows * ch + 2 * pad;
  const px = new Uint8Array(width * height * 3);
  const baseBg = rgb(options.theme?.bg ?? DEFAULT_BG, [0, 0, 0]);
  const baseFg = rgb(options.theme?.fg ?? DEFAULT_FG, baseBg);
  for (let i = 0; i < px.length; i += 3) {
    px[i] = baseBg[0];
    px[i + 1] = baseBg[1];
    px[i + 2] = baseBg[2];
  }
  const fill = (x0: number, y0: number, w: number, h: number, c: readonly number[]) => {
    for (let y = y0; y < y0 + h; y++) {
      let o = (y * width + x0) * 3;
      for (let x = 0; x < w; x++, o += 3) {
        px[o] = c[0]!;
        px[o + 1] = c[1]!;
        px[o + 2] = c[2]!;
      }
    }
  };
  const font = glyphs();
  const tofu: Glyph = { w: 8, rows: [0, 0, 0, 0x7e, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x42, 0x7e, 0, 0, 0] };
  const drawGlyph = (g: Glyph, x0: number, y0: number, cells: number, fg: readonly number[], attrs: number) => {
    const boxW = cells * CELL_W;
    // A wide glyph in one cell is squeezed; a narrow one in two is centered.
    const squeeze = g.w > boxW;
    const offset = squeeze ? 0 : Math.floor((boxW - g.w) / 2);
    const bold = (attrs & TextAttributes.BOLD) !== 0;
    const italic = (attrs & TextAttributes.ITALIC) !== 0;
    for (let r = 0; r < CELL_H; r++) {
      const bits = g.rows[r] ?? 0;
      if (bits === 0) continue;
      const slant = italic ? Math.floor((CELL_H - 1 - r) / 5) * s : 0;
      const gw = squeeze ? boxW : g.w;
      for (let c = 0; c < gw; c++) {
        const on = squeeze ? (bits >> (g.w - 1 - 2 * c)) & 3 : (bits >> (g.w - 1 - c)) & 1;
        if (on === 0) continue;
        const x = x0 + (offset + c) * s + slant;
        const w = bold ? s + Math.max(1, s >> 1) : s;
        fill(Math.min(x, width - w), y0 + r * s, w, s, fg);
      }
    }
  };
  frame.lines.slice(0, rows).forEach((line, row) => {
    let col = 0;
    const y0 = pad + row * ch;
    for (const span of line.spans) {
      if (col >= cols) break;
      const attrs = span.attributes ?? 0;
      let bg = rgb(span.bg, baseBg);
      let fg = span.fg === undefined ? baseFg : rgb(span.fg, bg);
      if ((attrs & TextAttributes.INVERSE) !== 0) [fg, bg] = [bg, fg];
      if ((attrs & TextAttributes.DIM) !== 0) fg = [0, 1, 2].map((i) => Math.round((fg[i]! + bg[i]!) / 2)) as [number, number, number];
      const start = col;
      const limit = span.width === undefined ? cols : Math.min(cols, start + Math.max(0, Math.floor(span.width)));
      const chars: [number, number, number][] = [];
      for (const chr of span.text) {
        const cp = chr.codePointAt(0)!;
        const w = cellWidth(cp);
        if (w === 0) continue;
        if (col + w > limit) break;
        chars.push([cp, col, w]);
        col += w;
      }
      if (span.width !== undefined) col = limit;
      const x0 = pad + start * cw;
      const sameBg = bg[0] === baseBg[0] && bg[1] === baseBg[1] && bg[2] === baseBg[2];
      if (!sameBg && col > start) fill(x0, y0, (col - start) * cw, ch, bg);
      if ((attrs & TextAttributes.HIDDEN) !== 0) continue;
      for (const [cp, at, w] of chars) {
        if (cp === 0x20) continue;
        const g = font.get(cp) ?? font.get(0xfffd) ?? tofu;
        drawGlyph(g, pad + at * cw, y0, w, fg, attrs);
      }
      if ((attrs & TextAttributes.UNDERLINE) !== 0 && col > start) fill(x0, y0 + 14 * s, (col - start) * cw, s, fg);
      if ((attrs & TextAttributes.STRIKETHROUGH) !== 0 && col > start) fill(x0, y0 + 8 * s, (col - start) * cw, s, fg);
    }
  });
  const cur = frame.cursor;
  if (cur !== undefined && cur.visible !== false && cur.x >= 0 && cur.y >= 0 && cur.x < cols && cur.y < rows) {
    const x0 = pad + Math.floor(cur.x) * cw;
    const y0 = pad + Math.floor(cur.y) * ch;
    for (let y = y0; y < y0 + ch; y++) {
      for (let x = x0, o = (y * width + x0) * 3; x < x0 + cw; x++, o += 3) {
        px[o] = 255 - px[o]!;
        px[o + 1] = 255 - px[o + 1]!;
        px[o + 2] = 255 - px[o + 2]!;
      }
    }
  }
  return { width, height, pixels: px };
}

/** `frame` drawn as a PNG. */
export function terminalFramePng(frame: TerminalFrame, options: TerminalRenderOptions = {}): { readonly png: Uint8Array; readonly width: number; readonly height: number } {
  const r = renderTerminalFrame(frame, options);
  return { png: encodePng(r.width, r.height, r.pixels, 3), width: r.width, height: r.height };
}

/** A terminal screen captured at `tNs`. */
interface Capture {
  readonly tNs: string;
  readonly frame: TerminalFrame;
  readonly label?: string;
}

/** Records a terminal UI's screens as a `frame-series` of PNGs. */
export interface TerminalSpanRecorder {
  /** Whether tear is recording (the host got a `recordDir`); if not, every call does nothing. */
  readonly enabled: boolean;
  /** Screens captured and not yet written. */
  readonly pending: number;
  /**
   * Keeps a copy of the screen at `tNs` (in memory: no I/O, nothing the trial sees). A screen
   * the same as the last one captured is skipped.
   */
  capture(tNs: Nanos, frame: TerminalFrame, label?: string): void;
  /** Draws every screen as a PNG and writes the series; `undefined` when not recording. */
  finish(): Promise<FrameSeriesSummary | undefined>;
  /** `finish`, synchronously. */
  finishSync(): FrameSeriesSummary | undefined;
}

/** Where a screen lands in the series: its `seq`, `tNs` and label. */
export interface TerminalFrameMeta {
  readonly seq: number;
  readonly tNs: string;
  readonly label?: string;
}

export interface TerminalSpanRecorderOptions extends FrameSeriesOptions, TerminalRenderOptions {
  /**
   * Draws a screen as a PNG in place of the built-in bitmap font (`scale`, `padding` and `theme`
   * are then unused): the PNG's bytes, its size read from its header, or the bytes with their size.
   * Called by `finish()` (or as the process exits) for each screen, in order.
   */
  readonly render?: (frame: TerminalFrame, meta: TerminalFrameMeta) => Uint8Array | { readonly png: Uint8Array; readonly width: number; readonly height: number };
}

function copyFrame(f: TerminalFrame): TerminalFrame {
  return {
    cols: f.cols,
    rows: f.rows,
    lines: f.lines.map((l) => ({
      spans: l.spans.map((s) => ({
        text: s.text,
        ...(s.fg === undefined ? {} : { fg: [...s.fg] as unknown as TerminalColor }),
        ...(s.bg === undefined ? {} : { bg: [...s.bg] as unknown as TerminalColor }),
        ...(s.attributes === undefined ? {} : { attributes: s.attributes }),
        ...(s.width === undefined ? {} : { width: s.width }),
      })),
    })),
    ...(f.cursor === undefined ? {} : { cursor: { ...f.cursor } }),
  };
}

/**
 * A recorder writing into `recordDir` (`ctx.recordDir`): a no-op when it's `undefined`.
 *
 * ```ts
 * const rec = createTerminalSpanRecorder(ctx.recordDir, { node: ctx.node });
 * rec.capture(nowNs, { cols, rows, lines }, "typed hi"); // after each action
 * await rec.finish(); // in the host's stop(): frames/0000.png..., frames.jsonl, artifacts.json
 * ```
 *
 * Call `finish()` from the host's `stop`. A process that exits without it (a host with no `stop`
 * hook, or one `env.restart` stopped) saves its screens to `<name>.pending.jsonl` and draws them
 * as it exits; if it's killed first, the next process's `finish` draws them.
 */
export function createTerminalSpanRecorder(recordDir: string | undefined, options: TerminalSpanRecorderOptions = {}): TerminalSpanRecorder {
  const name = checkName(options.name ?? "frames");
  const node = options.node ?? defaultNode();
  const look: TerminalRenderOptions = {
    ...(options.scale === undefined ? {} : { scale: options.scale }),
    ...(options.padding === undefined ? {} : { padding: options.padding }),
    ...(options.theme === undefined ? {} : { theme: options.theme }),
  };
  const custom = options.render;
  const draw = (frame: TerminalFrame, meta: TerminalFrameMeta): { png: Uint8Array; width: number; height: number } => {
    if (custom === undefined) return terminalFramePng(frame, look);
    const out = custom(frame, meta);
    const png = out instanceof Uint8Array ? out : out.png;
    const size = pngSize(png);
    if (size === undefined) throw new TypeError(`render: frame ${meta.seq} is not a PNG`);
    const dims = out instanceof Uint8Array ? size : { width: out.width, height: out.height };
    // A copy: a renderer may reuse one buffer for every screen.
    return { png: png.slice(), width: sizeOf("width", dims.width), height: sizeOf("height", dims.height) };
  };
  let captures: Capture[] = [];
  let last = "";
  let listening = false;
  const pendingFile = () => join(recordDir!, `${name}.pending.jsonl`);
  // A process that exits without finishing (a host with no stop hook, or one `env.restart`
  // stopped) first saves its screens, which is quick, then draws them. Stopped before it's done, it
  // leaves them saved, and the next `finish` (this trial's next process) draws them.
  const onExit = (): void => {
    listening = false;
    if (captures.length > 0) {
      mkdirSync(recordDir!, { recursive: true });
      appendFileSync(pendingFile(), captures.map((c) => JSON.stringify(c)).join("\n") + "\n");
      captures = [];
    } else if (!existsSync(pendingFile())) {
      return;
    }
    try {
      flush();
    } catch {
      // Left saved for the next finish.
    }
  };
  const listen = (): void => {
    if (!listening) {
      addTearListener("exit", onExit, { once: true });
      listening = true;
    }
  };
  if (recordDir !== undefined) {
    claimSeries(recordDir, name, () => {
      captures = [];
      last = "";
      if (listening) {
        removeTearListener("exit", onExit);
        listening = false;
      }
    });
    // Screens an earlier process of the trial saved but didn't draw (killed at `env.restart`):
    // drawn as this one exits, even if it captures none of its own.
    if (existsSync(pendingFile())) listen();
  }
  const flush = (): FrameSeriesSummary | undefined => {
    if (recordDir === undefined) return undefined;
    let all = captures;
    const earlier = pendingFile();
    const saved = existsSync(earlier);
    if (saved) {
      const before = readFileSync(earlier, "utf8")
        .split("\n")
        .filter((l) => l.trim() !== "")
        .map((l) => JSON.parse(l) as Capture);
      all = [...before, ...all];
    }
    const first = custom === undefined ? 0 : written(recordDir, name).seq;
    const images: PendingImage[] = all.map((c, i) => {
      const label = c.label === undefined ? {} : { label: c.label };
      const { png, width, height } = draw(c.frame, { seq: first + i, tNs: c.tNs, ...label });
      return { tNs: c.tNs, bytes: png, format: "png", w: width, h: height, ...label };
    });
    // Drawn before they're let go, so a render that throws loses nothing.
    captures = [];
    if (listening) {
      removeTearListener("exit", onExit);
      listening = false;
    }
    // The index is written last, so a series cut short is drawn again, not counted twice.
    const summary = writeSeries(recordDir, name, node, images);
    if (saved) rmSync(earlier, { force: true });
    return summary;
  };
  return {
    enabled: recordDir !== undefined,
    get pending() {
      return captures.length;
    },
    capture(tNs, frame, label) {
      if (recordDir === undefined) return;
      const at = nanos(tNs);
      const copy = copyFrame(frame);
      const key = JSON.stringify(copy);
      if (key === last) return;
      last = key;
      if (process.env["TEAR_RECORD_STREAM"] === "1") {
        const seq = written(recordDir, name).seq;
        const lbl = label === undefined ? {} : { label };
        const { png, width, height } = draw(copy, { seq, tNs: at, ...lbl });
        writeSeries(recordDir, name, node, [{ tNs: at, bytes: png, format: "png", w: width, h: height, ...lbl }]);
        return;
      }
      captures.push({ tNs: at, frame: copy, ...(label === undefined ? {} : { label }) });
      listen();
    },
    finish: async () => flush(),
    finishSync: flush,
  };
}

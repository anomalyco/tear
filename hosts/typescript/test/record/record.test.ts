/**
 * `@tear/host/record`: the `frame-series` recorders. A terminal's styled spans become real,
 * colored PNGs of the right size when the recorder finishes; screenshots a host already has are
 * written as they are; both write `frames.jsonl` and `artifacts.json`, do nothing without a
 * `recordDir`, and continue a series an earlier process of the trial left (`env.restart`).
 * `js()` and `effectHost` contexts hand the host its `recordDir`.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateSync } from "node:zlib";
import { Effect } from "effect";
import { js, type JsContext } from "../../src/js/index.ts";
import { effectHost } from "../../src/effect/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import {
  createFrameSeriesRecorder,
  createTerminalSpanRecorder,
  encodePng,
  FRAME_SERIES_MIME,
  pngSize,
  type TerminalFrame,
  terminalFramePng,
  TextAttributes,
} from "../../src/record/index.ts";
import { Driver } from "../effect-system/helpers.ts";
import { drive, ok } from "../js/helpers.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "tear-record-"));
  dirs.push(d);
  return d;
}

/** A PNG's size and RGB(A) pixels (8-bit, unfiltered rows, as encodePng writes them). */
function decodePng(bytes: Uint8Array): { width: number; height: number; channels: number; px: Uint8Array } {
  expect([...bytes.subarray(0, 8)]).toEqual([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 8;
  let width = 0;
  let height = 0;
  let channels = 0;
  const idat: Uint8Array[] = [];
  while (at < bytes.length) {
    const len = view.getUint32(at);
    const type = String.fromCharCode(...bytes.subarray(at + 4, at + 8));
    const data = bytes.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") {
      width = view.getUint32(at + 8);
      height = view.getUint32(at + 12);
      expect(data[8]).toBe(8);
      channels = data[9] === 6 ? 4 : 3;
    }
    if (type === "IDAT") idat.push(data);
    at += 12 + len;
  }
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  expect(raw.length).toBe((stride + 1) * height);
  const px = new Uint8Array(stride * height);
  for (let y = 0; y < height; y++) {
    expect(raw[y * (stride + 1)]).toBe(0);
    px.set(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)), y * stride);
  }
  return { width, height, channels, px };
}

function countColor(img: ReturnType<typeof decodePng>, rgb: readonly number[]): number {
  let n = 0;
  for (let i = 0; i < img.px.length; i += img.channels) if (img.px[i] === rgb[0] && img.px[i + 1] === rgb[1] && img.px[i + 2] === rgb[2]) n++;
  return n;
}

const RED = [255, 0, 0] as const;
const GREEN_BG = [0, 128, 0] as const;

function screen(text: string, extra = ""): TerminalFrame {
  return {
    cols: 20,
    rows: 3,
    lines: [
      { spans: [{ text: "┌" + "─".repeat(18) + "┐" }] },
      { spans: [{ text: "│" }, { text, fg: RED, attributes: TextAttributes.BOLD }, { text: extra, bg: GREEN_BG }] },
      { spans: [{ text: "└" + "─".repeat(18) + "┘" }] },
    ],
  };
}

describe("encodePng", () => {
  test("writes a PNG that decodes to the same pixels", () => {
    const px = Uint8Array.from([255, 0, 0, 255, 0, 255, 0, 128, 0, 0, 255, 255, 9, 9, 9, 0]);
    const img = decodePng(encodePng(2, 2, px, 4));
    expect([img.width, img.height, img.channels]).toEqual([2, 2, 4]);
    expect([...img.px]).toEqual([...px]);
    expect(() => encodePng(2, 2, px, 3)).toThrow(/expected 12 bytes/);
  });
});

describe("TerminalSpanRecorder", () => {
  test("draws each captured screen as a colored PNG and writes the series", async () => {
    const dir = tmp();
    const rec = createTerminalSpanRecorder(dir, { node: "tui" });
    expect(rec.enabled).toBe(true);
    const t0 = 1_767_225_600_000_000_000n;
    rec.capture(t0, screen("boot"), "boot");
    rec.capture(t0 + 1n, screen("boot"), "same screen");
    rec.capture(t0 + 2_000_000_000n, screen("typed hi", " ok"), "typed");
    expect(rec.pending).toBe(2);
    expect(readdirSync(dir)).toEqual([]);
    const summary = await rec.finish();
    expect(summary).toEqual({ node: "tui", path: "frames.jsonl", frames: 2, width: 352, height: 128 });

    const lines = readFileSync(join(dir, "frames.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toEqual([
      { seq: 0, tNs: "1767225600000000000", file: "frames/0000.png", w: 352, h: 128, label: "boot" },
      { seq: 1, tNs: "1767225602000000000", file: "frames/0001.png", w: 352, h: 128, label: "typed" },
    ]);
    expect(JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"))).toEqual([
      { node: "tui", kind: "frame-series", mime: FRAME_SERIES_MIME, path: "frames.jsonl", meta: { width: 352, height: 128, frames: 2 } },
    ]);
    const first = decodePng(readFileSync(join(dir, "frames/0000.png")));
    const second = decodePng(readFileSync(join(dir, "frames/0001.png")));
    expect([first.width, first.height]).toEqual([352, 128]);
    // Red text, more of it once more is typed, and the green background only on the second.
    expect(countColor(first, RED)).toBeGreaterThan(100);
    expect(countColor(second, RED)).toBeGreaterThan(countColor(first, RED));
    expect(countColor(first, GREEN_BG)).toBe(0);
    expect(countColor(second, GREEN_BG)).toBeGreaterThan(3 * 16 * 32 * 0.5);
  });

  test("glyphs are drawn from the bitmap font: box drawing, an unknown character as a placeholder", () => {
    const frame: TerminalFrame = { cols: 3, rows: 1, lines: [{ spans: [{ text: "─A", fg: [255, 255, 255] }] }] };
    const img = decodePng(terminalFramePng(frame, { scale: 1, padding: 0 }).png);
    expect([img.width, img.height]).toEqual([24, 16]);
    const row = (y: number, x0: number) => [...Array(8).keys()].map((x) => (img.px[(y * 24 + x0 + x) * 3] === 255 ? "#" : ".")).join("");
    // "─" is a full-width line, so borders join from cell to cell.
    expect([...Array(16).keys()].filter((y) => row(y, 0) === "########").length).toBeGreaterThan(0);
    expect(row(3, 8)).not.toBe("........");
    expect(row(0, 16)).toBe("........");
  });

  test("arrows and ellipses common in TUI hints are real glyphs, not the placeholder", () => {
    const cell = (text: string) => {
      const img = decodePng(terminalFramePng({ cols: 1, rows: 1, lines: [{ spans: [{ text, fg: [255, 255, 255] }] }] }, { scale: 1, padding: 0 }).png);
      return [...Array(16).keys()].map((y) => [...Array(8).keys()].map((x) => (img.px[(y * 8 + x) * 3] === 255 ? "#" : ".")).join(""));
    };
    const placeholder = cell("\u{e0b0}");
    for (const text of ["⇆", "⋯"]) {
      const glyph = cell(text);
      expect(glyph.join("")).toContain("#");
      expect(glyph).not.toEqual(placeholder);
    }
    // Three dots on the middle line, as against "…" on the baseline.
    expect(cell("⋯").findIndex((r) => r.includes("#"))).toBeLessThan(cell("…").findIndex((r) => r.includes("#")));
  });

  test("a custom render draws each screen, with its seq, tNs and label, across an env.restart", async () => {
    const dir = tmp();
    const script = `
      import { createTerminalSpanRecorder, encodePng } from ${JSON.stringify(join(import.meta.dir, "../../src/record/index.ts"))};
      const rec = createTerminalSpanRecorder(process.env.REC_DIR, {
        node: "tui",
        render: (frame, meta) => ({ png: encodePng(7, 2, new Uint8Array(7 * 2 * 3).fill(meta.seq + 1), 3), width: 7, height: 2 }),
      });
      rec.capture(5n, { cols: 4, rows: 1, lines: [{ spans: [{ text: "old" }] }] }, "before restart");
    `;
    const proc = Bun.spawnSync(["bun", "-e", script], { stderr: "pipe", env: { ...process.env, REC_DIR: dir } });
    expect(proc.exitCode).toBe(0);
    expect(proc.stderr.toString()).toBe("");
    // A screen the next process's finish draws: saved by a process killed before drawing it.
    const saved = { tNs: "7", frame: { cols: 4, rows: 1, lines: [{ spans: [{ text: "saved" }] }] }, label: "saved" };
    writeFileSync(join(dir, "frames.pending.jsonl"), JSON.stringify(saved) + "\n");

    const calls: [TerminalFrame, unknown][] = [];
    const pngs: Uint8Array[] = [];
    const rec = createTerminalSpanRecorder(dir, {
      node: "tui",
      scale: 3,
      render: (frame, meta) => {
        calls.push([frame, meta]);
        const png = encodePng(5, 3, new Uint8Array(5 * 3 * 4).fill(40 + meta.seq), 4);
        pngs.push(png);
        return png;
      },
    });
    const mine: TerminalFrame = { cols: 4, rows: 1, lines: [{ spans: [{ text: "new", fg: RED }] }] };
    rec.capture(9n, mine, "after restart");
    rec.capture(10n, mine, "same screen");
    rec.capture(11n, screen("x"));
    expect(calls).toEqual([]);
    expect(await rec.finish()).toEqual({ node: "tui", path: "frames.jsonl", frames: 4, width: 7, height: 3 });
    expect(calls).toEqual([
      [saved.frame, { seq: 1, tNs: "7", label: "saved" }],
      [mine, { seq: 2, tNs: "9", label: "after restart" }],
      [screen("x"), { seq: 3, tNs: "11" }],
    ]);
    expect(existsSync(join(dir, "frames.pending.jsonl"))).toBe(false);
    const lines = readFileSync(join(dir, "frames.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines.map((l) => [l.seq, l.tNs, l.w, l.h, l.label])).toEqual([
      [0, "5", 7, 2, "before restart"],
      [1, "7", 5, 3, "saved"],
      [2, "9", 5, 3, "after restart"],
      [3, "11", 5, 3, undefined],
    ]);
    expect(decodePng(readFileSync(join(dir, lines[0].file))).px[0]).toBe(1);
    lines.slice(1).forEach((l, i) => expect(readFileSync(join(dir, l.file))).toEqual(Buffer.from(pngs[i]!)));
  });

  test("a custom render must return a PNG, and the screens wait for one that does", async () => {
    const dir = tmp();
    let bad = true;
    const rec = createTerminalSpanRecorder(dir, { node: "tui", render: () => (bad ? new Uint8Array([1, 2, 3]) : encodePng(2, 2, new Uint8Array(12), 3)) });
    rec.capture(1n, screen("x"));
    expect(() => rec.finishSync()).toThrow(/render: frame 0 is not a PNG/);
    expect(rec.pending).toBe(1);
    expect(existsSync(join(dir, "frames.jsonl"))).toBe(false);
    bad = false;
    expect(rec.finishSync()).toEqual({ node: "tui", path: "frames.jsonl", frames: 1, width: 2, height: 2 });
  });

  test("a custom render's PNG must start with a real IHDR of a non-empty image, in either shape", () => {
    const good = encodePng(2, 2, new Uint8Array(12), 3);
    const notIhdr = good.slice();
    notIhdr.set([0x43, 0x67, 0x42, 0x49], 12); // "CgBI", as Apple's PNGs start
    const zeroWide = good.slice();
    zeroWide.set([0, 0, 0, 0], 16);
    const zeroHigh = good.slice();
    zeroHigh.set([0, 0, 0, 0], 20);
    const bare = Uint8Array.of(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new Uint8Array(16));
    expect(pngSize(good)).toEqual({ width: 2, height: 2 });
    for (const png of [notIhdr, zeroWide, zeroHigh, bare]) {
      expect(pngSize(png)).toBeUndefined();
      for (const shape of [png, { png, width: 10, height: 10 }]) {
        const rec = createTerminalSpanRecorder(tmp(), { node: "tui", render: () => shape });
        rec.capture(1n, screen("x"));
        expect(() => rec.finishSync()).toThrow(/render: frame 0 is not a PNG/);
        expect(rec.pending).toBe(1);
      }
    }
  });

  test("a custom render may reuse one output buffer for every screen", () => {
    const dir = tmp();
    const pngs = [1, 2, 3].map((v) => encodePng(3, 3, new Uint8Array(27).fill(v * 50), 3));
    expect(new Set(pngs.map((p) => p.length)).size).toBe(1);
    const shared = new Uint8Array(pngs[0]!.length);
    const rec = createTerminalSpanRecorder(dir, {
      node: "tui",
      render: (_frame, meta) => {
        shared.set(pngs[meta.seq]!);
        return shared;
      },
    });
    ["a", "b", "c"].forEach((t, i) => rec.capture(BigInt(i), screen(t)));
    expect(rec.finishSync()?.frames).toBe(3);
    const lines = readFileSync(join(dir, "frames.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    lines.forEach((l, i) => expect(readFileSync(join(dir, l.file))).toEqual(Buffer.from(pngs[i]!)));
  });

  test("does nothing without a recordDir", async () => {
    const rec = createTerminalSpanRecorder(undefined);
    rec.capture(1n, screen("x"));
    expect([rec.enabled, rec.pending]).toEqual([false, 0]);
    expect(await rec.finish()).toBeUndefined();
  });

  test("a process that exits without finishing draws its screens as it exits, its directory made", async () => {
    const dir = join(tmp(), "not", "made", "yet");
    const script = `
      import { createTerminalSpanRecorder } from ${JSON.stringify(join(import.meta.dir, "../../src/record/index.ts"))};
      const rec = createTerminalSpanRecorder(process.env.REC_DIR, { node: "tui" });
      rec.capture(5n, { cols: 4, rows: 1, lines: [{ spans: [{ text: "old", fg: [255, 0, 0] }] }] }, "before restart");
    `;
    const proc = Bun.spawnSync(["bun", "-e", script], { stderr: "pipe", env: { ...process.env, REC_DIR: dir } });
    expect(proc.exitCode).toBe(0);
    expect(proc.stderr.toString()).toBe("");
    expect(existsSync(join(dir, "frames.pending.jsonl"))).toBe(false);
    const drawn = readFileSync(join(dir, "frames.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(drawn.map((f) => f.label)).toEqual(["before restart"]);
    expect(countColor(decodePng(readFileSync(join(dir, drawn[0].file))), RED)).toBeGreaterThan(0);
    expect(JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"))[0].meta.frames).toBe(1);
    // The next process of the trial continues the series.
    const rec = createTerminalSpanRecorder(dir, { node: "tui" });
    rec.capture(9n, { cols: 4, rows: 1, lines: [{ spans: [{ text: "new" }] }] }, "after restart");
    expect((await rec.finish())?.frames).toBe(2);
    const labels = readFileSync(join(dir, "frames.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).label);
    expect(labels).toEqual(["before restart", "after restart"]);
  });

  test("screens a process saved but was killed before drawing are drawn by the next finish", async () => {
    const dir = tmp();
    const saved = { tNs: "5", frame: { cols: 4, rows: 1, lines: [{ spans: [{ text: "old" }] }] }, label: "saved" };
    writeFileSync(join(dir, "frames.pending.jsonl"), JSON.stringify(saved) + "\n");
    const rec = createTerminalSpanRecorder(dir, { node: "tui" });
    rec.capture(9n, { cols: 4, rows: 1, lines: [{ spans: [{ text: "new" }] }] }, "mine");
    expect((await rec.finish())?.frames).toBe(2);
    expect(existsSync(join(dir, "frames.pending.jsonl"))).toBe(false);
    expect(readFileSync(join(dir, "frames.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l).label)).toEqual(["saved", "mine"]);
  });

  test("times are never negative, and frames have a size", () => {
    const rec = createTerminalSpanRecorder(tmp());
    expect(() => rec.capture(-1n, screen("x"))).toThrow(/>= 0/);
    expect(() => rec.capture(-1, screen("x"))).toThrow(/>= 0/);
    expect(() => rec.capture("-1", screen("x"))).toThrow(/decimal digits/);
    const frames = createFrameSeriesRecorder(tmp());
    expect(() => frames.pushImage(1n, new Uint8Array([1]), { format: "webp", width: 0, height: 4 })).toThrow(/width is a whole number/);
    expect(() => frames.pushImage(1n, new Uint8Array([1]), { format: "webp", width: 3, height: 1.5 })).toThrow(/height is a whole number/);
    expect(() => frames.pushPng(-5n, encodePng(1, 1, new Uint8Array(4), 4))).toThrow(/>= 0/);
  });
});

describe("FrameSeriesRecorder", () => {
  test("writes pushed screenshots as they are, continuing an earlier process's series", async () => {
    const dir = tmp();
    const png = encodePng(3, 2, new Uint8Array(3 * 2 * 4).fill(200), 4);
    const a = createFrameSeriesRecorder(dir, { node: "web" });
    a.pushPng(10n, png, { label: "home" });
    expect(await a.finish()).toEqual({ node: "web", path: "frames.jsonl", frames: 1, width: 3, height: 2 });
    const b = createFrameSeriesRecorder(dir, { node: "web" });
    b.pushImage("20", new Uint8Array([1, 2, 3]), { format: "webp", width: 5, height: 4, label: "cart" });
    expect(await b.finish()).toEqual({ node: "web", path: "frames.jsonl", frames: 2, width: 5, height: 4 });
    expect(readFileSync(join(dir, "frames/0000.png"))).toEqual(Buffer.from(png));
    expect([...readFileSync(join(dir, "frames/0001.webp"))]).toEqual([1, 2, 3]);
    expect(readFileSync(join(dir, "frames.jsonl"), "utf8")).toBe(
      '{"seq":0,"tNs":"10","file":"frames/0000.png","w":3,"h":2,"label":"home"}\n{"seq":1,"tNs":"20","file":"frames/0001.webp","w":5,"h":4,"label":"cart"}\n',
    );
    const artifacts = JSON.parse(readFileSync(join(dir, "artifacts.json"), "utf8"));
    expect(artifacts).toHaveLength(1);
    expect(artifacts[0].meta).toEqual({ width: 5, height: 4, frames: 2 });
  });

  test("does nothing without a recordDir, and refuses what isn't a PNG", async () => {
    const off = createFrameSeriesRecorder(undefined);
    off.pushPng(1n, new Uint8Array([1]));
    expect(await off.finish()).toBeUndefined();
    const on = createFrameSeriesRecorder(tmp());
    expect(() => on.pushPng(1n, new Uint8Array([1, 2, 3]))).toThrow(/not a PNG/);
  });
});

describe("recordDir in a host's context", () => {
  test("a js() host records its screens into ctx.recordDir and writes them in stop()", async () => {
    const dir = tmp();
    const h = drive(
      js<{ ctx: JsContext; text: string; rec: ReturnType<typeof createTerminalSpanRecorder> }, { kind: "type"; text: string }, string>({
        runtime: builtins(),
        start: (ctx) => ({ ctx, text: "", rec: createTerminalSpanRecorder(ctx.recordDir, { node: ctx.node }) }),
        act: (app, a) => {
          app.text += a.text;
          app.rec.capture(BigInt(Date.now()) * 1_000_000n, screen(app.text), `typed ${a.text}`);
          return app.text;
        },
        observe: (app) => app.ctx.recordDir ?? "none",
        stop: (app) => app.rec.finish().then(() => undefined),
      }),
      "tui",
    );
    ok(await h.open({ recordDir: dir }));
    expect(ok(await h.settle()).result).toBe(dir);
    ok(await h.act({ kind: "type", text: "hi" }));
    ok(await h.act({ kind: "type", text: "!" }));
    ok(await h.close());
    const lines = readFileSync(join(dir, "frames.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    // Stamped with tear's virtual clock, as the app's Date.now() reads it.
    expect(lines.map((l) => [l.tNs, l.label])).toEqual([
      ["1767225600000000000", "typed hi"],
      ["1767225600000000000", "typed !"],
    ]);
    expect(decodePng(readFileSync(join(dir, lines[1].file))).width).toBe(352);

    ok(await h.open({}));
    expect(ok(await h.settle()).result).toBe("none");
    ok(await h.close());
  });

  test("an effectHost's context and layers carry it, undefined when tear isn't recording", async () => {
    const seen: Record<string, string | undefined> = {};
    const node = effectHost({
      env: (ctx) => {
        seen["ctx"] = ctx.recordDir;
        return {};
      },
      layer: (tear) => {
        seen["layers"] = tear.recordDir;
        return tear.runtime;
      },
      observe: () => Effect.succeed(0),
    });
    const d = new Driver(node, "server");
    try {
      const r = await d.open({ recordDir: "/tmp/opencode/rec/server" });
      if (!r.ok) throw new Error(r.error.message);
      expect(seen).toEqual({ ctx: "/tmp/opencode/rec/server", layers: "/tmp/opencode/rec/server" });
    } finally {
      await d.close();
    }
    const plain = new Driver(node, "server");
    try {
      const r = await plain.open();
      if (!r.ok) throw new Error(r.error.message);
      expect(seen).toEqual({ ctx: undefined, layers: undefined });
    } finally {
      await plain.close();
    }
  });
});

/**
 * `@tear/host/record`: recording a trial as a `frame-series` (images tagged with tear's virtual
 * clock) under `tear test --record <DIR>`, the one format `tear view` plays and exports to video,
 * whatever drew the frames.
 *
 * - {@link createFrameSeriesRecorder}: a host that has images already (a browser's, an Electron
 *   window's or a canvas's screenshots) pushes them as PNG, WebP or JPEG.
 * - {@link createTerminalSpanRecorder}: a terminal UI's host captures its screen as styled spans
 *   during the trial, and they're drawn as PNGs when it finishes.
 *
 * Both do nothing when the host's `recordDir` is `undefined` (tear isn't recording), keep what
 * they capture in memory while the trial runs, and write it with plain synchronous file calls in
 * `finish()` (call it from the host's `stop`), so recording changes nothing about the trial.
 * Importing this module does nothing by itself.
 */
export {
  type ArtifactEntry,
  createFrameSeriesRecorder,
  declareArtifact,
  FRAME_SERIES_MIME,
  type FrameRecord,
  type FrameSeriesOptions,
  type FrameSeriesRecorder,
  type FrameSeriesSummary,
  type ImageFormat,
  type Nanos,
} from "./frames.ts";
export {
  cellWidth,
  createTerminalSpanRecorder,
  renderTerminalFrame,
  type RenderedTerminal,
  type TerminalColor,
  type TerminalFrame,
  type TerminalFrameMeta,
  type TerminalRenderOptions,
  type TerminalSpan,
  type TerminalSpanRecorder,
  type TerminalSpanRecorderOptions,
  terminalFramePng,
  TextAttributes,
} from "./terminal.ts";
export { encodePng, pngSize } from "./png.ts";

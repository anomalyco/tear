/**
 * A counter that records its frames into ctx.recordDir, for single-host --record. It has no
 * close hook: its frames reach the disk as the host process exits, once tear drops it.
 */

import { assert, choice, host, test } from "@tear/mbt";
import { createFrameSeriesRecorder, encodePng, type FrameSeriesRecorder } from "@tear/host/record";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

type Act = { op: "Inc" };
interface App {
  count: number;
  rec: FrameSeriesRecorder;
}
interface State {
  count: number;
}

const W = 8;
const H = 6;
const paint = (shade: number) => encodePng(W, H, new Uint8Array(W * H * 3).fill(shade), 3);

// Opens of each kind in this process, written out of band when recording: a warm host serves
// every trial, so this shows which trials got a recordDir.
let plainOpens = 0;
let recordedOpens = 0;

const recordingHost = host<App, Act, { count: number }, { count: number }>({
  clock: "virtual",
  open(ctx) {
    if (ctx.recordDir === undefined) {
      plainOpens += 1;
    } else {
      recordedOpens += 1;
      writeFileSync(join(ctx.recordDir, "opens.json"), JSON.stringify({ plain: plainOpens, recorded: recordedOpens }));
    }
    const rec = createFrameSeriesRecorder(ctx.recordDir, { node: "host" });
    rec.pushPng(ctx.clock!.nowNs(), paint(0), { width: W, height: H, label: "boot" });
    return { count: 0, rec };
  },
  async act(app, _action, ctx) {
    app.count += 1;
    await ctx.clock!.advanceMs(100);
    app.rec.pushPng(ctx.clock!.nowNs(), paint(app.count * 40), { width: W, height: H, label: `act ${app.count}` });
    return { count: app.count };
  },
  observe: (app) => ({ count: app.count }),
});

export default test<Act, State>({
  id: "recording-ts",
  description: "a counter that records a frame after every step",
  maxSteps: 3,
  hosts: { host: recordingHost },
  state: () => ({ count: 0 }),
  choices: () => [choice({ op: "Inc" })],
  act(w, action) {
    w.hosts.host.send(action);
    w.state.count += 1;
  },
  check(w) {
    assert(w.apps.host.count === w.state.count, "count-agrees");
  },
});

/**
 * Two `js()` platforms with trials open at once in one process: the snapshot is taken at the first
 * open and restored at the last close, and tear's runtime listeners survive the restore. Opens A
 * then B in both runs and varies only which closes first; also checks overlapping `env` options.
 */
import { writeFileSync } from "node:fs";
import { js } from "../../../../src/js/index.ts";
import { builtins } from "../../../../src/builtins/index.ts";
import type { SystemOpenRequest } from "../../../../src/system/index.ts";
import { TEAR_EPOCH_NS } from "../../../../src/system/index.ts";
import { captureProcessState, diffProcessState } from "./state.ts";

const resultFile = process.argv[2]!;
const g = globalThis as unknown as Record<string, unknown>;
g.__overlapHost = "host";
const hostListener = () => {};
process.on("tear-overlap-host", hostListener);

interface OverlapApp {
  check(): unknown;
}

function platform(tag: string, env?: () => Record<string, string>) {
  return js<OverlapApp, unknown>({
    runtime: builtins(),
    ...(env === undefined ? {} : { env }),
    start: () => {
      g[`__overlap${tag}`] = tag;
      process.env[`OVERLAP_${tag}`] = tag;
      process.on(`tear-overlap-${tag}`, () => {});
      return {
        check: () => ({
          tag,
          global: g[`__overlap${tag}`] ?? null,
          env: process.env[`OVERLAP_${tag}`] ?? null,
          listener: process.listenerCount(`tear-overlap-${tag}`),
          hostGlobal: g.__overlapHost ?? null,
          hostListener: process.listenerCount("tear-overlap-host"),
          unhandled: process.listenerCount("unhandledRejection"),
          handled: process.listenerCount("rejectionHandled"),
        }),
      };
    },
    act: (app) => app.check(),
    observe: () => null,
  });
}

function openRequest(node: string): SystemOpenRequest {
  return {
    op: "open",
    seed: 1n,
    nowNs: TEAR_EPOCH_NS,
    nodes: [node],
    urls: {},
    dataDir: "/tmp/opencode/tear-bun-trial",
    bug: null,
    restart: false,
  };
}

async function run(order: "ab" | "ba") {
  const baseline = captureProcessState();
  const a = platform("A");
  const b = platform("B");
  const da = a.dispatcher();
  const db = b.dispatcher();
  const open = (d: typeof da, node: string) => d.handle(1, openRequest(node));
  const close = (d: typeof da) => d.handle(2, { op: "close" });
  const act = (d: typeof da, node: string) => d.handle(3, { op: "act", node, nowNs: TEAR_EPOCH_NS, action: null, schedules: {} });
  const openedFirst = await open(da, "a");
  const openedSecond = await open(db, "b");
  let afterFirstClose: unknown;
  if (order === "ab") {
    await close(da);
    const r = await act(db, "b");
    afterFirstClose = r.ok && "result" in r ? r.result : r;
    await close(db);
  } else {
    await close(db);
    const r = await act(da, "a");
    afterFirstClose = r.ok && "result" in r ? r.result : r;
    await close(da);
  }
  return {
    order,
    openedFirst: openedFirst.ok,
    openedSecond: openedSecond.ok,
    afterFirstClose,
    finalDiffs: diffProcessState(baseline, captureProcessState()),
  };
}

async function runEnv(order: "ab" | "ba") {
  process.env.OVERLAP_X = "base";
  const baseline = captureProcessState();
  const da = platform("A", () => ({ OVERLAP_X: "a" })).dispatcher();
  const db = platform("B", () => ({ OVERLAP_X: "b" })).dispatcher();
  await da.handle(1, openRequest("a"));
  await db.handle(1, openRequest("b"));
  const during = process.env.OVERLAP_X ?? null;
  const [first, second] = order === "ab" ? [da, db] : [db, da];
  await first.handle(2, { op: "close" });
  const afterFirst = process.env.OVERLAP_X ?? null;
  await second.handle(2, { op: "close" });
  const final = process.env.OVERLAP_X ?? null;
  const diffs = diffProcessState(baseline, captureProcessState());
  delete process.env.OVERLAP_X;
  return { order, during, afterFirst, final, diffs };
}

const results = { orders: [await run("ab"), await run("ba")], env: [await runEnv("ab"), await runEnv("ba")] };
writeFileSync(resultFile, JSON.stringify(results));

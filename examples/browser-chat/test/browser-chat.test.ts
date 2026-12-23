/**
 * The browser chat end to end under the real `tear test` (`TEAR_BIN`, else a build in the
 * repository's `target`, else `tear` on PATH): a real page in headless Chromium and a real Bun
 * server, every exchange through tear's switch. The fixed app passes and runs the same twice; the
 * planted race is found with `--schedule pct`, shrinks to one switch decision (the event before
 * the POST's response), and replays the same twice; `--record` writes the page's screenshots,
 * which `tear view` summarizes and exports to an H.264 video; and no Chromium outlives a run.
 * `wait-async.system.ts` runs too: its worker polls the same twice, and its planted bug is found.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EPOCH_NS } from "@anomaly/tear/mbt";
import chat from "../chat.system.ts";
import {
  chromiumInProfileRoot,
  launchHeadlessChromium,
  makeProfileRoot,
  profileEnv,
  type LaunchedBrowser,
} from "./processes.ts";

const ROOT = join(import.meta.dir, "..");
const scratch = mkdtempSync(join(tmpdir(), "tear-browser-chat-"));
const runProfileRoot = makeProfileRoot("tear-bc-");
afterAll(() => {
  rmSync(scratch, { recursive: true, force: true });
  rmSync(runProfileRoot, { recursive: true, force: true });
});

/** The world a test's choices sees at boot, for the checks that only read snapshots. */
function world(connected: boolean): Parameters<typeof chat.choices>[0] {
  const noCommand = () => {
    throw new Error("choices only read");
  };
  return {
    state: { said: [] },
    step: 0,
    seed: 0n,
    nowNs: EPOCH_NS,
    snapshots: { web: { connected, messages: [], pending: 0 }, server: { messages: [] } },
    apps: {},
    calls: [],
    events: [],
    hosts: { web: { send: noCommand }, server: { send: noCommand } },
    services: {},
    env: { hold: noCommand, release: noCommand, advance: noCommand, cut: noCommand, restart: noCommand, evict: noCommand },
    emit: noCommand,
  };
}

describe("the test declaration", () => {
  test("chat.system.ts names the test, both hosts and the link", () => {
    expect(chat.kind).toBe("tear-test");
    expect(chat.id).toBe("browser-chat");
    expect(chat.bug).toBe("sse-duplicate");
    expect(Object.keys(chat.hosts)).toEqual(["web", "server"]);
    expect(chat.links).toEqual({ web: ["server"] });
  });

  test("its choices read the page's real connection", () => {
    const offered = (connected: boolean) => chat.choices(world(connected)).map((c) => ("action" in c ? c.action.web.text : c.name));
    expect(offered(true)).toEqual(["hi", "yo"]);
    expect(offered(false)).toEqual([]);
  });
});

/** Whether `bin` is a tear that runs systems and records them. */
function usable(bin: string): boolean {
  try {
    const r = Bun.spawnSync([bin, "test", "--help"], { stdout: "pipe", stderr: "pipe" });
    return r.exitCode === 0 && r.stdout.toString().includes(".system.ts") && r.stdout.toString().includes("--record");
  } catch {
    return false;
  }
}

function findTear(): string | null {
  const env = process.env["TEAR_BIN"];
  if (env !== undefined && env !== "") return env;
  const candidates = ["target/release", "target/debug"].map((dir) => join(ROOT, "..", "..", dir, "tear")).filter((p) => existsSync(p));
  const onPath = Bun.which("tear");
  if (onPath !== null) candidates.push(onPath);
  return candidates.find(usable) ?? null;
}

const TEAR = findTear();

interface Failure {
  origin?: { operator: string };
  kind: { kind: string; name?: string; phase?: string; step?: number };
  replayToken: string;
  unshrunkSteps?: number;
  steps: {
    tag: string;
    state?: { said: string[] };
    snapshot?: Record<string, unknown>;
    streams?: { stream: string; decisions: { pick: number; among: string[] }[] }[];
  }[];
}

interface Report {
  status: string;
  failure?: Failure | null;
  twice?: { same: boolean; exchanges?: number };
  recording?: { dir: string };
}

function tear(args: string[], file = "chat.system.ts"): Report {
  const r = Bun.spawnSync([TEAR!, "test", file, ...args, "--json"], {
    cwd: ROOT,
    env: profileEnv(runProfileRoot),
    stdout: "pipe",
    stderr: "pipe",
  });
  const text = r.stdout.toString();
  try {
    return JSON.parse(text) as Report;
  } catch {
    throw new Error(`tear ${args.join(" ")} printed no report:\n${text}\n${r.stderr.toString()}`);
  }
}

/** Chromium processes started by this test's `tear` runs that are still running (others' browsers aren't counted). */
async function leftovers(waitMs = 5_000): Promise<number[]> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    const left = chromiumInProfileRoot(runProfileRoot);
    if (left.length === 0 || Date.now() >= deadline) return left;
    await Bun.sleep(50);
  }
}

describe.skipIf(TEAR === null)("the browser chat under the real tear test", () => {
  test(
    "the fixed app passes with pct, and --twice makes the same exchanges with real Chromium and a real Bun server",
    async () => {
      const r = tear(["--schedule", "pct", "--runs", "4", "--twice"]);
      expect(r.status).toBe("pass");
      expect(r.twice?.same).toBe(true);
      expect(await leftovers()).toEqual([]);
    },
    300_000,
  );

  test(
    "the planted race is found, shrinks to one switch decision (the event before the POST's response), and replays the same twice",
    async () => {
      const found = tear(["--plant-bug", "--schedule", "pct", "--runs", "20"]);
      expect(found.status).toBe("fail");
      const f = found.failure!;
      expect(f.kind.kind).toBe("assert");
      expect(f.kind.name).toBe("web-messages");
      expect(f.origin?.operator).toBe("assert:web-messages");
      expect(f.unshrunkSteps).toBeGreaterThan(1);
      expect(f.steps).toHaveLength(1);
      expect(f.steps.every((s) => s.tag === "web/say")).toBe(true);
      expect(f.steps[0]!.snapshot).toEqual({ web: { connected: true, messages: ["hi", "hi"], pending: 0 }, server: { messages: ["hi"] } });
      const decisions = f.steps.flatMap((s) => s.streams ?? []).flatMap((s) => s.decisions.map((d) => ({ stream: s.stream, label: d.among[d.pick] })));
      expect(decisions).toEqual([{ stream: "switch", label: "server>web:chunk GET /events" }]);

      const fingerprint = (r: Report) => JSON.stringify({ status: r.status, failure: r.failure });
      const first = tear(["--plant-bug", "--replay", f.replayToken]);
      expect(first.status).toBe("fail");
      for (let i = 0; i < 3; i++) expect(fingerprint(tear(["--plant-bug", "--replay", f.replayToken]))).toBe(fingerprint(first));
      const twice = tear(["--plant-bug", "--replay", f.replayToken, "--twice"]);
      expect(twice.status).toBe("fail");
      expect(twice.twice?.same).toBe(true);
      expect(await leftovers()).toEqual([]);
    },
    300_000,
  );

  test(
    "--record writes the page's screenshots; tear view --info lists them and --video exports an H.264 MP4",
    async () => {
      const dir = join(scratch, "rec");
      const r = tear(["--plant-bug", "--schedule", "pct", "--runs", "20", "--record", dir]);
      expect(r.status).toBe("fail");
      const frames = readFileSync(join(dir, "web", "frames.jsonl"), "utf8")
        .split("\n")
        .filter((l) => l !== "")
        .map((l) => JSON.parse(l) as { file: string; w: number; h: number; label?: string });
      expect(frames.length).toBeGreaterThanOrEqual(3);
      expect(frames[0]!.label).toBe("boot");
      expect(frames.some((f) => f.label?.startsWith("act ") === true)).toBe(true);
      for (const f of frames) {
        const png = readFileSync(join(dir, "web", f.file));
        expect([...png.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
        expect([f.w, f.h]).toEqual([640, 480]);
      }

      const info = Bun.spawnSync([TEAR!, "view", dir, "--info"], { stdout: "pipe", stderr: "pipe" });
      expect(info.exitCode).toBe(0);
      expect(info.stdout.toString()).toContain(`frame-series web: ${frames.length} frames`);

      const mp4 = join(scratch, "chat.mp4");
      const video = Bun.spawnSync([TEAR!, "view", dir, "--video", mp4], { stdout: "pipe", stderr: "pipe" });
      expect(video.exitCode).toBe(0);
      expect(statSync(mp4).size).toBeGreaterThan(1000);
      const probe = Bun.spawnSync(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height", "-of", "csv=p=0", mp4], { stdout: "pipe" });
      expect(probe.stdout.toString().trim()).toBe("h264,640,480");
      expect(await leftovers()).toEqual([]);
    },
    300_000,
  );

  test(
    "a worker polling with Atomics.waitAsync runs the same twice, and the notify on the wrong cell is found",
    async () => {
      const file = "wait-async.system.ts";
      const fixed = tear(["--fixed", "--runs", "3", "--twice"], file);
      expect(fixed.status).toBe("pass");
      expect(fixed.twice?.same).toBe(true);
      const found = tear(["--plant-bug"], file);
      expect(found.status).toBe("fail");
      expect(found.failure!.origin?.operator).toBe("assert:polled");
      expect(found.failure!.steps[0]!.snapshot).toEqual({ web: ["timed-out +50", "timed-out +100", "timed-out +150", "timed-out +200"] });
      expect(await leftovers()).toEqual([]);
    },
    300_000,
  );

  test(
    "leftovers() reports a deliberately leaked marked Chromium and ignores an unrelated concurrent one",
    async () => {
      const unrelatedRoot = makeProfileRoot("tear-bc-other-");
      let leaked: LaunchedBrowser | null = null;
      let unrelated: LaunchedBrowser | null = null;
      try {
        leaked = await launchHeadlessChromium(runProfileRoot);
        unrelated = await launchHeadlessChromium(unrelatedRoot);
        const page = await leaked.newPage();
        await page.setContent("<h1>leaked</h1>");
        expect(await page.evaluate(() => 1 + 1)).toBe(2);

        const found = await leftovers(250);
        const unrelatedPids = chromiumInProfileRoot(unrelatedRoot);
        expect(found.length).toBeGreaterThan(0);
        expect(unrelatedPids.length).toBeGreaterThan(0);
        expect(found.filter((pid) => unrelatedPids.includes(pid))).toEqual([]);

        await leaked.close();
        leaked = null;
        expect(await leftovers()).toEqual([]);
        expect(chromiumInProfileRoot(unrelatedRoot).length).toBeGreaterThan(0);
      } finally {
        await Promise.allSettled([leaked?.close(), unrelated?.close()]);
        rmSync(unrelatedRoot, { recursive: true, force: true });
      }
    },
    60_000,
  );

  test("no Chromium process outlives the runs", async () => {
    expect(await leftovers()).toEqual([]);
  });
});

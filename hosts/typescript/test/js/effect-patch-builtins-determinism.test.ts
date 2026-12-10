/**
 * `js()` on `effect({ patchBuiltins: true })`: what the node's fibers are numbered and how they
 * interleave never depends on wall-clock time. Start-up polls (one per real millisecond while
 * modules load) take no task id, and local OS work started by plain code (`node:fs` callbacks,
 * `crypto.subtle`) is waited for before every choice between runnable fibers.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import * as Effect from "effect/Effect";
import { createRequire } from "node:module";
import { join } from "node:path";
import { js } from "../../src/js/index.ts";
import { EffectHostScheduler, type EffectRuntimeAdapter, effect } from "../../src/effect/index.ts";
import { raw } from "../../src/system/index.ts";
import { URLS, drive, json, ok } from "./helpers.ts";

const require = createRequire(import.meta.url);
const fs = require("node:fs") as typeof import("node:fs");

const DIR = "/tmp/opencode/tear-effect-determinism";
const FILE = join(DIR, "a.txt");
const BIG = join(DIR, "big.bin");

beforeAll(() => {
  fs.mkdirSync(DIR, { recursive: true });
  fs.writeFileSync(FILE, "hello tear");
  fs.writeFileSync(BIG, Buffer.alloc(8 * 1024 * 1024, 7));
  for (let i = 0; i < 20; i++) fs.writeFileSync(join(DIR, `f${i}.txt`), String(i));
});
afterAll(() => fs.rmSync(DIR, { recursive: true, force: true }));

/** Runs `program` on the node's fibers (its scheduler and `tear.runtime`). */
const onNode = <A>(rt: EffectRuntimeAdapter, program: Effect.Effect<A>) =>
  Effect.runPromiseWith(rt.attach("client").context as never)(program as Effect.Effect<A, never, never>);

const spin = (name: string, n: number, order: string[]) =>
  Effect.gen(function* () {
    for (let i = 0; i < n; i++) {
      order.push(`${name}${i}`);
      yield* Effect.yieldNow;
    }
  });

describe("start-up polls take no task id", () => {
  /** A host whose start-up waits `bootMs` of real time, then two acts of racing fibers. */
  async function trial(bootMs: number) {
    const rt = effect({ patchBuiltins: true });
    let polls = 0;
    const counted = rt as unknown as Record<string, (...a: unknown[]) => unknown>;
    for (const m of ["run", "poll"]) {
      const orig = counted[m]?.bind(rt);
      if (orig !== undefined) counted[m] = (...a: unknown[]) => (polls++, orig(...a));
    }
    const order: string[] = [];
    const h = drive(
      js<null, { kind: string }>({
        runtime: rt,
        start: async () => {
          // Real time tear can't see (like loading modules): the platform polls the node meanwhile.
          await new Promise((resolve) => raw.setTimeout(resolve, bootMs));
          return null;
        },
        act: () =>
          onNode(
            rt,
            Effect.all([spin("a", 3, order), spin("b", 3, order), Effect.forkChild(spin("c", 2, order)).pipe(Effect.flatMap(() => spin("d", 2, order)))], {
              concurrency: "unbounded",
            }),
          ),
      }),
      "client",
    );
    ok(await h.open({ seed: 3n }));
    const bootPolls = polls;
    const first = ok(await h.act({ kind: "race" }));
    const second = ok(await h.act({ kind: "race" }));
    ok(await h.close());
    return { bootPolls, decisions: JSON.stringify(json([first.decisions, second.decisions])), order: order.join(" ") };
  }

  test("2 vs many polls during start-up: byte-identical task ids and decision logs afterwards", async () => {
    const short = await trial(2);
    const long = await trial(40);
    // The two start-ups really polled a different number of times.
    expect(long.bootPolls).toBeGreaterThan(short.bootPolls + 5);
    expect(long.decisions).toBe(short.decisions);
    expect(long.order).toBe(short.order);
    // Decisions were made, naming the same task ids.
    expect(short.decisions).toContain("runnable");
  });
});

describe("local I/O of plain code joins every choice point", () => {
  async function trial(kind: "readFile" | "readdir" | "digest") {
    const rt = effect({ patchBuiltins: true });
    const order: string[] = [];
    const local = Effect.callback<string>((resume) => {
      if (kind === "readFile") fs.readFile(FILE, "utf8", (_e, d) => resume(Effect.succeed(`read:${d}`)));
      else if (kind === "readdir") fs.readdir(DIR, (_e, d) => resume(Effect.succeed(`readdir:${d.length}`)));
      else {
        crypto.subtle.digest("SHA-256", new TextEncoder().encode("tear")).then((b) => resume(Effect.succeed(`digest:${b.byteLength}`)));
      }
    });
    const h = drive(
      js<null, { kind: string }>({
        runtime: rt,
        start: () => null,
        act: () =>
          onNode(
            rt,
            Effect.all(
              [
                Effect.flatMap(local, (s) => Effect.sync(() => void order.push(s))),
                spin("b", 20, order),
                spin("c", 20, order),
              ],
              { concurrency: "unbounded" },
            ),
          ),
      }),
      "client",
    );
    ok(await h.open({ seed: 5n }));
    const reply = ok(await h.act({ kind: "race" }));
    ok(await h.close());
    return { order, decisions: JSON.stringify(json(reply.decisions)) };
  }

  for (const kind of ["readFile", "readdir", "digest"] as const) {
    test(`${kind}: the waiting fiber resumes at the first choice point, never after the others ran out`, async () => {
      const runs = [];
      for (let i = 0; i < 5; i++) runs.push(await trial(kind));
      const first = runs[0]!;
      const at = first.order.findIndex((s) => s.includes(":"));
      // Waited for before the first choice between the spinners: it joins it, early.
      expect(at).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(4);
      // The same order and decision log every run, however fast the disk or the digest is.
      for (const r of runs) {
        expect(r.order).toEqual(first.order);
        expect(r.decisions).toBe(first.decisions);
      }
    });
  }
});

describe("a Bun.file request body is local I/O the node waits for", () => {
  async function trial(path: string) {
    const rt = effect({ patchBuiltins: true });
    const order: string[] = [];
    const h = drive(
      js<null, { kind: string }>({
        runtime: rt,
        start: () => null,
        act: (_app, a) => {
          if (a.kind === "post") {
            void fetch(`${URLS.server}/up`, { method: "POST", body: Bun.file(path) }).catch(() => {});
            return "sent";
          }
          return onNode(rt, Effect.all([spin("a", 3, order), spin("b", 3, order)], { concurrency: "unbounded" }));
        },
      }),
      "client",
    );
    ok(await h.open({ seed: 9n }));
    const post = await h.act({ kind: "post" });
    const race = await h.act({ kind: "race" });
    ok(await h.close());
    return { post, race };
  }

  for (const [name, path, size] of [["11 bytes", FILE, 10], ["8 MB", BIG, 8 * 1024 * 1024]] as const) {
    test(`${name}: the request goes out with its body every run, and later task ids never shift`, async () => {
      const seen = new Set<string>();
      for (let i = 0; i < 10; i++) {
        const t = await trial(path);
        const post = ok(t.post);
        expect(post.out.length).toBe(1);
        const body = (post.out[0] as { body: { text?: string; bytes?: string } }).body;
        expect(body.text !== undefined ? Buffer.byteLength(body.text) : Buffer.from(body.bytes!, "base64").length).toBe(size);
        seen.add(JSON.stringify(json([post.decisions, ok(t.race).decisions])));
      }
      expect(seen.size).toBe(1);
    }, 30_000);
  }
});

describe("EffectHostScheduler.teardown", () => {
  test("drops local I/O still open, so none of it outlives close into the next trial", async () => {
    const sched = new EffectHostScheduler({ ioDeadlineMs: 50 });
    sched.trackLocalIo(new Promise(() => {}));
    await sched.run(Effect.void);
    sched.teardown();
    sched.begin(undefined);
    const report = await sched.settle();
    expect(report.pendingIo).toEqual([]);
    expect(report.settled).toBe(true);
  });
});

describe("effect({ ioDeadlineMs })", () => {
  test("goes to each node's scheduler", async () => {
    const rt = effect({ patchBuiltins: true, ioDeadlineMs: 7_000 });
    const h = drive(js<null, { kind: string }>({ runtime: rt, start: () => null, act: () => (rt.attach("client").scheduler as unknown as { ioDeadlineMs: number }).ioDeadlineMs }), "client");
    ok(await h.open());
    expect(ok(await h.act({ kind: "read" })).result).toBe(7_000);
    ok(await h.close());
  });
});

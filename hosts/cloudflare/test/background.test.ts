/**
 * `ctx.waitUntil` work runs to completion after the Worker responded; other work still running
 * once every invocation is done may be cut, a `platform:worker` choice point (`keep` by default).
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { addressed } from "@tear/host/effect";
import type { Schedule } from "@tear/host/system";
import { log } from "./fixtures/log.ts";
import { Rig, fixtureHost } from "./helpers.ts";

let rig: Rig;
beforeEach(async () => {
  log.length = 0;
  rig = new Rig(fixtureHost());
  await rig.open();
});
afterEach(async () => {
  await rig.close();
});

async function background(path: string, platform?: Schedule) {
  const c = rig.send(path, "GET");
  const turn = await rig.next(platform);
  await rig.run();
  return { response: rig.response(c), turn, decisions: turn.decisions.platform };
}

test("waitUntil work isn't cut: no choice, and it completes", async () => {
  const r = await background("/bg/wait-until", { strategy: "random", seed: 3n });
  expect(r.response!.text).toBe("returned");
  expect(r.decisions.decisions).toEqual([]);
  expect(rig.payments).toHaveLength(1);
  rig.pay(rig.payments[0]!);
  await rig.run();
  expect(log).toEqual(["wu:done"]);
});

test("unawaited work: keep by default, a recorded choice", async () => {
  const r = await background("/bg/fetch");
  expect(r.decisions.decisions).toHaveLength(1);
  expect(Object.values(r.decisions.labels!)).toEqual(["keep worker: background work", "cut worker: background work"]);
  rig.pay(rig.payments[0]!);
  await rig.run();
  expect(log).toEqual(["bg:done"]);
});

test("an unawaited fetched stream open after the response is background work", async () => {
  const conn = rig.send("/bg/stream", "GET");
  const first = await rig.next();
  expect(first.ok).toBe(true);
  expect(rig.payments).toHaveLength(1);
  const pay = rig.payments[0]!;
  rig.sendFrom({ conn: pay.conn, from: "payments", to: "worker", kind: "response", status: 200, headers: {}, stream: true });
  const turn = await rig.next();
  expect(turn.ok).toBe(true);
  expect(rig.response(conn)).toEqual({ status: 200, text: "returned" });
  expect(turn.decisions.platform.decisions).toHaveLength(1);
  expect(Object.values(turn.decisions.platform.labels!)).toEqual(["keep worker: background work", "cut worker: background work"]);
});

test("unawaited work: a random schedule can cut it, and the cut replays", async () => {
  let cut: Awaited<ReturnType<typeof background>> | null = null;
  for (let seed = 1n; seed <= 20n && cut === null; seed++) {
    await rig.close();
    log.length = 0;
    rig = new Rig(fixtureHost());
    await rig.open();
    const r = await background("/bg/fetch", { strategy: "random", seed });
    if (r.decisions.decisions[0]?.pick === 1) cut = r;
  }
  expect(cut).not.toBeNull();
  expect(cut!.turn.out).toContainEqual(expect.objectContaining({ to: "payments", kind: "reset", reason: "cut" }));
  expect(cut!.turn.events.map((e) => e.name)).toContain("background.cut");
  // Replayed from its log: cut again.
  await rig.close();
  rig = new Rig(fixtureHost());
  await rig.open();
  const again = await background("/bg/fetch", { replay: addressed(cut!.decisions) });
  expect(again.decisions.decisions[0]!.pick).toBe(1);
});

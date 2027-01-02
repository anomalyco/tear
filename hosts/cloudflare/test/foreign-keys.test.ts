/** Foreign keys in a Durable Object's SQL: what each case gives on workerd, unless it says otherwise. */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { builtins } from "@tear/host/builtins";
import { effect } from "@tear/host/effect";
import { efx } from "./fixtures/efx.ts";
import { threeTimers } from "./fixtures/foreign-keys/worker.ts";
import { log } from "./fixtures/log.ts";
import { MS, Rig, T0, fixtureHost } from "./helpers.ts";
import type { KVNamespace } from "../src/index.ts";

const WRANGLER = new URL("./fixtures/foreign-keys/wrangler.toml", import.meta.url);
const FAILED = "FOREIGN KEY constraint failed: SQLITE_CONSTRAINT (extended: SQLITE_CONSTRAINT_FOREIGNKEY)";
const RESET = `Durable Object was reset and rolled back to its last known good state because the application left the database in a state where constraints were violated: ${FAILED}`;
const MADE = { same: true, room: [1, 2], seat: [1], late: [], cascades: [2], k: null, sockets: 0 };
const RUNTIMES = [
  ["builtins()", builtins],
  ["effect({ patchBuiltins: true })", () => effect({ patchBuiltins: true })],
] as const;
const FIXED = { ...MADE, room: [1, 2, 9], late: [9] };

let rig: Rig;
beforeEach(() => start());
afterEach(() => rig.close());

async function start(options: Parameters<typeof fixtureHost>[0] = {}): Promise<void> {
  log.length = 0;
  rig = new Rig(fixtureHost({ wrangler: WRANGLER, ...options }));
  await rig.open();
  expect(await get("make")).toEqual([200, "made"]);
}

/** What `/<name>` answers, timers included. */
async function get(name: string, body?: string): Promise<[status: number, text: string]> {
  const c = body === undefined ? rig.send(`/${name}`, "GET") : rig.send(`/${name}`, "POST", body);
  for (let i = 0; i < 3 && rig.response(c) === null; i++) {
    for (const r of await rig.run()) if (!r.ok) throw new Error(r.error.message);
    if (rig.response(c) === null) await rig.timers("do:Rooms/a", (rig.T += 5n * MS));
  }
  const r = rig.response(c)!;
  return [r.status, r.text];
}
const rows = async () => JSON.parse((await get(""))[1]) as unknown;

describe("a key checked at each statement", () => {
  test("refuses a row whose parent doesn't exist", async () => {
    expect(await get("insert")).toEqual([500, FAILED]);
    expect(await rows()).toEqual(MADE);
  });

  test("refuses to delete a parent", async () => {
    // SQLite's other code, for `on delete restrict`.
    expect(await get("delete-parent")).toEqual([500, FAILED.replace("FOREIGNKEY", "TRIGGER")]);
    expect(await rows()).toEqual(MADE);
  });

  test("deletes with its parent, on delete cascade", async () => {
    expect(await get("cascade")).toEqual([200, "[]"]);
    expect(await rows()).toEqual({ ...MADE, room: [1], cascades: [] });
  });

  test("can be turned off after statements that only read", async () => {
    expect((await get("off-after-reads"))[0]).toBe(200);
  });

  test("can be turned off, until the object starts again", async () => {
    expect(await get("off")).toEqual([200, "[[],[]]"]);
    expect(await get("insert")).toEqual([200, "[]"]);
    await rig.evict("do:Rooms/a");
    expect(await get("insert")).toEqual([500, FAILED]);
    expect(await rows()).toEqual({ ...MADE, same: false, seat: [1, 9, 9] });
  });
});

describe("a key checked later", () => {
  for (const name of ["late", "late-pragma", "late-after-put", "late-with", "late-sync-transaction", "late-throws"]) {
    test(`resets the object as the turn ends, without what the turn wrote (${name})`, async () => {
      expect(await get(name)).toEqual([500, RESET]);
      expect(await rows()).toEqual({ ...MADE, same: false });
    });
  }

  test("resets an object that had its tables before a restart", async () => {
    await rig.open(1n, rig.dataDir, true);
    expect(await get("late")).toEqual([500, RESET]);
  });

  test("resets an object that has just made its tables", async () => {
    expect(await get("late-new-tables?object=new")).toEqual([500, RESET]);
    // Without them: making them again works as it did.
    expect(await get("late-new-tables?object=new")).toEqual([500, RESET]);
  });

  // workerd sometimes starts the callback of the last two before it finds out. tear never does.
  for (const name of ["late-sync", "late-timer", "late-bcw", "late-transaction"]) {
    test(`is checked before the code goes on (${name})`, async () => {
      expect(await get(name)).toEqual([500, RESET]);
      expect(log).toEqual([]);
      expect(await rows()).toEqual({ ...MADE, same: false });
    });
  }

  test("is checked as the turn ends if transactionSync made the object's first tables", async () => {
    expect(await get("late-new-tables-sync-transaction?object=new")).toEqual([500, RESET]);
    expect(await get("fixed-new-tables-sync-transaction?object=new")).toEqual([200, '[[],[{"p":9}]]']);
  });

  for (const [name, left] of [
    ["fixed-at-once", FIXED],
    ["fixed-in-one-script", FIXED],
    ["fixed-after-storage", { ...FIXED, k: 1 }],
    ["fixed-after-sync-transaction", FIXED],
    ["fixed-by-pragma", { ...FIXED, seat: [1, 9], late: [] }],
    ["fixed-by-pragma-read", { ...FIXED, seat: [1, 9], late: [] }],
    ["fixed-by-pragma-and-read-in-script", { ...FIXED, seat: [1, 9], late: [] }],
    ["fixed-by-pragma-after-get", { ...FIXED, seat: [1, 9], late: [] }],
    ["fixed-by-pragma-in-script", { ...FIXED, seat: [1, 9], late: [] }],
    ["pragma-then-values", { ...FIXED, seat: [1, 9], late: [] }],
    ["fixed-by-pragma-later", { ...FIXED, seat: [1, 9], late: [] }],
  ] as const) {
    test(`is fine once the parent is there (${name})`, async () => {
      expect((await get(name))[0]).toBe(200);
      // And the pragma is off again.
      expect(await get("insert-other")).toEqual([500, FAILED]);
      expect(await rows()).toEqual(left);
    });
  }

  test("holds nothing up when all is fine", async () => {
    expect((await get("goes-on"))[0]).toBe(200);
    expect(await rows()).toEqual({ ...FIXED, room: [1, 2, 5, 6, 7, 8, 9] });
    expect(await get("kv")).toEqual([200, '"1"']);
  });

  test("is checked at once again after a statement that read a table, a commit, or a reset", async () => {
    expect(await get("pragma-then-rows")).toEqual([500, FAILED]);
    expect(await get("pragma-then-with")).toEqual([500, FAILED]);
    expect(await get("pragma-then-with-replace")).toEqual([500, FAILED]);
    expect(await get("pragma-then-write")).toEqual([500, FAILED]);
    expect(await get("pragma-then-abort")).toEqual([500, "crash"]);
    expect(await get("insert")).toEqual([500, FAILED]);
    expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 5] });
  });

  test("fails an alarm, which is tried again", async () => {
    expect((await get("late-alarm"))[0]).toBe(200);
    for (const wait of [1000n, 2000n, 4000n]) {
      rig.T += wait * MS;
      expect((await rig.timers("do:Rooms/a")).ok).toBe(true);
    }
    expect(log).toEqual(["set", "alarm", "alarm", "alarm"]);
    expect(await rows()).toEqual({ ...MADE, same: false });
  });

  test("an alarm moved while it waits at the gate is no longer there as the gate opens", async () => {
    rig.send("/late-alarm");
    await rig.run();
    rig.send("/move-alarm");
    await rig.run();
    await rig.timers("do:Rooms/a", T0 + 1000n * MS);
    rig.send("/");
    await rig.run();
    expect(rig.platform.inspect("do:Rooms/a")!.queued).toEqual(["alarm do:Rooms/*", "gate do:Rooms/*: POST /"]);
    rig.pay(rig.payments[0]!);
    expect((await rig.next()).decisions.platform.decisions).toEqual([]);
  });

  test("keeps a request or a write to KV from leaving", async () => {
    expect(await get("late-then-pay")).toEqual([500, RESET]);
    expect(rig.payments).toEqual([]);
    expect(await get("late-then-kv")).toEqual([500, RESET]);
    expect(await get("kv")).toEqual([200, "null"]);
  });

  for (const [name, error] of [["late", RESET], ["digest-late", RESET], ["late-sync", RESET], ["bcw-abort", "mine"]] as const) {
    test(`keeps a request sent before it from leaving (${name})`, async () => {
      expect(await get(`pay-then-${name}`)).toEqual([500, error]);
      expect(rig.payments).toEqual([]);
    });
  }

  for (const [name, error] of [["timer-late", RESET], ["sync-late", RESET], ["kv-late", RESET], ["sync-abort", "mine"], ["bcw-late", RESET], ["transaction-late", RESET]] as const) {
    test(`doesn't keep a request sent in the turn before (${name})`, async () => {
      expect(await get(`pay-then-${name}`)).toEqual([500, error]);
      expect(rig.payments.map((m) => m.kind)).toEqual(["request", "reset"]);
    });
  }

  test("with the output gate off, a request that left is a violation", async () => {
    await rig.close();
    await start({ outputGate: false });
    await expect(get("late-then-pay")).rejects.toThrow("output-gate violation: do:Rooms/a sent a request");
  });

  test("keeps a WebSocket from opening", async () => {
    const conn = rig.wsOpen("/late-then-socket");
    const replies = await rig.run();
    expect(replies.every((r) => r.ok)).toBe(true);
    // Not a close too: the connection never opened.
    expect(replies.flatMap((r) => r.out).filter((m) => m.from === "do:Rooms/a").map((m) => m.kind)).toEqual(["reset"]);
    expect(rig.response(conn)).toEqual({ status: 500, text: RESET });
    expect(await rows()).toEqual({ ...MADE, same: false });
  });

  test("closes the object's WebSockets, without the message it sent", async () => {
    const conn = rig.wsOpen("/socket");
    await rig.run();
    expect(rig.frames(conn)).toEqual(["ws-accept"]);
    rig.wsSend(conn, "late-send");
    expect((await rig.run()).every((r) => r.ok)).toBe(true);
    expect(rig.frames(conn)).toEqual(["ws-accept", "close:1006:Connection ended"]);
    expect(await rows()).toEqual({ ...MADE, same: false });
  });

  for (const [name, answer] of [
    ["fixed-after-storage", [200, '[]']],
    ["late-sync", [500, RESET]],
    ["late-transaction", [500, RESET]],
  ] as const) {
    test(`is the same with one storage operation at a time (${name})`, async () => {
      await rig.close();
      await start({ coalesce: false });
      expect(await get(name)).toEqual([...answer]);
    });
  }
});

describe("pragma defer_foreign_keys", () => {
  for (const name of ["unread", "one-left", "in-a-loop", "unread-after-a-wait"]) {
    test(`stays on while a read isn't over (${name})`, async () => {
      expect(await get(`pragma-${name}`)).toEqual([200, "[]"]);
      expect(await rows()).toEqual({ ...MADE, room: [1, 2, 9], seat: [1, 9] });
    });
  }

  test("stays on in the transaction that a read ends in", async () => {
    expect(await get("pragma-read-in-the-turn")).toEqual([200, "[]"]);
    expect(await rows()).toEqual({ ...MADE, room: [1, 2, 9], seat: [1, 9, 9] });
  });

  for (const name of ["read", "read-with-next", "read-raw", "read-one", "read-none", "read-later", "size"]) {
    test(`is off once a read is over (${name})`, async () => {
      expect(await get(`pragma-${name}`)).toEqual([500, FAILED]);
    });
  }

  test("stays on if it's run again after a read is over, and that is read again", async () => {
    expect(await get("pragma-after-rows")).toEqual([200, "[[],[],[]]"]);
    expect(await rows()).toEqual({ ...MADE, room: [1, 2, 9], seat: [1, 9] });
  });
});

describe("the end of the turn", () => {
  test("waits for storage calls of an object that another one woke", async () => {
    await rig.close();
    await start({ coalesce: false });
    const c = rig.send("/late-in-other-run-fixed-after-get", "GET");
    await rig.run();
    await get("wake?object=b");
    await rig.timers("do:Rooms/a", (rig.T += 5n * MS));
    await rig.run();
    expect(rig.response(c)).toMatchObject({ status: 200 });
    expect(await rows()).toEqual(FIXED);
  });

  for (const name of ["late-sync-fixed", "late-sync-fixed-later", "late-sync-fixed-after-digest", "late-bcw-fixed", "late-bcw-fixed-later", "late-bcw-fixed-after-digest"]) {
    test(`waits for the code that still runs (${name})`, async () => {
      expect(await get(name)).toEqual([200, "[]"]);
      expect(await rows()).toEqual(FIXED);
    });
  }

  test("doesn't keep what transactionSync undoes", async () => {
    expect((await get("sync-in-sync-transaction"))[0]).toBe(200);
    expect(await rows()).toEqual(MADE);
  });

  test("keeps what storage calls stored that were made as a failing transaction() began", async () => {
    for (const ticks of [0, 2, 4, 5, 6]) {
      expect(await get(`put-before-transaction-${ticks}`)).toEqual([200, "null"]);
      expect(await rows()).toEqual({ ...MADE, k: 1 });
      await get("delete-k");
    }
  });

  test("comes once for each call that ends it, with the code after the first in between", async () => {
    expect(await get("two-syncs")).toEqual([500, RESET]);
    expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 5] });
  });

  for (const name of ["put", "sync", "transaction"]) {
    test(`comes before a transaction() begins, whatever goes on meanwhile (${name})`, async () => {
      for (const ticks of [0, 1, 2]) {
        expect(await get(`transaction-and-${name}-${ticks}`)).toEqual([200, "null"]);
        expect(await rows()).toMatchObject({ same: true, room: [1, 2, 5, 6] });
        await get("delete-5-6");
      }
    });
  }

  test("doesn't come after a blockConcurrencyWhile callback threw", async () => {
    expect(await get("bcw-sync-throws")).toEqual([500, "mine"]);
    expect(await rows()).toEqual({ ...MADE, same: false });
  });

  // The object waited for a promise that another one settled.
  for (const [name, status, text] of [
    ["reply", 200, '"done"'],
    ["kv", 200, '"done"'],
    ["late", 500, RESET],
    ["or-rollback", 500, "internal error"],
    ["left-late", 500, RESET],
    ["bcw-throws", 500, "mine"],
  ] as const) {
    test(`comes with the end of another object's run (${name})`, async () => {
      const c = rig.send(`/other-run-${name}`, "GET");
      await rig.run();
      rig.send("/wake?object=b", "GET");
      for (const r of await rig.run()) expect(r.ok).toBe(true);
      expect(rig.response(c)).toMatchObject({ status, text });
      expect(await rows()).toEqual({ ...MADE, same: status === 200, room: [1, 2, ...({ reply: [5], kv: [5], "or-rollback": [6] }[name as string] ?? [])] });
    });
  }
});

for (const [name, runtime] of RUNTIMES) {
  describe(`a key checked later, and timers on ${name}`, () => {
    beforeEach(async () => {
      await rig.close();
      await start({ runtime: runtime() });
    });

    test("is checked before a 0 ms timer fires", async () => {
      expect(await get("late-timer-0")).toEqual([500, RESET]);
      expect(log).toEqual([]);
    });

    for (const [name, error, left] of [
      ["throws-after-write", "mine", { room: [1, 2, 5] }],
      ["throws-after-put", "mine", { k: 1 }],
      ["late-after-write", RESET, { room: [1, 2, 5] }],
      ["throws-after-another", "mine", { room: [1, 2, 5] }],
    ] as const) {
      test(`keeps what was written before a blockConcurrencyWhile callback that fails (${name})`, async () => {
        expect(await get(`bcw-${name}`)).toEqual([500, error]);
        expect(await rows()).toEqual({ ...MADE, same: false, ...left });
      });
    }

    test("leaves what a blockConcurrencyWhile callback that threw wrote undone", async () => {
      expect(await get("bcw-throws")).toEqual([500, "mine"]);
      expect(log).toEqual([]);
      expect(await rows()).toEqual({ ...MADE, same: false });
    });

    test("is checked between two timers that fire in one step", async () => {
      expect(await get("late-timers")).toEqual([500, RESET]);
      expect(log).toEqual(["first"]);
      expect(await rows()).toEqual({ ...MADE, same: false });
    });

    for (const [name, text, room, ran] of [
      ["late", RESET, [1, 2], ["timer 1"]],
      ["kept", RESET, [1, 2, 5], ["timer 1", "timer 2"]],
      ["abort", "bye", [1, 2, 5], ["timer 1", "timer 2"]],
    ] as const) {
      test(`is checked between two timers due at the same time (${name})`, async () => {
        expect(await get(`together-${name}`)).toEqual([500, text]);
        expect(log).toEqual([...ran]);
        expect(await rows()).toEqual({ ...MADE, same: false, room: [...room] });
      });
    }

    test("lets the code after each of three timers due at the same time run before the next", async () => {
      expect((await get("together-three"))[0]).toBe(200);
      expect(log).toEqual([1, 2, 3].flatMap((n) => [`timer ${n}`, `code after ${n}`]));
    });

    for (const by of ["handle", "id"]) {
      test(`doesn't fire the second of two timers once the first one's code cleared it (by ${by})`, async () => {
        expect((await get(`together-cleared-by-${by}`))[0]).toBe(200);
        expect(log).toEqual(["first", "cleared"]);
      });
    }

    test("fails the run if the second of two timers throws", async () => {
      rig.send("/together-throws", "GET");
      await rig.run();
      const r = await rig.timers("do:Rooms/a", (rig.T += 5n * MS));
      expect(r.ok ? null : r.error.message).toContain("the timer's");
    });

    test("is checked before a timer that the object set while another one ran", async () => {
      const c = rig.send("/late-in-other-run", "GET");
      await rig.run();
      await get("wake?object=b");
      await rig.timers("do:Rooms/a", (rig.T += 5n * MS));
      await rig.run();
      expect(rig.response(c)).toMatchObject({ status: 500, text: RESET });
    });

    for (const wait of ["sync", "transaction", "bcw", "delete-all"]) {
      test(`lets the code after ${wait} run before a later timer of the same step`, async () => {
        expect((await get(`timers-${wait}`))[0]).toBe(200);
        expect(log).toEqual(["first", "second"]);
      });
    }

    test("keeps what was written before a 0 ms timer", async () => {
      expect(await get("late-after-timer-0")).toEqual([500, RESET]);
      expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 5], k: 1 });
    });
  });
}

describe("timers due at the same time", () => {
  for (const [on, runtime] of RUNTIMES) {
    for (const [name, steps] of [["digest", []], ["digest-returned", []], ["bcw", ["callback"]]] as const) {
      test(`lets the code after each finish its digests before the next (${name}, ${on})`, async () => {
        await rig.close();
        await start({ runtime: runtime() });
        expect((await get(`together-${name}`))[0]).toBe(200);
        await rig.timers("do:Rooms/a", (rig.T += 5n * MS));
        expect(log).toEqual([1, 2, 3].flatMap((n) => [`timer ${n}`, ...steps.map((s) => `${s} ${n}`), `code after ${n}`]));
      });
    }

    test(`so does a constructor that waits for them (${on})`, async () => {
      await rig.close();
      await start({ runtime: runtime() });
      await get("keys?object=waits");
      expect(log).toEqual([1, 2, 3].flatMap((n) => [`timer ${n}`, `code after ${n}`]));
    });
  }

  for (const [object, ran, why] of [
    ["a", ["timer 1"], "the second doesn't fire after the first one's code aborts"],
    ["plain", ["timer 1", "timer 2"], "without foreign keys they still fire in one go, unlike on workerd"],
  ] as const) {
    test(why, async () => {
      await rig.close();
      await start({ runtime: effect({ patchBuiltins: true }) });
      rig.send(`/together-abort-first?object=${object}`, "GET");
      await rig.run();
      await rig.timers(`do:Rooms/${object}`, (rig.T += 5n * MS));
      expect(log).toEqual([...ran]);
    });
  }
});

describe("blockConcurrencyWhile", () => {
  test("keeps what was written before it if its callback throws, and the reply doesn't leave", async () => {
    expect(await get("bcw-throws-caught")).toEqual([500, "mine"]);
    expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 5], k: 1 });
  });

  test("holds the reply until its callback has run, but not the callback's own request", async () => {
    const c = rig.send("/bcw-throws-later", "GET");
    await rig.run();
    await rig.timers("do:Rooms/a", (rig.T += 5n * MS));
    expect(rig.response(c)).toBeNull();
    rig.pay(rig.payments[0]!);
    await rig.run();
    expect(rig.response(c)).toMatchObject({ status: 500, text: "mine" });
    expect(await get("bcw-ends")).toEqual([200, "null"]);
    expect(log).toEqual(["ran"]);
  });

  test("lets the code after it run until it waits, if its callback broke a key", async () => {
    expect(await get("late-bcw-goes-on")).toEqual([500, RESET]);
    expect(log).toEqual(["went on"]);
    expect(await get("late-bcw-then-delete-all")).toEqual([500, RESET]);
    expect(await get("tables")).toEqual([200, "[]"]);
  });

  test("checks a key its callback wrote as the callback ends", async () => {
    expect(await get("late-bcw-then-fixed")).toEqual([500, RESET]);
    expect(await rows()).toEqual({ ...MADE, same: false });
  });

  for (const object of ["a", "plain"]) {
    test(`holds a reply while its callback or a transaction's runs, but not the handler's own error (object ${object})`, async () => {
      // Whether the answer is there before the callback ends, and the answer.
      const answer = async (name: string) => {
        const c = name.startsWith("socket") ? rig.wsOpen(`/${name}?object=${object}`) : rig.send(`/${name}?object=${object}`, "GET");
        const step = async () => {
          await rig.timers(`do:Rooms/${object}`, (rig.T += 5n * MS));
          await rig.run();
        };
        await rig.run();
        await step();
        const early = rig.response(c) !== null || rig.frames(c).length > 0;
        await step();
        return [early, rig.response(c)?.text ?? rig.frames(c).join(" ")];
      };
      // As measured on workerd. A transaction that throws leaves the object as it was.
      const answers = { reply: '"reply"', stream: "response chunk chunk end", socket: "ws-accept" };
      for (const via of ["bcw", "transaction"]) {
        for (const how of ["ends", "throws", "syncs", "aborts", ...(object === "plain" ? [] : ["breaks"])]) {
          const error = how === "aborts" ? "mine" : how === "breaks" ? (via === "bcw" ? RESET : "internal error") : how !== "ends" && via === "bcw" && "the callback's";
          for (const write of object === "plain" ? ["", "-put"] : ["", "-put", "-sql"]) {
            for (const [kind, text] of Object.entries(answers)) {
              const name = `${kind}-${via}-${how}${write}`;
              expect([name, ...(await answer(name))]).toEqual([name, how === "syncs", error || text]);
            }
            const name = `error-${via}-${how}${write}`;
            expect([name, ...(await answer(name))]).toEqual([name, true, "the handler's"]);
          }
        }
      }
    });
  }

  for (const [name, runtime] of RUNTIMES) {
    test(`starts its callback once the code that called it waits for more than storage (${name})`, async () => {
      await rig.close();
      await start({ runtime: runtime() });
      for (const object of ["a", "plain"]) {
        for (const wait of ["ticks", "digest", "get", "put", "timer"]) {
          log.length = 0;
          expect((await get(`bcw-order-${wait}?object=${object}`))[0]).toBe(200);
          expect([object, wait, ...log]).toEqual([object, wait, "called", ...(wait === "timer" ? ["callback", "waited"] : ["waited", "callback"])]);
        }
        log.length = 0;
        expect(await get(`bcw-then-abort?object=${object}`)).toEqual([500, "mine"]);
        expect(log).toEqual([]);
      }
    });
  }

  for (const object of ["a", "plain"]) {
    test(`leaves nothing of a WebSocket the reset drops, with a transaction open or not (object ${object})`, async () => {
      const left = async () => {
        await rig.timers(`do:Rooms/${object}`, (rig.T += 20n * MS));
        await rig.run();
        return get(`socket-rows?object=${object}`);
      };
      for (const name of ["socket-bcw-syncs", "socket-bcw-aborts", "socket-transaction-aborts"]) {
        rig.wsOpen(`/${name}?object=${object}`);
        await rig.run();
        expect([name, ...(await left())]).toEqual([name, 200, "[]"]);
      }
      // One whose peer's close waits at the gate.
      const conn = rig.wsOpen(`/socket?object=${object}`);
      await rig.run();
      rig.send(`/reply-transaction-aborts?object=${object}`, "GET");
      await rig.run();
      rig.wsClose(conn, 1000, "bye");
      await rig.run();
      expect(await left()).toEqual([200, "[]"]);
      // One that stays as the object is evicted keeps its own.
      rig.wsOpen(`/socket?object=${object}`);
      await rig.run();
      await rig.evict(`do:Rooms/${object}`);
      expect(JSON.parse((await left())[1])).toHaveLength(1);
    });
  }

  test("keeps what was written before it if its callback breaks a key", async () => {
    expect(await get("late-in-bcw")).toEqual([500, RESET]);
    expect(await rows()).toEqual({ ...MADE, same: false, k: 1 });
  });
});

describe("storage.transaction()", () => {
  test("resets the object if a foreign key fails as it commits", async () => {
    expect(await get("transaction")).toEqual([500, "internal error"]);
    expect(log).toEqual([]);
    expect(await rows()).toEqual({ ...MADE, same: false });
  });

  test("keeps a request its callback sent from leaving, unless the callback waited for it", async () => {
    for (const name of ["transaction-pays", "transaction-nested-pays", "transaction-pays-then-put", "transaction-other-pays"]) expect(await get(name)).toEqual([500, "internal error"]);
    expect(rig.payments).toEqual([]);
    expect(await get("transaction-pays-then-sync")).toEqual([500, "internal error"]);
    expect(rig.payments.splice(0).map((m) => m.kind)).toEqual(["request", "reset"]);
    rig.send("/transaction-pays-awaited", "GET");
    await rig.run();
    expect(rig.payments).toHaveLength(1);
  });

  test("doesn't keep one with the output gate off", async () => {
    await rig.close();
    await start({ outputGate: false });
    await get("transaction-pays");
    expect(rig.payments.map((m) => m.kind)).toEqual(["request", "reset"]);
    await expect(get("transaction-pays-late")).rejects.toThrow("output-gate violation: do:Rooms/a sent a request");
  });

  test("keeps a request sent once it returned from leaving", async () => {
    expect(await get("transaction-then-pay")).toEqual([500, "internal error"]);
    expect(rig.payments).toEqual([]);
  });

  for (const [name, left] of [
    ["transaction-fixed", FIXED],
    ["transaction-by-pragma", { ...FIXED, seat: [1, 9], late: [] }],
    ["transaction-rollback", MADE],
  ] as const) {
    test(`is fine if none fails then (${name})`, async () => {
      expect((await get(name))[0]).toBe(200);
      expect(await rows()).toEqual(left);
    });
  }
});

describe("a WebSocket's message", () => {
  const LOST = "close:1006:Connection ended";
  for (const object of ["a", "plain"]) {
    test(`leaves if the object fails after it, but not if it aborts at once or its transaction can't commit (${object})`, async () => {
      for (const [name, got] of Object.entries({
        "send-bcw": ["sent", LOST],
        "send-abort": [LOST],
        "send-sync-abort": ["sent", LOST],
        "send-bcw-abort": ["sent", LOST],
        "close-abort": [LOST],
        "close-sleep-abort": ["close:4001:bye"],
        "in-nested-abort": ["sent", LOST],
        "in-read-abort": ["sent", LOST],
        "in-throws-abort": ["sent", LOST],
        "in-rollback-abort": ["sent", LOST],
        ...(object === "a"
          ? {
              "late-send": [LOST],
              "send-late": ["sent", LOST],
              "send-transaction": [LOST],
              "close-late": ["close:4001:bye"],
              "in-late": [LOST],
              "in-then-late": [LOST],
              "in-close-late": [LOST],
              "in-insert-or-rollback": [LOST],
              "in-sleep-late": ["sent", LOST],
              "in-nested-late": ["sent", LOST],
              "in-nested-throws-late": ["sent", LOST],
            }
          : {}),
      })) {
        const conn = rig.wsOpen(`/socket?object=${object}`);
        await rig.run();
        rig.wsSend(conn, name);
        await rig.run();
        await rig.timers(`do:Rooms/${object}`, (rig.T += 5n * MS));
        await rig.run();
        expect([name, ...rig.frames(conn)]).toEqual([name, "ws-accept", ...got]);
      }
    });
  }
});

describe("an RPC method's answer", () => {
  for (const object of ["a", "plain"]) {
    test(`leaves if the object fails after it, unless it waited for a write or the object aborts at once (${object})`, async () => {
      for (const [name, got] of Object.entries({
        "put-bcw": [500, "mine"],
        "bcw-sleep": [200, "answer"],
        abort: [500, "mine"],
        "throw-bcw": [500, "own"],
        "throw-digest-bcw-put": [500, "own"],
        "throw-abort": [500, "mine"],
        ...(object === "a"
          ? {
              bcw: [200, "answer"],
              "bcw-abort": [200, "answer"],
              "digest-bcw-put": [200, "answer"],
              late: [500, RESET],
              transaction: [200, "answer"],
              "put-transaction": [500, "internal error"],
            }
          : {}),
      })) {
        expect([name, ...(await get(`call-${name}?object=${object}`))]).toEqual([name, ...got]);
        await rig.timers(`do:Rooms/${object}`, (rig.T += 5n * MS));
        await rig.run();
      }
    });
  }
});

describe("a MessageChannel's message", () => {
  for (const [name, runtime] of RUNTIMES) {
    test(`neither ends the turn nor lets anything out (${name})`, async () => {
      await rig.close();
      await start({ runtime: runtime() });
      expect(await get("message-abort")).toEqual([500, "mine"]);
      expect(rig.payments).toEqual([]);
      expect(await rows()).toEqual({ ...MADE, same: false });
      for (const object of ["a", "plain"]) expect(await get(`left-message-abort?object=${object}`)).toEqual([500, "mine"]);
      const c = rig.send("/message-room", "GET");
      await rig.run();
      expect(rig.payments.map((m) => m.kind)).toEqual(["request"]);
      expect(rig.response(c)).toEqual({ status: 200, text: '"ok"' });
      expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 9], late: [9] });
    });
  }
});

describe("the first read of a request's body", () => {
  for (const how of ["text", "json", "clone", "request", "reader"]) {
    test(`ends the turn, if there is a body (${how})`, async () => {
      expect(await get(`read-${how}-then-room`)).toEqual([200, "[]"]);
      expect(await get(`read-${how}-then-abort`)).toEqual([500, "mine"]);
      expect(rig.payments).toEqual([]);
      expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 9], late: [9] });
      // A request leaves then only if it didn't wait for a write.
      expect(await get(`read-${how}-then-abort`, "{}")).toEqual([500, "mine"]);
      expect(rig.payments).toEqual([]);
      expect(await get(`read-${how}-pays-then-abort`, "{}")).toEqual([500, "mine"]);
      expect(rig.payments.map((m) => m.kind)).toEqual(["request", "reset"]);
      expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 5, 9], late: [9] });
      await rig.close();
      await start({});
      expect(await get(`read-${how}-then-room`, "{}")).toEqual([500, RESET]);
      expect(await rows()).toEqual({ ...MADE, same: false });
    });
  }

  for (const [name, options] of [["coalesce: true", {}], ["coalesce: false", { coalesce: false }]] as const) {
    test(`ends the turn when the body is an answer's, or is sent on (${name})`, async () => {
      await rig.close();
      await start(options);
      await get("make?object=other");
      expect(await get("read-answer-then-room")).toEqual([500, RESET]);
      expect(await rows()).toEqual({ ...MADE, same: false });
      expect(await get("read-answer-then-abort")).toEqual([500, "mine"]);
      expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 5] });
      expect(await get("read-send-on-late", "{}")).toEqual([500, RESET]);
      expect(await get("read-send-on-slow", "{}")).toEqual([500, RESET]);
      expect(await get("read-text-then-room", "")).toEqual([500, RESET]);
      expect(await get("read-empty-answer")).toEqual([500, RESET]);
      await rig.close();
      await start(options);
      await get("make?object=other");
      expect(await get("read-send-on", "{}")).toEqual([200, "2"]);
      await rig.close();
      await start(options);
      expect(await get("read-echo", "{}")).toEqual([200, "{}"]);
      expect(await get("read-in-transaction", "{}")).toEqual([500, "mine"]);
      expect(rig.payments.map((m) => m.kind)).toEqual(["request", "reset"]);
    });
  }

  test("doesn't count local work after it as rounds", async () => {
    await rig.close();
    await start({ maxRounds: 10 });
    await get("make?object=other");
    expect(await get("read-then-local-work", "{}")).toEqual([200, "0"]);
  });

  test("with what was written since it was asked for, and gives all of it", async () => {
    expect(await get("read-early", "{}")).toEqual([500, "mine"]);
    expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 5] });
    await rig.close();
    await start({});
    expect(await get("read-large", "x".repeat(3_000_000))).toEqual([200, "3000000"]);
  });
});

describe("a reply that's complete", () => {
  for (const [name, options] of [...RUNTIMES.map(([name, runtime]) => [name, () => ({ runtime: runtime() })] as const), ["coalesce: false", () => ({ coalesce: false })], ["outputGate: false", () => ({ outputGate: false })]] as const) {
    test(`doesn't leave if code of the handler's still runs and fails the object (${name})`, async () => {
      await rig.close();
      await start(options());
      for (const [end, error] of [["late", RESET], ["bcw", "mine"], ["abort", "mine"]] as const) {
        for (const wait of ["ticks", "digest", "sync"]) {
          expect([wait, end, ...(await get(`left-${wait}-${end}`))]).toEqual([wait, end, 500, error]);
          expect([wait, end, ...(await get(`left-${wait}-${end}-after-timer`))]).toEqual([wait, end, 500, error]);
          expect([wait, end, ...(await get(`left-${wait}-${end}-with-timer`))]).toEqual([wait, end, 500, error]);
          // sync() ended the turn: a reply that waited for a write leaves, unless the object aborts at once.
          const stored = wait === "sync" && end !== "abort";
          expect([wait, end, ...(await get(`left-write-${wait}-${end}`))]).toEqual([wait, end, ...(stored ? [200, "null"] : [500, error])]);
          await get("unwrite");
          // So does a socket, an abort or not. Without a write, it opens if a key breaks after it.
          const opening = rig.wsOpen(`/left-write-${wait}-${end}-socket`);
          await rig.run();
          expect([wait, end, rig.frames(opening)[0]]).toEqual([wait, end, wait === "sync" ? "ws-accept" : "response"]);
          await get("unwrite");
          const c = rig.wsOpen(`/left-${wait}-${end}-socket`);
          await rig.run();
          if (wait === "sync" && end === "late") {
            expect(rig.frames(c)).toEqual(["ws-accept", "close:1006:Connection ended"]);
            continue;
          }
          expect([wait, end, ...rig.frames(c)]).toEqual([wait, end, "response"]);
          expect(rig.response(c)).toMatchObject({ status: 500, text: error });
        }
        // Its own error does, unless what it wrote can't be stored.
        const before = rig.replies.length;
        expect([end, ...(await get(`left-${end}-then-throw`))]).toEqual([end, 500, end === "late" ? RESET : "the handler's"]);
        expect(rig.replies.slice(before).flatMap((r) => r.out).filter((m) => m.from === "do:Rooms/a")).toHaveLength(1);
      }
    });

    test(`isn't held or failed by a timer that's due (${name})`, async () => {
      await rig.close();
      await start(options());
      for (const name of ["early-late", "early-bcw?object=plain", "early-abort?object=plain"]) expect(await get(name)).toEqual([200, "null"]);
      expect(await rows()).toEqual({ ...MADE, same: false });
      expect(await get("rpc-early")).toEqual([200, "early"]);
      expect(await get("early-throw")).toEqual([500, "mine"]);
      log.length = 0;
      await get("early-two?object=plain");
      await rig.timers("do:Rooms/plain", (rig.T += 5n * MS));
      expect(log.splice(0)).toEqual(["1", "2"]);
      await get("early-two-and-digest?object=plain");
      await rig.timers("do:Rooms/plain", (rig.T += 5n * MS));
      expect(log).toEqual(["1", "2", "3"]);
      const from = rig.client.length;
      rig.send("/early-stream?object=plain", "GET");
      await rig.run();
      await rig.timers("do:Rooms/plain", (rig.T += 5n * MS));
      await rig.run();
      expect(rig.client.slice(from).map((m) => m.kind)).toEqual(["response", "chunk", "chunk", "end"]);
    });
  }
});

test("a complete reply of an Effect object isn't failed by a timer that's due", async () => {
  await rig.close();
  const fetch: typeof efx.fetch = () =>
    Effect.promise(async () => {
      setTimeout(() => state!.storage.sql.exec("insert into c values (9)"), 0);
      return new Response("early");
    });
  let state: Parameters<typeof efx.layer>[1] | undefined;
  const layer: typeof efx.layer = (tear, s, env) => {
    state = s;
    s.storage.sql.exec("create table if not exists p (id integer primary key); create table if not exists c (p integer references p(id) deferrable initially deferred)");
    return efx.layer(tear, s, env);
  };
  rig = new Rig(fixtureHost({ runtime: effect({ patchBuiltins: true }), durableObjects: { Efx: { ...efx, layer, fetch } } }));
  await rig.open();
  const c = rig.send("/efx/a/early");
  await rig.run();
  expect(rig.response(c)).toMatchObject({ status: 200, text: "early" });
});

test("timers that an Effect object's layer waits for go on after their digests", async () => {
  await rig.close();
  const layer: typeof efx.layer = (tear, s, env) => {
    s.storage.sql.exec("create table if not exists c (p integer references c(p))");
    return Layer.mergeAll(efx.layer(tear, s, env), Layer.effectDiscard(Effect.promise(() => threeTimers(0))));
  };
  rig = new Rig(fixtureHost({ runtime: effect({ patchBuiltins: true }), durableObjects: { Efx: { ...efx, layer } } }));
  await rig.open();
  log.length = 0;
  rig.send("/efx/a/get");
  await rig.run();
  expect(log).toEqual([1, 2, 3].flatMap((n) => [`timer ${n}`, `code after ${n}`]));
});

describe("deleteAll()", () => {
  for (const object of ["a", "plain"]) {
    for (const name of ["throw", "abort"]) {
      test(`has deleted everything at the call, even if the object is reset next (${name}, ${object})`, async () => {
        await get(`plain-sync-transaction-then-abort?object=plain`);
        expect(await get(`delete-all-then-${name}?object=${object}`)).toEqual([500, "mine"]);
        expect(await get(`tables?object=${object}`)).toEqual([200, "[]"]);
      });
    }
  }

  for (const object of ["a", "plain"]) {
    for (const [name, left] of [["", []], ["-throws", []], ["-makes", [{ name: "kept" }]]] as const) {
      test(`ends transactionSync too, which then fails (${object}${name})`, async () => {
        await get("plain-sync-transaction-then-abort?object=plain");
        expect(await get(`delete-all-in-sync-transaction${name}?object=${object}`)).toEqual([500, "internal error"]);
        expect(await get(`tables?object=${object}`)).toEqual([200, JSON.stringify(left)]);
      });
    }
  }

  test("drops tables that refer to each other, and leaves foreign keys on", async () => {
    expect(await get("delete-all")).toEqual([200, '[[{"foreign_keys":1}],[]]']);
  });

  test("doesn't mind a key that would fail as the turn ends", async () => {
    expect(await get("delete-all-late")).toEqual([200, "[]"]);
  });

  test("stays done if a key of a new table fails later", async () => {
    expect(await get("delete-all-then-late")).toEqual([500, RESET]);
    expect(await get("tables")).toEqual([200, "[]"]);
  });

  test("leaves the next statements checked at once, if it isn't awaited", async () => {
    expect(await get("delete-all-not-awaited")).toEqual([500, FAILED]);
  });

  test("turns foreign keys on again", async () => {
    expect(await get("delete-all-off")).toEqual([200, '[{"foreign_keys":1}]']);
  });

  for (const object of ["a", "plain"]) {
    for (const [name, how] of [["storage", "rejects"], ["txn", "throws"], ["nested", "rejects"], ["other-code", "rejects"], ["kept-txn", "throws"]] as const) {
      test(`is refused in a transaction, which goes on (${name} ${how}, ${object})`, async () => {
        expect(await get(`delete-all-in-${name}?object=${object}`)).toEqual([200, `["${how}: Cannot call deleteAll() within a transaction",null]`]);
        expect(await get(`keys?object=${object}`)).toEqual([200, '["k"]']);
      });
    }
  }

  test("leaves new tables' keys checked at each statement", async () => {
    expect(await get("delete-all-then-insert")).toEqual([500, FAILED]);
  });
});

describe("SQL that begins or ends a transaction", () => {
  for (const name of ["begin", "commit", "end", "rollback", "savepointa", "releasea", "aROLLBACK", "explainbegin", "explainqueryplancommit"]) {
    test(`is refused, and keeps what was written (${name})`, async () => {
      const [status, text] = await get(`sql-${name}`);
      expect(status).toBe(500);
      expect(text).toStartWith("To execute a transaction, please use the state.storage.transaction() or state.storage.transactionSync() APIs");
      expect(await rows()).toEqual({ ...MADE, room: [1, 2, 5], k: 1 });
    });
  }
});

describe("an object without foreign keys", () => {
  test("has them once \"alter table\" adds one", async () => {
    expect(await get("plain-alter-then-late?object=new")).toEqual([500, RESET]);
  });

  test("completes its storage calls before a blockConcurrencyWhile callback starts", async () => {
    expect((await get("plain-get-before-bcw?object=new"))[0]).toBe(200);
    expect(log).toEqual(["read", "callback"]);
  });

  test("is reset, and its code stops, when SQL undid a transaction()", async () => {
    expect(await get("plain-transaction-or-rollback?object=new")).toEqual([500, "internal error"]);
    expect(log).toEqual([]);
  });

  test("keeps its writes when it aborts after transactionSync (workerd undoes them: tear opens no turn here)", async () => {
    await get("plain-sync-transaction-then-abort?object=plain");
    expect(await get("plain-rows?object=plain")).toEqual([200, '[{"n":3}]']);
  });

  test("stays one after a query that only mentions them", async () => {
    await get("plain-mention?object=plain");
    await get("plain-then-abort?object=plain");
    expect(await get("plain-rows?object=plain")).toEqual([200, '[{"n":2}]']);
  });

  test("is reset if SQL undoes transactionSync", async () => {
    expect(await get("plain-or-rollback?object=plain")).toEqual([500, "internal error"]);
    expect(await get("plain-rows?object=plain")).toEqual([200, '[{"n":1}]']);
  });
});

describe("SQL that undoes the turn", () => {
  test("resets the object, and keeps what it writes next (insert or rollback)", async () => {
    expect(await get("or-rollback")).toEqual([500, "internal error"]);
    expect(await rows()).toEqual({ ...MADE, same: false, room: [1, 2, 6] });
  });

  for (const [how, room, k] of [
    ["caught", [1, 2, 6], 1],
    ["alone", [1, 2], null],
    ["thrown", [1, 2], null],
  ] as const) {
    test(`resets the object in transaction() too, and keeps what it writes next (${how})`, async () => {
      expect(await get(`transaction-or-rollback-${how}`)).toEqual([500, "internal error"]);
      expect(log).toEqual([]);
      expect(await rows()).toEqual({ ...MADE, same: false, room, k });
    });
  }

  test("a throw after rollback() is still the app's own", async () => {
    expect(await get("transaction-rollback-then-throw")).toEqual([200, '"mine"']);
    expect(await rows()).toEqual(MADE);
  });

  test("insert or abort only undoes itself", async () => {
    expect((await get("or-abort"))[0]).toBe(200);
    expect(await rows()).toEqual({ ...MADE, room: [1, 2, 5] });
  });
});

describe("in an Effect object's layer", () => {
  for (const [parent, wait, status] of [
    ["insert into p values (9)", "sync", 200],
    ["", "sync", 500],
    ["insert into p values (9)", "kv", 200],
    ["", "kv", 500],
  ] as const) {
    test(`${parent === "" ? "fails the request it was built for" : "is fine once the parent is there"} (${wait})`, async () => {
      await rig.close();
      const layer: typeof efx.layer = (tear, state, env) => {
        const build = async () => {
          state.storage.sql.exec(`create table p (id integer primary key); create table c (p integer references p(id) deferrable initially deferred); insert into c values (9); ${parent}`);
          await (wait === "sync" ? state.storage.sync() : (env["KV"] as KVNamespace).put("k", "1"));
          state.storage.sql.exec("insert or ignore into p values (9)");
          await state.storage.sync();
        };
        return Layer.mergeAll(efx.layer(tear, state, env), Layer.effectDiscard(Effect.promise(build)));
      };
      rig = new Rig(fixtureHost({ runtime: effect(), durableObjects: { Efx: { ...efx, layer } } }));
      await rig.open();
      const c = rig.send("/efx/a/incr");
      await rig.run();
      expect(rig.response(c)!.status).toBe(status);
      if (status === 500) expect(rig.response(c)!.text).toBe(RESET);
    });
  }
});

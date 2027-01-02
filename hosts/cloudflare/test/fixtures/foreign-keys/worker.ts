/**
 * `/<case>` runs that case in the object `a` (or `?object=`), whose tables have foreign keys: `seat`'s is checked at
 * each statement, `late`'s as the transaction ends. `/` gives the rows, and whether the object is
 * the instance that made the tables.
 */
import { scrypt } from "node:crypto";
import type { DurableObjectNamespace, DurableObjectState, KVNamespace } from "../../../src/index.ts";
import { log } from "../log.ts";

interface Env {
  ROOMS: DurableObjectNamespace;
  KV: KVNamespace;
  PAYMENTS_URL: string;
}

declare const WebSocketPair: new () => { 0: WebSocket; 1: WebSocket };

const LATE = "insert into late values (9)";
const ROOM = "insert into room values (9)";
/** How deleteAll() is refused, and with what. */
const refused = async (storage: { deleteAll(): Promise<void> }) => {
  let how = "throws";
  try {
    const done = storage.deleteAll();
    how = "rejects";
    await done;
  } catch (err) {
    return `${how}: ${(err as Error).message}`;
  }
  return "done";
};
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const digest = () => crypto.subtle.digest("SHA-256", new Uint8Array(8));

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      const { pathname, searchParams } = new URL(req.url);
      const room = env.ROOMS.get(env.ROOMS.idFromName(searchParams.get("object") ?? "a"));
      if (pathname.startsWith("/call-")) return new Response(await (room as unknown as Rooms).call(pathname.slice(6)));
      if (pathname === "/rpc-early") return new Response(await (room as unknown as Rooms).early());
      return await room.fetch(req);
    } catch (err) {
      return new Response((err as Error).message, { status: 500 });
    }
  },
};

let wake = () => {};
/** Three timers due at the same time, with code after each that waits for digests. */
export const threeTimers = (ms: number) =>
  Promise.all(
    [1, 2, 3].map(async (n) => {
      await sleep(ms);
      log.push(`timer ${n}`);
      await digest();
      await digest();
      log.push(`code after ${n}`);
    }),
  );
/** Sends a request that the code doesn't wait for. */
const pay = (o: Rooms) => fetch(`${o.env.PAYMENTS_URL}/charge`).catch(() => {});
const peer = (o: Rooms) => o.env.ROOMS.get(o.env.ROOMS.idFromName("other"));

/** Hashes on another thread, and tear can't tell how long it takes. */
const slowLocalWork = () => new Promise((resolve) => scrypt("a", "b", 64, resolve));

const DEFER = "pragma defer_foreign_keys = on";
const SEAT = "insert into seat values (9)";
const LIST = "select id from room";
/** `pragma defer_foreign_keys = on`, then a read, then a row that comes before its parent. */
const PRAGMA_READS: Record<string, (o: Rooms) => unknown> = {
  unread: (o) => (o.storage.sql.exec(LIST), o.sql(SEAT)),
  "one-left": (o) => (o.storage.sql.exec(LIST).next(), o.sql(SEAT)),
  "in-a-loop": (o) => {
    for (const _ of o.storage.sql.exec(LIST)) return o.sql(SEAT);
  },
  "unread-after-a-wait": async (o) => (o.storage.sql.exec(LIST), await sleep(1), o.sql(SEAT)),
  read: (o) => (o.sql(LIST), o.sql(SEAT)),
  "read-with-next": (o) => {
    const rows = o.storage.sql.exec(LIST);
    while (!rows.next().done);
    o.sql(SEAT);
  },
  "read-raw": (o) => [[...o.storage.sql.exec(LIST).raw()], o.sql(SEAT)],
  "read-one": (o) => (o.storage.sql.exec(`${LIST} where id = 1`).one(), o.sql(SEAT)),
  "read-none": (o) => (o.storage.sql.exec(`${LIST} where id = 77`), o.sql(SEAT)),
  "read-in-the-turn": (o) => {
    const rows = o.storage.sql.exec(LIST);
    o.sql(SEAT);
    rows.toArray();
    o.sql(SEAT);
  },
  "read-later": (o) => {
    const rows = o.storage.sql.exec(LIST);
    o.sql("pragma defer_foreign_keys");
    rows.toArray();
    o.sql(SEAT);
  },
  size: (o) => [o.storage.sql.databaseSize, o.sql(SEAT)],
};

/** "one", and 1 ms later "two". */
const slowStream = () =>
  new ReadableStream({
    async start(c) {
      c.enqueue(new TextEncoder().encode("one "));
      await sleep(1);
      c.enqueue(new TextEncoder().encode("two"));
      c.close();
    },
  });

function slowCallback(o: Rooms, via: string, how: string): void {
  const callback = async () => {
    if (how !== "syncs") await sleep(8);
    else await o.storage.sync();
    if (how === "throws" || how === "syncs") throw new Error("the callback's");
    if (how === "breaks") o.sql(LATE);
    if (how === "aborts") o.state.abort("mine");
  };
  (via === "bcw" ? o.state.blockConcurrencyWhile(callback) : o.storage.transaction(callback)).catch(() => {});
}

type Case = (o: Rooms, req: Request) => unknown;
/** Waits for a message of a `MessageChannel`. */
const message = () => new Promise((resolve) => { const { port1, port2 } = new MessageChannel(); port1.onmessage = resolve; port2.postMessage(1); });
const ticks = async () => { for (let i = 0; i < 3; i++) await null; };
const mine = async () => { throw new Error("mine"); };
/** What an object still does after the RPC method `call(<name>)` answered. */
const AFTER: Record<string, (o: Rooms) => unknown> = {
  bcw: (o) => o.state.blockConcurrencyWhile(mine),
  "bcw-abort": (o) => o.state.blockConcurrencyWhile(async () => o.state.abort("mine")),
  "digest-bcw-put": async (o) => (await digest(), o.state.blockConcurrencyWhile(async () => (await o.storage.put("k", 1), mine()))),
  "put-bcw": (o) => (void o.storage.put("k", 1), o.state.blockConcurrencyWhile(mine)),
  "bcw-sleep": (o) => o.state.blockConcurrencyWhile(async () => (await sleep(1), mine())),
  abort: async (o) => (await ticks(), o.state.abort("mine")),
  "throw-bcw": (o) => o.state.blockConcurrencyWhile(mine),
  "throw-digest-bcw-put": async (o) => (await digest(), o.state.blockConcurrencyWhile(async () => (await o.storage.put("k", 1), mine()))),
  "throw-abort": async (o) => (await ticks(), o.state.abort("mine")),
  late: async (o) => (await ticks(), o.sql(LATE)),
  transaction: (o) => o.storage.transaction(async () => void o.sql(LATE)),
  "put-transaction": (o) => (void o.storage.put("k", 1), o.storage.transaction(async () => void o.sql(LATE))),
};
/** What an object does as it gets the message `<name>`. */
const FRAMES: Record<string, (o: Rooms, ws: WebSocket) => unknown> = {
  "late-send": (o, ws) => (o.sql(LATE), ws.send("sent")),
  "send-late": (o, ws) => (ws.send("sent"), o.sql(LATE)),
  "send-bcw": (o, ws) => (ws.send("sent"), o.state.blockConcurrencyWhile(async () => { throw new Error("mine"); })),
  "send-abort": (o, ws) => (ws.send("sent"), o.state.abort("mine")),
  "send-sync-abort": async (o, ws) => (ws.send("sent"), await o.storage.sync(), o.state.abort("mine")),
  "send-bcw-abort": (o, ws) => (ws.send("sent"), o.state.blockConcurrencyWhile(async () => o.state.abort("mine"))),
  // Sent once the callback returned, before its commit.
  "send-transaction": (o, ws) => o.storage.transaction(async () => { o.sql(LATE); void ticks().then(() => ws.send("sent")); }),
  // Sent inside the callback.
  "in-late": (o, ws) => o.storage.transaction(async () => (o.sql(LATE), ws.send("sent"))),
  "in-then-late": (o, ws) => o.storage.transaction(async () => (ws.send("sent"), o.sql(LATE))),
  "in-close-late": (o, ws) => o.storage.transaction(async () => (o.sql(LATE), ws.close(4001, "bye"))),
  "in-sleep-late": (o, ws) => o.storage.transaction(async () => (ws.send("sent"), await sleep(1), o.sql(LATE))),
  "in-insert-or-rollback": (o, ws) => o.storage.transaction(async () => (ws.send("sent"), o.sql("insert or rollback into room values (1)"))).catch(() => {}),
  "in-nested-late": (o, ws) => o.storage.transaction(async () => (await o.storage.transaction(async () => ws.send("sent")), o.sql(LATE), ws.send("lost"))),
  "in-nested-throws-late": (o, ws) => o.storage.transaction(async () => (await o.storage.transaction(async () => (ws.send("sent"), mine())).catch(() => {}), o.sql(LATE))),
  "in-nested-abort": (o, ws) => o.storage.transaction(async () => (await o.storage.transaction(async () => ws.send("sent")), o.state.abort("mine"))),
  "in-read-abort": async (o, ws) => (await o.storage.transaction(async () => ws.send("sent")), o.state.abort("mine")),
  "in-throws-abort": async (o, ws) => (await o.storage.transaction(async () => (ws.send("sent"), mine())).catch(() => {}), o.state.abort("mine")),
  "in-rollback-abort": async (o, ws) => (await o.storage.transaction(async (txn) => (ws.send("sent"), txn.rollback())), o.state.abort("mine")),
  "close-late": (o, ws) => (ws.close(4001, "bye"), o.sql(LATE)),
  "close-abort": (o, ws) => (ws.close(4001, "bye"), o.state.abort("mine")),
  "close-sleep-abort": async (o, ws) => (ws.close(4001, "bye"), await sleep(1), o.state.abort("mine")),
};
const CASES: Record<string, Case> = {
  // Checked at once.
  insert: (o) => o.sql("insert into seat values (9)"),
  "insert-other": (o) => o.sql("insert into seat values (7)"),
  "delete-parent": (o) => o.sql("delete from room where id = 1"),
  "delete-k": (o) => o.storage.delete("k"),
  "delete-5-6": (o) => o.sql("delete from room where id in (5, 6)"),
  cascade: (o) => o.sql("delete from room where id = 2"),
  "off-after-reads": (o) => {
    for (const read of ["select * from room", "values (1)", "explain select 1", "with r as (select 1) select * from r"]) o.sql(read);
    return [o.sql("pragma foreign_keys = off"), o.sql("insert into seat values (9)")];
  },
  off: (o) => [o.sql("pragma foreign_keys = off"), o.sql("insert into seat values (9)")],
  // Checked as the turn ends.
  late: (o) => (o.sql("insert into room values (5)"), void o.storage.put("k", 1), o.sql(LATE)),
  "late-pragma": (o) => [o.sql("pragma defer_foreign_keys = on"), o.sql("insert into seat values (9)")],
  "late-after-put": async (o) => (await o.storage.put("k", 1), o.sql(LATE)),
  "late-new-tables": (o) => o.sql("create table p (id integer primary key); create table c (p integer references p(id) deferrable initially deferred); insert into c values (9)"),
  "late-new-tables-sync-transaction": (o) =>
    o.storage.transactionSync(() => o.sql("create table p (id integer primary key); create table c (p integer references p(id) deferrable initially deferred); insert into c values (9)")),
  "fixed-new-tables-sync-transaction": (o) => {
    o.storage.transactionSync(() => o.sql("create table p (id integer primary key); create table c (p integer references p(id) deferrable initially deferred); insert into c values (9)"));
    return [o.sql("insert into p values (9)"), o.sql("select * from c")];
  },
  "late-sync-transaction": (o) => o.storage.transactionSync(() => o.sql(LATE)),
  "late-alarm": async (o) => (await o.storage.setAlarm(Date.now() + 1000), log.push("set")),
  "late-throws": (o) => {
    o.sql(LATE);
    throw new Error("mine");
  },
  "pay-then-late": (o) => (void pay(o), o.sql(LATE)),
  "pay-then-digest-late": async (o) => (void pay(o), await digest(), o.sql(LATE)),
  "pay-then-timer-late": async (o) => (void pay(o), await sleep(0), o.sql(LATE)),
  "pay-then-sync-late": async (o) => (void pay(o), await o.storage.sync(), o.sql(LATE)),
  "pay-then-bcw-late": async (o) => (void pay(o), await o.state.blockConcurrencyWhile(async () => {}), void pay(o), o.sql(LATE)),
  "pay-then-transaction-late": async (o) => (void pay(o), await o.storage.transaction(async () => {}), void pay(o), o.sql(LATE)),
  "pay-then-bcw-abort": async (o) => (void pay(o), await o.state.blockConcurrencyWhile(async () => {}), o.state.abort("mine")),
  "pay-then-sync-abort": async (o) => (void pay(o), await o.storage.sync(), o.state.abort("mine")),
  "pay-then-kv-late": async (o) => (void pay(o), await o.env.KV.get("k"), o.sql(LATE)),
  "pay-then-late-sync": async (o) => (void pay(o), o.sql(LATE), await o.storage.sync()),
  "late-then-pay": async (o) => (o.sql(LATE), await fetch(`${o.env.PAYMENTS_URL}/charge`)),
  "late-then-kv": async (o) => (o.sql(LATE), await o.env.KV.put("k", "1")),
  kv: (o) => o.env.KV.get("k"),
  "late-then-socket": (o) => {
    const { 0: client, 1: server } = new WebSocketPair();
    o.state.acceptWebSocket(server);
    o.sql(LATE);
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  },
  socket: (o) => {
    const { 0: client, 1: server } = new WebSocketPair();
    o.state.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client } as ResponseInit);
  },
  // What ends the turn.
  "late-sync": async (o) => (o.sql(LATE), await o.storage.sync(), log.push("went on"), o.sql(ROOM)),
  "late-timer": async (o) => (o.sql(LATE), await sleep(5), log.push("went on"), o.sql(ROOM)),
  "late-timer-0": async (o) => (o.sql(LATE), await sleep(0), log.push("went on"), o.sql(ROOM)),
  "late-timers": async (o) => {
    setTimeout(() => (log.push("first"), o.sql(LATE)), 2);
    setTimeout(() => (log.push("went on"), o.sql(ROOM)), 4);
    await sleep(5);
  },
  "late-after-timer-0": async (o) => (o.sql("insert into room values (5)"), void o.storage.put("k", 1), await sleep(0), o.sql(LATE)),
  "bcw-throws": async (o) => {
    setTimeout(() => log.push("went on"), 0);
    await o.state.blockConcurrencyWhile(async () => {
      o.sql("insert into room values (5)");
      throw new Error("mine");
    });
  },
  // What is written after the call, before the callback starts.
  "bcw-throws-after-write": async (o) => {
    const done = o.state.blockConcurrencyWhile(async () => {
      throw new Error("mine");
    });
    o.sql("insert into room values (5)");
    await done;
  },
  "bcw-throws-after-put": async (o) => {
    const done = o.state.blockConcurrencyWhile(async () => {
      o.sql("insert into room values (5)");
      throw new Error("mine");
    });
    await o.storage.put("k", 1);
    await done;
  },
  "bcw-late-after-write": async (o) => {
    const done = o.state.blockConcurrencyWhile(async () => o.sql(LATE));
    o.sql("insert into room values (5)");
    await done;
  },
  "bcw-throws-after-another": async (o) => {
    void o.state.blockConcurrencyWhile(async () => o.sql("insert into room values (5)"));
    await o.state.blockConcurrencyWhile(async () => {
      throw new Error("mine");
    });
  },
  "bcw-throws-caught": (o) => {
    o.sql("insert into room values (5)");
    void o.storage.put("k", 1);
    o.state.blockConcurrencyWhile(async () => Promise.reject(new Error("mine"))).catch(() => {});
  },
  "bcw-throws-later": (o) => {
    o.sql("insert into room values (5)");
    const callback = async () => {
      await o.storage.get("k");
      await sleep(3);
      o.sql("insert into room values (6)");
      await fetch(`${o.env.PAYMENTS_URL}/charge`);
      throw new Error("mine");
    };
    o.state.blockConcurrencyWhile(callback).catch(() => {});
  },
  "bcw-ends": (o) => {
    o.sql("insert into room values (7)");
    void o.state.blockConcurrencyWhile(async () => (await sleep(3), log.push("ran")));
  },
  ...Object.fromEntries(
    Object.entries({
      ticks: () => ticks(),
      digest: () => digest(),
      get: (o) => o.storage.get("k"),
      put: (o) => o.storage.put("k", 1),
      timer: () => sleep(0),
    } satisfies Record<string, Case>).map(([wait, run]) => [
      `bcw-order-${wait}`,
      async (o: Rooms) => {
        const done = o.state.blockConcurrencyWhile(async () => void log.push("callback"));
        log.push("called");
        await run(o);
        log.push("waited");
        await done;
      },
    ]),
  ),
  "bcw-then-abort": (o) => {
    void o.state.blockConcurrencyWhile(async () => void log.push("callback")).catch(() => {});
    o.state.abort("mine");
  },
  "late-in-bcw": (o) => {
    void o.storage.put("k", 1);
    void o.state.blockConcurrencyWhile(async () => o.sql(LATE));
  },
  "late-bcw-goes-on": async (o) => (await o.state.blockConcurrencyWhile(async () => o.sql(LATE)), log.push("went on"), await sleep(1), log.push("waited")),
  "late-bcw-then-delete-all": async (o) => (await o.state.blockConcurrencyWhile(async () => o.sql(LATE)), await o.storage.deleteAll()),
  "late-bcw-then-fixed": async (o) => (await o.state.blockConcurrencyWhile(async () => o.sql(LATE)), o.sql(ROOM)),
  "late-bcw": async (o) => (o.sql(LATE), await o.state.blockConcurrencyWhile(async () => log.push("went on")), o.sql(ROOM)),
  "late-transaction": async (o) => (o.sql(LATE), await o.storage.transaction(async () => (log.push("went on"), o.sql(ROOM)))),
  "goes-on": async (o) => {
    const add = (id: number) => o.sql(`insert into room values (${id})`);
    add(5);
    await o.storage.sync();
    add(6);
    await o.state.blockConcurrencyWhile(async () => add(7));
    await o.storage.transaction(async () => add(8));
    add(9);
    await o.env.KV.put("k", "1");
    o.sql(LATE);
  },
  "move-alarm": async (o) =>
    o.state.blockConcurrencyWhile(async () => {
      await fetch(`${o.env.PAYMENTS_URL}/charge`);
      await o.storage.setAlarm(Date.now() + 9000);
    }),
  // And what doesn't.
  "fixed-at-once": (o) => [o.sql(LATE), o.sql(ROOM)],
  "fixed-in-one-script": (o) => o.sql(`${LATE}; ${ROOM}`),
  "fixed-after-storage": async (o) => (o.sql(LATE), await o.storage.get("k"), await o.storage.put("k", 1), await o.storage.getAlarm(), await null, o.sql(ROOM)),
  "fixed-after-sync-transaction": (o) => [o.storage.transactionSync(() => o.sql(LATE)), o.sql(ROOM)],
  "fixed-by-pragma": (o) => [o.sql("pragma defer_foreign_keys = on"), o.sql("insert into seat values (9)"), o.sql(ROOM)],
  "fixed-by-pragma-later": async (o) => (o.sql("pragma defer_foreign_keys = on"), await sleep(5), o.sql("insert into seat values (9)"), o.sql(ROOM)),
  "fixed-by-pragma-read": (o) => [o.sql("pragma defer_foreign_keys = on"), o.sql("pragma defer_foreign_keys"), o.sql("insert into seat values (9)"), o.sql(ROOM)],
  "fixed-by-pragma-in-script": (o) => o.sql(`pragma defer_foreign_keys = on; insert into seat values (9); ${ROOM}`),
  "fixed-by-pragma-and-read-in-script": (o) => o.sql(`pragma defer_foreign_keys = on; select * from room; insert into seat values (9); ${ROOM}`),
  "fixed-by-pragma-after-get": async (o) => (o.sql("pragma defer_foreign_keys = on"), await o.storage.get("none"), o.sql("pragma defer_foreign_keys"), o.sql("insert into seat values (9)"), o.sql(ROOM)),
  "pragma-then-abort": (o) => (o.sql("pragma defer_foreign_keys = on"), o.state.abort("crash")),
  "pragma-then-with-replace": (o) => [o.sql("pragma defer_foreign_keys = on"), o.sql("with r as (select replace('a', 'a', 'b') from room) select * from r"), o.sql("insert into seat values (9)")],
  "pragma-then-with": (o) => [o.sql("pragma defer_foreign_keys = on"), o.sql("with r as (select * from room) select * from r"), o.sql("insert into seat values (9)")],
  "late-with": (o) => o.sql("with r as (select 9 as id) insert into late select id from r"),
  "pragma-then-values": (o) => [o.sql("pragma defer_foreign_keys = on"), o.sql("values (1)"), o.sql("explain select 1"), o.sql("insert into seat values (9)"), o.sql(ROOM)],
  // The pragma is run again once the cursor is done, which is then read again.
  "pragma-after-rows": (o) => {
    o.sql("pragma defer_foreign_keys = on");
    const done = o.storage.sql.exec("select * from room");
    done.toArray();
    o.sql("pragma defer_foreign_keys = on");
    return [done.toArray(), o.sql("insert into seat values (9)"), o.sql(ROOM)];
  },
  "socket-rows": (o) => o.sql("select conn from _tear_ws"),
  "pragma-then-rows": (o) => [o.sql("pragma defer_foreign_keys = on"), o.sql("select * from room"), o.sql("insert into seat values (9)")],
  "pragma-then-write": async (o) => (o.sql("pragma defer_foreign_keys = on"), o.sql("insert into room values (5)"), await sleep(5), o.sql("insert into seat values (9)")),
  // storage.transaction().
  transaction: async (o) => (await o.storage.transaction(async (txn) => (await txn.put("k", 1), o.sql(LATE))), log.push("went on"), await sleep(5), log.push("still there")),
  "transaction-then-pay": async (o) => (await o.storage.transaction(async () => o.sql(LATE)), await fetch(`${o.env.PAYMENTS_URL}/charge`)),
  "transaction-pays-late": (o) => o.storage.transaction(async () => { o.sql(LATE); void ticks().then(() => pay(o)); }),
  "transaction-pays": (o) => o.storage.transaction(async () => (o.sql(LATE), void pay(o))),
  "transaction-nested-pays": (o) => o.storage.transaction(async () => (await o.storage.transaction(async () => void pay(o)), o.sql(LATE))),
  "transaction-pays-then-put": (o) => o.storage.transaction(async () => (o.sql(LATE), void pay(o), await o.storage.put("k", 1))),
  // Other code's request, sent while the transaction waits for a timer. `sync()` doesn't let it out then.
  "transaction-other-pays": async (o) => {
    const done = o.storage.transaction(async () => (await o.storage.put("k", 1), await sleep(5), o.sql(LATE)));
    await sleep(1);
    void pay(o);
    await o.storage.sync();
    await done;
  },
  "transaction-pays-then-sync": (o) => o.storage.transaction(async () => (o.sql(LATE), void pay(o), await o.storage.sync())),
  "transaction-pays-awaited": (o) => o.storage.transaction(async () => (o.sql(LATE), await fetch(`${o.env.PAYMENTS_URL}/charge`))),
  "transaction-fixed": (o) => o.storage.transaction(async () => (o.sql(LATE), await sleep(5), o.sql(ROOM))),
  "transaction-by-pragma": (o) => (o.sql("pragma defer_foreign_keys = on"), o.storage.transaction(async () => (o.sql("insert into seat values (9)"), o.sql(ROOM)))),
  "transaction-rollback": (o) => o.storage.transaction(async (txn) => (o.sql(LATE), txn.rollback())),
  ...Object.fromEntries(Object.entries(PRAGMA_READS).map(([name, f]) => [`pragma-${name}`, async (o: Rooms) => (o.sql(DEFER), await f(o), o.sql(ROOM))])),
  // A timer that's due as the handler returns.
  "early-late": (o) => void setTimeout(() => o.sql(LATE), 0),
  "early-bcw": (o) => void setTimeout(() => o.state.blockConcurrencyWhile(async () => { throw new Error("mine"); }), 0),
  "early-throw": (o) => {
    setTimeout(() => o.sql(LATE), 0);
    throw new Error("mine");
  },
  "early-two-and-digest": () => {
    void digest();
    setTimeout(() => {
      log.push("1");
      void digest();
      setTimeout(() => log.push("3"), 0);
    }, 0);
    setTimeout(() => log.push("2"), 0);
  },
  "early-stream": (o) => {
    void o.storage.put("k", 1);
    const { readable, writable } = new TransformStream();
    const writer = writable.getWriter();
    void writer.write(new TextEncoder().encode("one")).then(() => sleep(1)).then(() => writer.write(new TextEncoder().encode("two"))).then(() => writer.close());
    return new Response(readable);
  },
  "early-two": () => [1, 2].forEach((n) => setTimeout(() => log.push(`${n}`), 0)),
  "early-abort": (o) => void setTimeout(() => o.state.abort("mine"), 0),
  // Code that still runs once the handler ended, and fails the object.
  ...Object.fromEntries(
    Object.entries({
      late: (o) => o.sql(LATE),
      bcw: (o) => o.state.blockConcurrencyWhile(async () => { throw new Error("mine"); }),
      abort: (o) => o.state.abort("mine"),
    } satisfies Record<string, Case>).flatMap(([end, fail]) =>
      Object.entries({
        ticks: async () => { for (let i = 0; i < 50; i++) await null; },
        digest,
        sync: (o) => o.storage.sync(),
      } satisfies Record<string, (o: Rooms) => Promise<unknown>>).flatMap(([wait, go]) => {
        const leave = (o: Rooms) => void go(o).then(() => fail(o)).catch(() => {});
        return [
          [`left-${wait}-${end}`, leave],
          [`left-write-${wait}-${end}`, (o: Rooms) => (o.sql("insert into room values (5)"), leave(o))],
          [`left-write-${wait}-${end}-socket`, (o: Rooms, req: Request) => (o.sql("insert into room values (5)"), leave(o), CASES.socket!(o, req))],
          [`left-${wait}-${end}-after-timer`, async (o: Rooms) => (await sleep(5), leave(o))],
          [`left-${wait}-${end}-with-timer`, (o: Rooms) => (setTimeout(() => {}, 0), leave(o))],
          [`left-${wait}-${end}-socket`, (o: Rooms, req: Request) => (leave(o), CASES.socket!(o, req))],
          ...(wait === "ticks" ? [[`left-${end}-then-throw`, (o: Rooms) => { leave(o); throw new Error("the handler's"); }] as [string, Case]] : []),
        ] satisfies [string, Case][];
      }),
    ),
  ),
  unwrite: (o) => void o.sql("delete from room where id = 5"),
  // What the code waits for in these is no timer, so the turn goes on.
  ...Object.fromEntries(
    Object.entries({
      room: (o) => o.sql(ROOM),
      abort: (o) => o.state.abort("mine"),
    } satisfies Record<string, Case>).flatMap(([end, run]) => [
      [`message-${end}`, async (o: Rooms) => (o.sql(LATE), void pay(o), await message(), run(o), "ok")],
      [`left-message-${end}`, (o: Rooms) => void message().then(() => run(o)).catch(() => {})],
    ] satisfies [string, Case][]),
  ),
  // The first read of the request's body.
  ...Object.fromEntries(
    Object.entries({
      text: (req) => req.text(),
      json: (req) => req.json().catch(() => {}),
      clone: (req) => req.clone().text(),
      request: (req) => new Request(req).text(),
      reader: (req) => req.body?.getReader().read(),
    } satisfies Record<string, (req: Request) => unknown>).flatMap(([how, read]) => [
      [`read-${how}-then-room`, async (o: Rooms, req: Request) => (o.sql(LATE), await read(req), o.sql(ROOM))],
      [`read-${how}-pays-then-abort`, async (o: Rooms, req: Request) => (void pay(o), await read(req), o.state.abort("mine"))],
      [`read-${how}-then-abort`, async (o: Rooms, req: Request) => (o.sql("insert into room values (5)"), void pay(o), await read(req), o.state.abort("mine"))],
    ] satisfies [string, Case][]),
  ),
  // Of another object's answer, and a body that's sent on.
  "read-answer-then-room": async (o) => {
    const answer = await peer(o).fetch("http://x/");
    o.sql(LATE);
    await answer.text();
    o.sql(ROOM);
  },
  "read-answer-then-abort": async (o) => {
    const answer = await peer(o).fetch("http://x/");
    o.sql("insert into room values (5)");
    await answer.text();
    o.state.abort("mine");
  },
  "read-empty-answer": async (o) => {
    const answer = await peer(o).fetch("http://x/empty");
    o.sql(LATE);
    await answer.text();
    o.sql(ROOM);
  },
  empty: () => new Response(null),
  "read-send-on": async (o, req) => {
    o.sql("insert into room values (5)");
    return peer(o).fetch("http://x/read-large", { method: "POST", body: req.body });
  },
  "read-send-on-late": async (o, req) => {
    o.sql(LATE);
    return peer(o).fetch("http://x/read-large", { method: "POST", body: req.body });
  },
  // The body sent on only asks for the one it got once other local work is done.
  "read-send-on-slow": async (o, req) => {
    o.sql(LATE);
    const body = new ReadableStream({
      async pull(c) {
        await slowLocalWork();
        c.enqueue(new Uint8Array(await req.arrayBuffer()));
        c.close();
      },
    });
    return peer(o).fetch("http://x/read-large", { method: "POST", body });
  },
  "read-then-local-work": async (o, req) => {
    o.sql("insert into room values (5)");
    await req.text();
    const body = new ReadableStream({
      async pull(c) {
        await slowLocalWork();
        c.close();
      },
    });
    return peer(o).fetch("http://x/read-large", { method: "POST", body });
  },
  "read-echo": (o, req) => (o.sql("insert into room values (5)"), new Response(req.body)),
  "read-in-transaction": (o, req) => o.storage.transaction(async () => (void pay(o), await req.text(), o.state.abort("mine"))),
  "read-early": async (o, req) => {
    const body = req.text();
    o.sql("insert into room values (5)");
    await body;
    o.state.abort("mine");
  },
  "read-large": async (o, req) => (o.sql("insert into room values (5)"), (await req.text()).length),
  // deleteAll().
  "delete-all-then-throw": (o) => o.state.blockConcurrencyWhile(async () => {
    void o.storage.deleteAll();
    throw new Error("mine");
  }),
  "delete-all-in-sync-transaction": (o) => o.storage.transactionSync(() => void o.storage.deleteAll()),
  "delete-all-in-sync-transaction-throws": (o) => o.storage.transactionSync(() => {
    void o.storage.deleteAll();
    throw new Error("mine");
  }),
  "delete-all-in-sync-transaction-makes": (o) => o.storage.transactionSync(() => {
    void o.storage.deleteAll();
    o.sql("create table kept (id integer primary key)");
  }),
  "delete-all-then-abort": (o) => {
    void o.storage.deleteAll();
    o.state.abort("mine");
  },
  "delete-all": async (o) => (await o.storage.deleteAll(), [o.sql("pragma foreign_keys"), o.sql("select name from sqlite_master where name in ('room', 'seat', 'late', 'kept')")]),
  "delete-all-late": async (o) => (o.sql(LATE), await o.storage.deleteAll(), o.sql("select name from sqlite_master where name in ('room', 'seat', 'late', 'kept')")),
  "delete-all-then-insert": async (o) => (await o.storage.deleteAll(), o.sql("create table room (id integer primary key); create table seat (room integer references room(id))"), o.sql("insert into seat values (9)")),
  "delete-all-then-late": async (o) => (await o.storage.deleteAll(), o.sql("create table room (id integer primary key); create table late (room integer references room(id) deferrable initially deferred)"), o.sql(LATE)),
  "delete-all-not-awaited": (o) => {
    void o.storage.deleteAll();
    return o.sql("create table room (id integer primary key); create table seat (room integer references room(id)); insert into seat values (9)");
  },
  ...Object.fromEntries(
    Object.entries({
      storage: (o) => o.storage.transaction(async () => [await refused(o.storage), await o.storage.put("k", 1)]),
      txn: (o) => o.storage.transaction(async (txn) => [await refused(txn), await txn.put("k", 1)]),
      nested: (o) => o.storage.transaction(() => o.storage.transaction(async () => [await refused(o.storage), await o.storage.put("k", 1)])),
      "other-code": async (o) => {
        const { promise: started, resolve: start } = Promise.withResolvers<void>();
        const result = started.then(() => refused(o.storage));
        await o.storage.transaction(async () => (start(), await o.storage.put("k", 1)));
        return [await result, null];
      },
      "kept-txn": async (o) => {
        const txn = await o.storage.transaction(async (txn) => (await txn.put("k", 1), { txn }));
        return [await refused(txn.txn), null];
      },
    } satisfies Record<string, (o: Rooms) => Promise<unknown>>).map(([name, f]) => [`delete-all-in-${name}`, f]),
  ),
  "delete-all-off": async (o) => (o.sql("pragma foreign_keys = off"), await o.storage.deleteAll(), o.sql("pragma foreign_keys")),
  keys: async (o) => [...(await o.storage.list()).keys()],
  tables: (o) => o.sql("select name from sqlite_master where name in ('room', 'seat', 'late', 'kept')"),
  "or-rollback": (o) => {
    o.sql("insert into room values (5)");
    try {
      o.sql("insert or rollback into room values (1)");
    } catch {}
    o.sql("insert into room values (6)");
  },
  ...Object.fromEntries(
    ["caught", "alone", "thrown"].map((how) => [
      `transaction-or-rollback-${how}`,
      async (o: Rooms) => {
        try {
          await o.storage.transaction(async () => {
            if (how !== "alone") o.sql("insert into room values (5)");
            try {
              o.sql("insert or rollback into room values (1)");
            } catch (err) {
              if (how === "thrown") throw err;
            }
            if (how === "caught") {
              await o.storage.put("k", 1);
              o.sql("insert into room values (6)");
            }
          });
        } catch {}
        log.push("went on");
      },
    ]),
  ),
  "transaction-rollback-then-throw": (o) =>
    o.storage
      .transaction(async (txn) => {
        o.sql("insert into room values (5)");
        txn.rollback();
        throw new Error("mine");
      })
      .catch((err: Error) => err.message),
  "or-abort": (o) => {
    o.sql("insert into room values (5)");
    try {
      o.sql("insert or abort into room values (1)");
    } catch {}
  },
  // Without foreign keys.
  "plain-sync-transaction-then-abort": (o) => {
    o.sql("create table plain (n integer); insert into plain values (1)");
    o.storage.transactionSync(() => o.sql("insert into plain values (2)"));
    o.sql("insert into plain values (3)");
    o.state.abort("bye");
  },
  "plain-mention": (o) => o.sql("create table plain (n); insert into plain values ('references')"),
  "plain-then-abort": (o) => {
    o.sql("insert into plain values ('references')");
    o.state.abort("bye");
  },
  "plain-transaction-or-rollback": async (o) => {
    o.sql("create table plain (n integer primary key); insert into plain values (1)");
    await o.storage.transaction(async () => {
      try {
        o.sql("insert or rollback into plain values (1)");
      } catch {}
    });
    log.push("went on");
  },
  "plain-alter-then-late": async (o) => {
    o.sql("create table parent (id integer primary key); create table child (n)");
    o.sql("alter table child add column parent references parent(id) deferrable initially deferred");
    await o.storage.sync();
    o.sql("insert into child (parent) values (9)");
  },
  "plain-get-before-bcw": async (o) => {
    void o.storage.get("k").then(() => log.push("read"));
    await o.state.blockConcurrencyWhile(async () => log.push("callback"));
  },
  "plain-or-rollback": (o) => {
    o.sql("create table plain (n integer primary key); insert into plain values (1)");
    o.storage.transactionSync(() => o.sql("insert or rollback into plain values (1)"));
  },
  "plain-rows": (o) => o.sql("select count(*) as n from plain"),
  // Waits for a promise that another object settles, so it goes on while that one runs.
  "late-in-other-run-fixed-after-get": async (o) => {
    await new Promise<void>((resolve) => (wake = resolve));
    o.sql(LATE);
    await o.storage.get("k");
    o.sql(ROOM);
  },
  "late-in-other-run": async (o) => {
    await new Promise<void>((resolve) => (wake = resolve));
    o.sql(LATE);
    await sleep(0);
    o.sql(ROOM);
  },
  ...Object.fromEntries(
    Object.entries({
      reply: (o) => o.sql("insert into room values (5)"),
      kv: async (o) => (o.sql("insert into room values (5)"), await o.env.KV.put("k", "1")),
      late: (o) => o.sql(LATE),
      "left-late": (o, req) => CASES["left-ticks-late"]!(o, req),
      "or-rollback": (o, req) => CASES["or-rollback"]!(o, req),
      "bcw-throws": (o, req) => CASES["bcw-throws"]!(o, req),
    } satisfies Record<string, Case>).map(([name, then]) => [`other-run-${name}`, async (o: Rooms, req: Request) => (await new Promise<void>((resolve) => (wake = resolve)), await then(o, req), "done")]),
  ),
  wake: () => wake(),
  // Ends the turn without waiting for it, and fixes the key before it waits for anything else.
  ...Object.fromEntries(
    Object.entries({
      sync: (o) => o.storage.sync(),
      bcw: (o) => o.state.blockConcurrencyWhile(async () => void (await o.storage.get("k"))),
    } satisfies Record<string, (o: Rooms) => Promise<unknown>>).flatMap(([name, end]) => [
      [`late-${name}-fixed`, (o: Rooms) => (o.sql(LATE), void end(o), o.sql(ROOM))],
      [`late-${name}-fixed-later`, async (o: Rooms) => (o.sql(LATE), void end(o), await null, await o.storage.get("k"), await null, await null, await null, o.sql(ROOM))],
      [`late-${name}-fixed-after-digest`, async (o: Rooms) => (o.sql(LATE), void end(o), await digest(), o.sql(ROOM))],
    ]),
  ),
  "sync-in-sync-transaction": (o) => {
    try {
      o.storage.transactionSync(() => {
        o.sql("insert into room values (5)");
        void o.storage.sync();
        o.sql("insert into room values (6)");
        throw new Error("undo");
      });
    } catch {}
  },
  // Storage calls made just before a transaction that fails begins.
  ...Object.fromEntries(
    [0, 2, 4, 5, 6].map((ticks) => [
      `put-before-transaction-${ticks}`,
      async (o: Rooms) => {
        const other = async () => {
          for (let i = 0; i < ticks; i++) await null;
          await o.storage.put("k", 1);
        };
        const failing = o.storage.transaction(async () => {
          throw new Error("mine");
        });
        await Promise.all([failing.catch(() => {}), other()]);
      },
    ]),
  ),
  // Two calls that end the turn, at once.
  "two-syncs": (o) => {
    o.sql("insert into room values (5)");
    return Promise.all([o.storage.sync().then(() => o.sql(LATE)), o.storage.sync().then(() => o.sql(ROOM))]);
  },
  ...Object.fromEntries(
    Object.entries({
      put: (o) => o.storage.put("k", 1),
      sync: (o) => o.storage.sync(),
      transaction: (o) => o.storage.transaction(async () => {}),
    } satisfies Record<string, (o: Rooms) => Promise<unknown>>).flatMap(([name, wait]) =>
      [0, 1, 2].map((ticks) => [
        `transaction-and-${name}-${ticks}`,
        async (o: Rooms) => {
          const other = async () => {
            for (let i = 0; i < ticks; i++) await null;
            await wait(o);
            o.sql("insert into room values (5)");
          };
          await Promise.all([o.storage.transaction(async () => o.sql("insert into room values (6)")), other()]);
        },
      ]),
    ),
  ),
  "bcw-sync-throws": (o) =>
    o.state.blockConcurrencyWhile(async () => {
      o.sql("insert into room values (5)");
      void o.storage.sync();
      throw new Error("mine");
    }),
  // Code after two timers due at the same time.
  ...Object.fromEntries(
    Object.entries({
      late: [(o) => o.sql(LATE), (o) => o.sql(ROOM)],
      kept: [(o) => o.sql("insert into room values (5)"), (o) => o.sql(LATE)],
      abort: [(o) => o.sql("insert into room values (5)"), (o) => o.state.abort("bye")],
      "abort-first": [(o) => o.state.abort("bye"), (o) => o.sql("insert into room values (5)")],
    } satisfies Record<string, [Case, Case]>).map(([name, cases]) => [
      `together-${name}`,
      (o: Rooms) => Promise.all(cases.map(async (then, i) => (await sleep(2), log.push(`timer ${i + 1}`), then(o)))),
    ]),
  ),
  "together-three": () =>
    Promise.all(
      [1, 2, 3].map(async (n) => {
        await sleep(2);
        log.push(`timer ${n}`);
        for (let i = 0; i < 8; i++) await null;
        log.push(`code after ${n}`);
      }),
    ),
  "together-bcw": (o) =>
    Promise.all(
      [1, 2, 3].map(async (n) => {
        await sleep(2);
        log.push(`timer ${n}`);
        const done = o.state.blockConcurrencyWhile(async () => log.push(`callback ${n}`));
        await digest();
        await done;
        log.push(`code after ${n}`);
      }),
    ),
  "together-digest": () => threeTimers(2),
  // The same, once the handler has returned.
  "together-digest-returned": () => void threeTimers(2),
  ...Object.fromEntries(
    (["handle", "id"] as const).map((by) => [
      `together-cleared-by-${by}`,
      async (o: Rooms) => {
        setTimeout(async () => {
          log.push("first");
          await o.storage.get("k");
          clearTimeout(by === "id" ? Number(second) : second);
          log.push("cleared");
        }, 2);
        const second = setTimeout(() => log.push("second"), 2);
        await sleep(5);
      },
    ]),
  ),
  "together-throws": async (o) => {
    setTimeout(() => o.sql("insert into room values (5)"), 2);
    setTimeout(() => {
      throw new Error("the timer's");
    }, 2);
    await sleep(5);
  },
  // Two timers that fire in one step: does the first one's code after its wait run before the second?
  ...Object.fromEntries(
    Object.entries({
      sync: (o) => o.storage.sync(),
      transaction: (o) => o.storage.transaction(async () => {}),
      bcw: (o) => o.state.blockConcurrencyWhile(async () => {}),
      "delete-all": (o) => o.storage.deleteAll(),
    } satisfies Record<string, (o: Rooms) => Promise<unknown>>).map(([name, wait]) => [
      `timers-${name}`,
      async (o: Rooms) => {
        setTimeout(async () => (o.sql("insert into room values (5)"), await wait(o), log.push("first")), 2);
        setTimeout(() => log.push("second"), 4);
        await sleep(5);
      },
    ]),
  ),
  // What a handler gives while a callback of blockConcurrencyWhile or transaction runs.
  ...Object.fromEntries(
    ["bcw", "transaction"].flatMap((via) =>
      ["ends", "throws", "syncs", "breaks", "aborts"].flatMap((how) =>
        ["", "-put", "-sql"].flatMap((write) => {
          const start = (o: Rooms) => {
            if (write === "-put") void o.storage.put("k", 5);
            if (write === "-sql") o.sql("insert or replace into room values (5)");
            slowCallback(o, via, how);
          };
          return [
            [`reply-${via}-${how}${write}`, (o: Rooms) => (start(o), "reply")],
            [`stream-${via}-${how}${write}`, (o: Rooms) => (start(o), new Response(slowStream()))],
            [`socket-${via}-${how}${write}`, (o: Rooms, req: Request) => (start(o), CASES.socket!(o, req))],
            [`error-${via}-${how}${write}`, (o: Rooms) => (start(o), Promise.reject(new Error("the handler's")))],
          ];
        }),
      ),
    ),
  ),
  // SQL that would end the turn.
  ...Object.fromEntries(
    ["begin", "commit", "end", "rollback", "savepoint a", "release a", "/* a */ ROLLBACK", "explain begin", "explain query plan commit"].map((sql) => [
      `sql-${sql.replace(/\W/g, "")}`,
      async (o: Rooms) => {
        o.sql("insert into room values (5)");
        await o.storage.put("k", 1);
        return o.sql(sql);
      },
    ]),
  ),
};

export class Rooms {
  readonly state: DurableObjectState;
  readonly env: Env;
  private made = false;

  constructor(state: DurableObjectState, env: Env) {
    this.state = state;
    this.env = env;
    if (state.id.name !== "waits") return;
    this.sql("create table child (parent references child)");
    void state.blockConcurrencyWhile(() => threeTimers(0));
  }

  get storage() {
    return this.state.storage;
  }

  sql(query: string): unknown[] {
    return this.storage.sql.exec(query).toArray();
  }

  async fetch(req: Request): Promise<Response> {
    const name = new URL(req.url).pathname.slice(1);
    if (name === "make") {
      this.made = true;
      this.sql(`create table room (id integer primary key); create table seat (room integer references room(id));
        create table late (room integer references room(id) deferrable initially deferred);
        create table cascades (room integer references room(id) on delete cascade);
        create table kept (room integer references room(id) on delete restrict);
        insert into room values (1), (2); insert into seat values (1); insert into kept values (1); insert into cascades values (2)`);
      return new Response("made");
    }
    if (name === "") {
      const rows = (table: string) => this.sql(`select * from ${table} order by 1`).map((r) => Object.values(r as object)[0]);
      return Response.json({ same: this.made, room: rows("room"), seat: rows("seat"), late: rows("late"), cascades: rows("cascades"), k: (await this.storage.get("k")) ?? null, sockets: this.state.getWebSockets().length });
    }
    const out = await CASES[name]!(this, req);
    return out instanceof Response ? out : Response.json(out ?? null);
  }

  async early(): Promise<string> {
    setTimeout(() => this.sql(LATE), 0);
    return "early";
  }

  async alarm(): Promise<void> {
    log.push("alarm");
    this.sql(LATE);
  }

  call(name: string): string {
    Promise.resolve(AFTER[name]!(this)).catch(() => {});
    if (name.startsWith("throw")) throw new Error("own");
    return "answer";
  }

  webSocketMessage(ws: WebSocket, message: string): unknown {
    return FRAMES[message]!(this, ws);
  }
}

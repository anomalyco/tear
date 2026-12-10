/** Storage files: alarms re-armed on reopen, WAL for read-only observation. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DoStore, StorageFile, detLibPath } from "../src/index.ts";

describe("storage files", () => {
  test("reopening a file (a restarted host) re-arms an alarm that fired but never finished", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tear-cf-")), "x.sqlite");
    const a = new DoStore(path);
    a.setAlarm(5n);
    a.markRunning();
    expect(a.pendingAlarmNs()).toBeNull();
    a.close();
    const b = new DoStore(path);
    expect(b.pendingAlarmNs()).toBe(5n);
    b.close();
  });

  test("the file is in WAL mode, so read-only observation sees committed data while a write is open", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tear-cf-")), "y.sqlite");
    const store = new DoStore(path);
    expect(store.db.query<{ journal_mode: string }, []>("pragma journal_mode").get()!.journal_mode).toBe(detLibPath() !== null ? "delete" : "wal");
    store.put("k", 1);
    store.db.run("begin");
    store.put("k", 2);
    expect(new StorageFile(path).get("k")).toBe(1);
    store.db.run("commit");
    expect(new StorageFile(path).get("k")).toBe(2);
    store.close();
  });

  test("list({ prefix }) with a non-BMP prefix (an emoji) finds its keys, live and read-only", () => {
    const path = join(mkdtempSync(join(tmpdir(), "tear-cf-")), "emoji.sqlite");
    const store = new DoStore(path);
    for (const k of ["🎉:a", "🎉:b", "🎉x", "🎊:c", "a", "🔑/a", "🔑/b"]) store.put(k, k.length);
    expect([...store.list({ prefix: "🎉:" }).keys()]).toEqual(["🎉:a", "🎉:b"]);
    expect([...store.list({ prefix: "🔑/" }).keys()]).toEqual(["🔑/a", "🔑/b"]);
    expect([...store.list({ prefix: "🎉" }).keys()]).toEqual(["🎉:a", "🎉:b", "🎉x"]);
    expect([...store.list({ prefix: "é🎉" }).keys()]).toEqual([]);
    expect([...new StorageFile(path).list({ prefix: "🎉:" }).keys()]).toEqual(["🎉:a", "🎉:b"]);
    store.close();
  });
});

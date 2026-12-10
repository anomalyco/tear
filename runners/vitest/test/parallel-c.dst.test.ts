import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";
import { dst } from "../src/index.ts";
import { recordFingerprint } from "./_fingerprint.ts";

test("parallel worker c deterministic fingerprint", async () => {
  await dst.advanceMs(99000);
  const uuids = Array.from({ length: 4 }, () => crypto.randomUUID());
  const kp = crypto.generateKeyPairSync("ed25519");
  const pubDer = kp.publicKey.export({ type: "spki", format: "der" }).toString("hex");

  const f = path.join(dst.dataDir, "p-c.txt");
  fs.writeFileSync(f, uuids.join(","));
  const stat = fs.statSync(f);

  const db = new DatabaseSync(":memory:");
  let row: Record<string, unknown>;
  try {
    row = db.prepare("SELECT datetime('now') AS dt, hex(randomblob(8)) AS rb").get() as Record<string, unknown>;
  } finally {
    db.close();
  }

  expect(fs.readdirSync(dst.dataDir)).toEqual(["p-c.txt"]);

  recordFingerprint("parallel-c", {
    tag: "c",
    pid: process.pid,
    nowMs: Date.now(),
    mtimeMs: Math.trunc(stat.mtimeMs),
    ino: stat.ino,
    uuids,
    pubDer,
    row,
  });
});

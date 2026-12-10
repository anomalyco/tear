import crypto from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "@jest/globals";
import { dst, virtualPidForFile } from "@tear/jest-runner";

test("parallel worker b produces deterministic fingerprint", async () => {
  expect(process.pid).toBe(Number(virtualPidForFile("test/parallel-b.dst.test.mjs")));
  await dst.advanceMs(2000);
  const uuid = crypto.randomUUID();
  const { publicKey } = crypto.generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ type: "spki", format: "pem" }).toString();
  const db = new DatabaseSync(":memory:");
  const row = db.prepare("SELECT datetime('now') AS dt, hex(randomblob(8)) AS rb").get();
  db.close();

  process.stdout.write(
    "__TEAR_FP__ " +
      JSON.stringify({
        file: "test/parallel-b.dst.test.mjs",
        test: "parallel-b",
        data: {
          pid: process.pid,
          now: Date.now(),
          uuid,
          pubPem,
          row,
        },
      }) +
      "\n",
  );
});

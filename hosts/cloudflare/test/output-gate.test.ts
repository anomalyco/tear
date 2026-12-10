/**
 * The output gate: a message sent while a storage write is unconfirmed is held until the write
 * completes, and dropped if the object is reset first. With the gate off (a planted adapter bug),
 * the built-in check fails the request loudly.
 */
import { expect, test } from "bun:test";
import { Rig, fixtureHost } from "./helpers.ts";

test("a message claiming an unconfirmed write never leaves if the write is lost", async () => {
  const rig = new Rig(fixtureHost());
  await rig.open();
  const c = rig.send("/probe/o/put-notify-abort");
  const replies = await rig.run();
  expect(replies.every((r) => r.ok)).toBe(true);
  expect(rig.payments).toEqual([]);
  expect(rig.response(c)!.status).toBe(500);
  expect(rig.platform.storageFile("do:Probe/o").get("saved")).toBeUndefined();
  await rig.close();
});

test("a held message goes out once its write is confirmed", async () => {
  const rig = new Rig(fixtureHost());
  await rig.open();
  const c = rig.send("/probe/o/put-respond");
  await rig.run();
  expect(rig.response(c)!.text).toBe("responded");
  expect(rig.platform.storageFile("do:Probe/o").get("x")).toBe(42);
  await rig.close();
});

test("without the gate, the built-in check fails the request as an output-gate violation", async () => {
  const rig = new Rig(fixtureHost({ outputGate: false }));
  await rig.open();
  rig.send("/probe/o/put-notify-abort");
  const replies = await rig.run();
  const failed = replies.find((r) => !r.ok);
  expect(failed !== undefined && !failed.ok && failed.error).toMatchObject({ kind: "defect", message: expect.stringContaining("output-gate violation: do:Probe/o sent a request") });
  await rig.close();
});

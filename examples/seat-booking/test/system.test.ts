/**
 * The test's declaration without running it: two hosts with their nodes and links, the fake
 * services, the test's metadata, and the wrangler file's bindings. `test/tear.test.ts` runs the
 * same file under the real `tear test`.
 */
import { describe, expect, test } from "bun:test";
import { linkAllows } from "@anomaly/tear/mbt";
import bookingSystem, { client, edge, NODE } from "../booking.system.ts";

describe("the test file", () => {
  test("a client host and a cloudflare() worker host; links reach dynamic nodes by pattern", () => {
    expect(Object.keys(bookingSystem.hosts)).toEqual(["client", "worker"]);
    expect(bookingSystem.services).toEqual(["payments", "email"]);
    expect(client.nodes).toEqual(["client"]);
    expect(client.preload).toEqual(["@tear/host/preload", "@tear/host/preload-builtins"]);
    expect(edge.nodes).toEqual(["worker"]);
    expect(edge.dynamic).toEqual(["do:Inventory/*"]);
    expect(edge.preload).toEqual(["@tear/host/preload", "@tear/host/preload-builtins"]);
    const links = bookingSystem.links!;
    expect(linkAllows(links, "client", "worker")).toBe(true);
    expect(linkAllows(links, "worker", NODE)).toBe(true);
    expect(linkAllows(links, "worker", "worker")).toBe(true); // the email queue
    expect(linkAllows(links, "worker", "email")).toBe(true);
    expect(linkAllows(links, NODE, "payments")).toBe(true);
    expect(linkAllows(links, "worker", "payments")).toBe(false);
  });

  test("the test: a name, the planted bug and a step budget", () => {
    expect(bookingSystem.id).toBe("seat-booking");
    expect(bookingSystem.bug).toBe("check-then-act-across-fetch");
    expect(bookingSystem.maxSteps).toBe(10);
  });

  test("the wrangler file's bindings: the object, D1 and the email queue", () => {
    const w = edge.adapter.wrangler;
    expect(w.durableObjects).toEqual([{ name: "INVENTORY", className: "Inventory" }]);
    expect(w.d1Databases.map((d) => d.binding)).toEqual(["DB"]);
    expect(w.queueProducers).toEqual([{ binding: "EMAILS", queue: "booking-emails" }]);
    expect(w.queueConsumers.map((c) => c.queue)).toEqual(["booking-emails"]);
  });
});

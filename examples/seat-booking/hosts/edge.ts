/**
 * The `edge` host: the Worker and its `Inventory` Durable Objects on `cloudflare()`, from
 * `wrangler.toml` (its D1 database and email queue included). The objects run as Effect on tear's
 * layers; the Worker is plain JavaScript (its queue consumer calls `fetch`), so the runtime also
 * patches the globals onto the same clock and switch (`effect({ patchBuiltins: true })`).
 */
import { cloudflare } from "@anomaly/tear-cloudflare";
import { effect } from "@anomaly/tear/host/effect";
import { Layer } from "effect";
import { type Sale, type Seat, InventoryLive, expireHolds, handleInventory } from "../app/worker.ts";

export const edge = cloudflare({
  wrangler: new URL("../wrangler.toml", import.meta.url),
  runtime: effect({ patchBuiltins: true }),
  // Switches for measuring what coalescing and skipping fsync save (the README's numbers).
  coalesce: process.env["SEAT_BOOKING_COALESCE"] !== "0",
  fsync: process.env["SEAT_BOOKING_FSYNC"] === "1",
  env: ({ urls, bug }) => ({ PAYMENTS_URL: urls["payments"] ?? "", EMAIL_URL: urls["email"] ?? "", PLANTED_BUG: bug ?? "" }),
  // The app's own layer, with tear's HttpClient and runtime in place of FetchHttpClient and Effect's defaults.
  durableObjects: {
    Inventory: {
      layer: (tear, state, env) => InventoryLive(state, env).pipe(Layer.provide(tear.httpClient), Layer.provideMerge(tear.runtime)),
      fetch: handleInventory,
      alarm: () => expireHolds,
    },
  },
  // Reads the files; never wakes anything. A held seat shows with its expiry: one the alarm
  // hasn't released yet is still in storage, even once its expiry has passed.
  observe: (node, cf) => {
    if (node === "worker") {
      const table = cf.d1<{ n: number }>("DB", "select count(*) as n from sqlite_master where name = 'emails_sent'")[0]!.n;
      return { emails: table === 0 ? [] : cf.d1("DB", "select user, seat from emails_sent order by rowid") };
    }
    if (!node.startsWith("do:Inventory/")) return {};
    const file = cf.storageFile(node);
    const seats: Record<string, Seat> = {};
    for (const [key, seat] of file.list({ prefix: "seat:" }) as Map<string, Seat>) seats[key.slice("seat:".length)] = seat;
    return { seats, sales: (file.get("sales") as Sale[] | undefined) ?? [] };
  },
});

if (import.meta.main) await edge.serve();

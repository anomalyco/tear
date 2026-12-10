/**
 * The `client` host: the booking client (`app/client.ts`) as an Effect node. An action is one
 * booking request; its result is the Worker's answer.
 */
import { effectHost } from "@anomaly/tear/host/effect";
import { Effect, Layer } from "effect";
import { Booking, BookingLive } from "../app/client.ts";

/** The concert every request books. */
export const CONCERT = "concert-42";

/** One booking request, as the test and the host see it. */
export interface Req {
  readonly op: "hold" | "pay" | "cancel";
  readonly seat: string;
  readonly user: string;
}

export const client = effectHost({
  name: "client",
  layer: (tear) => BookingLive.pipe(Layer.provide(tear.httpClient), Layer.provideMerge(tear.runtime)),
  env: ({ urls }) => ({ WORKER_URL: urls["worker"] ?? "" }),
  act: (r: Req) => Booking.use((b) => b.send({ op: r.op, concert: CONCERT, seat: r.seat, user: r.user })),
  observe: () => Effect.succeed({}),
});

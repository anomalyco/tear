/**
 * The booking client: posts booking requests to the Worker and reads the answers. Effect, no tear
 * imports; the host gives it tear's `HttpClient` in place of `FetchHttpClient`.
 */
import { Config, Context, Effect, Layer } from "effect";
import { HttpClient, HttpClientRequest } from "effect/http";

export interface BookingRequest {
  readonly op: "hold" | "pay" | "cancel";
  readonly concert: string;
  readonly seat: string;
  readonly user: string;
}

export interface BookingAnswer {
  readonly status: number;
  readonly body: unknown;
}

export class Booking extends Context.Service<Booking, { readonly send: (r: BookingRequest) => Effect.Effect<BookingAnswer> }>()("seat-booking/Booking") {}

/** Needs an `HttpClient`; reads the Worker's address from `WORKER_URL`. */
export const BookingLive = Layer.effect(
  Booking,
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    const base = yield* Config.String("WORKER_URL");
    return Booking.of({
      send: (r) =>
        HttpClientRequest.post(`${base}/${r.op}`).pipe(
          HttpClientRequest.bodyJsonUnsafe({ concert: r.concert, seat: r.seat, user: r.user }),
          client.execute,
          Effect.flatMap((res) => Effect.map(res.json, (body) => ({ status: res.status, body }))),
          Effect.orDie,
        ),
    });
  }),
).pipe(Layer.orDie);

/**
 * Seat booking on Cloudflare: a Worker in front of one `Inventory` Durable Object per concert,
 * written with Effect 4. Nothing here knows about tear. The Worker's `fetch` and the `Inventory`
 * class are what Cloudflare runs; the class builds its Effect runtime from `InventoryLive` (the
 * object's storage and gate as services, plus `FetchHttpClient`), and the tear host builds the
 * same `InventoryLive` with tear's layers instead.
 *
 * - `POST /hold   {concert, seat, user}`: holds a free seat for 10 minutes and sets the object's
 *   alarm for the earliest expiry.
 * - `POST /pay    {concert, seat, user}`: checks the hold is the user's and unexpired, charges
 *   `POST $PAYMENTS_URL/charge`, and marks the seat sold. The check, the charge and the sale run
 *   under `blockConcurrencyWhile`, so no other request or alarm interleaves while the charge is
 *   in flight.
 * - `POST /cancel {concert, seat, user}`: releases the user's unexpired hold.
 * - `alarm()`: releases every hold whose expiry is `<= now`, and re-arms for the next.
 * - A sale queues a confirmation email (`EMAILS`, `ctx.waitUntil`); the Worker's `queue()`
 *   sends it with `POST $EMAIL_URL/send`, and records it in D1 (`emails_sent`) so a message
 *   delivered again (queues deliver at least once) sends nothing.
 *
 * Planted bugs (`PLANTED_BUG`):
 * - `check-then-act-across-fetch`: `/pay` skips `blockConcurrencyWhile`. Awaiting the charge
 *   opens the input gate, so a `/cancel` that arrives in between releases the hold, and the seat is
 *   sold anyway once the charge returns: a cancelled seat sold.
 * - `alarm-races-pay`: `/pay` trusts the alarm to have released expired holds and checks only
 *   that the seat is held by the user. When `/pay` and the alarm wait at the gate at the expiry
 *   instant and `/pay` goes first, an expired hold is charged and sold.
 * - `duplicate-email-on-redelivery`: `queue()` doesn't check `emails_sent` before sending, so
 *   a confirmation delivered again is emailed again.
 */
import { Clock, Context, Effect, Layer, ManagedRuntime } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

// The slice of `@cloudflare/workers-types` this app uses.
export interface Storage {
  get<T>(key: string): Promise<T | undefined>;
  put<T>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean>;
  list<T>(options?: { prefix?: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(time: number): Promise<void>;
}
export interface DurableObjectState {
  readonly storage: Storage;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}
interface Stub {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
interface Namespace {
  idFromName(name: string): unknown;
  get(id: unknown): Stub;
}
interface D1 {
  prepare(sql: string): { bind(...values: unknown[]): { first(): Promise<unknown>; run(): Promise<unknown> } };
  exec(sql: string): Promise<unknown>;
}
interface Queue {
  send(body: unknown): Promise<void>;
}
interface QueueMessage {
  readonly id: string;
  readonly body: unknown;
  ack(): void;
  retry(): void;
}
interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}
export interface Env {
  readonly INVENTORY: Namespace;
  readonly PAYMENTS_URL: string;
  readonly EMAIL_URL?: string;
  readonly DB?: D1;
  readonly EMAILS?: Queue;
  readonly PLANTED_BUG?: string;
}

/** A sale's confirmation email, as queued. */
export interface Confirmation {
  readonly concert: string;
  readonly seat: string;
  readonly user: string;
}

export const HOLD_MS = 10 * 60_000;

export type Seat = { readonly status: "held"; readonly user: string; readonly expiresAt: number } | { readonly status: "sold"; readonly user: string };
export interface Sale {
  readonly seat: string;
  readonly user: string;
}
export interface Answer {
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/** The object's storage and input gate. */
export class ObjectState extends Context.Service<ObjectState, DurableObjectState>()("seat-booking/ObjectState") {}

/** Charges a user for a seat. */
export class Payments extends Context.Service<Payments, { readonly charge: (user: string, seat: string) => Effect.Effect<boolean> }>()(
  "seat-booking/Payments",
) {}

export class Bugs extends Context.Service<Bugs, ReadonlySet<string>>()("seat-booking/Bugs") {}

const PaymentsLive = (url: string) =>
  Layer.effect(
    Payments,
    Effect.gen(function* () {
      const client = yield* HttpClient.HttpClient;
      return Payments.of({
        charge: (user, seat) =>
          HttpClientRequest.post(`${url}/charge`).pipe(
            HttpClientRequest.bodyJsonUnsafe({ user, seat }),
            client.execute,
            Effect.map((res) => res.status === 200),
            Effect.withSpan("payments.charge"),
            Effect.orElseSucceed(() => false),
          ),
      });
    }),
  );

/** Everything an `Inventory` object runs on, built from its `state` and `env`. Needs an `HttpClient`. */
export const InventoryLive = (state: DurableObjectState, env: Env) =>
  Layer.mergeAll(
    Layer.succeed(ObjectState, state),
    Layer.succeed(Bugs, new Set((env.PLANTED_BUG ?? "").split(",").filter((b) => b !== ""))),
    PaymentsLive(env.PAYMENTS_URL),
  );

const storage = Effect.gen(function* () {
  return (yield* ObjectState).storage;
});
const getSeat = (seat: string) => Effect.flatMap(storage, (s) => Effect.promise(() => s.get<Seat>(`seat:${seat}`)));
const putSeat = (seat: string, v: Seat) => Effect.flatMap(storage, (s) => Effect.promise(() => s.put(`seat:${seat}`, v)));
const dropSeat = (seat: string) => Effect.flatMap(storage, (s) => Effect.promise(() => s.delete(`seat:${seat}`)));

/** Runs `effect` with the object's input gate closed (`blockConcurrencyWhile`). */
const exclusively = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R | ObjectState> =>
  Effect.gen(function* () {
    const state = yield* ObjectState;
    const context = yield* Effect.context<R>();
    const exit = yield* Effect.promise(() => state.blockConcurrencyWhile(() => Effect.runPromiseWith(context)(Effect.exit(effect))));
    return yield* exit;
  });

const answer = (status: number, body: Record<string, unknown>): Answer => ({ status, body });

const hold = (seat: string, user: string) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const current = yield* getSeat(seat);
    if (current !== undefined && !(current.status === "held" && current.expiresAt <= now)) return answer(409, { ok: false, reason: current.status });
    const expiresAt = now + HOLD_MS;
    yield* putSeat(seat, { status: "held", user, expiresAt });
    const s = yield* storage;
    const alarm = yield* Effect.promise(() => s.getAlarm());
    if (alarm === null || alarm > expiresAt) yield* Effect.promise(() => s.setAlarm(expiresAt));
    return answer(200, { ok: true, expiresAt });
  });

const pay = (seat: string, user: string) =>
  Effect.gen(function* () {
    const bugs = yield* Bugs;
    const checkChargeSell = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      const current = yield* getSeat(seat);
      const mine = current?.status === "held" && current.user === user;
      const unexpired = current?.status === "held" && current.expiresAt > now;
      if (!mine || (!unexpired && !bugs.has("alarm-races-pay"))) return answer(409, { ok: false, reason: "not-held" });
      const payments = yield* Payments;
      if (!(yield* payments.charge(user, seat))) return answer(402, { ok: false, reason: "declined" });
      yield* putSeat(seat, { status: "sold", user });
      const s = yield* storage;
      const sales = (yield* Effect.promise(() => s.get<Sale[]>("sales"))) ?? [];
      yield* Effect.promise(() => s.put("sales", [...sales, { seat, user }]));
      return answer(200, { ok: true });
    });
    return yield* bugs.has("check-then-act-across-fetch") ? checkChargeSell : exclusively(checkChargeSell);
  });

const cancel = (seat: string, user: string) =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    const current = yield* getSeat(seat);
    if (current?.status !== "held" || current.user !== user || current.expiresAt <= now) return answer(409, { ok: false, reason: "not-held" });
    yield* dropSeat(seat);
    return answer(200, { ok: true });
  });

/** The `Inventory` object's `fetch`, as an effect. */
export const handleInventory = (request: Request) =>
  Effect.gen(function* () {
    const { seat, user } = (yield* Effect.promise(() => request.json())) as { seat: string; user: string };
    const path = new URL(request.url).pathname;
    const out = path === "/hold" ? yield* hold(seat, user) : path === "/pay" ? yield* pay(seat, user) : path === "/cancel" ? yield* cancel(seat, user) : answer(404, { ok: false });
    return Response.json(out.body, { status: out.status });
  }).pipe(Effect.withSpan("inventory.fetch"));

/** The `Inventory` object's `alarm`: releases expired holds, then re-arms for the next expiry. */
export const expireHolds = Effect.gen(function* () {
  const now = yield* Clock.currentTimeMillis;
  const s = yield* storage;
  const seats = yield* Effect.promise(() => s.list<Seat>({ prefix: "seat:" }));
  let next: number | null = null;
  for (const [key, seat] of seats) {
    if (seat.status !== "held") continue;
    if (seat.expiresAt <= now) yield* Effect.promise(() => s.delete(key));
    else next = next === null ? seat.expiresAt : Math.min(next, seat.expiresAt);
  }
  if (next !== null) yield* Effect.promise(() => s.setAlarm(next));
});

/** The Durable Object class Cloudflare instantiates. */
export class Inventory {
  readonly #runtime;

  constructor(state: DurableObjectState, env: Env) {
    this.#runtime = ManagedRuntime.make(InventoryLive(state, env).pipe(Layer.provide(FetchHttpClient.layer)));
  }

  fetch(request: Request): Promise<Response> {
    return this.#runtime.runPromise(handleInventory(request));
  }

  alarm(): Promise<void> {
    return this.#runtime.runPromise(expireHolds);
  }
}

const EMAILS_SENT = "create table if not exists emails_sent (message_id text primary key, concert text not null, seat text not null, user text not null)";

/**
 * The Worker: routes each booking request to its concert's `Inventory` object, queues a sale's
 * confirmation email, and consumes the queue.
 */
export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" || !["/hold", "/pay", "/cancel"].includes(path)) return new Response("not found", { status: 404 });
    const { concert, seat, user } = (await request.json()) as { concert: string; seat: string; user: string };
    const inventory = env.INVENTORY.get(env.INVENTORY.idFromName(concert));
    const res = await inventory.fetch(`https://inventory${path}`, { method: "POST", body: JSON.stringify({ seat, user }) });
    if (path === "/pay" && res.status === 200 && env.EMAILS !== undefined) {
      const confirmation: Confirmation = { concert, seat, user };
      ctx.waitUntil(env.EMAILS.send(confirmation));
    }
    return res;
  },

  /** Sends each confirmation once: a message delivered again finds its row in `emails_sent`. */
  async queue(batch: { readonly messages: readonly QueueMessage[] }, env: Env): Promise<void> {
    const db = env.DB!;
    await db.exec(EMAILS_SENT);
    const dedupe = !(env.PLANTED_BUG ?? "").split(",").includes("duplicate-email-on-redelivery");
    for (const msg of batch.messages) {
      const c = msg.body as Confirmation;
      if (dedupe && (await db.prepare("select 1 from emails_sent where message_id = ?").bind(msg.id).first()) !== null) {
        msg.ack();
        continue;
      }
      const res = await fetch(`${env.EMAIL_URL}/send`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ to: c.user, seat: c.seat }),
      });
      if (res.status !== 200) {
        msg.retry();
        continue;
      }
      await db.prepare("insert or ignore into emails_sent (message_id, concert, seat, user) values (?, ?, ?, ?)").bind(msg.id, c.concert, c.seat, c.user).run();
      msg.ack();
    }
  },
};

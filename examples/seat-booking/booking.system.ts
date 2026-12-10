/**
 * The seat-booking test: the `client` host (an Effect app), the `worker` host (`hosts/edge.ts`:
 * the Worker and its `Inventory` Durable Objects on `cloudflare()`), and the fake `payments` and
 * `email` services. Durable Object nodes are created on demand, so the links name them by
 * pattern; the Worker sends its own queue's messages to itself.
 *
 * The test reads the app: seats and their holds from the object's storage, the calls waiting on
 * the fake services, and the emails the Worker recorded. Its checks are the invariants the
 * planted bugs break: a charge starts on a live hold and keeps its seat held until it is
 * answered, by the time the system is quiet the alarm has released every expired hold, a seat is
 * sold once, and a redelivered confirmation sends no second email. A client request that waits on
 * a charge is pending; its answer arrives in a later step and `reply` sees it then.
 */
import { assert, choice, reply, test, type Choice, type Sent, type World } from "@anomaly/tear/mbt";
import { CONCERT, type Req, client } from "./hosts/client.ts";
import { edge } from "./hosts/edge.ts";

export { client, edge };

export const NODE = `do:Inventory/${CONCERT}`;
const QUEUE = "booking-emails";
const SEATS = ["A1", "A2"] as const;
const USER = "alice";

type Act =
  | { readonly client: Req }
  | { readonly payments: { readonly call: string; readonly part: unknown } }
  | { readonly email: { readonly call: string; readonly part: unknown } }
  | { readonly worker: { readonly kind: "redeliver"; readonly queue: typeof QUEUE } }
  | { readonly env: { readonly kind: "advance"; readonly by: { readonly ms: number } } }
  | { readonly env: { readonly kind: "evict"; readonly node: string } };

interface Held {
  readonly status: "held";
  readonly user: string;
  readonly expiresAt: number;
}
interface Sold {
  readonly status: "sold";
  readonly user: string;
}
interface InventorySnap {
  readonly seats: Readonly<Record<string, Held | Sold>>;
  readonly sales: readonly { readonly seat: string; readonly user: string }[];
}
interface WorkerSnap {
  readonly emails: readonly { readonly user: string; readonly seat: string }[];
}
interface CallBody {
  readonly seat?: unknown;
  readonly user?: unknown;
  readonly to?: unknown;
}

const inventory = (w: World): InventorySnap | undefined => w.snapshots[NODE] as InventorySnap | undefined;
const worker = (w: World): WorkerSnap | undefined => w.snapshots["worker"] as WorkerSnap | undefined;
const routeOf = (action: Act): keyof Act => Object.keys(action)[0] as keyof Act;
const nowMs = (w: World): number => Number(w.nowNs / 1_000_000n);

/** The calls waiting on the fake services, as the choices that answer them. */
function serviceChoices(w: World): Choice<Act>[] {
  const out: Choice<Act>[] = [];
  for (const call of w.calls) {
    if (call.service === "payments") out.push(choice({ payments: { call: call.id, part: reply.json(200, { ok: true }) } }, 3));
    if (call.service === "email") out.push(choice({ email: { call: call.id, part: reply.json(200, { ok: true }) } }, 3));
  }
  return out;
}

function choices(w: World): Choice<Act>[] {
  const inv = inventory(w);
  const seats = inv?.seats ?? {};
  const out = serviceChoices(w);
  const emailOpen = w.calls.some((call) => call.service === "email");
  if ((worker(w)?.emails.length ?? 0) > 0 && !emailOpen) out.push(choice({ worker: { kind: "redeliver", queue: QUEUE } }, 2));
  for (const seat of SEATS) {
    const held = seats[seat];
    if (held === undefined || (held.status === "held" && held.expiresAt <= nowMs(w))) {
      // Free, or its hold expired and the alarm hasn't released it yet: anyone may take it.
      out.push(choice({ client: { op: "hold", seat, user: USER } }));
      if (held === undefined) continue;
    }
    if (held.status === "sold") continue;
    // The holder's pay and cancel: behind a charge they wait at the object's gate, one at a time.
    out.push(choice({ client: { op: "pay", seat, user: held.user } }));
    out.push(choice({ client: { op: "cancel", seat, user: held.user } }));
  }
  const expiries = SEATS.flatMap((seat) => {
    const held = seats[seat];
    return held?.status === "held" && held.expiresAt > nowMs(w) ? [held.expiresAt] : [];
  });
  if (expiries.length > 0) {
    // With a charge in flight and another hold about to expire, moving time to it is the
    // interesting step: the alarm queues at the object's gate, behind the charge.
    const busy = w.calls.some((call) => call.service === "payments") && SEATS.filter((seat) => seats[seat]?.status === "held").length >= 2;
    out.push(choice({ env: { kind: "advance", by: { ms: Math.min(...expiries) - nowMs(w) } } }, busy ? 3 : 1));
  }
  if (!w.calls.some((call) => call.service === "payments")) {
    out.push(choice({ env: { kind: "advance", by: { ms: 60_000 } } }));
    // Evicting mid-request resets the request; only evict an object with nothing in flight.
    if (inv !== undefined) out.push(choice({ env: { kind: "evict", node: NODE } }));
  }
  return out;
}

/** A client's answer: 200 with `ok`, or the 409 the checks give for a seat it can't book. */
function learnReply(action: Act, value: unknown): void {
  if (routeOf(action) !== "client") return;
  const req = (action as { client: Req }).client;
  if (typeof value !== "object" || value === null) return;
  const r = value as { status?: unknown; body?: unknown };
  if (typeof r.status !== "number") return;
  assert(r.status === 200 || r.status === 409, "client-status", `/${req.op} ${req.seat} answered ${r.status}`);
  assert(
    (r.body as { ok?: unknown } | undefined)?.ok === (r.status === 200),
    "client-reply",
    `/${req.op} ${req.seat} answered ${r.status}: ${JSON.stringify(r.body)}`,
  );
  if (req.op === "hold" && r.status === 200) {
    assert(
      typeof (r.body as { expiresAt?: unknown }).expiresAt === "number",
      "hold-reply",
      `/hold ${req.seat} answered without an expiry`,
    );
  }
}

/** The charges and emails the step started, checked against the storage that must back them. */
function learnCalls(w: World): void {
  const seats = inventory(w)?.seats ?? {};
  for (const event of w.events) {
    if (event.name !== "request") continue;
    const id = (event.data as { call?: unknown } | undefined)?.call;
    if (typeof id !== "string") continue;
    const body = w.calls.find((call) => call.id === id)?.body as CallBody | undefined;
    if (event.node === "payments" && typeof body?.seat === "string") {
      const held = seats[body.seat];
      const at = Number(event.tNs / 1_000_000n);
      assert(held?.status === "held", "charge-on-live-hold", `charged ${body.seat} with no live hold`);
      assert(
        held.expiresAt > at,
        "charge-on-live-hold",
        `charged ${body.seat} at ${at} after its hold expired at ${held.expiresAt}`,
      );
    }
    if (event.node === "email" && typeof body?.seat === "string" && typeof body.to === "string") {
      const recorded = (worker(w)?.emails ?? []).some((email) => email.seat === body.seat && email.user === body.to);
      assert(!recorded, "one-email-per-sale", `a second email for ${body.seat}/${body.to}`);
    }
  }
}

/** What each host's reply says: a client's answer, or the queue's redelivery count. */
function onReply(_w: World, sent: Sent, value: unknown): void {
  learnReply(sent.action as Act, value);
  if ((sent.action as { readonly kind?: unknown }).kind === "redeliver") {
    const redelivered = (value as { redelivered?: unknown } | undefined)?.redelivered;
    assert(typeof redelivered === "number" && redelivered > 0, "redelivered", `the queue redelivered ${String(redelivered)} message(s)`);
  }
}

function check(w: World): void {
  const calls = w.calls;
  const charging = calls.filter((call) => call.service === "payments");
  const inv = inventory(w);
  learnCalls(w);
  for (const call of charging) {
    const seat = (call.body as CallBody | undefined)?.seat;
    if (typeof seat !== "string") continue;
    // A charge holds its object's gate: its seat can't be cancelled or sold until it is answered.
    assert(inv?.seats[seat]?.status === "held", "held-while-charging", `${seat} left its hold while a charge was open`);
  }
  for (const call of calls) {
    if (call.service !== "email") continue;
    const body = call.body as CallBody | undefined;
    if (typeof body?.seat !== "string" || typeof body.to !== "string") continue;
    const recorded = (worker(w)?.emails ?? []).some((email) => email.seat === body.seat && email.user === body.to);
    assert(!recorded, "one-email-per-sale", `a second email for ${body.seat}/${body.to}`);
  }
  if (inv !== undefined) {
    const sold = new Set(inv.sales.map((sale) => sale.seat));
    const seen = new Set<string>();
    for (const sale of inv.sales) {
      assert(!seen.has(sale.seat), "no-double-sell", `seat ${sale.seat} sold to ${sale.user} twice`);
      seen.add(sale.seat);
      assert(inv.seats[sale.seat]?.status === "sold", "sale-is-sold", `seat ${sale.seat} has a sale but isn't sold`);
    }
    for (const [seat, held] of Object.entries(inv.seats)) {
      assert(held.status !== "sold" || sold.has(seat), "sold-has-sale", `seat ${seat} is sold with no sale recorded`);
    }
    // With no charge holding the gate, the alarm has released every expired hold by quiet.
    if (charging.length === 0) {
      for (const [seat, held] of Object.entries(inv.seats)) {
        if (held.status !== "held") continue;
        assert(held.expiresAt > nowMs(w), "expired-hold-at-quiet", `seat ${seat} still held at ${nowMs(w)} after ${held.expiresAt}`);
      }
    }
  }
}

export default test({
  id: "seat-booking",
  description: "a booking client, a Worker and its Inventory objects, payments and email",
  maxSteps: 10,
  bug: "check-then-act-across-fetch",
  // A pay or cancel may still wait at an object's gate when the choices run out; its charge
  // and the reply it would receive are the next step, outside this trial.
  allowPending: true,
  hosts: { client, worker: edge },
  links: { client: ["worker"], worker: ["do:Inventory/*", "worker", "email"], "do:Inventory/*": ["payments"] },
  services: ["payments", "email"],
  choices,
  reply: onReply,
  check,
});

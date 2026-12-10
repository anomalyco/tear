# Seat booking on Cloudflare

A Cloudflare Worker in front of one `Inventory` Durable Object per concert, written with Effect 4
(`app/worker.ts`, no tear imports), a D1 database and an email queue, and a booking client
(`app/client.ts`, Effect). `tear test` runs one test: its hooks in a driver process, the
`client` host (`hosts/client.ts`, `effectHost`) and the `worker` host (`hosts/edge.ts`,
`cloudflare()` on `effect({ patchBuiltins: true })`) each in one, with fake `payments` and
`email` services.

```sh
tear test examples/seat-booking/booking.system.ts --runs 300 --schedule random --twice
tear test examples/seat-booking/booking.system.ts --runs 500 --schedule random --bug-name alarm-races-pay
bun run typecheck && bun test   # the test's declaration; test/tear.test.ts runs tear (TEAR_BIN)
```

- **Nodes:** `client`, `worker` and `do:Inventory/concert-42` (created when the Worker first makes
  its stub). The test names its process hosts `client` and `worker`. Links:
  `client → worker → do:Inventory/* → payments`, `worker → worker` (the queue),
  `worker → email`.
- **A sale:** `/pay` charges `payments` inside `blockConcurrencyWhile` and marks the seat sold;
  the Worker queues a confirmation (`ctx.waitUntil(env.EMAILS.send(…))`), and its `queue()`
  consumer emails it and records it in D1 (`emails_sent`), so a redelivered message sends nothing.
- **Test:** the choices read the app, not a copy of it: a seat's hold and expiry from the
  object's storage (its `observe` reads the file without waking the object), each call waiting on
  a fake service from `w.calls` (answered by id), and the emails D1 recorded. The checks are the
  rules the planted bugs break:
  - a charge starts only while its seat's hold is live (`charge-on-live-hold`);
  - a charge keeps its object's gate, so its seat stays held until the charge is answered
    (`held-while-charging`) — a cancel or a sale can't get in between;
  - with no charge in flight, the alarm has released every expired hold by quiet
    (`expired-hold-at-quiet`);
  - a seat is sold once and its sale and stored state agree (`no-double-sell`);
  - a redelivered confirmation sends no second email for a sale already recorded
    (`one-email-per-sale`).
- **Pending acts:** a client request that waits on a charge is pending; its answer arrives in a
  later step and `reply` receives it then, with the `Sent` record of the step that sent it.
  `check` runs at quiet after every step, including the steps spent waiting. The trial may stop
  while one is still waiting, so the test declares `allowPending: true`.

## Planted bugs

| Bug | Found as | Shrunk to |
|---|---|---|
| `check-then-act-across-fetch`: `/pay` doesn't hold the gate across the charge | Alice's `/cancel` gets in while the first charge is out and releases the hold; the pay sells it anyway (`assert:held-while-charging`) | hold, pay, cancel |
| `alarm-races-pay`: `/pay` trusts the alarm to have released expired holds | Alice's `/pay` waits at the gate behind another charge past her other hold's expiry; the gate lets `/pay` in before the alarm and the expired hold is charged (`assert:charge-on-live-hold`) | 6 actions |
| `duplicate-email-on-redelivery`: the consumer doesn't check `emails_sent` | The queue delivers the acknowledged confirmation again and the customer gets a second email (`assert:one-email-per-sale`) | hold, pay, approve, deliver the email, redeliver |

Each replays from its token; the fixed app passes 300 runs with every stream random, identically
twice. All three are found in a few hundred runs; the alarm race needs the whole setup (two
holds, a charge, a pay and an expiry) before its gate opens, so it takes the longest.

## Cost per step

`hosts/edge.ts` reads two switches, for measuring: `SEAT_BOOKING_COALESCE=0` turns off
storage-operation coalescing, `SEAT_BOOKING_FSYNC=1` fsyncs every storage write. Coalescing
removes a third of the runtime runs a turn takes (`hosts/cloudflare/test/coalesce.test.ts`).

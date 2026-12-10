/**
 * The order client, written as plain TypeScript for Node.js: `fetch` and `setTimeout`, no tear
 * imports. It follows the server's events (`GET /events`), places orders with `POST /orders`
 * (each with a reference of its own, which the server's answer and confirmation carry back),
 * and shows each order's status: `placed` once the server answered, `confirmed` once the
 * stream said so. Events apply in 5 ms UI batches, like a screen coalescing renders.
 *
 * The planted bug `response-clobbers-confirm`: the response sets the order's status to
 * `placed` whatever it is. Usually the response arrives before the confirmation on the stream
 * and nothing shows; when the confirmation wins the race, the response lands last and the order
 * stays `placed` for good. The fix never moves a status backwards.
 */

export interface ClientOptions {
  serverUrl: string;
  bug?: string | null;
}

export type Status = "placing" | "placed" | "confirmed";

export interface OrderClient {
  /** Each order's status, in the order placed (`id` once the server answered or confirmed it). */
  readonly orders: { ref: string; id: string | null; status: Status }[];
  place(item: string): { placing: boolean };
}

const RANK: Record<Status, number> = { placing: 0, placed: 1, confirmed: 2 };

export function createClient(opts: ClientOptions): OrderClient {
  const clobber = opts.bug === "response-clobbers-confirm";
  const orders: OrderClient["orders"] = [];
  let batch: (() => void)[] = [];
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const later = (apply: () => void) => {
    batch.push(apply);
    flushTimer ??= setTimeout(() => {
      flushTimer = null;
      const run = batch;
      batch = [];
      for (const f of run) f();
    }, 5);
  };

  const set = (order: OrderClient["orders"][number], status: Status) => {
    // BUG response-clobbers-confirm: a late response moves a confirmed order back to placed.
    if (clobber || RANK[status] > RANK[order.status]) order.status = status;
  };

  async function listen(): Promise<void> {
    const res = await fetch(`${opts.serverUrl}/events`, { headers: { accept: "text/event-stream" } });
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    let buffered = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const frames = (buffered + decoder.decode(value, { stream: true })).split("\n\n");
      buffered = frames.pop() ?? "";
      for (const frame of frames) {
        const data = frame.startsWith("data:") ? frame.slice(5).trim() : "";
        if (data === "") continue;
        const event = JSON.parse(data) as { type: string; ref?: string; id?: string };
        if (event.type !== "order.confirmed") continue;
        later(() => {
          const order = orders.find((o) => o.ref === event.ref);
          if (order === undefined) return;
          order.id = event.id!;
          set(order, "confirmed");
        });
      }
    }
  }
  listen().catch(() => {});

  return {
    orders,
    place(item) {
      const order: OrderClient["orders"][number] = { ref: `o${orders.length + 1}`, id: null, status: "placing" };
      orders.push(order);
      const body = JSON.stringify({ item, ref: order.ref });
      void fetch(`${opts.serverUrl}/orders`, { method: "POST", headers: { "content-type": "application/json" }, body })
        .then((r) => r.json() as Promise<{ id: string; status: "placed" }>)
        .then((placed) =>
          later(() => {
            order.id = placed.id;
            set(order, placed.status);
          }),
        );
      return { placing: true };
    },
  };
}

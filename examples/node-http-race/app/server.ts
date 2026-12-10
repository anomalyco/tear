/**
 * A small order service, written as a plain Node.js app: `node:http` and `node:crypto`, no tear
 * imports and no Bun APIs. Clients follow their orders over one Server-Sent Events stream
 * (`GET /events`); `POST /orders` takes an order, answers with its id and, in the same moment,
 * announces it confirmed on the stream.
 */
import { randomUUID } from "node:crypto";
import { type ServerResponse, createServer } from "node:http";

const orders: { id: string; item: string }[] = [];
const subscribers = new Set<ServerResponse>();

function publish(event: Record<string, unknown>): void {
  const frame = `data: ${JSON.stringify(event)}\n\n`;
  for (const res of subscribers) res.write(frame);
}

async function body(req: AsyncIterable<Buffer | string>): Promise<string> {
  let text = "";
  for await (const chunk of req) text += String(chunk);
  return text;
}

export const server = createServer((req, res) => {
  if (req.method === "GET" && req.url === "/events") {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    res.write(`data: ${JSON.stringify({ type: "connected" })}\n\n`);
    subscribers.add(res);
    res.on("close", () => subscribers.delete(res));
    return;
  }
  if (req.method === "POST" && req.url === "/orders") {
    void body(req).then((text) => {
      const { item, ref } = JSON.parse(text) as { item: string; ref: string };
      const order = { id: randomUUID(), item };
      orders.push(order);
      publish({ type: "order.confirmed", ref, id: order.id });
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: order.id, status: "placed" }));
    });
    return;
  }
  res.writeHead(404).end("not found");
});

server.listen(Number(process.env["PORT"] ?? 8080));

/** The orders taken, as plain data. */
export function snapshot(): { orders: number } {
  return { orders: orders.length };
}

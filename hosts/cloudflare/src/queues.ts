/**
 * Queues (`queues.producers`, `queues.consumers`): `env.<QUEUE>.send(body)` and `sendBatch(…)`
 * become `enqueue` messages through tear's switch, addressed to the Worker that consumes the queue
 * (its `queue(batch, env, ctx)` handler gets the messages of one `enqueue` as a batch). Delivery is
 * at least once: a message the handler retries (`msg.retry()`, `batch.retryAll()`, or the handler
 * throwing) is sent again with `attempts + 1`, up to `max_retries`, then dead-lettered or dropped;
 * and a model can redeliver the last acknowledged batch of a queue (a Worker action), as
 * Cloudflare may after an acknowledgement is lost.
 *
 * `v8` bodies (the default) are structured-cloned via `codec.ts` (`T69`), `json` bodies are
 * JSON-serialized, `text` is string-only, and `bytes` is base64.
 */
import { decodeStructured, encodeStructured } from "./codec.ts";
import type { BindingContext } from "./kv.ts";

export type ContentType = "json" | "text" | "bytes" | "v8";

const MAX_DELAY_SECONDS = 86_400; // 24 hours (Cloudflare Queues limit)
const UNDEFINED_BODY = "a queue message's body can't be undefined";

/** One queued message as it travels. */
export interface Envelope {
  readonly id: string;
  readonly timestampMs: number;
  readonly contentType: ContentType;
  readonly body: unknown;
  readonly attempts: number;
}

export interface SendOptions {
  readonly contentType?: ContentType;
  readonly delaySeconds?: number;
}

export interface Queue {
  send(body: unknown, options?: SendOptions): Promise<void>;
  sendBatch(messages: Iterable<{ body: unknown; contentType?: ContentType; delaySeconds?: number }>, options?: { delaySeconds?: number }): Promise<void>;
}

export interface QueueMessage {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}

export interface MessageBatch {
  readonly queue: string;
  readonly messages: readonly QueueMessage[];
  ackAll(): void;
  retryAll(options?: { delaySeconds?: number }): void;
}

/** What a producer needs from the platform. */
export interface ProducerContext extends BindingContext {
  /** A fresh message id (seeded). */
  newId(): string;
  /** Sends envelopes to `queue` after `delaySeconds`. */
  enqueue(queue: string, envelopes: readonly Envelope[], delaySeconds: number): void;
}

function checkDelay(delay: number | undefined): number {
  if (delay === undefined) return 0;
  if (typeof delay !== "number" || !Number.isFinite(delay) || !Number.isInteger(delay) || delay < 0 || delay > MAX_DELAY_SECONDS) {
    throw new RangeError(`delaySeconds must be an integer between 0 and ${MAX_DELAY_SECONDS}, got ${String(delay)}`);
  }
  return delay;
}

function normalizeContentType(ct: unknown): ContentType {
  if (ct === undefined) return "v8";
  if (typeof ct === "string") {
    const lower = ct.toLowerCase();
    if (lower === "text" || lower === "bytes" || lower === "json" || lower === "v8") {
      return lower;
    }
  }
  throw new TypeError(`Unsupported queue message content type: ${String(ct)}`);
}

function encode(body: unknown, type: ContentType): unknown {
  if (body === undefined) throw new TypeError(UNDEFINED_BODY);
  if (type === "text") {
    if (typeof body !== "string") throw new TypeError('Content Type "text" is only supported for strings');
    return body;
  }
  if (type === "bytes") {
    if (!(body instanceof ArrayBuffer || ArrayBuffer.isView(body))) throw new TypeError('Content Type "bytes" is only supported for ArrayBuffer and ArrayBufferView');
    const bytes = body instanceof ArrayBuffer ? new Uint8Array(body) : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    return Buffer.from(bytes).toString("base64");
  }
  if (type === "json") {
    return JSON.parse(JSON.stringify(body));
  }
  // v8 (default): structured clone (T69)
  return encodeStructured(body);
}

function decode(e: Envelope): unknown {
  if (e.contentType === "text") return e.body;
  if (e.contentType === "bytes") {
    const buf = Buffer.from(e.body as string, "base64");
    return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
  }
  if (e.contentType === "json") return e.body;
  return decodeStructured(e.body);
}

/** `env[binding]` for a producer bound to `queue`. */
export function producer(queue: string, ctx: ProducerContext): Queue {
  const envelope = (encodedBody: unknown, type: ContentType): Envelope => ({
    id: ctx.newId(),
    timestampMs: Number(ctx.nowNs() / 1_000_000n),
    contentType: type,
    body: encodedBody,
    attempts: 1,
  });
  return {
    send(body, options = {}) {
      try {
        if (body === undefined) throw new TypeError(UNDEFINED_BODY);
        const delay = checkDelay(options.delaySeconds);
        const type = normalizeContentType(options.contentType);
        const encoded = encode(body, type);
        const e = envelope(encoded, type);
        return ctx.io(`queue ${queue}: send`, () => ctx.enqueue(queue, [e], delay));
      } catch (err) {
        return Promise.reject(err);
      }
    },
    sendBatch(messages, options = {}) {
      try {
        const list = [...messages];
        if (list.length === 0) throw new TypeError("sendBatch() requires at least one message");
        if (list.length > 100) throw new Error("Batch can contain at most 100 messages");
        const snapshots = list.map((m) => {
          const body = m.body;
          if (body === undefined) throw new TypeError(UNDEFINED_BODY);
          return { body, delaySeconds: m.delaySeconds, contentType: m.contentType };
        });
        const defaultDelay = checkDelay(options.delaySeconds);
        const prepared = snapshots.map((m) => {
          const delay = m.delaySeconds !== undefined ? checkDelay(m.delaySeconds) : defaultDelay;
          const type = normalizeContentType(m.contentType);
          return { delay, type, body: encode(m.body, type) };
        });
        const groups = new Map<number, Envelope[]>();
        for (const item of prepared) {
          const e = envelope(item.body, item.type);
          const bucket = groups.get(item.delay);
          if (bucket !== undefined) bucket.push(e);
          else groups.set(item.delay, [e]);
        }
        return ctx.io(`queue ${queue}: sendBatch`, () => {
          for (const [delay, envs] of groups) ctx.enqueue(queue, envs, delay);
        });
      } catch (err) {
        return Promise.reject(err);
      }
    },
  };
}

/** How each message of a delivered batch ended. */
export interface BatchOutcome {
  readonly acked: Envelope[];
  readonly retried: { readonly envelope: Envelope; readonly delaySeconds: number }[];
}

/**
 * The batch the consumer's handler gets, and, once the handler settled, what became of each
 * message: acknowledged (explicitly, or implicitly when the handler returned), or retried
 * (explicitly, or because the handler threw).
 */
export function makeBatch(queue: string, envelopes: readonly Envelope[], defaultDelay: number): { batch: MessageBatch; outcome(threw: boolean): BatchOutcome } {
  const decided = new Map<number, { kind: "ack" } | { kind: "retry"; delaySeconds: number }>();
  const messages = envelopes.map(
    (e, i): QueueMessage => ({
      id: e.id,
      timestamp: new Date(e.timestampMs),
      body: decode(e),
      attempts: e.attempts,
      ack: () => {
        if (!decided.has(i)) decided.set(i, { kind: "ack" });
      },
      retry: (o) => {
        const delay = o?.delaySeconds !== undefined ? checkDelay(o.delaySeconds) : defaultDelay;
        if (!decided.has(i)) decided.set(i, { kind: "retry", delaySeconds: delay });
      },
    }),
  );
  return {
    batch: {
      queue,
      messages,
      ackAll: () => messages.forEach((m) => m.ack()),
      retryAll: (o) => messages.forEach((m) => m.retry(o)),
    },
    outcome(threw) {
      const acked: Envelope[] = [];
      const retried: { envelope: Envelope; delaySeconds: number }[] = [];
      envelopes.forEach((e, i) => {
        const d = decided.get(i) ?? (threw ? { kind: "retry" as const, delaySeconds: defaultDelay } : { kind: "ack" as const });
        if (d.kind === "ack") acked.push(e);
        else retried.push({ envelope: e, delaySeconds: d.delaySeconds });
      });
      return { acked, retried };
    },
  };
}

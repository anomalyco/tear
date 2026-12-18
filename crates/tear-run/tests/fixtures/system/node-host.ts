/**
 * One node of the two-node chat system: counts the messages it sends and receives, and with the
 * planted bug b drops the second message. Speaks protocol v4 on tear's channel.
 */
import { createReadStream, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

const [inFd, outFd] = (process.env["TEAR_CHANNEL_FDS"] ?? "0,1").split(",").map(Number);
const node = process.env["TEAR_HOST"] ?? "a";
const decisions = { platform: { decisions: [], forced: 0 }, runtime: { decisions: [], forced: 0 } };
let sent = 0;
let received = 0;
let bug: string | undefined;

function reply(request: Record<string, unknown>, extra: Record<string, unknown> = {}): void {
  const line = {
    v: 4,
    id: request["id"],
    ok: true,
    idle: true,
    out: [],
    nextTimerNs: null,
    timers: {},
    events: [],
    done: [],
    decisions,
    nodes: [],
    ...extra,
  };
  writeSync(outFd!, JSON.stringify(line) + "\n");
}

export async function serveNode(): Promise<void> {
  const lines = createInterface({ input: createReadStream("", { fd: inFd! }), crlfDelay: Infinity });
  const artifact = process.env["TEAR_TEST_ARTIFACT"];
  let dataDir: string | undefined;
  for await (const line of lines) {
    if (line.trim() === "") continue;
    const request = JSON.parse(line) as Record<string, any>;
    switch (request.op) {
      case "open":
        sent = 0;
        received = 0;
        bug = request.bug ?? undefined;
        dataDir = request.dataDir;
        reply(request);
        break;
      case "act": {
        const action = request.action;
        if (action.kind === "send") {
          sent += 1;
          reply(request, {
            result: { sent },
            out: [
              {
                conn: node + "/" + String(sent),
                from: node,
                to: node === "a" ? "b" : "a",
                kind: "request",
                method: "POST",
                url: "http://peer.tear.test/message",
                headers: {},
                body: { text: action.text },
              },
            ],
          });
        } else {
          reply(request, { result: { sent } });
        }
        break;
      }
      case "turn": {
        const message = request.deliver;
        if (message && message.kind === "request" && message.body?.text === "hi") {
          const drop = bug === "b-drops-second" && node === "b" && received === 1;
          if (!drop) received += 1;
        }
        reply(request);
        break;
      }
      case "settle":
        reply(request, { result: node === "a" ? { sent } : { received } });
        break;
      case "close":
        if (artifact !== undefined && dataDir !== undefined) {
          writeFileSync(join(dataDir, "artifact.txt"), artifact);
        }
        reply(request);
        break;
      default:
        reply(request, { ok: false, error: { kind: "protocol", message: "unknown op " + String(request.op) } });
    }
  }
}

if (import.meta.main) await serveNode();

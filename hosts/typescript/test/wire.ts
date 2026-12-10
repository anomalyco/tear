/** Request lines and reply decoding for tests of the single-node test host loop. */
import type { Schedule } from "../src/index.ts";
import {
  type OpenCall,
  type SystemReply,
  TEAR_EPOCH_NS,
  decodeSystemReply,
  encodeSystemRequest,
} from "../src/system/protocol.ts";

export const T0 = TEAR_EPOCH_NS;

export const describe = (id: number) => encodeSystemRequest(id, { op: "describe" });

export const open = (
  id: number,
  o: {
    test?: string;
    seed?: bigint;
    urls?: Record<string, string>;
    bug?: string | null;
    nodes?: string[];
    nowNs?: bigint;
    dataDir?: string;
    sharedDir?: string;
    recordDir?: string;
  } = {},
) =>
  encodeSystemRequest(id, {
    op: "open",
    ...(o.test === undefined ? {} : { test: o.test }),
    seed: o.seed ?? 1n,
    nowNs: o.nowNs ?? T0,
    nodes: o.nodes ?? ["app"],
    urls: o.urls ?? {},
    dataDir: o.dataDir ?? "",
    ...(o.sharedDir === undefined ? {} : { sharedDir: o.sharedDir }),
    ...(o.recordDir === undefined ? {} : { recordDir: o.recordDir }),
    bug: o.bug ?? null,
    restart: false,
  });

export const act = (id: number, action: unknown, runtime?: Schedule, nowNs = T0, db?: Schedule) =>
  encodeSystemRequest(id, {
    op: "act",
    node: "app",
    nowNs,
    action,
    schedules: { ...(runtime === undefined ? {} : { runtime }), ...(db === undefined ? {} : { db }) },
  });

export const turn = (id: number, runtime?: Schedule, nowNs = T0 + 5n, db?: Schedule) =>
  encodeSystemRequest(id, {
    op: "turn",
    node: "app",
    nowNs,
    timers: true,
    schedules: { ...(runtime === undefined ? {} : { runtime }), ...(db === undefined ? {} : { db }) },
  });

export const settle = (id: number, node = "app", nowNs = T0 + 5n) =>
  encodeSystemRequest(id, { op: "settle", node, nowNs });

export const choices = (id: number, calls: readonly OpenCall[] = [], nowNs = T0 + 5n) =>
  encodeSystemRequest(id, { op: "choices", nowNs, calls });

export const reply = (id: number, o: { calls?: readonly OpenCall[]; nowNs?: bigint } = {}) =>
  encodeSystemRequest(id, {
    op: "reply",
    node: "app",
    nowNs: o.nowNs ?? T0 + 5n,
    calls: o.calls ?? [],
  });

export const check = (id: number, o: { calls?: readonly OpenCall[]; nowNs?: bigint } = {}) =>
  encodeSystemRequest(id, {
    op: "check",
    nowNs: o.nowNs ?? T0 + 5n,
    calls: o.calls ?? [],
  });

export const close = (id: number) => encodeSystemRequest(id, { op: "close" });

export function call(o: Partial<OpenCall> = {}): OpenCall {
  return {
    id: "llm#1",
    service: "llm",
    method: "POST",
    path: "/v1/chat",
    headers: {},
    body: null,
    started: true,
    ...o,
  };
}

export async function* fromLines(lines: readonly string[]): AsyncIterable<string> {
  for (const line of lines) yield line.trimEnd();
}

/** Decodes each frame strictly, as tear does. */
export function replies(frames: readonly string[]): SystemReply[] {
  return frames.map((f) => {
    if (!f.endsWith("\n") || f.slice(0, -1).includes("\n")) throw new Error(`not one line: ${f}`);
    return decodeSystemReply(f);
  });
}

/** A reply's result (null for a plain one), or its error. */
export function outcome(r: SystemReply): unknown {
  if (!r.ok) return { error: r.error };
  return "result" in r ? r.result : null;
}

/** A reply's state, when it carried one. */
export function stateOf(r: SystemReply): unknown {
  return "state" in r ? r.state : undefined;
}

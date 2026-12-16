import { describe, expect, test } from "bun:test";
import {
  decodeDriverReply,
  decodeSystemReply,
  decodeTestInfo,
  encodeDriverReply,
  encodeSystemReply,
  testInfoToJson,
  type CollectLabel,
  type CoverRequirement,
  type DriverReply,
  type SystemReply,
  type TestInfo,
} from "../../src/system/protocol.ts";

const fields = {
  idle: true as const,
  out: [],
  nextTimerNs: null,
  timers: {},
  events: [],
  done: [],
  decisions: {
    platform: { decisions: [], forced: 0 },
    runtime: { decisions: [], forced: 0 },
    db: { decisions: [], forced: 0 },
  },
  nodes: [],
};

describe("TestInfo cover", () => {
  test("round-trips cover in declaration order and omits it when absent or empty", () => {
    const cover: CoverRequirement[] = [
      { label: "rewrite-interrupted", minPercent: 5 },
      { label: "phase-b", minPercent: 0 },
      { label: "full", minPercent: 100 },
    ];
    const info: TestInfo = { id: "cover-test", hosts: ["app"], cover };
    expect(decodeTestInfo(testInfoToJson(info))).toEqual(info);
    expect(testInfoToJson(info)["cover"]).toEqual(cover);
    expect(testInfoToJson({ id: "a", hosts: ["app"] })).toEqual({ id: "a", hosts: ["app"] });
    expect(testInfoToJson({ id: "a", hosts: ["app"], cover: [] })).toEqual({ id: "a", hosts: ["app"] });
    expect(decodeTestInfo({ id: "a", hosts: ["app"] })).toEqual({ id: "a", hosts: ["app"] });
  });

  test("cover values are validated like maxSteps", () => {
    const tooLong = "a".repeat(1025);
    expect(() => testInfoToJson({ id: "a", hosts: ["app"], cover: [{ label: "", minPercent: 5 }] })).toThrow(/cover/);
    expect(() => testInfoToJson({ id: "a", hosts: ["app"], cover: [{ label: tooLong, minPercent: 5 }] })).toThrow(/1024/);
    expect(() =>
      testInfoToJson({
        id: "a",
        hosts: ["app"],
        cover: [
          { label: "same", minPercent: 5 },
          { label: "same", minPercent: 10 },
        ],
      }),
    ).toThrow(/twice|duplicate|unique/);
    for (const bad of [NaN, Infinity, -1, 101, "5" as unknown as number]) {
      expect(() => testInfoToJson({ id: "a", hosts: ["app"], cover: [{ label: "x", minPercent: bad }] })).toThrow(/minPercent/);
    }
    expect(() => testInfoToJson({ id: "a", hosts: ["app"], cover: {} as unknown as CoverRequirement[] })).toThrow(/cover/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], cover: [{ label: "", minPercent: 5 }] })).toThrow(/cover/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], cover: [{ label: tooLong, minPercent: 5 }] })).toThrow(/1024/);
    expect(() =>
      decodeTestInfo({
        id: "a",
        hosts: ["app"],
        cover: [
          { label: "same", minPercent: 5 },
          { label: "same", minPercent: 10 },
        ],
      }),
    ).toThrow(/twice|duplicate|unique/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], cover: [{ label: "x", minPercent: NaN }] })).toThrow(/minPercent/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], cover: [{ label: "x", minPercent: 101 }] })).toThrow(/minPercent/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], cover: [{ label: "x", minPercent: 5, extra: 1 }] })).toThrow(/unknown field/);
    expect(() => decodeTestInfo({ id: "a", hosts: ["app"], cover: "x" })).toThrow(/cover/);
  });
});

describe("labels on replies", () => {
  const labels: CollectLabel[] = [{ tag: "rewrite-interrupted" }, { tag: "phase-b", category: "phase" }];

  test("system replies round-trip labels after state", () => {
    const reply: SystemReply = { id: 1, ok: true, ...fields, labels };
    const encoded = encodeSystemReply(reply);
    expect(JSON.parse(encoded)["labels"]).toEqual(labels);
    expect(decodeSystemReply(encoded)).toEqual(reply);
    const withAll = encodeSystemReply({
      id: 2,
      ok: true,
      ...fields,
      commands: [{ send: { host: "a", action: 1, id: "a#1" } }],
      labels,
      nowNs: 7n,
      state: { n: 1 },
    });
    expect(Object.keys(JSON.parse(withAll))).toEqual([
      "v",
      "id",
      "ok",
      "idle",
      "out",
      "nextTimerNs",
      "timers",
      "events",
      "done",
      "decisions",
      "nodes",
      "commands",
      "nowNs",
      "state",
      "labels",
    ]);
    expect(decodeSystemReply(withAll)).toMatchObject({ id: 2, labels, nowNs: 7n, state: { n: 1 } });
  });

  test("labels are omitted when empty, normalized events, and absent labels stay byte-identical", () => {
    const base: SystemReply = { id: 1, ok: true, ...fields };
    const plain = encodeSystemReply(base);
    expect(plain).not.toContain("labels");
    expect(encodeSystemReply({ ...base, labels: [] })).toBe(plain);
    expect(JSON.parse(encodeSystemReply({ ...base, labels: [{ tag: "x", category: "events" }] }))["labels"]).toEqual([{ tag: "x" }]);
    expect(JSON.parse(encodeSystemReply({ ...base, labels: [{ tag: "x" }] }))["labels"]).toEqual([{ tag: "x" }]);
    const old = decodeSystemReply(JSON.stringify({ v: 4, id: 1, ok: true, ...fields }));
    expect(old).toEqual(base);
    expect("labels" in old).toBe(false);
  });

  test("system reply labels are validated strictly", () => {
    const good = JSON.parse(encodeSystemReply({ id: 1, ok: true, ...fields }));
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ ...good, labels: "x" }, /labels/],
      [{ ...good, labels: [null] }, /labels\[0\]/],
      [{ ...good, labels: [{ category: "p" }] }, /missing field|tag/],
      [{ ...good, labels: [{ tag: "" }] }, /1024|empty/],
      [{ ...good, labels: [{ tag: "a".repeat(1025) }] }, /1024/],
      [{ ...good, labels: [{ tag: "x", category: "" }] }, /category/],
      [{ ...good, labels: [{ tag: "x", category: "a".repeat(257) }] }, /256/],
      [{ ...good, labels: [{ tag: "x", category: "events" }] }, /events/],
      [{ ...good, labels: [{ tag: "x", extra: 1 }] }, /unknown field/],
      [{ ...good, labels: [{ tag: "x" }, { tag: "x" }] }, /twice|duplicate|unique/],
      [{ ...good, labels: Array.from({ length: 65 }, (_, i) => ({ tag: "t" + i })) }, /64/],
      [{ ...good, ok: false, error: { kind: "defect", message: "x" }, labels: [{ tag: "x" }] }, /labels|unknown field/],
    ];
    for (const [value, match] of bad) {
      expect(() => decodeSystemReply(JSON.stringify(value))).toThrow(match);
    }
    expect(decodeSystemReply(JSON.stringify({ ...good, labels: Array.from({ length: 64 }, (_, i) => ({ tag: "t" + i })) }))).toMatchObject({
      ok: true,
    });
    const base = { id: 1, ok: true as const, ...fields };
    expect(() => encodeSystemReply({ ...base, labels: [{ tag: "" }] })).toThrow(/1024|empty/);
    expect(() => encodeSystemReply({ ...base, labels: [{ tag: "x" }, { tag: "x" }] })).toThrow(/twice|duplicate|unique/);
    expect(() => encodeSystemReply({ ...base, labels: [{ tag: "x", category: "a".repeat(257) }] })).toThrow(/256/);
    expect(() => encodeSystemReply({ ...base, labels: Array.from({ length: 65 }, (_, i) => ({ tag: "t" + i })) })).toThrow(/64/);
  });

  test("driver replies round-trip labels only on success, placed after state", () => {
    const reply: DriverReply = { id: 1, ok: true, result: { ok: true }, labels, state: { n: 1 } };
    const encoded = encodeDriverReply(reply);
    expect(decodeDriverReply(encoded)).toEqual(reply);
    expect(Object.keys(JSON.parse(encoded))).toEqual(["v", "id", "ok", "result", "state", "labels"]);
    const base: DriverReply = { id: 2, ok: true, result: { choices: [] } };
    const plain = encodeDriverReply(base);
    expect(plain).not.toContain("labels");
    expect(encodeDriverReply({ ...base, labels: [] })).toBe(plain);
    expect(decodeDriverReply(JSON.stringify({ v: 4, id: 2, ok: true, result: { choices: [] } }))).toEqual(base);
    expect(() => decodeDriverReply(JSON.stringify({ ...JSON.parse(plain), labels: [{ tag: "x" }] }))).not.toThrow();
    const failed = JSON.stringify({ v: 4, id: 1, ok: false, error: { kind: "defect", message: "x" }, labels: [{ tag: "x" }] });
    expect(() => decodeDriverReply(failed)).toThrow(/labels|unknown field/);
    expect(() => encodeDriverReply({ id: 1, ok: true, labels: [{ tag: "" }] })).toThrow(/1024|empty/);
    expect(() => encodeDriverReply({ id: 1, ok: true, labels: [{ tag: "x" }, { tag: "x" }] })).toThrow(/twice|duplicate|unique/);
    expect(() =>
      decodeDriverReply(JSON.stringify({ v: 4, id: 1, ok: true, labels: [{ tag: "x", category: "events" }] })),
    ).toThrow(/events/);
  });
});

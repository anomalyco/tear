import { afterEach, expect, test } from "bun:test";
import { Window } from "happy-dom";

const html = await Bun.file(new URL("../src/viewer.html", import.meta.url)).text();
let w: Window;
afterEach(async () => { await w.happyDOM.close(); });

async function player(manifest: object, frames = {}) {
  w = new Window({ settings: { enableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true } });
  const doc = w.document;
  const data = JSON.stringify({ manifest, frames }).replaceAll("<", "\\u003c");
  doc.write(html.replace("/*TEAR_RECORDING_DATA*/null", () => data));
  doc.close();
  await w.happyDOM.waitUntilComplete();
  return doc;
}

test("boot-only recordings show their messages and Trace", async () => {
  const doc = await player({
    epochNs: "1767225600000000000",
    steps: [],
    boot: {
      exchanges: [
        { from: "a", to: "b", kind: "message", state: "delivered", seq: 1 },
        { from: "b", to: "a", kind: "message", state: "delivered", seq: 2, preview: "BOOT<&" },
      ],
    },
  });
  expect(doc.body.dataset.view).toBe("split");
  expect(doc.body.classList.contains("blank")).toBe(false);
  expect(doc.body.classList.contains("noseq")).toBe(false);
  const track = doc.getElementById("track")!;
  expect(track.getAttribute("aria-valuemax")).toBe("1");
  expect(track.getAttribute("aria-valuetext")).toBe("Boot");
  expect(doc.getElementById("clock")!.textContent).toBe("+00:00.000");
  const on = doc.querySelectorAll(".seq .row.on");
  expect(on.length).toBe(1);
  expect(on[0].getAttribute("data-step")).toBe("-1");
  expect(on[0].querySelector(".n")).toBeNull();
  expect(doc.querySelectorAll(".seq .row.failed, #bar .failed").length).toBe(0);
  const msgs = doc.querySelectorAll(".seq .m");
  expect(msgs.length).toBe(2);
  const ys = [...msgs].map((m) => m.querySelector(".lbl")!.getAttribute("y"));
  expect(new Set(ys).size).toBe(2);
  expect([...msgs].map((m) => m.querySelector("title")!.textContent).join("\n")).toContain("BOOT<&");
  expect(doc.querySelector("#tabs button.on")!.getAttribute("data-t")).toBe("run");
  doc.querySelector("#tabs button[data-t='trace']")!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  const detail = doc.getElementById("detail")!.textContent!;
  expect(detail).toContain("a → b");
  expect(detail).toContain("b → a");
});

test("a failure card shows where the error was thrown", async () => {
  const failure = (stack?: string) => ({ status: "fail", steps: [], failure: { kind: { kind: "error", phase: "describe", message: "boom", stack } } });
  let doc = await player(failure("  at <anonymous> (app/test.ts:4:7)\n  at run (app/test.ts:9:3)"));
  let card = doc.querySelector(".fail-card")!;
  expect(card.querySelector("p")!.textContent).toBe("boom");
  const stack = card.querySelector("pre")!;
  expect(stack.textContent).toBe("at <anonymous> (app/test.ts:4:7)\nat run (app/test.ts:9:3)");
  // A long stack scrolls in place, so it doesn't push the rest of the panel down, and stays keyboard-focusable.
  const style = w.getComputedStyle(stack);
  expect([style.maxHeight, style.overflow]).toEqual(["360px", "auto"]);
  expect([stack.getAttribute("tabindex"), stack.getAttribute("role"), stack.getAttribute("aria-label")]).toEqual(["0", "region", "Stack trace"]);
  (stack as HTMLElement).focus();
  expect(doc.activeElement).toBe(stack);
  await w.happyDOM.close();
  doc = await player(failure());
  card = doc.querySelector(".fail-card")!;
  expect(card.querySelector("p")!.textContent).toBe("boom");
  expect(card.querySelector("pre")).toBeNull();
});

for (const [name, message, stack, expected] of [
  ["plain header", "boom", "boom\n  at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["generic Error header", "boom", "Error: boom\n  at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["typed header already shown", "TypeError: boom", "TypeError: boom\n  at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["multiline", "one\r\ntwo", "Error: one\r\ntwo\r\n  at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["header only", "boom", "Error: boom", null],
  ["different error type", "boom", "TypeError: boom\n  at run (app/test.ts:9:3)", "TypeError: boom\nat run (app/test.ts:9:3)"],
  ["different error text", "boom", "Error: other\n  at run (app/test.ts:9:3)", "Error: other\nat run (app/test.ts:9:3)"],
  ["different type already shown", "TypeError: boom", "Error: boom\n  at run (app/test.ts:9:3)", "Error: boom\nat run (app/test.ts:9:3)"],
  ["matching frame is not a header", "at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["distinct cause remains", "boom", "Error: boom\nCaused by: other\n  at run (app/test.ts:9:3)", "Caused by: other\nat run (app/test.ts:9:3)"],
] as const) {
  test("failure card stack: " + name, async () => {
    const doc = await player({ status: "fail", steps: [], failure: { kind: { kind: "error", message, stack } } });
    const card = doc.querySelector(".fail-card")!;
    expect(card.querySelector("p")!.textContent).toBe(message);
    expect(card.querySelector("pre")?.textContent ?? null).toBe(expected);
  });
}

for (const [name, kind, message, stack, expected] of [
  ["prefixed host message", "error", "act (id 5): host error (defect): no limit\nis set", "Error: no limit\nis set\n  at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["prefixed plain header", "error", "host error: boom", "boom\n  at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["different type after prefix", "error", "host error: RangeError: boom", "Error: boom\n  at run (app/test.ts:9:3)", "Error: boom\nat run (app/test.ts:9:3)"],
  ["partial suffix", "error", "host error: notboom", "Error: boom\n  at run (app/test.ts:9:3)", "Error: boom\nat run (app/test.ts:9:3)"],
  ["plain node failure", "nodeFailed", "boom", "Error: boom\n  at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["prefixed node failure", "nodeFailed", "defect: one\ntwo", "Error: one\ntwo\n  at run (app/test.ts:9:3)", "at run (app/test.ts:9:3)"],
  ["node failure with a different type", "nodeFailed", "defect: RangeError: boom", "Error: boom\n  at run (app/test.ts:9:3)", "Error: boom\nat run (app/test.ts:9:3)"],
] as const) {
  test("failure card stack: " + name, async () => {
    const failure = kind === "nodeFailed" ? { kind, error: message, stack } : { kind, message, stack };
    const doc = await player({ status: "fail", steps: [], failure: { kind: failure } });
    const card = doc.querySelector(".fail-card")!;
    expect(card.querySelector("p")!.textContent).toBe(message);
    expect(card.querySelector("pre")?.textContent ?? null).toBe(expected);
  });
}

for (const [manifest, step] of [
  [{ hosts: ["app"], steps: [{ index: 0, timers: { worker: 2 } }] }, "0"],
  [{ steps: [], boot: { timers: { worker: 2 } } }, "-1"],
] as const) {
  test("timer-only recordings show their Sequence markers", async () => {
    const doc = await player(manifest);
    expect(doc.body.classList.contains("noseq")).toBe(false);
    expect(doc.querySelectorAll(".seq .row").length).toBe(1);
    expect([...doc.querySelectorAll("#lanesin span")].map((s) => s.textContent)).toContain("worker");
    const tms = doc.querySelectorAll(".seq .tm");
    expect(tms.length).toBe(1);
    expect(tms[0].getAttribute("data-step")).toBe(step);
    expect(tms[0].querySelector("title")!.textContent).toBe("worker: timers fired 2×");
    expect(doc.querySelector("#tabs button[data-t='trace']")).toBeNull();
  });
}

test("boot traffic into a framed step holds Boot and joins the held flight", async () => {
  const doc = await player(
    {
      epochNs: "1767225600000000000",
      hosts: ["a", "b"],
      steps: [
        {
          index: 0,
          label: "app/go",
          action: { app: { kind: "go" } },
          tStartNs: "1000",
          tEndNs: "2000",
          exchanges: [{ from: "a", to: "b", kind: "message", state: "released", seq: 9, sentStep: -1 }],
        },
      ],
      boot: {
        exchanges: [
          { from: "a", to: "b", kind: "message", state: "delivered", seq: 1 },
          { from: "a", to: "b", kind: "message", state: "held", seq: 9 },
        ],
      },
      artifacts: [{ kind: "frame-series", path: "frames/a.jsonl", host: "a" }],
    },
    {
      "frames/a.jsonl": [
        { seq: 1, tNs: "1000", file: "data:,", w: 10, h: 10 },
        { seq: 2, tNs: "2000", file: "data:,", w: 10, h: 10 },
      ],
    },
  );
  expect(doc.getElementById("track")!.getAttribute("aria-valuemax")).toBe("3");
  expect(doc.getElementById("framepos")!.textContent).toBe("Frame 1 / 2");
  expect(doc.querySelectorAll(".seq .m").length).toBe(2);
  const band = (row: Element) => {
    const r = row.querySelector(".band")!;
    return [Number(r.getAttribute("y")), Number(r.getAttribute("height"))];
  };
  const [bootY, bootH] = band(doc.querySelector(".seq .row[data-step='-1']")!);
  const [stepY, stepH] = band(doc.querySelector(".seq .row[data-step='0']")!);
  const held = /M[\d.]+ ([\d.]+)L[\d.]+ ([\d.]+)/.exec(doc.querySelector(".seq .m[data-step='0'] .msg")!.getAttribute("d")!)!;
  const y1 = Number(held[1]), y2 = Number(held[2]);
  expect(y1).toBeGreaterThan(bootY);
  expect(y1).toBeLessThan(bootY + bootH);
  expect(y2).toBeGreaterThan(stepY);
  expect(y2).toBeLessThan(stepY + stepH);
  expect(doc.querySelector(".seq .row.on")!.getAttribute("data-step")).toBe("-1");
  expect(doc.querySelector("#steps li.active")!.getAttribute("data-i")).toBe("-1");
  doc.dispatchEvent(new w.KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
  expect(doc.querySelector(".seq .row.on")!.getAttribute("data-step")).toBe("0");
  expect(doc.querySelector("#steps li.active")!.getAttribute("data-i")).toBe("0");
  expect((doc.querySelector(".seq .ph") as HTMLElement).style.transform).toBe("translateY(" + (stepY + stepH - 0.5) + "px)");
  doc.querySelector("#tabs button[data-t='trace']")!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  doc.querySelector(".seq .m[data-step='-1'] .hit")!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  expect(doc.querySelector(".seq .row.on")!.getAttribute("data-step")).toBe("-1");
  expect(doc.getElementById("detail")!.textContent).toContain("In flight");
  doc.querySelector(".seq .m[data-step='0'] .hit")!.dispatchEvent(new w.MouseEvent("click", { bubbles: true }));
  expect(doc.querySelector(".seq .row.on")!.getAttribute("data-step")).toBe("0");
  expect(doc.getElementById("detail")!.textContent).not.toContain("In flight");
});

/**
 * Regression tests for MessageChannel / React 19 scheduler settle semantics:
 * - Chained MessageChannel hops scheduled after a fetch resolves must settle before observe().
 * - Real React 19 async fetch -> setState + useEffect (with ZERO flushSync) must settle before observe().
 * - MessageChannel semantics (instanceof, Transferable ArrayBuffer, port.close()) remain intact.
 */
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const REACT_MODAL_SOURCE = `
import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

function MultiStepModal() {
  const [phase, setPhase] = useState("closed");
  const [title, setTitle] = useState("");
  const [owner, setOwner] = useState("");
  const [items, setItems] = useState([]);
  const [effectLog, setEffectLog] = useState([]);
  const req = useRef(0);
  const live = useRef(null);

  useEffect(() => {
    setEffectLog((prev) => [...prev, "phase:" + phase + ":items:" + items.length]);
  }, [phase, items.length]);

  async function submit() {
    const id = ++req.current;
    live.current = id;
    const nextTitle = title;
    const nextOwner = owner;
    setItems((xs) => [...xs, { title: nextTitle, owner: nextOwner, pending: true }]);
    setPhase("submitting");
    const res = await fetch("http://server.tear.test/api/submit", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title: nextTitle, owner: nextOwner }),
    });
    const data = await res.json();
    const ok = res.ok && data && data.ok === true;
    if (live.current !== id) return;
    live.current = null;
    // ZERO flushSync: React 19 schedules this default-lane commit + passive useEffect via MessageChannel.
    if (ok) {
      setItems((xs) => [...xs.filter((x) => !x.pending), { title: nextTitle, owner: nextOwner, pending: false }]);
    } else {
      setItems((xs) => xs.filter((x) => !x.pending));
    }
    setPhase("closed");
  }

  return React.createElement(
    "div",
    null,
    React.createElement("button", { id: "new-note", onClick: () => { setTitle(""); setOwner(""); setPhase("step1"); } }, "New note"),
    React.createElement(
      "ul",
      { id: "items" },
      items.map((it, i) =>
        React.createElement("li", { key: i, className: it.pending ? "pending" : "" }, (it.pending ? "(pending) " : "") + it.title + " · " + it.owner),
      ),
    ),
    React.createElement("div", { id: "effect-log" }, effectLog.join("|")),
    phase !== "closed"
      ? React.createElement(
          "div",
          { id: "modal", "data-step": phase },
          phase === "step1"
            ? React.createElement(
                React.Fragment,
                null,
                React.createElement("input", { id: "title", value: title, onChange: (e) => setTitle(e.target.value) }),
                React.createElement("button", { id: "next", onClick: () => setPhase("step2") }, "Next"),
              )
            : React.createElement(
                React.Fragment,
                null,
                React.createElement("input", { id: "owner", value: owner, disabled: phase === "submitting", onChange: (e) => setOwner(e.target.value) }),
                React.createElement("button", { id: "submit", disabled: phase === "submitting", onClick: submit }, phase === "submitting" ? "Saving..." : "Create"),
              ),
        )
      : null,
  );
}

createRoot(document.getElementById("root")).render(React.createElement(MultiStepModal));
`;

async function buildReactModalBundle(): Promise<string> {
  const dir = mkdtempSync(join(tmpdir(), "tear-react-mc-"));
  const entry = join(dir, "app.js");
  try {
    writeFileSync(entry, REACT_MODAL_SOURCE, "utf8");
    const built = await Bun.build({
      entrypoints: [entry],
      target: "browser",
      format: "esm",
      minify: false,
      plugins: [
        {
          name: "resolve-from-test-dir",
          setup(build) {
            build.onResolve({ filter: /^react(\/.*)?$|^react-dom(\/.*)?$/ }, (args) => ({
              path: Bun.resolveSync(args.path, import.meta.dir),
            }));
          },
        },
      ],
    });
    if (!built.success) {
      throw new Error("Bun.build failed: " + built.logs.map((l) => l.message).join("; "));
    }
    return await built.outputs[0]!.text();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("MessageChannel and React 19 settle", () => {
  test("raw chained MessageChannel hops (3 nested) after click + fetch resolves settle before observe()", async () => {
    const html = `<!doctype html><body><button id="go">Go</button><div id="status">idle</div><script>
const ch = new MessageChannel();
let hops = [];
ch.port1.onmessage = (ev) => {
  const step = ev.data;
  hops.push(step);
  if (step === 1) {
    document.getElementById("status").textContent = "hop-1";
    ch.port2.postMessage(2);
  } else if (step === 2) {
    document.getElementById("status").textContent = "hop-2";
    ch.port2.postMessage(3);
  } else if (step === 3) {
    document.getElementById("status").textContent = "hop-3:" + hops.join(",");
  }
};
document.getElementById("go").addEventListener("click", async () => {
  document.getElementById("status").textContent = "fetching";
  const res = await fetch("http://server.tear.test/ping");
  const data = await res.json();
  if (data.ok) ch.port2.postMessage(1);
});
</script></body>`;

    const host = browser<void, "go", string>({
      html,
      act: (page) => page.click("#go"),
      observe: (page) => page.evaluate<string>("document.getElementById('status')?.textContent ?? ''"),
    });

    const h = harness(host);
    await h.open();
    expect(await h.observe<string>()).toBe("idle");

    const r = await h.act("go");
    expect(r.ok).toBe(true);
    expect(h.sent.length).toBe(1);

    await h.deliver({
      conn: "web/0",
      kind: "response",
      status: 200,
      headers: { "content-type": "application/json" },
      body: { text: JSON.stringify({ ok: true }) },
    });

    expect(await h.observe<string>()).toBe("hop-3:1,2,3");
    await h.close();
  }, 30_000);

  test("real React 19 component (async fetch -> setState + useEffect, ZERO flushSync) settles deterministically across 2 runs", async () => {
    const bundle = await buildReactModalBundle();
    const indexHtml = '<!doctype html><body><div id="root"></div><script type="module" src="/app.js"></script></body>';

    type Action =
      | { kind: "open" }
      | { kind: "title"; text: string }
      | { kind: "next" }
      | { kind: "owner"; text: string }
      | { kind: "submit" };

    interface Snap {
      step: string;
      items: string[];
      effectLog: string;
    }

    async function runOnce(): Promise<Snap[]> {
      const host = browser<void, Action, Snap>({
        files: { "index.html": indexHtml, "app.js": bundle },
        act: async (page, a) => {
          if (a.kind === "open") await page.click("#new-note");
          else if (a.kind === "title") await page.fill("#title", a.text);
          else if (a.kind === "next") await page.click("#next");
          else if (a.kind === "owner") await page.fill("#owner", a.text);
          else await page.click("#submit");
        },
        observe: (page) =>
          page.evaluate<Snap>(
            "(() => { const m = document.getElementById('modal'); return { step: m?.getAttribute('data-step') ?? 'closed', items: Array.from(document.querySelectorAll('#items li')).map((li) => li.textContent ?? ''), effectLog: document.getElementById('effect-log')?.textContent ?? '' }; })()",
          ),
      });

      const h = harness(host);
      const snaps: Snap[] = [];
      await h.open({ seed: 42n });
      snaps.push(await h.observe<Snap>());

      for (let round = 0; round < 3; round++) {
        expect((await h.act({ kind: "open" })).ok).toBe(true);
        snaps.push(await h.observe<Snap>());
        expect((await h.act({ kind: "title", text: `Note ${round}` })).ok).toBe(true);
        expect((await h.act({ kind: "next" })).ok).toBe(true);
        expect((await h.act({ kind: "owner", text: `u${round}@notes.dev` })).ok).toBe(true);
        expect((await h.act({ kind: "submit" })).ok).toBe(true);
        const submittingSnap = await h.observe<Snap>();
        expect(submittingSnap.step).toBe("submitting");
        expect(submittingSnap.items[round]).toBe(`(pending) Note ${round} · u${round}@notes.dev`);
        snaps.push(submittingSnap);

        await h.deliver({
          conn: `web/${round}`,
          kind: "response",
          status: 200,
          headers: { "content-type": "application/json" },
          body: { text: JSON.stringify({ ok: true }) },
        });
        const settledSnap = await h.observe<Snap>();
        expect(settledSnap.step).toBe("closed");
        expect(settledSnap.items[round]).toBe(`Note ${round} · u${round}@notes.dev`);
        expect(settledSnap.effectLog.endsWith(`phase:closed:items:${round + 1}`)).toBe(true);
        snaps.push(settledSnap);
      }

      await h.close();
      return snaps;
    }

    const run1 = await runOnce();
    const run2 = await runOnce();
    expect(run2).toEqual(run1);
  }, 60_000);

  test("MessageChannel preserves instanceof, Transferable ArrayBuffer, and port.close()", async () => {
    const html = `<!doctype html><body><script>
window.results = {};
window.runChecks = () => {
  const ch = new MessageChannel();
  results.isMC = ch instanceof MessageChannel;
  results.isMP1 = ch.port1 instanceof MessagePort;
  results.isMP2 = ch.port2 instanceof MessagePort;

  // Transferable ArrayBuffer check
  const buf = new ArrayBuffer(8);
  new Uint8Array(buf).set([1, 2, 3, 4, 5, 6, 7, 8]);
  ch.port1.onmessage = (ev) => {
    const got = new Uint8Array(ev.data);
    results.received = Array.from(got);
    results.isMessageEvent = ev instanceof MessageEvent;
  };
  ch.port2.postMessage(buf, [buf]);
  results.detachedAfterPost = buf.byteLength;

  // port.close() check: messages posted after close must not be delivered or hang settle
  const ch2 = new MessageChannel();
  results.closedDelivered = 0;
  ch2.port1.onmessage = () => { results.closedDelivered += 1; };
  ch2.port1.close();
  ch2.port2.postMessage("should-not-arrive");

  // Also test closing sender port
  const ch3 = new MessageChannel();
  results.closedSenderDelivered = 0;
  ch3.port1.onmessage = () => { results.closedSenderDelivered += 1; };
  ch3.port2.close();
  ch3.port2.postMessage("also-should-not-arrive");

  // addEventListener + port.start() buffering check
  const ch4 = new MessageChannel();
  results.startedOrder = [];
  ch4.port1.addEventListener("message", (ev) => { results.startedOrder.push(ev.data); });
  ch4.port2.postMessage("first");
  ch4.port2.postMessage("second");
  ch4.port1.start();
};
</script></body>`;

    const host = browser<void, "run", Record<string, unknown>>({
      html,
      act: (page) => page.evaluate(() => (globalThis as unknown as { runChecks(): void }).runChecks()),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { results: Record<string, unknown> }).results),
    });

    const h = harness(host);
    await h.open();
    expect((await h.act("run")).ok).toBe(true);
    const res = await h.observe<Record<string, unknown>>();
    expect(res).toEqual({
      isMC: true,
      isMP1: true,
      isMP2: true,
      detachedAfterPost: 0,
      received: [1, 2, 3, 4, 5, 6, 7, 8],
      isMessageEvent: true,
      closedDelivered: 0,
      closedSenderDelivered: 0,
      startedOrder: ["first", "second"],
    });
    await h.close();
  }, 30_000);

  test("MessagePort transfer across Worker, same-origin iframe, MessagePort, and structuredClone settles at +0ms after click + fetch", async () => {
    const workerJs = `
self.onmessage = (ev) => {
  const port = ev.ports[0];
  port.onmessage = (m) => port.postMessage("worker:" + m.data);
  port.postMessage("worker-ready");
};
`;
    const iframeHtml = `<!doctype html><body><script>
window.addEventListener("message", (ev) => {
  if (ev.data === "init-port" && ev.ports[0]) {
    const port = ev.ports[0];
    const isLocalPort = port instanceof MessagePort;
    port.onmessage = (m) => port.postMessage("iframe:" + m.data + ":local=" + isLocalPort);
    port.postMessage("iframe-ready");
    const backCh = new MessageChannel();
    backCh.port1.onmessage = (m) => backCh.port1.postMessage("back-ack:" + m.data);
    window.parent.postMessage("child-to-parent", location.href, [backCh.port2]);
  }
});
</script></body>`;
    const indexHtml = `<!doctype html><body>
<button id="go">Go</button>
<iframe id="child" src="/child.html"></iframe>
<div id="out">idle</div>
<script>
window.res = { worker: [], iframe: [], iframeBack: [], nested: [], cloned: [] };
const childEl = document.getElementById("child");
window.addEventListener("message", (ev) => {
  if (ev.data === "child-to-parent" && ev.ports[0]) {
    res.iframeBack.push("srcMatch:" + (ev.source === childEl.contentWindow));
    res.iframeBack.push("originMatch:" + (ev.origin === location.origin));
    ev.ports[0].onmessage = () => {};
  }
});
const w = new Worker("/worker.js");
document.getElementById("go").addEventListener("click", async () => {
  const r = await fetch("http://server.tear.test/transfer");
  const d = await r.json();
  if (!d.ok) return;

  // 1. Worker transfer
  const wCh = new MessageChannel();
  wCh.port1.onmessage = (e) => {
    res.worker.push(e.data);
    if (e.data === "worker-ready") wCh.port1.postMessage("ping");
  };
  w.postMessage("give-port", [wCh.port2]);

  // 2. Same-origin iframe window.postMessage transfer (using full URL iframe.src + child -> parent reply)
  const fCh = new MessageChannel();
  fCh.port1.onmessage = (e) => {
    res.iframe.push(e.data);
    if (e.data === "iframe-ready") fCh.port1.postMessage("ping");
  };
  childEl.contentWindow.postMessage("init-port", childEl.src, [fCh.port2]);

  // 3. MessagePort -> MessagePort transfer
  const outer = new MessageChannel();
  const inner = new MessageChannel();
  inner.port1.onmessage = (e) => res.nested.push(e.data);
  outer.port1.onmessage = (e) => {
    const p = e.ports[0];
    res.nested.push("same:" + (e.data.port === p));
    p.postMessage("through-nested");
  };
  outer.port2.postMessage({ port: inner.port2 }, [inner.port2]);

  // 4. structuredClone transfer
  const cCh = new MessageChannel();
  cCh.port1.onmessage = (e) => res.cloned.push(e.data);
  const clonedObj = structuredClone({ port: cCh.port2 }, { transfer: [cCh.port2] });
  clonedObj.port.postMessage("via-structuredClone");

  document.getElementById("out").textContent = "triggered";
});
</script></body>`;

    const host = browser<void, "go", { out: string; res: Record<string, string[]> }>({
      files: { "index.html": indexHtml, "child.html": iframeHtml, "worker.js": workerJs },
      act: (page) => page.click("#go"),
      observe: (page) =>
        page.evaluate<{ out: string; res: Record<string, string[]> }>(
          "({ out: document.getElementById('out')?.textContent ?? '', res: window.res })",
        ),
    });

    const h = harness(host);
    await h.open();
    expect((await h.act("go")).ok).toBe(true);
    await h.deliver({
      conn: "web/0",
      kind: "response",
      status: 200,
      headers: { "content-type": "application/json" },
      body: { text: JSON.stringify({ ok: true }) },
    });
    const snap = await h.observe<{ out: string; res: Record<string, string[]> }>();
    expect(snap.out).toBe("triggered");
    expect(snap.res.worker).toEqual(["worker-ready", "worker:ping"]);
    expect(snap.res.iframe).toEqual(["iframe-ready", "iframe:ping:local=true"]);
    expect(snap.res.iframeBack).toEqual(["srcMatch:true", "originMatch:true"]);
    expect(snap.res.nested).toEqual(["same:true", "through-nested"]);
    expect(snap.res.cloned).toEqual(["via-structuredClone"]);
    await h.close();
  }, 30_000);

  test("WebIDL compliance: postMessage.length, { transfer }, TypeError, DataCloneError on self-transfer, and onmessage = null", async () => {
    const html = `<!doctype html><body><script>
window.res = {};
window.runWebIdl = () => {
  res.postLength = MessagePort.prototype.postMessage.length;

  // Options dictionary { transfer: [buf] }
  const ch = new MessageChannel();
  const buf = new ArrayBuffer(4);
  new Uint8Array(buf).set([9, 8, 7, 6]);
  ch.port1.onmessage = (e) => { res.optBytes = Array.from(new Uint8Array(e.data)); };
  ch.port2.postMessage(buf, { transfer: [buf] });
  res.optDetached = buf.byteLength;

  // 0-arg postMessage() throws TypeError
  const chErr = new MessageChannel();
  try { chErr.port2.postMessage(); res.zeroArg = "no-throw"; } catch (e) { res.zeroArg = e.name; }

  // Primitive 2nd args & non-iterable { transfer: null } throw TypeError
  const bad = ["bad", 123, true, { transfer: null }];
  res.badArgs = bad.map((arg) => {
    try { chErr.port2.postMessage("x", arg); return "no-throw"; } catch (e) { return e.name; }
  });

  // Self-transfer throws DataCloneError
  try { chErr.port1.postMessage("x", [chErr.port1]); res.selfTransfer = "no-throw"; } catch (e) { res.selfTransfer = e.name; }

  // Setting onmessage = null still starts the port (flushing addEventListener listeners)
  const chNull = new MessageChannel();
  res.nullStart = [];
  chNull.port1.addEventListener("message", (e) => res.nullStart.push(e.data));
  chNull.port2.postMessage("queued-before-null");
  chNull.port1.onmessage = null;
};
</script></body>`;

    const host = browser<void, "run", Record<string, unknown>>({
      html,
      act: (page) => page.evaluate(() => (globalThis as unknown as { runWebIdl(): void }).runWebIdl()),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { res: Record<string, unknown> }).res),
    });

    const h = harness(host);
    await h.open();
    expect((await h.act("run")).ok).toBe(true);
    expect(await h.observe<Record<string, unknown>>()).toEqual({
      postLength: 1,
      optBytes: [9, 8, 7, 6],
      optDetached: 0,
      zeroArg: "TypeError",
      badArgs: ["TypeError", "TypeError", "TypeError", "TypeError"],
      selfTransfer: "DataCloneError",
      nullStart: ["queued-before-null"],
    });
    await h.close();
  }, 30_000);

  test("uncaught exception in MessagePort listener fails turn without aborting subsequent queued MessagePort tasks", async () => {
    const html = `<!doctype html><body><script>
window.ranSecond = false;
const ch1 = new MessageChannel();
const ch2 = new MessageChannel();
ch1.port1.onmessage = () => { throw new Error("boom-mc"); };
ch2.port1.onmessage = () => { window.ranSecond = true; };
window.fireBoth = () => {
  ch1.port2.postMessage(1);
  ch2.port2.postMessage(2);
};
</script></body>`;

    const host = browser<void, "go", boolean>({
      html,
      act: (page) => page.evaluate(() => (globalThis as unknown as { fireBoth(): void }).fireBoth()),
      observe: (page) => page.evaluate(() => (globalThis as unknown as { ranSecond: boolean }).ranSecond),
    });

    const h = harness(host);
    await h.open();
    const r = await h.act("go");
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.error.message).toContain("boom-mc");
    expect(await h.observe<boolean>()).toBe(true);
    await h.close();
  }, 30_000);

  test("clock pinning in click-triggered MessageChannel, 10 chained hops in act(), bounded self-repost, and detached iframe safety", async () => {
    const html = `<!doctype html><body><button id="pin-btn">Pin</button><script>
window.pinRes = null;
const pinCh = new MessageChannel();
pinCh.port1.onmessage = () => {
  window.pinRes = { now: Date.now(), perf: performance.now() };
  setTimeout(() => { window.pinTimerFired = Date.now(); }, 100);
};
document.getElementById("pin-btn").addEventListener("click", () => {
  pinCh.port2.postMessage("go");
});

window.runTenHops = () => new Promise((resolve) => {
  const ch = new MessageChannel();
  let n = 0;
  ch.port1.onmessage = () => {
    n += 1;
    if (n < 10) ch.port2.postMessage(n);
    else resolve(n);
  };
  ch.port2.postMessage(0);
});

window.runDetachedIframe = () => {
  const f = document.createElement("iframe");
  document.body.appendChild(f);
  const fCh = new f.contentWindow.MessageChannel();
  fCh.port1.onmessage = () => {};
  fCh.port2.postMessage("from-iframe");
  f.remove();
  const mainCh = new MessageChannel();
  mainCh.port1.onmessage = (e) => { window.afterDetach = e.data; };
  mainCh.port2.postMessage("main-still-works");
};

window.runInfiniteLoop = () => {
  const ch = new MessageChannel();
  window.loopCount = 0;
  ch.port1.onmessage = () => {
    window.loopCount += 1;
    ch.port2.postMessage(window.loopCount);
  };
  ch.port2.postMessage(0);
};
</script></body>`;

    const host = browser<void, "pin" | "ten" | "detach" | "loop", Record<string, unknown>>({
      html,
      act: async (page, a) => {
        if (a === "pin") await page.click("#pin-btn");
        else if (a === "ten") return await page.evaluate(() => (globalThis as unknown as { runTenHops(): Promise<number> }).runTenHops());
        else if (a === "detach") await page.evaluate(() => (globalThis as unknown as { runDetachedIframe(): void }).runDetachedIframe());
        else await page.evaluate(() => (globalThis as unknown as { runInfiniteLoop(): void }).runInfiniteLoop());
      },
      observe: (page) =>
        page.evaluate(() => ({
          pinRes: (globalThis as unknown as { pinRes: { now: number; perf: number } | null }).pinRes,
          afterDetach: (globalThis as unknown as { afterDetach?: string }).afterDetach ?? null,
          loopCount: (globalThis as unknown as { loopCount?: number }).loopCount ?? 0,
        })),
    });

    const h = harness(host);
    await h.open();

    // 1. Click-triggered MessageChannel sees exact EPOCH (no +10ms drift) and schedules timer at EPOCH + 100ms
    const pinReply = await h.act("pin");
    expect(pinReply.ok).toBe(true);
    if (pinReply.ok) {
      expect(pinReply.nextTimerNs).toBe(EPOCH + 100n * MS);
    }
    const snap1 = await h.observe<{ pinRes: { now: number; perf: number } }>();
    expect(BigInt(snap1.pinRes.now) * MS - EPOCH).toBe(0n);
    expect(snap1.pinRes.perf).toBe(0);

    // 2. 10 chained MessageChannel hops inside act() complete cleanly without hitting 4ms clamp timeout
    const tenReply = ok(await h.act("ten"));
    expect(tenReply.result).toBe(10);

    // 3. Detached child iframe does not wedge main-frame MessageChannel
    expect((await h.act("detach")).ok).toBe(true);
    const snap3 = await h.observe<{ afterDetach: string }>();
    expect(snap3.afterDetach).toBe("main-still-works");

    // 4. Infinite self-reposting MessageChannel terminates cleanly within bounded settle budget
    const loopReply = await h.act("loop");
    expect(loopReply.ok).toBe(true);
    const snap4 = await h.observe<{ loopCount: number }>();
    expect(snap4.loopCount).toBeGreaterThanOrEqual(128);
    await h.close();
  }, 30_000);
});

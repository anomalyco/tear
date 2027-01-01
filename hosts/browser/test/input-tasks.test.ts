/**
 * After a real click or key press, Chromium holds most of a page's tasks until its next frame, or for 50 ms.
 * tear's clock is paused, so an act or start hook ends with a frame, and observe sees what the input queued.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const files = {
  "index.html": `<!doctype html><script>window.log = opener?.log ?? parent.log ?? [];</script>
<a id="link" href="#/done">link</a><button id="post">post</button><button id="file">file</button><button id="peer">peer</button>
<button id="timer">timer</button><button id="all">all</button><button id="all-file">all and file</button><button id="throw">throw</button><button id="plain">plain</button><button id="popup">popup</button>
<script>
addEventListener("hashchange", () => log.push("hashchange"));
addEventListener("message", () => log.push("message"));
const on = (id, run) => { document.getElementById(id).onclick = run; };
on("post", () => postMessage("x", "*"));
on("file", () => fetch("/file.txt").then((r) => r.text()).then((text) => log.push(text)));
on("peer", () => { fetch("http://server.tear.test/x").then(() => log.push("reply")); postMessage("x", "*"); });
on("timer", () => setTimeout(() => log.push("timer"), 0));
const all = () => { setTimeout(() => log.push("timer"), 0); postMessage("x", "*"); scheduler.postTask(() => log.push("task")); };
on("all", all);
on("all-file", () => { all(); fetch("/file.txt").then(() => log.push("file")); });
on("throw", () => scheduler.postTask(() => { throw new Error("page task failed"); }));
on("plain", () => log.push("click"));
on("popup", () => void open("/"));
</script>`,
  "file.txt": "file",
};
/** A popup shares its opener's log, and one opened with `noopener` has its own. */
const observe = (page: Page) => page.context().pages().at(-1)!.evaluate(() => (globalThis as unknown as { log: string[] }).log);
const host = browser<void, (page: Page) => Promise<unknown>, string[]>({
  files,
  act: async (page, run) => void (await run(page)),
  observe,
});

type Session = { send(method: string, params?: object): Promise<unknown> };

const openPopup = async (page: Page, features = "") => {
  const popup = page.context().waitForEvent("page");
  await page.evaluate(`void open("/", "_blank", "${features}")`);
  await (await popup).waitForLoadState();
};
const popupOf = (page: Page) => page.context().pages()[1]!;

describe("tasks queued by real input run before observe", () => {
  for (const [name, run, log] of [
    ["hashchange after a click on a hash link", (page) => page.click("#link"), ["hashchange"]],
    ["a message the page posts to itself on a click", (page) => page.click("#post"), ["message"]],
    ["the same message on a key press", (page) => page.press("#post", "Enter"), ["message"]],
    ["a fetch of the app's own file", (page) => page.click("#file"), ["file"]],
    ["a 0 ms timer, which is then no longer due", (page) => page.click("#timer"), ["timer"]],
  ] as [name: string, run: (page: Page) => Promise<void>, log: string[]][]) {
    test(name, async () => {
      const h = harness(host);
      await h.open();
      try {
        expect(ok(await h.act(run)).nextTimerNs).toBeNull();
        expect(await h.observe<string[]>()).toEqual(log);
      } finally {
        await h.close();
      }
    }, 60_000);
  }

  for (const ms of [0n, 10n]) test(`a message posted on a click comes before a peer's reply ${ms} ms later`, async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act((page: Page) => page.click("#peer")));
      await h.deliver({ conn: "web/0", kind: "response", status: 200, headers: {}, body: { text: "" } }, h.now + ms * MS);
      expect(await h.observe<string[]>()).toEqual(["message", "reply"]);
    } finally {
      await h.close();
    }
  }, 60_000);

  test("a click in a same-origin frame", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act((page: Page) => page.evaluate(`new Promise((resolve) => {
        const frame = document.createElement("iframe");
        frame.src = "/";
        frame.onload = () => resolve();
        document.body.append(frame);
      })`)));
      ok(await h.act((page: Page) => page.frames()[1]!.click("#post")));
      expect(await h.observe<string[]>()).toEqual(["message"]);
    } finally {
      await h.close();
    }
  }, 60_000);

  test("a key press in a noopener popup, which has its own renderer", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act((page: Page) => openPopup(page, "noopener")));
      ok(await h.act((page: Page) => popupOf(page).press("#post", "Enter")));
      expect(await h.observe<string[]>()).toEqual(["message"]);
    } finally {
      await h.close();
    }
  }, 60_000);

  test("a key press in a popup that an earlier act's click opened, without waiting for it", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act((page: Page) => page.click("#popup")));
      ok(await h.act((page: Page) => popupOf(page).press("#post", "Enter")));
      expect(await h.observe<string[]>()).toEqual(["message"]);
    } finally {
      await h.close();
    }
  }, 60_000);

  test("a click in the start hook", async () => {
    const h = harness(browser<void, null, string[]>({ files, start: (page) => page.click("#link"), observe }));
    await h.open();
    try {
      expect(await h.observe<string[]>()).toEqual(["hashchange"]);
    } finally {
      await h.close();
    }
  }, 60_000);

  // On macOS, Chromium's own frame can come before or after the file.
  for (const [name, id, log] of [
    ["a message, a task and a timer", "#all", ["message", "task", "timer"]],
    ["the same with an own file", "#all-file", ["message", "task", "file", "timer"]],
  ] as const) test.skipIf(id === "#all-file" && process.platform === "darwin")(`a fast and a slow act run them in the same order: ${name}`, async () => {
    const seen: string[][] = [];
    for (const ms of [0, 100, 400]) {
      const h = harness(host);
      await h.open();
      try {
        ok(await h.act(async (page: Page) => { await page.click(id); await Bun.sleep(ms); }));
        seen.push(await h.observe<string[]>());
      } finally {
        await h.close();
      }
    }
    expect(seen).toEqual(Array(3).fill(log));
  }, 60_000);

  test("15 clicks and 15 key presses, one act each", async () => {
    const h = harness(host);
    await h.open();
    try {
      for (let i = 1; i <= 30; i++) {
        ok(await h.act((page: Page) => (i % 2 === 0 ? page.click("#post") : page.press("#post", "Enter"))));
        expect((await h.observe<string[]>()).length).toBe(i);
      }
    } finally {
      await h.close();
    }
  }, 60_000);
});

// On macOS the popup draws by itself, so there a slow act's key press can arrive and a fast one's be lost.
test.skipIf(process.platform === "darwin")("a key press in a popup in the act that opens it does the same in a fast and a slow act", async () => {
  const seen: string[][] = [];
  for (const ms of [0, 400]) {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(async (page: Page) => {
        await openPopup(page);
        await Bun.sleep(ms);
        await popupOf(page).press("#post", "Enter");
      }));
      seen.push(await h.observe<string[]>());
    } finally {
      await h.close();
    }
  }
  expect(seen[1]).toEqual(seen[0]!);
}, 60_000);

test("a popup reported after its act failed still takes the next act's key press", async () => {
  const h = harness(host);
  await h.open();
  try {
    const r = await h.act(async (page: Page) => { await page.click("#popup"); throw new Error("act failed"); });
    expect(r.ok ? "ok" : r.error.message).toContain("act failed");
    ok(await h.act((page: Page) => popupOf(page).press("#post", "Enter")));
    expect(await h.observe<string[]>()).toEqual(["message"]);
  } finally {
    await h.close();
  }
}, 60_000);

// macOS draws no frame of tear's own for a new popup.
test.skipIf(process.platform === "darwin")("a popup that closes while its first frame is drawn gets no more commands", async () => {
  const h = harness(host);
  await h.open();
  let restore = () => {};
  try {
    let main: Session | null = null;
    let closed: Session | null = null;
    const late: string[] = [];
    ok(await h.act(async (page: Page) => {
      const cdp = await page.context().newCDPSession(page);
      const proto = Object.getPrototypeOf(cdp) as Session;
      const send = proto.send;
      restore = () => { proto.send = send; };
      proto.send = async function (this: Session, method, params) {
        if (this === closed) late.push(method);
        if (method !== "HeadlessExperimental.beginFrame") return send.call(this, method, params);
        main ??= this;
        if (this === main || closed !== null) return send.call(this, method, params);
        await popupOf(page).close();
        closed = this;
        return send.call(this, method, params);
      };
      await cdp.detach();
    }));
    ok(await h.act((page: Page) => page.click("#popup")));
    await h.timers(h.now + 10n * MS);
    expect(closed).not.toBeNull();
    expect(late).toEqual([]);
  } finally {
    restore();
    await h.close();
  }
}, 60_000);

test("an act that fails after a click keeps its own error", async () => {
  const h = harness(host);
  await h.open();
  try {
    const r = await h.act(async (page: Page) => { await page.click("#throw"); throw new Error("act failed"); });
    expect(r.ok ? "ok" : r.error.message).toContain("act failed");
  } finally {
    await h.close();
  }
}, 60_000);

test("an act ends while a popup's view transition keeps it from drawing", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(openPopup));
    ok(await h.act((page: Page) => popupOf(page).evaluate("void document.startViewTransition(() => new Promise(() => {}))")));
    ok(await h.act((page: Page) => page.click("#post")));
    expect(await h.observe<string[]>()).toEqual(["message"]);
  } finally {
    await h.close();
  }
}, 60_000);

// Last, because on failure the act never ends and the shared browser is lost with it.
test("two clicks in one act don't hang it when the first starts a 0 ms timer", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(async (page: Page) => { await page.click("#timer"); await page.click("#plain"); }));
    expect(await h.observe<string[]>()).toEqual(["click", "timer"]);
  } finally {
    await h.close();
  }
}, 60_000);

// Chromium on macOS draws its own frames. tear gives up on an act after 10 s, and its error doesn't name a cause.
test.skipIf(process.platform !== "darwin")("an act whose frame never comes fails with an error that says so", async () => {
  const h = harness(host);
  await h.open();
  try {
    const began = Date.now();
    const r = await h.act((page: Page) => {
      // The limit counts an act's synchronous part too.
      while (Date.now() < began + 700) {}
      return page.evaluate("void (globalThis.__tearWaitFrame = () => new Promise(() => {}))");
    });
    expect(r.ok ? "ok" : r.error.message).toContain("Chromium drew no frame after the act hook");
    expect(Date.now() - began).toBeLessThan(10_000);
  } finally {
    await h.close();
  }
}, 30_000);

test.skipIf(process.platform !== "darwin")("an act that takes almost all of its 10 s still gets its frame", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(() => Bun.sleep(9_700)));
  } finally {
    await h.close();
  }
}, 30_000);

// macOS bounced the page here, and the bounce never ended. On Linux wheel and touch still time out while the act runs (#570).
describe.skipIf(process.platform !== "darwin")("a wheel turn or touch drag that scrolls nothing", () => {
  const wheel = (page: Page, deltaY = 40) => page.mouse.wheel(0, deltaY);
  const tall = "document.body.style.height = '5000px'";
  const click = (page: Page) => page.click("#post", { timeout: 5_000 });
  const drag = async (page: Page) => {
    const cdp = await page.context().newCDPSession(page);
    const touch = (type: string, ...touchPoints: { x: number; y: number }[]) => cdp.send("Input.dispatchTouchEvent", { type: type as "touchStart", touchPoints });
    // Sent together: after a pause of 30 ms, Chromium on macOS doesn't answer the next move, with or without the bounce.
    await Promise.all([touch("touchStart", { x: 100, y: 300 }), ...[280, 240, 200].map((y) => touch("touchMove", { x: 100, y })), touch("touchEnd")]);
  };

  for (const [name, before, run] of [
    ["on a page with nothing to scroll", async () => {}, (page) => wheel(page)],
    ["up at the top of the page", (page) => page.evaluate(tall), async (page) => { await page.mouse.move(100, 100); await wheel(page, -40); }],
    ["down at the bottom of the page", (page) => page.evaluate(`${tall}; scrollTo(0, 5000)`), async (page) => { await page.mouse.move(100, 100); await wheel(page); }],
    ["in a frame", (page) => page.evaluate(`new Promise((resolve) => {
      const frame = document.createElement("iframe");
      frame.src = "/";
      frame.onload = () => resolve();
      document.body.append(frame);
    })`), async (page) => { await page.hover("iframe"); await wheel(page); }],
    ["in a popup", (page) => openPopup(page), (page) => wheel(popupOf(page))],
    ["twice in one act", async () => {}, async (page) => { await wheel(page); await wheel(page); }],
    ["a touch drag", async () => {}, drag],
  ] as [name: string, before: (page: Page) => Promise<unknown>, run: (page: Page) => Promise<void>][]) {
    test(`${name}: the act ends, and the next click works`, async () => {
      const h = harness(host);
      await h.open();
      try {
        ok(await h.act(before));
        ok(await h.act(run));
        ok(await h.act(click));
        expect(await h.observe<string[]>()).toEqual(["message"]);
      } finally {
        await h.close();
      }
    }, 30_000);
  }

  for (const [name, run] of [["a wheel turn", wheel], ["a touch drag", drag]] as [name: string, run: (page: Page) => Promise<void>][]) {
    test(`a click after ${name} in the same act`, async () => {
      const h = harness(host);
      await h.open();
      try {
        ok(await h.act(async (page: Page) => { await run(page); await click(page); }));
        expect(await h.observe<string[]>()).toEqual(["message"]);
      } finally {
        await h.close();
      }
    }, 30_000);
  }

  test("in the start hook", async () => {
    const h = harness(browser<void, null, string[]>({ files, start: (page) => wheel(page), observe }));
    await h.open();
    try {
      expect(await h.observe<string[]>()).toEqual([]);
    } finally {
      await h.close();
    }
  }, 30_000);

  test("the page's clock and timers don't move", async () => {
    const seen: unknown[] = [];
    for (const run of [async () => {}, (page: Page) => wheel(page)]) {
      const h = harness(host);
      await h.open();
      try {
        ok(await h.act((page: Page) => page.evaluate(`
          const start = Date.now(), began = performance.now();
          const at = (name) => log.push([name, Date.now() - start, performance.now() - began].join(" "));
          for (const ms of [0, 5, 60, 60, 200, 450]) setTimeout(() => { at("timer " + ms); postMessage("x", "*"); }, ms);
          setInterval(() => at("interval"), 100);
          requestAnimationFrame(() => at("frame"));
          void 0`)));
        let next = ok(await h.act(run)).nextTimerNs;
        const due: (bigint | null)[] = [next];
        const end = h.now + 600n * MS;
        while (next !== null && next <= end) {
          next = (await h.timers(next)).nextTimerNs;
          due.push(next);
        }
        seen.push([due, await h.observe<string[]>()]);
      } finally {
        await h.close();
      }
    }
    expect(seen[1]).toEqual(seen[0]!);
  }, 30_000);
});

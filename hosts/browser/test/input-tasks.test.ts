/**
 * After a real click or key press, Chromium holds most of a page's tasks until its next frame, or for 50 ms.
 * tear's clock is paused, so an act or start hook ends with a frame, and observe sees what the input queued.
 * Some input also needs frames while the act runs: the wheel, touch, and any input to a popup.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { Page } from "playwright-core";
import { browser, closeSharedBrowser, sharedBrowser } from "../src/index.ts";
import { type Harness, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const files = {
  "index.html": `<!doctype html><script>window.log = opener?.log ?? parent.log ?? [];</script>
<a id="link" href="#/done">link</a><button id="post">post</button><button id="file">file</button><button id="peer">peer</button>
<button id="timer">timer</button><button id="all">all</button><button id="all-file">all and file</button><button id="throw">throw</button><button id="plain">plain</button><button id="popup">popup</button><button id="transition">transition</button><button id="wheel">wheel</button><button id="touch">touch</button>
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
on("transition", () => document.startViewTransition(() => log.push("transition")));
document.getElementById("wheel").addEventListener("wheel", all, { once: true });
document.getElementById("touch").addEventListener("touchend", all);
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
const touch = async (page: Page, moves: number[] = [], pause = 0) => {
  const { x, y } = (await page.locator("#touch").boundingBox())!;
  const cdp = await page.context().newCDPSession(page);
  const send = (type: "touchStart" | "touchMove" | "touchEnd", ...by: number[]) =>
    cdp.send("Input.dispatchTouchEvent", { type, touchPoints: by.map((b) => ({ x: x + 5, y: y + 5 + b })) });
  await send("touchStart", 0);
  for (const by of moves) {
    await Bun.sleep(pause);
    await send("touchMove", by);
  }
  await Bun.sleep(pause);
  await send("touchEnd");
};
const tall = "document.body.style.height = '5000px'";
/** Passes every CDP message of `page` through `via` until the returned function is called. */
const intercept = async (page: Page, via: (method: string, send: () => Promise<unknown>, params?: object) => Promise<unknown>) => {
  const proto = Object.getPrototypeOf(await page.context().newCDPSession(page)) as Session;
  const { send } = proto;
  proto.send = function (method, params) { return via(method, () => send.call(this, method, params), params); };
  return () => { proto.send = send; };
};
/** `h.act`, for a harness of `host`, with the 30 s limit lowered to 5 s. */
const actWithShortLimit = async (h: Harness, action: (page: Page) => Promise<unknown>) => {
  const platform = host.platform() as unknown as { actTimeoutMs: number };
  expect(platform.actTimeoutMs).toBe(30_000);
  platform.actTimeoutMs = 5_000;
  try {
    return await h.act(action);
  } finally {
    platform.actTimeoutMs = 30_000;
  }
};
/** The log after one act that ends at once, and after one that goes on for 400 ms. */
const fastAndSlow = async (run: (page: Page) => Promise<unknown>, before?: (page: Page) => Promise<unknown>) => {
  const seen: string[][] = [];
  for (const ms of [0, 400]) {
    const h = harness(host);
    await h.open();
    try {
      if (before !== undefined) ok(await h.act(before));
      ok(await h.act(async (page: Page) => { await run(page); await Bun.sleep(ms); }));
      seen.push(await h.observe<string[]>());
    } finally {
      await h.close();
    }
  }
  return seen;
};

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

test("the mouse wheel", async () => {
  const wheel = async (page: Page) => { await page.evaluate(tall); await page.hover("#wheel"); await page.mouse.wheel(0, 40); };
  expect(await fastAndSlow(wheel)).toEqual(Array(2).fill(["message", "task", "timer"]));
}, 60_000);

test.skipIf(process.platform === "darwin")("one turn of the wheel scrolls the page right after it navigates", async () => {
  const h = harness(browser<void, null, number>({ files, observe: (page) => page.evaluate("scrollY"), act: async (page) => {
    await page.goto(new URL("/?next", page.url()).href);
    await page.evaluate(tall);
    await page.mouse.wheel(0, 40);
  } }));
  await h.open();
  try {
    ok(await h.act(null));
    expect(await h.observe<number>()).toBe(40);
  } finally {
    await h.close();
  }
}, 60_000);

test("one turn of the wheel scrolls once in a fast and a slow act", async () => {
  const scrolled: unknown[] = [];
  for (const ms of [0, 400]) {
    const h = harness(browser<void, null, number>({ files, observe: (page) => page.evaluate("scrollY"), act: async (page) => {
      await page.evaluate(tall);
      await page.mouse.wheel(0, 40);
      await Bun.sleep(ms);
    } }));
    await h.open();
    try {
      ok(await h.act(null));
      scrolled.push(await h.observe());
    } finally {
      await h.close();
    }
  }
  expect(scrolled).toEqual([40, 40]);
}, 60_000);

// Without the delay below, a move usually comes before the frame that waits for it. On macOS, Chromium stops answering
// touch moves after a pause while the clock is paused, and without one the distance varies.
test.skipIf(process.platform === "darwin")("a touch that scrolls the page scrolls as far with and without pauses", async () => {
  const scrolled: unknown[] = [];
  for (const ms of [0, 400]) {
    const h = harness(browser<void, null, number>({ files, observe: (page) => page.evaluate("scrollY"), act: async (page) => {
      await page.evaluate(tall);
      const restore = await intercept(page, async (method, send, params) => {
        if ((params as { type?: string })?.type === "touchMove") await Bun.sleep(150);
        return send();
      });
      await touch(page, [-20, -40, -60], ms).finally(restore);
    } }));
    await h.open();
    try {
      ok(await h.act(null));
      scrolled.push(await h.observe());
    } finally {
      await h.close();
    }
  }
  expect(scrolled).toEqual([45, 45]);
}, 90_000);

// On macOS the distance depends on how long the act takes.
test.skipIf(process.platform === "darwin")("a key that scrolls the page scrolls as far in a fast and a slow act", async () => {
  const seen: number[][] = [];
  for (const ms of [0, 400]) {
    const h = harness(browser<void, null, number[]>({ files, observe: (page) => page.evaluate("tops"), act: async (page) => {
      await page.evaluate(`${tall}; tops = []; onkeydown = () => { const sample = () => { if (tops.push(scrollY) < 5) requestAnimationFrame(sample); }; requestAnimationFrame(sample); }`);
      await page.keyboard.press("PageDown");
      await Bun.sleep(ms);
    } }));
    await h.open();
    try {
      ok(await h.act(null));
      for (let i = 0; i < 10; i++) await h.timers(h.now + 17n * MS);
      seen.push(await h.observe<number[]>());
    } finally {
      await h.close();
    }
  }
  expect(seen).toEqual([Array(5).fill(700), Array(5).fill(700)]);
}, 60_000);

test.skipIf(process.platform === "darwin")("tear's disabled Chromium features include Playwright's", async () => {
  const session = await (await sharedBrowser()).newBrowserCDPSession();
  const { commandLine } = await session.send("SystemInfo.getInfo");
  const [playwright, tear] = Array.from(commandLine.matchAll(/--disable-features=(\S+)/g), ([, features]) => features!.split(","));
  expect(tear).toEqual([...playwright!, "WaitForLateScrollEvents"]);
}, 60_000);

test("a touch", async () => {
  expect(await fastAndSlow(touch)).toEqual(Array(2).fill(["message", "task", "timer"]));
}, 60_000);

test("a touch event without parameters is rejected, as Chromium answers it", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(async (page: Page) => {
      const cdp = await page.context().newCDPSession(page) as unknown as Session;
      const sent = cdp.send("Input.dispatchTouchEvent");
      await expect(sent).rejects.toThrow("Protocol error (Input.dispatchTouchEvent)");
    }));
  } finally {
    await h.close();
  }
}, 30_000);

test("a CDP command keeps its timeout and signal", async () => {
  const h = harness(host);
  await h.open();
  try {
    ok(await h.act(async (page: Page) => {
      const cdp = await page.context().newCDPSession(page);
      const never = { expression: "new Promise(() => {})", awaitPromise: true };
      await expect(cdp.send("Runtime.evaluate", never, { timeout: 50 })).rejects.toThrow("Timeout 50ms exceeded");
      await expect(cdp.send("Runtime.evaluate", never, { signal: AbortSignal.abort() })).rejects.toThrow();
    }));
  } finally {
    await h.close();
  }
}, 30_000);

test("a click in a popup", async () => {
  expect(await fastAndSlow((page) => popupOf(page).click("#all"), openPopup)).toEqual(Array(2).fill(["message", "task", "timer"]));
}, 60_000);

test.skipIf(process.platform === "darwin")("a popup's key press posts its tasks before the scroll event", async () => {
  const run = async (page: Page) => {
    const popup = popupOf(page);
    await popup.evaluate(`${tall};
      onscroll = () => log.push("scroll");
      document.getElementById("all").addEventListener("click", () => scrollTo(0, 200))`);
    await popup.press("#all", "Enter");
  };
  expect(await fastAndSlow(run, openPopup)).toEqual(Array(2).fill(["message", "task", "scroll", "timer"]));
}, 60_000);

describe.skipIf(process.platform === "darwin")("a popup's 0 ms timer comes before its animationstart", () => {
  for (const [name, then] of [
    ["after a click in the page", async () => {}],
    ["and a lookup in the popup", (popup) => popup.$("body")],
    ["and a key press in the popup", (popup) => popup.keyboard.press("a")],
    ["and a key press after history.replaceState", async (popup) => {
      await popup.evaluate("history.replaceState({}, '', '?edit')");
      await popup.keyboard.press("a");
    }],
  ] as [string, (popup: Page) => Promise<unknown>][]) test(name, async () => {
    const run = async (page: Page) => {
      await popupOf(page).evaluate(`
        document.head.insertAdjacentHTML("beforeend", "<style>@keyframes fade { to { opacity: .5 } }</style>");
        document.body.onanimationstart = () => log.push("animationstart");
        opener.document.getElementById("plain").onclick = () => {
          document.body.style.animation = "fade 1s";
          setTimeout(() => log.push("timer"), 0);
        }`);
      await page.click("#plain");
      await then(popupOf(page));
    };
    expect(await fastAndSlow(run, openPopup)).toEqual(Array(2).fill(["timer", "animationstart"]));
  }, 60_000);
});

test.skipIf(process.platform === "darwin")("a touch in a popup doesn't display a frame in its opener", async () => {
  const run = async (page: Page) => {
    const popup = popupOf(page);
    await popup.evaluate(`
      document.body.innerHTML = "<button id=touch>tap</button>";
      document.getElementById("touch").addEventListener("touchend", () => {
        opener.setTimeout(() => log.push("timer"), 0);
        opener.document.startViewTransition(() => log.push("transition"));
      })`);
    const restore = await intercept(page, async (method, send, params) => {
      const result = await send();
      if (method === "Input.dispatchTouchEvent" && (params as { type: string }).type === "touchEnd") await Bun.sleep(250);
      return result;
    });
    await touch(popup).finally(restore);
  };
  expect(await fastAndSlow(run, openPopup)).toEqual(Array(2).fill(["timer", "transition"]));
}, 60_000);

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
  expect(seen).toEqual([["message"], ["message"]]);
}, 60_000);

test.skipIf(process.platform === "darwin")("page.keyboard in a popup in the act that opens it", async () => {
  const run = async (page: Page) => {
    await openPopup(page);
    await popupOf(page).evaluate("document.getElementById('post').focus()");
    await popupOf(page).keyboard.press("Enter");
  };
  expect(await fastAndSlow(run)).toEqual([["message"], ["message"]]);
}, 60_000);

test.skipIf(process.platform === "darwin")("page.mouse in a popup in the act that opens it", async () => {
  const run = async (page: Page) => {
    const { x, y } = (await page.locator("#post").boundingBox())!;
    await openPopup(page);
    await popupOf(page).mouse.click(x + 5, y + 5);
  };
  expect(await fastAndSlow(run)).toEqual([["message"], ["message"]]);
}, 60_000);

describe.skipIf(process.platform === "darwin")("input over CDP in a popup in the act that opens it", () => {
  test("a touch", async () => {
    const run = async (page: Page) => {
      const { x, y } = (await page.locator("#touch").boundingBox())!;
      await openPopup(page);
      const cdp = await page.context().newCDPSession(popupOf(page));
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: x + 5, y: y + 5 }] });
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    expect(await fastAndSlow(run)).toEqual(Array(2).fill(["message", "task", "timer"]));
  }, 60_000);

  test("a key press", async () => {
    const run = async (page: Page) => {
      await openPopup(page);
      await popupOf(page).evaluate("document.getElementById('post').focus()");
      const cdp = await page.context().newCDPSession(popupOf(page));
      const key = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", text: "\r", ...key });
      await cdp.send("Input.dispatchKeyEvent", { type: "keyUp", ...key });
    };
    expect(await fastAndSlow(run)).toEqual([["message"], ["message"]]);
  }, 60_000);
});

for (const [device, event] of [["keyboard", "keyup"], ["mouse", "mouseup"]] as const) {
  test.skipIf(process.platform === "darwin")(`page.${device}.up in a popup in the act that opens it`, async () => {
    const run = async (page: Page) => {
      await openPopup(page);
      const popup = popupOf(page);
      await popup.evaluate(`addEventListener("${event}", () => log.push("${event}"))`);
      await (device === "keyboard" ? popup.keyboard.up("a") : popup.mouse.up());
    };
    expect(await fastAndSlow(run)).toEqual([[event], [event]]);
  }, 60_000);
}

describe.skipIf(process.platform === "darwin")("a mouse move in a popup arrives, and its act ends", () => {
  for (const [name, move] of [
    ["page.mouse", (popup) => popup.mouse.move(5, 5)],
    ["CDP", async (popup) => (await popup.context().newCDPSession(popup)).send("Input.dispatchMouseEvent", { type: "mouseMoved", x: 5, y: 5 })],
  ] as [string, (popup: Page) => Promise<unknown>][]) test(name, async () => {
    const run = async (page: Page) => {
      if (page.context().pages().length === 1) await openPopup(page);
      await popupOf(page).evaluate("addEventListener('mousemove', () => log.push('mousemove'))");
      await move(popupOf(page));
    };
    expect(await fastAndSlow(run)).toEqual([["mousemove"], ["mousemove"]]);
    expect(await fastAndSlow(run, openPopup)).toEqual([["mousemove"], ["mousemove"]]);
  }, 60_000);
});

describe.skipIf(process.platform === "darwin")("input to a popup in the act that opens it, and again after a reload", () => {
  for (const [name, press] of [
    ["page.keyboard", async (popup) => {
      await popup.evaluate("document.getElementById('plain').focus()");
      await popup.keyboard.press("Enter");
    }],
    ["CDP", async (popup) => {
      await popup.evaluate("document.getElementById('plain').focus()");
      const cdp = await popup.context().newCDPSession(popup);
      await cdp.send("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", windowsVirtualKeyCode: 13, text: "\r" });
    }],
    ["a locator", (popup) => popup.locator("#plain").press("Enter")],
    ["page.press in a page without height", async (popup) => {
      await popup.evaluate("document.documentElement.style.cssText = 'height: 0; overflow: hidden'");
      await popup.press("#plain", "Enter");
    }],
    ["a forced click", (popup) => popup.click("#plain", { force: true })],
    ["a locator's forced click", (popup) => popup.locator("#plain").click({ force: true })],
    ["clearing a field, which presses Delete", async (popup) => {
      await popup.evaluate("document.body.innerHTML += '<input id=field value=old oninput=log.push(&quot;click&quot;)>'");
      await popup.locator("#field").clear();
    }],
    ["an element handle", async (popup) => (await popup.$("#plain"))!.press("Enter")],
  ] as [string, (popup: Page) => Promise<void>][]) test(name, async () => {
    const run = async (page: Page) => {
      await openPopup(page);
      await press(popupOf(page));
      await popupOf(page).reload();
      await press(popupOf(page));
    };
    expect(await fastAndSlow(run)).toEqual(Array(2).fill(["click", "click"]));
  }, 60_000);
});

test.skipIf(process.platform === "darwin")("one turn of the wheel in a popup scrolls once in the act that opens it", async () => {
  for (const ms of [0, 400]) {
    const h = harness(browser<void, null, number>({ files, observe: (page) => popupOf(page).evaluate("scrollY"), act: async (page) => {
      await openPopup(page);
      await popupOf(page).evaluate(tall);
      await popupOf(page).mouse.wheel(0, 40);
      await Bun.sleep(ms);
    } }));
    await h.open();
    try {
      ok(await h.act(null));
      expect(await h.observe<number>()).toBe(40);
    } finally {
      await h.close();
    }
  }
}, 60_000);

// Overlapping frames make Chromium's GPU process exit.
test.skipIf(process.platform === "darwin")("a popup's first frame waits for the one being drawn", async () => {
  const h = harness(host);
  await h.open();
  let restore = () => {};
  try {
    let drawing = 0;
    let most = 0;
    ok(await h.act(async (page: Page) => {
      restore = await intercept(page, async (method, send) => {
        if (method !== "HeadlessExperimental.beginFrame") return send();
        most = Math.max(most, ++drawing);
        try {
          await Bun.sleep(50);
          return await send();
        } finally {
          drawing -= 1;
        }
      });
      await openPopup(page);
      await popupOf(page).press("#post", "Enter");
    }));
    expect(most).toBe(1);
  } finally {
    restore();
    await h.close();
  }
}, 60_000);

// Under load, Chromium answers a frame right after a reload without the new document.
test.skipIf(process.platform === "darwin")("a popup's key press waits for a frame that its document draws", async () => {
  const h = harness(host);
  await h.open();
  let restore = () => {};
  try {
    ok(await h.act(async (page: Page) => {
      await openPopup(page);
      const until = Date.now() + 200;
      restore = await intercept(page, async (method, send) => method === "HeadlessExperimental.beginFrame" && Date.now() < until ? {} : send());
      await popupOf(page).press("#post", "Enter");
    }));
    expect(await h.observe<string[]>()).toEqual(["message"]);
  } finally {
    restore();
    await h.close();
  }
}, 60_000);

test.skipIf(process.platform === "darwin")("a mouse move in a new popup comes before its animationstart when it waits for a slow frame of the page", async () => {
  const h = harness(host);
  await h.open();
  let restore = () => {};
  try {
    ok(await h.act(async (page: Page) => {
      await openPopup(page);
      const popup = popupOf(page);
      await popup.evaluate(`
        document.head.insertAdjacentHTML("beforeend", "<style>@keyframes fade { to { opacity: .5 } }</style>");
        document.body.onanimationstart = () => log.push("animationstart");
        addEventListener("mousemove", () => log.push("mousemove"));
        document.body.style.animation = "fade 1s"`);
      await new Promise<void>((moved, failed) => {
        let moving = false;
        void intercept(page, async (method, send) => {
          if (method !== "HeadlessExperimental.beginFrame") return send();
          if (!moving) {
            moving = true;
            popup.mouse.move(5, 5).then(moved, failed);
          }
          const answer = await send();
          await Bun.sleep(150);
          return answer;
        }).then((undo) => { restore = undo; });
      });
    }));
    expect(await h.observe<string[]>()).toEqual(["mousemove", "animationstart"]);
  } finally {
    restore();
    await h.close();
  }
}, 60_000);

describe.skipIf(process.platform === "darwin")("an act that times out while it waits for a frame leaves nothing running", () => {
  for (const [name, run] of [
    ["during the act", async (_page, hold) => { hold(); await Bun.sleep(300); }],
    ["at its end", async (_page, hold) => { await Bun.sleep(300); hold(); }],
    ["of a popup that is opening", async (page, hold) => { await page.evaluate("void open('/')"); hold(); }],
    ["for a scroll", async (page) => {
      await page.evaluate("addEventListener('wheel', () => void document.startViewTransition(() => new Promise(() => {})), { once: true })");
      await page.mouse.wheel(0, 40);
    }],
  ] as [string, (page: Page, hold: () => void) => Promise<unknown>][]) test(name, async () => {
    const h = harness(host);
    await h.open();
    let restore = () => {};
    try {
      let held = false;
      let frames = 0;
      const r = await actWithShortLimit(h, async (page) => {
        restore = await intercept(page, (method, send) => {
          if (method !== "HeadlessExperimental.beginFrame") return send();
          frames += 1;
          return held ? new Promise(() => {}) : send();
        });
        await run(page, () => { held = true; });
      });
      expect(r.ok ? "ok" : r.error.message).toContain("act on web didn't finish in 5000 ms");
      held = false;
      await Bun.sleep(100);
      frames = 0;
      await Bun.sleep(300);
      expect(frames).toBe(0);
      if (name !== "for a scroll") {
        ok(await h.act((page: Page) => page.click("#post")));
        expect(await h.observe<string[]>()).toEqual(["message"]);
      }
      await h.close();
      await h.open();
      ok(await h.act((page: Page) => page.click("#post")));
      expect(await h.observe<string[]>()).toEqual(["message"]);
    } finally {
      restore();
      await h.close();
    }
  }, 90_000);
});

test.skipIf(process.platform === "darwin")("key presses whose popup frame stays unanswered aren't sent after their act, and the next act's arrives", async () => {
  const h = harness(host);
  await h.open();
  let restore = () => {};
  try {
    ok(await h.act(openPopup));
    let held = false;
    let frames = 0;
    const late: (() => void)[] = [];
    const press = async (page: Page) => {
      await popupOf(page).evaluate("document.getElementById('post').focus()");
      await popupOf(page).keyboard.press("Enter");
    };
    const r = await actWithShortLimit(h, async (page) => {
      await popupOf(page).reload();
      restore = await intercept(page, async (method, send) => {
        if (method !== "HeadlessExperimental.beginFrame") return send();
        frames += 1;
        if (held) await new Promise<void>((resolve) => late.push(resolve));
        return send();
      });
      held = true;
      await Promise.all([press(page), popupOf(page).press("#post", "Enter", { timeout: 60_000 })]);
    });
    expect(r.ok ? "ok" : r.error.message).toContain("act on web didn't finish in 5000 ms");
    held = false;
    frames = 0;
    for (const answer of late) answer();
    await Bun.sleep(300);
    expect(frames).toBe(0);
    ok(await h.act(() => Promise.resolve()));
    expect(await h.observe<string[]>()).toEqual([]);
    ok(await h.act(press));
    expect(await h.observe<string[]>()).toEqual(["message"]);
  } finally {
    restore();
    await h.close();
  }
}, 90_000);

test.skipIf(process.platform === "darwin")("a key press that waits for a popup's frame when its act fails isn't sent later", async () => {
  const late = Promise.withResolvers<void>();
  const logs: string[][] = [];
  let restore = () => {};
  const h = harness(browser<void, null, string[]>({
    files,
    observe,
    act: async (page) => {
      await openPopup(page);
      await popupOf(page).evaluate("document.getElementById('plain').focus()");
      const asked = Promise.withResolvers<void>();
      restore = await intercept(page, async (method, send) => {
        if (method === "HeadlessExperimental.beginFrame") {
          asked.resolve();
          await late.promise;
        }
        return send();
      });
      await Promise.all([popupOf(page).keyboard.press("Enter"), asked.promise.then(() => { throw new Error("act failed"); })]);
    },
    stop: async (page) => {
      logs.push(await observe(page));
      late.resolve();
      await Bun.sleep(100);
      logs.push(await observe(page));
    },
  }));
  await h.open();
  try {
    expect((await h.act(null)).ok).toBe(false);
    await h.close();
    expect(logs).toEqual([[], []]);
  } finally {
    restore();
  }
}, 60_000);

test.skipIf(process.platform === "darwin")("an act that fails while a frame is unanswered doesn't stop the next trial", async () => {
  const h = harness(host);
  await h.open();
  let restore = () => {};
  try {
    let frames = 0;
    let held = false;
    const r = await h.act(async (page: Page) => {
      restore = await intercept(page, (method, send) => {
        if (method !== "HeadlessExperimental.beginFrame") return send();
        frames += 1;
        return held ? new Promise(() => {}) : send();
      });
      await openPopup(page);
      // The act draws frames every 100 ms. Between two of them, hold the one that the key press asks for.
      for (let before = -1; before !== frames; await Bun.sleep(20)) before = frames;
      held = true;
      frames = 0;
      void popupOf(page).keyboard.press("Enter").catch(() => {});
      while (frames === 0) await Bun.sleep(1);
      throw new Error("act failed");
    });
    expect(r.ok).toBe(false);
    held = false;
    await h.close();
    await h.open();
    ok(await h.act((page: Page) => page.click("#post")));
    expect(await h.observe<string[]>()).toEqual(["message"]);
  } finally {
    restore();
    await h.close();
  }
}, 60_000);

// On macOS the callback comes first in both acts.
test.skipIf(process.platform === "darwin")("a view transition's callback comes after a 0 ms timer in a fast and a slow act", async () => {
  const run = async (page: Page) => { await page.click("#timer"); await page.evaluate("document.getElementById('transition').click()"); };
  expect(await fastAndSlow(run)).toEqual(Array(2).fill(["timer", "transition"]));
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

test.skipIf(process.platform === "darwin")("a popup that closes while its frame waits for another gets no more commands", async () => {
  const h = harness(host);
  await h.open();
  let restore = () => {};
  try {
    const asked = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const drew = new Set<Session>();
    ok(await h.act(openPopup));
    ok(await h.act(async (page: Page) => {
      await popupOf(page).reload();
      const proto = Object.getPrototypeOf(await page.context().newCDPSession(page)) as Session;
      const { send } = proto;
      restore = () => { proto.send = send; };
      proto.send = async function (this: Session, method, params) {
        if (method === "HeadlessExperimental.beginFrame") {
          drew.add(this);
          asked.resolve();
          await release.promise;
        }
        return send.call(this, method, params);
      };
      await asked.promise;
      void popupOf(page).keyboard.press("Enter").catch(() => {});
      await popupOf(page).close();
      release.resolve();
    }));
    expect(drew.size).toBe(1);
  } finally {
    restore();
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

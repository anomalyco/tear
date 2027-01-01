import { afterAll, describe, expect, test } from "bun:test";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { EPOCH, MS, harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const TIMERS = `<!doctype html><body><script>
const sink = window.opener || window.parent;
if (sink === window) window.log = [];
const say = (label) => sink.log.push(label + "@" + (Date.now() - 1767225600000));
const timeout = (label, ms) => { setTimeout(() => say(label), ms); };
const asyncTimeout = (label, ms) => {
  setTimeout(async () => {
    for (let i = 0; i < 100; i++) await null;
    say(label);
  }, ms);
};
const interval = (label, ms) => { const id = setInterval(() => { clearInterval(id); say(label); }, ms); };
const task = (label, ms) => { void scheduler.postTask(() => say(label), { delay: ms }); };
</script>`;

const RELOAD = "reload the page";
const OPEN_NAVIGATION_FIXTURE = "open navigation fixture";
const NAVIGATION = `<script>
window.log = JSON.parse(sessionStorage.getItem("timerLog") || "[]");
log.push(location.pathname);
sessionStorage.setItem("timerLog", JSON.stringify(log));
</script>`;

const host = browser<void, string, string[]>({
  files: {
    "index.html": TIMERS,
    "child.html": TIMERS,
    "before.html": TIMERS + NAVIGATION,
    "after.html": TIMERS + NAVIGATION,
    "response.txt": "ok",
    "w.js": "onmessage = ({ data: [label, ms] }) => { setTimeout(() => postMessage(label), ms); };",
  },
  start: async (page) => {
    await page.route("**/no-content", (route) => route.fulfill({ status: 204 }));
    await page.route("**/zip", (route) => route.fulfill({ status: 200, contentType: "application/zip", body: "PK" }));
    await page.route("**/never*", () => {});
    await page.route("**/slow-zip*", async (route) => {
      await Bun.sleep(Number(new URL(route.request().url()).search.slice(1) || 80));
      await route.fulfill({ status: 200, contentType: "application/zip", body: "PK" });
    });
  },
  act: async (page, code) => {
    if (code === RELOAD) await page.reload();
    else if (code === OPEN_NAVIGATION_FIXTURE) await page.goto(new URL("/before.html", page.url()).href);
    else await page.evaluate((c) => (0, eval)(c) as unknown, code);
  },
  observe: (page) => page.evaluate(() => (globalThis as unknown as { log: string[] }).log),
});

async function fire(older: string, newer: string, acts: number, setup: readonly string[] = []) {
  const h = harness(host);
  await h.open();
  try {
    for (const code of setup) ok(await h.act(code));
    ok(await h.act(older));
    await h.timers(EPOCH + 9n * MS);
    // Each act pulses Chromium without advancing tear's clock. The older timers
    // can reach their native deadline and be held before the newer ones do.
    for (let i = 0; i < acts; i++) ok(await h.act("0"));
    ok(await h.act(newer));
    const r = await h.timers(EPOCH + 20n * MS);
    return { log: await h.observe<string[]>(), nextTimerNs: r.nextTimerNs };
  } finally {
    await h.close();
  }
}

const FRAME = `new Promise((resolve) => {
  const frame = document.createElement("iframe");
  frame.src = "/child.html";
  frame.onload = () => { window.frame = frame.contentWindow; resolve(); };
  document.body.append(frame);
})`;

async function expectPairs(pairs: readonly (readonly [older: string, newer: string])[], acts: number, setup?: readonly string[]) {
  // Give each pair its own deadline so the test checks the tie without depending on
  // how Chromium orders different timer APIs at the same deadline.
  const older = pairs.map(([timer], i) => `${timer}("older ${i}", ${10 + i});`).join(" ");
  const newer = pairs.map(([, timer], i) => `${timer}("newer ${i}", ${1 + i});`).join(" ");
  expect(await fire(older, newer, acts, setup)).toEqual({
    log: pairs.flatMap((_, i) => [`older ${i}@${10 + i}`, `newer ${i}@${10 + i}`]),
    nextTimerNs: null,
  });
}

describe("timers due in the same millisecond", () => {
  for (const acts of [2, 40]) {
    test(`timeouts, intervals and delayed tasks keep their order ${acts} acts apart`, async () => {
      await expectPairs([
        ["timeout", "timeout"],
        ["timeout", "interval"],
        ["interval", "timeout"],
        ["interval", "interval"],
        ["timeout", "task"],
        ["task", "timeout"],
        ["task", "task"],
      ], acts);
    }, 60_000);

    test(`a timer's microtasks run before the next timer ${acts} acts apart`, async () => {
      await expectPairs([["asyncTimeout", "timeout"]], acts);
    }, 60_000);
  }

  test("page, frame and worker timers keep their order 40 acts apart", async () => {
    await expectPairs([
      ["timeout", "inFrame"],
      ["inFrame", "timeout"],
      ["inOther", "inFrame"],
      ["timeout", "inWorker"],
      ["inWorker", "timeout"],
    ], 40, [
      `Promise.all(["inFrame", "inOther"].map((name) => new Promise((resolve) => {
        const frame = document.createElement("iframe");
        frame.src = "/child.html";
        frame.onload = () => { window[name] = frame.contentWindow.eval("timeout"); resolve(); };
        document.body.append(frame);
      })))`,
      `const worker = new Worker("/w.js");
      worker.onmessage = (e) => say(e.data);
      window.inWorker = (label, ms) => worker.postMessage([label, ms]);`,
    ]);
  }, 150_000);

  test("popup and opener timers keep their order 40 acts apart", async () => {
    await expectPairs([["inPopup", "timeout"], ["timeout", "inPopup"]], 40, [
      `new Promise((resolve) => {
        const popup = window.open("/child.html");
        popup.addEventListener("load", () => { window.inPopup = popup.eval("timeout"); resolve(); }, { once: true });
      })`,
    ]);
  }, 150_000);

  test("timers of a popup and its worker stay ahead of their reloaded opener's newer ones", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(`window.open("/child.html").addEventListener("load", (e) => e.currentTarget.eval(\`
        timeout("older popup", 10);
        const worker = new Worker("/w.js");
        worker.onmessage = (e) => say(e.data);
        worker.postMessage(["older worker", 11]);
      \`), { once: true })`));
      await h.timers(EPOCH + 9n * MS);
      ok(await h.act(RELOAD));
      ok(await h.act(`timeout("newer 0", 1); timeout("newer 1", 2);`));
      const r = await h.timers(EPOCH + 20n * MS);
      expect({ log: await h.observe<string[]>(), nextTimerNs: r.nextTimerNs }).toEqual({
        log: ["older popup@10", "newer 0@10", "older worker@11", "newer 1@11"],
        nextTimerNs: null,
      });
    } finally {
      await h.close();
    }
  }, 60_000);

  test("older timers can clear and abort newer timers due at the same time", async () => {
    const result = await fire(`
      window.controller = new AbortController();
      setTimeout(async () => { await null; clearTimeout(window.timeoutId); say("cleared timeout"); }, 10);
      setTimeout(() => { clearInterval(window.intervalId); say("cleared interval"); }, 11);
      setTimeout(() => { window.controller.abort(); say("aborted task"); }, 12);
    `, `
      window.timeoutId = setTimeout(() => say("stray timeout"), 1);
      window.intervalId = setInterval(() => say("stray interval"), 2);
      void scheduler.postTask(() => say("stray task"), { delay: 3, signal: window.controller.signal }).catch((e) => say(e.name));
    `, 40);
    expect(result).toEqual({
      log: ["cleared timeout@10", "cleared interval@11", "aborted task@12", "AbortError@12"],
      nextTimerNs: null,
    });
  }, 60_000);

  for (const [navigate, destination] of [
    ['location.href = "/after.html"', "/after.html"],
    ["location.reload()", "/before.html"],
  ] as const) {
    test(`${navigate} leaves later held callbacks in the old document`, async () => {
      for (const count of [50, 200, 200]) {
        const result = await fire(`
          const record = (entry) => {
            const entries = JSON.parse(sessionStorage.getItem("timerLog"));
            entries.push(entry);
            sessionStorage.setItem("timerLog", JSON.stringify(entries));
          };
          setTimeout(async () => {
            record("first");
            for (let i = 0; i < 100; i++) await null;
            ${navigate};
          }, 10);
          for (let i = 1; i < ${count}; i++) setTimeout(() => record("stray " + i), 10);
        `, "0", 40, [OPEN_NAVIGATION_FIXTURE]);
        expect(result).toEqual({ log: ["/before.html", "first", destination], nextTimerNs: null });
      }
    }, 60_000);
  }

  test("held callbacks resume when a navigation does not replace the document", async () => {
    const result = await fire(`
      setTimeout(() => { say("first"); location.href = "/no-content"; }, 10);
      timeout("second", 10);
      timeout("third", 10);
    `, "0", 40);
    expect(result).toEqual({ log: ["first@10", "second@10", "third@10"], nextTimerNs: null });
  }, 60_000);

  for (const [where, setup] of [
    ["the page", null],
    ["a same-origin frame", FRAME],
  ] as const) {
    for (const [navigate, action] of [
      ["mailto: link click", `const a = document.createElement("a"); a.href = "mailto:a@b.c"; a.click();`],
      ['location.href = "tel:"', `location.href = "tel:+15555550100";`],
      ['window.open("mailto:", "_self")', `window.open("mailto:a@b.c", "_self");`],
      ['location.href = "data:application/zip,x"', `location.href = "data:application/zip,x";`],
      ['location.href = "/zip"', `location.href = "/zip";`],
    ] as const) {
      test(`${navigate} in ${where} keeps a setInterval ticking`, async () => {
        const h = harness(host);
        await h.open();
        try {
          if (setup !== null) ok(await h.act(setup));
          const inContext = (code: string) => (setup === null ? code : `frame.eval(${JSON.stringify(code)})`);
          ok(await h.act(inContext(`setInterval(() => say("tick"), 10);`)));
          ok(await h.act(inContext(action)));
          const r = await h.timers(EPOCH + 35n * MS);
          expect({ log: await h.observe<string[]>(), nextTimerNs: r.nextTimerNs }).toEqual({
            log: ["tick@10", "tick@20", "tick@30"],
            nextTimerNs: EPOCH + 40n * MS,
          });
        } finally {
          await h.close();
        }
      }, 60_000);
    }
  }

  for (const url of ["data:application/zip,x", "/zip"]) {
    test(`a frame waits for timers held by a navigation to ${url}`, async () => {
      for (let run = 0; run < 15; run++) {
        const { log } = await fire(`
          requestAnimationFrame(() => log.push("frame"));
          setTimeout(() => { log.push("navigate"); location.href = "${url}"; }, 16);
          setTimeout(() => log.push("timer"), 16);
        `, "0", 0);
        expect(log).toEqual(["navigate", "timer", "frame"]);
      }
    }, 60_000);
  }

  for (const [name, runs, setup] of [
    ["a later timer waits for a frame's slow download to start", 15, []],
    ["a stuck navigation in another frame doesn't use up that wait", 4, [FRAME, `void (frame.location.href = "/never")`]],
  ] as const) test(name, async () => {
    for (let run = 0; run < runs; run++) {
      const { log } = await fire(`frame.eval(\`
        const channel = new MessageChannel();
        channel.port1.onmessage = () => parent.log.push("message");
        setTimeout(() => { location.href = "/slow-zip"; }, 16);
        setTimeout(() => { parent.log.push("first"); channel.port2.postMessage(0); }, 17);
        setTimeout(() => parent.log.push("second"), 17);
      \`)`, "0", 0, [...setup, FRAME]);
      expect(log).toEqual(["first", "message", "second"]);
    }
  }, 60_000);

  test("releasing a single timer reports the navigation it starts", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(`setTimeout(() => { log.push("navigate"); location.href = "/zip"; }, 1);`));
      for (let i = 0; i < 40; i++) ok(await h.act("0")); // Until Chromium fires the timer and tear holds it.
      ok(await h.act(`Promise.resolve(__tear.flushHeld(Date.now() + 1)).then((more) => log.push(JSON.stringify(more)))`));
      expect(await h.observe<string[]>()).toEqual(["navigate", expect.stringContaining('"holding":null')]);
    } finally {
      await h.close();
    }
  }, 60_000);

  test("each navigation gets its own wait after another one got stuck", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(`${FRAME}.then(() => { window.stuck = frame; frame.location.href = "/never"; })`));
      ok(await h.act(FRAME));
      await h.timers(EPOCH + 1n * MS);
      await Bun.sleep(5_100); // Longer than any wait.
      ok(await h.act(`frame.eval(\`
        setTimeout(() => { parent.log.push("navigate"); location.href = "/slow-zip"; }, 5);
        setTimeout(() => parent.log.push("timer"), 5);
      \`); requestAnimationFrame(() => log.push("frame"));`));
      await h.timers(EPOCH + 31n * MS);
      // A navigation that replaces the stuck one.
      ok(await h.act(`stuck.eval(\`
        const channel = new MessageChannel();
        channel.port1.onmessage = () => parent.log.push("message");
        location.href = "/slow-zip";
        setTimeout(() => { parent.log.push("first"); channel.port2.postMessage(0); }, 5);
        setTimeout(() => parent.log.push("second"), 5);
      \`)`));
      await h.timers(EPOCH + 61n * MS);
      expect(await h.observe<string[]>()).toEqual(["navigate", "timer", "frame", "first", "message", "second"]);
    } finally {
      await h.close();
    }
  }, 60_000);

  test("replacing a stuck navigation again and again doesn't add up its waits", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(FRAME));
      ok(await h.act(`
        for (let i = 0; i < 8; i++) setTimeout(() => {
          say("timer " + i);
          frame.location.href = "/never?" + i;
        }, 5 + i * 5);
      `));
      const start = performance.now();
      await h.timers(EPOCH + 45n * MS);
      // Eight full waits take 16 s. The waits stop at 9.5 s, and the rest is room for a busy machine.
      expect(performance.now() - start).toBeLessThan(13_000);
      expect(await h.observe<string[]>()).toEqual(Array.from({ length: 8 }, (_, i) => `timer ${i}@${5 + i * 5}`));
    } finally {
      await h.close();
    }
  }, 60_000);

  // A download answered after `ms`, then two timers due together. The first one's message runs before
  // the second only if the download was waited for.
  const download = (ms: number, at: number) => `frame.eval(\`{
    const channel = new MessageChannel();
    channel.port1.onmessage = () => parent.log.push("message");
    setTimeout(() => { location.href = "/slow-zip?${ms}"; }, ${at});
    setTimeout(() => { parent.log.push("first"); channel.port2.postMessage(0); }, ${at + 1});
    setTimeout(() => parent.log.push("second"), ${at + 1});
  }\`); 0`;

  for (const [stuck, ms] of [[2, 1_500], [3, 1_500]] as const) {
    test(`${stuck} stuck navigations don't cut short a download that takes ${ms} ms`, async () => {
      const h = harness(host);
      await h.open();
      try {
        ok(await h.act(`${FRAME}.then(() => { window.stuck = frame; })`));
        ok(await h.act(FRAME));
        ok(await h.act(`for (let i = 1; i <= ${stuck}; i++) setTimeout(() => { stuck.location.href = "/never?" + i; }, i * 2);`));
        ok(await h.act(download(ms, 16)));
        await h.timers(EPOCH + 30n * MS);
        expect(await h.observe<string[]>()).toEqual(["first", "message", "second"]);
      } finally {
        await h.close();
      }
    }, 60_000);
  }

  const shortTimeout = process.env["TEAR_CALL_TIMEOUT_MS"] === "3000";
  test.skipIf(shortTimeout)("an earlier advance's stuck navigation doesn't limit the waits under a short call timeout", async () => {
    // The host reads the timeout when it loads, so the test below runs in a process of its own.
    const child = Bun.spawn([process.execPath, "test", import.meta.path, "-t", "stuck in an earlier advance"], {
      env: { ...process.env, TEAR_CALL_TIMEOUT_MS: "3000" }, stdout: "ignore", stderr: "pipe",
    });
    const output = await new Response(child.stderr).text();
    expect(output).toContain(" 1 pass");
    expect(await child.exited).toBe(0);
  }, 60_000);

  test.skipIf(!shortTimeout)("stuck in an earlier advance", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(`${FRAME}.then(() => { window.stuck = frame; })`));
      ok(await h.act(FRAME));
      ok(await h.act(`setTimeout(() => { stuck.location.href = "/never"; }, 2);`));
      await h.timers(EPOCH + 10n * MS);
      // Together these take longer than an advance with a stuck navigation may wait.
      for (const at of [5, 15, 25]) ok(await h.act(download(1_200, at)));
      await h.timers(EPOCH + 50n * MS);
      expect(await h.observe<string[]>()).toEqual(Array(3).fill(["first", "message", "second"]).flat());
    } finally {
      await h.close();
    }
  }, 60_000);

  test("frames stuck at the same time share one wait", async () => {
    const h = harness(host);
    await h.open();
    try {
      for (let i = 0; i < 5; i++) ok(await h.act(`${FRAME}.then(() => { (window.stuck ??= []).push(frame); })`));
      ok(await h.act(FRAME));
      ok(await h.act(`setTimeout(() => { for (const f of stuck) f.location.href = "/never"; }, 2);`));
      ok(await h.act(download(1_500, 16)));
      await h.timers(EPOCH + 30n * MS);
      expect(await h.observe<string[]>()).toEqual(["first", "message", "second"]);
    } finally {
      await h.close();
    }
  }, 60_000);

  test("slow downloads that are answered don't shorten each other's wait", async () => {
    const h = harness(host);
    await h.open();
    try {
      ok(await h.act(FRAME));
      for (const at of [5, 15, 25]) ok(await h.act(download(1_500, at)));
      await h.timers(EPOCH + 40n * MS);
      expect(await h.observe<string[]>()).toEqual(Array(3).fill(["first", "message", "second"]).flat());
    } finally {
      await h.close();
    }
  }, 60_000);

  test("a navigation that never ends fails the turn when it holds a due timer", async () => {
    const error = await fire(`frame.eval('setTimeout(() => { location.href = "/never"; }, 10); setTimeout(() => {}, 10);')`, "0", 0, [FRAME])
      .then(() => null, String);
    expect(error).toContain("a timer in http://web.tear.localhost/child.html is due, but a navigation");
  }, 60_000);

  test("four frames that navigate at once load without using up the wait", async () => {
    const h = harness(host);
    await h.open();
    try {
      for (let i = 0; i < 4; i++) ok(await h.act(`${FRAME}.then(() => frame.eval('setTimeout(() => { location.href = "/child.html?2"; }, 16); setTimeout(() => {}, 16);'))`));
      const start = performance.now();
      await h.timers(EPOCH + 20n * MS);
      expect(performance.now() - start).toBeLessThan(2_000);
      ok(await h.act(`for (const f of document.querySelectorAll("iframe")) log.push(f.contentWindow.location.search)`));
      expect(await h.observe<string[]>()).toEqual(["?2", "?2", "?2", "?2"]);
    } finally {
      await h.close();
    }
  }, 60_000);

  test("a native fetch started by a held callback completes after the batch", async () => {
    const expected = Array.from({ length: 200 }, (_, i) => `timer ${i}`);
    for (let run = 0; run < 3; run++) {
      const result = await fire(`
        setTimeout(() => {
          log.push("timer 0");
          void fetch("/response.txt").then((r) => r.text()).then((text) => log.push(text));
        }, 10);
        for (let i = 1; i < 200; i++) setTimeout(() => log.push("timer " + i), 10);
      `, "0", 40);
      expect(result).toEqual({ log: [...expected, "ok"], nextTimerNs: null });
    }
  }, 60_000);

  const sandboxedFrame = (body: string) => `new Promise((resolve) => {
    addEventListener("message", (event) => log.push(event.data));
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts");
    frame.srcdoc = ${JSON.stringify(`<body><script>${body}</script>`).replace(/<\//g, "<\\/")};
    frame.onload = resolve;
    document.body.append(frame);
  })`;

  for (const [name, before] of [
    ["", ""],
    [" that removes other nodes than the body and root", 'document.body.append("text"); document.body.lastChild.remove(); document.head.remove();'],
  ] as const) {
    test(`a fetch started by a sandboxed frame's held callback${name} completes after the batch`, async () => {
      const expected = Array.from({ length: 200 }, (_, i) => `timer ${i}`);
      for (let run = 0; run < 3; run++) {
        const result = await fire(sandboxedFrame(`
          setTimeout(() => {
            ${before}
            parent.postMessage("timer 0", "*");
            void fetch("/response.txt").then((r) => r.text()).then((text) => parent.postMessage(text, "*"));
          }, 10);
          for (let i = 1; i < 200; i++) setTimeout(() => parent.postMessage("timer " + i, "*"), 10);
        `), "0", 40);
        expect(result).toEqual({ log: [...expected, "ok"], nextTimerNs: null });
      }
    }, 60_000);
  }

  for (const [name, setup, before, after] of [
    ["a navigation", "", "", ""],
    ["document.open() and a navigation", "", 'document.open(); document.write("<body>"); document.close();', ""],
    ["a navigation without a body", "", "document.body.remove();", 'document.documentElement.append(document.createElement("body"));'],
    ["a navigation while the body is out of the document", "", "const body = document.body; body.remove();", "document.documentElement.append(body);"],
    ["a navigation while the root is out of the document", "", "const root = document.documentElement; root.remove();", "document.append(root);"],
    ["document.open() and a navigation with the same body back", "", 'const { body } = document; document.open(); document.write("<body>"); document.body = body;', ""],
    [
      "a body removal under overridden prototypes",
      `const origIter = Array.prototype[Symbol.iterator];
      Array.prototype[Symbol.iterator] = function () {
        if (this[0] instanceof MutationRecord) throw new Error("override iter");
        return origIter.call(this);
      };
      Object.prototype[0] = Object.prototype[1] = {};
      Object.prototype.subtree = true;
      Object.defineProperty(MutationRecord.prototype, "removedNodes", { get() { return []; } });
      Object.defineProperty(NodeList.prototype, "length", { get() { return 0; } });
      if (typeof Navigation === "function") Object.defineProperty(Navigation.prototype, "currentEntry", { get() { return {}; } });
      const savedBody = document.body, savedRoot = document.documentElement;
      Object.defineProperty(Document.prototype, "body", { configurable: true, get() { return null; } });
      Object.defineProperty(Document.prototype, "documentElement", { configurable: true, get() { return null; } });
      window.dispatchEvent(new Event("DOMContentLoaded"));
      document.addEventListener("DOMContentLoaded", (e) => e.stopPropagation());`,
      "savedBody.remove();",
      "savedRoot.append(savedBody);",
    ],
    [
      "a body removal with Function.prototype.call overridden",
      "",
      'const body = document.body; Function.prototype.call = () => { throw new Error("override call"); }; body.remove();',
      "document.documentElement.append(body);",
    ],
  ] as const) {
    test(`${name} in a sandboxed frame's held callback ends the batch`, async () => {
      const { log } = await fire(sandboxedFrame(`
        ${setup}
        setTimeout(() => { parent.postMessage("first", "*"); ${before} location.href = "/child.html"; ${after} }, 10);
        for (let i = 1; i < 200; i++) setTimeout(() => parent.postMessage("stray", "*"), 10);
      `), "0", 40);
      expect(log[0]).toBe("first");
      // Until the new document loads, the old one still releases one timer per evaluation.
      expect(log.length).toBeLessThan(50);
    }, 60_000);
  }

  test("a sandboxed frame's held callbacks still run when a navigation does not replace the document", async () => {
    const result = await fire(sandboxedFrame(`
      const say = (label) => parent.postMessage(label + "@" + (Date.now() - 1767225600000), "*");
      setTimeout(() => { say("first"); location.href = "/no-content"; }, 10);
      setTimeout(() => say("second"), 10);
      setTimeout(() => say("third"), 10);
    `), "0", 40);
    expect(result).toEqual({ log: ["first@10", "second@10", "third@10"], nextTimerNs: null });
  }, 60_000);
});

/**
 * AsyncSearchCombobox, tested on its own against a stand-in search API: every
 * `GET /api/search?q=...` is answered in any order, so an older answer can land after a newer
 * one. Choices read the page and the open calls; the test's state remembers which search went out
 * last and whose answer the page should show, which is what the planted stale-response ignores.
 */
import {
  assert,
  choice,
  expect,
  reply,
  test,
  type Choice,
  type OpenCall,
  type ReplyPart,
  type World,
  type CheckWorld,
} from "@anomaly/tear/mbt";
import { browser, type MountContext } from "@anomaly/tear-browser";
import { createRoot } from "react-dom/client";
import { AsyncSearchCombobox } from "@/components/AsyncSearchCombobox";
import "@/styles.css";

type UiAction = { kind: "type"; ch: string } | { kind: "key"; key: "ArrowDown" | "ArrowUp" | "Enter" };
type Act =
  | { ui: UiAction }
  | { search: { call: string; part: ReplyPart } }
  | { env: { kind: "advance"; by: { ms: number } } };
interface Snap {
  value: string;
  items: string[];
  shownFor: string;
  active: number;
  chosen: string;
}

interface Ref {
  /** Search calls in the order they went out, with the query each asked for. */
  sent: { id: string; q: string }[];
  /** The query whose results the page should show, once its answer arrives. */
  shown: string | null;
}

/** What the stand-in API answers for `q`. */
const results = (q: string): string[] => Array.from({ length: q.length + 1 }, (_, i) => `${q} note ${i + 1}`);

const snapOf = (w: World<Ref>): Snap => w.snapshots["ui"] as Snap;

/** The query a search call asked for. */
function queryOf(call: OpenCall): string {
  return new URL(call.path, "http://search.tear.test").searchParams.get("q") ?? "";
}

/** Adds the search calls the page has opened to the state, in arrival order. */
function trackCalls(w: World<Ref>): void {
  for (const call of w.calls) {
    if (call.service !== "search" || w.state.sent.some((c) => c.id === call.id)) continue;
    w.state.sent.push({ id: call.id, q: queryOf(call) });
  }
}

export default test({
  id: "async-search-combobox",
  description: "a debounced search whose out-of-order answers never replace a newer one",
  bug: "stale-response",
  maxSteps: 10,
  hosts: {
    ui: browser<void, UiAction, Snap>({
      build: "vite",
      viewport: { width: 480, height: 320 },
      act: async (page, a) => {
        if (a.kind === "type") await page.fill("#search", (await page.inputValue("#search")) + a.ch);
        else await page.press("#search", a.key);
      },
      observe: (page) =>
        page.evaluate(() => {
          const list = document.getElementById("suggestions");
          const items = Array.from(list?.querySelectorAll("li") ?? []);
          return {
            value: (document.getElementById("search") as HTMLInputElement).value,
            items: items.map((li) => li.textContent ?? ""),
            shownFor: list?.dataset["query"] ?? "",
            active: items.findIndex((li) => li.getAttribute("aria-selected") === "true"),
            chosen: document.getElementById("chosen")!.textContent ?? "",
          };
        }),
    }),
  },
  services: ["search"],
  state: (): Ref => ({ sent: [], shown: null }),
  choices(w: World<Ref>): Choice<Act>[] {
    const s = snapOf(w);
    const last = w.state.sent.at(-1)?.q ?? null;
    // A call the switch already has for this value means the debounce fired: no advance needed,
    // even before the next act has remembered the call in the state.
    const inFlight = w.calls.some((c) => c.service === "search" && queryOf(c) === s.value);
    const out: Choice<Act>[] = [];
    if (s.value.length < 3) {
      for (const ch of ["a", "b"]) out.push(choice<Act>({ ui: { kind: "type", ch } }));
    }
    if (s.value !== "" && !inFlight && last !== s.value) {
      out.push(choice<Act>({ env: { kind: "advance", by: { ms: 250 } } }, 3));
    }
    for (const call of w.calls.filter((c) => c.service === "search")) {
      out.push(choice<Act>({ search: { call: call.id, part: reply.json(200, { results: results(queryOf(call)) }) } }, 2));
    }
    if (s.items.length > 0) {
      for (const key of ["ArrowDown", "ArrowUp", "Enter"] as const) out.push(choice<Act>({ ui: { kind: "key", key } }));
    }
    return out;
  },
  act(w: World<Ref>, action: Act) {
    trackCalls(w);
    if ("ui" in action) {
      w.hosts.ui.send(action.ui);
    } else if ("search" in action) {
      // The newest search's answer is the one the page should show; an older answer changes nothing.
      const last = w.state.sent.at(-1);
      if (last !== undefined && action.search.call === last.id) w.state.shown = last.q;
      w.services.search.reply(action.search.call, action.search.part);
    } else {
      w.env.advance(action.env.by.ms);
    }
  },
  reply(w: World<Ref>) {
    // A UI action's own requests reach the switch by quiet: remember them before the next choices.
    trackCalls(w);
  },
  check(w: CheckWorld<Ref>) {
    const s = snapOf(w);
    expect(s.shownFor, "shown-for").toEqual(w.state.shown ?? "");
    expect(s.items, "suggestions").toEqual(w.state.shown === null ? [] : results(w.state.shown));
    assert(s.active === -1 || (s.active >= 0 && s.active < s.items.length), "active-in-items", "the active suggestion is out of range");
  },
});

/** Runs in the page: the component, talking to the stand-in search API. */
export function mount(root: HTMLElement, ctx: MountContext) {
  createRoot(root).render(<AsyncSearchCombobox apiBase={ctx.urls["search"] ?? ""} bug={ctx.bug} />);
}

/**
 * MultiStepModal, tested on its own: two steps with validation, Tab kept inside the dialog,
 * Escape, and an optimistic submit to a stand-in `/api/submit` whose answer may arrive after the
 * user cancelled. Choices read the page's own step, focus and list; the test's state is the notes
 * the page should show, which is what the planted cancel-race breaks.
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
  type Sent,
  type World,
  type CheckWorld,
} from "@anomaly/tear/mbt";
import { browser, type MountContext } from "@anomaly/tear-browser";
import { createRoot } from "react-dom/client";
import { MultiStepModal } from "@/components/MultiStepModal";
import "@/styles.css";

type UiAction =
  | { kind: "open" }
  | { kind: "title"; text: string }
  | { kind: "owner"; text: string }
  | { kind: "click"; id: "next" | "submit" | "cancel" }
  | { kind: "key"; key: "Tab" | "Escape" };
type Action = { ui: UiAction } | { api: { call: string; part: ReplyPart } };
type Phase = "closed" | "step1" | "step2" | "submitting";
interface Snap {
  step: Phase;
  error: string;
  items: string[];
  focus: string;
}

interface Note {
  /** The row the page shows: `title · owner`. */
  text: string;
  pending: boolean;
  /** The submit call that carries this note, once the page has made it. */
  call?: string;
}

interface Ref {
  /** The notes the page should show, pending ones included. */
  items: Note[];
  /** Every submit call seen, by id. */
  seen: string[];
  /** Cancelled notes whose call hadn't reached the switch yet, by row text. */
  cancelled: Record<string, number>;
}

const LABEL = "(pending) ";

const snapOf = (w: World<Ref>): Snap => w.snapshots["ui"] as Snap;

/** The submit calls the page has open. */
const submitCalls = (calls: readonly OpenCall[]): OpenCall[] =>
  calls.filter((c) => c.service === "api" && c.path === "/api/submit");

/** The note a submit call carries, as the page renders it. */
function noteOf(call: OpenCall): string | null {
  const body = call.body as { title?: unknown; owner?: unknown } | null;
  if (typeof body !== "object" || body === null || typeof body.title !== "string" || typeof body.owner !== "string") return null;
  return `${body.title} · ${body.owner}`;
}

/**
 * Pairs the submit calls with the pending note each carries: a note gets the newest unclaimed
 * call asking for it. A call that only shows up after its note was cancelled is skipped, since
 * its answer no longer counts.
 */
function pairCalls(w: World<Ref>): void {
  const calls = submitCalls(w.calls);
  const skip = new Set<string>();
  for (const call of calls) {
    if (w.state.seen.includes(call.id)) continue;
    w.state.seen.push(call.id);
    const text = noteOf(call);
    if (text === null) continue;
    const cancelled = w.state.cancelled[text] ?? 0;
    if (cancelled > 0) {
      w.state.cancelled[text] = cancelled - 1;
      skip.add(call.id);
    }
  }
  const taken = new Set(w.state.items.flatMap((n) => (n.call === undefined ? [] : [n.call])));
  for (const note of w.state.items) {
    if (!note.pending || note.call !== undefined) continue;
    let call: OpenCall | undefined;
    for (const candidate of calls) {
      if (!taken.has(candidate.id) && !skip.has(candidate.id) && noteOf(candidate) === note.text) call = candidate;
    }
    if (call !== undefined) {
      note.call = call.id;
      taken.add(call.id);
    }
  }
}

export default test({
  id: "multi-step-modal",
  description: "a two-step optimistic submit may not add its note after the user cancelled",
  bug: "cancel-race",
  maxSteps: 12,
  hosts: {
    ui: browser<void, UiAction, Snap>({
      build: "vite",
      viewport: { width: 640, height: 420 },
      act: async (page, a) => {
        if (a.kind === "open") await page.click("#new-note");
        else if (a.kind === "title") await page.fill("#title", a.text);
        else if (a.kind === "owner") await page.fill("#owner", a.text);
        else if (a.kind === "click") await page.click(`#${a.id}`);
        else await page.keyboard.press(a.key);
      },
      observe: (page) =>
        page.evaluate(() => {
          const m = document.getElementById("modal");
          return {
            step: (m?.dataset["step"] ?? "closed") as Phase,
            error: document.getElementById("error")?.textContent ?? "",
            items: Array.from(document.querySelectorAll("#items li")).map(
              (li) => `${li.classList.contains("pending") ? "(pending) " : ""}${li.textContent}`,
            ),
            focus: document.activeElement?.id ?? "",
          };
        }),
    }),
  },
  services: ["api"],
  state: (): Ref => ({ items: [], seen: [], cancelled: {} }),
  choices(w: World<Ref>): Choice<Action>[] {
    const s = snapOf(w);
    const out: Choice<Action>[] = submitCalls(w.calls).map((call) =>
      choice<Action>({ api: { call: call.id, part: reply.json(200, { ok: true }) } }, 2),
    );
    const ui = (a: UiAction, weight = 1) => out.push(choice<Action>({ ui: a }, weight));
    if (s.step === "closed") ui({ kind: "open" }, 2);
    if (s.step === "step1") {
      ui({ kind: "title", text: "Plan" }, 4);
      ui({ kind: "click", id: "next" }, 2);
      if (s.focus !== "") {
        ui({ kind: "key", key: "Tab" });
        ui({ kind: "key", key: "Escape" });
      }
      ui({ kind: "click", id: "cancel" });
    }
    if (s.step === "step2" || s.step === "submitting") {
      if (s.focus !== "") {
        ui({ kind: "key", key: "Tab" });
        ui({ kind: "key", key: "Escape" });
      }
      ui({ kind: "click", id: "cancel" }, s.step === "submitting" ? 3 : 1);
    }
    if (s.step === "step2") {
      ui({ kind: "owner", text: "bo@notes.dev" }, 4);
      ui({ kind: "owner", text: "bo" });
      ui({ kind: "click", id: "submit" }, 2);
    }
    return out;
  },
  act(w: World<Ref>, action: Action) {
    pairCalls(w);
    if ("ui" in action) {
      w.hosts.ui.send(action.ui);
    } else {
      // The answer makes the page's pending note real; the late answer after a cancel finds none.
      const note = w.state.items.find((n) => n.pending && n.call === action.api.call);
      if (note !== undefined) note.pending = false;
      w.services.api.reply(action.api.call, action.api.part);
    }
    pairCalls(w);
  },
  reply(w: World<Ref>, sent: Sent) {
    // A UI action's reply comes after quiet, so the page's rows show what it did.
    pairCalls(w);
    const a = sent.action as UiAction;
    if (a.kind === "click" && a.id === "submit") {
      const pending = snapOf(w).items.find((row) => row.startsWith(LABEL));
      if (pending !== undefined) w.state.items.push({ text: pending.slice(LABEL.length), pending: true });
    } else if ((a.kind === "click" && a.id === "cancel") || (a.kind === "key" && a.key === "Escape")) {
      for (const note of w.state.items) {
        if (!note.pending) continue;
        if (note.call === undefined) w.state.cancelled[note.text] = (w.state.cancelled[note.text] ?? 0) + 1;
      }
      w.state.items = w.state.items.filter((note) => !note.pending);
    }
    pairCalls(w);
  },
  check(w: CheckWorld<Ref>) {
    const s = snapOf(w);
    expect(s.items, "items").toEqual(w.state.items.map((n) => `${n.pending ? LABEL : ""}${n.text}`));
    assert(s.step !== "closed" || !s.items.some((row) => row.startsWith(LABEL)), "no-pending-when-closed", "the closed dialog still shows a pending note");
    const focus = s.step === "step1" ? ["title", "cancel", "next"] : s.step === "step2" ? ["owner", "cancel", "submit"] : null;
    if (focus !== null) assert(focus.includes(s.focus), "focus-in-dialog", `focus is on "${s.focus}", outside the dialog`);
  },
});

/** Runs in the page. */
export function mount(root: HTMLElement, ctx: MountContext) {
  createRoot(root).render(<MultiStepModal apiBase={ctx.urls["api"] ?? ""} bug={ctx.bug} />);
}

/**
 * RichEditor, tested on its own: typing, undo/redo, the 300 ms debounced auto-save and the dirty
 * indicator. Choices read the page's own snapshot; the check holds the indicator to the text and
 * the last saved text, which is what the planted stale-dirty undo breaks.
 */
import { assert, choice, test, type Choice, type World } from "@anomaly/tear/mbt";
import { browser, type MountContext } from "@anomaly/tear-browser";
import { createRoot } from "react-dom/client";
import { RichEditor } from "@/components/RichEditor";
import "@/styles.css";

type Action = { kind: "type"; ch: string } | { kind: "undo" } | { kind: "redo" };
type Act = { ui: Action } | { env: { kind: "advance"; by: { ms: number } } };
interface Snap {
  text: string;
  dirty: boolean;
  saved: string;
  canUndo: boolean;
  canRedo: boolean;
}

const snapOf = (w: World): Snap => w.snapshots["ui"] as Snap;

export default test({
  id: "rich-editor",
  description: "typing, undo/redo and the debounced auto-save keep the dirty indicator honest",
  bug: "stale-dirty",
  maxSteps: 8,
  hosts: {
    ui: browser<void, Action, Snap>({
      viewport: { width: 640, height: 360 },
      act: async (page, a) => {
        if (a.kind === "type") {
          const cur = await page.inputValue("#editor");
          await page.fill("#editor", cur + a.ch);
        } else await page.click(`#${a.kind}`);
      },
      observe: (page) =>
        page.evaluate(() => {
          const st = document.getElementById("save-status")!;
          return {
            text: (document.getElementById("editor") as HTMLTextAreaElement).value,
            dirty: st.classList.contains("dirty"),
            saved: st.dataset["saved"] ?? "",
            canUndo: !(document.getElementById("undo") as HTMLButtonElement).disabled,
            canRedo: !(document.getElementById("redo") as HTMLButtonElement).disabled,
          };
        }),
    }),
  },
  choices(w: World): Choice<Act>[] {
    const s = snapOf(w);
    return [
      ...(s.text.length < 4
        ? [choice<Act>({ ui: { kind: "type", ch: "a" } }), choice<Act>({ ui: { kind: "type", ch: "b" } })]
        : []),
      ...(s.canUndo ? [choice<Act>({ ui: { kind: "undo" } }, 2)] : []),
      ...(s.canRedo ? [choice<Act>({ ui: { kind: "redo" } })] : []),
      ...(s.dirty ? [choice<Act>({ env: { kind: "advance", by: { ms: 400 } } }, 2)] : []),
    ];
  },
  check(w: World) {
    const s = snapOf(w);
    assert(
      s.dirty === (s.text !== s.saved),
      "dirty-tracks-text",
      `dirty is ${s.dirty} but text ${JSON.stringify(s.text)} and saved ${JSON.stringify(s.saved)} disagree`,
    );
  },
});

/** Runs in the page. */
export function mount(root: HTMLElement, ctx: MountContext) {
  createRoot(root).render(<RichEditor bug={ctx.bug} />);
}

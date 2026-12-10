import { useEffect, useRef, useState } from "react";

export interface RichEditorProps {
  initial?: string;
  /** Called with the text when the debounced auto-save fires. */
  onSave?: (text: string) => void;
  debounceMs?: number;
  bug?: string | null;
}

/** A note editor: undo/redo history, a debounced auto-save and a dirty indicator. */
export function RichEditor({ initial = "", onSave, debounceMs = 300, bug = null }: RichEditorProps) {
  const [history, setHistory] = useState<string[]>([initial]);
  const [index, setIndex] = useState(0);
  const [saved, setSaved] = useState(initial);
  const [dirty, setDirty] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const text = history[index]!;

  function scheduleSave(next: string) {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = setTimeout(() => {
      timer.current = null;
      setSaved(next);
      setDirty(false);
      onSave?.(next);
    }, debounceMs);
  }

  function edit(next: string) {
    const h = [...history.slice(0, index + 1), next];
    setHistory(h);
    setIndex(h.length - 1);
    setDirty(next !== saved);
    scheduleSave(next);
  }

  function move(to: number) {
    const next = history[to]!;
    setIndex(to);
    if (bug === "stale-dirty") return; // planted: history moves, but the save and the indicator don't follow
    setDirty(next !== saved);
    scheduleSave(next);
  }

  useEffect(() => () => {
    if (timer.current !== null) clearTimeout(timer.current);
  }, []);

  return (
    <div className="editor">
      <div className="toolbar">
        <button id="undo" disabled={index === 0} onClick={() => move(index - 1)}>Undo</button>
        <button id="redo" disabled={index === history.length - 1} onClick={() => move(index + 1)}>Redo</button>
        <span id="save-status" className={`status ${dirty ? "dirty" : "saved"}`} data-saved={saved}>{dirty ? "Unsaved" : "Saved"}</span>
      </div>
      <textarea id="editor" value={text} onChange={(e) => edit(e.target.value)} />
    </div>
  );
}

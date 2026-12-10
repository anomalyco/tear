import { useEffect, useRef, useState } from "react";

export interface MultiStepModalProps {
  apiBase?: string;
  bug?: string | null;
}

interface Item {
  title: string;
  owner: string;
  pending: boolean;
}

type Phase = { kind: "closed" } | { kind: "step1" } | { kind: "step2" } | { kind: "submitting"; req: number };

/** "New note" in two steps (title, then owner email), validated, submitted optimistically to /api/submit. */
export function MultiStepModal({ apiBase = "", bug = null }: MultiStepModalProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "closed" });
  const [title, setTitle] = useState("");
  const [owner, setOwner] = useState("");
  const [error, setError] = useState("");
  const [items, setItems] = useState<Item[]>([]);
  const req = useRef(0);
  const live = useRef<number | null>(null);
  const dialog = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (phase.kind === "step1" || phase.kind === "step2") dialog.current?.querySelector<HTMLElement>("input")?.focus();
  }, [phase.kind]);

  function close() {
    if (phase.kind === "submitting") {
      // Cancelled mid-flight: drop the optimistic row and ignore the answer.
      setItems((xs) => xs.filter((x) => !x.pending));
      if (bug !== "cancel-race") live.current = null;
    }
    setPhase({ kind: "closed" });
  }

  async function submit() {
    if (!/^[^@\s]+@[^@\s]+$/.test(owner)) {
      setError("Enter a valid email");
      return;
    }
    const id = ++req.current;
    live.current = id;
    const item = { title, owner, pending: true };
    setItems((xs) => [...xs, item]);
    setPhase({ kind: "submitting", req: id });
    const res = await fetch(`${apiBase}/api/submit`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ title, owner }),
    });
    const ok = res.ok && ((await res.json()) as { ok?: boolean }).ok === true;
    if (live.current !== id) return;
    live.current = null;
    if (ok) setItems((xs) => [...xs.filter((x) => !x.pending), { title, owner, pending: false }]);
    else setItems((xs) => xs.filter((x) => !x.pending));
    setPhase({ kind: "closed" });
  }

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    } else if (e.key === "Tab") {
      // Focus stays inside the dialog.
      const els = Array.from(dialog.current?.querySelectorAll<HTMLElement>("input,button:not(:disabled)") ?? []);
      if (els.length === 0) return;
      e.preventDefault();
      const at = els.indexOf(document.activeElement as HTMLElement);
      els[(at + (e.shiftKey ? els.length - 1 : 1)) % els.length]!.focus();
    }
  }

  function open() {
    setTitle("");
    setOwner("");
    setError("");
    setPhase({ kind: "step1" });
  }

  const busy = phase.kind === "submitting";
  return (
    <div>
      <button id="new-note" className="primary" onClick={open}>New note</button>
      <ul className="items" id="items">
        {items.map((it, i) => (
          <li key={i} className={it.pending ? "pending" : ""}>{it.title} · {it.owner}</li>
        ))}
      </ul>
      {phase.kind !== "closed" && (
        <div className="backdrop">
          <div className="modal" role="dialog" id="modal" data-step={phase.kind} ref={dialog} onKeyDown={onKey}>
            {phase.kind === "step1" ? (
              <>
                <h3>New note · 1/2</h3>
                <input id="title" placeholder="Title" value={title} onChange={(e) => { setTitle(e.target.value); setError(""); }} />
                <div className="error" id="error">{error}</div>
                <footer>
                  <button id="cancel" onClick={close}>Cancel</button>
                  <button id="next" className="primary" onClick={() => (title.trim() === "" ? setError("Title is required") : (setError(""), setPhase({ kind: "step2" })))}>Next</button>
                </footer>
              </>
            ) : (
              <>
                <h3>New note · 2/2</h3>
                <input id="owner" placeholder="owner@example.com" value={owner} disabled={busy} onChange={(e) => { setOwner(e.target.value); setError(""); }} />
                <div className="error" id="error">{error}</div>
                <footer>
                  <button id="cancel" onClick={close}>Cancel</button>
                  <button id="submit" className="primary" disabled={busy} onClick={submit}>{busy ? "Saving…" : "Create"}</button>
                </footer>
              </>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

import { useEffect, useRef, useState } from "react";

export interface AsyncSearchComboboxProps {
  /** The search API's base URL (`${apiBase}/api/search?q=...`). */
  apiBase?: string;
  debounceMs?: number;
  onSelect?: (value: string) => void;
  bug?: string | null;
}

/** A search box: debounced fetch of suggestions, ArrowUp/ArrowDown/Enter to choose one. */
export function AsyncSearchCombobox({ apiBase = "", debounceMs = 200, onSelect, bug = null }: AsyncSearchComboboxProps) {
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<string[]>([]);
  const [shownFor, setShownFor] = useState<string | null>(null);
  const [active, setActive] = useState(-1);
  const [chosen, setChosen] = useState<string | null>(null);
  const latest = useRef(0);

  useEffect(() => {
    if (query === "") {
      latest.current++;
      setItems([]);
      setShownFor(null);
      setActive(-1);
      return;
    }
    const t = setTimeout(async () => {
      const id = ++latest.current;
      const res = await fetch(`${apiBase}/api/search?q=${encodeURIComponent(query)}`);
      const body = (await res.json()) as { results: string[] };
      if (bug !== "stale-response" && id !== latest.current) return; // a newer search went out
      setItems(body.results);
      setShownFor(query);
      setActive(-1);
    }, debounceMs);
    return () => clearTimeout(t);
  }, [query]);

  function onKey(e: React.KeyboardEvent) {
    if (items.length === 0) return;
    if (e.key === "ArrowDown") setActive((a) => (a + 1) % items.length);
    else if (e.key === "ArrowUp") setActive((a) => (a <= 0 ? items.length - 1 : a - 1));
    else if (e.key === "Enter" && active >= 0) {
      setChosen(items[active]!);
      onSelect?.(items[active]!);
    } else return;
    e.preventDefault();
  }

  return (
    <div className="combo">
      <input id="search" role="combobox" aria-expanded={items.length > 0} placeholder="Search notes…" value={query} onChange={(e) => setQuery(e.target.value)} onKeyDown={onKey} />
      {items.length > 0 && (
        <ul id="suggestions" role="listbox" data-query={shownFor ?? ""}>
          {items.map((it, i) => (
            <li key={it} role="option" aria-selected={i === active} className={i === active ? "active" : ""}>{it}</li>
          ))}
        </ul>
      )}
      <div className="chosen" id="chosen">{chosen ?? ""}</div>
    </div>
  );
}

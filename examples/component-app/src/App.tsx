import { useState } from "react";
import { AsyncSearchCombobox } from "@/components/AsyncSearchCombobox";
import { MultiStepModal } from "@/components/MultiStepModal";
import { RichEditor } from "@/components/RichEditor";
import "@/styles.css";

export function App({ apiBase = "" }: { apiBase?: string }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [lastSave, setLastSave] = useState<string | null>(null);
  return (
    <div className="app">
      <aside className="card">
        <h2>Find</h2>
        <AsyncSearchCombobox apiBase={apiBase} onSelect={setPicked} />
        <h2 style={{ marginTop: 16 }}>Notes</h2>
        <MultiStepModal apiBase={apiBase} />
      </aside>
      <main className="card">
        <h2>{picked ?? "Untitled"}</h2>
        <RichEditor key={picked ?? ""} initial="" onSave={(t) => setLastSave(t)} />
        <p className="chosen">{lastSave === null ? "" : `auto-saved ${lastSave.length} chars`}</p>
      </main>
    </div>
  );
}

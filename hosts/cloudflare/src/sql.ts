/**
 * Multi-statement SQL splitting. SQLite's clock (`CURRENT_TIMESTAMP`, `datetime('now')`,
 * `unixepoch()`, DDL defaults) and randomness (`random()`, `randomblob(n)`) run natively in C
 * SQLite via Ring 1 (`libtear_det` + `sqlite3_tearsqlite_init`) and per-DO `TEAR_SHM` slot
 * swapping (`shm.ts`), with zero SQL string rewriting.
 */

export interface SqlEnv {
  /** Optional wrapper run around each SQL statement (e.g. to activate the node's `TEAR_SHM` slot). */
  readonly withSlot?: <T>(fn: () => T) => T;
}

interface Token {
  readonly kind: "word" | "string" | "quoted" | "comment" | "space" | "punct" | "number" | "param";
  readonly text: string;
}

/** Splits SQL into tokens, keeping every character (so joining them gives the input back). */
export function tokenize(sql: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const c = sql[i]!;
    const start = i;
    if (c === "'" || c === '"' || c === "`") {
      i++;
      while (i < n) {
        if (sql[i] === c) {
          if (sql[i + 1] === c) {
            i += 2;
            continue;
          }
          i++;
          break;
        }
        i++;
      }
      out.push({ kind: c === "'" ? "string" : "quoted", text: sql.slice(start, i) });
    } else if (c === "[") {
      while (i < n && sql[i] !== "]") i++;
      i = Math.min(n, i + 1);
      out.push({ kind: "quoted", text: sql.slice(start, i) });
    } else if (c === "-" && sql[i + 1] === "-") {
      while (i < n && sql[i] !== "\n") i++;
      out.push({ kind: "comment", text: sql.slice(start, i) });
    } else if (c === "/" && sql[i + 1] === "*") {
      const end = sql.indexOf("*/", i + 2);
      i = end === -1 ? n : end + 2;
      out.push({ kind: "comment", text: sql.slice(start, i) });
    } else if (/\s/.test(c)) {
      while (i < n && /\s/.test(sql[i]!)) i++;
      out.push({ kind: "space", text: sql.slice(start, i) });
    } else if ((c === ":" || c === "@" || c === "$") && /[A-Za-z0-9_]/.test(sql[i + 1] ?? "")) {
      i++;
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      out.push({ kind: "param", text: sql.slice(start, i) });
    } else if (/[A-Za-z_]/.test(c)) {
      while (i < n && /[A-Za-z0-9_$]/.test(sql[i]!)) i++;
      out.push({ kind: "word", text: sql.slice(start, i) });
    } else if (/[0-9]/.test(c)) {
      while (i < n && /[0-9A-Za-z_.]/.test(sql[i]!)) i++;
      out.push({ kind: "number", text: sql.slice(start, i) });
    } else {
      i++;
      out.push({ kind: "punct", text: c });
    }
  }
  return out;
}

/**
 * Splits a script into statements at top-level semicolons (not inside strings, comments, or the
 * `BEGIN … END` body of a `CREATE TRIGGER`). Empty statements are dropped.
 */
export function splitStatements(sql: string): string[] {
  const tokens = tokenize(sql);
  const out: string[] = [];
  let cur: Token[] = [];
  let depth = 0;
  const meaningful = () => cur.filter((t) => t.kind === "word").map((t) => t.text.toLowerCase());
  const isTrigger = () => {
    const w = meaningful();
    return w[0] === "create" && (w[1] === "trigger" || (/^temp(orary)?$/.test(w[1] ?? "") && w[2] === "trigger"));
  };
  const flush = () => {
    const text = cur.map((t) => t.text).join("");
    if (cur.some((t) => t.kind !== "space" && t.kind !== "comment")) out.push(text.trim());
    cur = [];
    depth = 0;
  };
  for (const tok of tokens) {
    if (tok.kind === "punct" && tok.text === ";" && depth === 0) {
      flush();
      continue;
    }
    if (tok.kind === "word" && isTrigger()) {
      const w = tok.text.toLowerCase();
      if (w === "begin" || w === "case") depth++;
      else if (w === "end" && depth > 0) depth--;
    }
    cur.push(tok);
  }
  flush();
  return out;
}

import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../src");

/** The module a relative specifier names, as a .ts file (or null when it doesn't exist). */
function resolveModule(from: string, specifier: string): string | null {
  const base = path.resolve(path.dirname(from), specifier);
  for (const candidate of [base, base + ".ts", path.join(base, "index.ts")]) {
    if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
  }
  return null;
}

/** Every module reachable from `entry` through static imports/exports, and its bare specifiers. */
function declarationGraph(entry: string): { files: Set<string>; bare: Set<string> } {
  const files = new Set<string>();
  const bare = new Set<string>();
  const queue = [entry];
  while (queue.length > 0) {
    const file = queue.pop()!;
    if (files.has(file)) continue;
    files.add(file);
    for (const match of readFileSync(file, "utf8").matchAll(/\bfrom\s+["']([^"']+)["']/g)) {
      const specifier = match[1]!;
      if (!specifier.startsWith(".")) {
        bare.add(specifier);
        continue;
      }
      const resolved = resolveModule(file, specifier);
      if (resolved) queue.push(resolved);
    }
  }
  return { files, bare };
}

describe("host/db's type graph stays free of optional peers", () => {
  test("nothing host/db reaches imports effect, which is an optional peer", () => {
    // The published host/db declaration graph must typecheck with skipLibCheck: false and no
    // effect installed: differing only in the barrel a type comes from must not pull it back in.
    const { files, bare } = declarationGraph(path.join(SRC, "db", "index.ts"));
    expect(files.size).toBeGreaterThan(0);
    const effectImports = [...bare].filter((specifier) => /^effect(\/|$)/.test(specifier)).sort();
    expect(effectImports).toEqual([]);
  });
});

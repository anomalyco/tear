/**
 * Bun loads a dynamic import's files with native I/O the hooks can't see, so an act awaiting one
 * would go quiet and finish during the settle. A Bun `onLoad` hook rewrites runtime imports in
 * app modules to import a wrapper whose first import is a marker that runs after the graph has
 * loaded but before any app module evaluates. Tracking only the marker/wrapper-settlement promise
 * counts file loading as local I/O, never module evaluation.
 */
import { createRequire } from "node:module";
import { dirname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { trackLocalIo } from "../system/hooks.ts";

// require, not an ESM import: this module is loaded before the built-ins are wrapped, and linking
// node:fs's ESM namespace early would keep the unwrapped namespace for the app.
const require = createRequire(import.meta.url);
const { readFileSync } = require("node:fs") as typeof import("node:fs");

const INSTALLED = Symbol.for("@tear/host/js/import-io");
const MARK = Symbol.for("@tear/host/js/import-io/mark");
const HELPER = `globalThis[Symbol.for("@tear/host/js/import-io/track")](import.meta.url)`;
const PROBE = "__tear_import_probe__";
/** `import(` up to its literal path, with any comments between; then the quote. */
const LITERAL_IMPORT = /^(import\s*\((?:\s|\/\*[\s\S]*?\*\/|\/\/[^\n]*\n)*)(["'])(?:(?!\2)[^\\\n]|\\.)*\2/;
type Loader = "js" | "ts";
const LOADERS: Record<string, Loader> = {
  ".js": "js", ".mjs": "js", ".cjs": "js",
  ".ts": "ts", ".mts": "ts", ".cts": "ts",
};
const transpilers = new Map<Loader, Bun.Transpiler>();

function pathOf(url: string): string {
  const cut = url.search(/[?#]/);
  return cut < 0 ? url : url.slice(0, cut);
}

/**
 * Whether Bun parses the `import(` at `start` as a runtime import: a probe put there shows up in
 * its scan. A type (`typeof import("x")`) always has a literal path, so for one of those only the
 * path is swapped, which leaves a type a type. Anything else gets the probe in front, behind a `~`
 * so that it can't parse as a call after `?.`.
 */
function isRuntimeImport(source: string, start: number, loader: Loader): boolean {
  const literal = LITERAL_IMPORT.exec(source.slice(start));
  const probe =
    literal !== null
      ? `${source.slice(0, start)}${literal[1]}${literal[2]}${PROBE}${literal[2]}${source.slice(start + literal[0].length)}`
      : `${source.slice(0, start)}~import("${PROBE}")+${source.slice(start)}`;
  try {
    let t = transpilers.get(loader);
    if (t === undefined) transpilers.set(loader, (t = new Bun.Transpiler({ loader })));
    return t.scanImports(probe).some((i) => i.kind === "dynamic-import" && i.path === PROBE);
  } catch {
    return false;
  }
}

/** Rewrites runtime dynamic `import(...)` expressions; types, strings and comments stay as they are. */
export function rewriteDynamicImports(source: string, loader: Loader): string {
  const starts: number[] = [];
  for (const match of source.matchAll(/\bimport\s*\(/g)) {
    if (isRuntimeImport(source, match.index, loader)) starts.push(match.index);
  }
  let out = "";
  let at = 0;
  for (const start of starts) {
    out += source.slice(at, start) + HELPER;
    at = start + "import".length;
  }
  return out + source.slice(at);
}

/** Registers the Bun module-load hook and its helper once per process. */
export function trackImportIo(): void {
  if (Reflect.get(globalThis, INSTALLED) === true || typeof Bun === "undefined" || typeof Bun.plugin !== "function") return;
  Object.defineProperty(globalThis, INSTALLED, { value: true, enumerable: false });
  const oldBun = Bun.semver.satisfies(Bun.version, "<1.5.0");
  const pending = new Map<string, { url: string; done: () => void }>();
  let next = 0;
  Object.defineProperty(globalThis, MARK, {
    value: (id: string) => {
      const entry = pending.get(id);
      if (entry !== undefined) {
        pending.delete(id);
        entry.done();
      }
    },
    enumerable: false,
  });
  Object.defineProperty(globalThis, Symbol.for("@tear/host/js/import-io/track"), {
    value: (parent: string) => (specifier: unknown, options?: { with?: Record<string, string> }): Promise<unknown> => {
      let url: string;
      try {
        const resolved = import.meta.resolve(String(specifier), parent);
        if (!resolved.startsWith("file:")) return import(resolved, options);
        const cut = resolved.search(/[?#]/);
        url = fileURLToPath(cut < 0 ? resolved : resolved.slice(0, cut)) + (cut < 0 ? "" : resolved.slice(cut));
      } catch (err) {
        return Promise.reject(err);
      }
      if (options !== undefined && Object.keys(options).length > 0) return import(url, options);
      const id = String(++next);
      let done!: () => void;
      const mark = new Promise<void>((resolveMark) => (done = resolveMark));
      pending.set(id, { url, done });
      const wrapper = import(`tear-wrap:${id}`);
      const settled = wrapper.then(() => {}, () => {});
      trackLocalIo(Promise.race([mark, settled]));
      return wrapper.then(
        (m: { ns: unknown }) => m.ns,
        (err: unknown) => {
          pending.delete(id);
          const tag = `tear-wrap:${id}`;
          if (err instanceof Error && err.message.includes(tag)) {
            const from = pathOf(parent);
            err.message = err.message.replaceAll(tag, from.startsWith("file:") ? fileURLToPath(from) : from);
          }
          throw err;
        },
      );
    },
    enumerable: false,
  });
  const hostSrc = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  // .tsx/.jsx are left to the app's own loader plugins (the first matching onLoad wins).
  const extensions = oldBun ? "mts|ts|mjs" : "[cm]?[jt]s";
  const escaped = hostSrc.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const filter = new RegExp(`^(?!(?:.*[\\\\/]node_modules[\\\\/]|${escaped}${sep.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})).*\\.(?:${extensions})(?:[?#].*)?$`);
  Bun.plugin({
    name: "tear-import-io",
    setup(build) {
      build.onResolve({ filter: /^tear-(mark|wrap):/ }, (args) => ({
        path: args.path.slice(10),
        namespace: args.path.startsWith("tear-mark:") ? "tear-mark" : "tear-wrap",
      }));
      build.onLoad({ filter: /.*/, namespace: "tear-mark" }, (args) => ({
        loader: "js",
        contents: `globalThis[Symbol.for("@tear/host/js/import-io/mark")](${JSON.stringify(args.path)})`,
      }));
      build.onLoad({ filter: /.*/, namespace: "tear-wrap" }, (args) => {
        const entry = pending.get(args.path)!;
        return {
          loader: "js",
          contents: `import ${JSON.stringify(`tear-mark:${args.path}`)};import * as ns from ${JSON.stringify(entry.url)};export{ns}`,
        };
      });
      build.onLoad({ filter }, (args) => {
        const file = pathOf(args.path);
        const loader = LOADERS[file.slice(file.lastIndexOf(".")).toLowerCase()] ?? "js";
        const source = readFileSync(file, "utf8");
        const rewritten = rewriteDynamicImports(source, loader);
        if (rewritten === source) return oldBun ? { contents: source, loader } : undefined;
        return { contents: rewritten, loader };
      });
    },
  });
}

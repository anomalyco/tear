/**
 * The app's own origin, `http://<node>.tear.localhost/`: served from an inline document, a file map
 * or a directory, with nothing listening on a port (Playwright's `context.route` answers it).
 * Using `.localhost` gives a native W3C Secure Context over plain HTTP with zero TLS certificates.
 */
import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { extname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

/** Where the app's files come from. */
export interface StaticSource {
  readonly html?: string;
  readonly dir?: string | URL;
  readonly files?: Readonly<Record<string, string | Uint8Array>>;
  readonly spa?: boolean;
}

/** A file to send back. */
export interface Served {
  readonly status: number;
  readonly contentType: string;
  readonly body: string | Uint8Array;
}

const MIME: Readonly<Record<string, string>> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".cjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".xml": "application/xml",
  ".webmanifest": "application/manifest+json",
  ".mp3": "audio/mpeg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

/** A file's MIME type, by extension. */
export function mimeOf(path: string): string {
  return MIME[extname(path).toLowerCase()] ?? "application/octet-stream";
}

const NOT_FOUND: Served = { status: 404, contentType: "text/plain; charset=utf-8", body: "not found" };

/** Serves the app's files: `lookup(pathname)` for a request's path (no query). */
export class StaticSite {
  private readonly root: string | null;
  private readonly files: Map<string, string | Uint8Array>;

  private readonly source: StaticSource;

  constructor(source: StaticSource) {
    this.source = source;
    if (source.html === undefined && source.dir === undefined && source.files === undefined) {
      throw new Error("browser() needs html, dir or files: what to serve at http://<node>.tear.localhost/");
    }
    const dir = source.dir;
    this.root = dir === undefined ? null : realpathSync(dir instanceof URL || dir.startsWith("file:") ? fileURLToPath(dir) : isAbsolute(dir) ? dir : resolve(dir));
    this.files = new Map(Object.entries(source.files ?? {}).map(([k, v]) => [normalize(k), v]));
  }

  lookup(pathname: string): Served {
    let path: string;
    try {
      path = normalize(decodeURIComponent(pathname));
    } catch {
      return NOT_FOUND;
    }
    const found = this.find(path) ?? (path.endsWith("/") || path === "" ? this.find(`${path}index.html`) : this.find(`${path}/index.html`));
    if (found !== undefined) return found;
    if (this.source.spa === true && extname(path) === "") return this.find("index.html") ?? NOT_FOUND;
    return NOT_FOUND;
  }

  private find(path: string): Served | undefined {
    if (this.source.html !== undefined && (path === "" || path === "index.html")) {
      return { status: 200, contentType: MIME[".html"]!, body: this.source.html };
    }
    const mem = this.files.get(path);
    if (mem !== undefined) return { status: 200, contentType: mimeOf(path), body: mem };
    if (this.root === null || path === "" || path.endsWith("/")) return undefined;
    const file = join(this.root, path);
    let real: string;
    try {
      real = realpathSync(file);
    } catch {
      return undefined;
    }
    // Never outside the directory, a symlink's target included.
    if (real !== this.root && !real.startsWith(this.root + sep)) return undefined;
    try {
      if (!statSync(real).isFile()) return undefined;
      return { status: 200, contentType: mimeOf(real), body: new Uint8Array(readFileSync(real)) };
    } catch {
      return undefined;
    }
  }
}

/**
 * Resolves a component test's `TEAR_OUT` directory into a `StaticSource`:
 * 1. `<out>/index.html` at the root -> serve `{ dir: out }`.
 * 2. Vite-mirrored nested `index.html` (e.g. `<out>/node_modules/.cache/tear/<hash>/index.html`) ->
 *    serve `{ dir: out, files: { "index.html": <contents> } }`.
 * 3. JS/CSS-only output (e.g. `esbuild` writing `entry.js` + optional `entry.css`) ->
 *    serve `{ dir: out, files: { "index.html": <generated HTML shell> } }`.
 */
const ROOT_ENTRY_CANDIDATES = ["entry.js", "entry.mjs", "index.js", "index.mjs"] as const;

function encodeUrlPath(relPath: string): string {
  return relPath.split("/").map(encodeURIComponent).join("/");
}

export function componentBuild(out: string): StaticSource {
  if (statSync(join(out, "index.html"), { throwIfNoEntry: false })?.isFile()) {
    return { dir: out };
  }
  const files = readdirSync(out, { recursive: true, encoding: "utf8" })
    .filter((f) => statSync(join(out, f), { throwIfNoEntry: false })?.isFile() === true)
    .map((f) => f.split(sep).join("/"))
    .sort();
  const nestedHtml = files
    .filter((f) => f.endsWith("/index.html"))
    .sort((a, b) => a.split("/").length - b.split("/").length || a.localeCompare(b))[0];
  if (nestedHtml !== undefined) {
    return {
      dir: out,
      files: { "index.html": readFileSync(join(out, nestedHtml), "utf8") },
    };
  }
  const css = files
    .filter((f) => f.endsWith(".css"))
    .map((f) => `<link rel="stylesheet" href="/${encodeUrlPath(f)}">`);
  const allJs = files.filter((f) => /\.m?js$/.test(f));
  if (allJs.length === 0) {
    throw new Error(`component build output in ${out} contains no index.html and no .js/.mjs scripts`);
  }
  const rootEntry = ROOT_ENTRY_CANDIDATES.find((c) => allJs.includes(c));
  const jsFiles = rootEntry !== undefined ? [rootEntry] : allJs;
  const js = jsFiles.map((f) => `<script type="module" src="/${encodeUrlPath(f)}"></script>`);
  return {
    dir: out,
    files: {
      "index.html": `<!doctype html><html><head><meta charset="utf-8">${css.join("")}</head><body><div id="root"></div>${js.join("")}</body></html>`,
    },
  };
}

/** A path as a key: no leading slash, no `.` or `..` segments. */
function normalize(path: string): string {
  const out: string[] = [];
  const parts = path.split("/");
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p === "" || p === ".") {
      if (i === parts.length - 1 && out.length > 0) out.push("");
      continue;
    }
    if (p === "..") out.pop();
    else out.push(p);
  }
  return out.join("/");
}

// Checks every internal link and asset reference in dist/ against the built files.
// usage: node scripts/check-links.mjs [distDir]
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative } from "node:path";

const DIST = process.argv[2] || new URL("../dist", import.meta.url).pathname;
const BASE = "/tear-docs/";

const walk = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : [p];
});
const html = walk(DIST).filter((f) => f.endsWith(".html"));

const ids = new Map();
const idsOf = (file) => {
  if (!ids.has(file)) ids.set(file, new Set([...readFileSync(file, "utf8").matchAll(/\sid="([^"]+)"/g)].map((m) => m[1])));
  return ids.get(file);
};

const resolveTarget = (path) => {
  const rel = path.slice(BASE.length);
  const candidates = rel === "" || rel.endsWith("/") ? [join(DIST, rel, "index.html")] : [join(DIST, rel), join(DIST, rel, "index.html")];
  return candidates.find((c) => existsSync(c) && statSync(c).isFile());
};

const broken = [];
let checked = 0;
for (const file of html) {
  if (file.endsWith("404.html")) continue;
  const src = readFileSync(file, "utf8");
  const page = "/" + relative(DIST, file).replace(/index\.html$/, "");
  for (const m of src.matchAll(/\s(?:href|src)="([^"]+)"/g)) {
    let link = m[1].replace(/&amp;/g, "&");
    if (/^(https?:|mailto:|data:|javascript:|#$)/.test(link)) continue;
    let [path, hash] = link.split("#");
    path = path.split("?")[0];
    if (path === "") path = BASE.slice(0, -1) + page;
    if (!path.startsWith("/")) continue;
    checked++;
    if (!path.startsWith(BASE)) { broken.push([page, link, "outside base"]); continue; }
    const target = resolveTarget(decodeURI(path));
    if (!target) { broken.push([page, link, "missing page"]); continue; }
    if (hash && target.endsWith(".html") && !idsOf(target).has(decodeURIComponent(hash))) broken.push([page, link, "missing anchor"]);
  }
}
for (const [page, link, why] of broken) console.log(why.padEnd(15), page, "→", link);
console.log("checked " + checked + " links in " + html.length + " pages: " + broken.length + " broken");
process.exit(broken.length ? 1 : 0);

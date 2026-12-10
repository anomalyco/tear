// Writes a guide's crate from its code blocks: every fence titled "<prefix>/<path>" (or
// "<prefix>/<path> (continued)", appended) becomes <out>/<path>, its indent dropped.
//   node extract-titled.mjs PAGE.mdx PREFIX OUT_DIR
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const [page, prefix, out] = process.argv.slice(2);
const lines = readFileSync(page, "utf8").split("\n");
const files = new Map();
const open = new RegExp(`^(\\s*)\`\`\`\\w+ title="${prefix}/([^"]+?)( \\(continued\\))?"`);
for (let i = 0; i < lines.length; i++) {
  const m = lines[i].match(open);
  if (!m) continue;
  const indent = m[1].length;
  const body = [];
  for (i++; i < lines.length && !/^\s*```\s*$/.test(lines[i]); i++) body.push(lines[i].slice(indent));
  files.set(m[2], (files.has(m[2]) ? files.get(m[2]) + "\n" : "") + body.join("\n") + "\n");
}
if (files.size === 0) throw new Error(`no blocks titled ${prefix}/… in ${page}`);
for (const [path, text] of files) {
  mkdirSync(dirname(join(out, path)), { recursive: true });
  writeFileSync(join(out, path), text);
}
console.log(`  ${files.size} files from ${page}`);

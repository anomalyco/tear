// Checks that every tear command shown in the book's shell examples names real subcommands and flags.
// usage: node scripts/check-cli-commands.mjs <tear-binary> <content-dir>
// A command the page shows being rejected (followed by an "error:" line, or commented "# exit 3" or "→ 3")
// must be rejected here too: by an unknown subcommand or flag.
// Prints "<N> commands checked in <P> pages ..." on success; exits 1 listing every bad command.
import { readFileSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, relative } from "node:path";

const [TEAR, DIR] = process.argv.slice(2);
const SHELL_LANGS = new Set(["", "sh", "bash", "shell", "console", "zsh"]);
const STOP = new Set(["|", "||", "&&", ";", "&", "--"]);

const walk = (dir) => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? walk(p) : p.endsWith(".mdx") || p.endsWith(".md") ? [p] : [];
});

const helpCache = new Map();
const help = (path) => {
  const key = path.join(" ");
  if (!helpCache.has(key)) {
    let text = null;
    try { text = execFileSync(TEAR, [...path, "--help"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }); } catch { text = null; }
    helpCache.set(key, text);
  }
  return helpCache.get(key);
};
const subcommands = (text) => {
  const subs = new Set();
  let inSection = false;
  for (const line of text.split("\n")) {
    if (/^[A-Z][A-Z ()-]*:\s*$/.test(line)) { inSection = /^(COMMANDS|SUBCOMMANDS|ACTIONS):/.test(line); continue; }
    const m = inSection && line.match(/^ {2}([a-z][a-z0-9-]*)\s{2,}/);
    if (m) subs.add(m[1]);
  }
  return subs;
};
const hasFlag = (text, flag) => new RegExp("(^|[\\s,\\[(|])" + flag.replace(/[-]/g, "\\-") + "(?=[\\s=,\\]|)<.]|$)", "m").test(text);

const tokenize = (line) => {
  const out = [];
  const re = /"(?:[^"\\]|\\.)*"|'[^']*'|\S+/g;
  for (const [t] of line.matchAll(re)) {
    if (STOP.has(t) || t.startsWith("#") || /^[0-9]*[<>]/.test(t)) break;
    out.push(t.replace(/^[\[(]+|[\]);]+$/g, ""));
    if (t.endsWith(";")) break;
  }
  return out;
};

const commands = [];
const pages = new Set();
for (const file of walk(DIR)) {
  const lines = readFileSync(file, "utf8").split("\n");
  let fence = null, lang = "";
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i];
    const f = raw.match(/^\s*(```+|~~~+)\s*([^\s{]*)/);
    if (f) {
      if (!fence) { fence = f[1]; lang = f[2]; continue; }
      if (raw.trim() === fence) { fence = null; continue; }
    }
    if (!fence) continue;
    let text = raw.trim();
    while (text.endsWith("\\") && i + 1 < lines.length) text = text.slice(0, -1) + " " + lines[++i].trim();
    let cmd = null;
    if (text.startsWith("$ tear ")) cmd = text.slice(2);
    else if (SHELL_LANGS.has(lang) && text.startsWith("tear ")) cmd = text;
    if (cmd) {
      const rejected = /(# exit 3|→ 3)\s*$/.test(cmd) || /^error:/.test((lines[i + 1] || "").trim());
      commands.push({ file: relative(DIR, file), line: i + 1, cmd, rejected });
      pages.add(file);
    }
  }
}

const globalHelp = help([]);
if (!globalHelp) { console.error("tear --help failed"); process.exit(1); }
const globalFlags = new Set(["--help", "--json", "--out"]);
const problems = [];
const paths = new Set();
let rejectedCount = 0;
for (const c of commands) {
  const found = [];
  const tokens = tokenize(c.cmd).slice(1);
  const path = [];
  let text = globalHelp, descending = true;
  const flags = [];
  for (const t of tokens) {
    if (t.startsWith("--")) { flags.push(t.split("=")[0]); continue; }
    if (!descending || t.startsWith("-") || /[<{$"']/.test(t) || t === "...") { descending = false; continue; }
    const subs = subcommands(text);
    if (subs.has(t)) {
      path.push(t);
      text = help(path);
      if (text === null) { found.push("tear " + path.join(" ") + " --help failed"); break; }
      // A leaf command can print its parent's help (tear pbt verify --help lists "verify" itself).
      if (subcommands(text).has(t)) descending = false;
    } else {
      if (subs.size > 0) found.push("unknown command '" + t + "' after 'tear " + path.join(" ") + "'");
      descending = false;
    }
  }
  if (text !== null) {
    paths.add(path.join(" "));
    for (const flag of flags) {
      if (!hasFlag(text, flag) && !globalFlags.has(flag)) found.push("'tear " + path.join(" ") + "' has no flag " + flag);
    }
  }
  if (c.rejected) {
    rejectedCount++;
    if (found.length === 0) problems.push([c, "shown as rejected, but every subcommand and flag exists"]);
  } else {
    for (const why of found) problems.push([c, why]);
  }
}

for (const [c, why] of problems) console.error(c.file + ":" + c.line + ": " + why + "\n    " + c.cmd);
if (problems.length) process.exit(1);
console.log(commands.length + " commands checked in " + pages.size + " pages (" + paths.size + " distinct commands, " + rejectedCount + " shown as rejected)");

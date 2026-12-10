/**
 * `@tear/host/node-loader`: the first `--import` of every `js({ engine: "node" })` host process
 * (`node --import @tear/host/node-loader --import @tear/host/preload --import @tear/host/js ...`).
 * Plain JavaScript, importing nothing of tear's, so Node can load it before anything else; it
 * touches no global and captures nothing, it only registers module hooks (`module.registerHooks`):
 *
 * - **TypeScript inside `node_modules`.** Node strips types from `.ts` files natively, but refuses
 *   to under a real `node_modules/` directory (`ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING`), which
 *   is where an installed `@tear/host` lives. Those files are stripped here.
 * - **A fresh app every trial.** Node keeps an ES module for the life of the process, so the
 *   platform's per-trial reset can't forget one. While a trial that doesn't `keepModules` is open,
 *   every app module first resolved during a trial gets `?tear-isolate=<trial>` on its URL: the
 *   app's `main` and everything it imports load afresh. Modules resolved before the first trial
 *   (the system file, the model, the host files), `node_modules` and tear's own sources are shared.
 * - **`ws`.** Bun builds `ws` in, and tear wraps it; on Node an `import` or `require` of `ws` from
 *   app code gets `tear:ws`: the installed package's classes routed through tear while a node runs
 *   (or tear's shim when the package isn't installed).
 *
 * The platform switches trials through the state on `Symbol.for("@tear/host/node-loader")`.
 */
import { readFileSync } from "node:fs";
import { registerHooks, stripTypeScriptTypes } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const KEY = Symbol.for("@tear/host/node-loader");

/** tear's own sources (`@tear/host`'s `src/`): never reset with the app, never given `tear:ws`. */
const HOST_SRC = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const WS = "tear:ws";

if (globalThis[KEY] === undefined) {
  const state = {
    /** Whether a trial is open. */
    inTrial: false,
    /** The open trial's `?tear-isolate=` tag, or null while none is open or it keeps its modules. */
    isolateTag: null,
    /** The last tag handed out. */
    epoch: 0,
    /** Paths resolved while no trial was open: shared by every trial. */
    preTrial: new Set(),
    /** Set by `@tear/host/js`: the `ws` exports for the installed package at a path (or null). */
    wsExports: undefined,
  };
  Object.defineProperty(globalThis, KEY, { value: state, enumerable: false });
  registerHooks({ resolve: resolveHook, load: loadHook });
}

function state() {
  return globalThis[KEY];
}

/** `url` without its query and fragment. */
function clean(url) {
  const at = url.search(/[?#]/);
  return at < 0 ? url : url.slice(0, at);
}

/**
 * `url` with `tear-isolate=<tag>` in its query, in place of any it had: the app's own query
 * (`./plugin.ts?v=a`, a module of its own) and fragment stay as they were.
 */
function withIsolate(url, tag) {
  const hashAt = url.indexOf("#");
  const hash = hashAt < 0 ? "" : url.slice(hashAt);
  const beforeHash = hashAt < 0 ? url : url.slice(0, hashAt);
  const queryAt = beforeHash.indexOf("?");
  const base = queryAt < 0 ? beforeHash : beforeHash.slice(0, queryAt);
  const params = queryAt < 0 ? [] : beforeHash.slice(queryAt + 1).split("&").filter((p) => p !== "" && !p.startsWith("tear-isolate="));
  return `${base}?${[...params, `tear-isolate=${tag}`].join("&")}${hash}`;
}

/** Whether a module at `path` belongs to the app, and loads afresh each trial. */
function appModule(path) {
  return !path.endsWith(".node") && !/[\\/]node_modules[\\/]/.test(path) && !path.startsWith(HOST_SRC + sep);
}

function fromHost(parentURL) {
  return parentURL !== undefined && parentURL.startsWith("file:") && fileURLToPath(clean(parentURL)).startsWith(HOST_SRC + sep);
}

function resolveHook(specifier, context, nextResolve) {
  if (specifier === "ws" && !fromHost(context.parentURL)) {
    let real = null;
    try {
      real = nextResolve(specifier, { ...context, conditions: [...(context.conditions ?? []).filter((c) => c !== "import"), "require"] }).url;
    } catch {
      // Not installed: tear's shim alone.
    }
    return { url: real === null ? WS : `${WS}?real=${encodeURIComponent(real)}`, format: "module", shortCircuit: true };
  }
  const resolved = nextResolve(specifier, context);
  if (!resolved.url.startsWith("file:")) return resolved;
  const s = state();
  const url = clean(resolved.url);
  const path = fileURLToPath(url);
  if (!s.inTrial) {
    s.preTrial.add(path);
    return resolved;
  }
  // `require` keeps one module per path; the platform resets those through `require.cache`.
  const required = (context.conditions ?? []).includes("require");
  if (s.isolateTag === null || required || s.preTrial.has(path) || !appModule(path)) return resolved;
  return { ...resolved, url: withIsolate(resolved.url, s.isolateTag), shortCircuit: true };
}

function loadHook(url, context, nextLoad) {
  if (url === WS || url.startsWith(`${WS}?`)) return { format: "module", source: wsSource(url), shortCircuit: true };
  if (url.startsWith("file:")) {
    const file = clean(url);
    // Declaration files hold no code: left to Node, which refuses them as it would anywhere.
    if (file.includes("/node_modules/") && /\.[cm]?ts$/.test(file) && !/\.d\.[cm]?ts$/.test(file)) {
      const path = fileURLToPath(file);
      const source = stripQuiet(readFileSync(path, "utf8"), file);
      return { format: tsFormat(path), source, shortCircuit: true };
    }
  }
  return nextLoad(url, context);
}

/** Calls `stripTypeScriptTypes` without spamming Node's `ExperimentalWarning`. */
function stripQuiet(code, sourceUrl) {
  const origDesc = Object.getOwnPropertyDescriptor(process, "emitWarning");
  const origEmitWarning = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...rest) {
    const msg = typeof warning === "string" ? warning : warning && warning.message;
    const type = typeof rest[0] === "string" ? rest[0] : rest[0] && rest[0].type;
    if (
      (type === "ExperimentalWarning" || (warning && warning.name === "ExperimentalWarning")) &&
      typeof msg === "string" &&
      (msg.includes("stripTypeScriptTypes") || msg.includes("Type Stripping"))
    ) {
      return;
    }
    return origEmitWarning.call(this, warning, ...rest);
  };
  try {
    return stripTypeScriptTypes(code, { mode: "strip", sourceUrl });
  } finally {
    if (origDesc) {
      Object.defineProperty(process, "emitWarning", origDesc);
    } else {
      process.emitWarning = origEmitWarning;
    }
  }
}

/** Packages' `type`, by the directory of their `package.json`. */
const packageTypes = new Map();

/**
 * How Node runs a TypeScript file: `.mts` as an ES module, `.cts` as CommonJS, `.ts` as its
 * nearest `package.json` says (`"type": "module"`, else CommonJS).
 */
function tsFormat(path) {
  if (path.endsWith(".mts")) return "module";
  if (path.endsWith(".cts")) return "commonjs";
  for (let dir = dirname(path); ; dir = dirname(dir)) {
    let type = packageTypes.get(dir);
    if (type === undefined) {
      try {
        type = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).type === "module" ? "module" : "commonjs";
      } catch (err) {
        type = err?.code === "ENOENT" ? null : "commonjs";
      }
      packageTypes.set(dir, type);
    }
    if (type !== null) return type;
    if (dirname(dir) === dir) return "commonjs";
  }
}

/** What `ws` exports, by name (its `index.js` puts them all on its `WebSocket`). */
const WS_NAMES = ["WebSocket", "WebSocketServer", "Server", "createWebSocketStream", "Receiver", "Sender", "PerMessageDeflate", "extension", "subprotocol"];

/**
 * The source of `tear:ws`: the exports `@tear/host/js` makes, else (no `js()` host in this process)
 * the installed package's own, read through `require` as its `index.js` sets them.
 */
function wsSource(url) {
  const real = new URL(url).searchParams.get("real");
  const realPath = real === null ? null : fileURLToPath(real);
  if (state().wsExports === undefined && realPath === null) {
    throw new Error("Cannot find package 'ws' (and no js() host loaded tear's ws shim)");
  }
  const names = WS_NAMES;
  const exports =
    state().wsExports === undefined
      ? [
          'import { createRequire } from "node:module";',
          `const real = createRequire(${JSON.stringify(real)})(${JSON.stringify(realPath)});`,
          "const m = { ...real, default: real };",
        ]
      : [`const m = globalThis[Symbol.for("@tear/host/node-loader")].wsExports(${JSON.stringify(realPath)});`];
  return [
    ...exports,
    ...names.map((n) => `export const ${n} = m.${n};`),
    "const main = m.default;",
    // What `require("ws")` returns: the constructor with the other classes on it, as ws has it.
    'export { main as default, main as "module.exports" };',
    "",
  ].join("\n");
}

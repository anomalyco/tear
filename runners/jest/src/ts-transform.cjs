// Lightweight TypeScript transformer for Jest ESM/CJS tests (e.g. `tear export --runner jest`).
// Uses Node's built-in `module.stripTypeScriptTypes` for erasable ESM TS and falls back to
// `typescript`'s `transpileModule` for CJS, JSX/TSX, and non-erasable syntax.
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const { createRequire, stripTypeScriptTypes } = require("node:module");
const path = require("node:path");

const THIS_SOURCE = fs.readFileSync(__filename, "utf8");
const NODE_MAJOR = Number.parseInt((process.versions.node || "0").split(".")[0] || "0", 10);
const JSX_EXT_RE = /\.[jt]sx$/i;
const MTS_EXT_RE = /\.mts$/i;
const CTS_EXT_RE = /\.cts$/i;
const COMMENTS_AND_STRINGS_RE =
  /\/\*[\s\S]*?\*\/|\/\/[^\r\n]*|"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^`\\$])*`/g;
const STAGE3_DECORATOR_OR_ACCESSOR_RE = /(?:^|[^\w$])@[A-Za-z_$]|\baccessor\s+[\w#\[$]/m;
const USING_DECL_RE = /\b(?:await\s+)?using\s+[\w{$]/;
const ESM_KEYWORD_RE = /\b(?:import|export)\b/;
const SOURCE_MAP_URL_RE = /\r?\n?\/\/#\s*sourceMappingURL=[^\r\n]*\s*$/;

const tsCache = new Map();

function resolveIsEsm(sourcePath, options) {
  if (MTS_EXT_RE.test(sourcePath)) return true;
  if (CTS_EXT_RE.test(sourcePath)) return false;
  return Boolean(options && options.supportsStaticESM);
}

function canUseStripFastPath(sourceText, sourcePath, isEsm) {
  if (!isEsm) return false;
  if (typeof stripTypeScriptTypes !== "function") return false;
  if (JSX_EXT_RE.test(sourcePath)) return false;
  const sanitized = sourceText.replace(COMMENTS_AND_STRINGS_RE, " ");
  if (STAGE3_DECORATOR_OR_ACCESSOR_RE.test(sanitized)) return false;
  if (NODE_MAJOR < 24 && USING_DECL_RE.test(sanitized)) return false;
  return true;
}

function stripWithSuppressedWarning(sourceText) {
  const origDesc = Object.getOwnPropertyDescriptor(process, "emitWarning");
  const origEmitWarning = process.emitWarning;
  process.emitWarning = function emitWarning(warning, ...rest) {
    const msg = typeof warning === "string" ? warning : warning && warning.message;
    const type = typeof rest[0] === "string" ? rest[0] : rest[0] && rest[0].type;
    if (
      (type === "ExperimentalWarning" || (warning && warning.name === "ExperimentalWarning")) &&
      typeof msg === "string" &&
      msg.includes("stripTypeScriptTypes")
    ) {
      return;
    }
    return origEmitWarning.call(this, warning, ...rest);
  };
  try {
    return stripTypeScriptTypes(sourceText, { mode: "strip" });
  } finally {
    if (origDesc) {
      Object.defineProperty(process, "emitWarning", origDesc);
    } else {
      delete process.emitWarning;
    }
  }
}

function resolveTypeScript(sourcePath, options) {
  const rootDir = (options && options.config && options.config.rootDir) || process.cwd();
  const rootAnchor = path.join(rootDir, "package.json");
  const bases = [__filename];
  if (sourcePath) bases.push(sourcePath);
  bases.push(rootAnchor);

  for (const base of bases) {
    let req;
    try {
      req = createRequire(base);
    } catch {
      continue;
    }
    let pkgPath;
    try {
      pkgPath = req.resolve("typescript/package.json");
    } catch {
      continue;
    }
    const cached = tsCache.get(pkgPath);
    if (cached !== undefined) return cached;
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
      let loaded;
      const entry = {
        version: typeof pkg.version === "string" ? pkg.version : "unknown",
        load() {
          if (loaded === undefined) {
            loaded = req("typescript");
          }
          return loaded;
        },
      };
      tsCache.set(pkgPath, entry);
      return entry;
    } catch {
      continue;
    }
  }
  return null;
}

module.exports = {
  getCacheKey(sourceText, sourcePath, options) {
    const isEsm = resolveIsEsm(sourcePath, options);
    const tsInfo = resolveTypeScript(sourcePath, options);
    const tsVersion = tsInfo ? tsInfo.version : "no-ts";
    return crypto
      .createHash("sha256")
      .update(THIS_SOURCE)
      .update("\0")
      .update(process.version)
      .update("\0")
      .update(tsVersion)
      .update("\0")
      .update(sourceText)
      .update("\0")
      .update(sourcePath)
      .update("\0")
      .update(String((options && options.configString) || ""))
      .update("\0")
      .update(JSON.stringify((options && options.transformerConfig) || {}))
      .update("\0")
      .update(String(Boolean(options && options.instrument)))
      .update("\0")
      .update(String(isEsm))
      .digest("hex");
  },

  process(sourceText, sourcePath, options) {
    const isEsm = resolveIsEsm(sourcePath, options);
    const isJsx = JSX_EXT_RE.test(sourcePath);

    let stripErr = null;
    if (canUseStripFastPath(sourceText, sourcePath, isEsm)) {
      try {
        return { code: stripWithSuppressedWarning(sourceText) };
      } catch (err) {
        stripErr = err;
      }
    }

    const tsInfo = resolveTypeScript(sourcePath, options);
    if (!tsInfo) {
      if (stripErr === null && !isJsx && typeof stripTypeScriptTypes === "function") {
        try {
          const stripped = stripWithSuppressedWarning(sourceText);
          const sanitized = stripped.replace(COMMENTS_AND_STRINGS_RE, " ");
          if (!ESM_KEYWORD_RE.test(sanitized)) {
            return { code: stripped };
          }
        } catch (err) {
          stripErr = err;
        }
      }
      if (stripErr && stripErr.code === "ERR_INVALID_TYPESCRIPT_SYNTAX" && !isJsx) {
        throw stripErr;
      }
      throw new Error(
        `@anomaly/tear/jest/ts-transform: cannot transform TypeScript in ${sourcePath} without 'typescript' installed`,
        stripErr ? { cause: stripErr } : undefined,
      );
    }

    const ts = tsInfo.load();
    const out = ts.transpileModule(sourceText, {
      fileName: sourcePath,
      reportDiagnostics: true,
      compilerOptions: {
        module: isEsm ? ts.ModuleKind.ESNext : ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
        esModuleInterop: true,
        allowSyntheticDefaultImports: true,
        ...(isJsx ? { jsx: ts.JsxEmit.ReactJSX } : {}),
        sourceMap: true,
        inlineSources: true,
      },
    });

    const errors = (out.diagnostics || []).filter(
      (d) => d.category === ts.DiagnosticCategory.Error,
    );
    if (errors.length > 0) {
      const formatted = ts.formatDiagnostics(errors, {
        getCurrentDirectory: () => process.cwd(),
        getCanonicalFileName: (f) => f,
        getNewLine: () => "\n",
      });
      throw new SyntaxError(formatted.trim());
    }

    // TypeScript leaves import.meta in CommonJS output, which makes Node treat the file as ESM
    // and fail with "exports is not defined"; give it CJS equivalents.
    let code = out.outputText;
    if (!isEsm) {
      code = code
        .replace(/\bimport\.meta\.url\b/g, 'require("node:url").pathToFileURL(__filename).href')
        .replace(/\bimport\.meta\.dirname\b/g, "__dirname")
        .replace(/\bimport\.meta\.filename\b/g, "__filename")
        .replace(/\bimport\.meta\.resolve\b/g, 'require("node:module").createRequire(__filename).resolve');
    }
    code = code.replace(SOURCE_MAP_URL_RE, "");
    const map = out.sourceMapText ? JSON.parse(out.sourceMapText) : null;
    return { code, map };
  },
};

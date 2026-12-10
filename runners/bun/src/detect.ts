/**
 * File-level detection for `@tear/bun-runner`.
 *
 * - Scans real line/block comments (skipping strings, templates, and regex literals)
 *   for `@tear-dst` / `@tear-no-dst` directives.
 * - Uses `Bun.Transpiler.scanImports()` when running under Bun for 100% AST-accurate
 *   JSX/TSX and `import type` / `export type` handling, with a single-pass lexer fallback.
 */

const DST_FILENAME_RE = /\.dst\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const OPT_OUT_DIRECTIVE_RE = /@tear-no-dst\b/;
const OPT_IN_DIRECTIVE_RE = /@tear-dst\b/;

const DST_SPECIFIER_PREFIXES = [
  "@tear/host/dst",
  "@anomaly/tear-host/dst",
  "@tear/bun-runner",
  "@anomaly/tear-bun-runner",
  "@anomaly/tear/dst",
  "@anomaly/tear/bun",
  "@tear/dst",
  "@tear/bun",
] as const;

const REGEX_PREFIX_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "typeof",
  "void",
  "delete",
  "in",
  "instanceof",
  "new",
  "await",
  "yield",
  "of",
]);

export function isDstModuleSpecifier(spec: string): boolean {
  for (const prefix of DST_SPECIFIER_PREFIXES) {
    if (spec === prefix || spec.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  return false;
}

function loaderForPath(filePath: string): "ts" | "tsx" | "js" | "jsx" {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return "tsx";
  if (lower.endsWith(".jsx")) return "jsx";
  if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".cjs")) return "js";
  return "ts";
}

type Token =
  | { readonly kind: "ident"; readonly value: string }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "punct"; readonly value: string };

interface LexResult {
  readonly hasOptOut: boolean;
  readonly hasOptIn: boolean;
  readonly tokens: readonly Token[];
}

function isIdentStart(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    ch === 95 ||
    ch === 36
  );
}

function isIdentPart(ch: number): boolean {
  return isIdentStart(ch) || (ch >= 48 && ch <= 57);
}

function lexSource(src: string): LexResult {
  const len = src.length;
  const tokens: Token[] = [];
  let hasOptOut = false;
  let hasOptIn = false;
  let regexAllowed = true;
  let i = 0;

  const scanRegexLiteral = (): void => {
    // Assumes src[i] === '/'
    i++;
    let inCharClass = false;
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === 10 || c === 13) break;
      if (c === 92) {
        // backslash escape
        i += 2;
        continue;
      }
      if (c === 91) {
        inCharClass = true;
        i++;
        continue;
      }
      if (c === 93) {
        inCharClass = false;
        i++;
        continue;
      }
      if (c === 47 && !inCharClass) {
        i++;
        // Consume regex flags (a-zA-Z)
        while (i < len && isIdentStart(src.charCodeAt(i))) i++;
        break;
      }
      i++;
    }
    regexAllowed = false;
  };

  const scanTemplate = (): void => {
    i++;
    while (i < len) {
      const c = src.charCodeAt(i);
      if (c === 92) {
        i += 2;
        continue;
      }
      if (c === 96) {
        i++;
        regexAllowed = false;
        return;
      }
      if (c === 36 && i + 1 < len && src.charCodeAt(i + 1) === 123) {
        i += 2;
        regexAllowed = true;
        let depth = 1;
        while (i < len && depth > 0) {
          const inner = src.charCodeAt(i);
          if (inner === 123) {
            depth++;
            regexAllowed = true;
            i++;
          } else if (inner === 125) {
            depth--;
            i++;
          } else {
            scanNext();
          }
        }
        continue;
      }
      i++;
    }
    regexAllowed = false;
  };

  const scanNext = (): void => {
    const c = src.charCodeAt(i);

    if (c === 32 || c === 9 || c === 10 || c === 13 || c === 12 || c === 11) {
      i++;
      return;
    }

    if (c === 47) {
      const next = i + 1 < len ? src.charCodeAt(i + 1) : -1;
      if (next === 47) {
        const start = i + 2;
        i += 2;
        while (i < len && src.charCodeAt(i) !== 10 && src.charCodeAt(i) !== 13) i++;
        const comment = src.slice(start, i);
        if (OPT_OUT_DIRECTIVE_RE.test(comment)) hasOptOut = true;
        if (OPT_IN_DIRECTIVE_RE.test(comment)) hasOptIn = true;
        return;
      }
      if (next === 42) {
        const start = i + 2;
        i += 2;
        while (i + 1 < len && !(src.charCodeAt(i) === 42 && src.charCodeAt(i + 1) === 47)) i++;
        const comment = src.slice(start, i);
        if (i + 1 < len) i += 2;
        else i = len;
        if (OPT_OUT_DIRECTIVE_RE.test(comment)) hasOptOut = true;
        if (OPT_IN_DIRECTIVE_RE.test(comment)) hasOptIn = true;
        return;
      }
      if (regexAllowed) {
        scanRegexLiteral();
        tokens.push({ kind: "punct", value: "/" });
        return;
      }
    }

    if (c === 34 || c === 39) {
      const quote = c;
      i++;
      let val = "";
      while (i < len) {
        const ch = src.charCodeAt(i);
        if (ch === 92) {
          if (i + 1 < len) {
            val += src[i + 1];
            i += 2;
          } else {
            i++;
          }
          continue;
        }
        if (ch === quote) {
          i++;
          break;
        }
        if (ch === 10 || ch === 13) break;
        val += src[i];
        i++;
      }
      tokens.push({ kind: "string", value: val });
      regexAllowed = false;
      return;
    }

    if (c === 96) {
      scanTemplate();
      tokens.push({ kind: "punct", value: "`" });
      return;
    }

    if (isIdentStart(c)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(src.charCodeAt(i))) i++;
      const word = src.slice(start, i);
      tokens.push({ kind: "ident", value: word });
      regexAllowed = REGEX_PREFIX_KEYWORDS.has(word);
      return;
    }

    if (c >= 48 && c <= 57) {
      i++;
      while (i < len && (isIdentPart(src.charCodeAt(i)) || src.charCodeAt(i) === 46)) i++;
      tokens.push({ kind: "punct", value: "0" });
      regexAllowed = false;
      return;
    }

    const ch = src[i]!;
    tokens.push({ kind: "punct", value: ch });
    regexAllowed = ch !== ")" && ch !== "]" && ch !== "}";
    i++;
  };

  while (i < len) {
    scanNext();
  }

  return { hasOptOut, hasOptIn, tokens };
}

function hasRuntimeDstImportByLexer(tokens: readonly Token[]): boolean {
  const n = tokens.length;
  for (let i = 0; i < n; i++) {
    const tok = tokens[i]!;
    if (tok.kind !== "ident") continue;

    if ((tok.value === "import" || tok.value === "require") && i + 2 < n) {
      const t1 = tokens[i + 1]!;
      const t2 = tokens[i + 2]!;
      if (t1.kind === "punct" && t1.value === "(" && t2.kind === "string") {
        if (isDstModuleSpecifier(t2.value)) return true;
      }
    }

    if (tok.value === "import" || tok.value === "export") {
      const prev = i > 0 ? tokens[i - 1] : undefined;
      if (prev && prev.kind === "punct" && prev.value === ".") continue;

      const next = i + 1 < n ? tokens[i + 1] : undefined;
      if (!next) continue;

      if (tok.value === "import" && next.kind === "string") {
        if (isDstModuleSpecifier(next.value)) return true;
        continue;
      }

      if (next.kind === "ident" && next.value === "type") {
        const afterType = i + 2 < n ? tokens[i + 2] : undefined;
        const isDefaultNamedType = afterType?.kind === "ident" && afterType.value === "from";
        if (!isDefaultNamedType) {
          let j = i + 2;
          while (j < n) {
            const tj = tokens[j]!;
            if (tj.kind === "punct" && tj.value === ";") break;
            if (tj.kind === "ident" && tj.value === "from" && j + 1 < n && tokens[j + 1]!.kind === "string") {
              j++;
              break;
            }
            j++;
          }
          i = j;
          continue;
        }
      }

      let j = i + 1;
      let braceDepth = 0;
      let hasValueBinding = false;
      let inBraceAllType = true;
      let sawBrace = false;

      while (j < n) {
        const tj = tokens[j]!;
        if (tj.kind === "punct" && tj.value === ";") break;
        if (tj.kind === "punct" && tj.value === "{") {
          braceDepth++;
          sawBrace = true;
          j++;
          continue;
        }
        if (tj.kind === "punct" && tj.value === "}") {
          braceDepth = Math.max(0, braceDepth - 1);
          j++;
          continue;
        }
        if (braceDepth === 0 && tj.kind === "ident" && tj.value === "from") {
          const specTok = j + 1 < n ? tokens[j + 1] : undefined;
          if (specTok?.kind === "string") {
            const isRuntimeImport = !sawBrace || hasValueBinding || !inBraceAllType;
            if (isRuntimeImport && isDstModuleSpecifier(specTok.value)) {
              return true;
            }
            i = j + 1;
          }
          break;
        }
        if (braceDepth === 0 && (tj.kind === "ident" || (tj.kind === "punct" && tj.value === "*"))) {
          hasValueBinding = true;
        } else if (braceDepth === 1 && tj.kind === "ident") {
          if (tj.value === "type") {
            const after = j + 1 < n ? tokens[j + 1] : undefined;
            if (after && after.kind === "ident" && after.value !== "as") {
              j += 2;
              if (j < n && tokens[j]!.kind === "ident" && tokens[j]!.value === "as") {
                j += 2;
              }
              continue;
            }
          }
          if (tj.value !== "as") {
            inBraceAllType = false;
          }
        }
        j++;
      }
    }
  }
  return false;
}

function hasRuntimeDstImport(source: string, filePath: string, fallbackTokens: readonly Token[]): boolean {
  if (typeof Bun !== "undefined" && typeof Bun.Transpiler === "function") {
    try {
      const transpiler = new Bun.Transpiler({ loader: loaderForPath(filePath) });
      const imports = transpiler.scanImports(source);
      for (const imp of imports) {
        if (isDstModuleSpecifier(imp.path)) return true;
      }
      return false;
    } catch {
      // Fall through to lexer on malformed/incomplete syntax.
    }
  }
  return hasRuntimeDstImportByLexer(fallbackTokens);
}

/**
 * Returns `true` if a test file should be intercepted by `@tear/bun-runner`
 * and executed inside an isolated `tear det exec` worker.
 */
export function shouldIsolateInTear(source: string, filePath: string): boolean {
  const lexed = lexSource(source);
  if (lexed.hasOptOut) return false;
  if (lexed.hasOptIn) return true;
  if (DST_FILENAME_RE.test(filePath)) return true;
  return hasRuntimeDstImport(source, filePath, lexed.tokens);
}

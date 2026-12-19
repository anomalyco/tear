/**
 * TypeScript AST-based splitter for single-file `*.tear.tsx` / `*.tear.jsx` component tests.
 *
 * Uses the TypeScript compiler API (`ts.createSourceFile`) with lexical value & type scope
 * tracking to accurately slice a single file into two clean, deterministic outputs:
 *
 * 1. **Browser slice** (`extractBrowserSlice`): keeps `mount`, non-`@tear/*` side-effect imports
 *    (CSS), and only the declarations, components, types, and imports transitively referenced by
 *    `mount`, stripping the default `test(...)`, and all runtime `@tear/*` imports, and
 *    rewriting relative specifiers to forward-slash absolute paths.
 * 2. **Host slice** (`extractHostSlice`): keeps `default` (`test(...)`, with its hosts) and
 *    only its transitively referenced declarations/imports, with relative specifiers rewritten to
 *    forward-slash absolute paths, stripping `mount`, UI-only imports, and CSS side-effect
 *    imports so Bun host/discovery processes never execute DOM-only module-level code.
 */

import { statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "#typescript";

/** Tear packages that never run in the browser page. */
const TEAR_PACKAGES = [
  "@anomaly/tear",
  "@anomaly/tear-browser",
  "@anomaly/tear-cloudflare",
  "@tear/mbt",
  "@tear/browser",
  "@tear/host",
  "@tear/cloudflare",
] as const;

export function isTearPackage(specifier: string): boolean {
  return TEAR_PACKAGES.some((pkg) => specifier === pkg || specifier.startsWith(pkg + "/"));
}

function scriptKindFromPath(filePath: string): ts.ScriptKind {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (lower.endsWith(".ts") || lower.endsWith(".mts") || lower.endsWith(".cts")) return ts.ScriptKind.TS;
  return ts.ScriptKind.JS;
}

interface ImportBinding {
  localName: string;
  importedName: string;
  kind: "default" | "namespace" | "named";
  isTypeOnly: boolean;
}

interface NamedExportItem {
  localName: string;
  exportedName: string;
  isTypeOnly: boolean;
}

interface VariableDeclaratorInfo {
  index: number;
  boundNames: Set<string>;
  text: string;
  kind: "const" | "let" | "var" | "using" | "await using";
  isExported: boolean;
  isDeclare: boolean;
  valueRefs: Set<string>;
  typeRefs: Set<string>;
  hasJsx: boolean;
}

interface TopLevelInfo {
  index: number;
  stmt: ts.Statement;
  text: string;
  definedNames: Set<string>;
  exportedNames: Set<string>;
  valueExportedNames: Set<string>;
  namedExports: NamedExportItem[];
  isImport: boolean;
  isSideEffectImport: boolean;
  isExportFrom: boolean;
  isTypeOnlyStmt: boolean;
  isTearImport: boolean;
  specifier?: string;
  importBindings: ImportBinding[];
  valueRefs: Set<string>;
  typeRefs: Set<string>;
  hasJsx: boolean;
  isTestDefault: boolean;
  declarators: VariableDeclaratorInfo[];
}

function hasExportModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ?? false;
}

function hasDefaultModifier(node: ts.Node): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword) ?? false;
}

function collectBindingNames(name: ts.BindingName, out: Set<string>): void {
  if (ts.isIdentifier(name)) {
    out.add(name.text);
  } else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
    for (const el of name.elements) {
      if (ts.isBindingElement(el)) {
        collectBindingNames(el.name, out);
      }
    }
  }
}

function unwrapParens(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  return cur;
}

function isCallNamed(expr: ts.Expression | undefined, names: readonly string[]): boolean {
  if (!expr) return false;
  const e = unwrapParens(expr);
  if (!ts.isCallExpression(e)) return false;
  if (ts.isIdentifier(e.expression)) return names.includes(e.expression.text);
  return false;
}

/** Collects function-scoped `var` declarations inside a function body without crossing nested functions. */
function collectHoistedVars(node: ts.Node, out: Set<string>): void {
  if (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node)
  ) {
    return;
  }
  if (
    ts.isVariableDeclarationList(node) &&
    (node.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) === 0
  ) {
    for (const decl of node.declarations) {
      collectBindingNames(decl.name, out);
    }
  }
  ts.forEachChild(node, (child) => collectHoistedVars(child, out));
}

/** Collects block-scoped value bindings directly declared in `statements`. */
function collectBlockBindings(statements: ts.NodeArray<ts.Statement>, out: Set<string>): void {
  for (const s of statements) {
    if (ts.isVariableStatement(s)) {
      if ((s.declarationList.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !== 0) {
        for (const decl of s.declarationList.declarations) {
          collectBindingNames(decl.name, out);
        }
      }
    } else if ((ts.isFunctionDeclaration(s) || ts.isClassDeclaration(s) || ts.isEnumDeclaration(s)) && s.name) {
      out.add(s.name.text);
    }
  }
}

/** Collects `infer T` type parameter names inside a conditional type's `extends` clause. */
function collectInferNames(node: ts.Node, out: Set<string>): void {
  if (ts.isInferTypeNode(node)) {
    out.add(node.typeParameter.name.text);
  }
  ts.forEachChild(node, (child) => collectInferNames(child, out));
}

/**
 * Scope-aware free-identifier collector for an AST subtree (a top-level statement or expression).
 */
function collectRefs(rootNode: ts.Node): { valueRefs: Set<string>; typeRefs: Set<string>; hasJsx: boolean } {
  const valueRefs = new Set<string>();
  const typeRefs = new Set<string>();
  let hasJsx = false;

  const valScopes: Set<string>[] = [];
  const typeScopes: Set<string>[] = [];

  const isShadowedVal = (name: string) => valScopes.some((s) => s.has(name));
  const isShadowedType = (name: string) => typeScopes.some((s) => s.has(name));

  const recordVal = (name: string) => {
    if (!isShadowedVal(name)) valueRefs.add(name);
  };
  const recordType = (name: string) => {
    if (!isShadowedType(name)) typeRefs.add(name);
  };

  function withValScope(names: Set<string>, fn: () => void): void {
    if (names.size === 0) {
      fn();
      return;
    }
    valScopes.push(names);
    try {
      fn();
    } finally {
      valScopes.pop();
    }
  }

  function withTypeScope(names: Set<string>, fn: () => void): void {
    if (names.size === 0) {
      fn();
      return;
    }
    typeScopes.push(names);
    try {
      fn();
    } finally {
      typeScopes.pop();
    }
  }

  function typeParamNames(params: ts.NodeArray<ts.TypeParameterDeclaration> | undefined): Set<string> {
    const out = new Set<string>();
    if (!params) return out;
    for (const p of params) out.add(p.name.text);
    return out;
  }

  function visitDecorators(node: ts.Node): void {
    if (!ts.canHaveDecorators(node)) return;
    const decorators = ts.getDecorators(node);
    if (!decorators) return;
    for (const decorator of decorators) visit(decorator, false);
  }

  function visitFunctionLike(
    node:
      | ts.FunctionDeclaration
      | ts.FunctionExpression
      | ts.ArrowFunction
      | ts.MethodDeclaration
      | ts.ConstructorDeclaration
      | ts.GetAccessorDeclaration
      | ts.SetAccessorDeclaration,
  ): void {
    const tScope = typeParamNames(node.typeParameters);
    const vScope = new Set<string>();
    if (ts.isFunctionExpression(node) && node.name) {
      vScope.add(node.name.text);
    }
    for (const p of node.parameters) {
      collectBindingNames(p.name, vScope);
    }
    if (node.body) {
      ts.forEachChild(node.body, (child) => collectHoistedVars(child, vScope));
    }

    withTypeScope(tScope, () => {
      if (node.typeParameters) {
        for (const tp of node.typeParameters) visit(tp, true);
      }
      if (
        (ts.isMethodDeclaration(node) || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) &&
        ts.isComputedPropertyName(node.name)
      ) {
        visit(node.name.expression, false);
      }
      // Decorator expressions sit outside the parameter scope, so record their
      // references here as well as in the Parameter branch below.
      visitDecorators(node);
      for (const p of node.parameters) visitDecorators(p);
      withValScope(vScope, () => {
        for (const p of node.parameters) visit(p, false);
        if (node.type) visit(node.type, true);
        if (node.body) visit(node.body, false);
      });
    });
  }

  function visit(node: ts.Node, inType: boolean): void {
    if (ts.isJsxElement(node) || ts.isJsxSelfClosingElement(node) || ts.isJsxFragment(node)) {
      hasJsx = true;
    }

    // MetaProperty: import.meta, new.target -> no free identifier reference
    if (ts.isMetaProperty(node)) {
      return;
    }

    // NamedTupleMember: [label: Type] -> visit type only
    if (ts.isNamedTupleMember(node)) {
      visit(node.type, true);
      return;
    }

    // TypePredicateNode: x is Foo -> visit type only
    if (ts.isTypePredicateNode(node)) {
      if (node.type) visit(node.type, true);
      return;
    }

    // TypeQueryNode: typeof X -> visit exprName in type position
    if (ts.isTypeQueryNode(node)) {
      visitEntityName(node.exprName, true);
      if (node.typeArguments) {
        for (const ta of node.typeArguments) visit(ta, true);
      }
      return;
    }

    // MappedTypeNode: { [K in Keys]: V } -> K is type-scoped
    if (ts.isMappedTypeNode(node)) {
      const tScope = new Set<string>([node.typeParameter.name.text]);
      if (node.typeParameter.constraint) visit(node.typeParameter.constraint, true);
      withTypeScope(tScope, () => {
        if (node.nameType) visit(node.nameType, true);
        if (node.type) visit(node.type, true);
      });
      return;
    }

    // InferTypeNode: infer R -> R is type-scoped
    if (ts.isInferTypeNode(node)) {
      if (node.typeParameter.constraint) visit(node.typeParameter.constraint, true);
      return;
    }

    // ConditionalTypeNode: A extends B ? C : D -> infer names from B are scoped in C
    if (ts.isConditionalTypeNode(node)) {
      visit(node.checkType, true);
      visit(node.extendsType, true);
      const inferred = new Set<string>();
      collectInferNames(node.extendsType, inferred);
      withTypeScope(inferred, () => visit(node.trueType, true));
      visit(node.falseType, true);
      return;
    }

    // Type-only declarations: entire subtree is in type position with typeParameters scoped
    if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
      const tScope = typeParamNames(node.typeParameters);
      withTypeScope(tScope, () => {
        ts.forEachChild(node, (child) => {
          if (child === node.name) return;
          visit(child, true);
        });
      });
      return;
    }

    // FunctionType / ConstructorType: scope its own typeParameters
    if (ts.isFunctionTypeNode(node) || ts.isConstructorTypeNode(node)) {
      const tScope = typeParamNames(node.typeParameters);
      withTypeScope(tScope, () => {
        ts.forEachChild(node, (child) => visit(child, true));
      });
      return;
    }

    // Any other TypeNode puts its subtree in type position
    if (ts.isTypeNode(node)) {
      ts.forEachChild(node, (child) => visit(child, true));
      return;
    }

    if (ts.isTypeParameterDeclaration(node)) {
      if (node.constraint) visit(node.constraint, true);
      if (node.default) visit(node.default, true);
      return;
    }

    // Function-like scopes
    if (
      ts.isFunctionDeclaration(node) ||
      ts.isFunctionExpression(node) ||
      ts.isArrowFunction(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isConstructorDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node)
    ) {
      visitFunctionLike(node);
      return;
    }

    // Class scopes
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const tScope = typeParamNames(node.typeParameters);
      const vScope = new Set<string>();
      if (ts.isClassExpression(node) && node.name) {
        vScope.add(node.name.text);
      }
      withTypeScope(tScope, () => {
        withValScope(vScope, () => {
          ts.forEachChild(node, (child) => {
            if (child === node.name) return;
            visit(child, inType);
          });
        });
      });
      return;
    }

    // Block scope
    if (ts.isBlock(node)) {
      const bScope = new Set<string>();
      collectBlockBindings(node.statements, bScope);
      withValScope(bScope, () => {
        for (const s of node.statements) visit(s, false);
      });
      return;
    }

    // CaseBlock scope
    if (ts.isCaseBlock(node)) {
      const bScope = new Set<string>();
      for (const clause of node.clauses) {
        collectBlockBindings(clause.statements, bScope);
      }
      withValScope(bScope, () => {
        for (const clause of node.clauses) visit(clause, false);
      });
      return;
    }

    // For / ForIn / ForOf scopes
    if (ts.isForStatement(node)) {
      const lScope = new Set<string>();
      if (
        node.initializer &&
        ts.isVariableDeclarationList(node.initializer) &&
        (node.initializer.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !== 0
      ) {
        for (const decl of node.initializer.declarations) collectBindingNames(decl.name, lScope);
      }
      withValScope(lScope, () => {
        if (node.initializer) visit(node.initializer, false);
        if (node.condition) visit(node.condition, false);
        if (node.incrementor) visit(node.incrementor, false);
        visit(node.statement, false);
      });
      return;
    }
    if (ts.isForInStatement(node) || ts.isForOfStatement(node)) {
      const lScope = new Set<string>();
      if (
        ts.isVariableDeclarationList(node.initializer) &&
        (node.initializer.flags & (ts.NodeFlags.Let | ts.NodeFlags.Const | ts.NodeFlags.Using)) !== 0
      ) {
        for (const decl of node.initializer.declarations) collectBindingNames(decl.name, lScope);
      }
      visit(node.expression, false);
      withValScope(lScope, () => {
        visit(node.initializer, false);
        visit(node.statement, false);
      });
      return;
    }

    // CatchClause scope
    if (ts.isCatchClause(node)) {
      const cScope = new Set<string>();
      if (node.variableDeclaration) {
        collectBindingNames(node.variableDeclaration.name, cScope);
      }
      withValScope(cScope, () => {
        if (node.variableDeclaration) visit(node.variableDeclaration, false);
        visit(node.block, false);
      });
      return;
    }

    // Property access: obj.prop -> visit obj, skip .prop
    if (ts.isPropertyAccessExpression(node)) {
      visit(node.expression, inType);
      return;
    }

    // Qualified name in type position: A.B -> visit left (A), skip right (.B)
    if (ts.isQualifiedName(node)) {
      visit(node.left, inType);
      return;
    }

    // JSX opening/self-closing/closing tags
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      visitJsxTag(node.tagName);
      if (node.typeArguments) {
        for (const ta of node.typeArguments) visit(ta, true);
      }
      visit(node.attributes, false);
      return;
    }
    if (ts.isJsxClosingElement(node)) {
      return;
    }
    if (ts.isJsxAttribute(node)) {
      if (node.initializer) visit(node.initializer, false);
      return;
    }

    // Object literal property assignment: { key: val } -> skip identifier key, visit computed key & val
    if (ts.isPropertyAssignment(node)) {
      if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, false);
      visit(node.initializer, inType);
      return;
    }
    if (ts.isShorthandPropertyAssignment(node)) {
      recordVal(node.name.text);
      if (node.objectAssignmentInitializer) visit(node.objectAssignmentInitializer, false);
      return;
    }

    // Property/method signatures & property declarations
    if (ts.isPropertyDeclaration(node) || ts.isPropertySignature(node) || ts.isMethodSignature(node)) {
      const tScope = ts.isMethodSignature(node) ? typeParamNames(node.typeParameters) : new Set<string>();
      withTypeScope(tScope, () => {
        if (node.name && ts.isComputedPropertyName(node.name)) visit(node.name.expression, false);
        ts.forEachChild(node, (child) => {
          if (child === node.name) return;
          visit(child, inType);
        });
      });
      return;
    }

    // Variable / parameter / binding / enum declarations: skip their own declared name
    if (ts.isVariableDeclaration(node)) {
      visitBindingDefaults(node.name);
      if (node.type) visit(node.type, true);
      if (node.initializer) visit(node.initializer, false);
      return;
    }
    if (ts.isParameter(node)) {
      visitDecorators(node);
      visitBindingDefaults(node.name);
      if (node.type) visit(node.type, true);
      if (node.initializer) visit(node.initializer, false);
      return;
    }
    if (ts.isBindingElement(node)) {
      if (node.propertyName && ts.isComputedPropertyName(node.propertyName)) {
        visit(node.propertyName.expression, false);
      }
      visitBindingDefaults(node.name);
      if (node.initializer) visit(node.initializer, false);
      return;
    }
    if (ts.isEnumDeclaration(node)) {
      ts.forEachChild(node, (child) => {
        if (child === node.name) return;
        visit(child, inType);
      });
      return;
    }
    if (ts.isEnumMember(node)) {
      if (ts.isComputedPropertyName(node.name)) visit(node.name.expression, false);
      if (node.initializer) visit(node.initializer, false);
      return;
    }

    // Labels
    if (ts.isLabeledStatement(node)) {
      visit(node.statement, inType);
      return;
    }
    if (ts.isBreakOrContinueStatement(node)) {
      return;
    }

    // Export { a, b as c } (local re-export)
    if (ts.isExportDeclaration(node)) {
      if (!node.moduleSpecifier && node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          const local = (el.propertyName ?? el.name).text;
          if (node.isTypeOnly || el.isTypeOnly) recordType(local);
          else recordVal(local);
        }
      }
      return;
    }

    if (ts.isIdentifier(node)) {
      if (inType) recordType(node.text);
      else recordVal(node.text);
      return;
    }

    ts.forEachChild(node, (child) => visit(child, inType));
  }

  function visitEntityName(name: ts.EntityName, inType: boolean): void {
    if (ts.isIdentifier(name)) {
      if (inType) recordType(name.text);
      else recordVal(name.text);
    } else {
      visitEntityName(name.left, inType);
    }
  }

  function visitJsxTag(tag: ts.JsxTagNameExpression): void {
    if (ts.isIdentifier(tag)) {
      // Lowercase JSX tags are HTML/SVG intrinsic elements, not JS identifiers.
      if (!/^[a-z]/.test(tag.text)) {
        recordVal(tag.text);
      }
    } else {
      visit(tag, false);
    }
  }

  function visitBindingDefaults(name: ts.BindingName): void {
    if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const el of name.elements) {
        if (ts.isBindingElement(el)) visit(el, false);
      }
    }
  }

  visit(rootNode, false);
  return { valueRefs, typeRefs, hasJsx };
}

function analyzeStatements(source: string, filePath: string): { sf: ts.SourceFile; infos: TopLevelInfo[] } {
  const sf = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true, scriptKindFromPath(filePath));
  const infos: TopLevelInfo[] = [];

  for (let index = 0; index < sf.statements.length; index++) {
    const stmt = sf.statements[index]!;
    const text = source.slice(stmt.getStart(sf), stmt.getEnd());
    const definedNames = new Set<string>();
    const exportedNames = new Set<string>();
    const valueExportedNames = new Set<string>();
    const namedExports: NamedExportItem[] = [];
    const importBindings: ImportBinding[] = [];
    let isImport = false;
    let isSideEffectImport = false;
    let isExportFrom = false;
    let isTypeOnlyStmt = false;
    let isTearImport = false;
    let specifier: string | undefined;
    let isTestDefault = false;
    const declarators: VariableDeclaratorInfo[] = [];

    if (ts.isImportDeclaration(stmt)) {
      isImport = true;
      specifier = ts.isStringLiteral(stmt.moduleSpecifier) ? stmt.moduleSpecifier.text : undefined;
      isTearImport = specifier !== undefined && isTearPackage(specifier);
      const clause = stmt.importClause;
      if (!clause) {
        isSideEffectImport = true;
      } else {
        isTypeOnlyStmt = clause.isTypeOnly;
        if (clause.name) {
          definedNames.add(clause.name.text);
          importBindings.push({
            localName: clause.name.text,
            importedName: "default",
            kind: "default",
            isTypeOnly: clause.isTypeOnly,
          });
        }
        if (clause.namedBindings) {
          if (ts.isNamespaceImport(clause.namedBindings)) {
            const local = clause.namedBindings.name.text;
            definedNames.add(local);
            importBindings.push({
              localName: local,
              importedName: "*",
              kind: "namespace",
              isTypeOnly: clause.isTypeOnly,
            });
          } else if (ts.isNamedImports(clause.namedBindings)) {
            for (const el of clause.namedBindings.elements) {
              const local = el.name.text;
              const imported = (el.propertyName ?? el.name).text;
              definedNames.add(local);
              importBindings.push({
                localName: local,
                importedName: imported,
                kind: "named",
                isTypeOnly: clause.isTypeOnly || el.isTypeOnly,
              });
            }
          }
        }
      }
      infos.push({
        index,
        stmt,
        text,
        definedNames,
        exportedNames,
        valueExportedNames,
        namedExports,
        isImport,
        isSideEffectImport,
        isExportFrom,
        isTypeOnlyStmt,
        isTearImport,
        specifier,
        importBindings,
        valueRefs: new Set(),
        typeRefs: new Set(),
        hasJsx: false,
        isTestDefault,
        declarators,
      });
      continue;
    }

    if (ts.isExportDeclaration(stmt)) {
      isTypeOnlyStmt = stmt.isTypeOnly;
      if (stmt.moduleSpecifier && ts.isStringLiteral(stmt.moduleSpecifier)) {
        isExportFrom = true;
        specifier = stmt.moduleSpecifier.text;
        isTearImport = isTearPackage(specifier);
      }
      if (stmt.exportClause && ts.isNamedExports(stmt.exportClause)) {
        for (const el of stmt.exportClause.elements) {
          const exportedName = el.name.text;
          const localName = (el.propertyName ?? el.name).text;
          const isTypeOnly = stmt.isTypeOnly || el.isTypeOnly;
          exportedNames.add(exportedName);
          if (!isTypeOnly) valueExportedNames.add(exportedName);
          namedExports.push({ localName, exportedName, isTypeOnly });
        }
      }
    } else if (ts.isExportAssignment(stmt)) {
      exportedNames.add("default");
      valueExportedNames.add("default");
      isTestDefault = isCallNamed(stmt.expression, ["test"]);
    } else if (ts.isVariableStatement(stmt)) {
      const exp = hasExportModifier(stmt);
      const isDeclare =
        ts.canHaveModifiers(stmt) &&
        (ts.getModifiers(stmt)?.some((m) => m.kind === ts.SyntaxKind.DeclareKeyword) ?? false);
      const listFlags = stmt.declarationList.flags;
      // AwaitUsing is Const|Using, so it and Using must be checked before Const.
      const kind: VariableDeclaratorInfo["kind"] =
        (listFlags & ts.NodeFlags.AwaitUsing) === ts.NodeFlags.AwaitUsing
          ? "await using"
          : (listFlags & ts.NodeFlags.Using) !== 0
            ? "using"
            : (listFlags & ts.NodeFlags.Const) !== 0
              ? "const"
              : (listFlags & ts.NodeFlags.Let) !== 0
                ? "let"
                : "var";
      for (let declIndex = 0; declIndex < stmt.declarationList.declarations.length; declIndex++) {
        const decl = stmt.declarationList.declarations[declIndex]!;
        const names = new Set<string>();
        collectBindingNames(decl.name, names);
        for (const n of names) {
          definedNames.add(n);
          if (exp) {
            exportedNames.add(n);
            valueExportedNames.add(n);
          }
        }
        const refs = collectRefs(decl);
        declarators.push({
          index: declIndex,
          boundNames: names,
          text: source.slice(decl.getStart(sf), decl.getEnd()),
          kind,
          isExported: exp,
          isDeclare,
          valueRefs: refs.valueRefs,
          typeRefs: refs.typeRefs,
          hasJsx: refs.hasJsx,
        });
      }
    } else if (ts.isFunctionDeclaration(stmt) || ts.isClassDeclaration(stmt)) {
      const exp = hasExportModifier(stmt);
      const def = hasDefaultModifier(stmt);
      if (stmt.name) {
        definedNames.add(stmt.name.text);
        if (exp && !def) {
          exportedNames.add(stmt.name.text);
          valueExportedNames.add(stmt.name.text);
        }
      }
      if (def) {
        exportedNames.add("default");
        valueExportedNames.add("default");
      }
    } else if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) {
      isTypeOnlyStmt = true;
      definedNames.add(stmt.name.text);
      if (hasExportModifier(stmt)) exportedNames.add(stmt.name.text);
    } else if (ts.isEnumDeclaration(stmt)) {
      definedNames.add(stmt.name.text);
      if (hasExportModifier(stmt)) {
        exportedNames.add(stmt.name.text);
        valueExportedNames.add(stmt.name.text);
      }
    } else if (ts.isModuleDeclaration(stmt) && ts.isIdentifier(stmt.name)) {
      definedNames.add(stmt.name.text);
      if (hasExportModifier(stmt)) {
        exportedNames.add(stmt.name.text);
        valueExportedNames.add(stmt.name.text);
      }
    }

    const { valueRefs, typeRefs, hasJsx } = collectRefs(stmt);
    infos.push({
      index,
      stmt,
      text,
      definedNames,
      exportedNames,
      valueExportedNames,
      namedExports,
      isImport,
      isSideEffectImport,
      isExportFrom,
      isTypeOnlyStmt,
      isTearImport,
      specifier,
      importBindings,
      valueRefs,
      typeRefs,
      hasJsx,
      isTestDefault,
      declarators,
    });
  }

  return { sf, infos };
}

function buildDefMap(infos: readonly TopLevelInfo[]): Map<string, number[]> {
  const map = new Map<string, number[]>();
  for (const info of infos) {
    for (const name of info.definedNames) {
      let arr = map.get(name);
      if (!arr) {
        arr = [];
        map.set(name, arr);
      }
      arr.push(info.index);
    }
  }
  return map;
}

function activeDeclarators(
  info: TopLevelInfo,
  needed: ReadonlyMap<number, ReadonlySet<number>>,
): VariableDeclaratorInfo[] {
  const set = needed.get(info.index);
  if (!set || set.size === 0) return info.declarators;
  return info.declarators.filter((d) => set.has(d.index));
}

function formatVariableDeclarator(decl: VariableDeclaratorInfo): string {
  const exportPrefix = decl.isExported ? "export " : "";
  const declarePrefix = decl.isDeclare ? "declare " : "";
  return `${exportPrefix}${declarePrefix}${decl.kind} ${decl.text};`;
}

function findExportStar(infos: readonly TopLevelInfo[]): TopLevelInfo | undefined {
  return infos.find((info) => {
    if (!ts.isExportDeclaration(info.stmt)) return false;
    return !info.stmt.exportClause && !info.stmt.isTypeOnly;
  });
}

function exportStarError(filePath: string, info: TopLevelInfo): Error {
  const fromClause = info.specifier !== undefined ? ` from ${JSON.stringify(info.specifier)}` : "";
  return new Error(
    `${filePath}: export *${fromClause} cannot be split to find mount; use a named re-export such as export { mount } from "./impl" instead`,
  );
}

function isRelativeSpecifier(specifier: string): boolean {
  return (
    specifier === "." ||
    specifier === ".." ||
    specifier.startsWith("./") ||
    specifier.startsWith("../")
  );
}

function rewriteSpecifier(specifier: string, fileDir: string, relativeOut?: Set<string>): string {
  if (isRelativeSpecifier(specifier)) {
    const abs = resolve(fileDir, specifier).replaceAll("\\", "/");
    relativeOut?.add(abs);
    return abs;
  }
  return specifier;
}

const HOST_RESOLVE_EXTS = [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"] as const;
const HOST_RESOLVE_INDEXES = ["index.ts", "index.tsx", "index.mts", "index.js", "index.jsx", "index.mjs"] as const;

function isExistingFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

/**
 * Rewrites a relative specifier in `extractHostSlice` to an extension-resolved `file://` URL
 * so Node 26 ESM (which rejects extensionless imports and Windows drive letters) loads it cleanly.
 */
function rewriteHostSpecifier(specifier: string, fileDir: string): string {
  if (!isRelativeSpecifier(specifier)) return specifier;
  const base = resolve(fileDir, specifier);
  let resolved = base;
  if (!isExistingFile(base)) {
    let found: string | undefined;
    for (const ext of HOST_RESOLVE_EXTS) {
      const candidate = base + ext;
      if (isExistingFile(candidate)) {
        found = candidate;
        break;
      }
    }
    if (found === undefined) {
      for (const idx of HOST_RESOLVE_INDEXES) {
        const candidate = join(base, idx);
        if (isExistingFile(candidate)) {
          found = candidate;
          break;
        }
      }
    }
    if (found !== undefined) resolved = found;
  }
  return pathToFileURL(resolved).href;
}

function formatImport(
  specifier: string,
  bindings: readonly ImportBinding[],
  forceTypeOnly: boolean,
): string {
  if (bindings.length === 0) return "";
  const allType = forceTypeOnly || bindings.every((b) => b.isTypeOnly);
  const def = bindings.find((b) => b.kind === "default");
  const ns = bindings.find((b) => b.kind === "namespace");
  const named = bindings.filter((b) => b.kind === "named");

  if (def && (allType || def.isTypeOnly) && (ns || named.length > 0)) {
    const rest = formatImport(
      specifier,
      bindings.filter((b) => b.kind !== "default"),
      forceTypeOnly,
    );
    return `import type ${def.localName} from ${JSON.stringify(specifier)};\n${rest}`;
  }
  const parts: string[] = [];
  if (def) parts.push(def.localName);
  if (ns) parts.push(`* as ${ns.localName}`);
  if (named.length > 0) {
    const items = named.map((b) => {
      const typePrefix = !allType && b.isTypeOnly ? "type " : "";
      return b.importedName === b.localName
        ? `${typePrefix}${b.localName}`
        : `${typePrefix}${b.importedName} as ${b.localName}`;
    });
    parts.push(`{ ${items.join(", ")} }`);
  }
  const typeKw = allType ? "type " : "";
  return `import ${typeKw}${parts.join(", ")} from ${JSON.stringify(specifier)};`;
}

function formatNamedExport(
  items: readonly NamedExportItem[],
  specifier?: string,
): string {
  if (items.length === 0) return "";
  const allType = items.every((it) => it.isTypeOnly);
  const formatted = items.map((it) => {
    const typePrefix = !allType && it.isTypeOnly ? "type " : "";
    return it.localName === it.exportedName
      ? `${typePrefix}${it.exportedName}`
      : `${typePrefix}${it.localName} as ${it.exportedName}`;
  });
  const typeKw = allType ? "type " : "";
  const fromClause = specifier !== undefined ? ` from ${JSON.stringify(specifier)}` : "";
  return `export ${typeKw}{ ${formatted.join(", ")} }${fromClause};`;
}

export interface ComponentAnalysis {
  hasMount: boolean;
  hasTestDefault: boolean;
}

/** Inspects a `*.tear.tsx` / `*.tear.jsx` file via TypeScript AST without running it. */
export function analyzeComponentSource(source: string, filePath: string): ComponentAnalysis {
  const { infos } = analyzeStatements(source, filePath);
  const hasMount = infos.some((i) => !i.isTypeOnlyStmt && i.valueExportedNames.has("mount"));
  if (!hasMount) {
    const star = findExportStar(infos);
    if (star) throw exportStarError(filePath, star);
  }
  return {
    hasMount,
    hasTestDefault: infos.some((i) => i.isTestDefault),
  };
}

export interface BrowserSlice {
  code: string;
  relativeFiles: string[];
}

/**
 * Extracts the browser-only slice of a `*.tear.tsx` / `*.tear.jsx` file: keeps `mount`,
 * all non-`@tear/*` side-effect imports (CSS, etc.), and only the declarations, components,
 * types, and imports transitively referenced by `mount`. Relative imports are rewritten to
 * forward-slash absolute paths; runtime `@tear/*` imports are stripped cleanly (type-only
 * `@tear/*` imports such as `MountContext` are emitted as `import type`).
 */
export function extractBrowserSlice(source: string, filePath: string): BrowserSlice {
  const { sf, infos } = analyzeStatements(source, filePath);
  const defMap = buildDefMap(infos);
  const fileDir = dirname(resolve(filePath));

  const mountRoots = infos.filter((i) => !i.isTypeOnlyStmt && i.valueExportedNames.has("mount"));
  if (mountRoots.length === 0) {
    const star = findExportStar(infos);
    if (star) throw exportStarError(filePath, star);
    throw new Error(`${filePath}: export function mount(root: HTMLElement, ctx: MountContext) { ... } (it runs in the page)`);
  }

  const kept = new Set<number>();
  const neededDeclarators = new Map<number, Set<number>>();
  const queue: number[] = [];
  const enqueue = (idx: number, declaratorIndex?: number) => {
    if (declaratorIndex !== undefined) {
      let set = neededDeclarators.get(idx);
      if (!set) {
        set = new Set<number>();
        neededDeclarators.set(idx, set);
      }
      const isNew = !set.has(declaratorIndex);
      set.add(declaratorIndex);
      if (!kept.has(idx)) {
        kept.add(idx);
        queue.push(idx);
      } else if (isNew) {
        queue.push(idx);
      }
      return;
    }
    if (!kept.has(idx)) {
      kept.add(idx);
      queue.push(idx);
    }
  };
  const enqueueName = (name: string) => {
    for (const defIdx of defMap.get(name) ?? []) {
      const defInfo = infos[defIdx]!;
      if (defInfo.declarators.length === 0) {
        enqueue(defIdx);
        continue;
      }
      let matched = false;
      for (const decl of defInfo.declarators) {
        if (decl.boundNames.has(name)) {
          matched = true;
          enqueue(defIdx, decl.index);
        }
      }
      if (!matched) enqueue(defIdx);
    }
  };

  for (const root of mountRoots) {
    if (root.declarators.length === 0) {
      enqueue(root.index);
      continue;
    }
    let matched = false;
    for (const decl of root.declarators) {
      if (decl.boundNames.has("mount")) {
        matched = true;
        enqueue(root.index, decl.index);
      }
    }
    if (!matched) enqueue(root.index);
  }
  // Keep all non-@tear/* side-effect imports (e.g. CSS stylesheets).
  for (const info of infos) {
    if (info.isSideEffectImport && !info.isTearImport) {
      enqueue(info.index);
    }
  }

  let anyJsx = false;
  while (queue.length > 0) {
    const idx = queue.shift()!;
    const info = infos[idx]!;
    if (info.declarators.length > 0) {
      if (activeDeclarators(info, neededDeclarators).some((d) => d.hasJsx)) anyJsx = true;
    } else if (info.hasJsx) {
      anyJsx = true;
    }
    if (info.isImport) continue;
    if (!info.isExportFrom && info.namedExports.length > 0) {
      for (const item of info.namedExports) {
        if (item.exportedName === "mount") {
          enqueueName(item.localName);
        }
      }
      continue;
    }
    if (info.declarators.length > 0) {
      for (const decl of activeDeclarators(info, neededDeclarators)) {
        for (const ref of decl.valueRefs) enqueueName(ref);
        for (const ref of decl.typeRefs) enqueueName(ref);
      }
      continue;
    }
    for (const ref of info.valueRefs) enqueueName(ref);
    for (const ref of info.typeRefs) enqueueName(ref);
  }

  // If JSX is present in the browser slice, keep any React import for classic JSX runtimes.
  if (anyJsx) {
    for (const defIdx of defMap.get("React") ?? []) {
      if (infos[defIdx]!.isImport) enqueue(defIdx);
    }
  }

  const allValueRefs = new Set<string>();
  const allTypeRefs = new Set<string>();
  for (const idx of kept) {
    const info = infos[idx]!;
    if (info.isImport) continue;
    if (!info.isExportFrom && info.namedExports.length > 0) {
      for (const item of info.namedExports) {
        if (item.exportedName === "mount") {
          if (item.isTypeOnly) allTypeRefs.add(item.localName);
          else allValueRefs.add(item.localName);
        }
      }
      continue;
    }
    if (info.declarators.length > 0) {
      for (const decl of activeDeclarators(info, neededDeclarators)) {
        for (const r of decl.valueRefs) allValueRefs.add(r);
        for (const r of decl.typeRefs) allTypeRefs.add(r);
      }
      continue;
    }
    for (const r of info.valueRefs) allValueRefs.add(r);
    for (const r of info.typeRefs) allTypeRefs.add(r);
  }
  if (anyJsx && defMap.has("React")) {
    allValueRefs.add("React");
  }

  const relativeFiles = new Set<string>();
  const out: string[] = [];

  for (const info of infos) {
    if (!kept.has(info.index)) continue;
    if (info.isImport) {
      if (info.specifier === undefined) continue;
      if (info.isSideEffectImport) {
        if (info.isTearImport) continue;
        const spec = rewriteSpecifier(info.specifier, fileDir, relativeFiles);
        out.push(`import ${JSON.stringify(spec)};`);
        continue;
      }
      if (info.isTearImport) {
        for (const b of info.importBindings) {
          if (allValueRefs.has(b.localName) && !b.isTypeOnly) {
            throw new Error(
              `${filePath}: mount() cannot use runtime value "${b.localName}" from "${info.specifier}" (only browser-safe code and types may reach the page)`,
            );
          }
        }
        const typeUsed = info.importBindings.filter((b) => allTypeRefs.has(b.localName));
        if (typeUsed.length > 0) {
          out.push(formatImport(info.specifier, typeUsed, true));
        }
        continue;
      }
      const used = info.importBindings.filter((b) => allValueRefs.has(b.localName) || allTypeRefs.has(b.localName));
      if (used.length > 0) {
        const spec = rewriteSpecifier(info.specifier, fileDir, relativeFiles);
        const pruned = used.map((b) => ({
          ...b,
          isTypeOnly: b.isTypeOnly || (!allValueRefs.has(b.localName) && allTypeRefs.has(b.localName)),
        }));
        out.push(formatImport(spec, pruned, false));
      }
      continue;
    }

    if (info.namedExports.length > 0) {
      const filtered = info.namedExports.filter((e) => e.exportedName === "mount");
      if (filtered.length > 0) {
        const spec =
          info.isExportFrom && info.specifier !== undefined
            ? rewriteSpecifier(info.specifier, fileDir, relativeFiles)
            : undefined;
        out.push(formatNamedExport(filtered, spec));
      }
      continue;
    }

    if (info.isExportFrom && info.specifier !== undefined) {
      const spec = rewriteSpecifier(info.specifier, fileDir, relativeFiles);
      const stmt = info.stmt as ts.ExportDeclaration;
      const modNode = stmt.moduleSpecifier!;
      const relStart = modNode.getStart(sf) - stmt.getStart(sf);
      const relEnd = modNode.getEnd() - stmt.getStart(sf);
      const rewritten = info.text.slice(0, relStart) + JSON.stringify(spec) + info.text.slice(relEnd);
      out.push(rewritten);
      continue;
    }

    if (info.declarators.length > 0) {
      for (const decl of activeDeclarators(info, neededDeclarators)) {
        out.push(formatVariableDeclarator(decl));
      }
      continue;
    }

    out.push(info.text);
  }

  return {
    code: out.join("\n") + "\n",
    relativeFiles: [...relativeFiles],
  };
}

export interface HostSlice {
  code: string;
}

/**
 * Extracts the host/discovery slice of a `*.tear.tsx` / `*.tear.jsx` file: keeps `default`
 * (`test(...)`, and with it the hosts) plus only its transitively referenced declarations,
 * types, and imports, stripping `mount`, UI-only imports (React, components, Vite aliases), and
 * side-effect CSS imports so Bun discovery and host processes never execute DOM-only
 * module-level code. Relative imports are rewritten to forward-slash absolute paths.
 */
export function extractHostSlice(source: string, filePath: string): HostSlice {
  const { sf, infos } = analyzeStatements(source, filePath);
  const defMap = buildDefMap(infos);
  const fileDir = dirname(resolve(filePath));

  // Exclude mount-only statements and all side-effect imports (CSS, etc.).
  const excluded = new Set<number>();
  for (const info of infos) {
    if (info.isSideEffectImport) {
      excluded.add(info.index);
      continue;
    }
    if (
      !info.isImport &&
      info.exportedNames.size > 0 &&
      [...info.exportedNames].every((n) => n === "mount")
    ) {
      excluded.add(info.index);
    }
  }

  const wantedExports = new Set<string>(["default"]);

  const kept = new Set<number>();
  const neededDeclarators = new Map<number, Set<number>>();
  const queue: number[] = [];
  const enqueue = (idx: number, declaratorIndex?: number) => {
    if (excluded.has(idx)) return;
    if (declaratorIndex !== undefined) {
      let set = neededDeclarators.get(idx);
      if (!set) {
        set = new Set<number>();
        neededDeclarators.set(idx, set);
      }
      const isNew = !set.has(declaratorIndex);
      set.add(declaratorIndex);
      if (!kept.has(idx)) {
        kept.add(idx);
        queue.push(idx);
      } else if (isNew) {
        queue.push(idx);
      }
      return;
    }
    if (!kept.has(idx)) {
      kept.add(idx);
      queue.push(idx);
    }
  };
  const enqueueName = (name: string) => {
    for (const defIdx of defMap.get(name) ?? []) {
      const defInfo = infos[defIdx]!;
      if (defInfo.declarators.length === 0) {
        enqueue(defIdx);
        continue;
      }
      let matched = false;
      for (const decl of defInfo.declarators) {
        if (decl.boundNames.has(name)) {
          matched = true;
          enqueue(defIdx, decl.index);
        }
      }
      if (!matched) enqueue(defIdx);
    }
  };

  for (const info of infos) {
    if (info.isImport) continue;
    if (info.isTestDefault) {
      enqueue(info.index);
      continue;
    }
    for (const exp of info.exportedNames) {
      if (wantedExports.has(exp)) {
        if (info.declarators.length === 0) {
          enqueue(info.index);
        } else {
          let matched = false;
          for (const decl of info.declarators) {
            if (decl.boundNames.has(exp)) {
              matched = true;
              enqueue(info.index, decl.index);
            }
          }
          if (!matched) enqueue(info.index);
        }
        break;
      }
    }
  }

  while (queue.length > 0) {
    const idx = queue.shift()!;
    const info = infos[idx]!;
    if (info.isImport) continue;
    if (!info.isExportFrom && info.namedExports.length > 0) {
      for (const item of info.namedExports) {
        if (item.exportedName !== "mount") {
          enqueueName(item.localName);
        }
      }
      continue;
    }
    if (info.declarators.length > 0) {
      for (const decl of activeDeclarators(info, neededDeclarators)) {
        for (const ref of decl.valueRefs) enqueueName(ref);
        for (const ref of decl.typeRefs) enqueueName(ref);
      }
      continue;
    }
    for (const ref of info.valueRefs) enqueueName(ref);
    for (const ref of info.typeRefs) enqueueName(ref);
  }

  const allValueRefs = new Set<string>();
  const allTypeRefs = new Set<string>();
  for (const idx of kept) {
    const info = infos[idx]!;
    if (info.isImport) continue;
    if (!info.isExportFrom && info.namedExports.length > 0) {
      for (const item of info.namedExports) {
        if (item.exportedName !== "mount") {
          if (item.isTypeOnly) allTypeRefs.add(item.localName);
          else allValueRefs.add(item.localName);
        }
      }
      continue;
    }
    if (info.declarators.length > 0) {
      for (const decl of activeDeclarators(info, neededDeclarators)) {
        for (const r of decl.valueRefs) allValueRefs.add(r);
        for (const r of decl.typeRefs) allTypeRefs.add(r);
      }
      continue;
    }
    for (const r of info.valueRefs) allValueRefs.add(r);
    for (const r of info.typeRefs) allTypeRefs.add(r);
  }

  const out: string[] = [];
  for (const info of infos) {
    if (!kept.has(info.index)) continue;
    if (info.isImport) {
      if (info.specifier === undefined) continue;
      const used = info.importBindings.filter((b) => allValueRefs.has(b.localName) || allTypeRefs.has(b.localName));
      if (used.length > 0) {
        const spec = rewriteHostSpecifier(info.specifier, fileDir);
        const pruned = used.map((b) => ({
          ...b,
          isTypeOnly: b.isTypeOnly || (!allValueRefs.has(b.localName) && allTypeRefs.has(b.localName)),
        }));
        out.push(formatImport(spec, pruned, false));
      }
      continue;
    }
    if (info.namedExports.length > 0) {
      const filtered = info.namedExports.filter((e) => e.exportedName !== "mount");
      if (filtered.length > 0) {
        const spec =
          info.isExportFrom && info.specifier !== undefined
            ? rewriteHostSpecifier(info.specifier, fileDir)
            : undefined;
        out.push(formatNamedExport(filtered, spec));
      }
      continue;
    }
    if (info.isExportFrom && info.specifier !== undefined) {
      const spec = rewriteHostSpecifier(info.specifier, fileDir);
      const stmt = info.stmt as ts.ExportDeclaration;
      const modNode = stmt.moduleSpecifier!;
      const relStart = modNode.getStart(sf) - stmt.getStart(sf);
      const relEnd = modNode.getEnd() - stmt.getStart(sf);
      const rewritten = info.text.slice(0, relStart) + JSON.stringify(spec) + info.text.slice(relEnd);
      out.push(rewritten);
      continue;
    }
    if (info.declarators.length > 0) {
      for (const decl of activeDeclarators(info, neededDeclarators)) {
        out.push(formatVariableDeclarator(decl));
      }
      continue;
    }
    out.push(info.text);
  }

  return { code: out.join("\n") + "\n" };
}

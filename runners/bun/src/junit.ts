/**
 * Linear, dependency-free XML/CDATA JUnit parser for Bun's `--reporter=junit` output.
 *
 * Tracks the real outer-to-inner `<testsuite>` nesting stack (dropping the root file
 * suite) so nested `describe("outer", () => describe("inner", ...))` blocks are
 * synthesized in their true hierarchy, and handles quoted `>` attributes, split CDATA
 * sections (including `</testcase>` inside CDATA), self-closing `<failure/>`, `<error>`,
 * `<skipped message="TODO"/>`, and out-of-range numeric XML entities safely.
 */

export type JUnitCaseStatus = "pass" | "fail" | "skip" | "todo";

export interface JUnitTestCase {
  readonly name: string;
  readonly classname: string;
  /** Outer-to-inner `describe()` suite names (excluding the root file `<testsuite>`). */
  readonly suites: readonly string[];
  readonly time: number;
  readonly status: JUnitCaseStatus;
  readonly failureType?: string;
  readonly failureMessage?: string;
  readonly failureBody?: string;
}

export interface JUnitParseResult {
  readonly cases: readonly JUnitTestCase[];
}

export function decodeXmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g, (_match, ent: string) => {
    switch (ent) {
      case "amp":
        return "&";
      case "lt":
        return "<";
      case "gt":
        return ">";
      case "quot":
        return '"';
      case "apos":
        return "'";
      default: {
        let code = Number.NaN;
        if (ent.startsWith("#x") || ent.startsWith("#X")) {
          code = Number.parseInt(ent.slice(2), 16);
        } else if (ent.startsWith("#")) {
          code = Number.parseInt(ent.slice(1), 10);
        }
        if (Number.isInteger(code) && code >= 0 && code <= 0x10ffff) {
          try {
            return String.fromCodePoint(code);
          } catch {
            return `&${ent};`;
          }
        }
        return `&${ent};`;
      }
    }
  });
}

function parseAttributes(attrText: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const len = attrText.length;
  let i = 0;

  while (i < len) {
    while (i < len && /\s/.test(attrText[i]!)) i++;
    if (i >= len) break;
    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrText[i]!)) i++;
    const name = attrText.slice(nameStart, i);
    if (!name) {
      i++;
      continue;
    }
    while (i < len && /\s/.test(attrText[i]!)) i++;
    if (i >= len || attrText[i] !== "=") continue;
    i++;
    while (i < len && /\s/.test(attrText[i]!)) i++;
    if (i >= len) break;
    const quote = attrText[i];
    if (quote === '"' || quote === "'") {
      i++;
      const valStart = i;
      while (i < len && attrText[i] !== quote) i++;
      attrs[name] = decodeXmlEntities(attrText.slice(valStart, i));
      if (i < len) i++;
    } else {
      const valStart = i;
      while (i < len && !/[\s/>]/.test(attrText[i]!)) i++;
      attrs[name] = decodeXmlEntities(attrText.slice(valStart, i));
    }
  }

  return attrs;
}

function findTagEnd(xml: string, start: number): number {
  const len = xml.length;
  let i = start;
  let quote: string | null = null;
  while (i < len) {
    const ch = xml[i]!;
    if (quote !== null) {
      if (ch === quote) quote = null;
    } else {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") return i;
    }
    i++;
  }
  return -1;
}

interface PendingCase {
  readonly name: string;
  readonly classname: string;
  readonly suites: readonly string[];
  readonly time: number;
  status: JUnitCaseStatus;
  failureType?: string;
  failureMessage?: string;
  failureBodyParts: string[];
  collectingFailureTag: string | null;
}

export function parseJUnitXml(xml: string): JUnitParseResult {
  const cases: JUnitTestCase[] = [];
  const suiteStack: string[] = [];
  let suiteDepth = 0;
  let currentCase: PendingCase | null = null;

  const finalizeCase = (pc: PendingCase): void => {
    const body = pc.failureBodyParts.join("").trim();
    cases.push({
      name: pc.name,
      classname: pc.classname,
      suites: pc.suites,
      time: pc.time,
      status: pc.status,
      ...(pc.failureType !== undefined ? { failureType: pc.failureType } : {}),
      ...(pc.failureMessage !== undefined ? { failureMessage: pc.failureMessage } : {}),
      ...(body.length > 0 ? { failureBody: body } : {}),
    });
  };

  const len = xml.length;
  let i = 0;

  while (i < len) {
    const lt = xml.indexOf("<", i);
    if (lt === -1) {
      if (currentCase?.collectingFailureTag) {
        currentCase.failureBodyParts.push(decodeXmlEntities(xml.slice(i)));
      }
      break;
    }

    if (lt > i && currentCase?.collectingFailureTag) {
      currentCase.failureBodyParts.push(decodeXmlEntities(xml.slice(i, lt)));
    }

    if (xml.startsWith("<![CDATA[", lt)) {
      const end = xml.indexOf("]]>", lt + 9);
      if (end === -1) {
        if (currentCase?.collectingFailureTag) {
          currentCase.failureBodyParts.push(xml.slice(lt + 9));
        }
        break;
      }
      if (currentCase?.collectingFailureTag) {
        currentCase.failureBodyParts.push(xml.slice(lt + 9, end));
      }
      i = end + 3;
      continue;
    }

    if (xml.startsWith("<!--", lt)) {
      const end = xml.indexOf("-->", lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    if (xml.startsWith("<?", lt)) {
      const end = xml.indexOf("?>", lt + 2);
      i = end === -1 ? len : end + 2;
      continue;
    }

    if (xml.startsWith("<!", lt)) {
      const end = findTagEnd(xml, lt + 2);
      i = end === -1 ? len : end + 1;
      continue;
    }

    const gt = findTagEnd(xml, lt + 1);
    if (gt === -1) break;

    const rawTag = xml.slice(lt + 1, gt).trim();
    i = gt + 1;
    if (!rawTag) continue;

    if (rawTag.startsWith("/")) {
      const closeName = rawTag.slice(1).trim().toLowerCase();
      if (currentCase) {
        if (currentCase.collectingFailureTag && closeName === currentCase.collectingFailureTag) {
          currentCase.collectingFailureTag = null;
        } else if (closeName === "testcase") {
          finalizeCase(currentCase);
          currentCase = null;
        }
      } else if (closeName === "testsuite") {
        if (suiteDepth > 1 && suiteStack.length > 0) {
          suiteStack.pop();
        }
        if (suiteDepth > 0) suiteDepth--;
      }
      continue;
    }

    const selfClosing = rawTag.endsWith("/");
    const tagContent = selfClosing ? rawTag.slice(0, -1).trim() : rawTag;
    const spaceIdx = tagContent.search(/\s/);
    const tagName = (spaceIdx === -1 ? tagContent : tagContent.slice(0, spaceIdx)).toLowerCase();
    const attrText = spaceIdx === -1 ? "" : tagContent.slice(spaceIdx + 1);
    const attrs = attrText ? parseAttributes(attrText) : {};

    if (tagName === "testsuite" && currentCase === null) {
      if (!selfClosing) {
        suiteDepth++;
        if (suiteDepth >= 2) {
          suiteStack.push(attrs["name"] ?? "");
        }
      }
      continue;
    }

    if (tagName === "testcase") {
      const parsedTime = Number(attrs["time"] ?? "0");
      const pc: PendingCase = {
        name: attrs["name"] ?? "(unnamed test)",
        classname: attrs["classname"] ?? "",
        suites: suiteStack.filter((s) => s.length > 0),
        time: Number.isFinite(parsedTime) ? parsedTime : 0,
        status: "pass",
        failureBodyParts: [],
        collectingFailureTag: null,
      };
      if (selfClosing) {
        finalizeCase(pc);
      } else {
        currentCase = pc;
      }
      continue;
    }

    if (currentCase !== null) {
      if (tagName === "failure" || tagName === "error") {
        if (currentCase.status !== "fail") {
          currentCase.status = "fail";
          if (attrs["type"] !== undefined) currentCase.failureType = attrs["type"];
          if (attrs["message"] !== undefined) currentCase.failureMessage = attrs["message"];
          if (!selfClosing) {
            currentCase.collectingFailureTag = tagName;
          }
        }
      } else if (tagName === "skipped") {
        if (currentCase.status === "pass") {
          const msg = (attrs["message"] ?? attrs["type"] ?? "").trim().toLowerCase();
          currentCase.status = msg === "todo" ? "todo" : "skip";
        }
      }
    }
  }

  if (currentCase !== null) {
    finalizeCase(currentCase);
  }

  return { cases };
}

/** `js()`'s XMLHttpRequest decodes a response as Chromium does. The expected text is what Chromium reads from a real server sending the same bytes. */
import { afterEach, describe, expect, test } from "bun:test";
import { builtins } from "../../src/builtins/index.ts";
import { js } from "../../src/js/index.ts";
import { drive, ok } from "./helpers.ts";

interface Xhr {
  responseType: string;
  readonly status: number;
  readonly statusText: string;
  readonly responseURL: string;
  readonly response: unknown;
  readonly responseText: string;
  onload: () => void;
  onreadystatechange: () => void;
  readonly readyState: number;
  open(method: string, url: string): void;
  overrideMimeType(mime: string): void;
  abort(): void;
  send(): void;
}
interface Read { ct?: string; as?: string; override?: string; body: number[] }

let open: ReturnType<typeof drive>[] = [];
afterEach(async () => {
  for (const h of open) await h.close();
  open = [];
});

const newXhr = (): Xhr => new (globalThis as unknown as { XMLHttpRequest: new () => Xhr }).XMLHttpRequest();

/** A node whose act runs `start` with a new request, answered by `answer`; gives what `start` logged. */
async function run(start: (xhr: Xhr, log: unknown[]) => void, { ct, body }: Pick<Read, "ct" | "body">): Promise<unknown[]> {
  const log: unknown[] = [];
  const h = drive(
    js<null, "send" | "log">({
      runtime: builtins(),
      start: () => null,
      act: (_app, a) => {
        if (a === "log") return log;
        const xhr = newXhr();
        xhr.open("GET", "http://server.tear.test/");
        start(xhr, log);
        xhr.send();
      },
    }),
    "client",
  );
  open.push(h);
  ok(await h.open());
  ok(await h.act("send"));
  ok(await h.deliver({ conn: "client/0", from: "server", to: "client", kind: "response", status: 200, headers: ct === undefined ? {} : { "content-type": ct }, body: { bytes: Buffer.from(body).toString("base64") } }));
  return ok(await h.act("log")).result as unknown[];
}

/** Checks the text each case gives, as `[case, expected]` pairs. */
async function reads(cases: (readonly [Read, unknown])[]): Promise<void> {
  for (const [c, expected] of cases) {
    const log = await run((xhr, out) => {
      xhr.responseType = c.as ?? "";
      if (c.override !== undefined) xhr.overrideMimeType(c.override);
      xhr.onload = () => {
        let text: unknown;
        try {
          text = xhr.responseText;
        } catch (e) {
          text = (e as Error).name;
        }
        out.push(xhr.response, text);
      };
    }, c);
    const nonText = c.as !== undefined && c.as !== "" && c.as !== "text";
    expect([c, ...log]).toEqual([c, expected, nonText ? "InvalidStateError" : expected]);
  }
}

const latin1 = (s: string) => [...Buffer.from(s, "latin1")];
const le = (s: string) => [...Buffer.from(s, "utf16le")];
const be = (s: string) => [...Buffer.from(s, "utf16le").swap16()];
// "é" in UTF-8. Read as iso-8859-1 it's "Ã©", as windows-1251 "Г©", and as koi8-r "ц╘".
const E = [0xc3, 0xa9];
const XML = '<?xml version="1.0" encoding="iso-8859-1"?>';

describe("js(): XMLHttpRequest text", () => {
  test("is read in the charset of its type", async () => {
    await reads([
      [{ ct: "text/plain; charset=iso-8859-1", body: E }, "Ã©"],
      [{ ct: 'text/plain;Charset="windows-1251"', as: "text", body: E }, "Г©"],
      [{ ct: "text/plain; charset=nope", body: E }, "é"],
      [{ ct: "text/plain", body: E }, "é"],
      [{ body: E }, "é"],
      [{ ct: "text/plain; charset=iso-2022-kr", body: latin1("hello") }, "�"],
      // JSON is always UTF-8.
      [{ ct: "application/json; charset=iso-8859-1", as: "json", body: [0x22, ...E, 0x22] }, "é"],
    ]);
  });

  test("overrideMimeType() replaces the charset, if its type is valid", async () => {
    const ct = "text/plain; charset=windows-1251";
    await reads([
      [{ ct, override: "text/plain; charset=koi8-r", body: E }, "ц╘"],
      [{ ct, override: "text/plain; charset=x-user-defined", body: E }, ""],
      [{ ct, override: "text/plain; charset=nope", body: E }, "é"],
      [{ ct, override: "text/plain", body: E }, "Г©"],
      [{ ct, override: "notamime; charset=koi8-r", body: E }, "Г©"],
      [{ ct, override: "text/plain; charset=koi8-r;", body: E }, "Г©"],
      [{ ct, override: "charset/plain; charset=koi8-r", body: E }, "Г©"],
    ]);
  });

  test("overrideMimeType() is too late once the response is loading", async () => {
    const log = await run((xhr, out) => {
      xhr.onreadystatechange = () => {
        try {
          xhr.overrideMimeType("text/plain; charset=koi8-r");
          out.push(xhr.readyState);
        } catch (e) {
          out.push([xhr.readyState, (e as Error).name]);
        }
      };
      xhr.onload = () => out.push(xhr.responseText);
    }, { ct: "text/plain", body: E });
    expect(log).toEqual([2, [3, "InvalidStateError"], [4, "InvalidStateError"], "ц╘"]);
  });

  test("a byte order mark goes before every charset", async () => {
    for (const [ct, override] of [["text/plain; charset=windows-1251"], ["text/plain", "text/plain; charset=koi8-r"], ["text/xml"]]) {
      const c = { ct, ...(override === undefined ? {} : { override }) };
      await reads([
        [{ ...c, body: [0xef, 0xbb, 0xbf, ...latin1(XML), ...E] }, `${XML}é`],
        [{ ...c, body: [0xff, 0xfe, ...le(`${XML}é`)] }, `${XML}é`],
        [{ ...c, body: [0xfe, 0xff, ...be(`${XML}é`)] }, `${XML}é`],
      ]);
    }
  });

  test("half a UTF-16 character at the end is dropped", async () => {
    const ct = "text/plain; charset=utf-16le";
    await reads([
      [{ ct, body: [...le("hé"), 0x21] }, "hé"],
      [{ ct: "text/plain; charset=utf-16be", body: [...be("hé"), 0x21] }, "hé"],
      [{ ct: "text/plain", body: [0xff, 0xfe, ...le("hé"), 0x21] }, "hé"],
      [{ ct, body: [0x68] }, ""],
      [{ ct, body: le("h👋").slice(0, -2) }, "h"],
      [{ ct, body: [...le("h👋").slice(0, -2), ...le("i")] }, "h�i"],
      [{ ct: "text/plain", body: [0x68, 0xc3] }, "h�"],
    ]);
  });

  test("XML without a mark or a charset is read as its declaration says", async () => {
    const xml = (decl: string) => [...latin1(`${decl}<a>`), ...E], text = (decl: string, e: string) => `${decl}<a>${e}`;
    await reads([
      ...["text/xml", "application/xml", "Image/SVG+XML", "text/xml; charset=nope", "notamime", undefined].map((ct) => [{ ct, body: xml(XML) }, text(XML, "Ã©")] as const),
      [{ ct: "text/plain", override: "text/xml", body: xml(XML) }, text(XML, "Ã©")],
      [{ ct: "text/xml; charset=windows-1251", body: xml(XML) }, text(XML, "Г©")],
      [{ ct: "text/xml", as: "text", body: xml(XML) }, text(XML, "é")],
      [{ ct: "text/plain", body: xml(XML) }, text(XML, "é")],
      [{ ct: "a/+xml", body: xml(XML) }, text(XML, "é")],
      [{ ct: "text/html", body: xml(XML) }, text(XML, "é")],
      ...(["<?xml encoding = 'windows-1251'?>", '<?xml encoding="utf-16"?>', '<?xml encoding="nope"?>', '<?xml a="encoding" encoding="latin1"?>', ' <?xml encoding="latin1"?>'].map((decl, i) => [{ ct: "text/xml", body: xml(decl) }, text(decl, i === 0 ? "Г©" : "é")] as const)),
      [{ ct: "text/xml", body: le("<?xml?><a>é") }, "<?xml?><a>é"],
      [{ ct: "text/xml", body: be("<?xml?><a>é") }, "<?xml?><a>é"],
    ]);
  });

  test("XML in UTF-16 without a mark is read as UTF-16, even if its declaration never ends", async () => {
    const OPEN = '<?xml version="1.0" é', LATIN1 = '<?xml encoding="iso-8859-1" é';
    const ct = "text/xml", utf8 = (body: number[]) => Buffer.from(body).toString();
    await reads([
      ...["text/xml", "application/xml", "image/svg+xml", "application/rss+xml", "text/xml; charset=nope", "notamime", undefined].flatMap((ct) => [
        [{ ct, body: le(OPEN) }, OPEN], [{ ct, body: be(OPEN) }, OPEN],
      ] as const),
      [{ ct: "text/plain", override: "text/xml", body: le(OPEN) }, OPEN],
      [{ ct, body: be(LATIN1) }, LATIN1],
      [{ ct, body: le(OPEN).slice(0, -1) }, OPEN.slice(0, -1)],
      // "㸾" has the byte of a `>` twice.
      [{ ct, body: le("<?xml 㸾 é") }, "<?xml 㸾 é"],
      // Six bytes tell, but Chromium looks at them only when there are 8.
      [{ ct, body: le("<?xy") }, "<?xy"],
      [{ ct, body: be("<?xy") }, "<?xy"],
      ...[
        { ct, body: le("<?xy").slice(0, -1) }, { ct, body: be("<?x") }, { ct, body: le(` ${OPEN}`) }, { ct, body: be("<?XML é") }, { ct, body: le("<a é>") },
        // Not XML, not asked for as XML, or in a charset of its own.
        { ct: "text/plain", body: le(OPEN) }, { ct: "text/html", body: be(OPEN) }, { ct, as: "text", body: le(OPEN) }, { ct, override: "text/plain", body: le(OPEN) }, { ct: "text/xml; charset=utf-8", body: be(OPEN) },
      ].map((c) => [c, utf8(c.body)] as const),
      // The same in one byte for each character: without a `>`, there is no declaration.
      [{ ct, body: [...latin1('<?xml encoding="iso-8859-1" '), ...E] }, LATIN1],
    ]);
  });

  test("responseText throws for non-text response types, and abort/open clear previous response state", async () => {
    for (const as of ["json", "arraybuffer", "blob"]) {
      const log = await run((xhr, out) => {
        xhr.responseType = as;
        xhr.onload = () => {
          try {
            out.push(xhr.responseText);
          } catch (e) {
            out.push((e as Error).name);
          }
        };
      }, { ct: "application/json", body: latin1('{"a":1}') });
      expect([as, ...log]).toEqual([as, "InvalidStateError"]);
    }

    const log = await run((xhr, out) => {
      xhr.onload = () => {
        out.push([xhr.readyState, xhr.status, xhr.response, xhr.responseText]);
        xhr.abort();
        out.push([xhr.readyState, xhr.status, xhr.response, xhr.responseText]);
      };
    }, { ct: "text/plain", body: latin1("abc") });
    expect(log).toEqual([
      [4, 200, "abc", "abc"],
      [0, 0, "", ""],
    ]);

    const reopen = await run((xhr, out) => {
      let count = 0;
      xhr.onload = () => {
        if (++count > 1) return;
        out.push([xhr.readyState, xhr.status, xhr.response, xhr.responseText]);
        xhr.open("GET", "http://server.tear.test/next");
        out.push([xhr.readyState, xhr.status, xhr.response, xhr.responseText]);
      };
    }, { ct: "text/plain", body: latin1("abc") });
    expect(reopen).toEqual([
      [4, 200, "abc", "abc"],
      [1, 0, "", ""],
    ]);
  });
});

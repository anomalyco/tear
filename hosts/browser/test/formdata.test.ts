/**
 * FormData bodies over fetch and XMLHttpRequest are encoded by tear, with a multipart boundary
 * drawn from the page's seeded randomness: the same seed sends the same bytes.
 */
import { afterAll, describe, expect, test } from "bun:test";
import type { Message } from "@tear/host/system";
import { browser, closeSharedBrowser } from "../src/index.ts";
import { harness, ok } from "./helpers.ts";

afterAll(() => closeSharedBrowser());

const host = browser<void, string, unknown>({
  html: "<!doctype html><script>window.S = 'http://server.tear.test';</script>",
  act: (page, code) => page.evaluate((c) => void (0, eval)(c), code),
});

const FORM = `const fd = new FormData();
  fd.append('name', 'José ☃');
  fd.append('lines', 'a\\nb\\rc');
  fd.append('pic', new File([new Uint8Array([0, 255, 1, 2, 13, 10])], 'pic "1".png', { type: 'image/png' }));
  fd.append('blob', new Blob(['hello']));`;

interface Sent {
  readonly kind: string;
  readonly conn: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: { text: string } | { bytes: string } | null;
}

function bytes(m: Sent): Uint8Array {
  if (m.body === null) return new Uint8Array(0);
  return "text" in m.body ? new TextEncoder().encode(m.body.text) : new Uint8Array(Buffer.from(m.body.bytes, "base64"));
}

async function trial(seed: bigint, code: string): Promise<Sent[]> {
  const h = harness(host);
  await h.open({ seed });
  const r = ok(await h.act(code));
  await h.close();
  return (r.out as Message[]).map((m) => m as unknown as Sent);
}

const SEND = `${FORM}
  fetch(S + '/f', { method: 'POST', body: fd });
  const x = new XMLHttpRequest(); x.open('POST', S + '/x'); x.send(fd);`;

describe("FormData bodies", () => {
  test("fetch and XMLHttpRequest send byte-identical multipart bodies and headers for one seed", async () => {
    const a = await trial(7n, SEND);
    const b = await trial(7n, SEND);
    expect(a.map((m) => [m.conn, m.kind, m.url])).toEqual([
      ["web/0", "request", "http://server.tear.test/f"],
      ["web/1", "request", "http://server.tear.test/x"],
    ]);
    expect(b).toEqual(a);
    for (const m of a) expect(m.headers["content-type"]).toMatch(/^multipart\/form-data; boundary=----WebKitFormBoundary[A-Za-z0-9]{16}$/);
    expect(a[0]!.headers["content-type"]).not.toBe(a[1]!.headers["content-type"]);
    const other = await trial(8n, SEND);
    expect(other[0]!.headers["content-type"]).not.toBe(a[0]!.headers["content-type"]);
  });

  test("the body is RFC 7578 multipart: fields, files with name and type, UTF-8, CRLF framing", async () => {
    const [f, x] = await trial(7n, SEND);
    for (const m of [f!, x!]) {
      const boundary = m.headers["content-type"]!.split("boundary=")[1]!;
      const body = bytes(m);
      const text = Buffer.from(body).toString("latin1");
      const utf8 = (s: string) => Buffer.from(s, "utf8").toString("latin1");
      expect(text).toBe(
        [
          `--${boundary}\r\nContent-Disposition: form-data; name="name"\r\n\r\n${utf8("José ☃")}\r\n`,
          `--${boundary}\r\nContent-Disposition: form-data; name="lines"\r\n\r\na\r\nb\r\nc\r\n`,
          `--${boundary}\r\nContent-Disposition: form-data; name="pic"; filename="pic %221%22.png"\r\nContent-Type: image/png\r\n\r\n\x00\xff\x01\x02\r\n\r\n`,
          `--${boundary}\r\nContent-Disposition: form-data; name="blob"; filename="blob"\r\nContent-Type: application/octet-stream\r\n\r\nhello\r\n`,
          `--${boundary}--\r\n`,
        ].join(""),
      );
      const parsed = await new Response(body, { headers: { "content-type": m.headers["content-type"]! } }).formData();
      expect(parsed.get("name")).toBe("José ☃");
      expect(parsed.get("lines")).toBe("a\r\nb\r\nc");
      const pic = parsed.get("pic") as File;
      expect(pic.type).toBe("image/png");
      expect(Array.from(new Uint8Array(await pic.arrayBuffer()))).toEqual([0, 255, 1, 2, 13, 10]);
      expect(await (parsed.get("blob") as File).text()).toBe("hello");
    }
  });

  test("a Content-Type the caller set is kept, as browsers keep it", async () => {
    const out = await trial(
      7n,
      `${FORM}
      fetch(S + '/f', { method: 'POST', body: fd, headers: { 'Content-Type': 'multipart/form-data; boundary=mine' } });
      const x = new XMLHttpRequest(); x.open('POST', S + '/x'); x.setRequestHeader('Content-Type', 'multipart/form-data; boundary=mine'); x.send(fd);`,
    );
    expect(out.map((m) => m.headers["content-type"])).toEqual(["multipart/form-data; boundary=mine", "multipart/form-data; boundary=mine"]);
    const again = await trial(7n, `${FORM}
      fetch(S + '/f', { method: 'POST', body: fd, headers: { 'Content-Type': 'multipart/form-data; boundary=mine' } });
      const x = new XMLHttpRequest(); x.open('POST', S + '/x'); x.setRequestHeader('Content-Type', 'multipart/form-data; boundary=mine'); x.send(fd);`);
    expect(again).toEqual(out);
  });

  test("new Request(url, { body: formData }) and new Response(formData) draw the seeded boundary too", async () => {
    const code = `${FORM}
      fetch(new Request(S + '/q', { method: 'POST', body: fd }));
      const res = new Response(fd);
      log.ct = res.headers.get('content-type');
      res.arrayBuffer().then((b) => fetch(S + '/r', { method: 'POST', body: b, headers: { 'x-ct': res.headers.get('content-type') } }));`;
    const a = await trial(7n, `window.log = {}; ${code}`);
    const b = await trial(7n, `window.log = {}; ${code}`);
    expect(a.map((m) => [m.conn, m.url])).toEqual([
      ["web/0", "http://server.tear.test/q"],
      ["web/1", "http://server.tear.test/r"],
    ]);
    expect(b).toEqual(a);
    const ct = a[0]!.headers["content-type"]!;
    expect(ct).toMatch(/^multipart\/form-data; boundary=----WebKitFormBoundary[A-Za-z0-9]{16}$/);
    const rct = a[1]!.headers["x-ct"]!;
    expect(rct).toMatch(/^multipart\/form-data; boundary=----WebKitFormBoundary[A-Za-z0-9]{16}$/);
    for (const [m, type] of [[a[0]!, ct], [a[1]!, rct]] as const) {
      const parsed = await new Response(bytes(m), { headers: { "content-type": type } }).formData();
      expect(parsed.get("name")).toBe("José ☃");
      expect(Array.from(new Uint8Array(await (parsed.get("pic") as File).arrayBuffer()))).toEqual([0, 255, 1, 2, 13, 10]);
    }
    const other = await trial(8n, `window.log = {}; ${code}`);
    expect(other[0]!.headers["content-type"]).not.toBe(ct);
  });

  test("names and filenames with CR, LF and quotes are escaped as browsers escape them", async () => {
    const [m] = await trial(
      7n,
      `const fd = new FormData();
      fd.append('a\\nb\\rc\\r\\nd"e', 'v\\nw\\rx');
      fd.append('f', new File(['z'], 'n\\nm\\ro\\r\\np"q.txt', { type: 'Text/Plain' }));
      fetch(S + '/f', { method: 'POST', body: fd });`,
    );
    const boundary = m!.headers["content-type"]!.split("boundary=")[1]!;
    // Byte for byte what Chromium's own encoder writes for this form.
    expect(new TextDecoder().decode(bytes(m!))).toBe(
      `--${boundary}\r\nContent-Disposition: form-data; name="a%0D%0Ab%0D%0Ac%0D%0Ad%22e"\r\n\r\nv\r\nw\r\nx\r\n` +
        `--${boundary}\r\nContent-Disposition: form-data; name="f"; filename="n%0Am%0Do%0D%0Ap%22q.txt"\r\nContent-Type: text/plain\r\n\r\nz\r\n` +
        `--${boundary}--\r\n`,
    );
  });

  test("an empty FormData sends only the closing boundary", async () => {
    const [m] = await trial(7n, "fetch(S + '/f', { method: 'POST', body: new FormData() });");
    const boundary = m!.headers["content-type"]!.split("boundary=")[1]!;
    expect(new TextDecoder().decode(bytes(m!))).toBe(`--${boundary}--\r\n`);
  });
});

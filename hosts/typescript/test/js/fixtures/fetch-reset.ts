/**
 * `fetch` to a server that drops the connection, before the response and during its body. Mode
 * `native` runs it against a real local server on this engine; otherwise it is a `js()` client.
 */
const shape = (e: any) => ({
  name: e?.name,
  code: e?.code ?? null,
  cause: e?.cause === undefined ? null : { name: e.cause.name, constructorName: e.cause.constructor.name, code: e.cause.code ?? null, message: e.cause.message },
});

function arm(base: string, seen: Record<string, unknown>): void {
  fetch(`${base}/cut`).then(
    () => (seen["cut"] = "ok"),
    (e) => (seen["cut"] = shape(e)),
  );
  fetch(`${base}/cutmid`)
    .then((r) => r.text())
    .then(
      () => (seen["cutmid"] = "ok"),
      (e) => (seen["cutmid"] = shape(e)),
    );
}

if (process.argv[2] === "native") {
  const http = await import("node:http");
  const server = http.createServer((req, res) => {
    if (req.url === "/cut") return res.destroy();
    res.writeHead(200, { "content-type": "text/plain" }).write("a");
    setTimeout(() => res.destroy(), 50);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const seen: Record<string, unknown> = {};
  arm(`http://127.0.0.1:${(server.address() as { port: number }).port}`, seen);
  const wait = setInterval(() => {
    if (Object.keys(seen).length < 2) return;
    clearInterval(wait);
    server.close();
    server.closeAllConnections?.();
    console.log(JSON.stringify(seen));
  }, 10);
} else {
  const { js } = await import("../../../src/js/index.ts");
  await js<Record<string, unknown>, string>({
    engine: process.versions.bun ? "bun" : "node",
    start: () => ({}),
    act: (seen, a) => (a === "start" ? (arm("http://server.tear.test", seen), null) : seen),
    observe: () => null,
  }).serve();
}

export {};

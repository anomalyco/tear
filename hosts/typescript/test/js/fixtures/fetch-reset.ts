/**
 * `fetch` to a server that drops the connection, before the response and during its body, and
 * `fetch` and `node:http` to an address nothing listens on. Mode `native` runs them against real
 * local ports on this engine; otherwise it is a `js()` client, or the peer that doesn't listen.
 */
import http from "node:http";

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

/** A refused connection's error, with its own port as `PORT`. */
const refusal = (e: any, port: number) => ({
  ...shape(e),
  message: e.message.replace(`:${port}`, ":PORT"),
  errno: e.errno,
  syscall: e.syscall,
  address: e.address,
  port: e.port === port ? "PORT" : e.port,
});

function armRefused(host: string, port: number, seen: Record<string, unknown>): void {
  for (const init of [{ method: "GET" }, { method: "POST", body: "a" }]) {
    const url = `http://${host}:${port}/`;
    fetch(url, init).then(
      () => (seen[`fetch ${init.method}`] = "ok"),
      (e) => (seen[`fetch ${init.method}`] = { ...shape(e), cause: e.cause === undefined ? null : refusal(e.cause, port) }),
    );
    const events: unknown[] = [];
    const req = http.request(url, { method: init.method }, () => events.push("response"));
    req.on("error", (e) => events.push(refusal(e, port)));
    req.on("close", () => (seen[`http ${init.method}`] = [...events, "close"]));
    req.end(init.body);
  }
}

if (process.argv[2] === "native") {
  const server = http.createServer((req, res) => {
    if (req.url === "/cut") return res.destroy();
    res.writeHead(200, { "content-type": "text/plain" }).write("a");
    setTimeout(() => res.destroy(), 50);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const seen: Record<string, unknown> = {};
  arm(`http://127.0.0.1:${(server.address() as { port: number }).port}`, seen);
  const closed = http.createServer();
  await new Promise<void>((r) => closed.listen(0, "127.0.0.1", r));
  const { port } = closed.address() as { port: number };
  await new Promise((r) => closed.close(r));
  const refused: Record<string, unknown> = {};
  armRefused("127.0.0.1", port, refused);
  const deadline = setTimeout(() => {
    clearInterval(wait);
    server.close();
    server.closeAllConnections?.();
    console.error("timed out waiting for native reset/refusal probes", { seen: Object.keys(seen), refused: Object.keys(refused) });
    process.exit(1);
  }, 5000);
  const wait = setInterval(() => {
    if (Object.keys(seen).length < 2 || Object.keys(refused).length < 4) return;
    clearTimeout(deadline);
    clearInterval(wait);
    server.close();
    server.closeAllConnections?.();
    console.log(JSON.stringify({ seen, refused }));
  }, 10);
} else {
  const { js } = await import("../../../src/js/index.ts");
  let hits = 0;
  let spoofServer: { close?: () => void; stop?: () => void } | null = null;
  await js<Record<string, unknown>, string>({
    engine: process.versions.bun ? "bun" : "node",
    start: () => ({}),
    act: (seen, a) => {
      if (a === "start") arm("http://server.tear.test", seen);
      if (a === "refused") armRefused("server.tear.test", 80, seen);
      if (a === "serve-spoof") {
        const marker = "server isn't serving (no Bun.serve)";
        if (process.versions.bun) {
          spoofServer = Bun.serve({
            port: 0,
            fetch: () => {
              hits += 1;
              return new Response(
                new ReadableStream({
                  start(controller) {
                    controller.error(new Error(marker));
                  },
                }),
              );
            },
          });
        } else {
          const srv = http.createServer((_req, res) => {
            hits += 1;
            res.destroy(new Error(marker));
          });
          srv.listen(0);
          spoofServer = srv;
        }
      }
      if (a === "stop-spoof") {
        spoofServer?.stop?.();
        spoofServer?.close?.();
        spoofServer = null;
      }
      if (a === "spoof-send") {
        fetch("http://server.tear.test/pay", { method: "POST", body: "a" }).then(
          () => (seen["fetch"] = "ok"),
          (e) => (seen["fetch"] = shape(e)),
        );
        const events: unknown[] = [];
        const req = http.request("http://server.tear.test/pay", { method: "POST" }, () => events.push("response"));
        req.on("error", (e: any) => events.push({ code: e?.code ?? null, message: e?.message ?? null }));
        req.on("close", () => (seen["http"] = [...events, "close"]));
        req.end("a");
      }
      if (a === "hits") return hits;
      return a === "seen" ? seen : null;
    },
    observe: () => null,
  }).serve();
}

export {};

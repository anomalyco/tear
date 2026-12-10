/** A `node:http` server answering `GET /engine` with the engine it runs on. */
import { createServer } from "node:http";
import { engine } from "./engine.ts";

let asked = 0;

createServer((req, res) => {
  asked += 1;
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ engine: engine(), url: req.url }));
}).listen(8080);

export const snapshot = () => ({ engine: engine(), asked });

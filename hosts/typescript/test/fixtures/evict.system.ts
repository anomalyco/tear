import { test } from "@tear/mbt";
import { cloudflare } from "../../../cloudflare/src/index.ts";
import { builtins } from "../../src/builtins/index.ts";
import { js } from "../../src/js/index.ts";

interface Client {
  readonly ws: WebSocket;
  readonly got: string[];
}

const client = js<Client, string, readonly string[]>({
  start: ({ urls }) => {
    const got: string[] = [];
    const ws = new WebSocket(`${urls["worker"]!.replace("http", "ws")}/`);
    ws.onmessage = (e) => void got.push(String(e.data));
    ws.onclose = (e) => void got.push(`closed ${e.code}`);
    return { ws, got };
  },
  act: ({ ws }, text) => {
    ws.send(text);
    return null;
  },
  observe: ({ got }) => [...got],
});

const worker = cloudflare({ wrangler: new URL("../../../cloudflare/test/fixtures/evict/wrangler.toml", import.meta.url), runtime: builtins() });

export default test({
  id: "evict-probe",
  hosts: { client, worker },
  links: { client: ["worker"], worker: ["do:Room/*"] },
  choices: () => [],
});

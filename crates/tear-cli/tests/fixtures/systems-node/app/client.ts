/** Asks the server's engine with `fetch`. */
import { engine } from "./engine.ts";

export function createClient(serverUrl: string) {
  const answers: string[] = [];
  return {
    answers,
    ask() {
      void fetch(`${serverUrl}/engine`)
        .then((r) => r.json() as Promise<{ engine: string }>)
        .then((a) => answers.push(a.engine));
      return { asked: true };
    },
    engine,
  };
}

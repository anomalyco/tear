/** The counter app on `js()`: its third `inc` and its third `dec` of a trial count twice. */
import { js } from "@tear/host/js";
import { builtins } from "@tear/host/builtins";

interface Counter {
  n: number;
  incs: number;
  decs: number;
}

export const counterHost = js<Counter, { kind: "inc" | "dec" }, null>({
  runtime: builtins(),
  start: () => ({ n: 0, incs: 0, decs: 0 }),
  act: (app, a) => {
    if (a.kind === "inc") {
      app.incs += 1;
      app.n += app.incs === 3 ? 2 : 1;
    } else {
      app.decs += 1;
      app.n -= app.decs === 3 ? 2 : 1;
    }
    return { n: app.n };
  },
});

/** A host whose start-up throws: the error and where it came from must reach the report. */
export const brokenStartHost = js<Counter, { kind: "inc" | "dec" }, null>({
  runtime: builtins(),
  start: () => {
    throw new TypeError("boom in start");
  },
  act: (app) => ({ n: app.n }),
});

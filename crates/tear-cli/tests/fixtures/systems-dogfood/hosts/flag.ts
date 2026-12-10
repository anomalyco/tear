import { messageHost } from "./kit.ts";

/** One node, `flag`: `bad` always breaks it, `real` only with the planted bug `real-breaks`. */
export const flagHost = messageHost("flag", (ctx) => {
  let broken = false;
  return {
    act(a: any) {
      if (a.kind === "bad" || (a.kind === "real" && ctx.bug === "real-breaks")) broken = true;
      return {};
    },
    deliver() {},
    observe: () => ({ broken }),
  };
});

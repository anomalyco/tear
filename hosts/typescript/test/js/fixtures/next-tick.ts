const tick = process.nextTick;
/** Ways to run a callback in a native turn of its own. */
const LATER: Record<string, (fn: () => void) => void> = {
  immediate: (fn) => void setImmediate(fn),
  "timeout 0": (fn) => void setTimeout(fn, 0),
  "timeout 10": (fn) => void setTimeout(fn, 10),
  message: (fn) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      fn();
    };
    port2.postMessage(null);
  },
};
function arm(order: string[], kind: string): void {
  const later = LATER[kind]!;
  const canceled = setImmediate(() => order.push("canceled"));
  clearImmediate(canceled);
  later(() => {
    order.push("first");
    void Promise.resolve().then(() => {
      order.push("promise");
      tick(() => order.push("tick from promise"));
    });
    tick((arg: string) => {
      order.push(arg);
      tick(() => order.push("nested tick"));
      void Promise.resolve().then(() => order.push("promise from tick"));
    }, "tick");
    tick(() => order.push("second tick"));
    queueMicrotask(() => order.push("microtask"));
    let chain = Promise.resolve();
    for (let i = 0; i < 16; i++) chain = chain.then(() => {});
    void chain.then(() => tick(() => order.push("late tick")));
    later(() => order.push("nested callback"));
  });
  later(() => {
    order.push("second");
    tick(() => order.push("tick first"));
    void Promise.resolve().then(() => order.push("promise second"));
  });
}

if (process.argv[2] === "native") {
  const order: string[] = [];
  arm(order, process.argv[3]!);
  process.once("beforeExit", () => console.log(JSON.stringify(order)));
} else {
  const { js } = await import("../../../src/js/index.ts");
  await js<string[], string>({
    engine: process.versions.bun ? "bun" : "node",
    start: () => [],
    act: arm,
    observe: (order) => order,
  }).serve();
}

export {};

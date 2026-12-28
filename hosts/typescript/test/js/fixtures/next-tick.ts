const tick = process.nextTick;
function arm(order: string[]): void {
  const canceled = setImmediate(() => order.push("canceled"));
  clearImmediate(canceled);
  setImmediate(() => {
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
    setImmediate(() => order.push("nested immediate"));
  });
  setImmediate(() => {
    order.push("second");
    tick(() => order.push("tick first"));
    void Promise.resolve().then(() => order.push("promise second"));
  });
}

if (process.argv[2] === "native") {
  const order: string[] = [];
  arm(order);
  process.once("beforeExit", () => console.log(JSON.stringify(order)));
} else {
  const { js } = await import("../../../src/js/index.ts");
  await js<string[], null>({
    engine: process.versions.bun ? "bun" : "node",
    start: () => [],
    act: arm,
    observe: (order) => order,
  }).serve();
}

export {};

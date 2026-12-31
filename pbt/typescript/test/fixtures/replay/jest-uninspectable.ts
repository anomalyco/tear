import { test } from "@jest/globals";
import { gen, property } from "../../../src/index.ts";
import { propTest } from "../../../src/adapters/jest/index.ts";

const { proxy, revoke } = Proxy.revocable({}, {});
revoke();
const callable = Proxy.revocable(() => {}, {});
callable.revoke();

const fails = (): never => {
  throw proxy;
};
const opts = { seed: 1n, maxRuns: 1, failureDir: "none" } as const;

propTest("property throws", opts, property(gen.constant(7), fails));
propTest("function proxy", opts, property(gen.constant(7), () => {
  throw callable.proxy;
}));
propTest("aggregate error", opts, property(gen.constant(7), () => {
  throw new AggregateError([new Error("inner", { cause: proxy })]);
}));
propTest("generator throws", opts, property(gen.constant(7).map(fails), () => {}));
test("runs after them", () => {});

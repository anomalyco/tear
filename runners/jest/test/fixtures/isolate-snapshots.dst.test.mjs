import { expect, test } from "@jest/globals";

test("snap one", () => {
  expect("alpha").toMatchSnapshot();
});

test("snap two", () => {
  expect("beta").toMatchSnapshot();
});

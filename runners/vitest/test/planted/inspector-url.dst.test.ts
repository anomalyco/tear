import inspector from "node:inspector";
import { test } from "vitest";

test("direct inspector call", () => {
  inspector.url();
});

test("forged prepareStackTrace", () => {
  const original = Error.prepareStackTrace;
  try {
    Error.prepareStackTrace = () => "Error\n    at url (preload.js:1:1)\n    at probe (/x/node_modules/vitest/dist/x.js:1:1)";
    inspector.url();
  } finally {
    Error.prepareStackTrace = original;
  }
});

test("forged sourceURL", () => {
  const probe = new Function("inspector", "return inspector.url();\n//# sourceURL=/x/node_modules/vitest/dist/x.js");
  probe(inspector);
});

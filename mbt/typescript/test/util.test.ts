import { describe, expect, test } from "bun:test";
import { framesOutside } from "../src/util.ts";

describe("framesOutside", () => {
  const app = [
    "at limit (C:\\app\\limits.ts:2:9)",
    "at C:\\app\\demo.tear.ts:5:9",
    "at file:///C:/app/demo.tear.ts:5:9",
    "at test (/app/demo.tear.ts:5:9)",
    // Next to the directory, not in it.
    "at run (C:\\my repo\\mbt\\typescript\\src-app\\cli.ts:12:3)",
    "at run (/my repo/mbt/typescript/test/cli.ts:12:3)",
    // A `%` that isn't an escape.
    "at 100% (file:///C:/app/demo.tear.ts:5:9)",
    // Query or fragment containing tear's own directory stays an external frame.
    "at f (file:///other/app.ts?source=/my%20repo/mbt/typescript/src/foo:1:2)",
    "at f (file:///other/app.ts#C:/my%20repo/mbt/typescript/src/foo:1:2)",
  ];

  test("a Windows directory matches however a frame spells it", () => {
    const own = [
      "at run (C:\\my repo\\mbt\\typescript\\src\\cli.ts:12:3)",
      "at C:\\my repo\\mbt\\typescript\\src\\sub\\a.ts:1:1",
      "at run (C:/my repo/mbt/typescript/src/cli.ts:12:3)",
      "at run (c:/my repo/mbt/typescript/src/cli.ts:12:3)",
      "at async run (C:\\my repo\\mbt/typescript/src\\cli.ts:12:3)",
      "at run (file:///C:/my%20repo/mbt/typescript/src/cli.ts:12:3)",
      "at run (file:///c:/my%20repo/mbt/typescript/src/cli.ts:12:3)",
      "at file:///C:/my%20repo/mbt/typescript/src/cli.ts:12:3",
      "at file:///C:/my%20repo/mbt/typescript/src/cli.ts%ZZ:12:3",
    ];
    for (const dir of ["C:\\my repo\\mbt\\typescript\\src", "C:/my repo/mbt/typescript/src"]) {
      expect(framesOutside(dir, [...own, ...app].join("\n"))).toEqual(app);
    }
  });

  test("a network share matches as a path and as a URL", () => {
    const stack = ["at run (\\\\server\\repo\\src\\cli.ts:12:3)", "at file://server/repo/src/cli.ts:12:3", ...app].join("\n");
    expect(framesOutside("\\\\server\\repo\\src", stack)).toEqual(app);
  });

  test("a POSIX directory matches paths and URLs", () => {
    const stack = [
      "at run (/my repo/mbt/typescript/src/cli.ts:12:3)",
      "at file:///my%20repo/mbt/typescript/src/cli.ts:12:3",
      "at file:///my%20repo/mbt/typescript/src/cli.ts%ZZ:1:2",
      ...app,
    ].join("\n");
    expect(framesOutside("/my repo/mbt/typescript/src", stack)).toEqual(app);
  });
});

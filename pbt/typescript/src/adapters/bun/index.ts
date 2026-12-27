import { expect as bunExpect, test as bunTest } from "bun:test";
import { expectDescribePath } from "../../engine/failure-scope.ts";
import {
  type AdapterTestOptions,
  type DefaultTestCommand,
  type HostTestFn,
  type PropTestFn,
  type ReplayContext,
  type RunnableProperty,
  type RunnablePropertyInput,
  createPropTest,
  replayCommandPath,
  testNameFilteredCommand,
} from "../shared.ts";

export function createBunPropTest(
  customTest: HostTestFn = bunTest as unknown as HostTestFn,
  // `bun test` sets `Bun.main` to each test file as it runs it.
  resolveTestFile: () => string | undefined = () => Bun.main,
): PropTestFn {
  return createPropTest(
    () => customTest,
    (name: string, ctx: ReplayContext) =>
      testNameFilteredCommand(
        // Without `./`, Bun takes the path as a filter that other files can match too.
        ctx.testFile === undefined ? "bun test" : "bun test " + replayCommandPath(ctx.testFile, true),
        name,
      ),
    resolveTestFile,
    (name: string) => {
      const describePath = expectDescribePath(bunExpect, name, " ");
      return describePath === undefined ? {} : { describePath };
    },
  );
}

export const propTest: PropTestFn = createBunPropTest();

export type {
  AdapterTestOptions,
  DefaultTestCommand,
  HostTestFn,
  PropTestFn,
  RunnableProperty,
  RunnablePropertyInput,
};

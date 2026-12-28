import { expect as bunExpect, test as bunTest } from "bun:test";
import { describePathOf } from "../../engine/failure-scope.ts";
import { normalizeIdentityFile } from "../../engine/identity.ts";
import { Property, registrationIdentity } from "../../property.ts";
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

// Older Bun releases do not expose expect.getState().currentTestName. Count the registrations
// before any test runs, so even the first sibling (or a sibling selected by a name filter) cannot
// discard a saved failure owned by another registration. Do not invent a describe path.
interface Registration {
  readonly testId: string | undefined;
  readonly testFile: string | null | undefined;
}
const registrations = new Map<string | null, Registration[]>();

function currentTestName(): unknown {
  try {
    return bunExpect.getState?.().currentTestName;
  } catch {
    return undefined;
  }
}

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
      const describePath = describePathOf(currentTestName(), name, " ");
      return describePath === undefined ? {} : { describePath };
    },
    (name, opts, prop) => {
      // Explicit options beat .withOptions(). Never evaluate a lazy property at registration:
      // without an explicit testId its eventual identity is unknown and may collide.
      const identity = prop instanceof Property ? registrationIdentity(prop) : undefined;
      const source = resolveTestFile();
      const key = source === undefined ? null : normalizeIdentityFile(source);
      const file = opts.testFile ?? identity?.testFile;
      const registration: Registration = {
        testId: opts.testId ?? (identity === undefined ? undefined : identity.testId ?? name),
        testFile: file === undefined ? (identity === undefined ? undefined : key) : normalizeIdentityFile(file),
      };
      let group = registrations.get(key);
      if (group === undefined) registrations.set(key, (group = []));
      group.push(registration);
      return (running) => {
        const sharesLegacyScope = () => {
          const runningIdentity = registrationIdentity(running);
          const testId = opts.testId ?? runningIdentity.testId ?? name;
          const file = opts.testFile ?? runningIdentity.testFile;
          const testFile = file === undefined ? key : normalizeIdentityFile(file);
          return group.some((other) =>
            other !== registration && (other.testId === undefined || other.testId === testId) &&
            (other.testFile === undefined || other.testFile === testFile)
          );
        };
        // Only consult sibling registrations on modern Bun if a legacy entry needs attribution.
        return typeof currentTestName() === "string"
          ? { sharesLegacyScope }
          : { describePathUnavailable: true, ambiguousScope: sharesLegacyScope() };
      };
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

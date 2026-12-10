import type { DstHandle, openTest } from "@tear/host/dst";

export interface TearDstHooks {
  readonly relFile: string;
  readonly lifecycleManaged: boolean;
  beginTest(fullName: string, testPath?: string): void;
  endTest(): void | Promise<void>;
}

export interface TearDstBridge {
  readonly dst: DstHandle;
  readonly TEAR_DEFAULT_EPOCH_NS: bigint;
  readonly virtualPidForFile: (relFile: string) => bigint;
  readonly fnv1a64: (input: string) => bigint;
  readonly openTest: typeof openTest;
}

export type IsolateAction =
  | { readonly mode: "discover" }
  | { readonly mode: "runIndex"; readonly index: number };

export interface TearIsolateControl {
  readonly action: IsolateAction;
  discoveredIndices: number[] | null;
}

declare global {
  function beforeEach(fn: () => void | Promise<void>): void;
  function afterEach(fn: () => void | Promise<void>): void;
  const expect: {
    getState(): {
      currentTestName?: string;
      testPath?: string;
    };
  };
  var dst: DstHandle;
  var __tearDstHooks: TearDstHooks | undefined;
  var __tearDstBridge: TearDstBridge | undefined;
  var __tearIsolateControl: TearIsolateControl | undefined;
}

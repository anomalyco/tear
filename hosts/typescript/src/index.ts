/**
 * `@tear/host`: helpers for TypeScript hosts. A host process serves one or more single-host
 * tests (see {@link serveTests}), or the nodes of a deterministic system
 * (`@tear/host/system`, `@tear/host/js`, `@tear/host/effect`) over the host protocol v4.
 */
export { type Channel, type Dialed, channelFds, dial, openChannel, serveChannel } from "./channel.ts";
export { MAX_PCT_DEPTH, ProtocolError, type ReplayDecision, type Schedule, type ScheduleDecision, type ScheduleLog } from "./protocol.ts";
export type { CollectLabel, CoverRequirement } from "./system/protocol.ts";
export type { TimerKind, VirtualHostClock } from "./virtual-clock.ts";
export { TASK_EPOCH_MS, TaskHostScheduler, type TaskHostSchedulerOptions } from "./tasks.ts";
export { declareExtraProcesses, extraProcesses } from "./processes.ts";
/** The hook table a host process takes while it imports the app. */
export { currentTimeHandler, installHooks, uninstallHooks } from "./system/hooks.ts";
export {
  type Charset,
  type Choice,
  type Gen,
  type GenDesc,
  choice,
  g,
  generated,
  isGen,
} from "./gen.ts";
export {
  type ActOutcome,
  type ActionOf,
  type AppOf,
  type CheckWorld,
  type EnvPort,
  type Host,
  type HostCtx,
  type HostCtxBase,
  type HostMap,
  type HostPort,
  type HostSpec,
  type LocalExecutor,
  LocalTrial,
  type ReplyOf,
  type Sent,
  type ServicePort,
  type SnapshotOf,
  type SchedulerSettle,
  type SchedulerEvent,
  type DecisionStream,
  type HostScheduler,
  type Test,
  type TestAction,
  type TestInfo,
  type World,
  TestFailure,
  VIRTUAL_WAIT_MS,
  assert,
  deepEqual,
  env,
  expect,
  fail,
  freezeState,
  host,
  knownBug,
  matchesPattern,
  service,
  serveTests,
  serveTestsOn,
  testInfo,
  validateState,
} from "./test.ts";

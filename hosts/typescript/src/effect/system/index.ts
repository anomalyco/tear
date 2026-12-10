/**
 * Spike S2: the `effect()` runtime adapter and the `effectHost()` platform adapter (plan §14.3),
 * exported from `@tear/host/effect`.
 */
export { type EffectHost, type EffectHostOptions, EffectPlatform, effectHost } from "./effect-host.ts";
export {
  type Escape,
  type EscapeKind,
  type GlobalsHandler,
  type VirtualTimerHandle,
  acquireGlobalHooks,
  callSite,
  describeEscape,
  globalHooksInstalled,
  releaseGlobalHooks,
} from "./escape-watch.ts";
export { tearHttpServerLayer } from "./http-server.ts";
export { NodeNet, type NodeNetOptions, type WebHandler, bodyOf, bytesOf } from "./net.ts";
export { type EffectRuntimeNode, EffectRuntimeAdapter, effect } from "./runtime.ts";
export {
  SEED_TAGS,
  SeededBytes,
  nodeHash,
  nodeSeed,
  seededRandom,
  seededSecureRandom,
  seededTracer,
  seededWebCrypto,
} from "./seeded.ts";

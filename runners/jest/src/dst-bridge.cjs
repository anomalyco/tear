// Pure-CJS bridge loaded inside Jest's VM realm via moduleNameMapper so tests can
// `import { dst, openTest } from "@tear/host/dst"` or `"@tear/jest-runner"`
// (or `require(...)`) across Jest 29 & 30 (both CJS and ESM SyntheticModule) without
// transpiling TypeScript or eagerly throwing when imported outside an active DST environment.
"use strict";

const DEFAULT_EPOCH_NS = 1_767_225_600_000_000_000n;

function requireBridge() {
  const bridge = globalThis.__tearDstBridge;
  if (!bridge) {
    throw new Error(
      "@anomaly/tear/jest: DST environment not active (use createJestDstPreset() or TearJestRunner)",
    );
  }
  return bridge;
}

exports.dst = new Proxy(
  {},
  {
    get(_target, prop) {
      const target = requireBridge().dst;
      const value = Reflect.get(target, prop, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
    has(_target, prop) {
      const bridge = globalThis.__tearDstBridge;
      return bridge ? prop in bridge.dst : false;
    },
    ownKeys() {
      const bridge = globalThis.__tearDstBridge;
      return bridge ? Reflect.ownKeys(bridge.dst) : [];
    },
    getOwnPropertyDescriptor(_target, prop) {
      const bridge = globalThis.__tearDstBridge;
      if (!bridge) return undefined;
      const desc = Reflect.getOwnPropertyDescriptor(bridge.dst, prop);
      if (desc === undefined) return undefined;
      return { ...desc, configurable: true };
    },
    preventExtensions() {
      return false;
    },
  },
);

Object.defineProperty(exports, "TEAR_DEFAULT_EPOCH_NS", {
  enumerable: true,
  configurable: true,
  get() {
    const bridge = globalThis.__tearDstBridge;
    return bridge ? bridge.TEAR_DEFAULT_EPOCH_NS : DEFAULT_EPOCH_NS;
  },
});

exports.virtualPidForFile = function virtualPidForFile(relFile) {
  return requireBridge().virtualPidForFile(relFile);
};

exports.fnv1a64 = function fnv1a64(input) {
  return requireBridge().fnv1a64(input);
};

exports.openTest = async function openTest(testDef, opts) {
  return requireBridge().openTest(testDef, opts);
};

exports.openSystem = async function openSystem(systemFile, opts) {
  return requireBridge().openSystem(systemFile, opts);
};

exports.currentDstController = function currentDstController() {
  const bridge = globalThis.__tearDstBridge;
  return bridge ? bridge.currentDstController() : null;
};

exports.openComponent = async function openComponent(componentFile, opts) {
  return requireBridge().openComponent(componentFile, opts);
};

import * as Hash from "effect/Hash";
import { currentTimeHandler, type TimeHandler } from "../../system/hooks.ts";
import { SEED_TAGS, SeededBytes } from "./seeded.ts";

type Cache = WeakMap<object, number>;

// Effect 4 keeps two private WeakMaps. A cached structural hash can skip an entire tree of
// identity draws, so both caches must follow the node, even for module-level objects.
const nodes = new WeakMap<TimeHandler, { hashes: Cache; identities: Cache; draws: SeededBytes }>();

export function seedHashes(handler: TimeHandler, seed: bigint): void {
  nodes.set(handler, { hashes: new WeakMap(), identities: new WeakMap(), draws: new SeededBytes(seed, SEED_TAGS.hash) });
}

function activeNode() {
  const handler = currentTimeHandler();
  return handler === null ? undefined : nodes.get(handler);
}

// Effect exposes no cache reset. Identify each map once by a synchronous lookup of a private
// key. Report a hit so the probe itself never draws randomness (4.1 checks `has` before `get`).
// Restore the prototype before installing any hooks or running application code.
function findCache(lookup: (key: object) => number): Cache {
  const key = {};
  const { get, has } = WeakMap.prototype;
  let cache: Cache | undefined;
  try {
    WeakMap.prototype.has = function (k) {
      return k === key || has.call(this, k);
    };
    WeakMap.prototype.get = function (k) {
      if (k !== key) return get.call(this, k);
      cache = this;
      return 0;
    };
    if (lookup(key) !== 0 || !cache) throw new Error("Unsupported Effect hash cache");
    return cache;
  } finally {
    WeakMap.prototype.get = get;
    WeakMap.prototype.has = has;
  }
}

let caches: { hashes: Cache; identities: Cache } | undefined;
let holders = 0;

export function acquireHashCaches(): void {
  if (holders === 0) {
    caches ??= { hashes: findCache(Hash.hash), identities: findCache(Hash.random) };
    const { hashes, identities } = caches;
    const { get, has, set } = WeakMap.prototype;
    // Honor hashes already used to build collections outside tear. Writes during a trial only
    // reach its own caches, so a later trial still starts with the same pre-existing entries.
    hashes.get = (key) => activeNode()?.hashes.get(key) ?? get.call(hashes, key);
    hashes.has = (key) => activeNode()?.hashes.has(key) || has.call(hashes, key);
    hashes.set = (key, value) => set.call(activeNode()?.hashes ?? hashes, key, value);
    // Both Effect's has/get and get-only implementations must hit before their Math.random().
    identities.has = (key) => activeNode() !== undefined || has.call(identities, key);
    identities.get = (key) => {
      const node = activeNode();
      if (!node) return get.call(identities, key);
      let hash = node.identities.get(key) ?? get.call(identities, key);
      if (hash === undefined) {
        hash = Hash.optimize((node.draws.double() * 0x100000000) | 0);
        node.identities.set(key, hash);
      }
      return hash;
    };
  }
  holders++;
}

export function releaseHashCaches(): void {
  if (--holders !== 0 || !caches) return;
  const { hashes, identities } = caches;
  Reflect.deleteProperty(hashes, "get");
  Reflect.deleteProperty(hashes, "has");
  Reflect.deleteProperty(hashes, "set");
  Reflect.deleteProperty(identities, "get");
  Reflect.deleteProperty(identities, "has");
}

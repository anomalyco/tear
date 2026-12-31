/**
 * Shared-memory bridge to Ring 1 (`libtear_det`, `crates/tear-det/c/tear_shm.h`).
 *
 * When `TEAR_SHM_PATH` is set and valid (`TEAR_SHM_MAGIC`), Ring 1 owns ambient physics
 * (clocks, monotonic counters, PID, entropy, SQLite clocks, stat/readdir). Ring 3 uses this
 * module to:
 * - check whether Ring 1 is active (`isRing1Active()`),
 * - sync `realtime_ns` / `epoch_ns` / `mode` / `active_slot` during virtual timer stepping, and
 * - read `cnt_main_realtime_clock` and `cnt_main_rand` around pure `effect()` fiber quanta
 *   (strictly `tls_is_main` + `CLOCK_REALTIME`-only, 0% GC false positives).
 */
import { createRequire } from "node:module";

interface RawFsSync {
  openSync(path: string, flags: string): number;
  closeSync(fd: number): void;
  readSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
  writeSync(fd: number, buffer: Buffer, offset: number, length: number, position: number): number;
}

let cachedFs: RawFsSync | null = null;
function rawFs(): RawFsSync {
  if (cachedFs !== null) return cachedFs;
  // Lazy CJS require avoids freezing Bun's node:fs ESM namespace before wrapBuiltins() runs.
  const fs = createRequire(import.meta.url)("node:fs") as RawFsSync & {
    openSync: RawFsSync["openSync"] & { [k: symbol]: unknown };
  };
  const UNWRAPPED = Symbol.for("@tear/host/system/hooks/unwrapped");
  const openSync = ((fs.openSync as unknown as Record<symbol, unknown>)[UNWRAPPED] ?? fs.openSync) as RawFsSync["openSync"];
  cachedFs = {
    openSync: openSync.bind(fs),
    closeSync: fs.closeSync.bind(fs),
    readSync: fs.readSync.bind(fs),
    writeSync: fs.writeSync.bind(fs),
  };
  return cachedFs;
}

/** `TEAR_SHM_MAGIC` ("TEARSHM3") from `crates/tear-det/c/tear_shm.h`. */
export const TEAR_SHM_MAGIC = 0x5445415253484d33n;

/** Default virtual epoch: 2026-01-01T00:00:00Z in nanoseconds. */
export const TEAR_DEFAULT_EPOCH_NS = 1_767_225_600_000_000_000n;

/** Default trial seed from `crates/tear-det/c/tear_shm.h`. */
export const TEAR_DEFAULT_SEED = 0x9e3779b97f4a7c15n;

/** Lowest virtual TID allocated by the Linux shim (`TEAR_VTID_BASE` in `tear_shm.h`). */
export const TEAR_VTID_BASE = 0x40000000n;

/** Page size (bytes) of a `TEAR_SHM` backing file. */
export const TEAR_SHM_PAGE_SIZE = 4096;

/** Maximum number of dynamic loopback ports in `allow_loopback_ports`. */
export const TEAR_MAX_ALLOW_LOOPBACK_PORTS = 16;

/** `TEAR_MODE_*` constants from `crates/tear-det/c/tear_shm.h`. */
export const TEAR_MODE = {
  PASSTHROUGH: 0,
  PATCH: 1,
  WATCH: 2,
} as const;

export type TearMode = (typeof TEAR_MODE)[keyof typeof TEAR_MODE];

/** Dynamic network strictness levels in `tear_shm_t.net_strict`. */
export const TEAR_NET_STRICT = {
  UNSET: 0,
  EXTERNAL: 1,
  ALL: 2,
} as const;

export type TearNetStrict = (typeof TEAR_NET_STRICT)[keyof typeof TEAR_NET_STRICT];

function validateNetStrict(level: number, where: string): TearNetStrict {
  if (
    typeof level !== "number" ||
    !Number.isInteger(level) ||
    (level !== TEAR_NET_STRICT.UNSET && level !== TEAR_NET_STRICT.EXTERNAL && level !== TEAR_NET_STRICT.ALL)
  ) {
    throw new RangeError(`${where}: invalid netStrict level ${String(level)} (expected 0, 1, or 2)`);
  }
  return level as TearNetStrict;
}

/** Byte offsets matching `tear_shm_t` in `crates/tear-det/c/tear_shm.h`. */
export const TEAR_SHM_OFFSETS = {
  magic: 0,
  realtime_ns: 8,
  epoch_ns: 16,
  mono_base_ns: 24,
  rng_counter: 32,
  seed: 40,
  priv_rng_counter: 48,
  timer_wake_seq: 56,
  mode: 60,
  timer_mode: 64,
  active_slot: 68,
  next_timer_ns: 72,
  vpid: 80,
  vppid: 88,
  vpid_alloc: 96,
  vtid_alloc: 104,
  root_real_pid: 112,
  cnt_main_realtime_clock: 120,
  cnt_main_rand: 128,
  tcp_map_idx: 1688,
  trial_gen: 1692,
  net_strict: 1696,
  allow_loopback_ports_len: 1700,
  allow_loopback_ports: 1704,
} as const;

export interface WatchCounters {
  readonly realtimeClock: bigint;
  readonly rand: bigint;
}

/** Direct pread/pwrite handle onto a `TEAR_SHM_PATH` mmap-coherent file. */
export class TearShm {
  readonly path: string;
  private fd: number | null;
  private readonly buf8 = Buffer.alloc(8);
  private readonly buf16 = Buffer.alloc(16);
  private readonly buf4 = Buffer.alloc(4);
  private readonly bufPorts = Buffer.alloc(TEAR_MAX_ALLOW_LOOPBACK_PORTS * 2);

  constructor(path: string, fd: number) {
    this.path = path;
    this.fd = fd;
  }

  private ensureFd(): number {
    if (this.fd === null) throw new Error("TearShm handle is closed");
    return this.fd;
  }

  readU64(offset: number): bigint {
    const fd = this.ensureFd();
    rawFs().readSync(fd, this.buf8, 0, 8, offset);
    return this.buf8.readBigUInt64LE(0);
  }

  writeU64(offset: number, value: bigint): void {
    const fd = this.ensureFd();
    this.buf8.writeBigUInt64LE(BigInt.asUintN(64, value), 0);
    rawFs().writeSync(fd, this.buf8, 0, 8, offset);
  }

  readU32(offset: number): number {
    const fd = this.ensureFd();
    rawFs().readSync(fd, this.buf4, 0, 4, offset);
    return this.buf4.readUInt32LE(0);
  }

  writeU32(offset: number, value: number): void {
    const fd = this.ensureFd();
    this.buf4.writeUInt32LE(value >>> 0, 0);
    rawFs().writeSync(fd, this.buf4, 0, 4, offset);
  }

  readRealtimeNs(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.realtime_ns);
  }

  writeRealtimeNs(ns: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.realtime_ns, ns);
  }

  readEpochNs(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.epoch_ns);
  }

  writeEpochNs(ns: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.epoch_ns, ns);
  }

  readMonoBaseNs(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.mono_base_ns);
  }

  writeMonoBaseNs(ns: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.mono_base_ns, ns);
  }

  readSeed(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.seed);
  }

  writeSeed(seed: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.seed, seed);
  }

  readRngCounter(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.rng_counter);
  }

  writeRngCounter(n: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.rng_counter, n);
  }

  readPrivRngCounter(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.priv_rng_counter);
  }

  writePrivRngCounter(n: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.priv_rng_counter, n);
  }

  readNextTimerNs(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.next_timer_ns);
  }

  writeNextTimerNs(ns: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.next_timer_ns, ns);
  }

  readVpid(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.vpid);
  }

  writeVpid(vpid: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.vpid, vpid);
  }

  readVpidAlloc(): bigint {
    return this.readU64(TEAR_SHM_OFFSETS.vpid_alloc);
  }

  writeVpidAlloc(vpid: bigint): void {
    this.writeU64(TEAR_SHM_OFFSETS.vpid_alloc, vpid);
  }

  readMode(): number {
    return this.readU32(TEAR_SHM_OFFSETS.mode);
  }

  writeMode(mode: TearMode): void {
    this.writeU32(TEAR_SHM_OFFSETS.mode, mode);
  }

  readActiveSlot(): number {
    return this.readU32(TEAR_SHM_OFFSETS.active_slot);
  }

  writeActiveSlot(slot: number): void {
    this.writeU32(TEAR_SHM_OFFSETS.active_slot, slot);
  }

  readTrialGen(): number {
    return this.readU32(TEAR_SHM_OFFSETS.trial_gen);
  }

  writeTrialGen(gen: number): void {
    this.writeU32(TEAR_SHM_OFFSETS.trial_gen, gen);
  }

  readNetStrict(): number {
    return this.readU32(TEAR_SHM_OFFSETS.net_strict);
  }

  writeNetStrict(level: number): void {
    this.writeU32(TEAR_SHM_OFFSETS.net_strict, validateNetStrict(level, "TearShm.writeNetStrict"));
  }

  readAllowLoopbackPorts(): number[] {
    const fd = this.ensureFd();
    const len = Math.min(this.readU32(TEAR_SHM_OFFSETS.allow_loopback_ports_len), TEAR_MAX_ALLOW_LOOPBACK_PORTS);
    if (len === 0) return [];
    rawFs().readSync(fd, this.bufPorts, 0, len * 2, TEAR_SHM_OFFSETS.allow_loopback_ports);
    const out: number[] = [];
    for (let i = 0; i < len; i++) {
      out.push(this.bufPorts.readUInt16LE(i * 2));
    }
    return out;
  }

  writeAllowLoopbackPorts(ports: readonly number[]): void {
    if (ports.length > TEAR_MAX_ALLOW_LOOPBACK_PORTS) {
      throw new RangeError(`allow_loopback_ports supports at most ${TEAR_MAX_ALLOW_LOOPBACK_PORTS} ports (got ${ports.length})`);
    }
    const fd = this.ensureFd();
    this.bufPorts.fill(0);
    for (let i = 0; i < ports.length; i++) {
      const p = ports[i]!;
      if (!Number.isInteger(p) || p < 1 || p > 65535) {
        throw new RangeError(`allow_loopback_ports: invalid port ${String(p)}`);
      }
      this.bufPorts.writeUInt16LE(p, i * 2);
    }
    rawFs().writeSync(fd, this.bufPorts, 0, this.bufPorts.length, TEAR_SHM_OFFSETS.allow_loopback_ports);
    this.writeU32(TEAR_SHM_OFFSETS.allow_loopback_ports_len, ports.length);
  }

  /** Reads both main-thread watch counters in one 16-byte pread. */
  readWatchCounters(): WatchCounters {
    const fd = this.ensureFd();
    rawFs().readSync(fd, this.buf16, 0, 16, TEAR_SHM_OFFSETS.cnt_main_realtime_clock);
    return {
      realtimeClock: this.buf16.readBigUInt64LE(0),
      rand: this.buf16.readBigUInt64LE(8),
    };
  }

  close(): void {
    if (this.fd === null) return;
    const fd = this.fd;
    this.fd = null;
    try {
      rawFs().closeSync(fd);
    } catch {
      // Already closed.
    }
  }
}

const CAPTURED_DET_LIB = process.env["TEAR_DET_LIB"];
const CAPTURED_LD_PRELOAD = process.env["LD_PRELOAD"];
const CAPTURED_DYLD_INSERT = process.env["DYLD_INSERT_LIBRARIES"];

let hiddenShmPath: string | undefined;

/** Captures and hides `TEAR_SHM_PATH` from `process.env` while a trial is open. */
export function hideShmEnv(): void {
  const current = process.env["TEAR_SHM_PATH"];
  if (current !== undefined) {
    hiddenShmPath = current;
    delete process.env["TEAR_SHM_PATH"];
  }
}

/** Restores `TEAR_SHM_PATH` to `process.env` after all trial hooks uninstall. */
export function restoreShmEnv(): void {
  if (hiddenShmPath !== undefined) {
    if (process.env["TEAR_SHM_PATH"] === undefined) {
      process.env["TEAR_SHM_PATH"] = hiddenShmPath;
    }
    hiddenShmPath = undefined;
  }
}

/** Returns the active `TEAR_SHM_PATH` (even while hidden from user `process.env`). */
export function currentShmPath(): string | undefined {
  return process.env["TEAR_SHM_PATH"] ?? hiddenShmPath;
}

/** Returns the `libtear_det` shared library path captured at preload time or from env. */
export function capturedDetLibPath(): string | null {
  const direct = process.env["TEAR_DET_LIB"] ?? CAPTURED_DET_LIB;
  if (direct) return direct;
  const preload = process.env["LD_PRELOAD"] ?? CAPTURED_LD_PRELOAD ?? process.env["DYLD_INSERT_LIBRARIES"] ?? CAPTURED_DYLD_INSERT;
  if (!preload) return null;
  for (const part of preload.split(/[:\s]+/)) {
    if (part.includes("tear_det")) return part;
  }
  return null;
}

/** Opens `path` (or `currentShmPath()`) and validates `TEAR_SHM_MAGIC`. */
export function openTearShm(path: string | undefined = currentShmPath()): TearShm | null {
  if (!path) return null;
  const fs = rawFs();
  let fd: number;
  try {
    fd = fs.openSync(path, "r+");
  } catch {
    return null;
  }
  const probe = Buffer.alloc(8);
  try {
    const n = fs.readSync(fd, probe, 0, 8, TEAR_SHM_OFFSETS.magic);
    if (n !== 8 || probe.readBigUInt64LE(0) !== TEAR_SHM_MAGIC) {
      fs.closeSync(fd);
      return null;
    }
  } catch {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error.
    }
    return null;
  }
  return new TearShm(path, fd);
}

let cachedPath: string | undefined;
let cachedShm: TearShm | null = null;

/** Singleton `TearShm` for the current `TEAR_SHM_PATH`, or `null` when Ring 1 is inactive. */
export function tearShm(): TearShm | null {
  const path = currentShmPath();
  if (!path) {
    if (cachedShm !== null) {
      cachedShm.close();
      cachedShm = null;
      cachedPath = undefined;
    }
    return null;
  }
  if (cachedPath === path) return cachedShm;
  cachedShm?.close();
  cachedPath = path;
  cachedShm = openTearShm(path);
  return cachedShm;
}

/** Whether Ring 1 (`libtear_det` via `TEAR_SHM_PATH`) is loaded and active in this process. */
export function isRing1Active(): boolean {
  return tearShm() !== null;
}

/** Resets the cached `TearShm` handle (for tests switching `TEAR_SHM_PATH`). */
export function resetTearShmCache(): void {
  cachedShm?.close();
  cachedShm = null;
  cachedPath = undefined;
}

export interface InitTearShmOptions {
  readonly epochNs?: bigint;
  readonly seed?: bigint;
  readonly mode?: TearMode;
  readonly netStrict?: number;
  readonly vpid?: bigint;
  readonly monoBaseNs?: bigint;
}

/** Initializes a 4,096-byte `TEAR_SHM` file with `TEAR_SHM_MAGIC` and initial fields. */
export function initTearShmFile(path: string, opts: InitTearShmOptions = {}): void {
  const epochNs = opts.epochNs ?? TEAR_DEFAULT_EPOCH_NS;
  const seed = opts.seed ?? TEAR_DEFAULT_SEED;
  const mode = opts.mode ?? TEAR_MODE.PATCH;
  const netStrict = validateNetStrict(opts.netStrict ?? TEAR_NET_STRICT.UNSET, "initTearShmFile");
  const vpid = opts.vpid ?? 4242n;
  const vppid = vpid > 1n ? vpid - 1n : 1n;
  const monoBaseNs = opts.monoBaseNs ?? 0n;

  const page = Buffer.alloc(TEAR_SHM_PAGE_SIZE);
  page.writeBigUInt64LE(BigInt.asUintN(64, TEAR_SHM_MAGIC), TEAR_SHM_OFFSETS.magic);
  page.writeBigUInt64LE(BigInt.asUintN(64, epochNs), TEAR_SHM_OFFSETS.realtime_ns);
  page.writeBigUInt64LE(BigInt.asUintN(64, epochNs), TEAR_SHM_OFFSETS.epoch_ns);
  page.writeBigUInt64LE(BigInt.asUintN(64, monoBaseNs), TEAR_SHM_OFFSETS.mono_base_ns);
  page.writeBigUInt64LE(0n, TEAR_SHM_OFFSETS.rng_counter);
  page.writeBigUInt64LE(BigInt.asUintN(64, seed), TEAR_SHM_OFFSETS.seed);
  page.writeBigUInt64LE(0n, TEAR_SHM_OFFSETS.priv_rng_counter);
  page.writeUInt32LE(0, TEAR_SHM_OFFSETS.timer_wake_seq);
  page.writeUInt32LE(mode >>> 0, TEAR_SHM_OFFSETS.mode);
  page.writeUInt32LE(0, TEAR_SHM_OFFSETS.timer_mode);
  page.writeUInt32LE(0, TEAR_SHM_OFFSETS.active_slot);
  page.writeBigUInt64LE(0n, TEAR_SHM_OFFSETS.next_timer_ns);
  page.writeBigUInt64LE(BigInt.asUintN(64, vpid), TEAR_SHM_OFFSETS.vpid);
  page.writeBigUInt64LE(BigInt.asUintN(64, vppid), TEAR_SHM_OFFSETS.vppid);
  page.writeBigUInt64LE(BigInt.asUintN(64, vpid + 1n), TEAR_SHM_OFFSETS.vpid_alloc);
  page.writeBigUInt64LE(TEAR_VTID_BASE, TEAR_SHM_OFFSETS.vtid_alloc);
  page.writeUInt32LE(netStrict >>> 0, TEAR_SHM_OFFSETS.net_strict);
  page.writeUInt32LE(0, TEAR_SHM_OFFSETS.allow_loopback_ports_len);

  const fs = rawFs();
  const fd = fs.openSync(path, "w");
  try {
    let written = 0;
    while (written < page.length) {
      written += fs.writeSync(fd, page, written, page.length - written, written);
    }
  } finally {
    fs.closeSync(fd);
  }
}

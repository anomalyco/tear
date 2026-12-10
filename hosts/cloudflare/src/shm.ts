/**
 * `TEAR_SHM` per-node RNG slot swapping (Ring 1 `libtear_det` ABI, `crates/tear-det/c/tear_shm.h`).
 *
 * Each Durable Object (`do:<Class>/<name>`), D1 database (`d1:<binding>`), and the Worker gets its
 * own deterministic `(seed, rng_counter)` slot in `TEAR_SHM`, so evicting or reordering DO-A never
 * shifts DO-B's C SQLite `random()` / `randomblob()` stream.
 *
 * Slots `1..=31` are pinned directly in `TEAR_SHM->slots[0..30]`; any additional nodes (32+) spill
 * through slot `32` by saving/restoring `(seed, rng_counter)` on enter/leave.
 */
import { closeSync, existsSync, openSync, readSync, writeSync } from "node:fs";
import { capturedDetLibPath, currentShmPath } from "@tear/host/system";

const TEAR_SHM_MAGIC = 0x5445415253484d33n; // "TEARSHM3"
const OFF_MAGIC = 0;
const OFF_REALTIME_NS = 8;
const OFF_ACTIVE_SLOT = 68;
const OFF_SLOTS = 664;
const SLOT_SIZE = 16;
const MAX_PINNED_SLOTS = 31;
const SPILL_SLOT = 32;

/**
 * Locates `libtear_det` when this process is running under Ring 1 (`TEAR_SHM_PATH` is active and
 * `TEAR_DET_LIB` or `LD_PRELOAD` / `DYLD_INSERT_LIBRARIES` points to `libtear_det`). Never
 * `dlopen`s `libtear_det` mid-process without an active `TEAR_SHM_PATH`.
 */
const CAPTURED_SHM_PATH = process.env["TEAR_SHM_PATH"];
const CAPTURED_DET_LIB = process.env["TEAR_DET_LIB"];
const CAPTURED_LD_PRELOAD = process.env["LD_PRELOAD"];
const CAPTURED_DYLD_INSERT = process.env["DYLD_INSERT_LIBRARIES"];

export function detLibPath(): string | null {
  const shm = currentShmPath() || CAPTURED_SHM_PATH;
  if (shm === undefined || shm === "" || !existsSync(shm)) return null;
  const fromHost = capturedDetLibPath();
  if (fromHost !== null && existsSync(fromHost)) return fromHost;
  const direct = process.env["TEAR_DET_LIB"] || CAPTURED_DET_LIB;
  if (direct !== undefined && direct !== "" && existsSync(direct)) return direct;
  const ldPreload = process.env["LD_PRELOAD"] || CAPTURED_LD_PRELOAD;
  if (ldPreload !== undefined && ldPreload !== "") {
    for (const part of ldPreload.split(/[:\s]+/)) {
      if (part !== "" && /libtear_det\.(so|dylib)|tear_det\.dll/.test(part) && existsSync(part)) return part;
    }
  }
  const dyld = process.env["DYLD_INSERT_LIBRARIES"] || CAPTURED_DYLD_INSERT;
  if (dyld !== undefined && dyld !== "") {
    for (const part of dyld.split(":")) {
      if (part !== "" && /libtear_det\.(so|dylib)|tear_det\.dll/.test(part) && existsSync(part)) return part;
    }
  }
  return null;
}

interface SpillState {
  readonly seed: bigint;
  counter: bigint;
}

interface StackFrame {
  readonly prevSlot: number;
  readonly prevSpillKey: string | null;
}

/**
 * Manages `TEAR_SHM->active_slot` and `TEAR_SHM->slots[0..31]` via direct `pread`/`pwrite` on the
 * `TEAR_SHM_PATH` backing file (coherent with `libtear_det`'s `MAP_SHARED` mapping in the kernel
 * page cache, with zero FFI overhead).
 */
export class ShmSlots {
  private readonly fd: number;
  private readonly pinned = new Map<string, number>();
  private readonly spilled = new Map<string, SpillState>();
  private readonly stack: StackFrame[] = [];
  private currentSlot = 0;
  private currentSpillKey: string | null = null;
  private lastRealtimeNs: bigint | null = null;
  private nextSlot = 1;
  private closed = false;

  private readonly u32Buf = Buffer.alloc(4);
  private readonly u64Buf = Buffer.alloc(8);
  private readonly slotBuf = Buffer.alloc(16);

  private constructor(fd: number) {
    this.fd = fd;
  }

  /** Opens `TEAR_SHM_PATH` if set and valid; returns `null` outside Ring 1. */
  static open(): ShmSlots | null {
    const path = currentShmPath() || CAPTURED_SHM_PATH;
    if (path === undefined || path === "" || !existsSync(path)) return null;
    let fd: number;
    try {
      fd = openSync(path, "r+");
    } catch {
      return null;
    }
    try {
      const hdr = Buffer.alloc(8);
      if (readSync(fd, hdr, 0, 8, OFF_MAGIC) !== 8 || hdr.readBigUInt64LE(0) !== TEAR_SHM_MAGIC) {
        closeSync(fd);
        return null;
      }
      return new ShmSlots(fd);
    } catch {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
      return null;
    }
  }

  private writeSlot(slot: number, seed: bigint, counter: bigint): void {
    this.slotBuf.writeBigUInt64LE(seed, 0);
    this.slotBuf.writeBigUInt64LE(counter, 8);
    writeSync(this.fd, this.slotBuf, 0, SLOT_SIZE, OFF_SLOTS + (slot - 1) * SLOT_SIZE);
  }

  private readSlotCounter(slot: number): bigint {
    readSync(this.fd, this.u64Buf, 0, 8, OFF_SLOTS + (slot - 1) * SLOT_SIZE + 8);
    return this.u64Buf.readBigUInt64LE(0);
  }

  private setActiveSlot(slot: number): void {
    this.u32Buf.writeUInt32LE(slot, 0);
    writeSync(this.fd, this.u32Buf, 0, 4, OFF_ACTIVE_SLOT);
    this.currentSlot = slot;
  }

  /** Syncs `TEAR_SHM->realtime_ns` if `nowNs` changed (keeps C SQLite clocks locked to `VirtualClock`). */
  syncClock(nowNs: bigint): void {
    if (this.closed || this.lastRealtimeNs === nowNs) return;
    this.lastRealtimeNs = nowNs;
    this.u64Buf.writeBigUInt64LE(nowNs, 0);
    writeSync(this.fd, this.u64Buf, 0, 8, OFF_REALTIME_NS);
  }

  /** Activates `key`'s RNG slot (1..=32), pushing the previous slot onto the stack. */
  enter(key: string, seed: bigint, nowNs?: bigint): void {
    if (this.closed) return;
    if (nowNs !== undefined) this.syncClock(nowNs);
    if (this.currentSlot === SPILL_SLOT && this.currentSpillKey !== null) {
      const st = this.spilled.get(this.currentSpillKey);
      if (st !== undefined) st.counter = this.readSlotCounter(SPILL_SLOT);
    }
    this.stack.push({ prevSlot: this.currentSlot, prevSpillKey: this.currentSpillKey });

    let slot = this.pinned.get(key);
    if (slot !== undefined) {
      this.currentSpillKey = null;
      this.setActiveSlot(slot);
      return;
    }
    if (this.nextSlot <= MAX_PINNED_SLOTS) {
      slot = this.nextSlot++;
      this.pinned.set(key, slot);
      this.writeSlot(slot, seed, 0n);
      this.currentSpillKey = null;
      this.setActiveSlot(slot);
      return;
    }
    let st = this.spilled.get(key);
    if (st === undefined) {
      st = { seed, counter: 0n };
      this.spilled.set(key, st);
    }
    this.writeSlot(SPILL_SLOT, st.seed, st.counter);
    this.currentSpillKey = key;
    this.setActiveSlot(SPILL_SLOT);
  }

  /** Restores the previous RNG slot. */
  leave(): void {
    if (this.closed) return;
    const frame = this.stack.pop();
    if (frame === undefined) return;
    if (this.currentSlot === SPILL_SLOT && this.currentSpillKey !== null) {
      const st = this.spilled.get(this.currentSpillKey);
      if (st !== undefined) st.counter = this.readSlotCounter(SPILL_SLOT);
    }
    if (frame.prevSlot === SPILL_SLOT && frame.prevSpillKey !== null) {
      const st = this.spilled.get(frame.prevSpillKey);
      if (st !== undefined) this.writeSlot(SPILL_SLOT, st.seed, st.counter);
    }
    this.currentSpillKey = frame.prevSpillKey;
    this.setActiveSlot(frame.prevSlot);
  }

  /** Runs `fn` with `key`'s RNG slot active (restoring the previous slot on return or throw). */
  withNode<T>(key: string, seed: bigint, nowNs: bigint | undefined, fn: () => T): T {
    this.enter(key, seed, nowNs);
    try {
      return fn();
    } finally {
      this.leave();
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.u32Buf.writeUInt32LE(0, 0);
      writeSync(this.fd, this.u32Buf, 0, 4, OFF_ACTIVE_SLOT);
    } catch {
      // ignore
    }
    try {
      closeSync(this.fd);
    } catch {
      // ignore
    }
  }
}

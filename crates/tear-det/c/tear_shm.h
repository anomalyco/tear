#ifndef TEAR_SHM_H
#define TEAR_SHM_H

#include <stddef.h>
#include <stdint.h>

#define TEAR_SHM_MAGIC           0x5445415253484d33ULL /* "TEARSHM3" */
#define TEAR_DEFAULT_EPOCH_NS    1767225600000000000ULL /* 2026-01-01T00:00:00Z */
#define TEAR_DEFAULT_MONO_NS     0ULL                   /* 0-based at epoch */
#define TEAR_DEFAULT_SEED        0x9e3779b97f4a7c15ULL
#define TEAR_SHM_MAX_SLOTS       32
#define TEAR_SHM_PID_MAP_LEN     32
#define TEAR_SHM_GROUP_MAP_LEN   32
#define TEAR_SHM_SESSION_MAP_LEN 32
#define TEAR_SHM_PID_HISTORY_LEN 128
#define TEAR_SHM_TCP_MAP_LEN     64
#define TEAR_SHM_ALLOW_PORTS_LEN 16

/* Execution mode (stored in tear_shm_t.mode) */
#define TEAR_MODE_PASSTHROUGH    0u
#define TEAR_MODE_PATCH          1u
#define TEAR_MODE_WATCH          2u

/* Timer mode (stored in tear_shm_t.timer_mode) */
#define TEAR_TIMER_OFF           0u
#define TEAR_TIMER_EXTERNAL      1u
#define TEAR_TIMER_AUTO          2u

/* Dynamic network strictness (stored in tear_shm_t.net_strict) */
#define TEAR_NET_STRICT_UNSET    0u /* inherit from TEAR_NET_STRICT env */
#define TEAR_NET_STRICT_EXTERNAL 1u /* external blocked; loopback & Unix allowed */
#define TEAR_NET_STRICT_ALL      2u /* external + unallowlisted loopback + external Unix blocked */

/*
 * One pid_map slot. The byte layout is two little-endian-ordered u32 words
 * (real pid first, then virtual pid) and is exactly 8 bytes, so the Linux
 * shim and the Rust TearShm view each slot as a single atomic uint64_t
 * (see tear_pid_map_u64_t in c/linux/libtear_det.c and TearPidMapEntry in
 * src/shm.rs). Keep sizeof == 8 or that packed view breaks.
 */
typedef struct {
    uint32_t real_pid;
    uint32_t virt_pid;
} tear_pid_map_entry_t;

typedef struct {
    uint64_t seed;
    uint64_t rng_counter;
} tear_rng_slot_t;

typedef struct {
    uint16_t local_port;
    uint16_t orig_port_be;
    uint32_t orig_ip_be;
} tear_tcp_map_entry_t;

/*
 * Unified cross-OS shared memory page (fits inside one 4096-byte page).
 * Offsets 0..48 are ABI-stable across Linux, macOS, Windows, and Rust:
 *   0:  magic
 *   8:  realtime_ns
 *   16: epoch_ns
 *   24: mono_base_ns
 *   32: rng_counter
 *   40: seed
 */
typedef struct {
    uint64_t magic;                   /* 0:  TEAR_SHM_MAGIC */
    uint64_t realtime_ns;             /* 8:  virtual wall clock (Unix epoch ns) */
    uint64_t epoch_ns;                /* 16: virtual boot epoch (Unix epoch ns) */
    uint64_t mono_base_ns;            /* 24: monotonic value at epoch (default 0) */
    uint64_t rng_counter;             /* 32: atomic SplitMix64 public counter */
    uint64_t seed;                    /* 40: active trial/node seed */
    uint64_t priv_rng_counter;        /* 48: atomic SplitMix64 private/blinding stream */
    uint32_t timer_wake_seq;          /* 56: futex/wake sequence incremented on clock advance */
    uint32_t mode;                    /* 60: TEAR_MODE_{PASSTHROUGH,PATCH,WATCH} */
    uint32_t timer_mode;              /* 64: TEAR_TIMER_{OFF,EXTERNAL,AUTO} */
    uint32_t active_slot;             /* 68: 0 = direct (seed, rng_counter), 1..32 = slots[slot-1] */
    uint64_t next_timer_ns;           /* 72: earliest pending virtual realtime_ns deadline (0 = none) */

    /* Virtual identity & child PID/TID allocation */
    uint64_t vpid;                    /* 80: root virtual PID (default 4242) */
    uint64_t vppid;                   /* 88: root virtual PPID (default 4241) */
    uint64_t vpid_alloc;              /* 96: monotonic child virtual PID allocator (starts at 4243) */
    uint64_t vtid_alloc;              /* 104: monotonic virtual TID allocator (starts at 1) */
    uint64_t root_real_pid;           /* 112: real OS PID of root process */

    /* Watch-mode main-thread counters (strictly tls_is_main + CLOCK_REALTIME-only!) */
    uint64_t cnt_main_realtime_clock; /* 120 */
    uint64_t cnt_main_rand;           /* 128 */

    /* Telemetry counters */
    uint64_t cnt_libc_clock;
    uint64_t cnt_vdso_clock;
    uint64_t cnt_seccomp_clock;
    uint64_t cnt_tsc_traps;
    uint64_t cnt_mach_clock;
    uint64_t cnt_cf_clock;
    uint64_t cnt_rusage;
    uint64_t cnt_libc_rand;
    uint64_t cnt_vdso_rand;
    uint64_t cnt_seccomp_rand;
    uint64_t cnt_dev_rand;
    uint64_t cnt_cc_rand;
    uint64_t cnt_ossl_rand;
    uint64_t cnt_sqlite_rand;
    uint64_t cnt_stat;
    uint64_t cnt_write_tracked;
    uint64_t cnt_readdir_sorted;
    uint64_t cnt_mkdtemp;
    uint64_t cnt_uname;
    uint64_t cnt_math;
    uint64_t cnt_timers_fired;
    uint64_t cnt_timer_advances;
    uint64_t cnt_vtimer;
    uint64_t cnt_vsleep;
    uint64_t cnt_pool_gates;
    uint64_t cnt_net_redirect;
    uint64_t cnt_net_blocked;
    uint64_t cnt_dns;
    uint64_t cnt_nw_hook;
    uint64_t cnt_cfproxy_hook;
    uint64_t cnt_execve;
    uint64_t cnt_execve_blocked;
    uint64_t cnt_inline_ok;
    uint64_t cnt_inline_fail;

    /* Real-to-virtual PID map for ppid lookup across child processes */
    tear_pid_map_entry_t pid_map[TEAR_SHM_PID_MAP_LEN];

    /* Per-node RNG slots (optional; active_slot 1..32 selects slots[active_slot-1]) */
    tear_rng_slot_t slots[TEAR_SHM_MAX_SLOTS];

    /* Last raw TCP redirected destination table (local_port -> orig_ip_be, orig_port_be) */
    tear_tcp_map_entry_t tcp_map[TEAR_SHM_TCP_MAP_LEN];
    uint32_t tcp_map_idx;
    uint32_t trial_gen;

    /* Dynamic network controls (offsets 1696..1736) */
    uint32_t net_strict;                                  /* 1696: TEAR_NET_STRICT_{UNSET,EXTERNAL,ALL} */
    uint32_t allow_loopback_ports_len;                    /* 1700: 0..=16 active entries */
    uint16_t allow_loopback_ports[TEAR_SHM_ALLOW_PORTS_LEN]; /* 1704: dynamic loopback port allowlist */

    /* 1736: the pid of the process image the macOS shim was launched into through
     * DYLD_INSERT_LIBRARIES (the first to claim it; released across an execve). tear checks it
     * names the host it started once the host replies, so a host that lost the variable (SIP
     * drops it through /bin/sh and /usr/bin/env) fails at open instead of running on the real
     * clock. 0 = unclaimed; the Linux shim leaves it at 0. */
    uint32_t shim_pid;
    uint32_t reserved0;                                    /* 1740: pad to 8-byte alignment */
    tear_pid_map_entry_t group_map[TEAR_SHM_GROUP_MAP_LEN]; /* 1744: real pgid <-> virtual group id */
    tear_pid_map_entry_t pid_history[TEAR_SHM_PID_HISTORY_LEN]; /* 2000: recent reaped real pid -> virtual pid for delayed siginfo */
    uint32_t pid_history_idx;                              /* 3024: next history ring slot */
    uint32_t reserved1;                                    /* 3028: pad to 8-byte alignment */
    tear_pid_map_entry_t session_map[TEAR_SHM_SESSION_MAP_LEN]; /* 3032: real session id <-> virtual session id */
    uint8_t  reserved[4096 - 3288];                        /* 3288..4096: pad to one 4 KiB page */
} tear_shm_t;

#if defined(__STDC_VERSION__) && __STDC_VERSION__ >= 201112L
_Static_assert(sizeof(tear_pid_map_entry_t) == 8, "tear_pid_map_entry_t must be one packed 8-byte word");
_Static_assert(offsetof(tear_shm_t, pid_map) == 408, "pid_map offset must stay 408");
_Static_assert(offsetof(tear_shm_t, slots) == 664, "slots offset must stay 664");
_Static_assert(offsetof(tear_shm_t, trial_gen) == 1692, "trial_gen offset must stay 1692");
_Static_assert(offsetof(tear_shm_t, net_strict) == 1696, "net_strict offset must be 1696");
_Static_assert(offsetof(tear_shm_t, allow_loopback_ports_len) == 1700, "allow_loopback_ports_len offset must be 1700");
_Static_assert(offsetof(tear_shm_t, allow_loopback_ports) == 1704, "allow_loopback_ports offset must be 1704");
_Static_assert(offsetof(tear_shm_t, shim_pid) == 1736, "shim_pid offset must be 1736");
_Static_assert(offsetof(tear_shm_t, reserved0) == 1740, "reserved0 offset must be 1740");
_Static_assert(offsetof(tear_shm_t, group_map) == 1744, "group_map offset must be 1744");
_Static_assert(offsetof(tear_shm_t, pid_history) == 2000, "pid_history offset must be 2000");
_Static_assert(offsetof(tear_shm_t, pid_history_idx) == 3024, "pid_history_idx offset must be 3024");
_Static_assert(offsetof(tear_shm_t, reserved1) == 3028, "reserved1 offset must be 3028");
_Static_assert(offsetof(tear_shm_t, session_map) == 3032, "session_map offset must be 3032");
_Static_assert(offsetof(tear_shm_t, reserved) == 3288, "reserved offset must be 3288");
_Static_assert(sizeof(tear_shm_t) == 4096, "tear_shm_t must be exactly one 4 KiB page");
#endif

#endif /* TEAR_SHM_H */

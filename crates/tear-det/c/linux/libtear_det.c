#define _GNU_SOURCE
#include <stdio.h>
#include <stdint.h>
#include <stdbool.h>
#include <stdlib.h>
#include <stdarg.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <time.h>
#include <poll.h>
#include <sched.h>
#include <pthread.h>
#include <dirent.h>
#include <pwd.h>
#include <netdb.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/types.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/time.h>
#include <sys/times.h>
#include <sys/timex.h>
#include <ifaddrs.h>
#include <net/if.h>
#include <sys/utsname.h>
#include <sys/sysinfo.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <sys/sysmacros.h>
#include <sys/mman.h>
#include <sys/auxv.h>
#include <sys/personality.h>
#include <sys/prctl.h>
#include <sys/syscall.h>
#include <sys/epoll.h>
#include <sys/select.h>
#include <sys/timerfd.h>
#include <sys/eventfd.h>
#include <sys/uio.h>
#include <signal.h>
#include <setjmp.h>
#include <spawn.h>
#include <ucontext.h>
#include <elf.h>
#include <link.h>
#include <dlfcn.h>
#include <linux/futex.h>
#include <linux/filter.h>
#include <linux/seccomp.h>
#include <linux/audit.h>
#include <stddef.h>
#include <limits.h>
#ifndef PATH_MAX
#define PATH_MAX 4096
#endif

#include "../tear_shm.h"

#if !defined(SYS_newfstatat) && defined(__NR_fstatat)
#define SYS_newfstatat __NR_fstatat
#endif
#ifndef MAP_FIXED_NOREPLACE
#define MAP_FIXED_NOREPLACE 0x100000
#endif
#ifndef AT_EMPTY_PATH
#define AT_EMPTY_PATH 0x1000
#endif
#ifndef ADDR_NO_RANDOMIZE
#define ADDR_NO_RANDOMIZE 0x0040000UL
#endif

// Fixed canonical address for our raw-syscall trampoline page so execve'd children
// inherit the parent's seccomp-bpf IP whitelist without stacking filters or dying!
#define TEAR_TRAMPOLINE_PAGE 0x000070007ea40000ULL

// Linux CLOCK_MONOTONIC boot offset (1s) applied uniformly on top of 0-based shm.mono_base_ns
// so systemd NSS/timer checks see >0 monotonic time without backward jumps across multi-test resets (R4-06, R4-35).
#define TEAR_LINUX_MONO_OFFSET_NS 1000000000ULL

static tear_shm_t default_shm = {
    .magic        = TEAR_SHM_MAGIC,
    .realtime_ns  = TEAR_DEFAULT_EPOCH_NS,
    .epoch_ns     = TEAR_DEFAULT_EPOCH_NS,
    .mono_base_ns = 0,
    .rng_counter  = 0,
    .seed         = TEAR_DEFAULT_SEED,
    .mode         = TEAR_MODE_PATCH,
    .timer_mode   = TEAR_TIMER_OFF,
    .vpid         = 4242,
    .vppid        = 4241,
    .vpid_alloc   = 4243,
    .vtid_alloc   = TEAR_VTID_BASE,
};

static tear_shm_t *volatile g_shm = &default_shm;
static void *volatile g_trampoline_ptr = NULL;

enum { TIMER_OFF = 0, TIMER_IDLE = 1, TIMER_EXTERNAL = 2 };
static int g_timer_mode = TIMER_OFF;
static uint64_t g_idle_grace_ns = 2000000ULL; // 2ms grace for in-flight loopback socket/pipe I/O
static bool g_spoof_1cpu = true;
static bool g_bun_pool_gate = true;
static int g_net_strict = 0;
static bool g_strict_exec = false;
static bool g_strict_sleep = false;
static bool g_fixed_ino = false;
static bool g_tsc_trap = false;
static bool g_segv_handler_installed = false;
static void ensure_segv_guard_handler(void);
// True when libtear_det owns the SIGSEGV disposition (the TSC emulator on
// x86_64, or the fault guard handler installed with it): app handlers are
// chained behind ours and SIGSEGV stays unblocked in emulated masks.
static inline bool segv_owned(void) {
    return g_tsc_trap || g_segv_handler_installed;
}
// Per-thread EFAULT fault guard (see the SIGSEGV handlers near the seccomp
// trap): points at the innermost active setjmp buffer, or NULL. Guards use
// _setjmp/longjmp, never sigsetjmp/siglongjmp: saving the signal mask makes
// an rt_sigprocmask syscall, which this process seccomp-traps, so a
// mask-saving guard inside the SIGSYS handler would recurse forever. The
// handlers run with empty sa_masks and SA_NODEFER, so the interrupted mask
// already matches what the guard needs to restore.
static __thread sigjmp_buf *tls_fault_guard = NULL;
static uint16_t g_switch_port = 0;
static uint16_t g_udp_switch_port = 0;
static uint16_t g_link_port = 0;
#define MAX_ALLOW_LOOPBACK_PORTS 16
static uint16_t g_allow_loopback_ports[MAX_ALLOW_LOOPBACK_PORTS];
static int g_allow_loopback_ports_len = 0;
static char g_allow_loopback_ports_str[256] = {0};
static char g_ossl_mode_str[32] = {0};
#if defined(__aarch64__)
static char g_uname_machine[32] = "aarch64";
#else
static char g_uname_machine[32] = "x86_64";
#endif
static char g_self_so_path[PATH_MAX] = {0};
static char g_self_audit_path[PATH_MAX + 32] = {0};
static char g_shm_path_saved[PATH_MAX] = {0};
static char g_data_dir[PATH_MAX] = {0};
static size_t g_data_dir_len = 0;
static char g_shared_dir[PATH_MAX] = {0};
static size_t g_shared_dir_len = 0;
static char g_home_dir[PATH_MAX] = {0};
static size_t g_home_dir_len = 0;
static bool g_passthrough_child = false;
static volatile int g_shm_trial1_reset = 0;
static volatile int g_shm_pwrite_epoch_seen = 0;
static volatile int g_io_dirty = 1;

static pid_t g_main_tid = 0;
static volatile pid_t g_cached_real_pid = 0;
static bool g_is_root_proc = false;
static pid_t g_my_vpid = 4242;
static pid_t g_my_vppid = 4241;
static uid_t g_real_uid = 0;
static gid_t g_real_gid = 0;
static __thread bool tls_is_main = false;
static __thread uint8_t tls_in_sync_wait = 0;
static __thread uint8_t tls_is_runtime_daemon = 0;
static __thread uint8_t tls_daemon_clock_reads = 0;
static __thread uint64_t tls_daemon_clock_bump_ns = 0;
static __thread uint64_t tls_thread_rng_tag = 0;
static __thread uint32_t tls_bg_rng_gen = 0;
static __thread uint64_t tls_bg_rng_counter = 0;
static __thread uint64_t tls_bg_priv_counter = 0;
static __thread pid_t tls_pending_fork_vpid = 0;
static __thread pid_t tls_vtid = 0;
static __thread pid_t tls_vtid_real_tid = 0;
static __thread uint32_t tls_vtid_gen = 0;
#define MAX_TRACKED_VTIDS 2048
/* Per-slot seqlock: seq 0 = empty, odd = writer owns, even > 0 = published.
 * Pure atomics: no spinlock, so a signal handler calling gettid cannot
 * deadlock on a lock held by the interrupted context and a fork child
 * cannot inherit a stuck lock. */
typedef struct {
    volatile uint32_t seq;
    volatile uint32_t pad;
    volatile uint64_t meta; /* real_tgid << 32 | real_tid */
    volatile uint64_t data; /* gen << 32 | virt_tid */
} tracked_vtid_t;
static tracked_vtid_t g_tracked_vtids[MAX_TRACKED_VTIDS];

typedef enum {
    VFD_NONE = 0,
    VFD_PROC_DIR,
    VFD_TASK_ROOT,
    VFD_TASK_DIR,
    VFD_LEAF
} virtual_fd_kind_t;
typedef struct {
    volatile uint32_t seq;
    volatile uint32_t kind;
    volatile uint32_t tid;
    volatile uint32_t gen;
    volatile uint32_t dir_pos;
    char path[64];
} virtual_fd_entry_t;
/* Fixed-size chunks are allocated on demand and never moved or copied, so
 * concurrent opens and reads never observe a stale table snapshot. Memory is
 * bounded by the highest fd chunk touched, and losing a chunk-creation race
 * unmaps its unpublished allocation immediately. */
#define VFD_CHUNK_BITS 12
#define VFD_CHUNK_SIZE (1u << VFD_CHUNK_BITS)
#define VFD_CHUNK_MASK (VFD_CHUNK_SIZE - 1u)
#define MAX_VFD_CHUNKS 65536
static virtual_fd_entry_t *volatile g_vfd_chunks[MAX_VFD_CHUNKS];

typedef enum {
    VLEAF_NONE = 0,
    VLEAF_STAT,
    VLEAF_STATUS,
    VLEAF_STATM,
    VLEAF_COMM,
    VLEAF_ENVIRON
} vleaf_t;

typedef enum {
    VP_NONE = 0,
    VP_BLOCKED,
    VP_PROC_DIR,
    VP_TASK_ROOT,
    VP_TASK_DIR,
    VP_TASK_LEAF,
    VP_PROC_LEAF,
    VP_SELF_LINK,
    VP_THREAD_SELF_LINK
} vpath_kind_t;

typedef struct {
    vpath_kind_t kind;
    vleaf_t leaf;
    pid_t tid;
    char canon[96];
    char raw[96];
} vpath_t;

static int resolve_vproc_path(int dirfd, const char *pathname, bool follow_final, vpath_t *out);
static long tear_raw_syscall6(long nr, long a1, long a2, long a3, long a4, long a5, long a6);
static pid_t current_vpid(void);
static pid_t current_vtid(void);

static void vfd_path_read(const virtual_fd_entry_t *e, char *tmp, size_t cap) {
    if (!tmp || cap == 0) return;
    size_t i = 0;
    for (; i + 1 < cap && i < sizeof(e->path); i++) {
        char c = __atomic_load_n((const char *)&e->path[i], __ATOMIC_RELAXED);
        tmp[i] = c;
        if (c == '\0') return;
    }
    tmp[i] = '\0';
}

static void vfd_path_write(virtual_fd_entry_t *e, const char *path) {
    size_t i = 0;
    if (path) {
        for (; i + 1 < sizeof(e->path) && path[i]; i++) {
            __atomic_store_n(&e->path[i], path[i], __ATOMIC_RELAXED);
        }
    }
    for (; i < sizeof(e->path); i++) {
        __atomic_store_n(&e->path[i], 0, __ATOMIC_RELAXED);
    }
}

static virtual_fd_entry_t *vfd_entry_get(int fd, bool create) {
    if (fd < 0) return NULL;
    unsigned int ufd = (unsigned int)fd;
    size_t ci = (size_t)(ufd >> VFD_CHUNK_BITS);
    if (ci >= MAX_VFD_CHUNKS) return NULL;
    virtual_fd_entry_t *chunk = __atomic_load_n(&g_vfd_chunks[ci], __ATOMIC_ACQUIRE);
    if (!chunk) {
        if (!create) return NULL;
        size_t bytes = (size_t)VFD_CHUNK_SIZE * sizeof(virtual_fd_entry_t);
        void *p = (void *)tear_raw_syscall6(SYS_mmap, 0, (long)bytes,
                                            PROT_READ | PROT_WRITE,
                                            MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if ((long)p < 0 && (long)p >= -4095) return NULL;
        chunk = (virtual_fd_entry_t *)p;
        virtual_fd_entry_t *expected = NULL;
        if (!__atomic_compare_exchange_n(&g_vfd_chunks[ci], &expected, chunk,
                                         false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
            tear_raw_syscall6(SYS_munmap, (long)chunk, (long)bytes, 0, 0, 0, 0);
            chunk = expected;
        }
    }
    return &chunk[ufd & VFD_CHUNK_MASK];
}

static uint32_t vfd_dir_get_pos(int fd) {
    virtual_fd_entry_t *e = vfd_entry_get(fd, false);
    if (!e) return 0;
    uint32_t s = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
    if (s == 0 || (s & 1u)) return 0;
    return __atomic_load_n(&e->dir_pos, __ATOMIC_RELAXED);
}

static void vfd_dir_set_pos(int fd, uint32_t pos) {
    virtual_fd_entry_t *e = vfd_entry_get(fd, false);
    if (!e) return;
    uint32_t s = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
    if (s == 0 || (s & 1u)) return;
    __atomic_store_n(&e->dir_pos, pos, __ATOMIC_RELAXED);
}

static bool vfd_read(int fd, virtual_fd_kind_t *kind, pid_t *tid, uint32_t *gen,
                     char *path, size_t path_cap) {
    virtual_fd_entry_t *e = vfd_entry_get(fd, false);
    if (!e) return false;
    for (int attempt = 0; attempt < 1000000; attempt++) {
        uint32_t s1 = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
        if (s1 == 0) return false;
        if (s1 & 1u) {
#if defined(__x86_64__)
            __asm__ volatile("pause" ::: "memory");
#elif defined(__aarch64__)
            __asm__ volatile("yield" ::: "memory");
#endif
            continue;
        }
        uint32_t k = __atomic_load_n(&e->kind, __ATOMIC_RELAXED);
        uint32_t ti = __atomic_load_n(&e->tid, __ATOMIC_RELAXED);
        uint32_t g = __atomic_load_n(&e->gen, __ATOMIC_RELAXED);
        char tmp[64];
        vfd_path_read(e, tmp, sizeof(tmp));
        uint32_t s2 = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
        if (s1 != s2) continue;
        if (k == VFD_NONE || tmp[0] == '\0') return false;
        if (kind) *kind = (virtual_fd_kind_t)k;
        if (tid) *tid = (pid_t)ti;
        if (gen) *gen = g;
        if (path && path_cap > 0) {
            size_t i = 0;
            for (; i + 1 < path_cap && tmp[i]; i++) path[i] = tmp[i];
            path[i] = '\0';
        }
        return true;
    }
    return false;
}

static bool vfd_write(int fd, virtual_fd_kind_t kind, pid_t tid, uint32_t gen, const char *path) {
    if (!path) return false;
    virtual_fd_entry_t *e = vfd_entry_get(fd, true);
    if (!e) return false;
    uint32_t s0 = 0;
    for (;;) {
        s0 = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
        if (s0 & 1u) continue;
        if (__atomic_compare_exchange_n(&e->seq, &s0, s0 + 1u, false,
                                        __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) break;
    }
    __atomic_store_n(&e->kind, (uint32_t)kind, __ATOMIC_RELAXED);
    __atomic_store_n(&e->tid, (uint32_t)tid, __ATOMIC_RELAXED);
    __atomic_store_n(&e->gen, gen, __ATOMIC_RELAXED);
    __atomic_store_n(&e->dir_pos, 0, __ATOMIC_RELAXED);
    vfd_path_write(e, path);
    __atomic_store_n(&e->seq, s0 + 2u, __ATOMIC_RELEASE);
    return true;
}

static void vfd_clear_entry(virtual_fd_entry_t *e) {
    uint32_t s0 = 0;
    for (;;) {
        s0 = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
        if (s0 & 1u) continue;
        if (s0 == 0 && __atomic_load_n(&e->kind, __ATOMIC_RELAXED) == VFD_NONE) return;
        if (__atomic_compare_exchange_n(&e->seq, &s0, s0 + 1u, false,
                                        __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) break;
    }
    __atomic_store_n(&e->kind, VFD_NONE, __ATOMIC_RELAXED);
    __atomic_store_n(&e->tid, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&e->gen, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&e->dir_pos, 0, __ATOMIC_RELAXED);
    vfd_path_write(e, "");
    __atomic_store_n(&e->seq, s0 + 2u, __ATOMIC_RELEASE);
}

static void vfd_clear(int fd) {
    virtual_fd_entry_t *e = vfd_entry_get(fd, false);
    if (!e) return;
    vfd_clear_entry(e);
}

static void vfd_copy_fd(int oldfd, int newfd) {
    if (oldfd == newfd) return;
    virtual_fd_kind_t kind = VFD_NONE;
    pid_t tid = 0;
    uint32_t gen = 0;
    char path[64];
    if (vfd_read(oldfd, &kind, &tid, &gen, path, sizeof(path))) {
        uint32_t pos = vfd_dir_get_pos(oldfd);
        if (vfd_write(newfd, kind, tid, gen, path)) vfd_dir_set_pos(newfd, pos);
    } else {
        vfd_clear(newfd);
    }
}

static void vfd_clear_range(unsigned int first, unsigned int last) {
    if (first > last) return;
    size_t c0 = (size_t)(first >> VFD_CHUNK_BITS);
    size_t c1 = (size_t)(last >> VFD_CHUNK_BITS);
    if (c0 >= MAX_VFD_CHUNKS) return;
    if (c1 >= MAX_VFD_CHUNKS) c1 = MAX_VFD_CHUNKS - 1;
    for (size_t ci = c0; ci <= c1; ci++) {
        virtual_fd_entry_t *chunk = __atomic_load_n(&g_vfd_chunks[ci], __ATOMIC_ACQUIRE);
        if (!chunk) continue;
        unsigned int lo = (ci == c0) ? (first & VFD_CHUNK_MASK) : 0u;
        unsigned int hi = (ci == c1) ? (last & VFD_CHUNK_MASK) : (VFD_CHUNK_SIZE - 1u);
        for (unsigned int ei = lo; ei <= hi; ei++) {
            vfd_clear_entry(&chunk[ei]);
        }
    }
}

static void vfd_fork_reset_odd(void) {
    for (size_t ci = 0; ci < MAX_VFD_CHUNKS; ci++) {
        virtual_fd_entry_t *chunk = __atomic_load_n(&g_vfd_chunks[ci], __ATOMIC_ACQUIRE);
        if (!chunk) continue;
        for (size_t ei = 0; ei < VFD_CHUNK_SIZE; ei++) {
            virtual_fd_entry_t *e = &chunk[ei];
            if ((__atomic_load_n(&e->seq, __ATOMIC_ACQUIRE) & 1u) == 0) continue;
            __atomic_store_n(&e->kind, VFD_NONE, __ATOMIC_RELAXED);
            __atomic_store_n(&e->tid, 0, __ATOMIC_RELAXED);
            __atomic_store_n(&e->gen, 0, __ATOMIC_RELAXED);
            __atomic_store_n(&e->dir_pos, 0, __ATOMIC_RELAXED);
            vfd_path_write(e, "");
            __atomic_store_n(&e->seq, 0, __ATOMIC_RELEASE);
        }
    }
}
static volatile uint32_t g_main_child_rng_seq = 0;
static volatile uint32_t g_bg_rng_tid_seq = 0;
static uintptr_t g_ldso_lo = 0, g_ldso_hi = 0;
#define CNT_MAIN_RT_CLK() do { if (tls_is_main && !tls_in_sync_wait) __atomic_add_fetch(&g_shm->cnt_main_realtime_clock, 1, __ATOMIC_RELAXED); } while (0)
#define CNT_MAIN_RND()    do { if (tls_is_main) __atomic_add_fetch(&g_shm->cnt_main_rand, 1, __ATOMIC_RELAXED); } while (0)
static inline bool is_passthrough(void) {
    return __atomic_load_n(&g_shm->mode, __ATOMIC_RELAXED) == TEAR_MODE_PASSTHROUGH;
}
typedef union {
    tear_pid_map_entry_t e;
    uint64_t u64;
} tear_pid_map_u64_t;
_Static_assert(sizeof(tear_pid_map_entry_t) == sizeof(uint64_t), "tear_pid_map_entry_t must be 8 bytes");
_Static_assert((offsetof(tear_shm_t, pid_map) % 8) == 0, "pid_map must be 8-byte aligned");

static inline uint64_t pack_pid_map_entry(uint32_t real_pid, uint32_t virt_pid) {
    tear_pid_map_u64_t u;
    u.e.real_pid = real_pid;
    u.e.virt_pid = virt_pid;
    return u.u64;
}
static volatile int g_futex_filter_installed = 0;

#ifndef SECCOMP_FILTER_FLAG_TSYNC
#define SECCOMP_FILTER_FLAG_TSYNC 1
#endif

#define CNT(field) __atomic_add_fetch(&g_shm->field, 1, __ATOMIC_RELAXED)

// ---------------- Spinlock (100% async-signal-safe inside SIGSYS) ----------------
typedef volatile int tear_spin_t;
static inline void spin_lock(tear_spin_t *lk) {
    while (__atomic_test_and_set(lk, __ATOMIC_ACQUIRE)) {
#if defined(__x86_64__)
        __asm__ volatile("pause" ::: "memory");
#elif defined(__aarch64__)
        __asm__ volatile("yield" ::: "memory");
#endif
    }
}
static inline void spin_unlock(tear_spin_t *lk) {
    __atomic_clear(lk, __ATOMIC_RELEASE);
}

// ---------------- Cross-Arch Whitelisted Raw Syscall ----------------
extern const char tear_fallback_syscall_insn[];

__attribute__((noinline, noclone))
static long tear_raw_syscall6(long nr, long a1, long a2, long a3, long a4, long a5, long a6) {
    void *tramp = g_trampoline_ptr;
#if defined(__x86_64__)
    long ret;
    register long r10 __asm__("r10") = a4;
    register long r8  __asm__("r8")  = a5;
    register long r9  __asm__("r9")  = a6;
    if (__builtin_expect(tramp != NULL, 1)) {
        __asm__ volatile (
            "call *%[fn]\n"
            : "=a"(ret)
            : [fn]"r"(tramp), "a"(nr), "D"(a1), "S"(a2), "d"(a3), "r"(r10), "r"(r8), "r"(r9)
            : "rcx", "r11", "memory"
        );
    } else {
        __asm__ volatile (
            ".global tear_fallback_syscall_insn\n"
            "tear_fallback_syscall_insn:\n"
            "syscall\n"
            : "=a"(ret)
            : "a"(nr), "D"(a1), "S"(a2), "d"(a3), "r"(r10), "r"(r8), "r"(r9)
            : "rcx", "r11", "memory"
        );
    }
    return ret;
#elif defined(__aarch64__)
    register long x8 __asm__("x8") = nr;
    register long x0 __asm__("x0") = a1;
    register long x1 __asm__("x1") = a2;
    register long x2 __asm__("x2") = a3;
    register long x3 __asm__("x3") = a4;
    register long x4 __asm__("x4") = a5;
    register long x5 __asm__("x5") = a6;
    if (__builtin_expect(tramp != NULL, 1)) {
        register void *x16 __asm__("x16") = tramp;
        __asm__ volatile (
            "blr %[fn]\n"
            : "+r"(x0)
            : [fn]"r"(x16), "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5)
            : "x30", "memory", "cc"
        );
    } else {
        __asm__ volatile (
            ".global tear_fallback_syscall_insn\n"
            "tear_fallback_syscall_insn:\n"
            "svc #0\n"
            : "+r"(x0)
            : "r"(x8), "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5)
            : "memory", "cc"
        );
    }
    return x0;
#else
#error "Unsupported architecture"
#endif
}

static void setup_trampoline_page(void) {
    size_t pgsz = (size_t)getauxval(AT_PAGESZ);
    if (pgsz < 4096 || pgsz > 65536) pgsz = 65536;
    // Use RW first then RX so W^X / SELinux / ARM64 PROT_BTI kernels never reject RWX!
    void *p = (void *)tear_raw_syscall6(
        SYS_mmap, (long)TEAR_TRAMPOLINE_PAGE, (long)pgsz,
        PROT_READ | PROT_WRITE,
        MAP_PRIVATE | MAP_ANONYMOUS | MAP_FIXED_NOREPLACE, -1, 0);
    if ((uintptr_t)p == TEAR_TRAMPOLINE_PAGE) {
#if defined(__x86_64__)
        uint8_t code[3] = { 0x0f, 0x05, 0xc3 };
        memcpy(p, code, sizeof(code));
#elif defined(__aarch64__)
        // bti c (d503245f); svc #0 (d4000001); ret (d65f03c0)
        uint32_t code[3] = { 0xd503245fu, 0xd4000001u, 0xd65f03c0u };
        memcpy(p, code, sizeof(code));
        __builtin___clear_cache((char *)p, (char *)p + 16);
#endif
        tear_raw_syscall6(SYS_mprotect, (long)p, (long)pgsz, PROT_READ | PROT_EXEC, 0, 0, 0);
        g_trampoline_ptr = p;
    } else if ((long)p == -EEXIST) {
        g_trampoline_ptr = (void *)TEAR_TRAMPOLINE_PAGE;
    } else if ((long)p > 0 && (uintptr_t)p < (uintptr_t)-4096ULL) {
        tear_raw_syscall6(SYS_munmap, (long)p, (long)pgsz, 0, 0, 0, 0);
    }
}

// Exported helpers for test harnesses / FFI
__attribute__((visibility("default")))
tear_shm_t *tear_det_shm(void) { return g_shm; }
static __thread uint64_t tls_mono_spin_reads = 0;
static __thread uint64_t tls_last_mono_rt = 0;
static __thread uint64_t tls_last_mono_ep = 0;
static volatile uint64_t g_mono_spin_offset = 0;
static volatile uint64_t g_mono_floor = 0;
static volatile uint64_t g_last_mono_ep = 0;
static volatile uint32_t g_last_mono_tgen = 0;
static volatile uint64_t g_mktemp_counter = 0;
static inline void reset_mono_trial_state(void) {
    tls_mono_spin_reads = 0;
    __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_SEQ_CST);
    __atomic_store_n(&g_mono_floor, 0, __ATOMIC_SEQ_CST);
    __atomic_store_n(&g_mktemp_counter, 0, __ATOMIC_SEQ_CST);
}
void tear_det_advance_ns(uint64_t delta_ns) {
    tls_mono_spin_reads = 0;
    __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_RELAXED);
    __atomic_add_fetch(&g_shm->realtime_ns, delta_ns, __ATOMIC_SEQ_CST);
    __atomic_add_fetch(&g_shm->timer_wake_seq, 1, __ATOMIC_SEQ_CST);
    tear_raw_syscall6(SYS_futex, (long)&g_shm->timer_wake_seq, FUTEX_WAKE, INT32_MAX, 0, 0, 0);
}

// ---------------- Deterministic SplitMix64 Stream ----------------
static inline uint64_t splitmix64_stateless(uint64_t seed, uint64_t idx) {
    uint64_t z = seed + (idx + 1) * 0x9e3779b97f4a7c15ULL;
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
    return z ^ (z >> 31);
}

static inline uint64_t ensure_bg_rng_tag(void) {
    if (__builtin_expect(tls_thread_rng_tag == 0, 0)) {
        tls_thread_rng_tag = 0x8000000000000000ULL | (uint64_t)__atomic_add_fetch(&g_bg_rng_tid_seq, 1, __ATOMIC_SEQ_CST);
    }
    uint32_t tgen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    if (__builtin_expect(tgen != tls_bg_rng_gen, 0)) {
        tls_bg_rng_gen = tgen;
        tls_bg_rng_counter = 0;
        tls_bg_priv_counter = 0;
    }
    return tls_thread_rng_tag;
}

static ssize_t fill_det_random(void *buf, size_t buflen) {
    if (!buf && buflen > 0) return -EFAULT;
    // Fault guard: a bad user buffer faults on the first memcpy store; the
    // SIGSEGV handler longjmps here and the caller sees -EFAULT, matching
    // the kernel getrandom contract instead of killing the process. This
    // covers the libc, vdso, and seccomp callers of this fill.
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        return -EFAULT;
    }
    uint8_t *out = (uint8_t *)buf;
    size_t pos = 0;
    uint32_t slot = __atomic_load_n(&g_shm->active_slot, __ATOMIC_RELAXED);
    bool is_main = tls_is_main;
    uint64_t bg_tag = is_main ? 0 : ensure_bg_rng_tag();
    while (pos < buflen) {
        uint64_t seed;
        uint64_t idx;
        if (slot > 0 && slot <= TEAR_SHM_MAX_SLOTS) {
            seed = __atomic_load_n(&g_shm->slots[slot - 1].seed, __ATOMIC_RELAXED);
            if (is_main) {
                idx = __atomic_fetch_add(&g_shm->slots[slot - 1].rng_counter, 1, __ATOMIC_RELAXED);
            } else {
                seed ^= 0x544852454144524eULL + bg_tag * 0x9e3779b97f4a7c15ULL;
                idx = tls_bg_rng_counter++;
            }
        } else {
            seed = __atomic_load_n(&g_shm->seed, __ATOMIC_RELAXED);
            if (is_main) {
                idx = __atomic_fetch_add(&g_shm->rng_counter, 1, __ATOMIC_RELAXED);
            } else {
                seed ^= 0x544852454144524eULL + bg_tag * 0x9e3779b97f4a7c15ULL;
                idx = tls_bg_rng_counter++;
            }
        }
        uint64_t word = splitmix64_stateless(seed, idx);
        size_t chunk = (buflen - pos < 8) ? (buflen - pos) : 8;
        memcpy(out + pos, &word, chunk);
        pos += chunk;
    }
    tls_fault_guard = prev_guard;
    return (ssize_t)buflen;
}

static ssize_t fill_det_priv_random(void *buf, size_t buflen) {
    if (!buf && buflen > 0) return -EFAULT;
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        return -EFAULT;
    }
    uint8_t *out = (uint8_t *)buf;
    size_t pos = 0;
    uint32_t slot = __atomic_load_n(&g_shm->active_slot, __ATOMIC_RELAXED);
    bool is_main = tls_is_main;
    uint64_t bg_tag = is_main ? 0 : ensure_bg_rng_tag();
    while (pos < buflen) {
        uint64_t seed;
        if (slot > 0 && slot <= TEAR_SHM_MAX_SLOTS) {
            seed = __atomic_load_n(&g_shm->slots[slot - 1].seed, __ATOMIC_RELAXED);
        } else {
            seed = __atomic_load_n(&g_shm->seed, __ATOMIC_RELAXED);
        }
        uint64_t pseed = seed ^ 0x5052495652414e44ULL; /* "PRIVRAND" */
        uint64_t idx;
        if (is_main) {
            idx = __atomic_fetch_add(&g_shm->priv_rng_counter, 1, __ATOMIC_RELAXED);
        } else {
            pseed ^= 0x5448524541445052ULL + bg_tag * 0x9e3779b97f4a7c15ULL;
            idx = tls_bg_priv_counter++;
        }
        uint64_t word = splitmix64_stateless(pseed, idx);
        size_t chunk = (buflen - pos < 8) ? (buflen - pos) : 8;
        memcpy(out + pos, &word, chunk);
        pos += chunk;
    }
    tls_fault_guard = prev_guard;
    return (ssize_t)buflen;
}

// ---------------- Virtual Clocks ----------------
static inline uint64_t effective_mono_base_ns(void) {
    uint64_t mb = __atomic_load_n(&g_shm->mono_base_ns, __ATOMIC_RELAXED);
    return TEAR_LINUX_MONO_OFFSET_NS + mb;
}
static inline uint64_t v_real(void) {
    return __atomic_load_n(&g_shm->realtime_ns, __ATOMIC_SEQ_CST);
}
static inline uint64_t v_mono(void) {
    uint64_t rt = v_real();
    uint64_t ep = __atomic_load_n(&g_shm->epoch_ns, __ATOMIC_SEQ_CST);
    uint32_t tgen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    uint64_t mb = effective_mono_base_ns();
    if (__builtin_expect(ep != tls_last_mono_ep, 0)) {
        tls_last_mono_ep = ep;
        tls_last_mono_rt = rt;
        tls_mono_spin_reads = 0;
        // Only reset global mono spin/floor when the process-wide epoch actually changes,
        // NEVER when a newly spawned thread observes ep for the first time (tls_last_mono_ep == 0).
        uint64_t prev_ep = __atomic_load_n(&g_last_mono_ep, __ATOMIC_ACQUIRE);
        if (prev_ep == 0) {
            __atomic_compare_exchange_n(&g_last_mono_ep, &prev_ep, ep, false, __ATOMIC_RELEASE, __ATOMIC_RELAXED);
        } else if (prev_ep != ep &&
                   __atomic_compare_exchange_n(&g_last_mono_ep, &prev_ep, ep, false, __ATOMIC_ACQ_REL, __ATOMIC_RELAXED)) {
            if (rt == ep) {
                __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_mono_floor, 0, __ATOMIC_RELAXED);
            }
        }
    } else if (__builtin_expect(rt != tls_last_mono_rt, 0)) {
        tls_last_mono_rt = rt;
        tls_mono_spin_reads = 0;
        uint64_t base_now = mb + (rt >= ep ? (rt - ep) : 0ULL);
        if (base_now >= __atomic_load_n(&g_mono_floor, __ATOMIC_RELAXED)) {
            __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_RELAXED);
        }
    }
    uint32_t prev_tgen = __atomic_load_n(&g_last_mono_tgen, __ATOMIC_ACQUIRE);
    if (__builtin_expect(tgen != prev_tgen, 0)) {
        if (__atomic_compare_exchange_n(&g_last_mono_tgen, &prev_tgen, tgen, false, __ATOMIC_ACQ_REL, __ATOMIC_RELAXED)) {
            if (rt == ep) {
                __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_RELAXED);
                __atomic_store_n(&g_mono_floor, 0, __ATOMIC_RELAXED);
            }
        }
    }
    uint64_t sr = ++tls_mono_spin_reads;
    uint64_t off = __atomic_load_n(&g_mono_spin_offset, __ATOMIC_RELAXED);
    if (__builtin_expect(g_timer_mode == TIMER_IDLE, 0)) {
        if (__builtin_expect(sr > 16384, 0)) {
            // Break out of Bun hierarchical timer-wheel 1ns boundary cascade spin at ~60.85s
            tls_mono_spin_reads = 0;
            rt = __atomic_add_fetch(&g_shm->realtime_ns, 1000ULL, __ATOMIC_SEQ_CST);
        }
    } else if (__builtin_expect(sr > 32768, 0)) {
        // Break out of JSC JSRunLoopTimer::Manager 1-ULP IEEE-754 double boundary spin
        // (e.g. 1.1 + 0.1 = 1.2 + 2^-52 > 1.2, truncated to 0ns by Bun's int64 timer wheel)
        // without ever mutating g_shm->realtime_ns.
        tls_mono_spin_reads = 0;
        off = __atomic_add_fetch(&g_mono_spin_offset, 1000ULL, __ATOMIC_RELAXED);
    }
    uint64_t base = mb + (rt >= ep ? (rt - ep) : 0ULL);
    uint64_t cand = base + off;
    uint64_t fl = __atomic_load_n(&g_mono_floor, __ATOMIC_RELAXED);
    while (cand > fl) {
        if (__atomic_compare_exchange_n(&g_mono_floor, &fl, cand, false, __ATOMIC_RELAXED, __ATOMIC_RELAXED)) {
            fl = cand;
            break;
        }
    }
    return cand >= fl ? cand : fl;
}

static uint64_t v_clock_ns(clockid_t clk_id) {
    uint64_t daemon_bump = 0;
    if (__builtin_expect(tls_is_runtime_daemon != 0, 0)) {
        if (++tls_daemon_clock_reads >= 2) {
            tls_daemon_clock_reads = 0;
            tls_daemon_clock_bump_ns += 1000000ULL;
        }
        daemon_bump = tls_daemon_clock_bump_ns;
    }
    switch (clk_id) {
        case CLOCK_REALTIME:
        case CLOCK_REALTIME_COARSE:
        case CLOCK_REALTIME_ALARM:
#ifdef CLOCK_TAI
        case CLOCK_TAI:
#endif
            return v_real() + daemon_bump;
        case CLOCK_PROCESS_CPUTIME_ID:
        case CLOCK_THREAD_CPUTIME_ID:
            return 1000000ULL; // Fixed 1.0ms virtual CPU time
        default:
            return v_mono() + daemon_bump;
    }
}

// Clock id validation matching the host kernel (probed on Linux):
// accepted fixed ids are 0..9 and 11 (CLOCK_TAI); 10 is undefined and the
// kernel returns EINVAL for it, as it does for other positive ids outside
// the fixed set except the 16..23 device range, which we also reject here
// with EINVAL (host clock_gettime there returns ENODEV and clock_getres
// succeeds; no glibc API generates those ids). Accepted dynamic ids are
// negative: glibc encodes per-thread and per-process CPU clock ids as
// -(tid<<3)-2 (pthread_getcpuclockid) and -(pid<<3)-6 (clock_getcpuclockid,
// with pid 0 giving -6 for the caller). In magnitude-residue terms the
// low 3 bits are 2, 3, 6, or 7: residues 2 and 6 are subclock 2
// (CPUCLOCK_SCHED) and residues 3 and 7 are subclock 1 (CPUCLOCK_VIRT),
// each pair with or without the per-thread bit 4.
// CPUCLOCK_PROF uses subclock 0: the process form -(pid<<3)-8 (pid 0 gives
// -8) and the per-thread form with bit 4 set (current thread gives -4), so
// magnitude residues 0 and 4 are valid too (probed on the host for both
// clock_gettime and clock_getres). Residues 1 and 5 are subclock 3
// (>= CPUCLOCK_MAX), which the kernel rejects, so they stay EINVAL,
// matching the host. The pid/tid part is not resolved against
// host tasks: virtual tids have no host task to look up, so any dynamic id
// with valid type bits is served from the fixed virtual CPU clock.
// Everything else returns EINVAL.
static bool det_clockid_valid(clockid_t clk_id) {
    int32_t id = (int32_t)clk_id;
    if (id >= 0) return id <= 9 || id == 11;
    uint32_t mag = (uint32_t)(-(int64_t)id);
    uint32_t type = mag & 7u;
    return type == 0u || type == 2u || type == 3u || type == 4u || type == 6u || type == 7u;
}

static int fill_det_clock(clockid_t clk_id, struct timespec *tp) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (int)tear_raw_syscall6(SYS_clock_gettime, clk_id, (long)tp, 0, 0, 0, 0);
    }
    if (!det_clockid_valid(clk_id)) return -EINVAL;
    if (clk_id == CLOCK_REALTIME || clk_id == CLOCK_REALTIME_COARSE) {
        CNT_MAIN_RT_CLK();
    }
    if (!tp) return -EFAULT;
    // Fault guard around the user store (see fill_det_random): a bad tp
    // returns -EFAULT instead of killing the process on the libc, vdso,
    // and seccomp paths that share this fill.
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        return -EFAULT;
    }
    uint64_t ns = v_clock_ns(clk_id);
    tp->tv_sec  = (time_t)(ns / 1000000000ULL);
    tp->tv_nsec = (long)(ns % 1000000000ULL);
    tls_fault_guard = prev_guard;
    return 0;
}

static int fill_det_clock_getres(clockid_t clk_id, struct timespec *tp) {
    if (!det_clockid_valid(clk_id)) return -EINVAL;
    if (!tp) return 0;
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        return -EFAULT;
    }
    tp->tv_sec = 0; tp->tv_nsec = 1;
    tls_fault_guard = prev_guard;
    return 0;
}

// getrandom flag validation: only GRND_NONBLOCK (0x1), GRND_RANDOM (0x2),
// and GRND_INSECURE (0x4) are defined; any other bit is EINVAL on the host,
// including for zero-length calls (probed). GRND_RANDOM and GRND_INSECURE
// together are also EINVAL (both bits set, probed for lengths 0 and 4 on
// the host). Reject before filling in every path that shares this helper
// (libc wrapper, seccomp trap, vdso hook) so a rejected call, including a
// zero-length one, never advances the deterministic stream.
static bool det_getrandom_flags_valid(unsigned int flags) {
    if ((flags & ~0x7u) != 0) return false;
    if ((flags & 0x2u) != 0 && (flags & 0x4u) != 0) return false;
    return true;
}

static int fill_det_gettimeofday(struct timeval *tv, void *tz) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (int)tear_raw_syscall6(SYS_gettimeofday, (long)tv, (long)tz, 0, 0, 0, 0);
    }
    CNT_MAIN_RT_CLK();
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        return -EFAULT;
    }
    if (tz) memset(tz, 0, sizeof(struct timezone));
    if (tv) {
        uint64_t rt = v_real();
        tv->tv_sec  = (time_t)(rt / 1000000000ULL);
        tv->tv_usec = (suseconds_t)((rt / 1000ULL) % 1000000ULL);
    }
    tls_fault_guard = prev_guard;
    return 0;
}

// ---------------- vDSO Hot-Patching (x86_64 + ARM64) ----------------
static int vdso_clock_gettime_hook(clockid_t clk, struct timespec *tp) {
    CNT(cnt_vdso_clock);
    return fill_det_clock(clk, tp);
}
static int vdso_clock_getres_hook(clockid_t clk, struct timespec *tp) {
    return fill_det_clock_getres(clk, tp);
}
static int vdso_gettimeofday_hook(struct timeval *tv, void *tz) {
    CNT(cnt_vdso_clock);
    return fill_det_gettimeofday(tv, tz);
}
static time_t vdso_time_hook(time_t *tloc) {
    if (__builtin_expect(is_passthrough(), 0)) {
        struct timespec tp = {0, 0};
        tear_raw_syscall6(SYS_clock_gettime, CLOCK_REALTIME, (long)&tp, 0, 0, 0, 0);
        if (tloc) *tloc = tp.tv_sec;
        return tp.tv_sec;
    }
    CNT(cnt_vdso_clock);
    CNT_MAIN_RT_CLK();
    time_t s = (time_t)(v_real() / 1000000000ULL);
    if (tloc) *tloc = s;
    return s;
}
static ssize_t vdso_getrandom_hook(void *buf, size_t len, unsigned int flags, void *opaque_state, size_t opaque_len) {
    (void)opaque_state; (void)opaque_len;
    if (__builtin_expect(is_passthrough(), 0)) {
        return (ssize_t)tear_raw_syscall6(SYS_getrandom, (long)buf, (long)len, flags, 0, 0, 0);
    }
    if (!det_getrandom_flags_valid(flags)) return -EINVAL;
    CNT(cnt_vdso_rand);
    CNT_MAIN_RND();
    return fill_det_random(buf, len);
}
static int vdso_getcpu_hook(unsigned *cpu, unsigned *node, void *tcache) {
    (void)tcache;
    if (cpu) *cpu = 0;
    if (node) *node = 0;
    return 0;
}

static void write_vdso_jmp(void *site, void *target, size_t sym_size) {
#if defined(__x86_64__)
    if (sym_size < 14) return;
    uint8_t patch[14];
    patch[0] = 0xff; patch[1] = 0x25;
    patch[2] = 0; patch[3] = 0; patch[4] = 0; patch[5] = 0;
    uint64_t addr = (uint64_t)(uintptr_t)target;
    memcpy(&patch[6], &addr, 8);
    memcpy(site, patch, 14);
#elif defined(__aarch64__)
    // Require >= 20 bytes so we NEVER overwrite adjacent __kernel_rt_sigreturn in ARM64 [vdso],
    // and start with 'bti c' (0xd503245f) for ARMv8.5-BTI landing-pad compatibility!
    if (sym_size < 20) return;
    uint32_t insns[3] = {
        0xd503245fu, // bti c
        0x58000050u, // ldr x16, #8
        0xd61f0200u  // br  x16
    };
    uint64_t addr = (uint64_t)(uintptr_t)target;
    memcpy(site, insns, 12);
    memcpy((char *)site + 12, &addr, 8);
    __builtin___clear_cache((char *)site, (char *)site + 20);
#endif
}

// ---------------- OpenSSL RAND_bytes* + RAND_set_rand_method Hooks ----------------
typedef struct {
    int (*seed)(const void *buf, int num);
    int (*bytes)(unsigned char *buf, int num);
    void (*cleanup)(void);
    int (*add)(const void *buf, int num, double randomness);
    int (*pseudorand)(unsigned char *buf, int num);
    int (*status)(void);
} tear_ossl_rand_meth_t;

static int tear_ossl_fill(unsigned char *b, size_t n, bool priv) {
    if (is_passthrough()) {
        size_t done = 0;
        while (done < n) {
            long r = tear_raw_syscall6(SYS_getrandom, (long)(b + done), (long)(n - done), 0, 0, 0, 0);
            if (r == -EINTR) continue;
            if (r <= 0) return 0;
            done += (size_t)r;
        }
        return 1;
    }
    CNT(cnt_ossl_rand);
    CNT_MAIN_RND();
    if (n > 0) {
        ssize_t r = priv ? fill_det_priv_random(b, n) : fill_det_random(b, n);
        if (r < 0) return 0;
    }
    return 1;
}

static int ossl_seed(const void *b, int n) { (void)b; (void)n; return 1; }
static int ossl_bytes(unsigned char *b, int n) { return tear_ossl_fill(b, n > 0 ? (size_t)n : 0, false); }
static void ossl_cleanup(void) {}
static int ossl_add(const void *b, int n, double r) { (void)b; (void)n; (void)r; return 1; }
static int ossl_status_fn(void) { return 1; }

static const tear_ossl_rand_meth_t g_tear_rand_meth = {
    .seed = ossl_seed,
    .bytes = ossl_bytes,
    .cleanup = ossl_cleanup,
    .add = ossl_add,
    .pseudorand = ossl_bytes,
    .status = ossl_status_fn,
};

static int my_RAND_bytes(unsigned char *b, int n) {
    return tear_ossl_fill(b, n > 0 ? (size_t)n : 0, false);
}
static int my_RAND_priv_bytes(unsigned char *b, int n) {
    return tear_ossl_fill(b, n > 0 ? (size_t)n : 0, true);
}
static int my_RAND_bytes_ex(void *ctx, unsigned char *b, size_t n, unsigned int st) {
    (void)ctx; (void)st;
    return tear_ossl_fill(b, n, false);
}
static int my_RAND_priv_bytes_ex(void *ctx, unsigned char *b, size_t n, unsigned int st) {
    (void)ctx; (void)st;
    return tear_ossl_fill(b, n, true);
}

static bool patch_inline_fn(void *site, void *target) {
    if (!site || !target || site == target) return false;
    uint8_t *write_site = (uint8_t *)site;
#if defined(__x86_64__)
    const size_t patch_len = 14;
    size_t total_len = patch_len;
    if (memcmp(site, "\xf3\x0f\x1e\xfa", 4) == 0) {
        /* Preserve Intel CET endbr64 landing pad. */
        write_site += 4;
        total_len += 4;
    }
#elif defined(__aarch64__)
    const size_t patch_len = 20;
    size_t total_len = patch_len;
#else
    return false;
#endif
    Dl_info dli;
    const Elf64_Sym *esym = NULL;
    if (dladdr1(site, &dli, (void **)&esym, RTLD_DL_SYMENT) &&
        esym && esym->st_size > 0 && esym->st_size < total_len) {
        CNT(cnt_inline_fail);
        return false;
    }
    size_t pgsz = (size_t)getauxval(AT_PAGESZ);
    if (pgsz < 4096) pgsz = 4096;
    uintptr_t addr = (uintptr_t)site;
    uintptr_t pg = addr & ~(pgsz - 1);
    size_t mlen = ((addr - pg) + total_len > pgsz) ? (2 * pgsz) : pgsz;
    if (tear_raw_syscall6(SYS_mprotect, (long)pg, (long)mlen, PROT_READ | PROT_WRITE, 0, 0, 0) != 0 &&
        tear_raw_syscall6(SYS_mprotect, (long)pg, (long)mlen, PROT_READ | PROT_WRITE | PROT_EXEC, 0, 0, 0) != 0) {
        CNT(cnt_inline_fail);
        return false;
    }
    write_vdso_jmp(write_site, target, patch_len);
    __builtin___clear_cache((char *)write_site, (char *)write_site + patch_len);
    tear_raw_syscall6(SYS_mprotect, (long)pg, (long)mlen, PROT_READ | PROT_EXEC, 0, 0, 0);
    CNT(cnt_inline_ok);
    return true;
}

static void *resolve_ossl_sym(const char *name) {
    void *sym = dlsym(RTLD_NEXT, name);
    if (!sym) sym = dlsym(RTLD_DEFAULT, name);
    return sym;
}

static void init_ossl_hooks(const char *mode) {
    if (!mode || !mode[0] || strcmp(mode, "off") == 0 || strcmp(mode, "0") == 0) return;
    bool try_inline = strcmp(mode, "inline") == 0 || strcmp(mode, "both") == 0;
    bool try_meth = strcmp(mode, "meth") == 0 || strcmp(mode, "both") == 0;
    if (try_inline) {
        const char *names[4] = {"RAND_bytes", "RAND_priv_bytes", "RAND_bytes_ex", "RAND_priv_bytes_ex"};
        void *repls[4] = {
            (void *)&my_RAND_bytes,
            (void *)&my_RAND_priv_bytes,
            (void *)&my_RAND_bytes_ex,
            (void *)&my_RAND_priv_bytes_ex
        };
        for (int i = 0; i < 4; i++) {
            void *sym = resolve_ossl_sym(names[i]);
            if (sym) {
                patch_inline_fn(sym, repls[i]);
            }
        }
    }
    if (try_meth) {
        int (*set_meth)(const tear_ossl_rand_meth_t *) =
            (int (*)(const tear_ossl_rand_meth_t *))resolve_ossl_sym("RAND_set_rand_method");
        if (set_meth) {
            set_meth(&g_tear_rand_meth);
        }
    }
}

static void patch_vdso(void) {
    uintptr_t vdso = (uintptr_t)getauxval(AT_SYSINFO_EHDR);
    if (!vdso) return;
    const Elf64_Ehdr *eh = (const Elf64_Ehdr *)vdso;
    if (memcmp(eh->e_ident, ELFMAG, SELFMAG) != 0) return;

    size_t pgsz = (size_t)getauxval(AT_PAGESZ);
    if (pgsz < 4096) pgsz = 4096;

    size_t vdso_mapped = pgsz;
    const Elf64_Phdr *ph = (const Elf64_Phdr *)(vdso + eh->e_phoff);
    uintptr_t load_bias = vdso;
    const Elf64_Dyn *dyn = NULL;

    for (int i = 0; i < eh->e_phnum; i++) {
        if (ph[i].p_type == PT_LOAD) {
            load_bias = vdso - ph[i].p_vaddr;
            size_t end = ((size_t)(load_bias + ph[i].p_vaddr + ph[i].p_memsz - vdso) + pgsz - 1) & ~(pgsz - 1);
            if (end > vdso_mapped) vdso_mapped = end;
        } else if (ph[i].p_type == PT_DYNAMIC) {
            dyn = (const Elf64_Dyn *)(load_bias + ph[i].p_vaddr);
        }
    }
    if (!dyn) return;

    // Parse PT_DYNAMIC (guaranteed in PT_LOAD on BOTH x86_64 and ARM64, unlike e_shoff!)
    const Elf64_Sym *syms = NULL;
    const char *strs = NULL;
    const uint32_t *sysv_hash = NULL;
    for (const Elf64_Dyn *d = dyn; d->d_tag != DT_NULL; d++) {
        uintptr_t p = d->d_un.d_ptr;
        // On some arches [vdso] d_ptr is relative to load_bias, on others relocated
        if (p < vdso) p += load_bias;
        if (d->d_tag == DT_SYMTAB) syms = (const Elf64_Sym *)p;
        else if (d->d_tag == DT_STRTAB) strs = (const char *)p;
        else if (d->d_tag == DT_HASH) sysv_hash = (const uint32_t *)p;
    }
    if (!syms || !strs) return;

    size_t nsyms = 0;
    if (sysv_hash && (uintptr_t)sysv_hash >= vdso && (uintptr_t)sysv_hash + 8 <= vdso + vdso_mapped) {
        nsyms = sysv_hash[1]; // nchain == nsyms in ELF DT_HASH
    } else if ((uintptr_t)strs > (uintptr_t)syms && (uintptr_t)strs <= vdso + vdso_mapped) {
        nsyms = ((uintptr_t)strs - (uintptr_t)syms) / sizeof(Elf64_Sym);
    }
    if (nsyms == 0 || nsyms > 256) return;

    long mp = tear_raw_syscall6(SYS_mprotect, (long)vdso, (long)vdso_mapped, PROT_READ | PROT_WRITE, 0, 0, 0);
    if (mp != 0) {
        mp = tear_raw_syscall6(SYS_mprotect, (long)vdso, (long)vdso_mapped, PROT_READ | PROT_WRITE | PROT_EXEC, 0, 0, 0);
        if (mp != 0) return;
    }

    for (size_t j = 0; j < nsyms; j++) {
        if ((uintptr_t)&syms[j + 1] > vdso + vdso_mapped) break;
        if (ELF64_ST_TYPE(syms[j].st_info) != STT_FUNC || syms[j].st_value == 0) continue;
        const char *name = strs + syms[j].st_name;
        if ((uintptr_t)name < vdso || (uintptr_t)name >= vdso + vdso_mapped) continue;
        uintptr_t target_site = load_bias + syms[j].st_value;
        if (target_site < vdso || target_site + 20 > vdso + vdso_mapped) continue;
        void *addr = (void *)target_site;
        size_t sz = syms[j].st_size;
        if (!strcmp(name, "__vdso_clock_gettime") || !strcmp(name, "__kernel_clock_gettime") || !strcmp(name, "clock_gettime")) {
            write_vdso_jmp(addr, (void *)vdso_clock_gettime_hook, sz);
        } else if (!strcmp(name, "__vdso_clock_getres") || !strcmp(name, "__kernel_clock_getres") || !strcmp(name, "clock_getres")) {
            write_vdso_jmp(addr, (void *)vdso_clock_getres_hook, sz);
        } else if (!strcmp(name, "__vdso_gettimeofday") || !strcmp(name, "__kernel_gettimeofday") || !strcmp(name, "gettimeofday")) {
            write_vdso_jmp(addr, (void *)vdso_gettimeofday_hook, sz);
        } else if (!strcmp(name, "__vdso_time") || !strcmp(name, "time")) {
            write_vdso_jmp(addr, (void *)vdso_time_hook, sz);
        } else if (!strcmp(name, "__vdso_getrandom") || !strcmp(name, "__kernel_getrandom") || !strcmp(name, "getrandom")) {
            write_vdso_jmp(addr, (void *)vdso_getrandom_hook, sz);
        } else if (!strcmp(name, "__vdso_getcpu") || !strcmp(name, "getcpu")) {
            write_vdso_jmp(addr, (void *)vdso_getcpu_hook, sz);
        }
    }
    tear_raw_syscall6(SYS_mprotect, (long)vdso, (long)vdso_mapped, PROT_READ | PROT_EXEC, 0, 0, 0);
}

// ---------------- Write-Tracked Virtual Inode & Stat Table ----------------
typedef struct {
    uint64_t real_dev;
    uint64_t real_ino;
    uint64_t virt_ino;
    uint64_t virt_btime_ns;
    uint64_t virt_atime_ns;
    uint64_t virt_mtime_ns;
    uint64_t virt_ctime_ns;
    uint64_t last_real_mtime_ns;
    mode_t   fmt;
    bool     explicit_mtime;
    bool     used;
} inode_track_t;

#define MAX_TRACKED_INODES 32768
#define UNTOUCHED_FILE_AGE_NS 86400000000000ULL /* 1 day before epoch */
static inode_track_t g_inodes[MAX_TRACKED_INODES];
static tear_spin_t g_inode_lk = 0;

#define MAX_PATH_GENS 4096
typedef struct {
    uint64_t path_hash;
    uint32_t gen;
    bool     used;
} path_gen_t;
static path_gen_t g_path_gens[MAX_PATH_GENS];
static uint32_t g_last_seen_trial_gen = 0;

static inline bool is_under_dir(const char *path, const char *dir, size_t dir_len) {
    if (!path || !dir || dir_len == 0) return false;
    if (strncmp(path, dir, dir_len) != 0) return false;
    return path[dir_len] == '/' || path[dir_len] == '\0';
}

static void sync_trial_gen_locked(void) {
    if (!g_shm) return;
    uint32_t tgen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    if (tgen != g_last_seen_trial_gen) {
        memset(g_path_gens, 0, sizeof(g_path_gens));
        g_last_seen_trial_gen = tgen;
        __atomic_store_n(&g_mktemp_counter, 0, __ATOMIC_RELAXED);
    }
}

static uint32_t lookup_path_gen_locked(uint64_t base_pino) {
    uint32_t h = (uint32_t)(base_pino ^ (base_pino >> 32));
    for (uint32_t probe = 0; probe < 64; probe++) {
        path_gen_t *e = &g_path_gens[(h + probe) & (MAX_PATH_GENS - 1)];
        if (!e->used) return 0;
        if (e->path_hash == base_pino) return e->gen;
    }
    return 0;
}

static void bump_path_gen_locked(uint64_t base_pino) {
    if (base_pino == 0) return;
    uint32_t h = (uint32_t)(base_pino ^ (base_pino >> 32));
    path_gen_t *empty = NULL;
    for (uint32_t probe = 0; probe < 64; probe++) {
        path_gen_t *e = &g_path_gens[(h + probe) & (MAX_PATH_GENS - 1)];
        if (!e->used) {
            if (!empty) empty = e;
            break;
        }
        if (e->path_hash == base_pino) {
            e->gen++;
            return;
        }
    }
    path_gen_t *slot = empty ? empty : &g_path_gens[h & (MAX_PATH_GENS - 1)];
    slot->used = true;
    slot->path_hash = base_pino;
    slot->gen = 1;
}

static uint64_t compute_virt_ino_locked(uint64_t base_pino) {
    if (base_pino == 0) return 0;
    sync_trial_gen_locked();
    uint32_t tgen = g_last_seen_trial_gen;
    uint32_t pgen = lookup_path_gen_locked(base_pino);
    if (tgen == 0 && pgen == 0) return base_pino;
    uint64_t mix_seed = base_pino ^ ((uint64_t)tgen * 0x9e3779b97f4a7c15ULL);
    uint64_t h = splitmix64_stateless(mix_seed, (uint64_t)pgen + 1ULL);
    uint64_t ino = h & 0x000fffffffffffffULL;
    return ino == 0 ? 1ULL : ino;
}

static inline uint64_t untouched_file_ns(void) {
    uint64_t ep = __atomic_load_n(&g_shm->epoch_ns, __ATOMIC_SEQ_CST);
    return ep > UNTOUCHED_FILE_AGE_NS ? (ep - UNTOUCHED_FILE_AGE_NS) : 0ULL;
}

static inline uint64_t fnv1a_feed(uint64_t h, const char *s) {
    for (const unsigned char *p = (const unsigned char *)s; *p; p++) {
        h ^= (uint64_t)*p;
        h *= 1099511628211ULL;
    }
    return h;
}

// Deterministic 64-bit FNV-1a path-hashed st_ino (async-signal-safe, raw syscalls only).
// Strips TEAR_DATA_DIR -> /tear/data and TEAR_SHARED_DIR -> /tear/shared before hashing so
// stat.ino is 100% identical across invocations with different temp roots.
// Masked to 52 bits so JS Number (fs.statSync().ino) preserves every bit without rounding,
// and clamped 0 -> 1 so st_ino is never 0.
static uint64_t fnv1a_path_ino(const char *path) {
    uint64_t h = 14695981039346656037ULL;
    if (g_data_dir_len > 0 && strncmp(path, g_data_dir, g_data_dir_len) == 0 &&
        (path[g_data_dir_len] == '/' || path[g_data_dir_len] == '\0')) {
        h = fnv1a_feed(h, "/tear/data");
        h = fnv1a_feed(h, path + g_data_dir_len);
    } else if (g_shared_dir_len > 0 && strncmp(path, g_shared_dir, g_shared_dir_len) == 0 &&
               (path[g_shared_dir_len] == '/' || path[g_shared_dir_len] == '\0')) {
        h = fnv1a_feed(h, "/tear/shared");
        h = fnv1a_feed(h, path + g_shared_dir_len);
    } else if (g_home_dir_len > 0 && strncmp(path, g_home_dir, g_home_dir_len) == 0 &&
               (path[g_home_dir_len] == '/' || path[g_home_dir_len] == '\0')) {
        h = fnv1a_feed(h, "/tear/home");
        h = fnv1a_feed(h, path + g_home_dir_len);
    } else {
        h = fnv1a_feed(h, path);
    }
    uint64_t ino = h & 0x000fffffffffffffULL;
    return ino == 0 ? 1ULL : ino;
}

static void normalize_path_inplace(char *path) {
    if (!path || path[0] != '/') return;
    size_t out = 0;
    size_t i = 0;
    while (path[i]) {
        while (path[i] == '/') i++;
        if (!path[i]) break;
        size_t start = i;
        while (path[i] && path[i] != '/') i++;
        size_t len = i - start;
        if (len == 1 && path[start] == '.') continue;
        if (len == 2 && path[start] == '.' && path[start + 1] == '.') {
            while (out > 0 && path[out - 1] != '/') out--;
            if (out > 0) out--;
            continue;
        }
        path[out++] = '/';
        if (out != start) memmove(path + out, path + start, len);
        out += len;
    }
    if (out == 0) path[out++] = '/';
    path[out] = '\0';
}

static size_t fmt_u64_dec(uint64_t v, char *out) {
    char tmp[24];
    size_t n = 0;
    do { tmp[n++] = (char)('0' + (v % 10)); v /= 10; } while (v > 0);
    for (size_t i = 0; i < n; i++) out[i] = tmp[n - 1 - i];
    out[n] = '\0';
    return n;
}

static void replace_range(char *buf, size_t *len, size_t cap, size_t off, size_t old_n, const char *rep, size_t rep_n) {
    size_t cur = *len;
    if (off + old_n > cur) return;
    size_t tail = cur - (off + old_n);
    size_t new_len = off + rep_n + tail;
    if (new_len >= cap) return;
    memmove(buf + off + rep_n, buf + off + old_n, tail + 1);
    memcpy(buf + off, rep, rep_n);
    *len = new_len;
}

static void canonicalize_fd_path(char *out, size_t *len_p, size_t cap) {
    size_t len = *len_p;
    if (len == 0) return;
    if (out[0] != '/') {
        // Pseudo-paths like "pipe:[12345]" or "socket:[67890]" carry nondeterministic kernel inodes.
        for (size_t i = 0; i < len; i++) {
            if (out[i] == '[') { out[i] = '\0'; *len_p = i; return; }
        }
        return;
    }
    // Canonicalize /proc/<real_pid> -> /proc/self (and /task/<real_tid> -> /task/thread-self)
    if (len >= 6 && memcmp(out, "/proc/", 6) == 0) {
        long rpid = tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
        if (rpid > 0) {
            char pbuf[24];
            size_t plen = fmt_u64_dec((uint64_t)rpid, pbuf);
            if (len >= 6 + plen && memcmp(out + 6, pbuf, plen) == 0 &&
                (out[6 + plen] == '/' || out[6 + plen] == '\0')) {
                replace_range(out, &len, cap, 6, plen, "self", 4);
                if (len >= 16 && memcmp(out, "/proc/self/task/", 16) == 0) {
                    long rtid = tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
                    if (rtid > 0) {
                        char tbuf[24];
                        size_t tlen = fmt_u64_dec((uint64_t)rtid, tbuf);
                        if (len >= 16 + tlen && memcmp(out + 16, tbuf, tlen) == 0 &&
                            (out[16 + tlen] == '/' || out[16 + tlen] == '\0')) {
                            replace_range(out, &len, cap, 16, tlen, "thread-self", 11);
                        }
                    }
                }
            }
        }
    }
    // Canonicalize O_TMPFILE paths ending in "/#<digits> (deleted)" -> "/#0 (deleted)"
    const char *del_sfx = " (deleted)";
    const size_t del_len = 10;
    if (len > del_len + 2 && memcmp(out + len - del_len, del_sfx, del_len) == 0) {
        size_t del_pos = len - del_len;
        size_t slash = del_pos;
        while (slash > 0 && out[slash - 1] != '/') slash--;
        if (slash > 0 && out[slash] == '#' && del_pos > slash + 1) {
            bool all_digits = true;
            for (size_t i = slash + 1; i < del_pos; i++) {
                if (out[i] < '0' || out[i] > '9') { all_digits = false; break; }
            }
            if (all_digits) {
                replace_range(out, &len, cap, slash + 1, del_pos - (slash + 1), "0", 1);
            }
        }
    }
    *len_p = len;
}

static bool parse_proc_fd_path(const char *path, int *out_fd) {
    if (!path || strncmp(path, "/proc/", 6) != 0) return false;
    const char *p = path + 6;
    if (strncmp(p, "self/fd/", 8) == 0) {
        p += 8;
    } else if (strncmp(p, "thread-self/fd/", 15) == 0) {
        p += 15;
    } else if (*p >= '0' && *p <= '9') {
        unsigned long long num = 0;
        while (*p >= '0' && *p <= '9') {
            num = num * 10ULL + (unsigned long long)(*p - '0');
            if (num > 0x7fffffffULL) return false;
            p++;
        }
        if (strncmp(p, "/fd/", 4) != 0) return false;
        if ((pid_t)num != current_vpid()) return false;
        p += 4;
    } else {
        return false;
    }
    if (*p < '0' || *p > '9') return false;
    unsigned int fd_val = 0;
    while (*p >= '0' && *p <= '9') {
        if (fd_val > 10000000u) return false;
        fd_val = fd_val * 10u + (unsigned int)(*p - '0');
        p++;
    }
    if (*p != '\0') return false;
    if (out_fd) *out_fd = (int)fd_val;
    return true;
}

static void canonicalize_proc_fd_target(int fd_num, char *buf, size_t *len_p, size_t cap) {
    size_t len = *len_p;
    if (len == 0 || cap < 2) return;
    if (len >= 6 && memcmp(buf, "pipe:[", 6) == 0) {
        int n = snprintf(buf, cap, "pipe:[%u]", 10000u + (unsigned int)fd_num);
        if (n > 0) *len_p = (size_t)n >= cap ? cap - 1 : (size_t)n;
        return;
    }
    if (len >= 8 && memcmp(buf, "socket:[", 8) == 0) {
        int n = snprintf(buf, cap, "socket:[%u]", 20000u + (unsigned int)fd_num);
        if (n > 0) *len_p = (size_t)n >= cap ? cap - 1 : (size_t)n;
        return;
    }
    canonicalize_fd_path(buf, len_p, cap);
}

static ssize_t readlink_fd_raw(int fd, char *out, size_t out_sz) {
    if (fd < 0 || !out || out_sz < 2) return -1;
    char vpath[64];
    if (!is_passthrough() && vfd_read(fd, NULL, NULL, NULL, vpath, sizeof(vpath))) {
        size_t n = strlen(vpath);
        if (n >= out_sz) n = out_sz - 1;
        memcpy(out, vpath, n);
        out[n] = '\0';
        return (ssize_t)n;
    }
    char link_path[48];
    const char *pfx = "/proc/self/fd/";
    size_t n = 14;
    memcpy(link_path, pfx, n);
    n += fmt_u64_dec((uint64_t)(unsigned int)fd, link_path + n);
    long r = tear_raw_syscall6(SYS_readlinkat, AT_FDCWD, (long)link_path, (long)out, (long)(out_sz - 1), 0, 0);
    if (r <= 0) return -1;
    size_t len = (size_t)r;
    if (len >= out_sz) len = out_sz - 1;
    out[len] = '\0';
    canonicalize_fd_path(out, &len, out_sz);
    return (ssize_t)len;
}

// Component-by-component symlink resolution using raw SYS_readlinkat on stack buffers (no openat, max 40 hops).
// Always resolves intermediate directory symlinks; resolves the final component iff follow_last is true.
// Never expands /proc/self or /proc/thread-self to real host PIDs/TIDs.
// Returns false (fail-closed) if symlink hop limit (40, Linux SYMLOOP_MAX) or path buffer is exceeded.
static bool resolve_path_symlinks(const char *base_canon, size_t base_len, const char *rel_or_abs, bool follow_last, char *res, size_t res_sz) {
    char pending[PATH_MAX];
    char target[PATH_MAX];
    if (!res || res_sz == 0) return false;
    res[0] = '\0';
    size_t plen = strlen(rel_or_abs);
    if (plen >= sizeof(pending)) return false;
    memcpy(pending, rel_or_abs, plen);
    pending[plen] = '\0';

    size_t res_len = 0;
    if (base_canon && base_len > 0 && pending[0] != '/') {
        while (base_len > 0 && base_canon[base_len - 1] == '/') base_len--;
        if (base_len >= res_sz) return false;
        memcpy(res, base_canon, base_len);
        res_len = base_len;
    }
    res[res_len] = '\0';

    size_t pos = 0;
    int hops = 0;
    while (pending[pos]) {
        while (pending[pos] == '/') pos++;
        if (!pending[pos]) break;
        size_t start = pos;
        while (pending[pos] && pending[pos] != '/') pos++;
        size_t clen = pos - start;

        size_t peek = pos;
        while (pending[peek] == '/') peek++;
        bool is_last = (pending[peek] == '\0');

        if (clen == 1 && pending[start] == '.') continue;
        if (clen == 2 && pending[start] == '.' && pending[start + 1] == '.') {
            while (res_len > 0 && res[res_len - 1] != '/') res_len--;
            if (res_len > 0) res_len--;
            res[res_len] = '\0';
            continue;
        }

        size_t prev_res_len = res_len;
        if (res_len + 1 + clen >= res_sz) {
            res[0] = '\0';
            return false;
        }
        res[res_len++] = '/';
        memcpy(res + res_len, pending + start, clen);
        res_len += clen;
        res[res_len] = '\0';

        bool should_follow = (!is_last || follow_last);
        if (should_follow && prev_res_len == 5 && memcmp(res, "/proc", 5) == 0 &&
            ((clen == 4 && memcmp(pending + start, "self", 4) == 0) ||
             (clen == 11 && memcmp(pending + start, "thread-self", 11) == 0))) {
            should_follow = false;
        }
        if (should_follow &&
            ((prev_res_len == 13 && memcmp(res, "/proc/self/ns", 13) == 0) ||
             (prev_res_len == 20 && memcmp(res, "/proc/thread-self/ns", 20) == 0))) {
            should_follow = false;
        }
        if (should_follow) {
            bool got_target = false;
            size_t tlen = 0;
            int proc_fd = -1;
            if (parse_proc_fd_path(res, &proc_fd)) {
                char vpath[64];
                if (!is_passthrough() && vfd_read(proc_fd, NULL, NULL, NULL, vpath, sizeof(vpath))) {
                    tlen = strlen(vpath);
                    if (tlen >= sizeof(target)) return false;
                    memcpy(target, vpath, tlen);
                    target[tlen] = '\0';
                    got_target = true;
                }
            }
            if (!got_target) {
                long tr = tear_raw_syscall6(SYS_readlinkat, AT_FDCWD, (long)res, (long)target, (long)(sizeof(target) - 1), 0, 0);
                if (tr > 0) {
                    tlen = (size_t)tr;
                    target[tlen] = '\0';
                    if (parse_proc_fd_path(res, &proc_fd)) {
                        canonicalize_proc_fd_target(proc_fd, target, &tlen, sizeof(target));
                    }
                    got_target = true;
                }
            }
            if (got_target) {
                if (hops >= 40) return false;
                hops++;
                size_t rem_len = is_last ? 0 : strlen(pending + peek);
                if (tlen + (rem_len ? 1 + rem_len : 0) >= sizeof(pending)) {
                    return false;
                }
                if (rem_len > 0) {
                    memmove(pending + tlen + 1, pending + peek, rem_len + 1);
                    pending[tlen] = '/';
                } else {
                    pending[tlen] = '\0';
                }
                memcpy(pending, target, tlen);
                pos = 0;
                if (target[0] == '/') {
                    res_len = 0;
                    res[0] = '\0';
                } else {
                    res_len = prev_res_len;
                    res[res_len] = '\0';
                }
            }
        }
    }
    if (res_len == 0) {
        res[0] = '/';
        res[1] = '\0';
        res_len = 1;
    }
    canonicalize_fd_path(res, &res_len, res_sz);
    return true;
}

static bool resolve_stat_path(int dirfd, const char *pathname, int flags, char *res, size_t res_sz) {
    if (!pathname || pathname[0] == '\0') {
        if (dirfd >= 0 && readlink_fd_raw(dirfd, res, res_sz) > 0) {
            normalize_path_inplace(res);
            return true;
        }
        return false;
    }
    size_t plen = strlen(pathname);
    bool has_trailing_slash = (plen > 0 && pathname[plen - 1] == '/');
    bool follow_last = !(flags & AT_SYMLINK_NOFOLLOW) || has_trailing_slash;
    if (pathname[0] == '/') {
        return resolve_path_symlinks(NULL, 0, pathname, follow_last, res, res_sz);
    }
    char base[PATH_MAX];
    size_t base_len = 0;
    if (dirfd == AT_FDCWD) {
        long r = tear_raw_syscall6(SYS_getcwd, (long)base, (long)sizeof(base), 0, 0, 0, 0);
        if (r > 1) base_len = (size_t)r - 1;
    } else if (dirfd >= 0) {
        ssize_t r = readlink_fd_raw(dirfd, base, sizeof(base));
        if (r > 0) base_len = (size_t)r;
    }
    if (base_len > 0) {
        return resolve_path_symlinks(base, base_len, pathname, follow_last, res, res_sz);
    }
    return false;
}

static uint64_t hash_stat_path(int dirfd, const char *pathname, int flags) {
    char res[PATH_MAX];
    if (resolve_stat_path(dirfd, pathname, flags, res, sizeof(res))) {
        return fnv1a_path_ino(res);
    }
    return (pathname && pathname[0] != '\0') ? fnv1a_path_ino(pathname) : 0;
}

static void bump_path_gen_for_path(int dirfd, const char *pathname) {
    if (g_fixed_ino || !pathname || pathname[0] == '\0') return;
    uint64_t base_pino = hash_stat_path(dirfd, pathname, AT_SYMLINK_NOFOLLOW);
    if (base_pino == 0) return;
    spin_lock(&g_inode_lk);
    sync_trial_gen_locked();
    bump_path_gen_locked(base_pino);
    spin_unlock(&g_inode_lk);
}

static pid_t current_vpid(void);
static pid_t current_vtid(void);
static bool base_path_for_dirfd(int dirfd, char *out, size_t cap);
static bool parse_pid_digits(const char *s, size_t n, pid_t *out);
static bool virtual_tid_is_known(pid_t tid);
static pid_t vtid_to_real_tid(pid_t vtid);
static size_t vtid_table_live_for_process(uint32_t *out, size_t cap);
static void vtid_thread_exit_cleanup(void);
static long det_getpgid(pid_t pid);
static long det_getsid(pid_t pid);
static pid_t resolve_task_handle(pid_t pid, bool allow_real);
static int virtual_proc_stat_path(int dirfd, const char *pathname, int flags,
                                  char *raw_out, size_t raw_cap);
static int virtual_proc_canonical(int dirfd, const char *pathname, int flags,
                                  char *out, size_t out_cap);
static void reset_fork_child_locks(void);

static long handle_readlinkat(int dirfd, const char *pathname, char *buf, size_t bufsiz) {
    if (!is_passthrough() && buf && bufsiz > 0) {
        if (!pathname) return -EFAULT;
        vpath_t vp;
        int vr = resolve_vproc_path(dirfd, pathname, false, &vp);
        if (vr < 0) return vr;
        if (vr > 0) {
            char tmp[64];
            int n = 0;
            if (vp.kind == VP_SELF_LINK) {
                n = snprintf(tmp, sizeof(tmp), "%d", (int)current_vpid());
            } else if (vp.kind == VP_THREAD_SELF_LINK) {
                n = snprintf(tmp, sizeof(tmp), "%d/task/%d",
                             (int)current_vpid(), (int)current_vtid());
            } else {
                return -EINVAL;
            }
            if (n > 0) {
                size_t out_n = (size_t)n < bufsiz ? (size_t)n : bufsiz;
                memcpy(buf, tmp, out_n);
                return (long)out_n;
            }
        }
    }
    if (!is_passthrough() && pathname) {
        char resolved[PATH_MAX];
        bool have_resolved = false;
        if (pathname[0] == '/') {
            have_resolved = resolve_path_symlinks(NULL, 0, pathname, false, resolved, sizeof(resolved));
        } else {
            char base[PATH_MAX];
            if (base_path_for_dirfd(dirfd, base, sizeof(base))) {
                have_resolved = resolve_path_symlinks(base, strlen(base), pathname, false,
                                                      resolved, sizeof(resolved));
            }
        }
        int probe_fd = -1;
        if (have_resolved && parse_proc_fd_path(resolved, &probe_fd)) {
            char vpath[64];
            if (vfd_read(probe_fd, NULL, NULL, NULL, vpath, sizeof(vpath))) {
                size_t n = strlen(vpath);
                size_t out_n = n < bufsiz ? n : bufsiz;
                if (buf && out_n > 0) memcpy(buf, vpath, out_n);
                return (long)out_n;
            }
        }
        if (parse_proc_fd_path(pathname, &probe_fd)) {
            char vpath[64];
            if (vfd_read(probe_fd, NULL, NULL, NULL, vpath, sizeof(vpath))) {
                size_t n = strlen(vpath);
                size_t out_n = n < bufsiz ? n : bufsiz;
                if (buf && out_n > 0) memcpy(buf, vpath, out_n);
                return (long)out_n;
            }
        }
    }
    char self_fd_path[64];
    const char *raw_path = pathname;
    int raw_dirfd = dirfd;
    int pre_fd_num = -1;
    bool pre_is_proc_fd = false;
    if (pathname && strncmp(pathname, "/proc/", 6) == 0 && pathname[6] >= '0' && pathname[6] <= '9') {
        const char *p = pathname + 6;
        unsigned long long pid_val = 0;
        while (*p >= '0' && *p <= '9') {
            if (pid_val < 1000000000ULL) pid_val = pid_val * 10ULL + (unsigned long long)(*p - '0');
            p++;
        }
        if (strncmp(p, "/fd/", 4) == 0 && parse_proc_fd_path(pathname, &pre_fd_num)) {
            pid_t vp = current_vpid();
            if (vp > 0 && pid_val == (unsigned long long)vp) {
                char vpath[64];
                if (vfd_read(pre_fd_num, NULL, NULL, NULL, vpath, sizeof(vpath))) {
                    size_t n = strlen(vpath);
                    size_t out_n = n < bufsiz ? n : bufsiz;
                    if (buf && out_n > 0) memcpy(buf, vpath, out_n);
                    return (long)out_n;
                }
                snprintf(self_fd_path, sizeof(self_fd_path), "/proc/self/fd/%d", pre_fd_num);
                raw_path = self_fd_path;
                raw_dirfd = AT_FDCWD;
                pre_is_proc_fd = true;
            }
        }
    }
    long r = tear_raw_syscall6(SYS_readlinkat, raw_dirfd, (long)raw_path, (long)buf, (long)bufsiz, 0, 0);
    if (r <= 0 || !buf || bufsiz == 0 || !pathname) return r;
    int fd_num = pre_fd_num;
    bool is_proc_fd = pre_is_proc_fd;
    if (!is_proc_fd && pathname[0] == '/') {
        is_proc_fd = parse_proc_fd_path(pathname, &fd_num);
    } else if (!is_proc_fd && dirfd >= 0) {
        char base[PATH_MAX];
        ssize_t blen = readlink_fd_raw(dirfd, base, sizeof(base));
        if (blen > 0) {
            char joined[PATH_MAX];
            size_t b = (size_t)blen;
            if (b >= sizeof(joined) - 2) b = sizeof(joined) - 2;
            memcpy(joined, base, b);
            if (b > 0 && joined[b - 1] != '/') joined[b++] = '/';
            size_t pl = strlen(pathname);
            if (b + pl < sizeof(joined)) {
                memcpy(joined + b, pathname, pl + 1);
                is_proc_fd = parse_proc_fd_path(joined, &fd_num);
            }
        }
    }
    if (!is_proc_fd) {
        // Virtualize /proc/{self,thread-self,<vpid>}/ns/<type> readlink target (e.g. net:[4026532245])
        if (!is_passthrough() && pathname && strncmp(pathname, "/proc/", 6) == 0) {
            const char *ns_seg = strstr(pathname + 6, "/ns/");
            if (ns_seg && ns_seg[4] != '\0' && strchr(ns_seg + 4, '/') == NULL) {
                char ns_key[128];
                int kn = snprintf(ns_key, sizeof(ns_key), "/proc/self/ns/%s", ns_seg + 4);
                if (kn > 0 && (size_t)kn < sizeof(ns_key)) {
                    uint64_t det_ino = 4026530000ULL + (fnv1a_path_ino(ns_key) % 100000ULL);
                    char det_link[128];
                    int dn = snprintf(det_link, sizeof(det_link), "%s:[%llu]", ns_seg + 4, (unsigned long long)det_ino);
                    if (dn > 0) {
                        size_t out_n = (size_t)dn < bufsiz ? (size_t)dn : bufsiz;
                        memcpy(buf, det_link, out_n);
                        return (long)out_n;
                    }
                }
            }
        }
        return r;
    }
    char tmp[PATH_MAX];
    size_t tlen = (size_t)r;
    if (tlen >= sizeof(tmp)) tlen = sizeof(tmp) - 1;
    memcpy(tmp, buf, tlen);
    tmp[tlen] = '\0';
    canonicalize_proc_fd_target(fd_num, tmp, &tlen, sizeof(tmp));
    size_t out_n = tlen < bufsiz ? tlen : bufsiz;
    memcpy(buf, tmp, out_n);
    return (long)out_n;
}

// Track fds opened for writing/dirty-writes/SHM/random so close()/write()/pwrite() behave cleanly
#define MAX_TRACKED_FDS 8192
static uint8_t g_randfd_bits[MAX_TRACKED_FDS / 8];
static uint8_t g_writefd_bits[MAX_TRACKED_FDS / 8];
static uint8_t g_dirtyfd_bits[MAX_TRACKED_FDS / 8];
static uint8_t g_shmfd_bits[MAX_TRACKED_FDS / 8];

static inline bool is_randfd(int fd) {
    return fd >= 0 && fd < MAX_TRACKED_FDS && ((g_randfd_bits[fd >> 3] >> (fd & 7)) & 1);
}
static inline void set_randfd(int fd, bool on) {
    if (fd < 0 || fd >= MAX_TRACKED_FDS) return;
    if (on) __atomic_or_fetch(&g_randfd_bits[fd >> 3], (uint8_t)(1u << (fd & 7)), __ATOMIC_RELAXED);
    else    __atomic_and_fetch(&g_randfd_bits[fd >> 3], (uint8_t)~(1u << (fd & 7)), __ATOMIC_RELAXED);
}
static inline bool is_writefd(int fd) {
    return fd >= 0 && fd < MAX_TRACKED_FDS && ((g_writefd_bits[fd >> 3] >> (fd & 7)) & 1);
}
static inline void set_writefd(int fd, bool on) {
    if (fd < 0 || fd >= MAX_TRACKED_FDS) return;
    if (on) __atomic_or_fetch(&g_writefd_bits[fd >> 3], (uint8_t)(1u << (fd & 7)), __ATOMIC_RELAXED);
    else    __atomic_and_fetch(&g_writefd_bits[fd >> 3], (uint8_t)~(1u << (fd & 7)), __ATOMIC_RELAXED);
}
static inline bool is_dirtyfd(int fd) {
    return fd >= 0 && fd < MAX_TRACKED_FDS && ((g_dirtyfd_bits[fd >> 3] >> (fd & 7)) & 1);
}
static inline void set_dirtyfd(int fd, bool on) {
    if (fd < 0 || fd >= MAX_TRACKED_FDS) return;
    if (on) __atomic_or_fetch(&g_dirtyfd_bits[fd >> 3], (uint8_t)(1u << (fd & 7)), __ATOMIC_RELAXED);
    else    __atomic_and_fetch(&g_dirtyfd_bits[fd >> 3], (uint8_t)~(1u << (fd & 7)), __ATOMIC_RELAXED);
}
static inline bool is_shmfd(int fd) {
    return fd >= 0 && fd < MAX_TRACKED_FDS && ((g_shmfd_bits[fd >> 3] >> (fd & 7)) & 1);
}
static inline void set_shmfd(int fd, bool on) {
    if (fd < 0 || fd >= MAX_TRACKED_FDS) return;
    if (on) __atomic_or_fetch(&g_shmfd_bits[fd >> 3], (uint8_t)(1u << (fd & 7)), __ATOMIC_RELAXED);
    else    __atomic_and_fetch(&g_shmfd_bits[fd >> 3], (uint8_t)~(1u << (fd & 7)), __ATOMIC_RELAXED);
}

#define MAX_INODE_PROBES 64
static uint32_t g_inode_evict_hand = 0;

static inline uint32_t inode_hash(uint64_t rdev, uint64_t rino) {
    return (uint32_t)((rdev * 1315423911ULL) ^ (rino * 11400714819323198485ULL));
}

// Read-only lookup: NEVER allocates a slot for untouched files.
static inode_track_t *lookup_inode_locked(uint64_t rdev, uint64_t rino, mode_t fmt) {
    uint32_t h = inode_hash(rdev, rino);
    for (uint32_t probe = 0; probe < MAX_INODE_PROBES; probe++) {
        uint32_t idx = (h + probe) & (MAX_TRACKED_INODES - 1);
        inode_track_t *e = &g_inodes[idx];
        if (!e->used) return NULL;
        if (e->real_dev == rdev && e->real_ino == rino) {
            if (fmt != 0 && e->fmt != 0 && e->fmt != fmt) return NULL;
            return e;
        }
    }
    return NULL;
}

// Write/utimes upsert: only called when a file is actually created, written, truncated, or utimed.
// Uses bounded 64-probe linear probing with clock-hand eviction inside the probe window so warm
// hosts creating >32,768 temp files across thousands of trials never wedge the table.
static inode_track_t *upsert_inode_locked_ex(
    uint64_t rdev, uint64_t rino, uint64_t real_mt_ns,
    bool created_or_written, bool is_create, bool is_close_flush,
    bool has_explicit_atime, uint64_t explicit_atime_ns,
    bool has_explicit_mtime, uint64_t explicit_mtime_ns,
    mode_t fmt, uint64_t path_ino) {
    uint32_t h = inode_hash(rdev, rino);
    inode_track_t *empty = NULL;
    inode_track_t *mismatch_slot = NULL;
    for (uint32_t probe = 0; probe < MAX_INODE_PROBES; probe++) {
        uint32_t idx = (h + probe) & (MAX_TRACKED_INODES - 1);
        inode_track_t *e = &g_inodes[idx];
        if (!e->used) {
            if (!empty) empty = e;
            break;
        }
        if (e->real_dev == rdev && e->real_ino == rino) {
            if (fmt != 0 && e->fmt != 0 && e->fmt != fmt) {
                mismatch_slot = e;
                break;
            }
            if (fmt != 0 && e->fmt == 0) e->fmt = fmt;
            if (!g_fixed_ino && path_ino && (is_create || e->virt_ino == 424242ULL)) {
                e->virt_ino = path_ino;
            }
            if (has_explicit_atime || has_explicit_mtime) {
                if (has_explicit_atime) e->virt_atime_ns = explicit_atime_ns;
                if (has_explicit_mtime) {
                    e->virt_mtime_ns = explicit_mtime_ns;
                    e->explicit_mtime = true;
                }
                e->virt_ctime_ns = v_real();
                e->last_real_mtime_ns = real_mt_ns;
                CNT(cnt_write_tracked);
            } else if (created_or_written) {
                if (is_close_flush && e->explicit_mtime) {
                    e->last_real_mtime_ns = real_mt_ns;
                    return e;
                }
                uint64_t now = v_real();
                if (is_create) {
                    e->virt_btime_ns = now;
                    e->virt_atime_ns = now;
                }
                e->virt_mtime_ns = now;
                e->virt_ctime_ns = now;
                e->explicit_mtime = false;
                e->last_real_mtime_ns = real_mt_ns;
                CNT(cnt_write_tracked);
            }
            return e;
        }
    }
    inode_track_t *slot = mismatch_slot
        ? mismatch_slot
        : (empty ? empty : &g_inodes[(h + (g_inode_evict_hand++ & (MAX_INODE_PROBES - 1))) & (MAX_TRACKED_INODES - 1)]);
    slot->used = true;
    slot->real_dev = rdev;
    slot->real_ino = rino;
    slot->fmt = fmt;
    slot->explicit_mtime = has_explicit_mtime;
    slot->virt_ino = g_fixed_ino ? 424242ULL : (path_ino ? path_ino : 424242ULL);
    uint64_t base_ts = created_or_written ? v_real() : untouched_file_ns();
    slot->virt_btime_ns = base_ts;
    slot->virt_atime_ns = has_explicit_atime ? explicit_atime_ns : base_ts;
    slot->virt_mtime_ns = has_explicit_mtime ? explicit_mtime_ns : base_ts;
    slot->virt_ctime_ns = (has_explicit_atime || has_explicit_mtime) ? v_real() : base_ts;
    slot->last_real_mtime_ns = real_mt_ns;
    if (created_or_written || has_explicit_atime || has_explicit_mtime) CNT(cnt_write_tracked);
    return slot;
}

static inode_track_t *upsert_inode_locked(
    uint64_t rdev, uint64_t rino, uint64_t real_mt_ns,
    bool created_or_written, bool is_create,
    bool has_explicit_atime, uint64_t explicit_atime_ns,
    bool has_explicit_mtime, uint64_t explicit_mtime_ns,
    mode_t fmt, uint64_t path_ino) {
    return upsert_inode_locked_ex(
        rdev, rino, real_mt_ns,
        created_or_written, is_create, false,
        has_explicit_atime, explicit_atime_ns,
        has_explicit_mtime, explicit_mtime_ns,
        fmt, path_ino);
}

static void record_fd_write_flags(int fd, bool is_create, bool is_close_flush) {
    struct stat st;
    if (tear_raw_syscall6(SYS_fstat, fd, (long)&st, 0, 0, 0, 0) == 0) {
        uint64_t rmt = (uint64_t)st.st_mtim.tv_sec * 1000000000ULL + (uint64_t)st.st_mtim.tv_nsec;
        uint64_t base_pino = g_fixed_ino ? 424242ULL : hash_stat_path(fd, NULL, AT_EMPTY_PATH);
        spin_lock(&g_inode_lk);
        uint64_t vino = (g_fixed_ino || base_pino == 0) ? base_pino : compute_virt_ino_locked(base_pino);
        upsert_inode_locked_ex(
            (uint64_t)st.st_dev, (uint64_t)st.st_ino, rmt,
            true, is_create, is_close_flush, false, 0, false, 0,
            (mode_t)(st.st_mode & S_IFMT), vino);
        spin_unlock(&g_inode_lk);
    }
}

static void record_fd_write_ex(int fd, bool is_create) {
    record_fd_write_flags(fd, is_create, false);
}

static void record_fd_write(int fd) {
    record_fd_write_flags(fd, false, false);
}

static void record_fd_close(int fd) {
    record_fd_write_flags(fd, false, true);
}

static void apply_det_stat(int dirfd, const char *pathname, int flags, struct stat *st) {
    if (is_passthrough()) return;
    CNT(cnt_stat);
    char res[PATH_MAX];
    char vcanon[PATH_MAX];
    int vc = pathname ? virtual_proc_canonical(dirfd, pathname, flags, vcanon, sizeof(vcanon)) : 0;
    bool resolved;
    if (vc > 0) {
        resolved = true;
        memcpy(res, vcanon, strlen(vcanon) + 1);
    } else if (vc < 0) {
        resolved = false;
        res[0] = '\0';
    } else {
        resolved = resolve_stat_path(dirfd, pathname, flags, res, sizeof(res));
    }
    uint64_t base_pino = g_fixed_ino ? 424242ULL
        : (resolved ? fnv1a_path_ino(res) : ((pathname && pathname[0] != '\0') ? fnv1a_path_ino(pathname) : 0));
    uint64_t def_ts = untouched_file_ns();
    uint64_t vat = def_ts, vmt = def_ts, vct = def_ts, vino = 424242ULL;
    spin_lock(&g_inode_lk);
    inode_track_t *e = lookup_inode_locked((uint64_t)st->st_dev, (uint64_t)st->st_ino, (mode_t)(st->st_mode & S_IFMT));
    if (e) {
        vat = e->virt_atime_ns;
        vmt = e->virt_mtime_ns;
        vct = e->virt_ctime_ns;
        if (g_fixed_ino) {
            vino = 424242ULL;
        } else if (e->virt_ino != 0 && e->virt_ino != 424242ULL) {
            vino = e->virt_ino;
        } else {
            uint64_t c = base_pino ? compute_virt_ino_locked(base_pino) : 0;
            vino = c ? c : 424242ULL;
        }
    } else if (!g_fixed_ino && base_pino) {
        uint64_t c = compute_virt_ino_locked(base_pino);
        vino = c ? c : 424242ULL;
    }
    spin_unlock(&g_inode_lk);
    st->st_atim.tv_sec = (time_t)(vat / 1000000000ULL);
    st->st_atim.tv_nsec = (long)(vat % 1000000000ULL);
    st->st_mtim.tv_sec = (time_t)(vmt / 1000000000ULL);
    st->st_mtim.tv_nsec = (long)(vmt % 1000000000ULL);
    st->st_ctim.tv_sec = (time_t)(vct / 1000000000ULL);
    st->st_ctim.tv_nsec = (long)(vct % 1000000000ULL);
    st->st_ino = (ino_t)vino;
    if (S_ISDIR(st->st_mode) && resolved &&
        !is_under_dir(res, g_data_dir, g_data_dir_len) &&
        !is_under_dir(res, g_shared_dir, g_shared_dir_len)) {
        st->st_nlink = 2;
        st->st_size = 4096;
        st->st_blocks = 8;
    }
    if (st->st_uid == g_real_uid) st->st_uid = 1000;
    if (st->st_gid == g_real_gid) st->st_gid = 1000;
}

static void apply_det_statx(int dirfd, const char *pathname, int flags, struct statx *sx) {
    if (is_passthrough()) return;
    CNT(cnt_stat);
    uint64_t rdev = (uint64_t)makedev(sx->stx_dev_major, sx->stx_dev_minor);
    char res[PATH_MAX];
    char vcanon[PATH_MAX];
    int vc = pathname ? virtual_proc_canonical(dirfd, pathname, flags, vcanon, sizeof(vcanon)) : 0;
    bool resolved;
    if (vc > 0) {
        resolved = true;
        memcpy(res, vcanon, strlen(vcanon) + 1);
    } else if (vc < 0) {
        resolved = false;
        res[0] = '\0';
    } else {
        resolved = resolve_stat_path(dirfd, pathname, flags, res, sizeof(res));
    }
    uint64_t base_pino = g_fixed_ino ? 424242ULL
        : (resolved ? fnv1a_path_ino(res) : ((pathname && pathname[0] != '\0') ? fnv1a_path_ino(pathname) : 0));
    uint64_t def_ts = untouched_file_ns();
    uint64_t vat = def_ts, vmt = def_ts, vct = def_ts, vbt = def_ts, vino = 424242ULL;
    spin_lock(&g_inode_lk);
    inode_track_t *e = lookup_inode_locked(rdev, sx->stx_ino, (mode_t)(sx->stx_mode & S_IFMT));
    if (e) {
        vat = e->virt_atime_ns;
        vmt = e->virt_mtime_ns;
        vct = e->virt_ctime_ns;
        vbt = e->virt_btime_ns;
        if (g_fixed_ino) {
            vino = 424242ULL;
        } else if (e->virt_ino != 0 && e->virt_ino != 424242ULL) {
            vino = e->virt_ino;
        } else {
            uint64_t c = base_pino ? compute_virt_ino_locked(base_pino) : 0;
            vino = c ? c : 424242ULL;
        }
    } else if (!g_fixed_ino && base_pino) {
        uint64_t c = compute_virt_ino_locked(base_pino);
        vino = c ? c : 424242ULL;
    }
    spin_unlock(&g_inode_lk);
    sx->stx_atime.tv_sec = (int64_t)(vat / 1000000000ULL);
    sx->stx_atime.tv_nsec = (uint32_t)(vat % 1000000000ULL);
    sx->stx_mtime.tv_sec = (int64_t)(vmt / 1000000000ULL);
    sx->stx_mtime.tv_nsec = (uint32_t)(vmt % 1000000000ULL);
    sx->stx_ctime.tv_sec = (int64_t)(vct / 1000000000ULL);
    sx->stx_ctime.tv_nsec = (uint32_t)(vct % 1000000000ULL);
    sx->stx_btime.tv_sec = (int64_t)(vbt / 1000000000ULL);
    sx->stx_btime.tv_nsec = (uint32_t)(vbt % 1000000000ULL);
    sx->stx_ino = vino;
    if (S_ISDIR(sx->stx_mode) && resolved &&
        !is_under_dir(res, g_data_dir, g_data_dir_len) &&
        !is_under_dir(res, g_shared_dir, g_shared_dir_len)) {
        sx->stx_nlink = 2;
        sx->stx_size = 4096;
        sx->stx_blocks = 8;
    }
    if (sx->stx_uid == (uint32_t)g_real_uid) sx->stx_uid = 1000;
    if (sx->stx_gid == (uint32_t)g_real_gid) sx->stx_gid = 1000;
}

static void apply_det_statfs(struct statfs *s) {
    if (!s || is_passthrough()) return;
    memset(s, 0, sizeof(*s));
    s->f_type    = 0xEF53;        /* EXT4_SUPER_MAGIC */
    s->f_bsize   = 4096;
    s->f_blocks  = 16777216;      /* 64 GiB */
    s->f_bfree   = 8388608;       /* 32 GiB */
    s->f_bavail  = 8388608;       /* 32 GiB */
    s->f_files   = 4194304;
    s->f_ffree   = 2097152;
    s->f_namelen = 255;
    s->f_frsize  = 4096;
    s->f_flags   = 0x1000;        /* ST_RELATIME */
}

// ---------------- Deterministic SYS_getdents64 Sorter (Async-Signal-Safe!) ----------------
struct tear_dirent64 {
    uint64_t       d_ino;
    int64_t        d_off;
    unsigned short d_reclen;
    unsigned char  d_type;
    char           d_name[];
};

typedef struct {
    int      fd;
    uint8_t *buf;
    size_t   buf_cap;
    size_t   total_len;
    size_t   pos;
    bool     active;
    bool     task_dir_check;
    bool     virtual_listing;
    pid_t    task_tid;
    uint32_t task_gen;
} dir_sort_slot_t;

#define MAX_DIR_SLOTS 256
static dir_sort_slot_t g_dir_slots[MAX_DIR_SLOTS];
static tear_spin_t g_dir_lk = 0;

static void release_dir_slot_locked(dir_sort_slot_t *slot) {
    if (!slot) return;
    if (slot->buf) {
        tear_raw_syscall6(SYS_munmap, (long)slot->buf, (long)slot->buf_cap, 0, 0, 0, 0);
        slot->buf = NULL;
        slot->buf_cap = 0;
    }
    slot->active = false;
    slot->total_len = 0;
    slot->pos = 0;
    slot->task_dir_check = false;
    slot->virtual_listing = false;
    slot->task_tid = 0;
    slot->task_gen = 0;
}

static void close_dir_slot(int fd) {
    spin_lock(&g_dir_lk);
    for (int i = 0; i < MAX_DIR_SLOTS; i++) {
        if (g_dir_slots[i].active && g_dir_slots[i].fd == fd) {
            release_dir_slot_locked(&g_dir_slots[i]);
        }
    }
    spin_unlock(&g_dir_lk);
}

static void close_dir_slots_in_range(unsigned int first, unsigned int last) {
    if (first > last) return;
    spin_lock(&g_dir_lk);
    for (int i = 0; i < MAX_DIR_SLOTS; i++) {
        if (!g_dir_slots[i].active) continue;
        unsigned int f = (unsigned int)g_dir_slots[i].fd;
        if (f >= first && f <= last) release_dir_slot_locked(&g_dir_slots[i]);
    }
    spin_unlock(&g_dir_lk);
}

static struct tear_dirent64 *append_synth_dirent(uint8_t *buf, size_t cap, size_t *used,
                                                 struct tear_dirent64 **ents, size_t *nents,
                                                 size_t max_ents, const char *name, unsigned char type) {
    if (*nents >= max_ents) return NULL;
    size_t nl = strlen(name);
    size_t need = (offsetof(struct tear_dirent64, d_name) + nl + 1 + 7) & ~7ULL;
    if (*used + need > cap) return NULL;
    struct tear_dirent64 *vd = (struct tear_dirent64 *)(buf + *used);
    memset(vd, 0, need);
    vd->d_ino = 0;
    vd->d_reclen = (unsigned short)need;
    vd->d_type = type;
    memcpy(vd->d_name, name, nl + 1);
    if (ents) ents[*nents] = vd;
    (*nents)++;
    *used += need;
    return vd;
}

static long handle_getdents64(int fd, void *dirp, size_t count) {
    if (!dirp || count == 0) return -EINVAL;
    dir_sort_slot_t fallback_slot;
    bool use_fallback_slot = false;
    spin_lock(&g_dir_lk);
    dir_sort_slot_t *slot = NULL;
    for (int i = 0; i < MAX_DIR_SLOTS; i++) {
        if (g_dir_slots[i].active && g_dir_slots[i].fd == fd) { slot = &g_dir_slots[i]; break; }
    }
    if (slot && slot->task_dir_check) {
        uint32_t tgen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
        if (slot->task_gen != tgen || !virtual_tid_is_known(slot->task_tid)) {
            release_dir_slot_locked(slot);
            spin_unlock(&g_dir_lk);
            return -ENOENT;
        }
    }
    if (!slot) {
        for (int i = 0; i < MAX_DIR_SLOTS; i++) {
            if (!g_dir_slots[i].active) { slot = &g_dir_slots[i]; break; }
        }
        if (!slot) {
            bool is_virtual_task = false;
            if (!is_passthrough()) {
                virtual_fd_kind_t vk = VFD_NONE;
                if (vfd_read(fd, &vk, NULL, NULL, NULL, 0) &&
                    (vk == VFD_TASK_ROOT || vk == VFD_TASK_DIR)) {
                    is_virtual_task = true;
                }
            }
            if (!is_virtual_task) {
                spin_unlock(&g_dir_lk);
                return tear_raw_syscall6(SYS_getdents64, fd, (long)dirp, (long)count, 0, 0, 0);
            }
            memset(&fallback_slot, 0, sizeof(fallback_slot));
            slot = &fallback_slot;
            use_fallback_slot = true;
        }
        virtual_fd_kind_t vkind = VFD_NONE;
        pid_t vtid = 0;
        uint32_t vgen = 0;
        char vpath[64];
        bool has_vfd = (!is_passthrough() &&
                        vfd_read(fd, &vkind, &vtid, &vgen, vpath, sizeof(vpath)));
        bool virtual_listing = has_vfd && (vkind == VFD_TASK_ROOT || vkind == VFD_TASK_DIR);
        uint8_t *raw = NULL;
        size_t cap = 0;
        size_t len = 0;
        if (!virtual_listing) {
            cap = 65536;
            raw = (uint8_t *)tear_raw_syscall6(SYS_mmap, 0, (long)cap, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
            if ((long)raw < 0 && (long)raw >= -4095) {
                spin_unlock(&g_dir_lk);
                return tear_raw_syscall6(SYS_getdents64, fd, (long)dirp, (long)count, 0, 0, 0);
            }
            for (;;) {
                if (cap - len < 8192) {
                    size_t ncap = cap * 2;
                    uint8_t *nraw = (uint8_t *)tear_raw_syscall6(SYS_mmap, 0, (long)ncap, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
                    if ((long)nraw < 0 && (long)nraw >= -4095) break;
                    memcpy(nraw, raw, len);
                    tear_raw_syscall6(SYS_munmap, (long)raw, (long)cap, 0, 0, 0, 0);
                    raw = nraw; cap = ncap;
                }
                long n = tear_raw_syscall6(SYS_getdents64, fd, (long)(raw + len), (long)(cap - len), 0, 0, 0);
                if (n < 0) {
                    tear_raw_syscall6(SYS_munmap, (long)raw, (long)cap, 0, 0, 0, 0);
                    spin_unlock(&g_dir_lk);
                    return n;
                }
                if (n == 0) break;
                len += (size_t)n;
            }
        }
        if (has_vfd && vkind == VFD_TASK_DIR && vgen != __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE)) {
            if (raw) tear_raw_syscall6(SYS_munmap, (long)raw, (long)cap, 0, 0, 0, 0);
            spin_unlock(&g_dir_lk);
            return -ENOENT;
        }
        if (has_vfd && vkind == VFD_TASK_DIR && !virtual_tid_is_known(vtid)) {
            if (raw) tear_raw_syscall6(SYS_munmap, (long)raw, (long)cap, 0, 0, 0, 0);
            spin_unlock(&g_dir_lk);
            return -ENOENT;
        }
        struct stat dir_st;
        uint64_t dir_dev = 0;
        if (tear_raw_syscall6(SYS_fstat, fd, (long)&dir_st, 0, 0, 0, 0) == 0) dir_dev = (uint64_t)dir_st.st_dev;
        char dir_path[PATH_MAX];
        ssize_t dir_len = readlink_fd_raw(fd, dir_path, sizeof(dir_path));
        if (dir_len < 0) { dir_path[0] = '\0'; dir_len = 0; }
        else if ((size_t)dir_len >= sizeof(dir_path)) dir_len = (ssize_t)sizeof(dir_path) - 1;
        dir_path[dir_len] = '\0';
        bool is_proc_root = (!is_passthrough() && dir_len == 5 && memcmp(dir_path, "/proc", 5) == 0);
        bool legacy_task_root = (!has_vfd && !is_passthrough() && dir_len == 15 &&
                                 memcmp(dir_path, "/proc/self/task", 15) == 0);
        bool task_root = (has_vfd && vkind == VFD_TASK_ROOT) || legacy_task_root;
        bool task_dir = (has_vfd && vkind == VFD_TASK_DIR);

        uint8_t *synth = NULL;
        size_t synth_cap = 0;
        size_t synth_len = 0;
        size_t synth_nents = 0;
        struct tear_dirent64 *synth_ents[MAX_TRACKED_VTIDS + 16];
        if (is_proc_root || task_root || task_dir) {
            synth_cap = ((MAX_TRACKED_VTIDS + 32) * 32 + 4095u) & ~(size_t)4095u;
            synth = (uint8_t *)tear_raw_syscall6(SYS_mmap, 0, (long)synth_cap, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
            if ((long)synth < 0 && (long)synth >= -4095) {
                if (raw) tear_raw_syscall6(SYS_munmap, (long)raw, (long)cap, 0, 0, 0, 0);
                spin_unlock(&g_dir_lk);
                return -ENOMEM;
            }
            if (is_proc_root) {
                uint32_t vpids[TEAR_SHM_PID_MAP_LEN + 2];
                size_t nvp = 0;
                pid_t self_vp = current_vpid();
                if (self_vp > 0) vpids[nvp++] = (uint32_t)self_vp;
                for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
                    tear_pid_map_u64_t u;
                    u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
                    uint32_t vp = u.e.virt_pid;
                    uint32_t rp = u.e.real_pid;
                    if (vp == 0 || rp == 0) continue;
                    if (tear_raw_syscall6(SYS_kill, (pid_t)rp, 0, 0, 0, 0, 0) == -ESRCH) continue;
                    bool dup = false;
                    for (size_t k = 0; k < nvp; k++) { if (vpids[k] == vp) { dup = true; break; } }
                    if (!dup && nvp < TEAR_SHM_PID_MAP_LEN + 2) vpids[nvp++] = vp;
                }
                for (size_t k = 0; k < nvp; k++) {
                    char nbuf[24];
                    fmt_u64_dec((uint64_t)vpids[k], nbuf);
                    append_synth_dirent(synth, synth_cap, &synth_len, synth_ents, &synth_nents,
                                        MAX_TRACKED_VTIDS + 16, nbuf, DT_DIR);
                }
            } else if (task_root) {
                append_synth_dirent(synth, synth_cap, &synth_len, synth_ents, &synth_nents,
                                    MAX_TRACKED_VTIDS + 16, ".", DT_DIR);
                append_synth_dirent(synth, synth_cap, &synth_len, synth_ents, &synth_nents,
                                    MAX_TRACKED_VTIDS + 16, "..", DT_DIR);
                pid_t main_vp = current_vpid();
                uint32_t vtids[MAX_TRACKED_VTIDS];
                size_t nvt = vtid_table_live_for_process(vtids, MAX_TRACKED_VTIDS);
                if (main_vp > 0) {
                    char nbuf[24];
                    fmt_u64_dec((uint64_t)main_vp, nbuf);
                    append_synth_dirent(synth, synth_cap, &synth_len, synth_ents, &synth_nents,
                                        MAX_TRACKED_VTIDS + 16, nbuf, DT_DIR);
                }
                for (size_t k = 0; k < nvt; k++) {
                    if (vtids[k] == 0 || (main_vp > 0 && vtids[k] == (uint32_t)main_vp)) continue;
                    char nbuf[24];
                    fmt_u64_dec((uint64_t)vtids[k], nbuf);
                    append_synth_dirent(synth, synth_cap, &synth_len, synth_ents, &synth_nents,
                                        MAX_TRACKED_VTIDS + 16, nbuf, DT_DIR);
                }
            } else if (task_dir) {
                append_synth_dirent(synth, synth_cap, &synth_len, synth_ents, &synth_nents,
                                    MAX_TRACKED_VTIDS + 16, ".", DT_DIR);
                append_synth_dirent(synth, synth_cap, &synth_len, synth_ents, &synth_nents,
                                    MAX_TRACKED_VTIDS + 16, "..", DT_DIR);
                static const char *leaves[] = { "comm", "environ", "stat", "statm", "status" };
                for (size_t k = 0; k < sizeof(leaves) / sizeof(leaves[0]); k++) {
                    append_synth_dirent(synth, synth_cap, &synth_len, synth_ents, &synth_nents,
                                        MAX_TRACKED_VTIDS + 16, leaves[k], DT_REG);
                }
            }
        }

        size_t nents = synth_nents, off = 0;
        if (raw) {
            while (off < len) {
                struct tear_dirent64 *d = (struct tear_dirent64 *)(raw + off);
                if (d->d_reclen == 0) break;
                bool skip = false;
                if (is_proc_root && d->d_name[0] >= '0' && d->d_name[0] <= '9') {
                    skip = true;
                    for (const char *q = d->d_name; *q; q++) {
                        if (*q < '0' || *q > '9') { skip = false; break; }
                    }
                }
                if (task_root && (strcmp(d->d_name, ".") == 0 || strcmp(d->d_name, "..") == 0)) skip = true;
                if (task_root && d->d_name[0] >= '0' && d->d_name[0] <= '9') {
                    skip = true;
                    for (const char *q = d->d_name; *q; q++) {
                        if (*q < '0' || *q > '9') { skip = false; break; }
                    }
                }
                if (!skip) nents++;
                off += d->d_reclen;
            }
        }
        size_t ptr_bytes = (nents ? nents : 1) * sizeof(struct tear_dirent64 *);
        size_t out_cap = ((len + synth_len + 4095) & ~4095ULL);
        if (out_cap == 0) out_cap = 4096;
        size_t ptr_cap = (ptr_bytes + 4095) & ~4095ULL;
        struct tear_dirent64 **ptrs = (struct tear_dirent64 **)tear_raw_syscall6(SYS_mmap, 0, (long)ptr_cap, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        uint8_t *sorted = (uint8_t *)tear_raw_syscall6(SYS_mmap, 0, (long)out_cap, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
        if (((long)ptrs < 0 && (long)ptrs >= -4095) || ((long)sorted < 0 && (long)sorted >= -4095)) {
            if (synth) tear_raw_syscall6(SYS_munmap, (long)synth, (long)synth_cap, 0, 0, 0, 0);
            if (raw) tear_raw_syscall6(SYS_munmap, (long)raw, (long)cap, 0, 0, 0, 0);
            spin_unlock(&g_dir_lk);
            return -ENOMEM;
        }
        size_t pi = 0;
        for (size_t k = 0; k < synth_nents && pi < nents; k++) {
            ptrs[pi++] = synth_ents[k];
        }
        if (raw) {
            off = 0;
            while (off < len && pi < nents) {
                struct tear_dirent64 *d = (struct tear_dirent64 *)(raw + off);
                if (d->d_reclen == 0) break;
                bool skip = false;
                if (is_proc_root && d->d_name[0] >= '0' && d->d_name[0] <= '9') {
                    skip = true;
                    for (const char *q = d->d_name; *q; q++) {
                        if (*q < '0' || *q > '9') { skip = false; break; }
                    }
                }
                if (task_root && (strcmp(d->d_name, ".") == 0 || strcmp(d->d_name, "..") == 0)) skip = true;
                if (task_root && d->d_name[0] >= '0' && d->d_name[0] <= '9') {
                    skip = true;
                    for (const char *q = d->d_name; *q; q++) {
                        if (*q < '0' || *q > '9') { skip = false; break; }
                    }
                }
                if (!skip) ptrs[pi++] = d;
                off += d->d_reclen;
            }
        }
        nents = pi;
        for (size_t gap = nents / 2; gap > 0; gap /= 2) {
            for (size_t i = gap; i < nents; i++) {
                struct tear_dirent64 *tmp = ptrs[i];
                size_t j = i;
                while (j >= gap && strcmp(ptrs[j - gap]->d_name, tmp->d_name) > 0) {
                    ptrs[j] = ptrs[j - gap];
                    j -= gap;
                }
                ptrs[j] = tmp;
            }
        }

        size_t out_pos = 0;
        for (size_t i = 0; i < nents; i++) {
            unsigned short rl = ptrs[i]->d_reclen;
            memcpy(sorted + out_pos, ptrs[i], rl);
            struct tear_dirent64 *dst = (struct tear_dirent64 *)(sorted + out_pos);
            uint64_t pino = 0;
            if (g_fixed_ino) {
                pino = 424242ULL;
            } else if (dir_len > 0) {
                char entry_path[PATH_MAX];
                bool proc_self_entry = false;
                if (is_proc_root && dst->d_name[0] >= '0' && dst->d_name[0] <= '9') {
                    pid_t num = 0;
                    if (parse_pid_digits(dst->d_name, strlen(dst->d_name), &num) && num == current_vpid()) {
                        proc_self_entry = true;
                    }
                }
                if (proc_self_entry) {
                    snprintf(entry_path, sizeof(entry_path), "/proc/self");
                } else {
                    size_t bl = (size_t)dir_len;
                    if (bl >= sizeof(entry_path) - 2) bl = sizeof(entry_path) - 2;
                    memcpy(entry_path, dir_path, bl);
                    if (bl > 0 && entry_path[bl - 1] != '/') entry_path[bl++] = '/';
                    size_t nl = strlen(dst->d_name);
                    size_t avail = sizeof(entry_path) - 1 - bl;
                    if (nl > avail) nl = avail;
                    memcpy(entry_path + bl, dst->d_name, nl);
                    entry_path[bl + nl] = '\0';
                    normalize_path_inplace(entry_path);
                }
                pino = fnv1a_path_ino(entry_path);
            }
            if (g_fixed_ino) {
                dst->d_ino = 424242ULL;
            } else {
                spin_lock(&g_inode_lk);
                mode_t d_fmt = 0;
                switch (dst->d_type) {
                    case DT_REG:  d_fmt = S_IFREG;  break;
                    case DT_DIR:  d_fmt = S_IFDIR;  break;
                    case DT_LNK:  d_fmt = S_IFLNK;  break;
                    case DT_FIFO: d_fmt = S_IFIFO;  break;
                    case DT_SOCK: d_fmt = S_IFSOCK; break;
                    case DT_CHR:  d_fmt = S_IFCHR;  break;
                    case DT_BLK:  d_fmt = S_IFBLK;  break;
                    default:      d_fmt = 0;        break;
                }
                inode_track_t *ie = lookup_inode_locked(dir_dev, dst->d_ino, d_fmt);
                if (ie && ie->virt_ino != 0 && ie->virt_ino != 424242ULL) {
                    dst->d_ino = ie->virt_ino;
                } else if (pino) {
                    uint64_t c = compute_virt_ino_locked(pino);
                    dst->d_ino = c ? c : 424242ULL;
                } else {
                    dst->d_ino = 424242ULL;
                }
                spin_unlock(&g_inode_lk);
            }
            out_pos += rl;
            dst->d_off = (int64_t)out_pos;
        }
        tear_raw_syscall6(SYS_munmap, (long)ptrs, (long)ptr_cap, 0, 0, 0, 0);
        if (synth) tear_raw_syscall6(SYS_munmap, (long)synth, (long)synth_cap, 0, 0, 0, 0);
        if (raw) tear_raw_syscall6(SYS_munmap, (long)raw, (long)cap, 0, 0, 0, 0);

        slot->fd = fd;
        slot->buf = sorted;
        slot->buf_cap = out_cap;
        slot->total_len = out_pos;
        slot->pos = 0;
        slot->task_dir_check = task_dir;
        slot->task_tid = task_dir ? vtid : 0;
        slot->task_gen = task_dir ? vgen : 0;
        slot->virtual_listing = task_root || task_dir;
        if (slot->virtual_listing) {
            uint32_t saved_pos = vfd_dir_get_pos(fd);
            if (saved_pos <= out_pos) slot->pos = saved_pos;
        }
        slot->active = true;
        CNT(cnt_readdir_sorted);
    }

    if (slot->pos >= slot->total_len) {
        if (use_fallback_slot) release_dir_slot_locked(slot);
        spin_unlock(&g_dir_lk);
        return 0; // EOF
    }
    size_t copied = 0;
    while (slot->pos < slot->total_len) {
        struct tear_dirent64 *d = (struct tear_dirent64 *)(slot->buf + slot->pos);
        if (copied + d->d_reclen > count) {
            if (copied == 0) {
                if (use_fallback_slot) release_dir_slot_locked(slot);
                spin_unlock(&g_dir_lk);
                return -EINVAL;
            }
            break;
        }
        memcpy((uint8_t *)dirp + copied, d, d->d_reclen);
        copied += d->d_reclen;
        slot->pos += d->d_reclen;
    }
    if (slot->virtual_listing) vfd_dir_set_pos(fd, (uint32_t)slot->pos);
    if (use_fallback_slot) release_dir_slot_locked(slot);
    spin_unlock(&g_dir_lk);
    return (long)copied;
}

static pid_t current_vpid(void);
static pid_t current_vppid(void);

// ---------------- Special Virtual Files (/dev/urandom, /proc/*, /sys/*, /etc/resolv.conf) ----------------
static int make_det_memfd(const char *tag, const void *data, size_t len) {
    int fd = (int)tear_raw_syscall6(SYS_memfd_create, (long)tag, 1 /* MFD_CLOEXEC */, 0, 0, 0, 0);
    if (fd >= 0) {
        vfd_clear(fd);
        if (len > 0) tear_raw_syscall6(SYS_write, fd, (long)data, (long)len, 0, 0, 0);
        tear_raw_syscall6(SYS_lseek, fd, 0, SEEK_SET, 0, 0, 0);
    }
    return fd;
}

static int make_filtered_environ_memfd(void) {
    long rfd = tear_raw_syscall6(SYS_openat, AT_FDCWD, (long)"/proc/self/environ", O_RDONLY | O_CLOEXEC, 0, 0, 0);
    if (rfd < 0) return (int)rfd;
    int mfd = (int)tear_raw_syscall6(SYS_memfd_create, (long)"tear_environ", 1 /* MFD_CLOEXEC */, 0, 0, 0, 0);
    if (mfd < 0) {
        tear_raw_syscall6(SYS_close, rfd, 0, 0, 0, 0, 0);
        return mfd;
    }
    static const char drop_pfx[] = "TEAR_SHM_PATH=";
    const size_t drop_len = sizeof(drop_pfx) - 1;
    char rbuf[1024];
    char obuf[1024];
    char pfx[16];
    size_t olen = 0;
    size_t pfx_len = 0;
    bool at_start = true;
    bool skipping = false;

    for (;;) {
        long nr = tear_raw_syscall6(SYS_read, rfd, (long)rbuf, (long)sizeof(rbuf), 0, 0, 0);
        if (nr <= 0) break;
        for (long i = 0; i < nr; i++) {
            char c = rbuf[i];
            if (c == '\0') {
                if (!skipping) {
                    if (pfx_len > 0) {
                        if (olen + pfx_len > sizeof(obuf)) {
                            tear_raw_syscall6(SYS_write, mfd, (long)obuf, (long)olen, 0, 0, 0);
                            olen = 0;
                        }
                        memcpy(obuf + olen, pfx, pfx_len);
                        olen += pfx_len;
                    }
                    if (olen == sizeof(obuf)) {
                        tear_raw_syscall6(SYS_write, mfd, (long)obuf, (long)olen, 0, 0, 0);
                        olen = 0;
                    }
                    obuf[olen++] = '\0';
                }
                at_start = true;
                pfx_len = 0;
                skipping = false;
            } else if (skipping) {
                continue;
            } else if (at_start) {
                pfx[pfx_len++] = c;
                if (c != drop_pfx[pfx_len - 1]) {
                    if (olen + pfx_len > sizeof(obuf)) {
                        tear_raw_syscall6(SYS_write, mfd, (long)obuf, (long)olen, 0, 0, 0);
                        olen = 0;
                    }
                    memcpy(obuf + olen, pfx, pfx_len);
                    olen += pfx_len;
                    pfx_len = 0;
                    at_start = false;
                } else if (pfx_len == drop_len) {
                    skipping = true;
                    pfx_len = 0;
                    at_start = false;
                }
            } else {
                if (olen == sizeof(obuf)) {
                    tear_raw_syscall6(SYS_write, mfd, (long)obuf, (long)olen, 0, 0, 0);
                    olen = 0;
                }
                obuf[olen++] = c;
            }
        }
    }
    if (!skipping && pfx_len > 0) {
        if (olen + pfx_len > sizeof(obuf)) {
            tear_raw_syscall6(SYS_write, mfd, (long)obuf, (long)olen, 0, 0, 0);
            olen = 0;
        }
        memcpy(obuf + olen, pfx, pfx_len);
        olen += pfx_len;
    }
    if (olen > 0) {
        tear_raw_syscall6(SYS_write, mfd, (long)obuf, (long)olen, 0, 0, 0);
    }
    tear_raw_syscall6(SYS_close, rfd, 0, 0, 0, 0, 0);
    tear_raw_syscall6(SYS_lseek, mfd, 0, SEEK_SET, 0, 0, 0);
    return mfd;
}

static bool parse_pid_digits(const char *s, size_t n, pid_t *out) {
    if (!s || n == 0 || n > 10) return false;
    uint64_t v = 0;
    for (size_t i = 0; i < n; i++) {
        if (s[i] < '0' || s[i] > '9') return false;
        v = v * 10 + (uint64_t)(s[i] - '0');
        if (v > 0x7fffffffULL) return false;
    }
    if (v == 0 || !out) return false;
    *out = (pid_t)v;
    return true;
}

static vleaf_t vleaf_from_name(const char *s, size_t n) {
    if (!s) return VLEAF_NONE;
    if (n == 4 && memcmp(s, "stat", 4) == 0) return VLEAF_STAT;
    if (n == 6 && memcmp(s, "status", 6) == 0) return VLEAF_STATUS;
    if (n == 5 && memcmp(s, "statm", 5) == 0) return VLEAF_STATM;
    if (n == 4 && memcmp(s, "comm", 4) == 0) return VLEAF_COMM;
    if (n == 7 && memcmp(s, "environ", 7) == 0) return VLEAF_ENVIRON;
    return VLEAF_NONE;
}

static const char *vleaf_name(vleaf_t leaf) {
    switch (leaf) {
        case VLEAF_STAT: return "stat";
        case VLEAF_STATUS: return "status";
        case VLEAF_STATM: return "statm";
        case VLEAF_COMM: return "comm";
        case VLEAF_ENVIRON: return "environ";
        default: return "";
    }
}

static bool path_starts_proc(const char *path) {
    if (!path || path[0] != '/') return false;
    if (strncmp(path + 1, "proc", 4) != 0) return false;
    return path[5] == '\0' || path[5] == '/';
}

static bool path_mentions_proc(const char *path) {
    if (!path) return false;
    const char *p = path;
    while (*p == '/') p++;
    if (strncmp(p, "proc", 4) != 0) return false;
    return p[4] == '\0' || p[4] == '/';
}

static int normalize_path_lexical(const char *path, char *out, size_t out_cap, bool *had_bad) {
    if (!path || path[0] != '/') return 0;
    if (out_cap < 2) return -ENAMETOOLONG;
    *had_bad = false;
    size_t len = 0;
    out[len++] = '/';
    out[len] = '\0';
    const char *p = path;
    while (*p) {
        const char *slash_start = p;
        while (*p == '/') p++;
        size_t slashes = (size_t)(p - slash_start);
        if (slashes > 1) *had_bad = true;
        if (*p == '\0') break;
        const char *start = p;
        while (*p && *p != '/') p++;
        size_t clen = (size_t)(p - start);
        if (clen == 1 && start[0] == '.') {
            *had_bad = true;
            continue;
        }
        if (clen == 2 && start[0] == '.' && start[1] == '.') {
            *had_bad = true;
            while (len > 1 && out[len - 1] != '/') len--;
            if (len > 1) len--;
            out[len] = '\0';
            continue;
        }
        if (len + (len > 1 ? 1 : 0) + clen >= out_cap) return -ENAMETOOLONG;
        if (len > 1) out[len++] = '/';
        memcpy(out + len, start, clen);
        len += clen;
        out[len] = '\0';
    }
    return 1;
}

static bool base_path_for_dirfd(int dirfd, char *out, size_t cap) {
    if (dirfd == AT_FDCWD) {
        long r = tear_raw_syscall6(SYS_getcwd, (long)out, (long)cap, 0, 0, 0, 0);
        return r > 1;
    }
    if (dirfd < 0) return false;
    char vpath[64];
    if (!is_passthrough() && vfd_read(dirfd, NULL, NULL, NULL, vpath, sizeof(vpath))) {
        size_t n = strlen(vpath);
        if (n >= cap) return false;
        memcpy(out, vpath, n + 1);
        return true;
    }
    return readlink_fd_raw(dirfd, out, cap) > 0;
}

static size_t split_proc_components(const char *norm, const char **comp, size_t *clen, size_t maxc) {
    const char *p = norm;
    if (strncmp(p, "/proc", 5) != 0) return 0;
    p += 5;
    size_t n = 0;
    while (*p) {
        if (*p == '/') { p++; continue; }
        const char *start = p;
        while (*p && *p != '/') p++;
        if (n < maxc) {
            comp[n] = start;
            clen[n] = (size_t)(p - start);
        }
        n++;
    }
    return n;
}

static int classify_task_subtree(const char **comp, const size_t *clen, size_t ncomp,
                                 size_t task_idx, vpath_t *out) {
    size_t i = task_idx + 1;
    if (i == ncomp) {
        out->kind = VP_TASK_ROOT;
        snprintf(out->canon, sizeof(out->canon), "/proc/self/task");
        return 1;
    }
    if (ncomp > i + 2) return -ENOENT;
    pid_t tid = 0;
    if (!parse_pid_digits(comp[i], clen[i], &tid)) return -ENOENT;
    if (!virtual_tid_is_known(tid)) return -ENOENT;
    i++;
    if (i == ncomp) {
        out->kind = VP_TASK_DIR;
        out->tid = tid;
        snprintf(out->canon, sizeof(out->canon), "/proc/self/task/%d", (int)tid);
        return 1;
    }
    vleaf_t leaf = vleaf_from_name(comp[i], clen[i]);
    if (leaf == VLEAF_NONE) return -ENOENT;
    out->kind = VP_TASK_LEAF;
    out->leaf = leaf;
    out->tid = tid;
    snprintf(out->canon, sizeof(out->canon), "/proc/self/task/%d/%s",
             (int)tid, vleaf_name(leaf));
    return 1;
}

static int classify_virtual_proc_path(const char *norm, bool follow_final, vpath_t *out) {
    memset(out, 0, sizeof(*out));
    out->kind = VP_NONE;
    if (strcmp(norm, "/proc") == 0) return 0;
    const char *comp[12];
    size_t clen[12];
    size_t ncomp = split_proc_components(norm, comp, clen, 12);
    if (ncomp == 0 || ncomp > 12) return 0;
    if (clen[0] == 4 && memcmp(comp[0], "self", 4) == 0) {
        if (ncomp == 1) {
            if (follow_final) {
                out->kind = VP_PROC_DIR;
                snprintf(out->canon, sizeof(out->canon), "/proc/self");
            } else {
                out->kind = VP_SELF_LINK;
                snprintf(out->canon, sizeof(out->canon), "/proc/self");
            }
            return 1;
        }
        if (clen[1] == 4 && memcmp(comp[1], "task", 4) == 0) {
            return classify_task_subtree(comp, clen, ncomp, 1, out);
        }
        if (ncomp == 2) {
            vleaf_t leaf = vleaf_from_name(comp[1], clen[1]);
            if (leaf != VLEAF_NONE) {
                out->kind = VP_PROC_LEAF;
                out->leaf = leaf;
                out->tid = current_vpid();
                snprintf(out->canon, sizeof(out->canon), "/proc/self/%s", vleaf_name(leaf));
                return 1;
            }
        }
        return 0;
    }
    if (clen[0] == 11 && memcmp(comp[0], "thread-self", 11) == 0) {
        if (ncomp == 1) {
            if (!follow_final) {
                out->kind = VP_THREAD_SELF_LINK;
                snprintf(out->canon, sizeof(out->canon), "/proc/thread-self");
                return 1;
            }
            pid_t tid = current_vtid();
            out->kind = VP_TASK_DIR;
            out->tid = tid;
            snprintf(out->canon, sizeof(out->canon), "/proc/self/task/%d", (int)tid);
            return 1;
        }
        if (ncomp == 2) {
            vleaf_t leaf = vleaf_from_name(comp[1], clen[1]);
            if (leaf == VLEAF_NONE) return -ENOENT;
            pid_t tid = current_vtid();
            out->kind = VP_TASK_LEAF;
            out->leaf = leaf;
            out->tid = tid;
            snprintf(out->canon, sizeof(out->canon), "/proc/self/task/%d/%s",
                     (int)tid, vleaf_name(leaf));
            return 1;
        }
        return -ENOENT;
    }
    if (clen[0] > 0 && comp[0][0] >= '0' && comp[0][0] <= '9') {
        pid_t num = 0;
        if (!parse_pid_digits(comp[0], clen[0], &num)) return 0;
        if (num != current_vpid()) return 0;
        if (ncomp == 1) {
            out->kind = VP_PROC_DIR;
            snprintf(out->canon, sizeof(out->canon), "/proc/self");
            return 1;
        }
        if (clen[1] == 4 && memcmp(comp[1], "task", 4) == 0) {
            return classify_task_subtree(comp, clen, ncomp, 1, out);
        }
        if (ncomp == 2) {
            vleaf_t leaf = vleaf_from_name(comp[1], clen[1]);
            if (leaf != VLEAF_NONE) {
                out->kind = VP_PROC_LEAF;
                out->leaf = leaf;
                out->tid = current_vpid();
                snprintf(out->canon, sizeof(out->canon), "/proc/self/%s", vleaf_name(leaf));
                return 1;
            }
        }
        return 0;
    }
    return 0;
}

static int resolve_vproc_path(int dirfd, const char *pathname, bool follow_final, vpath_t *out) {
    memset(out, 0, sizeof(*out));
    out->kind = VP_NONE;
    if (is_passthrough() || !g_shm || !pathname || pathname[0] == '\0') return 0;
    bool trailing_slash = pathname[strlen(pathname) - 1] == '/';
    char raw_norm[PATH_MAX];
    bool had_bad = false;
    bool raw_proc_like = false;
    char base_norm[PATH_MAX];
    bool have_base = false;
    if (pathname[0] == '/') {
        int vr = normalize_path_lexical(pathname, raw_norm, sizeof(raw_norm), &had_bad);
        if (vr < 0 && pathname[0] == '/' && strstr(pathname, "proc") != NULL) return vr;
        if (vr > 0) raw_proc_like = path_mentions_proc(pathname) || path_starts_proc(raw_norm);
        else raw_norm[0] = '\0';
    } else {
        char base[PATH_MAX];
        if (!base_path_for_dirfd(dirfd, base, sizeof(base))) return 0;
        int bvr = normalize_path_lexical(base, base_norm, sizeof(base_norm), &have_base);
        if (bvr <= 0) {
            if (bvr < 0 && strstr(pathname, "proc") != NULL) return bvr;
            return 0;
        }
        have_base = true;
        size_t bl = strlen(base_norm);
        size_t pl = strlen(pathname);
        if (bl + 1 + pl >= sizeof(raw_norm)) return -ENAMETOOLONG;
        char joined[PATH_MAX];
        memcpy(joined, base_norm, bl);
        joined[bl++] = '/';
        memcpy(joined + bl, pathname, pl + 1);
        int vr = normalize_path_lexical(joined, raw_norm, sizeof(raw_norm), &had_bad);
        if (vr < 0) return vr;
        raw_proc_like = path_starts_proc(base_norm) || path_starts_proc(raw_norm);
    }
    char norm[PATH_MAX];
    bool resolved;
    if (pathname[0] == '/') {
        resolved = resolve_path_symlinks(NULL, 0, pathname, follow_final, norm, sizeof(norm));
    } else {
        size_t blen = strlen(base_norm);
        resolved = have_base &&
            resolve_path_symlinks(base_norm, blen, pathname, follow_final, norm, sizeof(norm));
    }
    if (!resolved) {
        if (raw_proc_like || (raw_norm[0] && path_starts_proc(raw_norm))) return -ENOENT;
        return 0;
    }
    bool proc_like = raw_proc_like || path_starts_proc(norm);
    if (!proc_like) return 0;
    if (had_bad) return -ENOENT;
    int cr = classify_virtual_proc_path(norm, follow_final, out);
    if (cr < 0) return cr;
    if (cr == 0) {
        out->kind = VP_NONE;
        return 0;
    }
    if (trailing_slash && (out->kind == VP_TASK_LEAF || out->kind == VP_PROC_LEAF)) {
        out->kind = VP_NONE;
        return -ENOTDIR;
    }
    switch (out->kind) {
        case VP_PROC_DIR: snprintf(out->raw, sizeof(out->raw), "/proc/self/."); break;
        case VP_TASK_ROOT: snprintf(out->raw, sizeof(out->raw), "/proc/self/task"); break;
        case VP_TASK_DIR: snprintf(out->raw, sizeof(out->raw), "/proc/self/task"); break;
        case VP_TASK_LEAF:
            snprintf(out->raw, sizeof(out->raw), "/proc/self/%s", vleaf_name(out->leaf));
            break;
        case VP_PROC_LEAF:
            snprintf(out->raw, sizeof(out->raw), "/proc/self/%s", vleaf_name(out->leaf));
            break;
        case VP_SELF_LINK: snprintf(out->raw, sizeof(out->raw), "/proc/self"); break;
        case VP_THREAD_SELF_LINK: snprintf(out->raw, sizeof(out->raw), "/proc/thread-self"); break;
        default: break;
    }
    return 1;
}

static int make_proc_stat_file(pid_t pid_field, pid_t vp, pid_t vpp) {
    long g = det_getpgid(vp);
    long s = det_getsid(vp);
    pid_t pgrp = g >= 0 ? (pid_t)g : vp;
    pid_t sess = s >= 0 ? (pid_t)s : vp;
    char pstat[256];
    int pn = snprintf(pstat, sizeof(pstat),
        "%d (tear-host) R %d %d %d 0 -1 4194304 100 0 0 0 1 1 0 0 20 0 1 0 100 67108864 4096 18446744073709551615 0 0 0 0 0 0 0 0 0 0 0 0 17 0 0 0 0 0 0\n",
        (int)pid_field, (int)vpp, (int)pgrp, (int)sess);
    return make_det_memfd("tear_pstat", pstat, (size_t)pn);
}

static int make_proc_statm_file(void) {
    static const char statm[] = "16384 4096 1024 128 0 2048 0\n";
    return make_det_memfd("tear_statm", statm, sizeof(statm) - 1);
}

static int make_proc_comm_file(void) {
    static const char comm_txt[] = "tear-host\n";
    return make_det_memfd("tear_pcomm", comm_txt, sizeof(comm_txt) - 1);
}

static int make_proc_status_file(pid_t tid, pid_t vp, pid_t vpp, bool with_ids) {
    char status_txt[512];
    int sn;
    if (with_ids) {
        sn = snprintf(status_txt, sizeof(status_txt),
            "Name:\ttear-host\n"
            "State:\tR (running)\n"
            "Tgid:\t%d\n"
            "Pid:\t%d\n"
            "PPid:\t%d\n"
            "Uid:\t1000\t1000\t1000\t1000\n"
            "Gid:\t1000\t1000\t1000\t1000\n"
            "VmPeak:\t   65536 kB\n"
            "VmSize:\t   65536 kB\n"
            "VmHWM:\t   16384 kB\n"
            "VmRSS:\t   16384 kB\n"
            "RssAnon:\t   12288 kB\n"
            "RssFile:\t    4096 kB\n"
            "RssShmem:\t       0 kB\n"
            "VmData:\t    8192 kB\n"
            "VmStk:\t     132 kB\n"
            "VmExe:\t     512 kB\n"
            "VmLib:\t    4096 kB\n"
            "Threads:\t1\n",
            (int)vp, (int)tid, (int)vpp);
    } else {
        sn = snprintf(status_txt, sizeof(status_txt),
            "Name:\ttear-host\n"
            "State:\tR (running)\n"
            "Tgid:\t%d\n"
            "Pid:\t%d\n"
            "PPid:\t%d\n"
            "VmPeak:\t   65536 kB\n"
            "VmSize:\t   65536 kB\n"
            "VmHWM:\t   16384 kB\n"
            "VmRSS:\t   16384 kB\n"
            "Threads:\t1\n",
            (int)vp, (int)tid, (int)vpp);
    }
    return make_det_memfd("tear_status", status_txt, (size_t)sn);
}

static int make_vleaf_fd(vleaf_t leaf, pid_t tid, pid_t vp, pid_t vpp, bool *matched) {
    *matched = true;
    switch (leaf) {
        case VLEAF_STAT: return make_proc_stat_file(tid, vp, vpp);
        case VLEAF_STATUS: return make_proc_status_file(tid, vp, vpp, true);
        case VLEAF_STATM: return make_proc_statm_file();
        case VLEAF_COMM: return make_proc_comm_file();
        case VLEAF_ENVIRON: return make_filtered_environ_memfd();
        default: *matched = false; return 0;
    }
}

static int virtual_proc_stat_path(int dirfd, const char *pathname, int flags,
                                  char *raw_out, size_t raw_cap) {
    bool follow = !(flags & AT_SYMLINK_NOFOLLOW);
    vpath_t vp;
    int r = resolve_vproc_path(dirfd, pathname, follow, &vp);
    if (r < 0) return r;
    if (r == 0) return 0;
    if (vp.kind == VP_SELF_LINK || vp.kind == VP_THREAD_SELF_LINK) {
        if (strlen(vp.raw) >= raw_cap) return -ENAMETOOLONG;
        strcpy(raw_out, vp.raw);
        return 1;
    }
    if (!vp.raw[0]) return -ENOENT;
    if (strlen(vp.raw) >= raw_cap) return -ENAMETOOLONG;
    strcpy(raw_out, vp.raw);
    return 1;
}

static int virtual_proc_canonical(int dirfd, const char *pathname, int flags,
                                  char *out, size_t out_cap) {
    if (!pathname) return 0;
    bool follow = !(flags & AT_SYMLINK_NOFOLLOW);
    vpath_t vp;
    int r = resolve_vproc_path(dirfd, pathname, follow, &vp);
    if (r < 0) return r;
    if (r == 0 || vp.kind == VP_NONE || !vp.canon[0]) return 0;
    if (strlen(vp.canon) >= out_cap) return -ENAMETOOLONG;
    strcpy(out, vp.canon);
    return 1;
}

static int virtual_proc_open(int dfd, const char *pathname, int flags, mode_t mode, int *out_fd) {
    bool follow = !(flags & O_NOFOLLOW);
    vpath_t vp;
    int r = resolve_vproc_path(dfd, pathname, follow, &vp);
    if (r < 0) return r;
    if (r == 0) return 0;
    if (vp.kind == VP_SELF_LINK || vp.kind == VP_THREAD_SELF_LINK) return -ELOOP;
    pid_t vp_id = current_vpid();
    pid_t vpp = current_vppid();
    uint32_t gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    if (vp.kind == VP_PROC_DIR || vp.kind == VP_TASK_ROOT || vp.kind == VP_TASK_DIR) {
        if (vp.kind == VP_TASK_DIR && !virtual_tid_is_known(vp.tid)) return -ENOENT;
        long fd = tear_raw_syscall6(SYS_openat, AT_FDCWD, (long)vp.raw, flags, mode, 0, 0);
        if (fd >= 0) {
            virtual_fd_kind_t vk = vp.kind == VP_PROC_DIR ? VFD_PROC_DIR :
                                   vp.kind == VP_TASK_ROOT ? VFD_TASK_ROOT : VFD_TASK_DIR;
            if (!vfd_write((int)fd, vk, vp.tid, gen, vp.canon)) {
                tear_raw_syscall6(SYS_close, fd, 0, 0, 0, 0, 0);
                fd = -ENOMEM;
            }
        }
        *out_fd = (int)fd;
        return 1;
    }
    if (vp.kind == VP_TASK_LEAF || vp.kind == VP_PROC_LEAF) {
        if (flags & O_DIRECTORY) return -ENOTDIR;
        pid_t tid = vp.kind == VP_TASK_LEAF ? vp.tid : vp_id;
        bool matched = false;
        int fd = make_vleaf_fd(vp.leaf, tid, vp_id, vpp, &matched);
        if (!matched) return -ENOENT;
        if (fd >= 0 && !vfd_write(fd, VFD_LEAF, vp.tid, gen, vp.canon)) {
            tear_raw_syscall6(SYS_close, fd, 0, 0, 0, 0, 0);
            fd = -ENOMEM;
        }
        *out_fd = fd;
        return 1;
    }
    return -ENOENT;
}

static int intercept_special_open(int dfd, const char *pathname, int flags, mode_t mode) {
    if (is_passthrough()) {
        return (int)tear_raw_syscall6(SYS_openat, dfd, (long)pathname, flags, mode, 0, 0);
    }
    if (!pathname) return -2; // pass through
    {
        int vfd = -1;
        int vr = virtual_proc_open(dfd, pathname, flags, mode, &vfd);
        if (vr < 0) return vr;
        if (vr > 0) return vfd;
    }
    if (strcmp(pathname, "/dev/urandom") == 0 || strcmp(pathname, "/dev/random") == 0) {
        // 64 KiB memfd for raw SYS_read callers (like SQLite), PLUS set_randfd(fd) so libc read() streams unlimited bytes!
        uint8_t buf[16384];
        fill_det_random(buf, sizeof(buf));
        CNT(cnt_dev_rand);
        CNT_MAIN_RND();
        int fd = make_det_memfd("tear_urandom", buf, sizeof(buf));
        if (fd >= 0) set_randfd(fd, true);
        return fd;
    }
    if (strcmp(pathname, "/proc/sys/kernel/random/uuid") == 0) {
        uint8_t b[16];
        fill_det_random(b, sizeof(b));
        CNT(cnt_dev_rand);
        CNT_MAIN_RND();
        b[6] = (uint8_t)((b[6] & 0x0fu) | 0x40u);
        b[8] = (uint8_t)((b[8] & 0x3fu) | 0x80u);
        char ubuf[40];
        int un = snprintf(ubuf, sizeof(ubuf),
            "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x\n",
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
            b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
        return make_det_memfd("tear_proc_uuid", ubuf, (size_t)un);
    }
    if (strcmp(pathname, "/proc/sys/kernel/random/boot_id") == 0) {
        uint64_t seed = __atomic_load_n(&g_shm->seed, __ATOMIC_RELAXED) ^ 0x424f4f5449443031ULL;
        uint64_t w0 = splitmix64_stateless(seed, 0);
        uint64_t w1 = splitmix64_stateless(seed, 1);
        uint8_t b[16];
        memcpy(b, &w0, 8);
        memcpy(b + 8, &w1, 8);
        b[6] = (uint8_t)((b[6] & 0x0fu) | 0x40u);
        b[8] = (uint8_t)((b[8] & 0x3fu) | 0x80u);
        char ubuf[40];
        int un = snprintf(ubuf, sizeof(ubuf),
            "%02x%02x%02x%02x-%02x%02x-%02x%02x-%02x%02x-%02x%02x%02x%02x%02x%02x\n",
            b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
            b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
        return make_det_memfd("tear_proc_boot_id", ubuf, (size_t)un);
    }
    if (strcmp(pathname, "/proc/sys/kernel/random/entropy_avail") == 0) {
        static const char ent[] = "4096\n";
        return make_det_memfd("tear_entropy_avail", ent, sizeof(ent) - 1);
    }
    if (strcmp(pathname, "/proc/uptime") == 0) {
        uint64_t rt = v_real();
        uint64_t ep = __atomic_load_n(&g_shm->epoch_ns, __ATOMIC_SEQ_CST);
        double up = (double)(rt >= ep ? (rt - ep) : 0ULL) / 1e9;
        char ubuf[64];
        int un = snprintf(ubuf, sizeof(ubuf), "%.2f %.2f\n", up, up);
        return make_det_memfd("tear_uptime", ubuf, (size_t)un);
    }
    if (strcmp(pathname, "/proc/meminfo") == 0) {
        static const char meminfo[] =
            "MemTotal:        8388608 kB\n"
            "MemFree:         4194304 kB\n"
            "MemAvailable:    4194304 kB\n"
            "Buffers:               0 kB\n"
            "Cached:                0 kB\n"
            "SwapTotal:             0 kB\n"
            "SwapFree:              0 kB\n";
        return make_det_memfd("tear_meminfo", meminfo, sizeof(meminfo) - 1);
    }
    if (strcmp(pathname, "/proc/loadavg") == 0) {
        static const char loadavg[] = "0.00 0.00 0.00 1/1 2\n";
        return make_det_memfd("tear_loadavg", loadavg, sizeof(loadavg) - 1);
    }
    if (strcmp(pathname, "/etc/hostname") == 0 || strcmp(pathname, "/proc/sys/kernel/hostname") == 0) {
        static const char hostname_txt[] = "tear-node\n";
        return make_det_memfd("tear_hostname", hostname_txt, sizeof(hostname_txt) - 1);
    }
    if (strcmp(pathname, "/proc/cmdline") == 0) {
        static const char cmdline_txt[] = "tear-linux\n";
        return make_det_memfd("tear_cmdline", cmdline_txt, sizeof(cmdline_txt) - 1);
    }
    if (strcmp(pathname, "/proc/self/environ") == 0) {
        return make_filtered_environ_memfd();
    }
    if (strcmp(pathname, "/proc/self/stat") == 0) {
        pid_t vp = current_vpid(), vpp = current_vppid();
        return make_proc_stat_file(vp, vp, vpp);
    }
    if (strcmp(pathname, "/proc/self/statm") == 0) {
        static const char statm[] = "16384 4096 1024 128 0 2048 0\n";
        return make_det_memfd("tear_statm", statm, sizeof(statm) - 1);
    }
    if (strcmp(pathname, "/proc/self/status") == 0) {
        pid_t vp = current_vpid(), vpp = current_vppid();
        char status_txt[512];
        int sn = snprintf(status_txt, sizeof(status_txt),
            "Name:\ttear-host\n"
            "State:\tR (running)\n"
            "Tgid:\t%d\n"
            "Pid:\t%d\n"
            "PPid:\t%d\n"
            "Uid:\t1000\t1000\t1000\t1000\n"
            "Gid:\t1000\t1000\t1000\t1000\n"
            "VmPeak:\t   65536 kB\n"
            "VmSize:\t   65536 kB\n"
            "VmHWM:\t   16384 kB\n"
            "VmRSS:\t   16384 kB\n"
            "RssAnon:\t   12288 kB\n"
            "RssFile:\t    4096 kB\n"
            "RssShmem:\t       0 kB\n"
            "VmData:\t    8192 kB\n"
            "VmStk:\t     132 kB\n"
            "VmExe:\t     512 kB\n"
            "VmLib:\t    4096 kB\n"
            "Threads:\t1\n",
            (int)vp, (int)vp, (int)vpp);
        return make_det_memfd("tear_status", status_txt, (size_t)sn);
    }
    if (strncmp(pathname, "/proc/", 6) == 0 && pathname[6] >= '0' && pathname[6] <= '9') {
        const char *slash = strchr(pathname + 6, '/');
        if (slash && strcmp(slash, "/comm") == 0) {
            static const char comm_txt[] = "tear-host\n";
            return make_det_memfd("tear_pcomm", comm_txt, sizeof(comm_txt) - 1);
        }
        if (slash && strcmp(slash, "/stat") == 0) {
            pid_t vp = current_vpid(), vpp = current_vppid();
            return make_proc_stat_file(vp, vp, vpp);
        }
        if (slash && strcmp(slash, "/statm") == 0) {
            static const char statm[] = "16384 4096 1024 128 0 2048 0\n";
            return make_det_memfd("tear_statm", statm, sizeof(statm) - 1);
        }
        if (slash && strcmp(slash, "/environ") == 0) {
            return make_filtered_environ_memfd();
        }
        if (slash && strcmp(slash, "/status") == 0) {
            pid_t vp = current_vpid(), vpp = current_vppid();
            char status_txt[512];
            int sn = snprintf(status_txt, sizeof(status_txt),
                "Name:\ttear-host\n"
                "State:\tR (running)\n"
                "Tgid:\t%d\n"
                "Pid:\t%d\n"
                "PPid:\t%d\n"
                "VmPeak:\t   65536 kB\n"
                "VmSize:\t   65536 kB\n"
                "VmHWM:\t   16384 kB\n"
                "VmRSS:\t   16384 kB\n"
                "Threads:\t1\n",
                (int)vp, (int)vp, (int)vpp);
            return make_det_memfd("tear_status", status_txt, (size_t)sn);
        }
    }
    if (g_spoof_1cpu) {
        if (strcmp(pathname, "/proc/cpuinfo") == 0) {
            static const char cpuinfo[] =
                "processor\t: 0\n"
                "vendor_id\t: TearCPU\n"
                "model name\t: Tear Deterministic CPU\n"
                "cpu MHz\t\t: 3000.000\n"
                "cache size\t: 1024 KB\n\n";
            return make_det_memfd("tear_cpuinfo", cpuinfo, sizeof(cpuinfo) - 1);
        }
        if (strcmp(pathname, "/proc/stat") == 0) {
            uint64_t btime = __atomic_load_n(&g_shm->epoch_ns, __ATOMIC_SEQ_CST) / 1000000000ULL;
            char sbuf[256];
            int sn = snprintf(sbuf, sizeof(sbuf),
                "cpu  100 0 50 10000 0 0 0 0 0 0\n"
                "cpu0 100 0 50 10000 0 0 0 0 0 0\n"
                "intr 0\nctxt 100\nbtime %llu\nprocesses 2\nprocs_running 1\nprocs_blocked 0\n",
                (unsigned long long)btime);
            return make_det_memfd("tear_stat", sbuf, (size_t)sn);
        }
        if (strcmp(pathname, "/sys/devices/system/cpu/online") == 0 ||
            strcmp(pathname, "/sys/devices/system/cpu/present") == 0 ||
            strcmp(pathname, "/sys/devices/system/cpu/possible") == 0) {
            static const char online[] = "0\n";
            return make_det_memfd("tear_cpu_online", online, sizeof(online) - 1);
        }
    }
    if (g_udp_switch_port != 0 && strcmp(pathname, "/etc/resolv.conf") == 0) {
        char resolv[96];
        // If switch bound port 53 directly inside CLONE_NEWNET, point straight at 127.0.0.1 so c-ares source-port check matches 53!
        int rn = snprintf(resolv, sizeof(resolv), "nameserver 127.0.0.1\noptions timeout:1 attempts:1\n");
        return make_det_memfd("tear_resolv", resolv, (size_t)rn);
    }

    if (strncmp(pathname, "/proc/", 6) == 0 && pathname[6] >= '0' && pathname[6] <= '9') {
        const char *p = pathname + 6;
        const char *start = p;
        while (*p >= '0' && *p <= '9') p++;
        pid_t num = 0;
        if (parse_pid_digits(start, (size_t)(p - start), &num) &&
            num == current_vpid() && (*p == '\0' || *p == '/')) {
            char mapped[PATH_MAX];
            int mn = *p == '\0'
                ? snprintf(mapped, sizeof(mapped), "/proc/self/.")
                : snprintf(mapped, sizeof(mapped), "/proc/self%s", p);
            if (mn > 0 && (size_t)mn < sizeof(mapped)) {
                long fd = tear_raw_syscall6(SYS_openat, AT_FDCWD, (long)mapped, flags, mode, 0, 0);
                return (int)fd;
            }
        }
    }

    // Normal openat + write tracking: check prior existence for O_CREAT without O_EXCL so
    // plain O_RDWR ("r+") or O_CREAT on an existing file never mutates untouched timestamps.
    bool existed_before = false;
    if ((flags & O_CREAT) != 0 && (flags & O_EXCL) == 0) {
        struct stat pre_st;
        if (tear_raw_syscall6(SYS_newfstatat, dfd, (long)pathname, (long)&pre_st, AT_SYMLINK_NOFOLLOW, 0, 0) == 0) {
            existed_before = true;
        }
    }
    long fd = tear_raw_syscall6(SYS_openat, dfd, (long)pathname, flags, mode, 0, 0);
    if (fd >= 0) {
        vfd_clear((int)fd);
        int acc = flags & O_ACCMODE;
        bool is_shm_open = (g_shm_path_saved[0] != '\0' && strcmp(pathname, g_shm_path_saved) == 0);
        set_shmfd((int)fd, is_shm_open && acc != O_RDONLY);
        if (is_shm_open && acc != O_RDONLY) {
            if (__atomic_exchange_n(&g_shm_trial1_reset, 1, __ATOMIC_SEQ_CST) == 0) {
                __atomic_store_n(&g_shm->rng_counter, 0, __ATOMIC_SEQ_CST);
                reset_mono_trial_state();
            }
        }
        bool is_tmpfile =
#ifdef __O_TMPFILE
            ((flags & __O_TMPFILE) == __O_TMPFILE);
#elif defined(O_TMPFILE)
            ((flags & O_TMPFILE) == O_TMPFILE);
#else
            false;
#endif
        bool wr = !is_shm_open && (acc == O_WRONLY || acc == O_RDWR || (flags & (O_CREAT | O_TRUNC)) != 0 || is_tmpfile);
        bool newly_created = is_tmpfile || ((flags & O_CREAT) != 0 && ((flags & O_EXCL) != 0 || !existed_before));
        bool truncated = (flags & O_TRUNC) != 0;
        set_randfd((int)fd, false);
        set_writefd((int)fd, wr);
        set_dirtyfd((int)fd, false);
        if (wr && (newly_created || truncated)) {
            record_fd_write_ex((int)fd, newly_created);
        }
    }
    return (int)fd;
}

// ---------------- Virtual timerfd + Event-Loop Timers ----------------
typedef struct {
    bool      active;
    clockid_t clockid;
    uint64_t  due_ns;
    uint64_t  interval_ns;
} vtimerfd_t;

#define MAX_VTIMERFDS 256
static vtimerfd_t g_vtfd[MAX_VTIMERFDS];
static tear_spin_t g_vtfd_lk = 0;

static void publish_next_timer_realtime(uint64_t target_rt_ns) {
    if (target_rt_ns == 0 || target_rt_ns == UINT64_MAX) return;
    for (;;) {
        uint64_t cur = __atomic_load_n(&g_shm->next_timer_ns, __ATOMIC_SEQ_CST);
        if (cur != 0 && cur <= target_rt_ns) break;
        if (__atomic_compare_exchange_n(&g_shm->next_timer_ns, &cur, target_rt_ns, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) break;
    }
}

static uint64_t mono_to_realtime_ns(uint64_t mono_ns) {
    uint64_t mb = effective_mono_base_ns();
    if (mono_ns <= mb) return g_shm->epoch_ns;
    return g_shm->epoch_ns + (mono_ns - mb);
}

// ---------------- Linux Swift Concurrency Timer Hooks ----------------
typedef void (*swift_enqueue_global_fn)(void *job);
typedef void (*swift_enqueue_delay_orig_fn)(uint64_t delay_ns, void *job);
typedef void (*swift_enqueue_delay_hook_fn)(uint64_t delay_ns, void *job, swift_enqueue_delay_orig_fn orig);
typedef void (*swift_enqueue_deadline_orig_fn)(int64_t sec, int64_t nsec, int64_t tsec, int64_t tnsec, int clock, void *job);
typedef void (*swift_enqueue_deadline_hook_fn)(int64_t sec, int64_t nsec, int64_t tsec, int64_t tnsec, int clock, void *job, swift_enqueue_deadline_orig_fn orig);

static swift_enqueue_global_fn g_swift_enqueue_global = NULL;
static bool g_swift_hooks_installed = false;

#define MAX_SWIFT_VTIMERS 64
typedef struct {
    bool active;
    uint64_t due_rt_ns;
    void *job;
} swift_vtimer_t;
static swift_vtimer_t g_swift_vt[MAX_SWIFT_VTIMERS];
static tear_spin_t g_swift_vt_lk = 0;

static void enqueue_swift_vtimer(uint64_t due_rt_ns, void *job) {
    spin_lock(&g_swift_vt_lk);
    for (int i = 0; i < MAX_SWIFT_VTIMERS; i++) {
        if (!g_swift_vt[i].active) {
            g_swift_vt[i].active = true;
            g_swift_vt[i].due_rt_ns = due_rt_ns;
            g_swift_vt[i].job = job;
            break;
        }
    }
    spin_unlock(&g_swift_vt_lk);
    if (g_timer_mode == TIMER_EXTERNAL) {
        publish_next_timer_realtime(due_rt_ns);
    }
}

static uint64_t check_and_fire_swift_vtimers(void) {
    if (!g_swift_hooks_installed || !g_swift_enqueue_global) return UINT64_MAX;
    uint64_t now_rt = v_real();
    void *ready_jobs[MAX_SWIFT_VTIMERS];
    int n_ready = 0;
    uint64_t min_rem = UINT64_MAX;
    spin_lock(&g_swift_vt_lk);
    for (int i = 0; i < MAX_SWIFT_VTIMERS; i++) {
        if (!g_swift_vt[i].active) continue;
        if (now_rt >= g_swift_vt[i].due_rt_ns) {
            ready_jobs[n_ready++] = g_swift_vt[i].job;
            g_swift_vt[i].active = false;
        } else {
            uint64_t rem = g_swift_vt[i].due_rt_ns - now_rt;
            if (rem < min_rem) min_rem = rem;
        }
    }
    spin_unlock(&g_swift_vt_lk);
    for (int i = 0; i < n_ready; i++) {
        g_swift_enqueue_global(ready_jobs[i]);
        CNT(cnt_timers_fired);
    }
    return min_rem;
}

static void my_swift_enqueue_delay_hook(uint64_t delay_ns, void *job, swift_enqueue_delay_orig_fn orig) {
    if (g_timer_mode == TIMER_OFF || !g_swift_enqueue_global) {
        orig(delay_ns, job);
        return;
    }
    enqueue_swift_vtimer(v_real() + delay_ns, job);
}

static void my_swift_enqueue_deadline_hook(
    int64_t sec, int64_t nsec, int64_t tsec, int64_t tnsec, int clock, void *job,
    swift_enqueue_deadline_orig_fn orig) {
    if (g_timer_mode == TIMER_OFF || !g_swift_enqueue_global) {
        orig(sec, nsec, tsec, tnsec, clock, job);
        return;
    }
    uint64_t total_ns = (sec > 0 ? (uint64_t)sec * 1000000000ULL : 0ULL) + (nsec > 0 ? (uint64_t)nsec : 0ULL);
    uint64_t now_mono = v_mono();
    uint64_t due_rt = (total_ns >= now_mono) ? mono_to_realtime_ns(total_ns) : (v_real() + total_ns);
    enqueue_swift_vtimer(due_rt, job);
}

static void install_swift_concurrency_hooks(void) {
    g_swift_enqueue_global = (swift_enqueue_global_fn)dlsym(RTLD_DEFAULT, "swift_task_enqueueGlobal");
    swift_enqueue_delay_hook_fn *p_delay = (swift_enqueue_delay_hook_fn *)dlsym(RTLD_DEFAULT, "swift_task_enqueueGlobalWithDelay_hook");
    swift_enqueue_deadline_hook_fn *p_deadline = (swift_enqueue_deadline_hook_fn *)dlsym(RTLD_DEFAULT, "swift_task_enqueueGlobalWithDeadline_hook");
    if (g_swift_enqueue_global && (p_delay || p_deadline)) {
        if (p_delay) *p_delay = my_swift_enqueue_delay_hook;
        if (p_deadline) *p_deadline = my_swift_enqueue_deadline_hook;
        g_swift_hooks_installed = true;
    }
}

static void recompute_vtimerfd_next_ns(void) {
    if (g_timer_mode != TIMER_EXTERNAL) return;
    uint64_t best_rt = 0;
    uint64_t now_rt = v_real();
    spin_lock(&g_vtfd_lk);
    for (int fd = 0; fd < MAX_VTIMERFDS; fd++) {
        if (!g_vtfd[fd].active || g_vtfd[fd].due_ns == 0) continue;
        uint64_t rt = (g_vtfd[fd].clockid == CLOCK_REALTIME || g_vtfd[fd].clockid == CLOCK_REALTIME_COARSE)
            ? g_vtfd[fd].due_ns
            : mono_to_realtime_ns(g_vtfd[fd].due_ns);
        // When Swift Concurrency hooks are active, ignore libdispatch's 1000ms idle worker reaper timerfd
        if (g_swift_hooks_installed && rt > now_rt && (rt - now_rt) == 1000000000ULL) continue;
        if (rt > now_rt && (best_rt == 0 || rt < best_rt)) best_rt = rt;
    }
    spin_unlock(&g_vtfd_lk);
    if (g_swift_hooks_installed) {
        spin_lock(&g_swift_vt_lk);
        for (int i = 0; i < MAX_SWIFT_VTIMERS; i++) {
            if (!g_swift_vt[i].active) continue;
            if (g_swift_vt[i].due_rt_ns > now_rt && (best_rt == 0 || g_swift_vt[i].due_rt_ns < best_rt)) {
                best_rt = g_swift_vt[i].due_rt_ns;
            }
        }
        spin_unlock(&g_swift_vt_lk);
    }
    if (best_rt != 0) publish_next_timer_realtime(best_rt);
}

static long handle_timerfd_create(int clockid, int flags) {
    if (g_timer_mode == TIMER_OFF) {
        return tear_raw_syscall6(SYS_timerfd_create, clockid, flags, 0, 0, 0, 0);
    }
    int eflags = 0;
    if (flags & TFD_CLOEXEC)  eflags |= EFD_CLOEXEC;
    if (flags & TFD_NONBLOCK) eflags |= EFD_NONBLOCK;
    long fd = tear_raw_syscall6(SYS_eventfd2, 0, eflags, 0, 0, 0, 0);
    if (fd >= 0 && fd < MAX_VTIMERFDS) {
        spin_lock(&g_vtfd_lk);
        g_vtfd[fd].active = true;
        g_vtfd[fd].clockid = clockid;
        g_vtfd[fd].due_ns = 0;
        g_vtfd[fd].interval_ns = 0;
        spin_unlock(&g_vtfd_lk);
    }
    return fd;
}

static long handle_timerfd_settime(int fd, int flags, const struct itimerspec *new_val, struct itimerspec *old_val) {
    if (g_timer_mode == TIMER_OFF || fd < 0 || fd >= MAX_VTIMERFDS) {
        return tear_raw_syscall6(SYS_timerfd_settime, fd, flags, (long)new_val, (long)old_val, 0, 0);
    }
    spin_lock(&g_vtfd_lk);
    if (!g_vtfd[fd].active) {
        spin_unlock(&g_vtfd_lk);
        return tear_raw_syscall6(SYS_timerfd_settime, fd, flags, (long)new_val, (long)old_val, 0, 0);
    }
    if (!new_val) { spin_unlock(&g_vtfd_lk); return -EFAULT; }
    // The user accesses below (old_val store, new_val load) run under
    // g_vtfd_lk, so a fault there must not reach the whole handler guard in
    // sigsys_handler: it would longjmp past the unlock and leave every
    // later timerfd op spinning on the lock. This inner guard is the
    // innermost tls_fault_guard, so it lands here first, restores the
    // previous guard, releases the lock, and reports -EFAULT like the
    // clock and random fills (which hold no spinlock, so their own inner
    // guards need no unlock). No early return between _setjmp and the
    // restore at the end of this function.
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        spin_unlock(&g_vtfd_lk);
        return -EFAULT;
    }
    uint64_t now = v_clock_ns(g_vtfd[fd].clockid);
    if (old_val) {
        memset(old_val, 0, sizeof(*old_val));
        if (g_vtfd[fd].due_ns > now) {
            uint64_t rem = g_vtfd[fd].due_ns - now;
            old_val->it_value.tv_sec = (time_t)(rem / 1000000000ULL);
            old_val->it_value.tv_nsec = (long)(rem % 1000000000ULL);
        }
        old_val->it_interval.tv_sec = (time_t)(g_vtfd[fd].interval_ns / 1000000000ULL);
        old_val->it_interval.tv_nsec = (long)(g_vtfd[fd].interval_ns % 1000000000ULL);
    }
    // Drain stale unread eventfd count
    uint64_t drain;
    int fl = (int)tear_raw_syscall6(SYS_fcntl, fd, F_GETFL, 0, 0, 0, 0);
    if (!(fl & O_NONBLOCK)) tear_raw_syscall6(SYS_fcntl, fd, F_SETFL, fl | O_NONBLOCK, 0, 0, 0);
    tear_raw_syscall6(SYS_read, fd, (long)&drain, 8, 0, 0, 0);
    if (!(fl & O_NONBLOCK)) tear_raw_syscall6(SYS_fcntl, fd, F_SETFL, fl, 0, 0, 0);

    uint64_t val_ns = (uint64_t)new_val->it_value.tv_sec * 1000000000ULL + (uint64_t)new_val->it_value.tv_nsec;
    uint64_t int_ns = (uint64_t)new_val->it_interval.tv_sec * 1000000000ULL + (uint64_t)new_val->it_interval.tv_nsec;
    g_vtfd[fd].interval_ns = int_ns;
    if (val_ns == 0) {
        g_vtfd[fd].due_ns = 0;
    } else {
        g_vtfd[fd].due_ns = (flags & TFD_TIMER_ABSTIME) ? val_ns : (now + val_ns);
        if (g_vtfd[fd].due_ns <= now) {
            uint64_t one = 1;
            tear_raw_syscall6(SYS_write, fd, (long)&one, 8, 0, 0, 0);
            g_vtfd[fd].due_ns = int_ns ? (now + int_ns) : 0;
            CNT(cnt_timers_fired);
        }
    }
    spin_unlock(&g_vtfd_lk);
    tls_fault_guard = prev_guard;
    recompute_vtimerfd_next_ns();
    return 0;
}

static long handle_timerfd_gettime(int fd, struct itimerspec *curr_val) {
    if (g_timer_mode == TIMER_OFF || fd < 0 || fd >= MAX_VTIMERFDS) {
        return tear_raw_syscall6(SYS_timerfd_gettime, fd, (long)curr_val, 0, 0, 0, 0);
    }
    spin_lock(&g_vtfd_lk);
    if (!g_vtfd[fd].active) {
        spin_unlock(&g_vtfd_lk);
        return tear_raw_syscall6(SYS_timerfd_gettime, fd, (long)curr_val, 0, 0, 0, 0);
    }
    if (!curr_val) { spin_unlock(&g_vtfd_lk); return -EFAULT; }
    // Inner guard with unlock on fault, as in handle_timerfd_settime: the
    // curr_val store runs under g_vtfd_lk, and a bad pointer must return
    // -EFAULT with the lock released, not longjmp to the whole handler
    // guard past the unlock.
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        spin_unlock(&g_vtfd_lk);
        return -EFAULT;
    }
    memset(curr_val, 0, sizeof(*curr_val));
    uint64_t now = v_clock_ns(g_vtfd[fd].clockid);
    if (g_vtfd[fd].due_ns > now) {
        uint64_t rem = g_vtfd[fd].due_ns - now;
        curr_val->it_value.tv_sec = (time_t)(rem / 1000000000ULL);
        curr_val->it_value.tv_nsec = (long)(rem % 1000000000ULL);
    }
    curr_val->it_interval.tv_sec = (time_t)(g_vtfd[fd].interval_ns / 1000000000ULL);
    curr_val->it_interval.tv_nsec = (long)(g_vtfd[fd].interval_ns % 1000000000ULL);
    spin_unlock(&g_vtfd_lk);
    tls_fault_guard = prev_guard;
    return 0;
}

// Fires any due vtimerfds at current T and returns min remaining delta_ns (UINT64_MAX if none armed)
static uint64_t check_and_fire_vtimerfds(void) {
    if (g_timer_mode == TIMER_OFF) return UINT64_MAX;
    uint64_t min_delta = UINT64_MAX;
    spin_lock(&g_vtfd_lk);
    for (int fd = 0; fd < MAX_VTIMERFDS; fd++) {
        if (!g_vtfd[fd].active || g_vtfd[fd].due_ns == 0) continue;
        uint64_t now = v_clock_ns(g_vtfd[fd].clockid);
        if (g_vtfd[fd].due_ns <= now) {
            uint64_t int_ns = g_vtfd[fd].interval_ns;
            uint64_t count = 1 + (int_ns ? (now - g_vtfd[fd].due_ns) / int_ns : 0);
            tear_raw_syscall6(SYS_write, fd, (long)&count, 8, 0, 0, 0);
            g_vtfd[fd].due_ns = int_ns ? (g_vtfd[fd].due_ns + count * int_ns) : 0;
            CNT(cnt_timers_fired);
            if (g_vtfd[fd].due_ns > now && (g_vtfd[fd].due_ns - now) < min_delta) {
                min_delta = g_vtfd[fd].due_ns - now;
            }
        } else {
            uint64_t d = g_vtfd[fd].due_ns - now;
            if (d < min_delta) min_delta = d;
        }
    }
    spin_unlock(&g_vtfd_lk);
    return min_delta;
}

static long handle_nanosleep_common(clockid_t clk, int flags, const struct timespec *req, struct timespec *rem) {
    if (!req) return -EFAULT;
    if (g_strict_sleep) return -EPERM;
    uint64_t req_ns = (uint64_t)req->tv_sec * 1000000000ULL + (uint64_t)req->tv_nsec;
    uint64_t start_ns = v_clock_ns(clk);
    uint64_t target_ns = (flags & TIMER_ABSTIME) ? req_ns : (start_ns + req_ns);
    if (rem) { rem->tv_sec = 0; rem->tv_nsec = 0; }
    if (target_ns <= start_ns) return 0;

    if (g_timer_mode == TIMER_OFF) {
        if (flags & TIMER_ABSTIME) {
            uint64_t delta_ns = target_ns - start_ns;
            struct timespec rel_req = {
                (time_t)(delta_ns / 1000000000ULL),
                (long)(delta_ns % 1000000000ULL)
            };
            return tear_raw_syscall6(SYS_clock_nanosleep, clk, flags & ~TIMER_ABSTIME, (long)&rel_req, (long)rem, 0, 0);
        }
        return tear_raw_syscall6(SYS_clock_nanosleep, clk, flags, (long)req, (long)rem, 0, 0);
    }
    if (g_timer_mode == TIMER_IDLE) {
        tear_det_advance_ns(target_ns - start_ns);
        check_and_fire_vtimerfds();
        CNT(cnt_timers_fired);
        return 0;
    }
    // TIMER_EXTERNAL: publish next_timer_ns and wait on timer_wake_seq until external controller advances T >= target_ns
    uint64_t target_rt = (clk == CLOCK_REALTIME || clk == CLOCK_REALTIME_COARSE) ? target_ns : mono_to_realtime_ns(target_ns);
    publish_next_timer_realtime(target_rt);
    while (v_clock_ns(clk) < target_ns) {
        uint32_t seq = __atomic_load_n(&g_shm->timer_wake_seq, __ATOMIC_SEQ_CST);
        if (v_clock_ns(clk) >= target_ns) break;
        struct timespec ts = { 0, 1000000 }; // 1ms poll fallback in case shm updated via raw file write
        tear_raw_syscall6(SYS_futex, (long)&g_shm->timer_wake_seq, FUTEX_WAIT, seq, (long)&ts, 0, 0);
    }
    {
        uint64_t exp_rt = target_rt;
        __atomic_compare_exchange_n(&g_shm->next_timer_ns, &exp_rt, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED);
    }
    check_and_fire_vtimerfds();
    check_and_fire_swift_vtimers();
    recompute_vtimerfd_next_ns();
    CNT(cnt_timers_fired);
    return 0;
}

// ---------------- Turn-Synchronous "Bun Pool" Cooperative Gate ----------------
static volatile int      g_bun_pool_seen = 0;
static volatile int      g_park_forever = 0;
static volatile int      g_main_in_epoll = 0;
static volatile int      g_pool0_ready = 0;
static volatile uint32_t g_pool0_park_epoch = 0;
static volatile int      g_turn_submitted_pool_work = 0;
static volatile uint64_t g_bun_pool_uaddr = 0;
static volatile int      g_unsettled_threads = 0;
static __thread int      tls_is_pool0 = 0;
static __thread int      tls_settled = 0;

static void mark_thread_settled(void) {
    if (!tls_settled) {
        tls_settled = 1;
        __atomic_sub_fetch(&g_unsettled_threads, 1, __ATOMIC_SEQ_CST);
        tear_raw_syscall6(SYS_futex, (long)&g_unsettled_threads, FUTEX_WAKE_PRIVATE, INT32_MAX, 0, 0, 0);
    }
}

static void drain_bun_pool_at_epoll(pid_t tid) {
    if (!g_bun_pool_gate || tid != g_main_tid) return;
    if (__atomic_load_n(&g_unsettled_threads, __ATOMIC_SEQ_CST) > 0) {
        for (int tries = 0; tries < 20; tries++) {
            int uns = __atomic_load_n(&g_unsettled_threads, __ATOMIC_SEQ_CST);
            if (uns <= 0) break;
            struct timespec ts = { 0, 100000 }; // max 2ms total for brand-new thread to hit PR_SET_NAME
            tear_raw_syscall6(SYS_futex, (long)&g_unsettled_threads, FUTEX_WAIT_PRIVATE, uns, (long)&ts, 0, 0);
        }
        // Any thread that didn't name itself "Bun Pool*" within 2ms is a non-pool thread (e.g. mi-scavenger)
        __atomic_store_n(&g_unsettled_threads, 0, __ATOMIC_SEQ_CST);
    }
    if (__atomic_load_n(&g_pool0_ready, __ATOMIC_SEQ_CST) &&
        __atomic_exchange_n(&g_turn_submitted_pool_work, 0, __ATOMIC_SEQ_CST)) {
        CNT(cnt_pool_gates);
        uint32_t start_epoch = __atomic_load_n(&g_pool0_park_epoch, __ATOMIC_SEQ_CST);
        __atomic_store_n(&g_main_in_epoll, 1, __ATOMIC_SEQ_CST);
        tear_raw_syscall6(SYS_futex, (long)&g_main_in_epoll, FUTEX_WAKE_PRIVATE, INT32_MAX, 0, 0, 0);
        uint64_t pool_ua = __atomic_load_n(&g_bun_pool_uaddr, __ATOMIC_SEQ_CST);
        if (pool_ua != 0) {
            tear_raw_syscall6(SYS_futex, (long)pool_ua, FUTEX_WAKE_PRIVATE, INT32_MAX, 0, 0, 0);
            tear_raw_syscall6(SYS_futex, (long)pool_ua, FUTEX_WAKE, INT32_MAX, 0, 0, 0);
        }
        while (__atomic_load_n(&g_pool0_park_epoch, __ATOMIC_SEQ_CST) == start_epoch) {
            struct timespec ts = { 0, 2000000 };
            tear_raw_syscall6(SYS_futex, (long)&g_pool0_park_epoch, FUTEX_WAIT_PRIVATE, start_epoch, (long)&ts, 0, 0);
            pool_ua = __atomic_load_n(&g_bun_pool_uaddr, __ATOMIC_SEQ_CST);
            if (pool_ua != 0) {
                tear_raw_syscall6(SYS_futex, (long)pool_ua, FUTEX_WAKE_PRIVATE, INT32_MAX, 0, 0, 0);
            }
        }
        __atomic_store_n(&g_main_in_epoll, 0, __ATOMIC_SEQ_CST);
    }
}

// Unified virtual epoll handler (epoll_wait / epoll_pwait / epoll_pwait2)
static long handle_epoll_unified(pid_t tid, int epfd, struct epoll_event *events, int maxevents,
                                 bool infinite_timeout, uint64_t timeout_ns, const sigset_t *sigmask, size_t sigsetsize) {
    uint64_t safe_mask = 0;
    if (!sigmask) {
        sigsetsize = 0;
    } else {
        if (sigsetsize == 0) sigsetsize = 8;
        if (sigsetsize == 8) {
            memcpy(&safe_mask, sigmask, 8);
            safe_mask &= ~(1ULL << (SIGSYS - 1));
            if (segv_owned()) safe_mask &= ~(1ULL << (SIGSEGV - 1));
            sigmask = (const sigset_t *)&safe_mask;
        }
    }
    if (tid == g_main_tid) {
        tls_mono_spin_reads = 0;
    }
    drain_bun_pool_at_epoll(tid);
    uint64_t min_vtfd = check_and_fire_vtimerfds();

    if (g_timer_mode == TIMER_OFF) {
        if (g_bun_pool_gate && tid == g_main_tid) {
            __atomic_store_n(&g_main_in_epoll, 1, __ATOMIC_SEQ_CST);
            tear_raw_syscall6(SYS_futex, (long)&g_main_in_epoll, FUTEX_WAKE_PRIVATE, INT32_MAX, 0, 0, 0);
        }
#ifdef SYS_epoll_pwait2
        struct timespec ts = { (time_t)(timeout_ns / 1000000000ULL), (long)(timeout_ns % 1000000000ULL) };
        long r = tear_raw_syscall6(SYS_epoll_pwait2, epfd, (long)events, maxevents,
                                   infinite_timeout ? 0 : (long)&ts, (long)sigmask, (long)sigsetsize);
#else
        int tms = infinite_timeout ? -1 : (int)((timeout_ns + 999999ULL) / 1000000ULL);
        long r = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, tms, (long)sigmask, (long)sigsetsize);
#endif
        if (g_bun_pool_gate && tid == g_main_tid) {
            __atomic_store_n(&g_main_in_epoll, 0, __ATOMIC_SEQ_CST);
        }
        return r;
    }

    // 1. Non-blocking check for already-ready I/O or vtimerfd events
    long rc = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, 0, (long)sigmask, (long)sigsetsize);
    if (rc > 0) __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    if (rc != 0 || (!infinite_timeout && timeout_ns == 0)) return rc;

    // 2. Background helper threads (e.g. Node's V8 platform epfd) with infinite timeout and no armed vtimerfd:
    // let them sleep natively in kernel without interfering!
    if (tid != g_main_tid && infinite_timeout && min_vtfd == UINT64_MAX) {
        return tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, -1, (long)sigmask, (long)sigsetsize);
    }
    if (infinite_timeout && min_vtfd == UINT64_MAX) {
        if (g_bun_pool_gate && tid == g_main_tid) {
            __atomic_store_n(&g_main_in_epoll, 1, __ATOMIC_SEQ_CST);
            tear_raw_syscall6(SYS_futex, (long)&g_main_in_epoll, FUTEX_WAKE_PRIVATE, INT32_MAX, 0, 0, 0);
        }
        long r = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, -1, (long)sigmask, (long)sigsetsize);
        if (g_bun_pool_gate && tid == g_main_tid) {
            __atomic_store_n(&g_main_in_epoll, 0, __ATOMIC_SEQ_CST);
        }
        return r;
    }

    uint64_t eff_delta = infinite_timeout ? min_vtfd : (min_vtfd < timeout_ns ? min_vtfd : timeout_ns);

    if (g_timer_mode == TIMER_IDLE) {
        if (g_idle_grace_ns > 0 && __atomic_load_n(&g_io_dirty, __ATOMIC_RELAXED)) {
#ifdef SYS_epoll_pwait2
            struct timespec gts = { (time_t)(g_idle_grace_ns / 1000000000ULL), (long)(g_idle_grace_ns % 1000000000ULL) };
            rc = tear_raw_syscall6(SYS_epoll_pwait2, epfd, (long)events, maxevents, (long)&gts, (long)sigmask, (long)sigsetsize);
#else
            int gms = (int)((g_idle_grace_ns + 999999ULL) / 1000000ULL);
            rc = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, gms, (long)sigmask, (long)sigsetsize);
#endif
            if (rc > 0) __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
            if (rc != 0) return rc;
            drain_bun_pool_at_epoll(tid);
            rc = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, 0, (long)sigmask, (long)sigsetsize);
            if (rc > 0) __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
            if (rc != 0) return rc;
            __atomic_store_n(&g_io_dirty, 0, __ATOMIC_RELAXED);
        }
        tear_det_advance_ns(eff_delta);
        check_and_fire_vtimerfds();
        CNT(cnt_timers_fired);
        rc = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, 0, (long)sigmask, (long)sigsetsize);
        if (rc > 0) __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
        return rc;
    }

    // TIMER_EXTERNAL: publish next_timer_ns and poll real I/O in 1ms slices while waiting for external controller to advance v_mono()
    uint64_t start_mono = v_mono();
    uint64_t target_rt = v_real() + eff_delta;
    publish_next_timer_realtime(target_rt);
    for (;;) {
        rc = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, 1, (long)sigmask, (long)sigsetsize);
        if (rc != 0) return rc;
        check_and_fire_vtimerfds();
        check_and_fire_swift_vtimers();
        rc = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, 0, (long)sigmask, (long)sigsetsize);
        if (rc != 0) return rc;
        if (min_vtfd != UINT64_MAX && (v_mono() - start_mono) >= min_vtfd) {
            uint64_t exp_rt = target_rt;
            __atomic_compare_exchange_n(&g_shm->next_timer_ns, &exp_rt, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED);
            check_and_fire_vtimerfds();
            check_and_fire_swift_vtimers();
            recompute_vtimerfd_next_ns();
            rc = tear_raw_syscall6(SYS_epoll_pwait, epfd, (long)events, maxevents, 0, (long)sigmask, (long)sigsetsize);
            if (rc != 0) return rc;
        }
        if (!infinite_timeout && (v_mono() - start_mono) >= timeout_ns) {
            uint64_t exp_rt = target_rt;
            __atomic_compare_exchange_n(&g_shm->next_timer_ns, &exp_rt, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED);
            recompute_vtimerfd_next_ns();
            CNT(cnt_timers_fired);
            return 0;
        }
    }
}

static long handle_ppoll_unified(struct pollfd *fds, nfds_t nfds, bool infinite_timeout, uint64_t timeout_ns,
                                 const sigset_t *sigmask, size_t sigsetsize) {
    uint64_t safe_mask = 0;
    if (!sigmask) {
        sigsetsize = 0;
    } else if (sigsetsize == 8) {
        memcpy(&safe_mask, sigmask, 8);
        safe_mask &= ~(1ULL << (SIGSYS - 1));
        if (segv_owned()) safe_mask &= ~(1ULL << (SIGSEGV - 1));
        sigmask = (const sigset_t *)&safe_mask;
    }
    check_and_fire_vtimerfds();
    if (g_timer_mode == TIMER_OFF) {
        struct timespec ts = { (time_t)(timeout_ns / 1000000000ULL), (long)(timeout_ns % 1000000000ULL) };
        return tear_raw_syscall6(SYS_ppoll, (long)fds, (long)nfds, infinite_timeout ? 0 : (long)&ts, (long)sigmask, (long)sigsetsize, 0);
    }
    struct timespec zero = {0, 0};
    long rc = tear_raw_syscall6(SYS_ppoll, (long)fds, (long)nfds, (long)&zero, (long)sigmask, (long)sigsetsize, 0);
    if (rc != 0 || (!infinite_timeout && timeout_ns == 0)) return rc;
    if (infinite_timeout) {
        bool has_vtfd = false;
        uint64_t min_delta = UINT64_MAX;
        if (fds && nfds > 0) {
            // Read each user pollfd outside g_vtfd_lk (see the timerfd
            // handlers): a bad fds pointer faults with no spinlock held, so
            // the handler fault guard cannot strand the lock.
            for (nfds_t i = 0; i < nfds; i++) {
                int pfd = fds[i].fd;
                if (pfd < 0 || pfd >= MAX_VTIMERFDS) continue;
                spin_lock(&g_vtfd_lk);
                if (g_vtfd[pfd].active) {
                    has_vtfd = true;
                    if (g_vtfd[pfd].due_ns > 0) {
                        uint64_t now = v_clock_ns(g_vtfd[pfd].clockid);
                        uint64_t d = g_vtfd[pfd].due_ns > now ? (g_vtfd[pfd].due_ns - now) : 0;
                        if (d < min_delta) min_delta = d;
                    }
                }
                spin_unlock(&g_vtfd_lk);
            }
        }
        if (!has_vtfd) {
            return tear_raw_syscall6(SYS_ppoll, (long)fds, (long)nfds, 0, (long)sigmask, (long)sigsetsize, 0);
        }
        if (g_timer_mode == TIMER_IDLE && min_delta != UINT64_MAX) {
            if (min_delta > 0) tear_det_advance_ns(min_delta);
            check_and_fire_vtimerfds();
            return tear_raw_syscall6(SYS_ppoll, (long)fds, (long)nfds, (long)&zero, (long)sigmask, (long)sigsetsize, 0);
        }
        for (;;) {
            check_and_fire_vtimerfds();
            recompute_vtimerfd_next_ns();
            check_and_fire_swift_vtimers();
            struct timespec ms1 = {0, 1000000};
            rc = tear_raw_syscall6(SYS_ppoll, (long)fds, (long)nfds, (long)&ms1, (long)sigmask, (long)sigsetsize, 0);
            if (rc != 0) return rc;
        }
    }
    if (g_timer_mode == TIMER_IDLE) {
        if (g_idle_grace_ns > 0) {
            struct timespec gts = { (time_t)(g_idle_grace_ns / 1000000000ULL), (long)(g_idle_grace_ns % 1000000000ULL) };
            rc = tear_raw_syscall6(SYS_ppoll, (long)fds, (long)nfds, (long)&gts, (long)sigmask, (long)sigsetsize, 0);
            if (rc != 0) return rc;
        }
        tear_det_advance_ns(timeout_ns);
        check_and_fire_vtimerfds();
        CNT(cnt_timers_fired);
        return tear_raw_syscall6(SYS_ppoll, (long)fds, (long)nfds, (long)&zero, (long)sigmask, (long)sigsetsize, 0);
    }
    uint64_t start_mono = v_mono();
    uint64_t target_rt = v_real() + timeout_ns;
    publish_next_timer_realtime(target_rt);
    for (;;) {
        struct timespec ms1 = {0, 1000000};
        rc = tear_raw_syscall6(SYS_ppoll, (long)fds, (long)nfds, (long)&ms1, (long)sigmask, (long)sigsetsize, 0);
        if (rc != 0) return rc;
        check_and_fire_vtimerfds();
        check_and_fire_swift_vtimers();
        if ((v_mono() - start_mono) >= timeout_ns) {
            uint64_t exp_rt = target_rt;
            __atomic_compare_exchange_n(&g_shm->next_timer_ns, &exp_rt, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED);
            recompute_vtimerfd_next_ns();
            CNT(cnt_timers_fired);
            return 0;
        }
    }
}

// ---------------- Networking Switch & Leak Prevention ----------------
// *.tear.test -> deterministic 198.18.x.y sentinel IP (RFC 2544 benchmark block)
static bool is_tear_host(const char *h) {
    if (!h) return false;
    size_t n = strlen(h), s = strlen(".tear.test");
    return n > s && strcasecmp(h + n - s, ".tear.test") == 0;
}

static uint32_t sentinel_ipv4_hostorder(const char *h) {
    uint32_t x = 2166136261u;
    for (const char *p = h; *p; p++) x = (x ^ (uint8_t)(*p | 0x20)) * 16777619u;
    return (198u << 24) | (18u << 16) | (((x >> 8) & 0xffu) << 8) | ((x & 0xfeu) | 1u);
}

static bool is_loopback_addr(const struct sockaddr *sa) {
    if (sa->sa_family == AF_INET) {
        uint32_t ip = ntohl(((const struct sockaddr_in *)sa)->sin_addr.s_addr);
        return (ip >> 24) == 127;
    }
    if (sa->sa_family == AF_INET6) {
        const struct in6_addr *a = &((const struct sockaddr_in6 *)sa)->sin6_addr;
        return IN6_IS_ADDR_LOOPBACK(a) || (IN6_IS_ADDR_V4MAPPED(a) && a->s6_addr[12] == 127);
    }
    return true; // AF_UNIX, AF_NETLINK, etc.
}

static inline int effective_net_strict(void) {
    int floor = g_net_strict;
    if (g_shm) {
        uint32_t dyn = __atomic_load_n(&g_shm->net_strict, __ATOMIC_ACQUIRE);
        if (dyn != TEAR_NET_STRICT_UNSET) {
            int d = (dyn >= TEAR_NET_STRICT_ALL) ? TEAR_NET_STRICT_ALL : TEAR_NET_STRICT_EXTERNAL;
            return d > floor ? d : floor;
        }
    }
    return floor;
}

static inline bool is_allowed_loopback_port(uint16_t port) {
    if (port == 0) return false;
    if ((g_switch_port != 0 && port == g_switch_port) ||
        (g_udp_switch_port != 0 && port == g_udp_switch_port) ||
        (g_link_port != 0 && port == g_link_port)) {
        return true;
    }
    for (int i = 0; i < g_allow_loopback_ports_len; i++) {
        if (g_allow_loopback_ports[i] == port) return true;
    }
    if (g_shm) {
        uint32_t n = __atomic_load_n(&g_shm->allow_loopback_ports_len, __ATOMIC_ACQUIRE);
        if (n > TEAR_SHM_ALLOW_PORTS_LEN) n = TEAR_SHM_ALLOW_PORTS_LEN;
        for (uint32_t i = 0; i < n; i++) {
            if (__atomic_load_n(&g_shm->allow_loopback_ports[i], __ATOMIC_RELAXED) == port) {
                return true;
            }
        }
    }
    return false;
}

// Returns: 0 = pass through, 1 = rewritten into *out, -1 = block (ENETUNREACH), -2 = block (EACCES)
static int route_sockaddr(int sockfd, bool is_udp_hint, const struct sockaddr *sa, socklen_t len,
                          struct sockaddr_storage *out, socklen_t *outlen) {
    if (!sa) return 0;
    int net_strict = effective_net_strict();
    if (sa->sa_family == AF_UNIX) {
        if (net_strict >= 2) {
            const size_t sun_off = offsetof(struct sockaddr_un, sun_path);
            if ((size_t)len > sun_off) {
                const struct sockaddr_un *sun = (const struct sockaddr_un *)sa;
                size_t path_max = (size_t)len - sun_off;
                if (path_max > sizeof(sun->sun_path)) path_max = sizeof(sun->sun_path);
                if (path_max > 0) {
                    if (sun->sun_path[0] == '\0') {
                        CNT(cnt_net_blocked);
                        return -2;
                    }
                    char raw_path[sizeof(sun->sun_path) + 1];
                    size_t plen = strnlen(sun->sun_path, path_max);
                    memcpy(raw_path, sun->sun_path, plen);
                    raw_path[plen] = '\0';
                    char canon[PATH_MAX];
                    bool resolved = false;
                    if (raw_path[0] == '/') {
                        resolved = resolve_path_symlinks(NULL, 0, raw_path, true, canon, sizeof(canon));
                    } else {
                        char cwd[PATH_MAX];
                        long cr = tear_raw_syscall6(SYS_getcwd, (long)cwd, (long)sizeof(cwd), 0, 0, 0, 0);
                        size_t cwd_len = (cr > 1) ? ((size_t)cr - 1) : 0;
                        resolved = resolve_path_symlinks(cwd_len > 0 ? cwd : NULL, cwd_len, raw_path, true, canon, sizeof(canon));
                    }
                    bool allowed = resolved &&
                                   (is_under_dir(canon, g_data_dir, g_data_dir_len) ||
                                    is_under_dir(canon, g_shared_dir, g_shared_dir_len));
                    if (!allowed) {
                        CNT(cnt_net_blocked);
                        return -2;
                    }
                }
            }
        }
        return 0;
    }
    if (sa->sa_family != AF_INET && sa->sa_family != AF_INET6) {
        if (net_strict >= 1 && sa->sa_family != AF_UNSPEC && sa->sa_family != AF_NETLINK) {
            CNT(cnt_net_blocked);
            return -2;
        }
        return 0;
    }
    if (sa->sa_family == AF_INET && len >= (socklen_t)sizeof(struct sockaddr_in)) {
        const struct sockaddr_in *sin = (const struct sockaddr_in *)sa;
        uint32_t ip = ntohl(sin->sin_addr.s_addr);
        uint16_t port = ntohs(sin->sin_port);
        // Check if socket type is SOCK_DGRAM (for connect() on UDP sockets or DNS port 53!)
        int sock_type = 0;
        socklen_t st_len = sizeof(sock_type);
        if (!is_udp_hint && sockfd >= 0) {
            tear_raw_syscall6(SYS_getsockopt, sockfd, SOL_SOCKET, SO_TYPE, (long)&sock_type, (long)&st_len, 0);
            if (sock_type == SOCK_DGRAM) is_udp_hint = true;
        }
        if ((ip & 0xfffe0000u) == 0xc6120000u || ip == 0x7f00002au) { // 198.18.0.0/15 or 127.0.0.42
            uint16_t target_port = is_udp_hint ? (g_udp_switch_port ? g_udp_switch_port : g_switch_port) : g_switch_port;
            if (!target_port) { CNT(cnt_net_blocked); return -1; }
            struct sockaddr_in r = *sin;
            r.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
            r.sin_port = htons(target_port);
            memcpy(out, &r, sizeof(r));
            *outlen = sizeof(r);
            CNT(cnt_net_redirect);
            return 1;
        }
        // Redirect UDP port 53 queries to local DNS switch if configured and destined to loopback/198.18
        if (is_udp_hint && port == 53 && g_udp_switch_port != 0 && (ip >> 24) == 127) {
            struct sockaddr_in r = *sin;
            r.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
            r.sin_port = htons(g_udp_switch_port);
            memcpy(out, &r, sizeof(r));
            *outlen = sizeof(r);
            CNT(cnt_dns);
            return 1;
        }
    } else if (sa->sa_family == AF_INET6 && len >= (socklen_t)sizeof(struct sockaddr_in6)) {
        const struct sockaddr_in6 *sin6 = (const struct sockaddr_in6 *)sa;
        if (IN6_IS_ADDR_V4MAPPED(&sin6->sin6_addr)) {
            const uint8_t *a = sin6->sin6_addr.s6_addr;
            uint32_t ip = ((uint32_t)a[12] << 24) | ((uint32_t)a[13] << 16) | ((uint32_t)a[14] << 8) | a[15];
            if ((ip & 0xfffe0000u) == 0xc6120000u || ip == 0x7f00002au) {
                int sock_type = 0;
                socklen_t st_len = sizeof(sock_type);
                if (!is_udp_hint && sockfd >= 0) {
                    tear_raw_syscall6(SYS_getsockopt, sockfd, SOL_SOCKET, SO_TYPE, (long)&sock_type, (long)&st_len, 0);
                    if (sock_type == SOCK_DGRAM) is_udp_hint = true;
                }
                uint16_t target_port = is_udp_hint ? (g_udp_switch_port ? g_udp_switch_port : g_switch_port) : g_switch_port;
                if (!target_port) { CNT(cnt_net_blocked); return -1; }
                struct sockaddr_in6 r = *sin6;
                r.sin6_addr.s6_addr[12] = 127;
                r.sin6_addr.s6_addr[13] = 0;
                r.sin6_addr.s6_addr[14] = 0;
                r.sin6_addr.s6_addr[15] = 1;
                r.sin6_port = htons(target_port);
                memcpy(out, &r, sizeof(r));
                *outlen = sizeof(r);
                CNT(cnt_net_redirect);
                return 1;
            }
        }
    }
    if (net_strict >= 1) {
        if (!is_loopback_addr(sa)) {
            CNT(cnt_net_blocked);
            return -1;
        }
        if (net_strict >= 2) {
            uint16_t port = 0;
            if (sa->sa_family == AF_INET && len >= (socklen_t)sizeof(struct sockaddr_in)) {
                port = ntohs(((const struct sockaddr_in *)sa)->sin_port);
            } else if (sa->sa_family == AF_INET6 && len >= (socklen_t)sizeof(struct sockaddr_in6)) {
                port = ntohs(((const struct sockaddr_in6 *)sa)->sin6_port);
            }
            if (!is_allowed_loopback_port(port)) {
                CNT(cnt_net_blocked);
                return -1;
            }
        }
    }
    return 0;
}

// Bounded async-signal-safe walk to detect any nested AF_UNIX socket inode inside a directory
// being renamed from outside into dataDir/sharedDir under net_strict >= 2 (R4-12).
static bool dir_contains_unix_socket_bounded(int parent_fd, const char *name, int depth, int *budget) {
    if (depth > 8 || *budget <= 0) return true; // fail closed on deep/huge outside dir renames
    long dfd = tear_raw_syscall6(SYS_openat, parent_fd, (long)name, O_RDONLY | O_DIRECTORY | O_NOFOLLOW | O_CLOEXEC, 0, 0, 0);
    if (dfd < 0) return false;
    uint8_t buf[2048];
    bool found = false;
    for (;;) {
        long n = tear_raw_syscall6(SYS_getdents64, dfd, (long)buf, (long)sizeof(buf), 0, 0, 0);
        if (n <= 0) break;
        long off = 0;
        while (off < n) {
            struct tear_dirent64 *d = (struct tear_dirent64 *)(buf + off);
            if (d->d_reclen == 0) break;
            off += d->d_reclen;
            if (strcmp(d->d_name, ".") == 0 || strcmp(d->d_name, "..") == 0) continue;
            if (--(*budget) <= 0) { found = true; break; }
            if (d->d_type == DT_SOCK) { found = true; break; }
            if (d->d_type == DT_DIR) {
                if (dir_contains_unix_socket_bounded((int)dfd, d->d_name, depth + 1, budget)) {
                    found = true;
                    break;
                }
            } else if (d->d_type == DT_UNKNOWN) {
                struct stat st;
                if (tear_raw_syscall6(SYS_newfstatat, dfd, (long)d->d_name, (long)&st, AT_SYMLINK_NOFOLLOW, 0, 0) == 0) {
                    if (S_ISSOCK(st.st_mode)) { found = true; break; }
                    if (S_ISDIR(st.st_mode) && dir_contains_unix_socket_bounded((int)dfd, d->d_name, depth + 1, budget)) {
                        found = true;
                        break;
                    }
                }
            }
        }
        if (found) break;
    }
    tear_raw_syscall6(SYS_close, dfd, 0, 0, 0, 0, 0);
    return found;
}

// Block rename()/link() of an outside AF_UNIX socket inode (or dir containing one) into dataDir/sharedDir under net_strict >= 2 (R4-12)
static bool is_blocked_unix_socket_transfer(int olddirfd, const char *oldpath, int newdirfd, const char *newpath, int link_flags, bool allow_dir_check) {
    if (effective_net_strict() < 2 || !oldpath || !newpath) return false;
    int old_stat_flags = (link_flags & AT_SYMLINK_FOLLOW) ? 0 : AT_SYMLINK_NOFOLLOW;
    char old_canon[PATH_MAX], new_canon[PATH_MAX];
    if (!resolve_stat_path(olddirfd, oldpath, old_stat_flags, old_canon, sizeof(old_canon))) return false;
    if (!resolve_stat_path(newdirfd, newpath, AT_SYMLINK_NOFOLLOW, new_canon, sizeof(new_canon))) return false;
    bool new_inside = is_under_dir(new_canon, g_data_dir, g_data_dir_len) ||
                      is_under_dir(new_canon, g_shared_dir, g_shared_dir_len);
    bool old_inside = is_under_dir(old_canon, g_data_dir, g_data_dir_len) ||
                      is_under_dir(old_canon, g_shared_dir, g_shared_dir_len);
    if (!new_inside || old_inside) return false;
    struct stat st;
    if (tear_raw_syscall6(SYS_newfstatat, olddirfd, (long)oldpath, (long)&st, old_stat_flags, 0, 0) == 0) {
        if (S_ISSOCK(st.st_mode)) {
            CNT(cnt_net_blocked);
            return true;
        }
        if (allow_dir_check && S_ISDIR(st.st_mode)) {
            int budget = 512;
            if (dir_contains_unix_socket_bounded(olddirfd, oldpath, 0, &budget)) {
                CNT(cnt_net_blocked);
                return true;
            }
        }
    }
    return false;
}

static bool is_blocked_unix_socket_rename(int olddirfd, const char *oldpath, int newdirfd, const char *newpath) {
    return is_blocked_unix_socket_transfer(olddirfd, oldpath, newdirfd, newpath, 0, true);
}

static bool is_blocked_unix_socket_link(int olddirfd, const char *oldpath, int newdirfd, const char *newpath, int flags) {
    return is_blocked_unix_socket_transfer(olddirfd, oldpath, newdirfd, newpath, flags, false);
}

// TOCTOU-free AF_UNIX target pinning under net_strict >= 2 (R4-13): pin the target socket inode via O_PATH|O_NOFOLLOW
// and route connect/sendto/sendmsg through /proc/self/fd/<sfd> so a concurrent symlink swap cannot escape dataDir/sharedDir.
static long pin_af_unix_strict(const struct sockaddr *sa, socklen_t len,
                               long *out_sfd, struct sockaddr_un *out_un, socklen_t *out_len) {
    if (!sa || sa->sa_family != AF_UNIX || effective_net_strict() < 2 ||
        (size_t)len <= offsetof(struct sockaddr_un, sun_path)) {
        return 0;
    }
    const struct sockaddr_un *sun = (const struct sockaddr_un *)sa;
    size_t path_max = (size_t)len - offsetof(struct sockaddr_un, sun_path);
    if (path_max > sizeof(sun->sun_path)) path_max = sizeof(sun->sun_path);
    if (path_max == 0 || sun->sun_path[0] == '\0') return 0;

    char raw_path[sizeof(sun->sun_path) + 1];
    size_t plen = strnlen(sun->sun_path, path_max);
    memcpy(raw_path, sun->sun_path, plen);
    raw_path[plen] = '\0';
    char canon[PATH_MAX];
    bool ok = false;
    if (raw_path[0] == '/') {
        ok = resolve_path_symlinks(NULL, 0, raw_path, true, canon, sizeof(canon));
    } else {
        char cwd[PATH_MAX];
        long cr = tear_raw_syscall6(SYS_getcwd, (long)cwd, (long)sizeof(cwd), 0, 0, 0, 0);
        size_t cwd_len = (cr > 1) ? ((size_t)cr - 1) : 0;
        ok = resolve_path_symlinks(cwd_len > 0 ? cwd : NULL, cwd_len, raw_path, true, canon, sizeof(canon));
    }
    if (!ok || (!is_under_dir(canon, g_data_dir, g_data_dir_len) &&
                !is_under_dir(canon, g_shared_dir, g_shared_dir_len))) {
        CNT(cnt_net_blocked);
        return -EACCES;
    }
    long sfd = tear_raw_syscall6(SYS_openat, AT_FDCWD, (long)canon, O_PATH | O_NOFOLLOW | O_CLOEXEC, 0, 0, 0);
    if (sfd < 0) return sfd;
    struct stat st;
    char pinned[PATH_MAX];
    bool pinned_ok = (tear_raw_syscall6(SYS_fstat, sfd, (long)&st, 0, 0, 0, 0) == 0) &&
                     S_ISSOCK(st.st_mode) &&
                     (readlink_fd_raw((int)sfd, pinned, sizeof(pinned)) > 0) &&
                     (is_under_dir(pinned, g_data_dir, g_data_dir_len) ||
                      is_under_dir(pinned, g_shared_dir, g_shared_dir_len));
    if (!pinned_ok) {
        tear_raw_syscall6(SYS_close, sfd, 0, 0, 0, 0, 0);
        CNT(cnt_net_blocked);
        return -EACCES;
    }
    memset(out_un, 0, sizeof(*out_un));
    out_un->sun_family = AF_UNIX;
    int pn = snprintf(out_un->sun_path, sizeof(out_un->sun_path), "/proc/self/fd/%ld", sfd);
    *out_len = (socklen_t)(offsetof(struct sockaddr_un, sun_path) + (size_t)pn + 1);
    *out_sfd = sfd;
    return 1;
}

static long handle_connect(int fd, const struct sockaddr *sa, socklen_t len) {
    __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    struct sockaddr_storage ss;
    socklen_t sl = 0;
    int r = route_sockaddr(fd, false, sa, len, &ss, &sl);
    if (r == -2) return -EACCES;
    if (r == -1) return -ENETUNREACH;
    long sfd = -1;
    struct sockaddr_un p_un;
    socklen_t p_len = 0;
    long pin = pin_af_unix_strict(sa, len, &sfd, &p_un, &p_len);
    if (pin < 0) return pin;
    if (pin == 1) {
        long rc = tear_raw_syscall6(SYS_connect, fd, (long)&p_un, p_len, 0, 0, 0);
        tear_raw_syscall6(SYS_close, sfd, 0, 0, 0, 0, 0);
        return rc;
    }
    if (r == 1) {
        // Pre-bind local ephemeral port so we can record (local_port -> orig_dst_ip:orig_dst_port) in TEAR_SHM for non-HTTP raw TCP!
        struct sockaddr_in local_sa;
        socklen_t lsalen = sizeof(local_sa);
        if (tear_raw_syscall6(SYS_getsockname, fd, (long)&local_sa, (long)&lsalen, 0, 0, 0) == 0 &&
            local_sa.sin_family == AF_INET && local_sa.sin_port == 0) {
            local_sa.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
            tear_raw_syscall6(SYS_bind, fd, (long)&local_sa, sizeof(local_sa), 0, 0, 0);
        }
        if (tear_raw_syscall6(SYS_getsockname, fd, (long)&local_sa, (long)&lsalen, 0, 0, 0) == 0 &&
            sa->sa_family == AF_INET) {
            const struct sockaddr_in *orig = (const struct sockaddr_in *)sa;
            uint32_t slot = __atomic_fetch_add(&g_shm->tcp_map_idx, 1, __ATOMIC_RELAXED) & 63u;
            g_shm->tcp_map[slot].local_port   = ntohs(local_sa.sin_port);
            g_shm->tcp_map[slot].orig_port_be = orig->sin_port;
            g_shm->tcp_map[slot].orig_ip_be   = orig->sin_addr.s_addr;
        }
        return tear_raw_syscall6(SYS_connect, fd, (long)&ss, sl, 0, 0, 0);
    }
    return tear_raw_syscall6(SYS_connect, fd, (long)sa, len, 0, 0, 0);
}

static long handle_sendto(int fd, const void *buf, size_t len, int flags, const struct sockaddr *sa, socklen_t addrlen) {
    __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    if (sa) {
        struct sockaddr_storage ss;
        socklen_t sl = 0;
        int r = route_sockaddr(fd, true, sa, addrlen, &ss, &sl);
        if (r == -2) return -EACCES;
        if (r == -1) return -ENETUNREACH;
        long sfd = -1;
        struct sockaddr_un p_un;
        socklen_t p_len = 0;
        long pin = pin_af_unix_strict(sa, addrlen, &sfd, &p_un, &p_len);
        if (pin < 0) return pin;
        if (pin == 1) {
            long rc = tear_raw_syscall6(SYS_sendto, fd, (long)buf, (long)len, flags, (long)&p_un, p_len);
            tear_raw_syscall6(SYS_close, sfd, 0, 0, 0, 0, 0);
            return rc;
        }
        if (r == 1) return tear_raw_syscall6(SYS_sendto, fd, (long)buf, (long)len, flags, (long)&ss, sl);
    }
    return tear_raw_syscall6(SYS_sendto, fd, (long)buf, (long)len, flags, (long)sa, addrlen);
}

static long handle_sendmsg(int fd, const struct msghdr *msg, int flags);
#ifdef SYS_sendmmsg
static long handle_sendmmsg(int fd, struct mmsghdr *msgvec, unsigned int vlen, int flags) {
    __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    if (!msgvec || vlen == 0) return tear_raw_syscall6(SYS_sendmmsg, fd, (long)msgvec, vlen, flags, 0, 0);
    unsigned int sent = 0;
    for (unsigned int i = 0; i < vlen; i++) {
        long r = handle_sendmsg(fd, &msgvec[i].msg_hdr, flags);
        if (r < 0) return (sent > 0) ? (long)sent : r;
        msgvec[i].msg_len = (unsigned int)r;
        sent++;
    }
    return (long)sent;
}
#endif

static long handle_sendmsg(int fd, const struct msghdr *msg, int flags) {
    if (msg && msg->msg_name && msg->msg_namelen > 0) {
        struct sockaddr_storage ss;
        socklen_t sl = 0;
        int r = route_sockaddr(fd, true, (const struct sockaddr *)msg->msg_name, msg->msg_namelen, &ss, &sl);
        if (r == -2) return -EACCES;
        if (r == -1) return -ENETUNREACH;
        long sfd = -1;
        struct sockaddr_un p_un;
        socklen_t p_len = 0;
        long pin = pin_af_unix_strict((const struct sockaddr *)msg->msg_name, msg->msg_namelen, &sfd, &p_un, &p_len);
        if (pin < 0) return pin;
        if (pin == 1) {
            struct msghdr m2 = *msg;
            m2.msg_name = &p_un;
            m2.msg_namelen = p_len;
            long rc = tear_raw_syscall6(SYS_sendmsg, fd, (long)&m2, flags, 0, 0, 0);
            tear_raw_syscall6(SYS_close, sfd, 0, 0, 0, 0, 0);
            return rc;
        }
        if (r == 1) {
            struct msghdr m2 = *msg;
            m2.msg_name = &ss;
            m2.msg_namelen = sl;
            return tear_raw_syscall6(SYS_sendmsg, fd, (long)&m2, flags, 0, 0, 0);
        }
    }
    return tear_raw_syscall6(SYS_sendmsg, fd, (long)msg, flags, 0, 0, 0);
}

// ---------------- Child Process execve Inheritance & Strict Block ----------------
static bool is_no_child_preload_target(const char *filename, char *const envp[]) {
    if (envp) {
        for (int i = 0; envp[i]; i++) {
            if (strcmp(envp[i], "TEAR_NO_CHILD_PRELOAD=1") == 0) return true;
        }
    }
    if (filename) {
        const char *base = strrchr(filename, '/');
        base = base ? base + 1 : filename;
        if (strstr(base, "chrome-headless-shell") != NULL || strstr(base, "chromium") != NULL) {
            return true;
        }
    }
    return false;
}

static inline pid_t alloc_next_vpid(void) {
    uint64_t vp = __atomic_fetch_add(&g_shm->vpid_alloc, 1, __ATOMIC_SEQ_CST);
    return (pid_t)(vp ? vp : 4243);
}

static pid_t lookup_pid_map(pid_t real_pid) {
    if (!g_shm || real_pid <= 0) return 0;
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t u;
        u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (u.e.real_pid == (uint32_t)real_pid && u.e.virt_pid != 0) {
            return (pid_t)u.e.virt_pid;
        }
    }
    return 0;
}

static void register_pid_map(pid_t real_pid, pid_t virt_pid) {
    if (!g_shm || real_pid <= 0 || virt_pid <= 0) return;
    uint64_t desired = pack_pid_map_entry((uint32_t)real_pid, (uint32_t)virt_pid);
    // Pass 1: update existing slot for real_pid if present
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t cur;
        cur.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (cur.e.real_pid == (uint32_t)real_pid) {
            if (cur.u64 == desired) return;
            if (__atomic_compare_exchange_n((uint64_t *)&g_shm->pid_map[i], &cur.u64, desired, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) {
                return;
            }
        }
    }
    // Pass 2: claim an empty slot (real_pid == 0)
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t cur;
        cur.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (cur.e.real_pid == (uint32_t)real_pid) {
            __atomic_compare_exchange_n((uint64_t *)&g_shm->pid_map[i], &cur.u64, desired, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED);
            return;
        }
        if (cur.e.real_pid == 0) {
            if (__atomic_compare_exchange_n((uint64_t *)&g_shm->pid_map[i], &cur.u64, desired, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) {
                return;
            }
        }
    }
    // Pass 3: reuse any slot whose recorded real_pid has already exited (R4-10 / R5-01)
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t cur;
        cur.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (cur.e.real_pid != 0 && cur.e.real_pid != (uint32_t)real_pid &&
            tear_raw_syscall6(SYS_kill, (pid_t)cur.e.real_pid, 0, 0, 0, 0, 0) == -ESRCH) {
            if (__atomic_compare_exchange_n((uint64_t *)&g_shm->pid_map[i], &cur.u64, desired, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) {
                return;
            }
        }
    }
}

static bool parse_pid_pair(const char *s, pid_t *out_a, pid_t *out_b) {
    if (!s || !*s) return false;
    uint64_t a = 0, b = 0;
    const char *p = s;
    if (*p < '0' || *p > '9') return false;
    while (*p >= '0' && *p <= '9') {
        a = a * 10 + (uint64_t)(*p - '0');
        if (a > 0x7fffffffULL) return false;
        p++;
    }
    if (*p != ':') return false;
    p++;
    if (*p < '0' || *p > '9') return false;
    while (*p >= '0' && *p <= '9') {
        b = b * 10 + (uint64_t)(*p - '0');
        if (b > 0x7fffffffULL) return false;
        p++;
    }
    if (*p != '\0' || a == 0 || b == 0) return false;
    *out_a = (pid_t)a;
    *out_b = (pid_t)b;
    return true;
}

// Claim the root slot for `real_pid`, or reclaim it when the recorded holder
// has exited. Returns true only when this process owns the slot afterwards.
// An empty slot is claimed with CAS; a slot held by a live other process is
// never taken, so a warm child cannot steal the live root identity. Retries
// are bounded: a lost CAS race reloads the holder and rechecks liveness.
static bool try_claim_root_slot(pid_t real_pid) {
    for (int attempt = 0; attempt < 8; attempt++) {
        uint64_t holder = __atomic_load_n(&g_shm->root_real_pid, __ATOMIC_ACQUIRE);
        if (holder == (uint64_t)real_pid) return true;
        if (holder != 0) {
            if (holder > 0x7fffffffULL) return false;
            if (tear_raw_syscall6(SYS_kill, (pid_t)holder, 0, 0, 0, 0, 0) != -ESRCH) return false;
        }
        uint64_t expected = holder;
        if (__atomic_compare_exchange_n(&g_shm->root_real_pid, &expected, (uint64_t)real_pid, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) {
            return true;
        }
    }
    return __atomic_load_n(&g_shm->root_real_pid, __ATOMIC_ACQUIRE) == (uint64_t)real_pid;
}

static long handle_execve_common(bool is_at, int dirfd, const char *filename, char *const argv[], char *const envp[], int flags) {
    if (g_strict_exec) {
        CNT(cnt_execve_blocked);
        return -EACCES;
    }
    CNT(cnt_execve);
    __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    bool no_preload = g_passthrough_child || is_no_child_preload_target(filename, envp);
    // An existing SHM page is the source of truth for seed and timer mode. Do not carry
    // ambient TEAR_SEED or TEAR_TIMER_MODE into a descendant that keeps the parent's saved
    // TEAR_SHM_PATH (absent from envp or equal to it). A child that explicitly selects a
    // different TEAR_SHM_PATH starts a fresh page and keeps its own seed and timer mode.
    bool has_child_shm = false;
    const char *child_shm_path = NULL;
    if (envp) {
        for (int i = 0; envp[i]; i++) {
            if (strncmp(envp[i], "TEAR_SHM_PATH=", 14) == 0) {
                has_child_shm = true;
                child_shm_path = envp[i] + 14;
                break;
            }
        }
    }
    bool strip_shm_env = !no_preload && g_shm_path_saved[0] != '\0' &&
        (!has_child_shm ||
         (child_shm_path && child_shm_path[0] != '\0' && strcmp(child_shm_path, g_shm_path_saved) == 0));
    bool seccomp_active = (tear_raw_syscall6(SYS_prctl, PR_GET_SECCOMP, 0, 0, 0, 0, 0) == 2);
    // Ensure LD_AUDIT, LD_PRELOAD, TEAR_SHM_PATH, TZ, LC_ALL survive (and prepend to any existing LD_PRELOAD/LD_AUDIT),
    // unless the child explicitly opts out via TEAR_NO_CHILD_PRELOAD=1 or is Chromium.
    const char *new_env[512];
    // Keep these in .bss (not __thread TLS) so static TLS stays tiny (<100B) and never
    // exceeds Node's small PTHREAD_STACK_MIN signal-thread stack in pthread_create().
    static char audit_kv[PATH_MAX * 2 + 64], preload_kv[PATH_MAX * 2 + 64], shm_kv[PATH_MAX + 64];
    static char data_kv[PATH_MAX + 32], shared_kv[PATH_MAX + 32], allow_ports_kv[320];
    char timer_kv[64], strict_kv[32], vpid_kv[64];
    const char *existing_audit = NULL;
    const char *existing_preload = NULL;
    const char *pending_vpid_val = NULL;
    const char *assigned_vpid_val = NULL;
    bool has_shm = false, has_tz = false, has_lc = false, has_tmode = false;
    bool has_strict = false, has_allow_ports = false, has_data_dir = false, has_shared_dir = false, has_ossl = false, has_bun_cgc = false;
    int k = 0;
    if (envp) {
        for (int i = 0; envp[i] && k < 490; i++) {
            if (strncmp(envp[i], "LD_AUDIT=", 9) == 0) { if (!no_preload) existing_audit = envp[i] + 9; continue; }
            if (strncmp(envp[i], "LD_PRELOAD=", 11) == 0) { if (!no_preload) existing_preload = envp[i] + 11; continue; }
            if (strncmp(envp[i], "TEAR_PENDING_VPID=", 18) == 0) { pending_vpid_val = envp[i] + 18; continue; }
            if (strncmp(envp[i], "TEAR_ASSIGNED_VPID=", 19) == 0) { assigned_vpid_val = envp[i] + 19; continue; }
            if (strip_shm_env && strncmp(envp[i], "TEAR_SEED=", 10) == 0) continue;
            if (strip_shm_env && strncmp(envp[i], "TEAR_TIMER_MODE=", 16) == 0) continue;
            if (no_preload && (strncmp(envp[i], "TEAR_SHM_PATH=", 14) == 0 || strncmp(envp[i], "TEAR_DET_LIB=", 13) == 0 || strncmp(envp[i], "TEAR_TIMER_MODE=", 16) == 0)) {
                continue;
            }
            if (strncmp(envp[i], "TEAR_SHM_PATH=", 14) == 0) has_shm = true;
            else if (strncmp(envp[i], "TZ=", 3) == 0) has_tz = true;
            else if (strncmp(envp[i], "LC_ALL=", 7) == 0) has_lc = true;
            else if (strncmp(envp[i], "TEAR_TIMER_MODE=", 16) == 0) has_tmode = true;
            else if (strncmp(envp[i], "TEAR_NET_STRICT=", 16) == 0) has_strict = true;
            else if (strncmp(envp[i], "TEAR_ALLOW_LOOPBACK_PORTS=", 26) == 0) has_allow_ports = true;
            else if (strncmp(envp[i], "TEAR_DATA_DIR=", 14) == 0) has_data_dir = true;
            else if (strncmp(envp[i], "TEAR_SHARED_DIR=", 16) == 0) has_shared_dir = true;
            else if (strncmp(envp[i], "TEAR_OSSL_MODE=", 15) == 0) has_ossl = true;
            else if (strncmp(envp[i], "BUN_JSC_useConcurrentGC=", 24) == 0) has_bun_cgc = true;
            new_env[k++] = envp[i];
        }
    }
    if (!no_preload) {
        if (g_self_audit_path[0]) {
            if (existing_audit && existing_audit[0] && !strstr(existing_audit, g_self_audit_path)) {
                snprintf(audit_kv, sizeof(audit_kv), "LD_AUDIT=%s:%s", g_self_audit_path, existing_audit);
            } else if (existing_audit && existing_audit[0]) {
                snprintf(audit_kv, sizeof(audit_kv), "LD_AUDIT=%s", existing_audit);
            } else {
                snprintf(audit_kv, sizeof(audit_kv), "LD_AUDIT=%s", g_self_audit_path);
            }
            new_env[k++] = audit_kv;
        } else if (existing_audit) {
            snprintf(audit_kv, sizeof(audit_kv), "LD_AUDIT=%s", existing_audit);
            new_env[k++] = audit_kv;
        }
        if (g_self_so_path[0]) {
            if (existing_preload && existing_preload[0] && !strstr(existing_preload, g_self_so_path)) {
                snprintf(preload_kv, sizeof(preload_kv), "LD_PRELOAD=%s:%s", g_self_so_path, existing_preload);
            } else if (existing_preload && existing_preload[0]) {
                snprintf(preload_kv, sizeof(preload_kv), "LD_PRELOAD=%s", existing_preload);
            } else {
                snprintf(preload_kv, sizeof(preload_kv), "LD_PRELOAD=%s", g_self_so_path);
            }
            new_env[k++] = preload_kv;
        } else if (existing_preload) {
            snprintf(preload_kv, sizeof(preload_kv), "LD_PRELOAD=%s", existing_preload);
            new_env[k++] = preload_kv;
        }
        if (!has_shm && g_shm_path_saved[0]) {
            snprintf(shm_kv, sizeof(shm_kv), "TEAR_SHM_PATH=%s", g_shm_path_saved);
            new_env[k++] = shm_kv;
        }
        if (!has_strict && g_net_strict > 0) {
            snprintf(strict_kv, sizeof(strict_kv), "TEAR_NET_STRICT=%d", g_net_strict);
            new_env[k++] = strict_kv;
        }
        if (!has_allow_ports && g_allow_loopback_ports_str[0]) {
            snprintf(allow_ports_kv, sizeof(allow_ports_kv), "TEAR_ALLOW_LOOPBACK_PORTS=%s", g_allow_loopback_ports_str);
            new_env[k++] = allow_ports_kv;
        }
        if (!has_data_dir && g_data_dir[0]) {
            snprintf(data_kv, sizeof(data_kv), "TEAR_DATA_DIR=%s", g_data_dir);
            new_env[k++] = data_kv;
        }
        if (!has_shared_dir && g_shared_dir[0]) {
            snprintf(shared_kv, sizeof(shared_kv), "TEAR_SHARED_DIR=%s", g_shared_dir);
            new_env[k++] = shared_kv;
        }
        static char ossl_kv[64];
        if (!has_ossl && g_ossl_mode_str[0]) {
            snprintf(ossl_kv, sizeof(ossl_kv), "TEAR_OSSL_MODE=%s", g_ossl_mode_str);
            new_env[k++] = ossl_kv;
        }
        if (g_bun_pool_gate && !has_bun_cgc) {
            new_env[k++] = "BUN_JSC_useConcurrentGC=0";
        }
        if (!is_passthrough() && g_shm) {
            pid_t my_rp = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
            pid_t my_rppid = (pid_t)tear_raw_syscall6(SYS_getppid, 0, 0, 0, 0, 0, 0);
            pid_t vp_for_child = 0;
            pid_t p_a = 0, p_b = 0;
            if (pending_vpid_val && parse_pid_pair(pending_vpid_val, &p_a, &p_b) && p_a == my_rppid) {
                vp_for_child = p_b;
            } else if (assigned_vpid_val && parse_pid_pair(assigned_vpid_val, &p_a, &p_b) && p_a == my_rp) {
                vp_for_child = p_b;
            } else if (__atomic_load_n(&g_cached_real_pid, __ATOMIC_ACQUIRE) == my_rp && g_my_vpid > 0) {
                vp_for_child = g_is_root_proc ? (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED) : g_my_vpid;
            } else {
                vp_for_child = lookup_pid_map(my_rp);
            }
            if (vp_for_child == 0) {
                // vfork() / clone(CLONE_VM|CLONE_VFORK) children are not trapped on clone/vfork,
                // so assign their vpid synchronously here while the parent is still CLONE_VFORK-suspended,
                // without touching parent globals shared under CLONE_VM (idempotent across execvp retries).
                if (try_claim_root_slot(my_rp)) {
                    vp_for_child = (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED);
                } else {
                    vp_for_child = alloc_next_vpid();
                }
            }
            if (vp_for_child > 0) {
                register_pid_map(my_rp, vp_for_child);
                snprintf(vpid_kv, sizeof(vpid_kv), "TEAR_ASSIGNED_VPID=%d:%d", (int)my_rp, (int)vp_for_child);
                new_env[k++] = vpid_kv;
            }
        }
    } else if (seccomp_active && g_self_so_path[0]) {
        // Inherited SECCOMP_RET_TRAP cannot be removed across execve; keep libtear_audit.so
        // + libtear_det.so in passthrough-child mode so SIGSYS traps forward cleanly instead of killing the child.
        if (g_self_audit_path[0]) {
            snprintf(audit_kv, sizeof(audit_kv), "LD_AUDIT=%s", g_self_audit_path);
            new_env[k++] = audit_kv;
        }
        snprintf(preload_kv, sizeof(preload_kv), "LD_PRELOAD=%s", g_self_so_path);
        new_env[k++] = preload_kv;
        new_env[k++] = "TEAR_PASSTHROUGH_CHILD=1";
    }
    if (!has_tz) new_env[k++] = "TZ=UTC";
    if (!has_lc) new_env[k++] = "LC_ALL=C";
    new_env[k++] = "OPENSSL_ia32cap=0:0";
    new_env[k++] = "OPENSSL_armcap=0";
    new_env[k++] = "SWIFT_DETERMINISTIC_HASHING=1";
    // Existing same-SHM descendants read the stored timer mode from the page, so do not
    // re-inject TEAR_TIMER_MODE into their environment. Other children keep the previous
    // propagation rule for their own fresh page or environment.
    if (!no_preload && !strip_shm_env && !has_tmode && g_timer_mode != TIMER_OFF) {
        snprintf(timer_kv, sizeof(timer_kv), "TEAR_TIMER_MODE=%s", g_timer_mode == TIMER_IDLE ? "idle" : "external");
        new_env[k++] = timer_kv;
    }
    new_env[k] = NULL;
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    long rc;
#ifdef SYS_execveat
    if (is_at) {
        rc = tear_raw_syscall6(SYS_execveat, dirfd, (long)filename, (long)argv, (long)new_env, flags, 0);
    } else
#endif
    {
        (void)is_at; (void)dirfd; (void)flags;
        rc = tear_raw_syscall6(SYS_execve, (long)filename, (long)argv, (long)new_env, 0, 0, 0);
    }
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    return rc;
}

static long handle_execve(const char *filename, char *const argv[], char *const envp[]) {
    return handle_execve_common(false, AT_FDCWD, filename, argv, envp, 0);
}

// ---------------- PR_SET_TSC SIGSEGV Emulator (x86_64 rdtsc / rdtscp) ----------------
// This SIGSEGV handler also implements the EFAULT fault guard:
//   1. rdtsc/rdtscp faults are emulated (existing TSC behavior, unchanged).
//   2. A synchronous hardware fault on a thread with an active
//      tls_fault_guard (a _setjmp in a fill helper or in the seccomp
//      SIGSYS wrapper) longjmps back to the guard, which reports -EFAULT
//      for that syscall instead of dying.
//   3. Every other fault chains to the previously installed app handler,
//      or dies with SIGSEGV exactly as before this handler existed. That
//      includes user-generated signals (kill/tgkill/tkill/sigqueue carry a
//      non-SEGV si_code such as SI_USER or SI_TKILL) even when a guard
//      happens to be armed on this thread, for example the whole-handler
//      guard in the seccomp trap around a forwarded kill: those must run
//      the app handler and let the kill return 0, not be swallowed as a
//      spurious EFAULT.
// The guard is per-thread, so a genuine fault on another thread, or in app
// code on this thread outside a guarded region, never takes the longjmp.
static struct sigaction g_chained_sigsegv;
static bool g_has_chained_sigsegv = false;

#ifndef SEGV_MAPERR
#define SEGV_MAPERR 1
#endif
#ifndef SEGV_ACCERR
#define SEGV_ACCERR 2
#endif

// True only for a synchronous hardware memory fault: the faulting access
// generated the signal, so si_code is a SEGV_* fault code. User-generated
// signals carry a different si_code (SI_USER from kill, SI_TKILL from
// tgkill/tkill, SI_QUEUE from sigqueue) and are not synchronous faults.
static bool segv_is_synchronous_fault(const siginfo_t *info) {
    if (!info) return false;
    switch (info->si_code) {
        case SEGV_MAPERR:
        case SEGV_ACCERR:
#ifdef SEGV_BNDERR
        case SEGV_BNDERR:
#endif
#ifdef SEGV_PKUERR
        case SEGV_PKUERR:
#endif
#ifdef SEGV_ACCADI
        case SEGV_ACCADI:
#endif
#ifdef SEGV_ADIDERR
        case SEGV_ADIDERR:
#endif
#ifdef SEGV_ADIPERR
        case SEGV_ADIPERR:
#endif
#ifdef SEGV_MTEAERR
        case SEGV_MTEAERR:
#endif
#ifdef SEGV_MTESERR
        case SEGV_MTESERR:
#endif
#ifdef SEGV_CPERR
        case SEGV_CPERR:
#endif
            return true;
        default:
            return false;
    }
}

static void sigsegv_chain_or_die(int sig, siginfo_t *info, void *uctx) {
    if (g_has_chained_sigsegv) {
        // Clear the fault guard while the chained app handler runs: the
        // handler may siglongjmp out, abandoning the guarded frame (for
        // example the seccomp trap frame around a forwarded kill) that
        // tls_fault_guard points at, and the next synchronous fault would
        // longjmp into that dead frame. Restore the guard only if the
        // handler returns normally.
        if ((g_chained_sigsegv.sa_flags & SA_SIGINFO) && g_chained_sigsegv.sa_sigaction) {
            sigjmp_buf *volatile saved_guard = tls_fault_guard;
            tls_fault_guard = NULL;
            g_chained_sigsegv.sa_sigaction(sig, info, uctx);
            tls_fault_guard = saved_guard;
            return;
        }
        if (g_chained_sigsegv.sa_handler == SIG_IGN && info && info->si_code <= 0) {
            return;
        }
        if (g_chained_sigsegv.sa_handler != SIG_DFL && g_chained_sigsegv.sa_handler != SIG_IGN) {
            sigjmp_buf *volatile saved_guard = tls_fault_guard;
            tls_fault_guard = NULL;
            g_chained_sigsegv.sa_handler(sig);
            tls_fault_guard = saved_guard;
            return;
        }
    }
    g_tsc_trap = false;
    g_segv_handler_installed = false;
    struct {
        void (*ksa_handler)(int);
        unsigned long ksa_flags;
        void (*ksa_restorer)(void);
        uint64_t ksa_mask;
    } dfl_ksa = {0};
    dfl_ksa.ksa_handler = SIG_DFL;
    tear_raw_syscall6(SYS_rt_sigaction, SIGSEGV, (long)&dfl_ksa, 0, 8, 0, 0);
    if (info && info->si_code <= 0) {
        long real_pid = tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
        long real_tid = tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
        tear_raw_syscall6(SYS_tgkill, real_pid, real_tid, SIGSEGV, 0, 0, 0);
    }
}

#if defined(__x86_64__)
static void tsc_sigsegv_handler(int sig, siginfo_t *info, void *uctx) {
    ucontext_t *uc = (ucontext_t *)uctx;
    uintptr_t rip_val = (uintptr_t)uc->uc_mcontext.gregs[REG_RIP];
    // Ensure synchronous hardware fault with a valid mapped instruction address
    if (info && info->si_code > 0 && rip_val > 0x1000 && (uintptr_t)info->si_addr != rip_val) {
        const uint8_t *rip = (const uint8_t *)rip_val;
        if (rip[0] == 0x0f && rip[1] == 0x31) { // rdtsc
            uint64_t ticks = v_mono() * 3ULL; // Deterministic 3.0 GHz virtual TSC!
            uc->uc_mcontext.gregs[REG_RAX] = (uint32_t)ticks;
            uc->uc_mcontext.gregs[REG_RDX] = (uint32_t)(ticks >> 32);
            uc->uc_mcontext.gregs[REG_RIP] += 2;
            CNT(cnt_tsc_traps);
            return;
        }
        if (rip[0] == 0x0f && rip[1] == 0x01 && rip[2] == 0xf9) { // rdtscp
            uint64_t ticks = v_mono() * 3ULL;
            uc->uc_mcontext.gregs[REG_RAX] = (uint32_t)ticks;
            uc->uc_mcontext.gregs[REG_RDX] = (uint32_t)(ticks >> 32);
            uc->uc_mcontext.gregs[REG_RCX] = 0; // Virtual CPU 0
            uc->uc_mcontext.gregs[REG_RIP] += 3;
            CNT(cnt_tsc_traps);
            return;
        }
    }
    if (tls_fault_guard && segv_is_synchronous_fault(info)) longjmp(*tls_fault_guard, 1);
    sigsegv_chain_or_die(sig, info, uctx);
}
#else
static void segv_fault_guard_handler(int sig, siginfo_t *info, void *uctx) {
    if (tls_fault_guard && segv_is_synchronous_fault(info)) longjmp(*tls_fault_guard, 1);
    sigsegv_chain_or_die(sig, info, uctx);
}
#endif

static void ensure_futex_seccomp_tsync(void) {
    int expected = 0;
    if (!__atomic_compare_exchange_n(&g_futex_filter_installed, &expected, 1, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) {
        return;
    }
#if defined(__x86_64__)
    uint32_t expected_arch = AUDIT_ARCH_X86_64;
#elif defined(__aarch64__)
    uint32_t expected_arch = AUDIT_ARCH_AARCH64;
#endif
    struct sock_filter f[32];
    int k = 0;
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch));
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, expected_arch, 1, 0);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

    uint32_t tramp_hi = (uint32_t)(TEAR_TRAMPOLINE_PAGE >> 32);
    uint32_t tramp_lo = (uint32_t)TEAR_TRAMPOLINE_PAGE;
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, instruction_pointer) + 4);
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, tramp_hi, 0, 3);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, instruction_pointer));
    f[k++] = (struct sock_filter)BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xffff0000u);
    int j_tramp = k++;

    int j_ldso = -1;
    if (g_ldso_lo && g_ldso_hi > g_ldso_lo && (g_ldso_lo >> 32) == (g_ldso_hi >> 32)) {
        f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, instruction_pointer) + 4);
        f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, (uint32_t)(g_ldso_lo >> 32), 0, 3);
        f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, instruction_pointer));
        f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, (uint32_t)g_ldso_lo, 0, 1);
        j_ldso = k++;
    }

    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_futex, 0, 1);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRAP);
    int allow_idx = k;
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

    f[j_tramp] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, tramp_lo, (uint8_t)(allow_idx - (j_tramp + 1)), 0);
    if (j_ldso >= 0) {
        f[j_ldso] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, (uint32_t)g_ldso_hi, 0, (uint8_t)(allow_idx - (j_ldso + 1)));
    }
    struct sock_fprog prog = { .len = (unsigned short)k, .filter = f };
    tear_raw_syscall6(SYS_seccomp, SECCOMP_SET_MODE_FILTER, SECCOMP_FILTER_FLAG_TSYNC, (long)&prog, 0, 0, 0);
}

// ---------------- Seccomp SIGSYS Raw-Syscall Handler ----------------
// ---------------- Virtual PID / Identity Helpers ----------------
static tear_spin_t g_vpid_lk = 0;

static void set_vtid_tls(pid_t real_tid, pid_t vtid) {
    if (!g_shm || real_tid <= 0 || vtid <= 0) return;
    tls_vtid = vtid;
    tls_vtid_real_tid = real_tid;
    tls_vtid_gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
}

static void ensure_vpid(void) {
    pid_t real_pid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    if (__builtin_expect(real_pid == __atomic_load_n(&g_cached_real_pid, __ATOMIC_ACQUIRE), 1)) return;
    if (tls_pending_fork_vpid != 0) {
        pid_t real_ppid = (pid_t)tear_raw_syscall6(SYS_getppid, 0, 0, 0, 0, 0, 0);
        pid_t pvp = lookup_pid_map(real_ppid);
        reset_fork_child_locks();
        g_is_root_proc = false;
        g_my_vpid = tls_pending_fork_vpid;
        g_my_vppid = (pvp != 0) ? pvp : (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED);
        register_pid_map(real_pid, g_my_vpid);
        __atomic_store_n(&g_cached_real_pid, real_pid, __ATOMIC_RELEASE);
        set_vtid_tls(real_pid, g_my_vpid);
        return;
    }
    spin_lock(&g_vpid_lk);
    if (real_pid == __atomic_load_n(&g_cached_real_pid, __ATOMIC_RELAXED)) {
        spin_unlock(&g_vpid_lk);
        return;
    }
    pid_t real_ppid = (pid_t)tear_raw_syscall6(SYS_getppid, 0, 0, 0, 0, 0, 0);
    pid_t root_vpid_shm = (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED);
    // Reuse pre-registered pid_map entry (written synchronously by parent on fork/clone/posix_spawn)
    // or parent-supplied TEAR_ASSIGNED_VPID / TEAR_PENDING_VPID env var to eliminate spawn-time races (R5-01).
    // This must be resolved BEFORE claiming the root slot: on a warm reset the
    // root slot may be empty (or its holder gone) while this process was
    // already assigned a child vpid, and it must never claim the root instead.
    pid_t existing_vp = lookup_pid_map(real_pid);
    if (existing_vp == 0) {
        const char *ev = getenv("TEAR_ASSIGNED_VPID");
        pid_t e_rp = 0, e_vp = 0;
        if (ev && parse_pid_pair(ev, &e_rp, &e_vp) && e_rp == real_pid) {
            existing_vp = e_vp;
        }
    }
    if (existing_vp == 0) {
        const char *ev = getenv("TEAR_PENDING_VPID");
        pid_t e_ppid = 0, e_vp = 0;
        if (ev && parse_pid_pair(ev, &e_ppid, &e_vp) && e_ppid == real_ppid) {
            existing_vp = e_vp;
        }
    }
    bool claimed_root = false;
    if (existing_vp == 0 || existing_vp == root_vpid_shm) {
        claimed_root = try_claim_root_slot(real_pid);
    }
    if (claimed_root) {
        g_is_root_proc = true;
        g_my_vpid = (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED);
        g_my_vppid = (pid_t)__atomic_load_n(&g_shm->vppid, __ATOMIC_RELAXED);
    } else {
        g_is_root_proc = false;
        if (existing_vp != 0) {
            g_my_vpid = existing_vp;
        } else {
            g_my_vpid = alloc_next_vpid();
        }
        pid_t pvp = lookup_pid_map(real_ppid);
        g_my_vppid = (pvp != 0) ? pvp : (pid_t)g_shm->vpid;
    }
    register_pid_map(real_pid, g_my_vpid);
    __atomic_store_n(&g_cached_real_pid, real_pid, __ATOMIC_RELEASE);
    pid_t real_tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
    if (real_tid == real_pid) set_vtid_tls(real_pid, g_my_vpid);
    spin_unlock(&g_vpid_lk);
}

static pid_t current_vpid(void) {
    ensure_vpid();
    if (g_is_root_proc) {
        return (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED);
    }
    return g_my_vpid;
}

static pid_t current_vppid(void) {
    ensure_vpid();
    if (g_is_root_proc) {
        return (pid_t)__atomic_load_n(&g_shm->vppid, __ATOMIC_RELAXED);
    }
    return g_my_vppid;
}

typedef struct {
    uint32_t real_tgid;
    uint32_t real_tid;
    uint32_t virt_tid;
    uint32_t gen;
} vtid_snap_t;

static bool vtid_slot_snapshot(int i, uint32_t *seq_out, vtid_snap_t *out) {
    tracked_vtid_t *e = &g_tracked_vtids[i];
    uint32_t s1 = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
    if (s1 == 0 || (s1 & 1u)) return false;
    uint64_t meta = __atomic_load_n(&e->meta, __ATOMIC_RELAXED);
    uint64_t data = __atomic_load_n(&e->data, __ATOMIC_RELAXED);
    uint32_t s2 = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
    if (s1 != s2) return false;
    out->real_tgid = (uint32_t)(meta >> 32);
    out->real_tid = (uint32_t)meta;
    out->gen = (uint32_t)(data >> 32);
    out->virt_tid = (uint32_t)data;
    if (seq_out) *seq_out = s1;
    return out->real_tgid != 0 && out->real_tid != 0 && out->virt_tid != 0;
}

static bool vtid_slot_claim_seq(int i, uint32_t expected) {
    tracked_vtid_t *e = &g_tracked_vtids[i];
    return __atomic_compare_exchange_n(&e->seq, &expected, expected + 1u, false,
                                       __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE);
}

static void vtid_slot_finish_write(int i, uint32_t seq_before, const vtid_snap_t *v) {
    tracked_vtid_t *e = &g_tracked_vtids[i];
    uint64_t meta = ((uint64_t)v->real_tgid << 32) | (uint64_t)v->real_tid;
    uint64_t data = ((uint64_t)v->gen << 32) | (uint64_t)v->virt_tid;
    __atomic_store_n(&e->meta, meta, __ATOMIC_RELAXED);
    __atomic_store_n(&e->data, data, __ATOMIC_RELAXED);
    __atomic_store_n(&e->seq, seq_before + 2u, __ATOMIC_RELEASE);
}

static void vtid_slot_clear_claimed(int i, uint32_t seq_before) {
    tracked_vtid_t *e = &g_tracked_vtids[i];
    __atomic_store_n(&e->meta, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&e->data, 0, __ATOMIC_RELAXED);
    __atomic_store_n(&e->seq, seq_before + 2u, __ATOMIC_RELEASE);
}

static bool vtid_slot_clear_if_seq(int i, uint32_t expected) {
    if (!vtid_slot_claim_seq(i, expected)) return false;
    vtid_slot_clear_claimed(i, expected);
    return true;
}

static bool vtid_slot_claim_empty(int i, uint32_t *seq_before) {
    tracked_vtid_t *e = &g_tracked_vtids[i];
    for (;;) {
        uint32_t s0 = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
        if (s0 & 1u) continue;
        uint64_t meta = __atomic_load_n(&e->meta, __ATOMIC_RELAXED);
        uint64_t data = __atomic_load_n(&e->data, __ATOMIC_RELAXED);
        uint32_t s1 = __atomic_load_n(&e->seq, __ATOMIC_ACQUIRE);
        if (s0 != s1) continue;
        if (meta != 0 || data != 0) return false;
        uint32_t expected = s0;
        if (__atomic_compare_exchange_n(&e->seq, &expected, s0 + 1u, false,
                                        __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
            if (seq_before) *seq_before = s0;
            return true;
        }
    }
}

static bool real_thread_is_live(pid_t real_tgid, pid_t real_tid) {
    if (real_tgid <= 0 || real_tid <= 0) return false;
    long r = tear_raw_syscall6(SYS_tgkill, real_tgid, real_tid, 0, 0, 0, 0);
    return r == 0 || r == -EPERM;
}

static bool vtid_table_contains_live(uint32_t real_tgid, uint32_t gen, uint32_t virt_tid) {
    for (int pass = 0; pass < 2; pass++) {
        for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
            uint32_t seq = 0;
            vtid_snap_t s;
            if (!vtid_slot_snapshot(i, &seq, &s)) continue;
            if (s.real_tgid != real_tgid || s.gen != gen || s.virt_tid != virt_tid) continue;
            if (real_thread_is_live((pid_t)s.real_tgid, (pid_t)s.real_tid)) return true;
            (void)vtid_slot_clear_if_seq(i, seq);
        }
    }
    return false;
}

static void vtid_clear_duplicates(const vtid_snap_t *want, int keep_i) {
    for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
        if (i == keep_i) continue;
        uint32_t seq = 0;
        vtid_snap_t s;
        if (!vtid_slot_snapshot(i, &seq, &s)) continue;
        if (s.real_tgid != want->real_tgid || s.real_tid != want->real_tid ||
            s.gen != want->gen || s.virt_tid == want->virt_tid) continue;
        (void)vtid_slot_clear_if_seq(i, seq);
    }
}

static bool vtid_map_store(pid_t real_tgid, pid_t real_tid, pid_t virt_tid, uint32_t gen) {
    if (real_tgid <= 0 || real_tid <= 0 || virt_tid <= 0) return false;
    vtid_snap_t want = {
        .real_tgid = (uint32_t)real_tgid,
        .real_tid = (uint32_t)real_tid,
        .virt_tid = (uint32_t)virt_tid,
        .gen = gen,
    };
    for (int pass = 0; pass < 4; pass++) {
        for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
            uint32_t seq = 0;
            vtid_snap_t s;
            if (!vtid_slot_snapshot(i, &seq, &s)) continue;
            if (s.real_tgid != want.real_tgid || s.real_tid != want.real_tid ||
                s.gen != want.gen) continue;
            if (s.virt_tid == want.virt_tid) {
                vtid_clear_duplicates(&want, i);
                return true;
            }
            if (vtid_slot_claim_seq(i, seq)) {
                vtid_slot_finish_write(i, seq, &want);
                vtid_clear_duplicates(&want, i);
                return true;
            }
        }
        for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
            uint32_t seq = 0;
            vtid_snap_t s;
            if (!vtid_slot_snapshot(i, &seq, &s)) continue;
            if (s.real_tgid == want.real_tgid && s.gen == want.gen) continue;
            if (vtid_slot_claim_seq(i, seq)) {
                vtid_slot_finish_write(i, seq, &want);
                return true;
            }
        }
        for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
            uint32_t seq_before = 0;
            if (!vtid_slot_claim_empty(i, &seq_before)) continue;
            vtid_slot_finish_write(i, seq_before, &want);
            return true;
        }
        for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
            uint32_t seq = 0;
            vtid_snap_t s;
            if (!vtid_slot_snapshot(i, &seq, &s)) continue;
            if (s.real_tgid != want.real_tgid || s.gen != want.gen) continue;
            if (real_thread_is_live((pid_t)s.real_tgid, (pid_t)s.real_tid)) continue;
            if (vtid_slot_claim_seq(i, seq)) {
                vtid_slot_finish_write(i, seq, &want);
                vtid_clear_duplicates(&want, i);
                return true;
            }
        }
    }
    return false;
}

static pid_t vtid_to_real_tid(pid_t vtid) {
    if (vtid <= 0 || is_passthrough() || !g_shm) return 0;
    pid_t real_tgid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    if (vtid == current_vpid()) return real_tgid;
    uint32_t gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    for (int pass = 0; pass < 2; pass++) {
        for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
            uint32_t seq = 0;
            vtid_snap_t s;
            if (!vtid_slot_snapshot(i, &seq, &s)) continue;
            if (s.real_tgid != (uint32_t)real_tgid || s.gen != gen ||
                s.virt_tid != (uint32_t)vtid) continue;
            if (real_thread_is_live((pid_t)s.real_tgid, (pid_t)s.real_tid)) {
                return (pid_t)s.real_tid;
            }
            (void)vtid_slot_clear_if_seq(i, seq);
            return 0;
        }
    }
    return 0;
}

static bool virtual_tid_is_known(pid_t tid) {
    if (tid <= 0 || is_passthrough() || !g_shm) return false;
    if (tid == current_vpid()) return true;
    return vtid_to_real_tid(tid) != 0;
}

static bool vfd_task_dir_stale(int fd) {
    if (is_passthrough()) return false;
    virtual_fd_kind_t kind = VFD_NONE;
    pid_t tid = 0;
    uint32_t gen = 0;
    if (!vfd_read(fd, &kind, &tid, &gen, NULL, 0) || kind != VFD_TASK_DIR) return false;
    if (gen != __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE)) return true;
    return !virtual_tid_is_known(tid);
}

static size_t vtid_table_live_for_process(uint32_t *out, size_t cap) {
    if (is_passthrough() || !g_shm) return 0;
    pid_t real_tgid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    uint32_t gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    size_t n = 0;
    for (int i = 0; i < MAX_TRACKED_VTIDS && n < cap; i++) {
        uint32_t seq = 0;
        vtid_snap_t s;
        if (!vtid_slot_snapshot(i, &seq, &s)) continue;
        if (s.real_tgid != (uint32_t)real_tgid || s.gen != gen) continue;
        if (!real_thread_is_live((pid_t)s.real_tgid, (pid_t)s.real_tid)) {
            (void)vtid_slot_clear_if_seq(i, seq);
            continue;
        }
        bool dup = false;
        for (size_t k = 0; k < n; k++) {
            if (out[k] == s.virt_tid) { dup = true; break; }
        }
        if (!dup) out[n++] = s.virt_tid;
    }
    return n;
}

static void vtid_thread_exit_cleanup(void) {
    if (is_passthrough() || !g_shm) return;
    pid_t real_tgid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    pid_t real_tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
    bool inherited_tls = (tls_vtid_real_tid != 0 && tls_vtid_real_tid != real_tid);
    if (!inherited_tls) {
        tls_vtid = 0;
        tls_vtid_real_tid = 0;
        tls_vtid_gen = 0;
    }
    if (real_tgid <= 0 || real_tid <= 0 || real_tid == real_tgid) return;
    uint32_t gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
        uint32_t seq = 0;
        vtid_snap_t s;
        if (!vtid_slot_snapshot(i, &seq, &s)) continue;
        if (s.real_tgid == (uint32_t)real_tgid && s.real_tid == (uint32_t)real_tid &&
            s.gen == gen) {
            (void)vtid_slot_clear_if_seq(i, seq);
        }
    }
}

static bool vtid_candidate_is_vpid(pid_t cand, pid_t vp) {
    if (!g_shm || cand <= 0) return true;
    if (cand == vp) return true;
    if (cand == (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED)) return true;
    if (cand == (pid_t)__atomic_load_n(&g_shm->vpid_alloc, __ATOMIC_RELAXED)) return true;
    if (cand == (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0)) return true;
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t u;
        u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (u.e.virt_pid != 0 && (pid_t)u.e.virt_pid == cand) return true;
    }
    return false;
}

static void release_virtual_tid(pid_t v, uint32_t gen) {
    if (v <= 0 || (uint64_t)v < TEAR_VTID_BASE || (uint64_t)v > TEAR_VTID_MAX) return;
    uint64_t next = ((uint64_t)v >= TEAR_VTID_MAX) ? TEAR_VTID_BASE : ((uint64_t)v + 1u);
    uint64_t cur = __atomic_load_n(&g_shm->vtid_alloc, __ATOMIC_RELAXED);
    if (cur == next) {
        uint64_t expected = cur;
        (void)__atomic_compare_exchange_n(&g_shm->vtid_alloc, &expected, (uint64_t)v,
                                          false, __ATOMIC_RELAXED, __ATOMIC_RELAXED);
    }
    for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
        uint32_t seq = 0;
        vtid_snap_t s;
        if (!vtid_slot_snapshot(i, &seq, &s)) continue;
        if (s.gen == gen && s.virt_tid == (uint32_t)v) {
            (void)vtid_slot_clear_if_seq(i, seq);
        }
    }
}

static pid_t allocate_virtual_tid(pid_t vp, uint32_t gen) {
    pid_t real_tgid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    for (int tries = 0; tries < 4096; tries++) {
        uint64_t cur = __atomic_load_n(&g_shm->vtid_alloc, __ATOMIC_RELAXED);
        uint64_t cand = (cur < TEAR_VTID_BASE || cur > TEAR_VTID_MAX) ? TEAR_VTID_BASE : cur;
        uint64_t next = (cand >= TEAR_VTID_MAX) ? TEAR_VTID_BASE : cand + 1u;
        uint64_t expected = cur;
        if (!__atomic_compare_exchange_n(&g_shm->vtid_alloc, &expected, next, false,
                                         __ATOMIC_RELAXED, __ATOMIC_RELAXED)) {
            continue;
        }
        if (vtid_candidate_is_vpid((pid_t)cand, vp)) continue;
        if (vtid_table_contains_live((uint32_t)real_tgid, gen, (uint32_t)cand)) continue;
        return (pid_t)cand;
    }
    for (uint64_t cand = TEAR_VTID_BASE; cand <= TEAR_VTID_MAX; cand++) {
        if (vtid_candidate_is_vpid((pid_t)cand, vp)) continue;
        if (!vtid_table_contains_live((uint32_t)real_tgid, gen, (uint32_t)cand)) {
            return (pid_t)cand;
        }
    }
    return 0;
}

static pid_t vtid_find_existing_for_thread(pid_t real_tgid, pid_t real_tid, uint32_t gen) {
    if (real_tgid <= 0 || real_tid <= 0) return 0;
    for (int pass = 0; pass < 2; pass++) {
        for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
            uint32_t seq = 0;
            vtid_snap_t s;
            if (!vtid_slot_snapshot(i, &seq, &s)) continue;
            if (s.real_tgid != (uint32_t)real_tgid || s.real_tid != (uint32_t)real_tid ||
                s.gen != gen) continue;
            if (real_thread_is_live((pid_t)s.real_tgid, (pid_t)s.real_tid)) {
                return (pid_t)s.virt_tid;
            }
            (void)vtid_slot_clear_if_seq(i, seq);
            return 0;
        }
    }
    return 0;
}

static pid_t current_vtid(void) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
    }
    uint32_t gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    pid_t real_tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
    if (__builtin_expect(tls_vtid != 0 && tls_vtid_gen == gen &&
                         tls_vtid_real_tid == real_tid, 1)) {
        return tls_vtid;
    }
    if (tls_is_main && tls_vtid_real_tid == real_tid) {
        pid_t vp = g_is_root_proc
            ? (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED)
            : g_my_vpid;
        if (vp > 0) {
            tls_vtid = vp;
            tls_vtid_gen = gen;
            return vp;
        }
    }
    pid_t real_pid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    if (real_tid > 0 && real_tid == real_pid) {
        pid_t vp = current_vpid();
        if (vp > 0) {
            tls_vtid = vp;
            tls_vtid_real_tid = real_tid;
            tls_vtid_gen = gen;
        }
        return vp;
    }
    pid_t vp = current_vpid();
    bool inherited_tls = (tls_vtid_real_tid != 0 && tls_vtid_real_tid != real_tid);
    pid_t existing = vtid_find_existing_for_thread(real_pid, real_tid, gen);
    if (existing > 0) {
        if (!inherited_tls) {
            tls_vtid = existing;
            tls_vtid_real_tid = real_tid;
            tls_vtid_gen = gen;
        }
        return existing;
    }
    pid_t v = allocate_virtual_tid(vp, gen);
    if (v <= 0) return 0;
    if (!inherited_tls) {
        tls_vtid = v;
        tls_vtid_real_tid = real_tid;
        tls_vtid_gen = gen;
    }
    (void)vtid_map_store(real_pid, real_tid, v, gen);
    return v;
}

static pid_t translate_vpid_to_real(pid_t pid) {
    if (is_passthrough()) return pid;
    pid_t my_vp = current_vpid();
    pid_t my_rp = g_cached_real_pid > 0
        ? g_cached_real_pid
        : (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    if (pid == my_vp) return my_rp;
    if (pid == -my_vp) return -my_rp;
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t u;
        u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (u.e.virt_pid != 0 && u.e.real_pid != 0) {
            pid_t vp = (pid_t)u.e.virt_pid;
            pid_t rp = (pid_t)u.e.real_pid;
            if (vp == pid) return rp;
            if (-vp == pid) return -rp;
        }
    }
    return pid;
}

// Virtual session and process-group identity: every known virtual process
// lives in the single session and process group led by the SHM root process,
// so both virtual ids are the root vpid (shm.vpid, default 4242). This mirrors
// getppid virtualization, where the root reports shm.vppid and children report
// their parent vpid: the root terms in TEAR_SHM are the canonical virtual
// identity anchors, never the host session or group leader.
static pid_t virtual_root_vpid(void) {
    return (pid_t)__atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED);
}

// Lazy liveness check for pid_map entries, in the same style as the
// register_pid_map slot reuse pass and the /proc readdir pid filter above:
// the shim does not trap wait4 and installs no SIGCHLD handler, so there is
// no event that clears an entry when a child dies. Instead, every query
// that resolves a mapped pid first checks the real pid with kill(real, 0);
// ESRCH means the process is gone (reaped, or dead and reaped by someone
// else), the stale entry is cleared in place, and the pid resolves as
// unknown. This also covers a warm reset that leaves dead entries from an
// earlier trial in the same SHM: they fail this check on first use and are
// cleared without needing a reset hook. Limits, stated plainly: a zombie
// (exited but not yet reaped) still passes kill(pid, 0), so it resolves as
// known until it is reaped, matching task existence rather than exit; and
// if the host reuses a dead child's real pid for an unrelated process
// before the next query, kill(pid, 0) cannot tell the two apart.
static bool det_real_pid_exists(pid_t real_pid) {
    if (real_pid <= 0) return false;
    return tear_raw_syscall6(SYS_kill, real_pid, 0, 0, 0, 0, 0) != -ESRCH;
}

static bool det_clear_pid_map_slot(int idx, uint64_t expected) {
    uint64_t cur = expected;
    return __atomic_compare_exchange_n((uint64_t *)&g_shm->pid_map[idx], &cur, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED);
}

// Resolve a caller supplied pid handle to its virtual and real pids.
// Two handle spellings are accepted for a mapped process: its virtual pid
// (returned by getpid in that process) and its real pid (returned by
// fork() and posix_spawn() in the parent, which this shim does not
// translate). Virtual matches win when a number is both a virtual pid and
// a different process's real pid, preserving the pre-existing meaning of
// virtual numbers. Map entries are validated for liveness as described
// above and cleared when stale. The root vpid and the root parent sentinel
// (shm.vppid) keep their existing virtual-only resolution when they have
// no live map entry, with real_out left 0 for the sentinel: callers that
// need a real target (pidfd_open) must reject that case.
// Returns true when the handle is known, with any requested outputs set.
static bool det_resolve_pid(pid_t pid, pid_t *virt_out, pid_t *real_out) {
    if (virt_out) *virt_out = 0;
    if (real_out) *real_out = 0;
    if (pid <= 0 || !g_shm) return false;
    pid_t my_vp = current_vpid();
    pid_t my_rp = g_cached_real_pid > 0
        ? g_cached_real_pid
        : (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    if (pid == my_vp) {
        if (virt_out) *virt_out = pid;
        if (real_out) *real_out = my_rp;
        return true;
    }
    bool stale_virtual_match = false;
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t u;
        u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (u.e.virt_pid == 0 || u.e.real_pid == 0 || (pid_t)u.e.virt_pid != pid) continue;
        if (det_real_pid_exists((pid_t)u.e.real_pid)) {
            if (virt_out) *virt_out = pid;
            if (real_out) *real_out = (pid_t)u.e.real_pid;
            return true;
        }
        stale_virtual_match = true;
        det_clear_pid_map_slot(i, u.u64);
    }
    // Real handle spellings, checked only after every virtual match above.
    if (pid == my_rp) {
        if (virt_out) *virt_out = my_vp;
        if (real_out) *real_out = my_rp;
        return true;
    }
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t u;
        u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (u.e.virt_pid == 0 || u.e.real_pid == 0 || (pid_t)u.e.real_pid != pid) continue;
        if (det_real_pid_exists((pid_t)u.e.real_pid)) {
            if (virt_out) *virt_out = (pid_t)u.e.virt_pid;
            if (real_out) *real_out = pid;
            return true;
        }
        det_clear_pid_map_slot(i, u.u64);
    }
    if (!stale_virtual_match && pid == virtual_root_vpid()) {
        if (virt_out) *virt_out = pid;
        return true;
    }
    if (pid == (pid_t)__atomic_load_n(&g_shm->vppid, __ATOMIC_RELAXED)) {
        if (virt_out) *virt_out = pid;
        return true;
    }
    return false;
}

static bool is_known_virtual_pid(pid_t pid) {
    return det_resolve_pid(pid, NULL, NULL);
}

typedef struct {
    uint32_t size;
    uint32_t sched_policy;
    uint64_t sched_flags;
    int32_t sched_nice;
    uint32_t sched_priority;
    uint64_t sched_runtime;
    uint64_t sched_deadline;
    uint64_t sched_period;
    uint32_t sched_util_min;
    uint32_t sched_util_max;
} tear_sched_attr_t;
_Static_assert(sizeof(tear_sched_attr_t) == 56, "tear_sched_attr_t must match struct sched_attr layout");

static long det_getsid(pid_t pid) {
    if (is_passthrough()) return tear_raw_syscall6(SYS_getsid, pid, 0, 0, 0, 0, 0);
    if (pid == 0) return virtual_root_vpid();
    if (pid < 0 || !is_known_virtual_pid(pid)) return -ESRCH;
    return virtual_root_vpid();
}

static long det_getpgid(pid_t pid) {
    if (is_passthrough()) return tear_raw_syscall6(SYS_getpgid, pid, 0, 0, 0, 0, 0);
    if (pid == 0) return virtual_root_vpid();
    if (pid < 0 || !is_known_virtual_pid(pid)) return -ESRCH;
    return virtual_root_vpid();
}

static long det_sched_getattr(pid_t pid, tear_sched_attr_t *attr, unsigned int size, unsigned int flags) {
    if (is_passthrough()) return tear_raw_syscall6(SYS_sched_getattr, pid, (long)attr, size, flags, 0, 0);
    // Kernel order (probed on host): argument validation yields EINVAL
    // before pid lookup. That covers a nonzero flags argument, a NULL
    // attr, a size below the legacy 48 byte struct, and a size above
    // PAGE_SIZE (4096 on x86_64, probed: an unknown pid with size 4097
    // returns EINVAL, not ESRCH, and size 8192 returns EINVAL). A negative
    // pid is also EINVAL, an unknown positive pid is ESRCH, and only then
    // does a bad destination pointer return EFAULT. getauxval reads the
    // auxv cached at process start, so it is safe to call from the seccomp
    // handler path as well as the libc wrapper.
    unsigned long page_size = getauxval(AT_PAGESZ);
    if (page_size == 0) page_size = 4096;
    if (flags != 0 || !attr || size < 48 || (unsigned long)size > page_size) return -EINVAL;
    if (pid < 0) return -EINVAL;
    if (pid != 0 && !is_known_virtual_pid(pid) && !virtual_tid_is_known(pid)) return -ESRCH;
    tear_sched_attr_t a;
    memset(&a, 0, sizeof(a));
    a.size = size < sizeof(a) ? size : (uint32_t)sizeof(a);
    a.sched_policy = 0; // SCHED_OTHER on the single virtual CPU
    size_t copy_len = size < sizeof(a) ? size : sizeof(a);
    // Fault guard around the destination copy, as in the clock and random
    // fills: the syscall path was already covered by the whole handler
    // guard in sigsys_handler, but the libc wrapper reaches this memcpy
    // with no guard and a bad destination killed the process. This fill
    // holds no spinlock, so no unlock is needed on the fault path.
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        return -EFAULT;
    }
    memcpy(attr, &a, copy_len);
    tls_fault_guard = prev_guard;
    return 0;
}

static long det_pidfd_open(pid_t pid, unsigned int flags) {
    if (is_passthrough()) return tear_raw_syscall6(SYS_pidfd_open, pid, flags, 0, 0, 0, 0);
    // Unlike getsid/getpgid/sched_getattr, pidfd_open does not accept 0 as
    // the calling process: the host kernel returns EINVAL for pid <= 0.
    if (pid <= 0) return -EINVAL;
    // Require a resolved, live mapping before opening a host pidfd.
    // translate_vpid_to_real falls back to its argument on a miss, so using
    // it here would open a host process for an unmapped virtual pid:
    // pidfd_open(1) opened host pid 1 instead of failing. det_resolve_pid
    // accepts both the virtual pid and the real pid returned by fork() to
    // the parent, validates the mapped real pid is still alive, clears
    // stale entries, and leaves real_pid 0 for the virtual parent sentinel,
    // which has no real process to open.
    pid_t virt_pid = 0;
    pid_t real_pid = 0;
    if (!det_resolve_pid(pid, &virt_pid, &real_pid) || real_pid <= 0) return -ESRCH;
    return tear_raw_syscall6(SYS_pidfd_open, real_pid, flags, 0, 0, 0, 0);
}

static bool real_pid_alive_raw(pid_t pid) {
    if (pid <= 0) return false;
    return tear_raw_syscall6(SYS_kill, pid, 0, 0, 0, 0, 0) != -ESRCH;
}

static pid_t resolve_task_handle(pid_t pid, bool allow_real) {
    if (pid == 0) return 0;
    if (pid < 0) return -ESRCH;
    if (is_passthrough()) return pid;
    pid_t real_tgid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    pid_t my_vp = current_vpid();
    if (pid == my_vp) return real_tgid;
    pid_t raw_tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
    if (allow_real && (pid == real_tgid || pid == raw_tid)) return pid;
    uint32_t gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    if (allow_real) {
        for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
            uint32_t seq = 0;
            vtid_snap_t s;
            if (!vtid_slot_snapshot(i, &seq, &s)) continue;
            if (s.real_tgid == (uint32_t)real_tgid && s.gen == gen &&
                s.real_tid == (uint32_t)pid &&
                real_thread_is_live((pid_t)s.real_tgid, (pid_t)s.real_tid)) {
                return pid;
            }
        }
        for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
            tear_pid_map_u64_t u;
            u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
            if (u.e.real_pid == (uint32_t)pid && real_pid_alive_raw(pid)) return pid;
        }
    }
    pid_t vt = vtid_to_real_tid(pid);
    if (vt > 0) return vt;
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t u;
        u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (u.e.virt_pid == (uint32_t)pid && u.e.real_pid != 0 &&
            real_pid_alive_raw((pid_t)u.e.real_pid)) {
            return (pid_t)u.e.real_pid;
        }
    }
    if (!allow_real) return -ESRCH;
    if (tear_raw_syscall6(SYS_tgkill, real_tgid, pid, 0, 0, 0, 0) == 0) return pid;
    return -ESRCH;
}

static pid_t resolve_process_handle(pid_t pid, bool allow_real) {
    if (pid == 0) return 0;
    if (pid < 0) return -ESRCH;
    if (is_passthrough()) return pid;
    pid_t real_tgid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    if (pid == current_vpid()) return real_tgid;
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t u;
        u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (u.e.virt_pid == (uint32_t)pid && u.e.real_pid != 0 &&
            real_pid_alive_raw((pid_t)u.e.real_pid)) {
            return (pid_t)u.e.real_pid;
        }
    }
    if (!allow_real) return -ESRCH;
    if (pid == real_tgid) return pid;
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        tear_pid_map_u64_t u;
        u.u64 = __atomic_load_n((uint64_t *)&g_shm->pid_map[i], __ATOMIC_ACQUIRE);
        if (u.e.real_pid == (uint32_t)pid && real_pid_alive_raw(pid)) return pid;
    }
    return -ESRCH;
}

static long det_kill(pid_t pid, int sig) {
    if (is_passthrough()) return tear_raw_syscall6(SYS_kill, pid, sig, 0, 0, 0, 0);
    if (pid > 0) {
        pid_t rp = resolve_process_handle(pid, true);
        if (rp < 0) rp = resolve_task_handle(pid, true);
        if (rp < 0) return rp;
        pid = rp;
    } else if (pid < 0) {
        pid = translate_vpid_to_real(pid);
    }
    return tear_raw_syscall6(SYS_kill, pid, sig, 0, 0, 0, 0);
}

static long resolve_tgkill_pair(pid_t tgid, pid_t tid, pid_t *real_tgid, pid_t *real_tid) {
    if (is_passthrough() || tgid <= 0 || tid <= 0) {
        *real_tgid = tgid;
        *real_tid = tid;
        return 0;
    }
    pid_t rtg = resolve_process_handle(tgid, true);
    if (rtg < 0) return rtg;
    pid_t rti = resolve_task_handle(tid, true);
    if (rti < 0) return rti;
    *real_tgid = rtg;
    *real_tid = rti;
    return 0;
}

static long resolve_priority_who(int which, pid_t who, pid_t *out) {
    if (is_passthrough()) { *out = who; return 0; }
    if (which == PRIO_PROCESS) {
        if (who == 0) { *out = 0; return 0; }
        pid_t r = resolve_task_handle(who, true);
        if (r < 0) return r;
        *out = r;
        return 0;
    }
    if (which == PRIO_PGRP) {
        if (who == 0) { *out = 0; return 0; }
        if ((pid_t)who == virtual_root_vpid()) {
            long g = tear_raw_syscall6(SYS_getpgid, 0, 0, 0, 0, 0, 0);
            if (g < 0) return g;
            *out = (pid_t)g;
            return 0;
        }
        return -ESRCH;
    }
    *out = who;
    return 0;
}

static long resolve_ioprio_who(int which, pid_t who, pid_t *out) {
    if (is_passthrough()) { *out = who; return 0; }
    if (which == 1 /* IOPRIO_WHO_PROCESS */) {
        if (who == 0) { *out = 0; return 0; }
        pid_t r = resolve_task_handle(who, true);
        if (r < 0) return r;
        *out = r;
        return 0;
    }
    if (which == 2 /* IOPRIO_WHO_PGRP */) {
        if (who == 0) { *out = 0; return 0; }
        if ((pid_t)who == virtual_root_vpid()) {
            long g = tear_raw_syscall6(SYS_getpgid, 0, 0, 0, 0, 0, 0);
            if (g < 0) return g;
            *out = (pid_t)g;
            return 0;
        }
        return -ESRCH;
    }
    *out = who;
    return 0;
}

static pid_t resolve_sched_pid(pid_t pid) {
    if (pid < 0) return -EINVAL;
    return resolve_task_handle(pid, true);
}

static long do_sched_getaffinity(pid_t pid, size_t cpusetsize, cpu_set_t *mask) {
    pid_t rp = resolve_sched_pid(pid);
    if (rp < 0) return rp;
    if (!is_passthrough() && g_spoof_1cpu && mask && cpusetsize >= 8) {
        sigjmp_buf jb;
        sigjmp_buf *volatile prev_guard = tls_fault_guard;
        tls_fault_guard = &jb;
        if (_setjmp(jb) != 0) {
            tls_fault_guard = prev_guard;
            return -EFAULT;
        }
        memset(mask, 0, cpusetsize);
        ((unsigned char *)mask)[0] = 1;
        tls_fault_guard = prev_guard;
        return 8;
    }
    return tear_raw_syscall6(SYS_sched_getaffinity, rp, (long)cpusetsize, (long)mask, 0, 0, 0);
}

// ---------------- Safe FUTEX_WAIT_BITSET Virtual Abstime Conversion ----------------
static long do_futex_wait_bitset(long a1, long a2, long a3, long a4, long a6) {
    uint32_t bitset = (uint32_t)a6;
    if (bitset == 0) return -EINVAL;
    const struct timespec *fts = (const struct timespec *)a4;
    if (fts->tv_sec < 0 || fts->tv_nsec < 0 || fts->tv_nsec >= 1000000000L) return -EINVAL;
    clockid_t clk = (a2 & FUTEX_CLOCK_REALTIME) ? CLOCK_REALTIME : CLOCK_MONOTONIC;
    __uint128_t abs_ns = (__uint128_t)(uint64_t)fts->tv_sec * 1000000000ULL + (uint64_t)fts->tv_nsec;
    uint64_t now_ns = v_clock_ns(clk);
    uint64_t rel_ns;
    if (abs_ns <= (__uint128_t)now_ns) {
        rel_ns = 1000000ULL; // 1ms sleep so frozen-clock background loops don't spin at 100% CPU
    } else {
        __uint128_t diff = abs_ns - (__uint128_t)now_ns;
        rel_ns = (diff > (__uint128_t)UINT64_MAX) ? UINT64_MAX : (uint64_t)diff;
    }
    int priv = (int)(a2 & FUTEX_PRIVATE_FLAG);
    long fr;
    if (bitset == FUTEX_BITSET_MATCH_ANY) {
        uint64_t sec = rel_ns / 1000000000ULL;
        if (sec > (uint64_t)INT32_MAX) sec = (uint64_t)INT32_MAX;
        struct timespec rts = { (time_t)sec, (long)(rel_ns % 1000000000ULL) };
        fr = tear_raw_syscall6(SYS_futex, a1, FUTEX_WAIT | priv, a3, (long)&rts, 0, 0);
    } else {
        struct timespec real_now = {0, 0};
        tear_raw_syscall6(SYS_clock_gettime, CLOCK_MONOTONIC, (long)&real_now, 0, 0, 0, 0);
        uint64_t add_sec = rel_ns / 1000000000ULL;
        if (add_sec > (uint64_t)INT32_MAX) add_sec = (uint64_t)INT32_MAX;
        uint64_t nsec = (uint64_t)real_now.tv_nsec + (rel_ns % 1000000000ULL);
        struct timespec real_abs = {
            real_now.tv_sec + (time_t)add_sec + (time_t)(nsec / 1000000000ULL),
            (long)(nsec % 1000000000ULL)
        };
        fr = tear_raw_syscall6(SYS_futex, a1, FUTEX_WAIT_BITSET | priv, a3, (long)&real_abs, 0, (long)bitset);
    }
    if (fr == -ETIMEDOUT && tls_is_runtime_daemon) {
        tls_daemon_clock_bump_ns += rel_ns + 1000000ULL;
    }
    return fr;
}

static long handle_adjtimex_common(struct timex *tx) {
    if (is_passthrough()) {
        return tear_raw_syscall6(SYS_adjtimex, (long)tx, 0, 0, 0, 0, 0);
    }
    if (!tx) return -EFAULT;
    if (tx->modes != 0) return -EPERM;
    CNT(cnt_seccomp_clock);
    CNT_MAIN_RT_CLK();
    uint64_t rt = v_real();
    memset(tx, 0, sizeof(*tx));
    tx->status = STA_PLL;
    tx->constant = 2;
    tx->precision = 1;
    tx->tolerance = 32768000;
    tx->tick = 10000;
    tx->time.tv_sec = (time_t)(rt / 1000000000ULL);
    tx->time.tv_usec = (suseconds_t)((rt / 1000ULL) % 1000000ULL);
    return TIME_OK;
}

static void sigsys_handler_body(int sig, siginfo_t *info, void *uctx) {
    (void)sig;
    if (info->si_code != 1 /* SYS_SECCOMP */) return;
    ucontext_t *uc = (ucontext_t *)uctx;
    long nr = info->si_syscall;
    if (__builtin_expect(getenv("TEAR_PROF_SC") != NULL, 0)) {
        static volatile uint64_t tot = 0;
        uint64_t t = __atomic_add_fetch(&tot, 1, __ATOMIC_RELAXED);
        if ((t % 5000) == 0) {
            char b[64]; int n = snprintf(b, sizeof(b), "[sc #%llu] nr=%ld\n", (unsigned long long)t, nr);
            tear_raw_syscall6(SYS_write, 2, (long)b, n, 0, 0, 0);
        }
    }
#if defined(__x86_64__)
    long a1 = uc->uc_mcontext.gregs[REG_RDI];
    long a2 = uc->uc_mcontext.gregs[REG_RSI];
    long a3 = uc->uc_mcontext.gregs[REG_RDX];
    long a4 = uc->uc_mcontext.gregs[REG_R10];
    long a5 = uc->uc_mcontext.gregs[REG_R8];
    long a6 = uc->uc_mcontext.gregs[REG_R9];
#elif defined(__aarch64__)
    long a1 = (long)uc->uc_mcontext.regs[0];
    long a2 = (long)uc->uc_mcontext.regs[1];
    long a3 = (long)uc->uc_mcontext.regs[2];
    long a4 = (long)uc->uc_mcontext.regs[3];
    long a5 = (long)uc->uc_mcontext.regs[4];
    long a6 = (long)uc->uc_mcontext.regs[5];
#endif
    long ret = -ENOSYS;

    if (__builtin_expect(g_passthrough_child, 0)) {
        if (nr != SYS_rt_sigaction && nr != SYS_rt_sigprocmask && nr != SYS_execve
#ifdef SYS_execveat
            && nr != SYS_execveat
#endif
#ifdef SYS_clone3
            && nr != SYS_clone3
#endif
        ) {
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
#if defined(__x86_64__)
            uc->uc_mcontext.gregs[REG_RAX] = ret;
#elif defined(__aarch64__)
            uc->uc_mcontext.regs[0] = (uint64_t)ret;
#endif
            return;
        }
    }

    switch (nr) {
        case SYS_io_uring_setup:
            ret = -ENOSYS;
            break;

        case SYS_rt_sigaction:
            if (a1 == SIGSYS) {
                if (a3 && a4) memset((void *)a3, 0, (size_t)a4);
                ret = 0;
            } else if (segv_owned() && a1 == SIGSEGV) {
                if (a3 && a4) memset((void *)a3, 0, (size_t)a4);
                ret = 0;
            } else if ((uintptr_t)a2 >= 0x1000 && (uintptr_t)a2 < (uintptr_t)-4096ULL && a4 == 8) {
                struct {
                    void (*ksa_handler)(int);
                    unsigned long ksa_flags;
                    void (*ksa_restorer)(void);
                    uint64_t ksa_mask;
                } ksa;
                memcpy(&ksa, (const void *)a2, sizeof(ksa));
                ksa.ksa_mask &= ~(1ULL << (SIGSYS - 1));
                if (segv_owned()) ksa.ksa_mask &= ~(1ULL << (SIGSEGV - 1));
                ret = tear_raw_syscall6(nr, a1, (long)&ksa, a3, a4, a5, a6);
            } else {
                ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            }
            break;

        case SYS_rt_sigprocmask: {
            if (a4 != 8) { ret = -EINVAL; break; }
            uint64_t cur;
            memcpy(&cur, &uc->uc_sigmask, 8);
            if (a3) memcpy((void *)a3, &cur, 8);
            if (a2) {
                uint64_t req;
                memcpy(&req, (const void *)a2, 8);
                if (a1 == SIG_BLOCK) cur |= req;
                else if (a1 == SIG_UNBLOCK) cur &= ~req;
                else if (a1 == SIG_SETMASK) cur = req;
                else { ret = -EINVAL; break; }
                uint64_t keep = (1ULL << (SIGKILL - 1)) | (1ULL << (SIGSTOP - 1)) | (1ULL << (SIGSYS - 1));
                if (segv_owned()) keep |= (1ULL << (SIGSEGV - 1));
                cur &= ~keep;
                memcpy(&uc->uc_sigmask, &cur, 8);
            }
            ret = 0;
            break;
        }

        case SYS_clock_gettime:
            CNT(cnt_seccomp_clock);
            ret = fill_det_clock((clockid_t)a1, (struct timespec *)a2);
            break;

        case SYS_clock_getres:
            ret = fill_det_clock_getres((clockid_t)a1, (struct timespec *)a2);
            break;

        case SYS_gettimeofday:
            CNT(cnt_seccomp_clock);
            ret = fill_det_gettimeofday((struct timeval *)a1, (void *)a2);
            break;

#ifdef SYS_time
        case SYS_time: {
            if (is_passthrough()) {
                ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
                break;
            }
            CNT(cnt_seccomp_clock);
            CNT_MAIN_RT_CLK();
            time_t s = (time_t)(v_real() / 1000000000ULL);
            if (a1) *(time_t *)a1 = s;
            ret = s;
            break;
        }
#endif

        case SYS_times: {
            if (a1) memset((void *)a1, 0, sizeof(struct tms));
            ret = (long)(100 + (v_real() - g_shm->epoch_ns) / 10000000ULL);
            break;
        }

        case SYS_getrandom:
            if (is_passthrough()) {
                ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
                break;
            }
            if (!det_getrandom_flags_valid((unsigned int)a3)) { ret = -EINVAL; break; }
            CNT(cnt_seccomp_rand);
            CNT_MAIN_RND();
            if ((size_t)a2 == 1 && ((unsigned int)a3 & 0x0001U /* GRND_NONBLOCK */) && !tls_is_main) {
                // BoringSSL/libc one-time getrandom() availability probe (CRYPTO_once):
                // do not shift the winning worker thread's deterministic RNG substream (R4-29).
                if (a1) *(uint8_t *)a1 = 0x5a;
                ret = 1;
                break;
            }
            ret = fill_det_random((void *)a1, (size_t)a2);
            break;

        case SYS_uname: {
            CNT(cnt_uname);
            struct utsname *u = (struct utsname *)a1;
            if (u) {
                memset(u, 0, sizeof(*u));
                strcpy(u->sysname, "Linux");
                strcpy(u->nodename, "tear-node");
                strcpy(u->release, "6.12.0-tear");
                strcpy(u->version, "#1 SMP DETERMINISTIC");
                strncpy(u->machine, g_uname_machine, sizeof(u->machine) - 1);
            }
            ret = 0;
            break;
        }

        case SYS_sysinfo: {
            struct sysinfo *si = (struct sysinfo *)a1;
            if (si) {
                memset(si, 0, sizeof(*si));
                uint64_t rt = v_real();
                uint64_t ep = __atomic_load_n(&g_shm->epoch_ns, __ATOMIC_SEQ_CST);
                si->uptime   = (long)((rt >= ep ? (rt - ep) : 0ULL) / 1000000000ULL);
                si->totalram = 8ULL * 1024 * 1024 * 1024;
                si->freeram  = 4ULL * 1024 * 1024 * 1024;
                si->procs    = 1;
                si->mem_unit = 1;
            }
            ret = 0;
            break;
        }

        case SYS_getrusage: {
            struct rusage *ru = (struct rusage *)a2;
            if (ru) {
                memset(ru, 0, sizeof(*ru));
                ru->ru_utime.tv_usec = 1000;
                ru->ru_maxrss = 65536;
            }
            ret = 0;
            break;
        }

        case SYS_sched_getaffinity:
            ret = do_sched_getaffinity((pid_t)a1, (size_t)a2, (cpu_set_t *)a3);
            break;

        case SYS_getcpu: {
            if (a1) *(unsigned *)a1 = 0;
            if (a2) *(unsigned *)a2 = 0;
            ret = 0;
            break;
        }

        case SYS_prctl: {
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (g_bun_pool_gate && a1 == PR_SET_NAME && a2) {
                const char *name = (const char *)a2;
                if (strncmp(name, "Bun Pool", 8) == 0) {
                    int idx = __atomic_fetch_add(&g_bun_pool_seen, 1, __ATOMIC_SEQ_CST);
                    if (idx > 0) {
                        mark_thread_settled();
                        while (1) {
                            tear_raw_syscall6(SYS_futex, (long)&g_park_forever, FUTEX_WAIT_PRIVATE, 0, 0, 0, 0);
                        }
                    }
                    ensure_futex_seccomp_tsync();
                    tls_is_pool0 = 1;
                    // Pin Bun Pool 0 to a fixed deterministic RNG substream so WebCrypto / crypto.subtle
                    // never depends on pthread creation order of unrelated runtime daemon threads (R4-01).
                    tls_thread_rng_tag = 0x42554e50ULL;
                    tls_bg_rng_counter = 0;
                    tls_bg_priv_counter = 0;
                    __atomic_store_n(&g_turn_submitted_pool_work, 1, __ATOMIC_SEQ_CST);
                    __atomic_store_n(&g_pool0_ready, 1, __ATOMIC_SEQ_CST);
                    mark_thread_settled();
                    while (!__atomic_load_n(&g_main_in_epoll, __ATOMIC_SEQ_CST)) {
                        tear_raw_syscall6(SYS_futex, (long)&g_main_in_epoll, FUTEX_WAIT_PRIVATE, 0, 0, 0, 0);
                    }
                } else {
                    if (strstr(name, "Signal Sender") != NULL ||
                        strstr(name, "ollector") != NULL ||
                        strcmp(name, "JSCWarmUp") == 0 ||
                        strcmp(name, "JITWorker") == 0 ||
                        strcmp(name, "mi-scavenger") == 0 ||
                        strncmp(name, "HeapHelper", 10) == 0 ||
                        strncmp(name, "GC", 2) == 0) {
                        tls_is_runtime_daemon = 1;
                    }
                    mark_thread_settled();
                }
            }
            break;
        }

        case SYS_futex: {
            int cmd = (int)(a2 & 0x7f);
            pid_t tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
            if (g_bun_pool_gate) {
                if (tid != g_main_tid && !tls_settled && (cmd == FUTEX_WAIT || cmd == FUTEX_WAIT_BITSET)) {
                    mark_thread_settled();
                }
                uint64_t pool_ua = __atomic_load_n(&g_bun_pool_uaddr, __ATOMIC_SEQ_CST);
                if (tid == g_main_tid && pool_ua != 0 && (uint64_t)a1 == pool_ua && (cmd == FUTEX_WAKE || cmd == FUTEX_WAKE_BITSET)) {
                    __atomic_store_n(&g_turn_submitted_pool_work, 1, __ATOMIC_SEQ_CST);
                    ret = 1;
                    break;
                }
                if (tls_is_pool0 && (cmd == FUTEX_WAIT || cmd == FUTEX_WAIT_BITSET)) {
                    __atomic_store_n(&g_bun_pool_uaddr, (uint64_t)a1, __ATOMIC_SEQ_CST);
                    uint32_t cur_val = *(volatile uint32_t *)a1;
                    if (cur_val != (uint32_t)a3) { ret = -EAGAIN; break; }
                    __atomic_add_fetch(&g_pool0_park_epoch, 1, __ATOMIC_SEQ_CST);
                    tear_raw_syscall6(SYS_futex, (long)&g_pool0_park_epoch, FUTEX_WAKE_PRIVATE, INT32_MAX, 0, 0, 0);
                    ret = (cmd == FUTEX_WAIT_BITSET && a4 != 0)
                        ? do_futex_wait_bitset(a1, a2, a3, a4, a6)
                        : tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
                    while (!__atomic_load_n(&g_main_in_epoll, __ATOMIC_SEQ_CST)) {
                        tear_raw_syscall6(SYS_futex, (long)&g_main_in_epoll, FUTEX_WAIT_PRIVATE, 0, 0, 0, 0);
                    }
                    break;
                }
            }
            // Timed futex wait on main thread (e.g. Atomics.wait(sab, 0, 0, 50)!)
            if (g_timer_mode == TIMER_IDLE && tid == g_main_tid && (cmd == FUTEX_WAIT || cmd == FUTEX_WAIT_BITSET) && a4 != 0) {
                uint32_t cur_val = *(volatile uint32_t *)a1;
                if (cur_val != (uint32_t)a3) { ret = -EAGAIN; break; }
                const struct timespec *fts = (const struct timespec *)a4;
                uint64_t wait_ns = (uint64_t)fts->tv_sec * 1000000000ULL + (uint64_t)fts->tv_nsec;
                if (cmd == FUTEX_WAIT_BITSET) {
                    clockid_t clk = (a2 & FUTEX_CLOCK_REALTIME) ? CLOCK_REALTIME : CLOCK_MONOTONIC;
                    uint64_t now = v_clock_ns(clk);
                    wait_ns = wait_ns > now ? (wait_ns - now) : 0;
                }
                if (g_idle_grace_ns > 0) {
                    struct timespec gts = { 0, (long)g_idle_grace_ns };
                    long r2 = tear_raw_syscall6(SYS_futex, a1, FUTEX_WAIT_PRIVATE, a3, (long)&gts, 0, 0);
                    if (r2 != -ETIMEDOUT) { ret = r2; break; }
                }
                tear_det_advance_ns(wait_ns);
                CNT(cnt_timers_fired);
                ret = -ETIMEDOUT;
                break;
            }
            if (cmd == FUTEX_WAIT_BITSET && a4 != 0) {
                ret = do_futex_wait_bitset(a1, a2, a3, a4, a6);
                break;
            }
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            break;
        }

#ifdef SYS_open
        case SYS_open:
            ret = intercept_special_open(AT_FDCWD, (const char *)a1, (int)a2, (mode_t)a3);
            break;
#endif
        case SYS_openat:
            ret = intercept_special_open((int)a1, (const char *)a2, (int)a3, (mode_t)a4);
            break;

        case SYS_write:
            __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret >= 0 && is_writefd((int)a1)) {
                set_dirtyfd((int)a1, true);
                record_fd_write((int)a1);
            }
            break;

        case SYS_writev:
            __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret >= 0 && is_writefd((int)a1)) {
                set_dirtyfd((int)a1, true);
                record_fd_write((int)a1);
            }
            break;

        case SYS_pwrite64:
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret >= 0) {
                if (is_shmfd((int)a1) && (off_t)a4 == (off_t)offsetof(tear_shm_t, epoch_ns)) {
                    __atomic_store_n(&g_shm->rng_counter, 0, __ATOMIC_SEQ_CST);
                    if (__atomic_exchange_n(&g_shm_pwrite_epoch_seen, 1, __ATOMIC_SEQ_CST) != 0) {
                        __atomic_fetch_add(&g_shm->trial_gen, 1, __ATOMIC_SEQ_CST);
                    }
                    reset_mono_trial_state();
                } else if (is_writefd((int)a1)) {
                    set_dirtyfd((int)a1, true);
                    record_fd_write((int)a1);
                }
            }
            break;

        case SYS_ftruncate:
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0 && is_writefd((int)a1)) {
                set_dirtyfd((int)a1, true);
                record_fd_write((int)a1);
            }
            break;

        case SYS_close: {
            int fd = (int)a1;
            if (is_dirtyfd(fd)) {
                record_fd_close(fd);
            }
            set_dirtyfd(fd, false);
            set_writefd(fd, false);
            set_shmfd(fd, false);
            set_randfd(fd, false);
            if (fd >= 0 && fd < MAX_VTIMERFDS) {
                spin_lock(&g_vtfd_lk);
                g_vtfd[fd].active = false;
                spin_unlock(&g_vtfd_lk);
            }
            close_dir_slot(fd);
            vfd_clear(fd);
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            break;
        }
#ifdef SYS_exit
        case SYS_exit:
            vtid_thread_exit_cleanup();
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            break;
#endif
#ifdef SYS_dup
        case SYS_dup: {
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret >= 0) {
                close_dir_slot((int)ret);
                vfd_copy_fd((int)a1, (int)ret);
            }
            break;
        }
#endif
#ifdef SYS_dup2
        case SYS_dup2: {
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret >= 0 && (int)a1 != (int)a2) {
                close_dir_slot((int)a2);
                vfd_copy_fd((int)a1, (int)a2);
            }
            break;
        }
#endif
#ifdef SYS_dup3
        case SYS_dup3: {
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret >= 0) {
                close_dir_slot((int)a2);
                vfd_copy_fd((int)a1, (int)a2);
            }
            break;
        }
#endif
#ifdef SYS_fcntl
        case SYS_fcntl: {
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret >= 0 && ((int)a2 == F_DUPFD
#ifdef F_DUPFD_CLOEXEC
                              || (int)a2 == F_DUPFD_CLOEXEC
#endif
                              )) {
                close_dir_slot((int)ret);
                vfd_copy_fd((int)a1, (int)ret);
            }
            break;
        }
#endif
#ifdef SYS_close_range
        case SYS_close_range: {
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0 && ((int)a3 & 4) == 0) {
                vfd_clear_range((unsigned int)a1, (unsigned int)a2);
                close_dir_slots_in_range((unsigned int)a1, (unsigned int)a2);
            }
            break;
        }
#endif

        case SYS_statx: {
            char mapped[PATH_MAX];
            const char *pth = (const char *)a2;
            int mp = virtual_proc_stat_path((int)a1, pth, (int)a3, mapped, sizeof(mapped));
            if (mp < 0) { ret = mp; break; }
            long path_arg = mp > 0 ? (long)mapped : a2;
            ret = tear_raw_syscall6(nr, a1, path_arg, a3, a4, a5, a6);
            if (ret == 0 && a5) apply_det_statx((int)a1, pth, (int)a3, (struct statx *)a5);
            break;
        }

#ifdef SYS_stat
        case SYS_stat: {
            char mapped[PATH_MAX];
            const char *pth = (const char *)a1;
            int mp = virtual_proc_stat_path(AT_FDCWD, pth, 0, mapped, sizeof(mapped));
            if (mp < 0) { ret = mp; break; }
            long path_arg = mp > 0 ? (long)mapped : a1;
            ret = tear_raw_syscall6(SYS_newfstatat, AT_FDCWD, path_arg, a2, 0, 0, 0);
            if (ret == 0 && a2) apply_det_stat(AT_FDCWD, pth, 0, (struct stat *)a2);
            break;
        }
#endif
#ifdef SYS_lstat
        case SYS_lstat: {
            char mapped[PATH_MAX];
            const char *pth = (const char *)a1;
            int mp = virtual_proc_stat_path(AT_FDCWD, pth, AT_SYMLINK_NOFOLLOW, mapped, sizeof(mapped));
            if (mp < 0) { ret = mp; break; }
            long path_arg = mp > 0 ? (long)mapped : a1;
            ret = tear_raw_syscall6(SYS_newfstatat, AT_FDCWD, path_arg, a2, AT_SYMLINK_NOFOLLOW, 0, 0);
            if (ret == 0 && a2) apply_det_stat(AT_FDCWD, pth, AT_SYMLINK_NOFOLLOW, (struct stat *)a2);
            break;
        }
#endif
        case SYS_newfstatat: {
            if ((a4 & AT_EMPTY_PATH) && (int)a1 >= 0 && vfd_task_dir_stale((int)a1)) {
                ret = -ENOENT;
                break;
            }
            char mapped[PATH_MAX];
            const char *pth = (const char *)a2;
            int mp = virtual_proc_stat_path((int)a1, pth, (int)a4, mapped, sizeof(mapped));
            if (mp < 0) { ret = mp; break; }
            long path_arg = mp > 0 ? (long)mapped : a2;
            ret = tear_raw_syscall6(nr, a1, path_arg, a3, a4, a5, a6);
            if (ret == 0 && a3) apply_det_stat((int)a1, pth, (int)a4, (struct stat *)a3);
            break;
        }

        case SYS_fstat:
            if (vfd_task_dir_stale((int)a1)) { ret = -ENOENT; break; }
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0 && a2) apply_det_stat((int)a1, NULL, AT_EMPTY_PATH, (struct stat *)a2);
            break;

        case SYS_utimensat: {
            struct timespec ts_override[2];
            const struct timespec *in_ts = (const struct timespec *)a3;
            uint64_t rt = v_real();
            bool set_atime = false, set_mtime = false;
            uint64_t target_atime_ns = rt, target_mtime_ns = rt;
            if (!in_ts) {
                ts_override[0].tv_sec = (time_t)(rt / 1000000000ULL);
                ts_override[0].tv_nsec = (long)(rt % 1000000000ULL);
                ts_override[1] = ts_override[0];
                set_atime = true;
                set_mtime = true;
                in_ts = ts_override;
            } else {
                ts_override[0] = in_ts[0];
                ts_override[1] = in_ts[1];
                if (ts_override[0].tv_nsec == UTIME_NOW) {
                    ts_override[0].tv_sec = (time_t)(rt / 1000000000ULL);
                    ts_override[0].tv_nsec = (long)(rt % 1000000000ULL);
                    set_atime = true;
                    target_atime_ns = rt;
                } else if (ts_override[0].tv_nsec != UTIME_OMIT) {
                    set_atime = true;
                    target_atime_ns = (uint64_t)ts_override[0].tv_sec * 1000000000ULL + (uint64_t)ts_override[0].tv_nsec;
                }
                if (ts_override[1].tv_nsec == UTIME_NOW) {
                    ts_override[1].tv_sec = (time_t)(rt / 1000000000ULL);
                    ts_override[1].tv_nsec = (long)(rt % 1000000000ULL);
                    set_mtime = true;
                    target_mtime_ns = rt;
                } else if (ts_override[1].tv_nsec != UTIME_OMIT) {
                    set_mtime = true;
                    target_mtime_ns = (uint64_t)ts_override[1].tv_sec * 1000000000ULL + (uint64_t)ts_override[1].tv_nsec;
                }
                in_ts = ts_override;
            }
            ret = tear_raw_syscall6(SYS_utimensat, a1, a2, (long)in_ts, a4, 0, 0);
            if (ret == 0 && (set_atime || set_mtime)) {
                struct stat st;
                long sr = a2 ? tear_raw_syscall6(SYS_newfstatat, a1, a2, (long)&st, (int)a4, 0, 0)
                             : tear_raw_syscall6(SYS_fstat, a1, (long)&st, 0, 0, 0, 0);
                if (sr == 0) {
                    uint64_t rmt = (uint64_t)st.st_mtim.tv_sec * 1000000000ULL + (uint64_t)st.st_mtim.tv_nsec;
                    uint64_t pino = g_fixed_ino ? 424242ULL : hash_stat_path((int)a1, (const char *)a2, a2 ? (int)a4 : AT_EMPTY_PATH);
                    spin_lock(&g_inode_lk);
                    uint64_t vino = (g_fixed_ino || pino == 0) ? pino : compute_virt_ino_locked(pino);
                    upsert_inode_locked(
                        (uint64_t)st.st_dev, (uint64_t)st.st_ino, rmt,
                        false, false, set_atime, target_atime_ns, set_mtime, target_mtime_ns,
                        (mode_t)(st.st_mode & S_IFMT), vino);
                    spin_unlock(&g_inode_lk);
                }
                if (a2 == 0) {
                    // Explicit futimens/futimesSync on fd: clear dirty bit so close(fd) won't clobber it.
                    set_dirtyfd((int)a1, false);
                }
            }
            break;
        }

        case SYS_statfs:
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0 && a2) apply_det_statfs((struct statfs *)a2);
            break;

        case SYS_fstatfs:
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0 && a2) apply_det_statfs((struct statfs *)a2);
            break;

        case SYS_getdents64:
            ret = handle_getdents64((int)a1, (void *)a2, (size_t)a3);
            break;

#ifdef SYS_readlink
        case SYS_readlink:
            ret = handle_readlinkat(AT_FDCWD, (const char *)a1, (char *)a2, (size_t)a3);
            break;
#endif
        case SYS_readlinkat:
            ret = handle_readlinkat((int)a1, (const char *)a2, (char *)a3, (size_t)a4);
            break;

#ifdef SYS_unlink
        case SYS_unlink:
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0) bump_path_gen_for_path(AT_FDCWD, (const char *)a1);
            break;
#endif
        case SYS_unlinkat:
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0) bump_path_gen_for_path((int)a1, (const char *)a2);
            break;

#ifdef SYS_rmdir
        case SYS_rmdir:
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0) bump_path_gen_for_path(AT_FDCWD, (const char *)a1);
            break;
#endif
#ifdef SYS_link
        case SYS_link:
            if (is_blocked_unix_socket_link(AT_FDCWD, (const char *)a1, AT_FDCWD, (const char *)a2, 0)) {
                ret = -EACCES;
                break;
            }
            __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
            ret = tear_raw_syscall6(nr, a1, a2, 0, 0, 0, 0);
            break;
#endif
#ifdef SYS_linkat
        case SYS_linkat:
            if (is_blocked_unix_socket_link((int)a1, (const char *)a2, (int)a3, (const char *)a4, (int)a5)) {
                ret = -EACCES;
                break;
            }
            __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, 0);
            break;
#endif
#ifdef SYS_rename
        case SYS_rename:
            if (is_blocked_unix_socket_rename(AT_FDCWD, (const char *)a1, AT_FDCWD, (const char *)a2)) {
                ret = -EACCES;
                break;
            }
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0) {
                bump_path_gen_for_path(AT_FDCWD, (const char *)a1);
                bump_path_gen_for_path(AT_FDCWD, (const char *)a2);
            }
            break;
#endif
#ifdef SYS_renameat
        case SYS_renameat:
            if (is_blocked_unix_socket_rename((int)a1, (const char *)a2, (int)a3, (const char *)a4)) {
                ret = -EACCES;
                break;
            }
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0) {
                bump_path_gen_for_path((int)a1, (const char *)a2);
                bump_path_gen_for_path((int)a3, (const char *)a4);
            }
            break;
#endif
#ifdef SYS_renameat2
        case SYS_renameat2:
            if (is_blocked_unix_socket_rename((int)a1, (const char *)a2, (int)a3, (const char *)a4)) {
                ret = -EACCES;
                break;
            }
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret == 0) {
                bump_path_gen_for_path((int)a1, (const char *)a2);
                bump_path_gen_for_path((int)a3, (const char *)a4);
            }
            break;
#endif

        case SYS_nanosleep:
            ret = handle_nanosleep_common(CLOCK_MONOTONIC, 0, (const struct timespec *)a1, (struct timespec *)a2);
            break;

        case SYS_clock_nanosleep: {
            long r = handle_nanosleep_common((clockid_t)a1, (int)a2, (const struct timespec *)a3, (struct timespec *)a4);
            ret = r;
            break;
        }

        case SYS_timerfd_create:
            ret = handle_timerfd_create((int)a1, (int)a2);
            break;

        case SYS_timerfd_settime:
            ret = handle_timerfd_settime((int)a1, (int)a2, (const struct itimerspec *)a3, (struct itimerspec *)a4);
            break;

        case SYS_timerfd_gettime:
            ret = handle_timerfd_gettime((int)a1, (struct itimerspec *)a2);
            break;

#ifdef SYS_epoll_wait
        case SYS_epoll_wait: {
            pid_t tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
            int tms = (int)a4;
            ret = handle_epoll_unified(tid, (int)a1, (struct epoll_event *)a2, (int)a3,
                                       tms < 0, tms < 0 ? 0 : (uint64_t)tms * 1000000ULL, NULL, 0);
            break;
        }
#endif
        case SYS_epoll_pwait: {
            pid_t tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
            int tms = (int)a4;
            ret = handle_epoll_unified(tid, (int)a1, (struct epoll_event *)a2, (int)a3,
                                       tms < 0, tms < 0 ? 0 : (uint64_t)tms * 1000000ULL, (const sigset_t *)a5, (size_t)a6);
            break;
        }
#ifdef SYS_epoll_pwait2
        case SYS_epoll_pwait2: {
            pid_t tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
            const struct timespec *ts = (const struct timespec *)a4;
            if (getenv("TEAR_DBG_PW2") && ts) {
                char b[128]; int n = snprintf(b, sizeof(b), "[pw2] sec=%lld nsec=%ld\n", (long long)ts->tv_sec, ts->tv_nsec);
                tear_raw_syscall6(SYS_write, 2, (long)b, n, 0, 0, 0);
            }
            bool inf = (ts == NULL);
            uint64_t tns = inf ? 0 : ((uint64_t)ts->tv_sec * 1000000000ULL + (uint64_t)ts->tv_nsec);
            ret = handle_epoll_unified(tid, (int)a1, (struct epoll_event *)a2, (int)a3,
                                       inf, tns, (const sigset_t *)a5, (size_t)a6);
            break;
        }
#endif

#ifdef SYS_poll
        case SYS_poll: {
            int tms = (int)a3;
            ret = handle_ppoll_unified((struct pollfd *)a1, (nfds_t)a2, tms < 0, tms < 0 ? 0 : (uint64_t)tms * 1000000ULL, NULL, 0);
            break;
        }
#endif
        case SYS_ppoll: {
            const struct timespec *ts = (const struct timespec *)a3;
            bool inf = (ts == NULL);
            uint64_t tns = inf ? 0 : ((uint64_t)ts->tv_sec * 1000000000ULL + (uint64_t)ts->tv_nsec);
            ret = handle_ppoll_unified((struct pollfd *)a1, (nfds_t)a2, inf, tns, (const sigset_t *)a4, (size_t)a5);
            break;
        }

#ifdef SYS_select
        case SYS_select: {
            struct timeval *tv = (struct timeval *)a5;
            if (g_timer_mode != TIMER_OFF && tv) {
                uint64_t tns = (uint64_t)tv->tv_sec * 1000000000ULL + (uint64_t)tv->tv_usec * 1000ULL;
                struct timeval zero = {0, 0};
                ret = tear_raw_syscall6(SYS_select, a1, a2, a3, a4, (long)&zero, 0);
                if (ret == 0 && tns > 0 && g_timer_mode == TIMER_IDLE) {
                    tear_det_advance_ns(tns);
                    check_and_fire_vtimerfds();
                    CNT(cnt_timers_fired);
                    zero = (struct timeval){0, 0};
                    ret = tear_raw_syscall6(SYS_select, a1, a2, a3, a4, (long)&zero, 0);
                } else if (ret == 0 && tns > 0 && g_timer_mode == TIMER_EXTERNAL) {
                    uint64_t start_mono = v_mono();
                    uint64_t target_rt = v_real() + tns;
                    publish_next_timer_realtime(target_rt);
                    for (;;) {
                        struct timeval ms1 = {0, 1000};
                        ret = tear_raw_syscall6(SYS_select, a1, a2, a3, a4, (long)&ms1, 0);
                        if (ret != 0) break;
                        check_and_fire_vtimerfds();
                        if ((v_mono() - start_mono) >= tns) {
                            uint64_t exp_rt = target_rt;
                            __atomic_compare_exchange_n(&g_shm->next_timer_ns, &exp_rt, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED);
                            CNT(cnt_timers_fired);
                            break;
                        }
                    }
                }
            } else if (g_timer_mode != TIMER_OFF && !tv && a2 && a1 > 0) {
                int nfds = (int)a1;
                fd_set *rfds = (fd_set *)a2;
                bool has_vtfd = false;
                uint64_t min_delta = UINT64_MAX;
                int lim = nfds < MAX_VTIMERFDS ? nfds : MAX_VTIMERFDS;
                for (int fd = 0; fd < lim && fd < FD_SETSIZE; fd++) {
                    // FD_ISSET reads the user fd_set: keep it outside
                    // g_vtfd_lk so a bad pointer faults with no lock held.
                    if (!FD_ISSET(fd, rfds)) continue;
                    spin_lock(&g_vtfd_lk);
                    if (g_vtfd[fd].active) {
                        has_vtfd = true;
                        if (g_vtfd[fd].due_ns > 0) {
                            uint64_t now = v_clock_ns(g_vtfd[fd].clockid);
                            uint64_t d = g_vtfd[fd].due_ns > now ? (g_vtfd[fd].due_ns - now) : 0;
                            if (d < min_delta) min_delta = d;
                        }
                    }
                    spin_unlock(&g_vtfd_lk);
                }
                if (!has_vtfd) {
                    ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
                } else {
                    check_and_fire_vtimerfds();
                    if (g_timer_mode == TIMER_IDLE && min_delta != UINT64_MAX) {
                        if (min_delta > 0) tear_det_advance_ns(min_delta);
                        check_and_fire_vtimerfds();
                        struct timeval zero = {0, 0};
                        ret = tear_raw_syscall6(SYS_select, a1, a2, a3, a4, (long)&zero, 0);
                    } else {
                        fd_set orig_r, orig_w, orig_e;
                        if (a2) orig_r = *(fd_set *)a2;
                        if (a3) orig_w = *(fd_set *)a3;
                        if (a4) orig_e = *(fd_set *)a4;
                        for (;;) {
                            check_and_fire_vtimerfds();
                            recompute_vtimerfd_next_ns();
                            check_and_fire_swift_vtimers();
                            if (a2) *(fd_set *)a2 = orig_r;
                            if (a3) *(fd_set *)a3 = orig_w;
                            if (a4) *(fd_set *)a4 = orig_e;
                            struct timeval ms1 = {0, 1000};
                            ret = tear_raw_syscall6(SYS_select, a1, a2, a3, a4, (long)&ms1, 0);
                            if (ret != 0) break;
                        }
                    }
                }
            } else {
                ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            }
            break;
        }
#endif
        case SYS_pselect6: {
            struct timespec *ts = (struct timespec *)a5;
            struct { const void *ss; size_t ss_len; } ps_copy;
            uint64_t ps_safe_mask = 0;
            long ps_a6 = a6;
            if (a6) {
                memcpy(&ps_copy, (const void *)a6, sizeof(ps_copy));
                if (ps_copy.ss && ps_copy.ss_len == 8) {
                    memcpy(&ps_safe_mask, ps_copy.ss, 8);
                    ps_safe_mask &= ~(1ULL << (SIGSYS - 1));
                    if (segv_owned()) ps_safe_mask &= ~(1ULL << (SIGSEGV - 1));
                    ps_copy.ss = &ps_safe_mask;
                    ps_a6 = (long)&ps_copy;
                }
            }
            if (g_timer_mode != TIMER_OFF && ts) {
                uint64_t tns = (uint64_t)ts->tv_sec * 1000000000ULL + (uint64_t)ts->tv_nsec;
                struct timespec zero = {0, 0};
                ret = tear_raw_syscall6(SYS_pselect6, a1, a2, a3, a4, (long)&zero, ps_a6);
                if (ret == 0 && tns > 0 && g_timer_mode == TIMER_IDLE) {
                    tear_det_advance_ns(tns);
                    check_and_fire_vtimerfds();
                    CNT(cnt_timers_fired);
                    zero = (struct timespec){0, 0};
                    ret = tear_raw_syscall6(SYS_pselect6, a1, a2, a3, a4, (long)&zero, ps_a6);
                } else if (ret == 0 && tns > 0 && g_timer_mode == TIMER_EXTERNAL) {
                    uint64_t start_mono = v_mono();
                    uint64_t target_rt = v_real() + tns;
                    publish_next_timer_realtime(target_rt);
                    for (;;) {
                        struct timespec ms1 = {0, 1000000};
                        ret = tear_raw_syscall6(SYS_pselect6, a1, a2, a3, a4, (long)&ms1, ps_a6);
                        if (ret != 0) break;
                        check_and_fire_vtimerfds();
                        if ((v_mono() - start_mono) >= tns) {
                            uint64_t exp_rt = target_rt;
                            __atomic_compare_exchange_n(&g_shm->next_timer_ns, &exp_rt, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED);
                            CNT(cnt_timers_fired);
                            break;
                        }
                    }
                }
            } else if (g_timer_mode != TIMER_OFF && !ts && a2 && a1 > 0) {
                int nfds = (int)a1;
                fd_set *rfds = (fd_set *)a2;
                bool has_vtfd = false;
                uint64_t min_delta = UINT64_MAX;
                int lim = nfds < MAX_VTIMERFDS ? nfds : MAX_VTIMERFDS;
                for (int fd = 0; fd < lim && fd < FD_SETSIZE; fd++) {
                    // FD_ISSET reads the user fd_set: keep it outside
                    // g_vtfd_lk so a bad pointer faults with no lock held.
                    if (!FD_ISSET(fd, rfds)) continue;
                    spin_lock(&g_vtfd_lk);
                    if (g_vtfd[fd].active) {
                        has_vtfd = true;
                        if (g_vtfd[fd].due_ns > 0) {
                            uint64_t now = v_clock_ns(g_vtfd[fd].clockid);
                            uint64_t d = g_vtfd[fd].due_ns > now ? (g_vtfd[fd].due_ns - now) : 0;
                            if (d < min_delta) min_delta = d;
                        }
                    }
                    spin_unlock(&g_vtfd_lk);
                }
                if (!has_vtfd) {
                    ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, ps_a6);
                } else {
                    check_and_fire_vtimerfds();
                    if (g_timer_mode == TIMER_IDLE && min_delta != UINT64_MAX) {
                        if (min_delta > 0) tear_det_advance_ns(min_delta);
                        check_and_fire_vtimerfds();
                        struct timespec zero = {0, 0};
                        ret = tear_raw_syscall6(SYS_pselect6, a1, a2, a3, a4, (long)&zero, ps_a6);
                    } else {
                        fd_set orig_r, orig_w, orig_e;
                        if (a2) orig_r = *(fd_set *)a2;
                        if (a3) orig_w = *(fd_set *)a3;
                        if (a4) orig_e = *(fd_set *)a4;
                        for (;;) {
                            check_and_fire_vtimerfds();
                            recompute_vtimerfd_next_ns();
                            check_and_fire_swift_vtimers();
                            if (a2) *(fd_set *)a2 = orig_r;
                            if (a3) *(fd_set *)a3 = orig_w;
                            if (a4) *(fd_set *)a4 = orig_e;
                            struct timespec ms1 = {0, 1000000};
                            ret = tear_raw_syscall6(SYS_pselect6, a1, a2, a3, a4, (long)&ms1, ps_a6);
                            if (ret != 0) break;
                        }
                    }
                }
            } else {
                ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, ps_a6);
            }
            break;
        }

#ifdef SYS_adjtimex
        case SYS_adjtimex:
            ret = handle_adjtimex_common((struct timex *)a1);
            break;
#endif
#ifdef SYS_clock_adjtime
        case SYS_clock_adjtime:
            if (is_passthrough()) {
                ret = tear_raw_syscall6(nr, a1, a2, 0, 0, 0, 0);
            } else {
                ret = handle_adjtimex_common((struct timex *)a2);
            }
            break;
#endif
        case SYS_clock_settime:
        case SYS_settimeofday:
            ret = is_passthrough() ? tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6) : -EPERM;
            break;
        case SYS_timer_create:
        case SYS_timer_settime:
        case SYS_timer_gettime:
        case SYS_timer_delete:
        case SYS_setitimer:
            ret = is_passthrough() ? tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6) : -EPERM;
            break;
#ifdef SYS_alarm
        case SYS_alarm:
            ret = is_passthrough() ? tear_raw_syscall6(nr, a1, 0, 0, 0, 0, 0) : 0;
            break;
#endif
        case SYS_socket: {
            int dom = (int)a1;
            if (!is_passthrough() && effective_net_strict() >= 1 &&
                dom != AF_INET && dom != AF_INET6 && dom != AF_UNIX && dom != AF_NETLINK) {
                CNT(cnt_net_blocked);
                ret = -EACCES;
            } else {
                ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            }
            break;
        }

        case SYS_connect:
            ret = handle_connect((int)a1, (const struct sockaddr *)a2, (socklen_t)a3);
            break;

        case SYS_sendto:
            ret = handle_sendto((int)a1, (const void *)a2, (size_t)a3, (int)a4, (const struct sockaddr *)a5, (socklen_t)a6);
            break;

        case SYS_sendmsg:
            ret = handle_sendmsg((int)a1, (const struct msghdr *)a2, (int)a3);
            break;

#ifdef SYS_sendmmsg
        case SYS_sendmmsg:
            ret = handle_sendmmsg((int)a1, (struct mmsghdr *)a2, (unsigned int)a3, (int)a4);
            break;
#endif

        case SYS_execve:
            ret = handle_execve((const char *)a1, (char *const *)a2, (char *const *)a3);
            break;

#ifdef SYS_execveat
        case SYS_execveat:
            ret = handle_execve_common(true, (int)a1, (const char *)a2, (char *const *)a3, (char *const *)a4, (int)a5);
            break;
#endif
        case SYS_getpid:
            if (is_passthrough()) { ret = tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0); break; }
            ret = current_vpid();
            break;
#ifdef SYS_gettid
        case SYS_gettid:
            if (is_passthrough()) { ret = tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0); break; }
            ret = current_vtid();
            break;
#endif
        case SYS_getppid:
            if (is_passthrough()) { ret = tear_raw_syscall6(SYS_getppid, 0, 0, 0, 0, 0, 0); break; }
            ret = current_vppid();
            break;
#ifdef SYS_getsid
        case SYS_getsid:
            ret = det_getsid((pid_t)a1);
            break;
#endif
#ifdef SYS_getpgid
        case SYS_getpgid:
            ret = det_getpgid((pid_t)a1);
            break;
#endif
#ifdef SYS_sched_getattr
        case SYS_sched_getattr:
            ret = det_sched_getattr((pid_t)a1, (tear_sched_attr_t *)a2, (unsigned int)a3, (unsigned int)a4);
            break;
#endif
#ifdef SYS_sched_setattr
        case SYS_sched_setattr: {
            pid_t rp = resolve_sched_pid((pid_t)a1);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_sched_setaffinity
        case SYS_sched_setaffinity: {
            pid_t rp = resolve_sched_pid((pid_t)a1);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_sched_setparam
        case SYS_sched_setparam: {
            pid_t rp = resolve_sched_pid((pid_t)a1);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_sched_getparam
        case SYS_sched_getparam: {
            pid_t rp = resolve_sched_pid((pid_t)a1);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_sched_setscheduler
        case SYS_sched_setscheduler: {
            pid_t rp = resolve_sched_pid((pid_t)a1);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_sched_getscheduler
        case SYS_sched_getscheduler: {
            pid_t rp = resolve_sched_pid((pid_t)a1);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_sched_rr_get_interval
        case SYS_sched_rr_get_interval: {
            pid_t rp = resolve_sched_pid((pid_t)a1);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_getpriority
        case SYS_getpriority: {
            pid_t rwho = 0;
            long pr = resolve_priority_who((int)a1, (pid_t)a2, &rwho);
            if (pr < 0) ret = pr;
            else ret = tear_raw_syscall6(nr, a1, rwho, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_setpriority
        case SYS_setpriority: {
            pid_t rwho = 0;
            long pr = resolve_priority_who((int)a1, (pid_t)a2, &rwho);
            if (pr < 0) ret = pr;
            else ret = tear_raw_syscall6(nr, a1, rwho, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_ioprio_get
        case SYS_ioprio_get: {
            pid_t rwho = 0;
            long ir = resolve_ioprio_who((int)a1, (pid_t)a2, &rwho);
            if (ir < 0) ret = ir;
            else ret = tear_raw_syscall6(nr, a1, rwho, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_ioprio_set
        case SYS_ioprio_set: {
            pid_t rwho = 0;
            long ir = resolve_ioprio_who((int)a1, (pid_t)a2, &rwho);
            if (ir < 0) ret = ir;
            else ret = tear_raw_syscall6(nr, a1, rwho, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_process_vm_readv
        case SYS_process_vm_readv: {
            pid_t rp = resolve_task_handle((pid_t)a1, true);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_process_vm_writev
        case SYS_process_vm_writev: {
            pid_t rp = resolve_task_handle((pid_t)a1, true);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_migrate_pages
        case SYS_migrate_pages: {
            pid_t rp = resolve_task_handle((pid_t)a1, true);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_move_pages
        case SYS_move_pages: {
            pid_t rp = resolve_task_handle((pid_t)a1, true);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_prlimit64
        case SYS_prlimit64: {
            pid_t rp = resolve_task_handle((pid_t)a1, true);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_get_robust_list
        case SYS_get_robust_list: {
            pid_t rp = resolve_task_handle((pid_t)a1, true);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_kcmp
        case SYS_kcmp: {
            pid_t rp1 = resolve_task_handle((pid_t)a1, true);
            if (rp1 < 0) { ret = rp1; break; }
            pid_t rp2 = resolve_task_handle((pid_t)a2, true);
            if (rp2 < 0) { ret = rp2; break; }
            ret = tear_raw_syscall6(nr, rp1, rp2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_rt_sigqueueinfo
        case SYS_rt_sigqueueinfo: {
            pid_t rp = resolve_task_handle((pid_t)a1, true);
            if (rp < 0) ret = rp;
            else ret = tear_raw_syscall6(nr, rp, a2, a3, a4, a5, a6);
            break;
        }
#endif
#ifdef SYS_pidfd_open
        case SYS_pidfd_open:
            ret = det_pidfd_open((pid_t)a1, (unsigned int)a2);
            break;
#endif
        case SYS_kill:
            ret = det_kill((pid_t)a1, (int)a2);
            break;
        case SYS_tgkill: {
            pid_t rtg = 0, rti = 0;
            long tr = resolve_tgkill_pair((pid_t)a1, (pid_t)a2, &rtg, &rti);
            if (tr < 0) ret = tr;
            else ret = tear_raw_syscall6(SYS_tgkill, rtg, rti, a3, 0, 0, 0);
            break;
        }
        case SYS_tkill: {
            pid_t tid = (pid_t)a1;
            if (tid > 0 && !is_passthrough()) {
                pid_t rt = resolve_task_handle(tid, true);
                if (rt < 0) { ret = rt; break; }
                tid = rt;
            }
            ret = tear_raw_syscall6(SYS_tkill, tid, a2, 0, 0, 0, 0);
            break;
        }
#ifdef SYS_rt_tgsigqueueinfo
        case SYS_rt_tgsigqueueinfo: {
            pid_t rtg = 0, rti = 0;
            long tr = resolve_tgkill_pair((pid_t)a1, (pid_t)a2, &rtg, &rti);
            if (tr < 0) ret = tr;
            else ret = tear_raw_syscall6(SYS_rt_tgsigqueueinfo, rtg, rti, a3, a4, 0, 0);
            break;
        }
#endif
#ifdef SYS_clone3
        case SYS_clone3:
            // Return -ENOSYS so glibc posix_spawn/pthread_create falls back to clone() without CLONE_CLEAR_SIGHAND,
            // preserving our SIGSYS (seccomp) and SIGSEGV (TSC) handlers in vfork children.
            ret = -ENOSYS;
            break;
#endif
#ifdef SYS_fork
        case SYS_fork:
#endif
        case SYS_clone: {
            if (is_passthrough() || !g_shm) {
                ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
                break;
            }
            ensure_vpid();
            pid_t parent_vpid = current_vpid();
            pid_t assigned_vpid = tls_pending_fork_vpid != 0 ? tls_pending_fork_vpid : alloc_next_vpid();
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            if (ret > 0) {
                register_pid_map((pid_t)ret, assigned_vpid);
            } else if (ret == 0) {
                pid_t my_rp = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
                reset_fork_child_locks();
                g_is_root_proc = false;
                g_my_vpid = assigned_vpid;
                g_my_vppid = parent_vpid;
                register_pid_map(my_rp, assigned_vpid);
                __atomic_store_n(&g_cached_real_pid, my_rp, __ATOMIC_RELEASE);
                set_vtid_tls(my_rp, assigned_vpid);
            }
            break;
        }
        case SYS_getuid:
        case SYS_geteuid:
        case SYS_getgid:
        case SYS_getegid:
            if (is_passthrough()) { ret = tear_raw_syscall6(nr, 0, 0, 0, 0, 0, 0); break; }
            ret = 1000;
            break;

        default:
            ret = tear_raw_syscall6(nr, a1, a2, a3, a4, a5, a6);
            break;
    }

#if defined(__x86_64__)
    uc->uc_mcontext.gregs[REG_RAX] = ret;
#elif defined(__aarch64__)
    uc->uc_mcontext.regs[0] = (uint64_t)ret;
#endif
}

// Seccomp trap entry point: wraps the whole handler body in a _setjmp
// fault guard. Trapped syscalls run in user space here, so a bad user
// pointer anywhere in the body (the fill_det_clock/fill_det_random style
// stores and the other per-syscall fills) faults with SIGSEGV on this
// thread; the SIGSEGV handler longjmps back here and the syscall returns
// -EFAULT, matching the host kernel, instead of killing the process.
// Only synchronous hardware faults (SEGV_MAPERR/SEGV_ACCERR and kin)
// recover here: a user-generated SIGSEGV forwarded by this body (an
// explicit kill of self) chains to the app handler instead, so the kill
// returns 0 with the handler run once. rdtsc faults and faults outside
// this guard keep the existing TSC and app-handler chaining (see
// sigsegv_chain_or_die). Nested guards from the
// fill helpers restore this buffer as their previous guard. Lock audit for
// this longjmp: the clock and random fills hold no spinlock, so their inner
// guards suffice; the timerfd handlers take their own inner guard and
// unlock g_vtfd_lk on fault because their user accesses run under that
// lock; and the ppoll/select/pselect vtfd scans now read user memory
// outside g_vtfd_lk. A fault recovered here must never skip an unlock.
static void sigsys_handler(int sig, siginfo_t *info, void *uctx) {
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        ucontext_t *uc = (ucontext_t *)uctx;
#if defined(__x86_64__)
        uc->uc_mcontext.gregs[REG_RAX] = -EFAULT;
#elif defined(__aarch64__)
        uc->uc_mcontext.regs[0] = (uint64_t)(-EFAULT);
#endif
        return;
    }
    sigsys_handler_body(sig, info, uctx);
    tls_fault_guard = prev_guard;
}

// ---------------- Signal & pthread Interceptors ----------------
static int g_sigsys_installed = 0;

int sigaction(int sig, const struct sigaction *act, struct sigaction *old) {
    static int (*real_sa)(int, const struct sigaction *, struct sigaction *);
    if (!real_sa) real_sa = (int (*)(int, const struct sigaction *, struct sigaction *))dlsym(RTLD_NEXT, "sigaction");
    if (sig == SIGSYS && act && g_sigsys_installed) {
        if (old) memset(old, 0, sizeof(*old));
        return 0;
    }
    if (sig == SIGSEGV && act && segv_owned()) {
        if (old) {
            if (g_has_chained_sigsegv) *old = g_chained_sigsegv;
            else memset(old, 0, sizeof(*old));
        }
        g_chained_sigsegv = *act;
        g_has_chained_sigsegv = true;
        return 0;
    }
    if (act && (g_sigsys_installed || segv_owned())) {
        struct sigaction sa_copy = *act;
        if (g_sigsys_installed) sigdelset(&sa_copy.sa_mask, SIGSYS);
        if (segv_owned()) sigdelset(&sa_copy.sa_mask, SIGSEGV);
        return real_sa(sig, &sa_copy, old);
    }
    return real_sa(sig, act, old);
}

int sigprocmask(int how, const sigset_t *set, sigset_t *oldset) {
    static int (*real_spm)(int, const sigset_t *, sigset_t *);
    if (!real_spm) real_spm = (int (*)(int, const sigset_t *, sigset_t *))dlsym(RTLD_NEXT, "sigprocmask");
    if (set && (how == SIG_BLOCK || how == SIG_SETMASK) && (g_sigsys_installed || segv_owned())) {
        sigset_t copy = *set;
        if (g_sigsys_installed) sigdelset(&copy, SIGSYS);
        if (segv_owned()) sigdelset(&copy, SIGSEGV);
        return real_spm(how, &copy, oldset);
    }
    return real_spm(how, set, oldset);
}

int pthread_sigmask(int how, const sigset_t *set, sigset_t *oldset) {
    static int (*real_psm)(int, const sigset_t *, sigset_t *);
    if (!real_psm) real_psm = (int (*)(int, const sigset_t *, sigset_t *))dlsym(RTLD_NEXT, "pthread_sigmask");
    if (set && (how == SIG_BLOCK || how == SIG_SETMASK) && (g_sigsys_installed || segv_owned())) {
        sigset_t copy = *set;
        if (g_sigsys_installed) sigdelset(&copy, SIGSYS);
        if (segv_owned()) sigdelset(&copy, SIGSEGV);
        return real_psm(how, &copy, oldset);
    }
    return real_psm(how, set, oldset);
}

typedef struct {
    void *(*fn)(void *);
    void *arg;
    uint64_t rng_tag;
    pid_t vtid;
    uint32_t vtid_gen;
} thread_wrap_t;

// Track main-thread pthread_create child ordinals per start_routine module RVA so JS Worker
// ordinals 1..N are invariant to lazily-spawned runtime daemons (mi-scavenger, JSCWarmUp, Collector) (R4-29).
#define MAX_PTHREAD_RVA_SLOTS 64
typedef struct {
    uintptr_t rva;
    uint64_t seq;
} pthread_rva_slot_t;
static pthread_rva_slot_t g_pthread_rva_table[MAX_PTHREAD_RVA_SLOTS];
static tear_spin_t g_pthread_rva_lk = 0;

static void reset_fork_child_locks(void) {
    g_vpid_lk = 0;
    g_dir_lk = 0;
    g_inode_lk = 0;
    g_vtfd_lk = 0;
    g_swift_vt_lk = 0;
    g_pthread_rva_lk = 0;
    vfd_fork_reset_odd();
    for (int i = 0; i < MAX_TRACKED_VTIDS; i++) {
        __atomic_store_n(&g_tracked_vtids[i].meta, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_tracked_vtids[i].data, 0, __ATOMIC_RELAXED);
        __atomic_store_n(&g_tracked_vtids[i].seq, 0, __ATOMIC_RELEASE);
    }
}

static uint64_t alloc_main_child_rng_tag(void *(*start_routine)(void *)) {
    Dl_info di;
    uintptr_t rva = (dladdr((void *)start_routine, &di) && di.dli_fbase)
        ? ((uintptr_t)start_routine - (uintptr_t)di.dli_fbase)
        : (uintptr_t)start_routine;
    uint64_t seq = 0;
    spin_lock(&g_pthread_rva_lk);
    for (int i = 0; i < MAX_PTHREAD_RVA_SLOTS; i++) {
        if (g_pthread_rva_table[i].seq == 0) {
            g_pthread_rva_table[i].rva = rva;
            seq = g_pthread_rva_table[i].seq = 1;
            break;
        }
        if (g_pthread_rva_table[i].rva == rva) {
            seq = ++g_pthread_rva_table[i].seq;
            break;
        }
    }
    spin_unlock(&g_pthread_rva_lk);
    if (seq == 0) {
        seq = __atomic_add_fetch(&g_main_child_rng_seq, 1, __ATOMIC_SEQ_CST);
    }
    uint64_t tag = splitmix64_stateless((uint64_t)rva ^ 0x5043525641544147ULL, seq);
    return tag ? tag : 1ULL;
}

static void tear_thread_cleanup_handler(void *arg) {
    (void)arg;
    vtid_thread_exit_cleanup();
}

static void *tear_thread_entry(void *p) {
    thread_wrap_t *w = (thread_wrap_t *)p;
    void *(*fn)(void *) = w->fn;
    void *arg = w->arg;
    uint64_t rng_tag = w->rng_tag;
    pid_t vtid = w->vtid;
    uint32_t vtid_gen = w->vtid_gen;
    free(w);
    tls_thread_rng_tag = rng_tag;
    tls_bg_rng_gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    tls_bg_rng_counter = 0;
    tls_bg_priv_counter = 0;
    pid_t real_tgid = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    pid_t real_tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
    tls_vtid = vtid;
    tls_vtid_real_tid = real_tid;
    tls_vtid_gen = vtid_gen;
    if (vtid > 0) (void)vtid_map_store(real_tgid, real_tid, vtid, vtid_gen);
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    void *res = NULL;
    pthread_cleanup_push(tear_thread_cleanup_handler, NULL);
    res = fn(arg);
    pthread_cleanup_pop(1);
    mark_thread_settled();
    return res;
}

int pthread_create(pthread_t *thread, const pthread_attr_t *attr, void *(*start_routine)(void *), void *arg) {
    static int (*real_pc)(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *);
    if (!real_pc) real_pc = (int (*)(pthread_t *, const pthread_attr_t *, void *(*)(void *), void *))dlsym(RTLD_NEXT, "pthread_create");
    if (g_passthrough_child) {
        return real_pc(thread, attr, start_routine, arg);
    }
    if (g_bun_pool_gate) __atomic_add_fetch(&g_unsettled_threads, 1, __ATOMIC_SEQ_CST);
    thread_wrap_t *w = (thread_wrap_t *)malloc(sizeof(*w));
    if (!w) {
        if (g_bun_pool_gate) __atomic_sub_fetch(&g_unsettled_threads, 1, __ATOMIC_SEQ_CST);
        return EAGAIN;
    }
    pid_t vtid = 0;
    uint32_t vtid_gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    if (!is_passthrough() && g_shm) {
        vtid = allocate_virtual_tid(current_vpid(), vtid_gen);
    }
    w->fn = start_routine;
    w->arg = arg;
    w->rng_tag = tls_is_main
        ? alloc_main_child_rng_tag(start_routine)
        : (0x8000000000000000ULL | (uint64_t)__atomic_add_fetch(&g_bg_rng_tid_seq, 1, __ATOMIC_SEQ_CST));
    w->vtid = vtid;
    w->vtid_gen = vtid_gen;
    int rc = real_pc(thread, attr, tear_thread_entry, w);
    if (rc != 0) {
        if (vtid > 0) release_virtual_tid(vtid, vtid_gen);
        free(w);
        if (g_bun_pool_gate) __atomic_sub_fetch(&g_unsettled_threads, 1, __ATOMIC_SEQ_CST);
    }
    return rc;
}

int pthread_cond_timedwait(pthread_cond_t *cond, pthread_mutex_t *mutex, const struct timespec *abstime) {
    static int (*real_pctw)(pthread_cond_t *, pthread_mutex_t *, const struct timespec *);
    if (!real_pctw) real_pctw = (int (*)(pthread_cond_t *, pthread_mutex_t *, const struct timespec *))dlsym(RTLD_NEXT, "pthread_cond_timedwait");
    tls_in_sync_wait++;
    int rc = real_pctw(cond, mutex, abstime);
    tls_in_sync_wait--;
    return rc;
}

// ---------------- Find ld-linux.so .text bounds for execve survival ----------------
static void find_ldso_rx_bounds(uintptr_t *lo_out, uintptr_t *hi_out) {
    *lo_out = 0; *hi_out = 0;
    int fd = (int)tear_raw_syscall6(SYS_openat, AT_FDCWD, (long)"/proc/self/maps", O_RDONLY | O_CLOEXEC, 0, 0, 0);
    if (fd < 0) return;
    size_t cap = 131072;
    char *buf = (char *)tear_raw_syscall6(SYS_mmap, 0, (long)cap, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if ((long)buf < 0 && (long)buf >= -4095) {
        tear_raw_syscall6(SYS_close, fd, 0, 0, 0, 0, 0);
        return;
    }
    size_t total = 0;
    while (total + 1 < cap) {
        long n = tear_raw_syscall6(SYS_read, fd, (long)(buf + total), (long)(cap - 1 - total), 0, 0, 0);
        if (n <= 0) break;
        total += (size_t)n;
    }
    tear_raw_syscall6(SYS_close, fd, 0, 0, 0, 0, 0);
    buf[total] = '\0';
    char *line = buf;
    while (line && *line) {
        char *nl = strchr(line, '\n');
        if (nl) *nl = '\0';
        if (strstr(line, "/ld-linux") || strstr(line, "/ld-musl")) {
            uintptr_t s = strtoull(line, NULL, 16);
            char *dash = strchr(line, '-');
            uintptr_t e = dash ? strtoull(dash + 1, NULL, 16) : 0;
            if (s && e > s) {
                if (*lo_out == 0 || s < *lo_out) *lo_out = s;
                if (e > *hi_out) *hi_out = e;
            }
        }
        line = nl ? (nl + 1) : NULL;
    }
    tear_raw_syscall6(SYS_munmap, (long)buf, (long)cap, 0, 0, 0, 0);
}

// Installs the SIGSEGV handler that backs both the TSC emulator (x86_64)
// and the EFAULT fault guard, if the constructor did not already. The
// previously installed app handler (if any) is chained via
// sigsegv_chain_or_die, so genuine faults keep their old disposition.
static void ensure_segv_guard_handler(void) {
    if (g_segv_handler_installed) return;
    static int (*real_sa)(int, const struct sigaction *, struct sigaction *);
    if (!real_sa) real_sa = (int (*)(int, const struct sigaction *, struct sigaction *))dlsym(RTLD_NEXT, "sigaction");
    if (!real_sa) return;
    struct sigaction old_segv = {0};
    struct sigaction segv_sa = {0};
#if defined(__x86_64__)
    segv_sa.sa_sigaction = tsc_sigsegv_handler;
#else
    segv_sa.sa_sigaction = segv_fault_guard_handler;
#endif
    segv_sa.sa_flags = SA_SIGINFO | SA_NODEFER;
    sigemptyset(&segv_sa.sa_mask);
    if (real_sa(SIGSEGV, &segv_sa, &old_segv) == 0) {
        if (old_segv.sa_handler != SIG_DFL && old_segv.sa_handler != SIG_IGN) {
            g_chained_sigsegv = old_segv;
            g_has_chained_sigsegv = true;
        }
        g_segv_handler_installed = true;
    }
}

static void install_seccomp_trap(void) {
    // Check if an execve'd parent already installed our seccomp-bpf filter.
    long existing_seccomp = tear_raw_syscall6(SYS_prctl, PR_GET_SECCOMP, 0, 0, 0, 0, 0);
    if (existing_seccomp != 2) {
        const char *force_sc = getenv("TEAR_FORCE_SECCOMP");
        if (!force_sc || strcmp(force_sc, "1") != 0) {
            long pers = tear_raw_syscall6(SYS_personality, 0xffffffffUL, 0, 0, 0, 0, 0);
            if (pers < 0 || ((unsigned long)pers & ADDR_NO_RANDOMIZE) == 0) {
                return;
            }
        }
    }

    static int (*real_sa)(int, const struct sigaction *, struct sigaction *);
    if (!real_sa) real_sa = (int (*)(int, const struct sigaction *, struct sigaction *))dlsym(RTLD_NEXT, "sigaction");

    struct sigaction sa = {0};
    sa.sa_sigaction = sigsys_handler;
    sa.sa_flags = SA_SIGINFO | SA_NODEFER;
    sigemptyset(&sa.sa_mask);
    real_sa(SIGSYS, &sa, NULL);
    g_sigsys_installed = 1;
    ensure_segv_guard_handler();

    // Make sure SIGSYS is unblocked right now
    sigset_t unblk;
    sigemptyset(&unblk);
    sigaddset(&unblk, SIGSYS);
    if (segv_owned()) sigaddset(&unblk, SIGSEGV);
    pthread_sigmask(SIG_UNBLOCK, &unblk, NULL);

    // If we are an execve'd child process, our parent's seccomp-bpf filter is ALREADY installed
    // and ALREADY whitelists TEAR_TRAMPOLINE_PAGE + ld-linux.so! Do NOT stack redundant filters!
    if (existing_seccomp == 2) {
        return;
    }

    uintptr_t ldso_lo = 0, ldso_hi = 0;
    find_ldso_rx_bounds(&ldso_lo, &ldso_hi);
    g_ldso_lo = ldso_lo;
    g_ldso_hi = ldso_hi;

    uint32_t syscalls[128];
    size_t n_sc = 0;
#define ADD_SC(s) do { syscalls[n_sc++] = (uint32_t)(s); } while (0)
    ADD_SC(SYS_io_uring_setup);
    ADD_SC(SYS_rt_sigaction);
    ADD_SC(SYS_rt_sigprocmask);
    ADD_SC(SYS_clock_gettime);
    ADD_SC(SYS_clock_getres);
    ADD_SC(SYS_gettimeofday);
#ifdef SYS_time
    ADD_SC(SYS_time);
#endif
    ADD_SC(SYS_times);
    ADD_SC(SYS_getrandom);
    ADD_SC(SYS_uname);
    ADD_SC(SYS_sysinfo);
    ADD_SC(SYS_getrusage);
    ADD_SC(SYS_sched_getaffinity);
    ADD_SC(SYS_getcpu);
    ADD_SC(SYS_prctl);
#ifdef SYS_open
    ADD_SC(SYS_open);
#endif
    ADD_SC(SYS_openat);
    ADD_SC(SYS_write);
    ADD_SC(SYS_writev);
    ADD_SC(SYS_pwrite64);
    ADD_SC(SYS_ftruncate);
    ADD_SC(SYS_close);
#ifdef SYS_exit
    ADD_SC(SYS_exit);
#endif
#ifdef SYS_dup
    ADD_SC(SYS_dup);
#endif
#ifdef SYS_dup2
    ADD_SC(SYS_dup2);
#endif
#ifdef SYS_dup3
    ADD_SC(SYS_dup3);
#endif
#ifdef SYS_fcntl
    ADD_SC(SYS_fcntl);
#endif
#ifdef SYS_close_range
    ADD_SC(SYS_close_range);
#endif
    ADD_SC(SYS_statx);
#ifdef SYS_stat
    ADD_SC(SYS_stat);
#endif
#ifdef SYS_lstat
    ADD_SC(SYS_lstat);
#endif
    ADD_SC(SYS_newfstatat);
    ADD_SC(SYS_fstat);
    ADD_SC(SYS_utimensat);
    ADD_SC(SYS_statfs);
    ADD_SC(SYS_fstatfs);
    ADD_SC(SYS_getdents64);
#ifdef SYS_readlink
    ADD_SC(SYS_readlink);
#endif
    ADD_SC(SYS_readlinkat);
#ifdef SYS_unlink
    ADD_SC(SYS_unlink);
#endif
    ADD_SC(SYS_unlinkat);
#ifdef SYS_rmdir
    ADD_SC(SYS_rmdir);
#endif
#ifdef SYS_link
    ADD_SC(SYS_link);
#endif
#ifdef SYS_linkat
    ADD_SC(SYS_linkat);
#endif
#ifdef SYS_rename
    ADD_SC(SYS_rename);
#endif
#ifdef SYS_renameat
    ADD_SC(SYS_renameat);
#endif
#ifdef SYS_renameat2
    ADD_SC(SYS_renameat2);
#endif
    ADD_SC(SYS_nanosleep);
    ADD_SC(SYS_clock_nanosleep);
    ADD_SC(SYS_timerfd_create);
    ADD_SC(SYS_timerfd_settime);
    ADD_SC(SYS_timerfd_gettime);
#ifdef SYS_epoll_wait
    ADD_SC(SYS_epoll_wait);
#endif
    ADD_SC(SYS_epoll_pwait);
#ifdef SYS_epoll_pwait2
    ADD_SC(SYS_epoll_pwait2);
#endif
#ifdef SYS_poll
    ADD_SC(SYS_poll);
#endif
    ADD_SC(SYS_ppoll);
#ifdef SYS_select
    ADD_SC(SYS_select);
#endif
    ADD_SC(SYS_pselect6);
#ifdef SYS_adjtimex
    ADD_SC(SYS_adjtimex);
#endif
#ifdef SYS_clock_adjtime
    ADD_SC(SYS_clock_adjtime);
#endif
    ADD_SC(SYS_clock_settime);
    ADD_SC(SYS_settimeofday);
    ADD_SC(SYS_timer_create);
    ADD_SC(SYS_timer_settime);
    ADD_SC(SYS_timer_gettime);
    ADD_SC(SYS_timer_delete);
    ADD_SC(SYS_setitimer);
#ifdef SYS_alarm
    ADD_SC(SYS_alarm);
#endif
    ADD_SC(SYS_socket);
    ADD_SC(SYS_connect);
    ADD_SC(SYS_sendto);
    ADD_SC(SYS_sendmsg);
#ifdef SYS_sendmmsg
    ADD_SC(SYS_sendmmsg);
#endif
    ADD_SC(SYS_execve);
#ifdef SYS_execveat
    ADD_SC(SYS_execveat);
#endif
    ADD_SC(SYS_getpid);
#ifdef SYS_gettid
    ADD_SC(SYS_gettid);
#endif
    ADD_SC(SYS_getppid);
#ifdef SYS_getsid
    ADD_SC(SYS_getsid);
#endif
#ifdef SYS_getpgid
    ADD_SC(SYS_getpgid);
#endif
#ifdef SYS_sched_getattr
    ADD_SC(SYS_sched_getattr);
#endif
#ifdef SYS_sched_setattr
    ADD_SC(SYS_sched_setattr);
#endif
#ifdef SYS_sched_setaffinity
    ADD_SC(SYS_sched_setaffinity);
#endif
#ifdef SYS_sched_setparam
    ADD_SC(SYS_sched_setparam);
#endif
#ifdef SYS_sched_getparam
    ADD_SC(SYS_sched_getparam);
#endif
#ifdef SYS_sched_setscheduler
    ADD_SC(SYS_sched_setscheduler);
#endif
#ifdef SYS_sched_getscheduler
    ADD_SC(SYS_sched_getscheduler);
#endif
#ifdef SYS_sched_rr_get_interval
    ADD_SC(SYS_sched_rr_get_interval);
#endif
#ifdef SYS_getpriority
    ADD_SC(SYS_getpriority);
#endif
#ifdef SYS_setpriority
    ADD_SC(SYS_setpriority);
#endif
#ifdef SYS_ioprio_get
    ADD_SC(SYS_ioprio_get);
#endif
#ifdef SYS_ioprio_set
    ADD_SC(SYS_ioprio_set);
#endif
#ifdef SYS_process_vm_readv
    ADD_SC(SYS_process_vm_readv);
#endif
#ifdef SYS_process_vm_writev
    ADD_SC(SYS_process_vm_writev);
#endif
#ifdef SYS_migrate_pages
    ADD_SC(SYS_migrate_pages);
#endif
#ifdef SYS_move_pages
    ADD_SC(SYS_move_pages);
#endif
#ifdef SYS_prlimit64
    ADD_SC(SYS_prlimit64);
#endif
#ifdef SYS_get_robust_list
    ADD_SC(SYS_get_robust_list);
#endif
#ifdef SYS_kcmp
    ADD_SC(SYS_kcmp);
#endif
#ifdef SYS_rt_sigqueueinfo
    ADD_SC(SYS_rt_sigqueueinfo);
#endif
#ifdef SYS_pidfd_open
    ADD_SC(SYS_pidfd_open);
#endif
    ADD_SC(SYS_kill);
    ADD_SC(SYS_tgkill);
    ADD_SC(SYS_tkill);
#ifdef SYS_rt_tgsigqueueinfo
    ADD_SC(SYS_rt_tgsigqueueinfo);
#endif
#ifdef SYS_clone3
    ADD_SC(SYS_clone3);
#endif
#ifdef SYS_fork
    ADD_SC(SYS_fork);
#endif
    ADD_SC(SYS_getuid);
    ADD_SC(SYS_geteuid);
    ADD_SC(SYS_getgid);
    ADD_SC(SYS_getegid);
    g_futex_filter_installed = 1;
    ADD_SC(SYS_futex);
#undef ADD_SC

    struct sock_filter f[288];
    int k = 0;

    // 1. Check architecture
#if defined(__x86_64__)
    uint32_t expected_arch = AUDIT_ARCH_X86_64;
#elif defined(__aarch64__)
    uint32_t expected_arch = AUDIT_ARCH_AARCH64;
#endif
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, arch));
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, expected_arch, 1, 0);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

    // 2. Whitelist TEAR_TRAMPOLINE_PAGE [0x70007ea40000, 0x70007ea41000)
    uint32_t tramp_hi = (uint32_t)(TEAR_TRAMPOLINE_PAGE >> 32);
    uint32_t tramp_lo = (uint32_t)TEAR_TRAMPOLINE_PAGE;
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, instruction_pointer) + 4);
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, tramp_hi, 0, 3);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, instruction_pointer));
    f[k++] = (struct sock_filter)BPF_STMT(BPF_ALU | BPF_AND | BPF_K, 0xffff0000u);
    int j_tramp_allow = k++;

    // 3. Whitelist ld-linux.so .text [ldso_lo, ldso_hi) so execve'd children bootstrap cleanly!
    int j_ldso_allow = -1;
    if (ldso_lo && ldso_hi > ldso_lo && (ldso_lo >> 32) == (ldso_hi >> 32)) {
        uint32_t l_hi = (uint32_t)(ldso_lo >> 32);
        uint32_t l_lo = (uint32_t)ldso_lo;
        uint32_t l_end = (uint32_t)ldso_hi;
        f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, instruction_pointer) + 4);
        f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, l_hi, 0, 3);
        f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, instruction_pointer));
        f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, l_lo, 0, 1);
        j_ldso_allow = k++; // if ip_lo >= l_end -> fall through (0), else -> ALLOW!
        (void)l_end;
    }

    // 4. Match trapped syscalls
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, nr));
    // Special-case SYS_clone: trap ONLY fork-like clone (child_stack == 0 && !(flags & (CLONE_VM | CLONE_THREAD)))
    // so pthread_create / vfork / CLONE_VM callers with custom stacks are never trapped into SIGSYS.
    f[k++] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, SYS_clone, 0, 6);
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1]));
    int j_clone_stk_lo = k++;
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[1]) + 4);
    int j_clone_stk_hi = k++;
    f[k++] = (struct sock_filter)BPF_STMT(BPF_LD | BPF_W | BPF_ABS, offsetof(struct seccomp_data, args[0]));
    int j_clone_flags = k++;

    int sc_start = k;
    for (size_t i = 0; i < n_sc; i++) k++;
    int trap_idx = k;
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_TRAP);
    int allow_idx = k;
    f[k++] = (struct sock_filter)BPF_STMT(BPF_RET | BPF_K, SECCOMP_RET_ALLOW);

    // Patch forward jumps to allow_idx / trap_idx
    f[j_tramp_allow] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, tramp_lo, (uint8_t)(allow_idx - (j_tramp_allow + 1)), 0);
    if (j_ldso_allow >= 0) {
        f[j_ldso_allow] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JGE | BPF_K, (uint32_t)ldso_hi, 0, (uint8_t)(allow_idx - (j_ldso_allow + 1)));
    }
    f[j_clone_stk_lo] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, (uint8_t)(allow_idx - (j_clone_stk_lo + 1)));
    f[j_clone_stk_hi] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, 0, 0, (uint8_t)(allow_idx - (j_clone_stk_hi + 1)));
    f[j_clone_flags]  = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JSET | BPF_K, (uint32_t)(CLONE_VM | CLONE_THREAD), (uint8_t)(allow_idx - (j_clone_flags + 1)), (uint8_t)(trap_idx - (j_clone_flags + 1)));
    for (size_t i = 0; i < n_sc; i++) {
        int cur = sc_start + (int)i;
        uint8_t jt = (uint8_t)(trap_idx - (cur + 1));
        uint8_t jf = (i + 1 == n_sc) ? (uint8_t)(allow_idx - (cur + 1)) : 0;
        f[cur] = (struct sock_filter)BPF_JUMP(BPF_JMP | BPF_JEQ | BPF_K, syscalls[i], jt, jf);
    }

    struct sock_fprog prog = {
        .len    = (unsigned short)k,
        .filter = f,
    };
    tear_raw_syscall6(SYS_prctl, PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0, 0);
    tear_raw_syscall6(SYS_seccomp, SECCOMP_SET_MODE_FILTER, 0, (long)&prog, 0, 0, 0);
}

// ---------------- LD_PRELOAD Fast-Path Libc & Libm Overrides ----------------
int clock_gettime(clockid_t clk_id, struct timespec *tp) {
    uint64_t c = CNT(cnt_libc_clock);
    if (__builtin_expect(c == 100000, 0) && getenv("TEAR_DBG_SPIN")) {
        Dl_info di = {0};
        void *ra = __builtin_return_address(0);
        dladdr(ra, &di);
        char comm[32] = {0};
        prctl(PR_GET_NAME, comm, 0, 0, 0);
        char b[256];
        int n = snprintf(b, sizeof(b), "[spin] tid=%ld comm='%s' clk=%d ra=%p sym=%s+%lx\n",
            tear_raw_syscall6(SYS_gettid,0,0,0,0,0,0), comm, clk_id, ra,
            di.dli_sname ? di.dli_sname : "?", (unsigned long)((uintptr_t)ra - (uintptr_t)di.dli_saddr));
        tear_raw_syscall6(SYS_write, 2, (long)b, n, 0, 0, 0);
    }
    int r = fill_det_clock(clk_id, tp);
    if (r < 0) { errno = -r; return -1; }
    return 0;
}

int clock_getres(clockid_t clk_id, struct timespec *tp) {
    int r = fill_det_clock_getres(clk_id, tp);
    if (r < 0) { errno = -r; return -1; }
    return 0;
}

int gettimeofday(struct timeval *tv, void *tz) {
    CNT(cnt_libc_clock);
    int r = fill_det_gettimeofday(tv, tz);
    if (r < 0) { errno = -r; return -1; }
    return 0;
}

time_t time(time_t *tloc) {
    if (__builtin_expect(is_passthrough(), 0)) {
        struct timespec tp = {0, 0};
        tear_raw_syscall6(SYS_clock_gettime, CLOCK_REALTIME, (long)&tp, 0, 0, 0, 0);
        if (tloc) *tloc = tp.tv_sec;
        return tp.tv_sec;
    }
    CNT(cnt_libc_clock);
    CNT_MAIN_RT_CLK();
    time_t s = (time_t)(v_real() / 1000000000ULL);
    if (tloc) *tloc = s;
    return s;
}

ssize_t getrandom(void *buf, size_t buflen, unsigned int flags) {
    if (__builtin_expect(is_passthrough(), 0)) {
        long r = tear_raw_syscall6(SYS_getrandom, (long)buf, (long)buflen, flags, 0, 0, 0);
        if (r < 0) { errno = (int)(-r); return -1; }
        return (ssize_t)r;
    }
    if (!det_getrandom_flags_valid(flags)) { errno = EINVAL; return -1; }
    CNT(cnt_libc_rand);
    CNT_MAIN_RND();
    ssize_t r = fill_det_random(buf, buflen);
    if (r < 0) { errno = (int)(-r); return -1; }
    return r;
}

int getentropy(void *buf, size_t len) {
    if (len > 256) { errno = EIO; return -1; }
    if (__builtin_expect(is_passthrough(), 0)) {
        long r = tear_raw_syscall6(SYS_getrandom, (long)buf, (long)len, 0, 0, 0, 0);
        if (r < 0) { errno = (int)(-r); return -1; }
        return 0;
    }
    CNT(cnt_libc_rand);
    CNT_MAIN_RND();
    fill_det_random(buf, len);
    return 0;
}

pid_t getpid(void) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
    }
    return current_vpid();
}

pid_t gettid(void) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
    }
    return current_vtid();
}

pid_t getppid(void) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (pid_t)tear_raw_syscall6(SYS_getppid, 0, 0, 0, 0, 0, 0);
    }
    return current_vppid();
}

pid_t getsid(pid_t pid) {
    long r = det_getsid(pid);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (pid_t)r;
}

pid_t getpgid(pid_t pid) {
    long r = det_getpgid(pid);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (pid_t)r;
}

// glibc 2.44 <sched.h> declares sched_getattr and sched_setattr with
// struct sched_attr * (non-const) parameters. Declaring the tag here is
// compatible in both worlds: where the header already defined the struct
// this is a redundant forward declaration, and where it did not (older
// glibc) the tag stays incomplete and these wrappers never dereference it
// as struct sched_attr. The layout that is actually filled is the private
// tear_sched_attr_t above, reached by a cast through void *, so no
// header-provided layout is assumed. _GNU_SOURCE is defined at the top of
// this file before <sched.h>, which is what makes the glibc declarations
// visible there.
struct sched_attr;

int sched_getattr(pid_t pid, struct sched_attr *attr, unsigned int size, unsigned int flags) {
    long r = det_sched_getattr(pid, (tear_sched_attr_t *)(void *)attr, size, flags);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int pidfd_open(pid_t pid, unsigned int flags) {
    long r = det_pidfd_open(pid, flags);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (int)r;
}

int kill(pid_t pid, int sig) {
    long r = det_kill(pid, sig);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int tgkill(int tgid, int tid, int sig) {
    pid_t real_tgid = 0, real_tid = 0;
    long tr = resolve_tgkill_pair((pid_t)tgid, (pid_t)tid, &real_tgid, &real_tid);
    if (tr < 0) { errno = (int)(-tr); return -1; }
    long r = tear_raw_syscall6(SYS_tgkill, real_tgid, real_tid, sig, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int tkill(int tid, int sig) {
    pid_t real_tid = (pid_t)tid;
    if (real_tid > 0 && !is_passthrough()) {
        long tr = resolve_task_handle(real_tid, true);
        if (tr < 0) { errno = (int)(-tr); return -1; }
        real_tid = (pid_t)tr;
    }
    long r = tear_raw_syscall6(SYS_tkill, real_tid, sig, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int rt_tgsigqueueinfo(pid_t tgid, pid_t tid, int sig, siginfo_t *uinfo) {
    pid_t real_tgid = 0, real_tid = 0;
    long tr = resolve_tgkill_pair(tgid, tid, &real_tgid, &real_tid);
    if (tr < 0) { errno = (int)(-tr); return -1; }
    long r = tear_raw_syscall6(SYS_rt_tgsigqueueinfo, real_tgid, real_tid, sig, (long)uinfo, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int getpriority(__priority_which_t which, id_t who) {
    pid_t rwho = 0;
    long pr = resolve_priority_who((int)which, (pid_t)who, &rwho);
    if (pr < 0) { errno = (int)(-pr); return -1; }
    long r = tear_raw_syscall6(SYS_getpriority, (long)which, (long)rwho, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (int)r;
}

int setpriority(__priority_which_t which, id_t who, int prio) {
    pid_t rwho = 0;
    long pr = resolve_priority_who((int)which, (pid_t)who, &rwho);
    if (pr < 0) { errno = (int)(-pr); return -1; }
    long r = tear_raw_syscall6(SYS_setpriority, (long)which, (long)rwho, prio, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int ioprio_get(int which, int who) {
    pid_t rwho = 0;
    long ir = resolve_ioprio_who(which, (pid_t)who, &rwho);
    if (ir < 0) { errno = (int)(-ir); return -1; }
    long r = tear_raw_syscall6(SYS_ioprio_get, which, (long)rwho, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (int)r;
}

int ioprio_set(int which, int who, int ioprio) {
    pid_t rwho = 0;
    long ir = resolve_ioprio_who(which, (pid_t)who, &rwho);
    if (ir < 0) { errno = (int)(-ir); return -1; }
    long r = tear_raw_syscall6(SYS_ioprio_set, which, (long)rwho, ioprio, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

ssize_t process_vm_readv(pid_t pid, const struct iovec *local_iov, unsigned long liovcnt,
                         const struct iovec *remote_iov, unsigned long riovcnt,
                         unsigned long flags) {
    long rp = resolve_task_handle(pid, true);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_process_vm_readv, rp, (long)local_iov, (long)liovcnt,
                               (long)remote_iov, (long)riovcnt, (long)flags);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (ssize_t)r;
}

ssize_t process_vm_writev(pid_t pid, const struct iovec *local_iov, unsigned long liovcnt,
                          const struct iovec *remote_iov, unsigned long riovcnt,
                          unsigned long flags) {
    long rp = resolve_task_handle(pid, true);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_process_vm_writev, rp, (long)local_iov, (long)liovcnt,
                               (long)remote_iov, (long)riovcnt, (long)flags);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (ssize_t)r;
}

int execve(const char *pathname, char *const argv[], char *const envp[]) {
    static int (*real_execve)(const char *, char *const[], char *const[]);
    if (!real_execve) real_execve = (int (*)(const char *, char *const[], char *const[]))dlsym(RTLD_NEXT, "execve");
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    int r = real_execve(pathname, argv, envp);
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    return r;
}

int execv(const char *pathname, char *const argv[]) {
    static int (*real_execv)(const char *, char *const[]);
    if (!real_execv) real_execv = (int (*)(const char *, char *const[]))dlsym(RTLD_NEXT, "execv");
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    int r = real_execv(pathname, argv);
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    return r;
}

int execvp(const char *file, char *const argv[]) {
    static int (*real_execvp)(const char *, char *const[]);
    if (!real_execvp) real_execvp = (int (*)(const char *, char *const[]))dlsym(RTLD_NEXT, "execvp");
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    int r = real_execvp(file, argv);
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    return r;
}

int execvpe(const char *file, char *const argv[], char *const envp[]) {
    static int (*real_execvpe)(const char *, char *const[], char *const[]);
    if (!real_execvpe) real_execvpe = (int (*)(const char *, char *const[], char *const[]))dlsym(RTLD_NEXT, "execvpe");
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    int r = real_execvpe(file, argv, envp);
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    return r;
}

pid_t fork(void) {
    static pid_t (*real_fork)(void);
    if (!real_fork) real_fork = (pid_t (*)(void))dlsym(RTLD_NEXT, "fork");
    if (is_passthrough() || !g_shm) return real_fork();
    ensure_vpid();
    pid_t parent_vpid = current_vpid();
    pid_t assigned_vpid = alloc_next_vpid();
    tls_pending_fork_vpid = assigned_vpid;
    pid_t r = real_fork();
    int saved_err = errno;
    tls_pending_fork_vpid = 0;
    if (r > 0) {
        register_pid_map(r, assigned_vpid);
    } else if (r == 0) {
        pid_t my_rp = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
        reset_fork_child_locks();
        g_is_root_proc = false;
        g_my_vpid = assigned_vpid;
        g_my_vppid = parent_vpid;
        register_pid_map(my_rp, assigned_vpid);
        __atomic_store_n(&g_cached_real_pid, my_rp, __ATOMIC_RELEASE);
        set_vtid_tls(my_rp, assigned_vpid);
    }
    errno = saved_err;
    return r;
}

pid_t _Fork(void) {
    static pid_t (*real_Fork)(void);
    if (!real_Fork) real_Fork = (pid_t (*)(void))dlsym(RTLD_NEXT, "_Fork");
    if (!real_Fork) return fork();
    if (is_passthrough() || !g_shm) return real_Fork();
    ensure_vpid();
    pid_t parent_vpid = current_vpid();
    pid_t assigned_vpid = alloc_next_vpid();
    tls_pending_fork_vpid = assigned_vpid;
    pid_t r = real_Fork();
    int saved_err = errno;
    tls_pending_fork_vpid = 0;
    if (r > 0) {
        register_pid_map(r, assigned_vpid);
    } else if (r == 0) {
        pid_t my_rp = (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
        reset_fork_child_locks();
        g_is_root_proc = false;
        g_my_vpid = assigned_vpid;
        g_my_vppid = parent_vpid;
        register_pid_map(my_rp, assigned_vpid);
        __atomic_store_n(&g_cached_real_pid, my_rp, __ATOMIC_RELEASE);
        set_vtid_tls(my_rp, assigned_vpid);
    }
    errno = saved_err;
    return r;
}

static int posix_spawn_common(
    int (*real_fn)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                   const posix_spawnattr_t *, char *const[], char *const[]),
    pid_t *pid, const char *path_or_file,
    const posix_spawn_file_actions_t *file_actions,
    const posix_spawnattr_t *attrp,
    char *const argv[], char *const envp[]
) {
    pid_t local_pid = 0;
    pid_t assigned_vpid = 0;
    char pending_kv[64];
    char *stack_env[512];
    char **heap_env = NULL;
    char *const *use_env = envp;

    if (!is_passthrough() && g_shm) {
        ensure_vpid();
        assigned_vpid = alloc_next_vpid();
        pid_t my_rp = g_cached_real_pid > 0
            ? g_cached_real_pid
            : (pid_t)tear_raw_syscall6(SYS_getpid, 0, 0, 0, 0, 0, 0);
        snprintf(pending_kv, sizeof(pending_kv), "TEAR_PENDING_VPID=%d:%d", (int)my_rp, (int)assigned_vpid);
        size_t n = 0;
        if (envp) {
            while (envp[n]) n++;
        }
        char **dst = stack_env;
        if (n + 2 > 512) {
            heap_env = (char **)malloc((n + 2) * sizeof(char *));
            if (heap_env) dst = heap_env;
        }
        if (dst == stack_env && n + 2 > 512) {
            use_env = envp;
        } else {
            size_t k = 0;
            for (size_t i = 0; i < n; i++) {
                if (strncmp(envp[i], "TEAR_PENDING_VPID=", 18) == 0 ||
                    strncmp(envp[i], "TEAR_ASSIGNED_VPID=", 19) == 0) {
                    continue;
                }
                dst[k++] = envp[i];
            }
            dst[k++] = pending_kv;
            dst[k] = NULL;
            use_env = dst;
        }
    }

#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    int r = real_fn(assigned_vpid > 0 ? &local_pid : pid, path_or_file, file_actions, attrp, argv, (char *const *)use_env);
    int saved_err = errno;
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    if (assigned_vpid > 0 && r == 0) {
        if (local_pid > 0) register_pid_map(local_pid, assigned_vpid);
        if (pid) *pid = local_pid;
    }
    if (heap_env) free(heap_env);
    errno = saved_err;
    return r;
}

int posix_spawn(pid_t *pid, const char *path,
                const posix_spawn_file_actions_t *file_actions,
                const posix_spawnattr_t *attrp,
                char *const argv[], char *const envp[]) {
    static int (*real_ps)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                          const posix_spawnattr_t *, char *const[], char *const[]);
    if (!real_ps) real_ps = (int (*)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                                     const posix_spawnattr_t *, char *const[], char *const[]))dlsym(RTLD_NEXT, "posix_spawn");
    return posix_spawn_common(real_ps, pid, path, file_actions, attrp, argv, envp);
}

int posix_spawnp(pid_t *pid, const char *file,
                 const posix_spawn_file_actions_t *file_actions,
                 const posix_spawnattr_t *attrp,
                 char *const argv[], char *const envp[]) {
    static int (*real_psp)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                           const posix_spawnattr_t *, char *const[], char *const[]);
    if (!real_psp) real_psp = (int (*)(pid_t *, const char *, const posix_spawn_file_actions_t *,
                                       const posix_spawnattr_t *, char *const[], char *const[]))dlsym(RTLD_NEXT, "posix_spawnp");
    return posix_spawn_common(real_psp, pid, file, file_actions, attrp, argv, envp);
}

int fexecve(int fd, char *const argv[], char *const envp[]) {
    static int (*real_fexecve)(int, char *const[], char *const[]);
    if (!real_fexecve) real_fexecve = (int (*)(int, char *const[], char *const[]))dlsym(RTLD_NEXT, "fexecve");
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    int r = real_fexecve(fd, argv, envp);
    int saved_err = errno;
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    errno = saved_err;
    return r;
}

int system(const char *command) {
    static int (*real_system)(const char *);
    if (!real_system) real_system = (int (*)(const char *))dlsym(RTLD_NEXT, "system");
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    int r = real_system(command);
    int saved_err = errno;
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    errno = saved_err;
    return r;
}

FILE *popen(const char *command, const char *type) {
    static FILE *(*real_popen)(const char *, const char *);
    if (!real_popen) real_popen = (FILE *(*)(const char *, const char *))dlsym(RTLD_NEXT, "popen");
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_ENABLE, 0, 0, 0, 0);
#endif
    FILE *fp = real_popen(command, type);
    int saved_err = errno;
#if defined(__x86_64__)
    if (g_tsc_trap) tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0);
#endif
    errno = saved_err;
    return fp;
}

int execl(const char *pathname, const char *arg, ...) {
    size_t argc = 1;
    va_list ap;
    va_start(ap, arg);
    while (va_arg(ap, char *) != NULL) argc++;
    va_end(ap);
    char **argv = (char **)malloc((argc + 1) * sizeof(char *));
    if (!argv) { errno = ENOMEM; return -1; }
    argv[0] = (char *)arg;
    va_start(ap, arg);
    for (size_t i = 1; i <= argc; i++) argv[i] = va_arg(ap, char *);
    va_end(ap);
    int r = execv(pathname, argv);
    int saved_err = errno;
    free(argv);
    errno = saved_err;
    return r;
}

int execlp(const char *file, const char *arg, ...) {
    size_t argc = 1;
    va_list ap;
    va_start(ap, arg);
    while (va_arg(ap, char *) != NULL) argc++;
    va_end(ap);
    char **argv = (char **)malloc((argc + 1) * sizeof(char *));
    if (!argv) { errno = ENOMEM; return -1; }
    argv[0] = (char *)arg;
    va_start(ap, arg);
    for (size_t i = 1; i <= argc; i++) argv[i] = va_arg(ap, char *);
    va_end(ap);
    int r = execvp(file, argv);
    int saved_err = errno;
    free(argv);
    errno = saved_err;
    return r;
}

int execle(const char *pathname, const char *arg, ...) {
    size_t argc = 1;
    va_list ap;
    va_start(ap, arg);
    while (va_arg(ap, char *) != NULL) argc++;
    char *const *envp = va_arg(ap, char *const *);
    va_end(ap);
    char **argv = (char **)malloc((argc + 1) * sizeof(char *));
    if (!argv) { errno = ENOMEM; return -1; }
    argv[0] = (char *)arg;
    va_start(ap, arg);
    for (size_t i = 1; i <= argc; i++) argv[i] = va_arg(ap, char *);
    va_end(ap);
    int r = execve(pathname, argv, envp);
    int saved_err = errno;
    free(argv);
    errno = saved_err;
    return r;
}

uid_t getuid(void) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (uid_t)tear_raw_syscall6(SYS_getuid, 0, 0, 0, 0, 0, 0);
    }
    return 1000;
}

uid_t geteuid(void) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (uid_t)tear_raw_syscall6(SYS_geteuid, 0, 0, 0, 0, 0, 0);
    }
    return 1000;
}

gid_t getgid(void) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (gid_t)tear_raw_syscall6(SYS_getgid, 0, 0, 0, 0, 0, 0);
    }
    return 1000;
}

gid_t getegid(void) {
    if (__builtin_expect(is_passthrough(), 0)) {
        return (gid_t)tear_raw_syscall6(SYS_getegid, 0, 0, 0, 0, 0, 0);
    }
    return 1000;
}

static const char *tear_username(void) {
    const char *u = getenv("TEAR_USER");
    return (u && u[0]) ? u : "tear";
}

char *getlogin(void) {
    return (char *)tear_username();
}

int getlogin_r(char *buf, size_t bufsize) {
    const char *u = tear_username();
    size_t n = strlen(u) + 1;
    if (!buf || bufsize < n) return ERANGE;
    memcpy(buf, u, n);
    return 0;
}

static const char *tear_homedir(void) {
    const char *h = getenv("HOME");
    return (h && h[0]) ? h : "/tear/home";
}

struct passwd *getpwuid(uid_t uid) {
    (void)uid;
    static char pw_name[64];
    static char pw_dir[PATH_MAX];
    static char pw_passwd[] = "x";
    static char pw_gecos[] = "Tear Deterministic User";
    static char pw_shell[] = "/bin/sh";
    static struct passwd pw;
    strncpy(pw_name, tear_username(), sizeof(pw_name) - 1);
    pw_name[sizeof(pw_name) - 1] = '\0';
    strncpy(pw_dir, tear_homedir(), sizeof(pw_dir) - 1);
    pw_dir[sizeof(pw_dir) - 1] = '\0';
    pw.pw_name = pw_name;
    pw.pw_passwd = pw_passwd;
    pw.pw_uid = 1000;
    pw.pw_gid = 1000;
    pw.pw_gecos = pw_gecos;
    pw.pw_dir = pw_dir;
    pw.pw_shell = pw_shell;
    return &pw;
}

int getpwuid_r(uid_t uid, struct passwd *pwd, char *buf, size_t buflen, struct passwd **result) {
    (void)uid;
    if (!pwd || !buf || !result) return EINVAL;
    const char *u = tear_username();
    const char *dir = tear_homedir();
    const char *sh = "/bin/sh";
    const char *gecos = "Tear Deterministic User";
    size_t nu = strlen(u) + 1, nd = strlen(dir) + 1, ns = strlen(sh) + 1, ng = strlen(gecos) + 1;
    size_t need = nu + 2 + nd + ns + ng;
    if (buflen < need) { *result = NULL; return ERANGE; }
    char *cur = buf;
    memcpy(cur, u, nu); pwd->pw_name = cur; cur += nu;
    cur[0] = 'x'; cur[1] = '\0'; pwd->pw_passwd = cur; cur += 2;
    memcpy(cur, gecos, ng); pwd->pw_gecos = cur; cur += ng;
    memcpy(cur, dir, nd); pwd->pw_dir = cur; cur += nd;
    memcpy(cur, sh, ns); pwd->pw_shell = cur;
    pwd->pw_uid = 1000;
    pwd->pw_gid = 1000;
    *result = pwd;
    return 0;
}

int uname(struct utsname *u) {
    if (!u) { errno = EFAULT; return -1; }
    if (is_passthrough()) {
        long r = tear_raw_syscall6(SYS_uname, (long)u, 0, 0, 0, 0, 0);
        if (r < 0) { errno = (int)(-r); return -1; }
        return 0;
    }
    CNT(cnt_uname);
    memset(u, 0, sizeof(*u));
    strcpy(u->sysname, "Linux");
    strcpy(u->nodename, "tear-node");
    strcpy(u->release, "6.12.0-tear");
    strcpy(u->version, "#1 SMP DETERMINISTIC");
    strncpy(u->machine, g_uname_machine, sizeof(u->machine) - 1);
    return 0;
}

int gethostname(char *name, size_t len) {
    if (is_passthrough()) {
        static int (*real_ghn)(char *, size_t);
        if (!real_ghn) real_ghn = (int (*)(char *, size_t))dlsym(RTLD_NEXT, "gethostname");
        return real_ghn(name, len);
    }
    if (!name || len == 0) { errno = EINVAL; return -1; }
    CNT(cnt_uname);
    strncpy(name, "tear-node", len);
    name[len - 1] = '\0';
    return 0;
}

int sched_getaffinity(pid_t pid, size_t cpusetsize, cpu_set_t *mask) {
    long r = do_sched_getaffinity(pid, cpusetsize, mask);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int sched_setaffinity(pid_t pid, size_t cpusetsize, const cpu_set_t *mask) {
    long rp = resolve_sched_pid(pid);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_sched_setaffinity, rp, (long)cpusetsize, (long)mask, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int sched_getscheduler(pid_t pid) {
    long rp = resolve_sched_pid(pid);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_sched_getscheduler, rp, 0, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (int)r;
}

int sched_setscheduler(pid_t pid, int policy, const struct sched_param *param) {
    long rp = resolve_sched_pid(pid);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_sched_setscheduler, rp, policy, (long)param, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int sched_getparam(pid_t pid, struct sched_param *param) {
    long rp = resolve_sched_pid(pid);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_sched_getparam, rp, (long)param, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int sched_setparam(pid_t pid, const struct sched_param *param) {
    long rp = resolve_sched_pid(pid);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_sched_setparam, rp, (long)param, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int sched_rr_get_interval(pid_t pid, struct timespec *interval) {
    long rp = resolve_sched_pid(pid);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_sched_rr_get_interval, rp, (long)interval, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int sched_setattr(pid_t pid, struct sched_attr *attr, unsigned int flags) {
    long rp = resolve_sched_pid(pid);
    if (rp < 0) { errno = (int)(-rp); return -1; }
    long r = tear_raw_syscall6(SYS_sched_setattr, rp, (long)attr, flags, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

long sysconf(int name) {
    static long (*real_sc)(int);
    if (!real_sc) real_sc = (long (*)(int))dlsym(RTLD_NEXT, "sysconf");
    if (g_spoof_1cpu && (name == _SC_NPROCESSORS_ONLN || name == _SC_NPROCESSORS_CONF)) {
        return 1;
    }
    return real_sc(name);
}

static bool copy_path_fault_safe(const char *src, char *dst, size_t cap,
                                 bool allow_null_empty, int *err_out) {
    if (!src) {
        if (allow_null_empty) { dst[0] = '\0'; return true; }
        *err_out = EFAULT;
        return false;
    }
    ensure_segv_guard_handler();
    sigjmp_buf jb;
    sigjmp_buf *volatile prev_guard = tls_fault_guard;
    tls_fault_guard = &jb;
    if (_setjmp(jb) != 0) {
        tls_fault_guard = prev_guard;
        *err_out = EFAULT;
        return false;
    }
    size_t i = 0;
    for (;;) {
        if (i >= cap) {
            tls_fault_guard = prev_guard;
            *err_out = ENAMETOOLONG;
            return false;
        }
        char c = src[i];
        dst[i] = c;
        if (c == '\0') break;
        i++;
    }
    tls_fault_guard = prev_guard;
    return true;
}

int open(const char *pathname, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap);
    }
    char pbuf[PATH_MAX];
    int cerr = 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), false, &cerr)) { errno = cerr; return -1; }
    int r = intercept_special_open(AT_FDCWD, pbuf, flags, mode);
    if (r < 0) { errno = -r; return -1; }
    return r;
}

int open64(const char *pathname, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap);
    }
    char pbuf[PATH_MAX];
    int cerr = 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), false, &cerr)) { errno = cerr; return -1; }
    int r = intercept_special_open(AT_FDCWD, pbuf, flags, mode);
    if (r < 0) { errno = -r; return -1; }
    return r;
}

int openat(int dirfd, const char *pathname, int flags, ...) {
    mode_t mode = 0;
    if (flags & (O_CREAT | O_TMPFILE)) {
        va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap);
    }
    char pbuf[PATH_MAX];
    int cerr = 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), false, &cerr)) { errno = cerr; return -1; }
    int r = intercept_special_open(dirfd, pbuf, flags, mode);
    if (r < 0) { errno = -r; return -1; }
    return r;
}

ssize_t read(int fd, void *buf, size_t count) {
    if (is_randfd(fd)) {
        CNT(cnt_dev_rand);
        CNT_MAIN_RND();
        ssize_t rr = fill_det_random(buf, count);
        if (rr < 0) { errno = (int)(-rr); return -1; }
        return rr;
    }
    if (g_timer_mode != TIMER_OFF && fd >= 0 && fd < MAX_VTIMERFDS) {
        spin_lock(&g_vtfd_lk);
        bool is_vt = g_vtfd[fd].active;
        spin_unlock(&g_vtfd_lk);
        if (is_vt) {
            check_and_fire_vtimerfds();
            recompute_vtimerfd_next_ns();
            int fl = (int)tear_raw_syscall6(SYS_fcntl, fd, F_GETFL, 0, 0, 0, 0);
            if (fl & O_NONBLOCK) {
                long r = tear_raw_syscall6(SYS_read, fd, (long)buf, (long)count, 0, 0, 0);
                if (r < 0) { errno = (int)(-r); return -1; }
                return (ssize_t)r;
            }
            for (;;) {
                check_and_fire_vtimerfds();
                recompute_vtimerfd_next_ns();
                struct pollfd pfd = { .fd = fd, .events = POLLIN, .revents = 0 };
                struct timespec zero = { 0, 0 };
                long pr = tear_raw_syscall6(SYS_ppoll, (long)&pfd, 1, (long)&zero, 0, 0, 0);
                if (pr < 0) { errno = (int)(-pr); return -1; }
                if (pr > 0) {
                    long r = tear_raw_syscall6(SYS_read, fd, (long)buf, (long)count, 0, 0, 0);
                    if (r < 0) { errno = (int)(-r); return -1; }
                    return (ssize_t)r;
                }
                spin_lock(&g_vtfd_lk);
                uint64_t due = g_vtfd[fd].active ? g_vtfd[fd].due_ns : 0;
                int clk = g_vtfd[fd].clockid;
                spin_unlock(&g_vtfd_lk);
                if (due == 0) {
                    // Disarmed timerfd: block until re-armed or woken
                    uint32_t seq = __atomic_load_n(&g_shm->timer_wake_seq, __ATOMIC_SEQ_CST);
                    struct timespec ts = { 0, 1000000 };
                    tear_raw_syscall6(SYS_futex, (long)&g_shm->timer_wake_seq, FUTEX_WAIT, seq, (long)&ts, 0, 0);
                    continue;
                }
                uint64_t now = v_clock_ns(clk);
                if (g_timer_mode == TIMER_IDLE) {
                    if (due > now) tear_det_advance_ns(due - now);
                    continue;
                }
                uint32_t seq = __atomic_load_n(&g_shm->timer_wake_seq, __ATOMIC_SEQ_CST);
                if (v_clock_ns(clk) >= due) continue;
                struct timespec ts = { 0, 1000000 };
                tear_raw_syscall6(SYS_futex, (long)&g_shm->timer_wake_seq, FUTEX_WAIT, seq, (long)&ts, 0, 0);
            }
        }
    }
    long r = tear_raw_syscall6(SYS_read, fd, (long)buf, (long)count, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (ssize_t)r;
}

ssize_t __read_chk(int fd, void *buf, size_t nbytes, size_t buflen) {
    if (nbytes > buflen) _exit(134);
    return read(fd, buf, nbytes);
}

ssize_t pread(int fd, void *buf, size_t count, off_t offset) {
    if (is_randfd(fd)) {
        CNT(cnt_dev_rand);
        CNT_MAIN_RND();
        ssize_t rr = fill_det_random(buf, count);
        if (rr < 0) { errno = (int)(-rr); return -1; }
        return rr;
    }
    long r = tear_raw_syscall6(SYS_pread64, fd, (long)buf, (long)count, offset, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (ssize_t)r;
}

ssize_t pread64(int fd, void *buf, size_t count, off64_t offset) {
    return pread(fd, buf, count, (off_t)offset);
}

ssize_t write(int fd, const void *buf, size_t count) {
    __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    long r = tear_raw_syscall6(SYS_write, fd, (long)buf, (long)count, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (r >= 0 && is_writefd(fd)) {
        set_dirtyfd(fd, true);
        record_fd_write(fd);
    }
    return (ssize_t)r;
}

ssize_t writev(int fd, const struct iovec *iov, int iovcnt) {
    __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    long r = tear_raw_syscall6(SYS_writev, fd, (long)iov, iovcnt, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (r >= 0 && is_writefd(fd)) {
        set_dirtyfd(fd, true);
        record_fd_write(fd);
    }
    return (ssize_t)r;
}

ssize_t pwrite(int fd, const void *buf, size_t count, off_t offset) {
    long r = tear_raw_syscall6(SYS_pwrite64, fd, (long)buf, (long)count, offset, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (is_shmfd(fd) && offset == (off_t)offsetof(tear_shm_t, epoch_ns)) {
        __atomic_store_n(&g_shm->rng_counter, 0, __ATOMIC_SEQ_CST);
        if (__atomic_exchange_n(&g_shm_pwrite_epoch_seen, 1, __ATOMIC_SEQ_CST) != 0) {
            __atomic_fetch_add(&g_shm->trial_gen, 1, __ATOMIC_SEQ_CST);
        }
        reset_mono_trial_state();
    } else if (r >= 0 && is_writefd(fd)) {
        set_dirtyfd(fd, true);
        record_fd_write(fd);
    }
    return (ssize_t)r;
}

ssize_t pwrite64(int fd, const void *buf, size_t count, off64_t offset) {
    return pwrite(fd, buf, count, (off_t)offset);
}

int ftruncate(int fd, off_t length) {
    long r = tear_raw_syscall6(SYS_ftruncate, fd, length, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (is_writefd(fd)) {
        set_dirtyfd(fd, true);
        record_fd_write(fd);
    }
    return 0;
}

int ftruncate64(int fd, off64_t length) {
    return ftruncate(fd, (off_t)length);
}

int statx(int dirfd, const char *pathname, int flags, unsigned int mask, struct statx *statxbuf) {
    char pbuf[PATH_MAX];
    int cerr = 0;
    bool allow_null = (flags & AT_EMPTY_PATH) != 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), allow_null, &cerr)) { errno = cerr; return -1; }
    char mapped[PATH_MAX];
    int mp = virtual_proc_stat_path(dirfd, pbuf, flags, mapped, sizeof(mapped));
    if (mp < 0) { errno = -mp; return -1; }
    const char *path_arg = mp > 0 ? mapped : pbuf;
    long r = tear_raw_syscall6(SYS_statx, dirfd, (long)path_arg, flags, mask, (long)statxbuf, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (statxbuf) apply_det_statx(dirfd, pbuf, flags, statxbuf);
    return 0;
}

int stat(const char *pathname, struct stat *statbuf) {
    char pbuf[PATH_MAX];
    int cerr = 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), false, &cerr)) { errno = cerr; return -1; }
    char mapped[PATH_MAX];
    int mp = virtual_proc_stat_path(AT_FDCWD, pbuf, 0, mapped, sizeof(mapped));
    if (mp < 0) { errno = -mp; return -1; }
    const char *path_arg = mp > 0 ? mapped : pbuf;
    long r = tear_raw_syscall6(SYS_newfstatat, AT_FDCWD, (long)path_arg, (long)statbuf, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (statbuf) apply_det_stat(AT_FDCWD, pbuf, 0, statbuf);
    return 0;
}

int lstat(const char *pathname, struct stat *statbuf) {
    char pbuf[PATH_MAX];
    int cerr = 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), false, &cerr)) { errno = cerr; return -1; }
    char mapped[PATH_MAX];
    int mp = virtual_proc_stat_path(AT_FDCWD, pbuf, AT_SYMLINK_NOFOLLOW, mapped, sizeof(mapped));
    if (mp < 0) { errno = -mp; return -1; }
    const char *path_arg = mp > 0 ? mapped : pbuf;
    long r = tear_raw_syscall6(SYS_newfstatat, AT_FDCWD, (long)path_arg, (long)statbuf, AT_SYMLINK_NOFOLLOW, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (statbuf) apply_det_stat(AT_FDCWD, pbuf, AT_SYMLINK_NOFOLLOW, statbuf);
    return 0;
}

int fstat(int fd, struct stat *statbuf) {
    if (vfd_task_dir_stale(fd)) { errno = ENOENT; return -1; }
    long r = tear_raw_syscall6(SYS_fstat, fd, (long)statbuf, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (statbuf) apply_det_stat(fd, NULL, AT_EMPTY_PATH, statbuf);
    return 0;
}

int fstatat(int dirfd, const char *pathname, struct stat *statbuf, int flags) {
    char pbuf[PATH_MAX];
    int cerr = 0;
    bool allow_null = (flags & AT_EMPTY_PATH) != 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), allow_null, &cerr)) { errno = cerr; return -1; }
    if (allow_null && pbuf[0] == '\0' && dirfd >= 0 && vfd_task_dir_stale(dirfd)) {
        errno = ENOENT;
        return -1;
    }
    char mapped[PATH_MAX];
    int mp = virtual_proc_stat_path(dirfd, pbuf, flags, mapped, sizeof(mapped));
    if (mp < 0) { errno = -mp; return -1; }
    const char *path_arg = mp > 0 ? mapped : pbuf;
    long r = tear_raw_syscall6(SYS_newfstatat, dirfd, (long)path_arg, (long)statbuf, flags, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (statbuf) apply_det_stat(dirfd, pbuf, flags, statbuf);
    return 0;
}

int statfs(const char *pathname, struct statfs *buf) {
    long r = tear_raw_syscall6(SYS_statfs, (long)pathname, (long)buf, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (buf) apply_det_statfs(buf);
    return 0;
}

int statfs64(const char *pathname, struct statfs64 *buf) {
    long r = tear_raw_syscall6(SYS_statfs, (long)pathname, (long)buf, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (buf) apply_det_statfs((struct statfs *)buf);
    return 0;
}

int fstatfs(int fd, struct statfs *buf) {
    long r = tear_raw_syscall6(SYS_fstatfs, fd, (long)buf, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (buf) apply_det_statfs(buf);
    return 0;
}

int fstatfs64(int fd, struct statfs64 *buf) {
    long r = tear_raw_syscall6(SYS_fstatfs, fd, (long)buf, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (buf) apply_det_statfs((struct statfs *)buf);
    return 0;
}

ssize_t readlink(const char *pathname, char *buf, size_t bufsiz) {
    char pbuf[PATH_MAX];
    int cerr = 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), false, &cerr)) { errno = cerr; return -1; }
    long r = handle_readlinkat(AT_FDCWD, pbuf, buf, bufsiz);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (ssize_t)r;
}

ssize_t readlinkat(int dirfd, const char *pathname, char *buf, size_t bufsiz) {
    char pbuf[PATH_MAX];
    int cerr = 0;
    if (!copy_path_fault_safe(pathname, pbuf, sizeof(pbuf), false, &cerr)) { errno = cerr; return -1; }
    long r = handle_readlinkat(dirfd, pbuf, buf, bufsiz);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (ssize_t)r;
}

int close(int fd) {
    if (is_dirtyfd(fd)) record_fd_close(fd);
    set_dirtyfd(fd, false);
    set_writefd(fd, false);
    set_shmfd(fd, false);
    set_randfd(fd, false);
    if (fd >= 0 && fd < MAX_VTIMERFDS) {
        spin_lock(&g_vtfd_lk);
        g_vtfd[fd].active = false;
        spin_unlock(&g_vtfd_lk);
    }
    close_dir_slot(fd);
    vfd_clear(fd);
    long r = tear_raw_syscall6(SYS_close, fd, 0, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return 0;
}

int dup(int oldfd) {
    long r = tear_raw_syscall6(SYS_dup, oldfd, 0, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    close_dir_slot((int)r);
    vfd_copy_fd(oldfd, (int)r);
    return (int)r;
}

int dup2(int oldfd, int newfd) {
    if (oldfd == newfd) {
        long vr = tear_raw_syscall6(SYS_fcntl, oldfd, F_GETFD, 0, 0, 0, 0);
        if (vr < 0) { errno = (int)(-vr); return -1; }
        return newfd;
    }
#ifdef SYS_dup3
    long r = tear_raw_syscall6(SYS_dup3, oldfd, newfd, 0, 0, 0, 0);
#else
    long r = tear_raw_syscall6(SYS_dup2, oldfd, newfd, 0, 0, 0, 0);
#endif
    if (r < 0) { errno = (int)(-r); return -1; }
    close_dir_slot(newfd);
    vfd_copy_fd(oldfd, newfd);
    return (int)r;
}

int dup3(int oldfd, int newfd, int flags) {
#ifdef SYS_dup3
    long r = tear_raw_syscall6(SYS_dup3, oldfd, newfd, flags, 0, 0, 0);
#else
    long r = tear_raw_syscall6(SYS_dup2, oldfd, newfd, 0, 0, 0, 0);
    (void)flags;
#endif
    if (r < 0) { errno = (int)(-r); return -1; }
    close_dir_slot(newfd);
    vfd_copy_fd(oldfd, newfd);
    return (int)r;
}

int fcntl(int fd, int cmd, ...) {
    bool takes_arg = true;
    switch (cmd) {
        case F_GETFD:
        case F_GETFL:
        case F_GETOWN:
        case F_GETSIG:
        case F_GETLEASE:
            takes_arg = false;
            break;
#ifdef F_GETPIPE_SZ
        case F_GETPIPE_SZ:
            takes_arg = false;
            break;
#endif
#ifdef F_GET_SEALS
        case F_GET_SEALS:
            takes_arg = false;
            break;
#endif
        default:
            break;
    }
    long arg = 0;
    if (takes_arg) {
        va_list ap;
        va_start(ap, cmd);
        arg = va_arg(ap, long);
        va_end(ap);
    }
    long r = tear_raw_syscall6(SYS_fcntl, fd, cmd, arg, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if (cmd == F_DUPFD
#ifdef F_DUPFD_CLOEXEC
        || cmd == F_DUPFD_CLOEXEC
#endif
    ) {
        close_dir_slot((int)r);
        vfd_copy_fd(fd, (int)r);
    }
    return (int)r;
}

int close_range(unsigned int first, unsigned int last, int flags) {
#ifdef SYS_close_range
    long r = tear_raw_syscall6(SYS_close_range, (long)first, (long)last, flags, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    if ((flags & 4) == 0) {
        vfd_clear_range(first, last);
        close_dir_slots_in_range(first, last);
    }
    return 0;
#else
    (void)first; (void)last; (void)flags;
    errno = ENOSYS;
    return -1;
#endif
}

int unlink(const char *pathname) {
    long r = tear_raw_syscall6(SYS_unlinkat, AT_FDCWD, (long)pathname, 0, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    bump_path_gen_for_path(AT_FDCWD, pathname);
    return 0;
}

int unlinkat(int dirfd, const char *pathname, int flags) {
    long r = tear_raw_syscall6(SYS_unlinkat, dirfd, (long)pathname, flags, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    bump_path_gen_for_path(dirfd, pathname);
    return 0;
}

int rmdir(const char *pathname) {
    long r = tear_raw_syscall6(SYS_unlinkat, AT_FDCWD, (long)pathname, AT_REMOVEDIR, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    bump_path_gen_for_path(AT_FDCWD, pathname);
    return 0;
}

int link(const char *oldpath, const char *newpath) {
    if (is_blocked_unix_socket_link(AT_FDCWD, oldpath, AT_FDCWD, newpath, 0)) {
        errno = EACCES;
        return -1;
    }
    long r = tear_raw_syscall6(SYS_linkat, AT_FDCWD, (long)oldpath, AT_FDCWD, (long)newpath, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    return 0;
}

int linkat(int olddirfd, const char *oldpath, int newdirfd, const char *newpath, int flags) {
    if (is_blocked_unix_socket_link(olddirfd, oldpath, newdirfd, newpath, flags)) {
        errno = EACCES;
        return -1;
    }
    long r = tear_raw_syscall6(SYS_linkat, olddirfd, (long)oldpath, newdirfd, (long)newpath, flags, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    __atomic_store_n(&g_io_dirty, 1, __ATOMIC_RELAXED);
    return 0;
}

int rename(const char *oldpath, const char *newpath) {
    if (is_blocked_unix_socket_rename(AT_FDCWD, oldpath, AT_FDCWD, newpath)) {
        errno = EACCES;
        return -1;
    }
    long r = tear_raw_syscall6(SYS_renameat2, AT_FDCWD, (long)oldpath, AT_FDCWD, (long)newpath, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    bump_path_gen_for_path(AT_FDCWD, oldpath);
    bump_path_gen_for_path(AT_FDCWD, newpath);
    return 0;
}

int renameat(int olddirfd, const char *oldpath, int newdirfd, const char *newpath) {
    if (is_blocked_unix_socket_rename(olddirfd, oldpath, newdirfd, newpath)) {
        errno = EACCES;
        return -1;
    }
    long r = tear_raw_syscall6(SYS_renameat2, olddirfd, (long)oldpath, newdirfd, (long)newpath, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    bump_path_gen_for_path(olddirfd, oldpath);
    bump_path_gen_for_path(newdirfd, newpath);
    return 0;
}

int renameat2(int olddirfd, const char *oldpath, int newdirfd, const char *newpath, unsigned int flags) {
    if (is_blocked_unix_socket_rename(olddirfd, oldpath, newdirfd, newpath)) {
        errno = EACCES;
        return -1;
    }
    long r = tear_raw_syscall6(SYS_renameat2, olddirfd, (long)oldpath, newdirfd, (long)newpath, flags, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    bump_path_gen_for_path(olddirfd, oldpath);
    bump_path_gen_for_path(newdirfd, newpath);
    return 0;
}

// Deterministic mkdtemp / mkstemp / mkostemp / mkstemps / mkostemps
static const char TEAR_ALNUM[] = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

static int fill_mktemp_template(char *tmpl, int suffixlen, uint64_t idx, int attempt) {
    if (!tmpl || suffixlen < 0) { errno = EINVAL; return -1; }
    size_t len = strlen(tmpl);
    if ((size_t)suffixlen + 6 > len) { errno = EINVAL; return -1; }
    char *end = tmpl + len - suffixlen;
    for (int i = 1; i <= 6; i++) {
        if (end[-i] != 'X') { errno = EINVAL; return -1; }
    }
    uint32_t slot = __atomic_load_n(&g_shm->active_slot, __ATOMIC_ACQUIRE);
    uint64_t seed;
    if (slot > 0 && slot <= TEAR_SHM_MAX_SLOTS) {
        seed = __atomic_load_n(&g_shm->slots[slot - 1].seed, __ATOMIC_RELAXED);
    } else {
        seed = __atomic_load_n(&g_shm->seed, __ATOMIC_RELAXED);
    }
    uint64_t vp_mix = (uint64_t)(uint32_t)current_vpid() * 0xbf58476d1ce4e5b9ULL;
    uint64_t r = splitmix64_stateless(
        seed ^ 0x4d4b4454454d50ULL ^ vp_mix ^ ((uint64_t)attempt * 0x9e3779b97f4a7c15ULL),
        idx);
    for (int i = 0; i < 6; i++) {
        end[-6 + i] = TEAR_ALNUM[(r >> (i * 8)) % 62];
    }
    return 0;
}

static uint64_t next_mktemp_idx(void) {
    spin_lock(&g_inode_lk);
    sync_trial_gen_locked();
    uint64_t idx = __atomic_fetch_add(&g_mktemp_counter, 1, __ATOMIC_RELAXED);
    spin_unlock(&g_inode_lk);
    return idx;
}

char *mkdtemp(char *tmpl) {
    if (is_passthrough()) {
        static char *(*real_mkdtemp)(char *);
        if (!real_mkdtemp) real_mkdtemp = (char *(*)(char *))dlsym(RTLD_NEXT, "mkdtemp");
        return real_mkdtemp(tmpl);
    }
    if (!tmpl) { errno = EINVAL; return NULL; }
    size_t len = strlen(tmpl);
    if (len < 6) { errno = EINVAL; return NULL; }
    uint64_t idx = next_mktemp_idx();
    for (int a = 0; a < 64; a++) {
        if (a > 0) memcpy(tmpl + len - 6, "XXXXXX", 6);
        if (fill_mktemp_template(tmpl, 0, idx, a) != 0) return NULL;
        long r = tear_raw_syscall6(SYS_mkdirat, AT_FDCWD, (long)tmpl, 0700, 0, 0, 0);
        if (r == 0) { CNT(cnt_mkdtemp); return tmpl; }
        if (r != -EEXIST) { errno = (int)(-r); return NULL; }
    }
    errno = EEXIST;
    return NULL;
}

static int mkstemp_common(char *tmpl, int suffixlen, int flags) {
    if (is_passthrough()) {
        static int (*real_mkostemps)(char *, int, int);
        if (!real_mkostemps) real_mkostemps = (int (*)(char *, int, int))dlsym(RTLD_NEXT, "mkostemps");
        return real_mkostemps(tmpl, suffixlen, flags);
    }
    if (!tmpl || suffixlen < 0) { errno = EINVAL; return -1; }
    size_t len = strlen(tmpl);
    if ((size_t)suffixlen + 6 > len) { errno = EINVAL; return -1; }
    uint64_t idx = next_mktemp_idx();
    for (int a = 0; a < 64; a++) {
        if (a > 0) memcpy(tmpl + len - suffixlen - 6, "XXXXXX", 6);
        if (fill_mktemp_template(tmpl, suffixlen, idx, a) != 0) return -1;
        int fd = intercept_special_open(AT_FDCWD, tmpl, O_RDWR | O_CREAT | O_EXCL | flags, 0600);
        if (fd >= 0) { CNT(cnt_mkdtemp); return fd; }
        if (fd != -EEXIST) { errno = -fd; return -1; }
    }
    errno = EEXIST;
    return -1;
}

int mkstemp(char *t) { return mkstemp_common(t, 0, 0); }
int mkstemp64(char *t) { return mkstemp_common(t, 0, 0); }
int mkostemp(char *t, int f) { return mkstemp_common(t, 0, f); }
int mkostemp64(char *t, int f) { return mkstemp_common(t, 0, f); }
int mkstemps(char *t, int s) { return mkstemp_common(t, s, 0); }
int mkstemps64(char *t, int s) { return mkstemp_common(t, s, 0); }
int mkostemps(char *t, int s, int f) { return mkstemp_common(t, s, f); }
int mkostemps64(char *t, int s, int f) { return mkstemp_common(t, s, f); }

// DNS resolution for *.tear.test -> deterministic 198.18.x.y
int getaddrinfo(const char *node, const char *service, const struct addrinfo *hints, struct addrinfo **res) {
    static int (*real_gai)(const char *, const char *, const struct addrinfo *, struct addrinfo **);
    if (!real_gai) real_gai = (int (*)(const char *, const char *, const struct addrinfo *, struct addrinfo **))dlsym(RTLD_NEXT, "getaddrinfo");
    if (is_tear_host(node)) {
        CNT(cnt_dns);
        uint32_t hip = sentinel_ipv4_hostorder(node);
        char ip_str[32];
        snprintf(ip_str, sizeof(ip_str), "%u.%u.%u.%u",
                 (hip >> 24) & 0xff, (hip >> 16) & 0xff, (hip >> 8) & 0xff, hip & 0xff);
        struct addrinfo h = {0};
        if (hints) h = *hints;
        h.ai_family = AF_INET;
        // Strip AI_ADDRCONFIG so glibc __check_pf succeeds inside loopback-only CLONE_NEWNET!
        h.ai_flags = (h.ai_flags & ~(AI_CANONNAME | AI_ADDRCONFIG | AI_V4MAPPED)) | AI_NUMERICHOST;
        return real_gai(ip_str, service, &h, res);
    }
    if (effective_net_strict() && node &&
        strcasecmp(node, "localhost") != 0 && strcasecmp(node, "localhost.") != 0) {
        struct in_addr tmp4;
        struct in6_addr tmp6;
        if (inet_pton(AF_INET, node, &tmp4) == 1 || inet_pton(AF_INET6, node, &tmp6) == 1) {
            struct addrinfo h = {0};
            if (hints) h = *hints;
            h.ai_flags = (h.ai_flags & ~AI_ADDRCONFIG) | AI_NUMERICHOST;
            return real_gai(node, service, &h, res);
        }
        CNT(cnt_net_blocked);
        return EAI_NONAME;
    }
    return real_gai(node, service, hints, res);
}

// Synchronous deterministic getaddrinfo_a / gai_suspend / gai_error / gai_cancel (R4-36)
int getaddrinfo_a(int mode, struct gaicb *list[], int nitems, struct sigevent *sevp) {
    (void)sevp;
    if (!list || nitems < 0) return EAI_SYSTEM;
    bool any_failed = false;
    for (int i = 0; i < nitems; i++) {
        if (!list[i]) continue;
        list[i]->ar_result = NULL;
        int rc = getaddrinfo(list[i]->ar_name, list[i]->ar_service, list[i]->ar_request, &list[i]->ar_result);
        list[i]->__return = rc;
        if (rc != 0) any_failed = true;
    }
    if (mode == GAI_WAIT && any_failed) return EAI_AGAIN;
    return 0;
}
int gai_suspend(const struct gaicb *const list[], int nitems, const struct timespec *timeout) {
    (void)list; (void)nitems; (void)timeout;
    return 0;
}
int gai_error(struct gaicb *req) {
    return req ? req->__return : EAI_NONAME;
}
int gai_cancel(struct gaicb *req) {
    (void)req;
    return EAI_ALLDONE;
}

// Deterministic loopback-only getifaddrs() when net_strict >= 1 (R4-33)
typedef struct {
    struct ifaddrs ifa[2];
    char name[4];
    struct sockaddr_in sa4;
    struct sockaddr_in mask4;
    struct sockaddr_in6 sa6;
    struct sockaddr_in6 mask6;
} tear_det_ifaddrs_t;

int getifaddrs(struct ifaddrs **ifap) {
    static int (*real_getifaddrs)(struct ifaddrs **);
    if (!real_getifaddrs) real_getifaddrs = (int (*)(struct ifaddrs **))dlsym(RTLD_NEXT, "getifaddrs");
    if (is_passthrough() || effective_net_strict() < 1) {
        return real_getifaddrs(ifap);
    }
    if (!ifap) { errno = EINVAL; return -1; }
    tear_det_ifaddrs_t *blk = (tear_det_ifaddrs_t *)calloc(1, sizeof(*blk));
    if (!blk) { errno = ENOMEM; return -1; }
    strcpy(blk->name, "lo");
    blk->sa4.sin_family = AF_INET;
    blk->sa4.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
    blk->mask4.sin_family = AF_INET;
    blk->mask4.sin_addr.s_addr = htonl(0xff000000u);
    blk->sa6.sin6_family = AF_INET6;
    blk->sa6.sin6_addr = in6addr_loopback;
    blk->mask6.sin6_family = AF_INET6;
    memset(&blk->mask6.sin6_addr, 0xff, sizeof(blk->mask6.sin6_addr));

    blk->ifa[0].ifa_next = &blk->ifa[1];
    blk->ifa[0].ifa_name = blk->name;
    blk->ifa[0].ifa_flags = IFF_UP | IFF_LOOPBACK | IFF_RUNNING;
    blk->ifa[0].ifa_addr = (struct sockaddr *)&blk->sa4;
    blk->ifa[0].ifa_netmask = (struct sockaddr *)&blk->mask4;

    blk->ifa[1].ifa_next = NULL;
    blk->ifa[1].ifa_name = blk->name;
    blk->ifa[1].ifa_flags = IFF_UP | IFF_LOOPBACK | IFF_RUNNING;
    blk->ifa[1].ifa_addr = (struct sockaddr *)&blk->sa6;
    blk->ifa[1].ifa_netmask = (struct sockaddr *)&blk->mask6;

    *ifap = &blk->ifa[0];
    return 0;
}

void freeifaddrs(struct ifaddrs *ifa) {
    static void (*real_freeifaddrs)(struct ifaddrs *);
    if (!real_freeifaddrs) real_freeifaddrs = (void (*)(struct ifaddrs *))dlsym(RTLD_NEXT, "freeifaddrs");
    if (!ifa) return;
    tear_det_ifaddrs_t *blk = (tear_det_ifaddrs_t *)ifa;
    if (ifa->ifa_name == blk->name && ifa->ifa_next == &blk->ifa[1]) {
        free(blk);
        return;
    }
    real_freeifaddrs(ifa);
}

// libc interposers for adjtimex / clock_adjtime / POSIX timers / socket (R4-07, R4-14, R4-26, R4-37)
int adjtimex(struct timex *tx) {
    long r = handle_adjtimex_common(tx);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (int)r;
}
int ntp_adjtime(struct timex *tx) {
    return adjtimex(tx);
}
int clock_adjtime(clockid_t clk_id, struct timex *tx) {
    if (is_passthrough()) {
        long r = tear_raw_syscall6(SYS_clock_adjtime, clk_id, (long)tx, 0, 0, 0, 0);
        if (r < 0) { errno = (int)(-r); return -1; }
        return (int)r;
    }
    long r = handle_adjtimex_common(tx);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (int)r;
}
int setitimer(__itimer_which_t which, const struct itimerval *new_val, struct itimerval *old_val) {
    if (is_passthrough()) {
        long r = tear_raw_syscall6(SYS_setitimer, which, (long)new_val, (long)old_val, 0, 0, 0);
        if (r < 0) { errno = (int)(-r); return -1; }
        return 0;
    }
    (void)which; (void)new_val; (void)old_val;
    errno = EPERM;
    return -1;
}
unsigned int alarm(unsigned int seconds) {
    if (is_passthrough()) {
#ifdef SYS_alarm
        return (unsigned int)tear_raw_syscall6(SYS_alarm, seconds, 0, 0, 0, 0, 0);
#else
        struct itimerval it, old;
        it.it_interval.tv_sec = 0;
        it.it_interval.tv_usec = 0;
        it.it_value.tv_sec = (time_t)seconds;
        it.it_value.tv_usec = 0;
        if (tear_raw_syscall6(SYS_setitimer, ITIMER_REAL, (long)&it, (long)&old, 0, 0, 0) < 0) {
            return 0;
        }
        return (unsigned int)(old.it_value.tv_sec + (old.it_value.tv_usec >= 500000 ? 1 : 0));
#endif
    }
    (void)seconds;
    return 0;
}
int timer_create(clockid_t clockid, struct sigevent *sevp, timer_t *timerid) {
    if (is_passthrough()) {
        long r = tear_raw_syscall6(SYS_timer_create, clockid, (long)sevp, (long)timerid, 0, 0, 0);
        if (r < 0) { errno = (int)(-r); return -1; }
        return 0;
    }
    (void)clockid; (void)sevp; (void)timerid;
    errno = EPERM;
    return -1;
}
int socket(int domain, int type, int protocol) {
    if (!is_passthrough() && effective_net_strict() >= 1 &&
        domain != AF_INET && domain != AF_INET6 && domain != AF_UNIX && domain != AF_NETLINK) {
        CNT(cnt_net_blocked);
        errno = EACCES;
        return -1;
    }
    long r = tear_raw_syscall6(SYS_socket, domain, type, protocol, 0, 0, 0);
    if (r < 0) { errno = (int)(-r); return -1; }
    return (int)r;
}

int connect(int sockfd, const struct sockaddr *addr, socklen_t addrlen) {
    long r = is_passthrough()
        ? tear_raw_syscall6(SYS_connect, sockfd, (long)addr, (long)addrlen, 0, 0, 0)
        : handle_connect(sockfd, addr, addrlen);
    if (r < 0 && r > -4096) { errno = (int)(-r); return -1; }
    return (int)r;
}

ssize_t sendto(int sockfd, const void *buf, size_t len, int flags,
               const struct sockaddr *dest_addr, socklen_t addrlen) {
    long r = is_passthrough()
        ? tear_raw_syscall6(SYS_sendto, sockfd, (long)buf, (long)len, flags, (long)dest_addr, (long)addrlen)
        : handle_sendto(sockfd, buf, len, flags, dest_addr, addrlen);
    if (r < 0 && r > -4096) { errno = (int)(-r); return -1; }
    return (ssize_t)r;
}

ssize_t sendmsg(int sockfd, const struct msghdr *msg, int flags) {
    long r = is_passthrough()
        ? tear_raw_syscall6(SYS_sendmsg, sockfd, (long)msg, flags, 0, 0, 0)
        : handle_sendmsg(sockfd, msg, flags);
    if (r < 0 && r > -4096) { errno = (int)(-r); return -1; }
    return (ssize_t)r;
}

int sendmmsg(int sockfd, struct mmsghdr *msgvec, unsigned int vlen, int flags) {
    long r = is_passthrough()
        ? tear_raw_syscall6(SYS_sendmmsg, sockfd, (long)msgvec, vlen, flags, 0, 0)
        : handle_sendmmsg(sockfd, msgvec, vlen, flags);
    if (r < 0 && r > -4096) { errno = (int)(-r); return -1; }
    return (int)r;
}

// ---------------- Portable musl libm (tmath) Overrides (Bit-Identical x86_64 & ARM64!) ----------------
#define EXPORT_MATH1(fn) \
    extern double tear_m_##fn(double); \
    double fn(double x) { CNT(cnt_math); return tear_m_##fn(x); }
#define EXPORT_MATH2(fn) \
    extern double tear_m_##fn(double, double); \
    double fn(double x, double y) { CNT(cnt_math); return tear_m_##fn(x, y); }

EXPORT_MATH1(sin)
EXPORT_MATH1(cos)
EXPORT_MATH1(tan)
EXPORT_MATH1(asin)
EXPORT_MATH1(acos)
EXPORT_MATH1(atan)
EXPORT_MATH2(atan2)
EXPORT_MATH1(exp)
EXPORT_MATH1(exp2)
EXPORT_MATH1(log)
EXPORT_MATH1(log2)
EXPORT_MATH1(log10)
EXPORT_MATH2(pow)
EXPORT_MATH1(sinh)
EXPORT_MATH1(cosh)
EXPORT_MATH1(tanh)
EXPORT_MATH1(asinh)
EXPORT_MATH1(acosh)
EXPORT_MATH1(atanh)
EXPORT_MATH1(expm1)
EXPORT_MATH1(log1p)
EXPORT_MATH1(cbrt)
EXPORT_MATH2(hypot)

void sincos(double x, double *s, double *c) {
    CNT(cnt_math);
    if (s) *s = tear_m_sin(x);
    if (c) *c = tear_m_cos(x);
}

// ---------------- Constructor & Destructor ----------------
static tear_shm_t *tear_sql_get_shm(void) { return g_shm; }
static int tear_sql_is_main_thread(void) { return tls_is_main ? 1 : 0; }
#include "../sqlite3_ext_min.h"

__attribute__((constructor(101)))
static void tear_det_init(void) {
    g_main_tid = (pid_t)tear_raw_syscall6(SYS_gettid, 0, 0, 0, 0, 0, 0);
    g_real_uid = (uid_t)tear_raw_syscall6(SYS_getuid, 0, 0, 0, 0, 0, 0);
    g_real_gid = (gid_t)tear_raw_syscall6(SYS_getgid, 0, 0, 0, 0, 0, 0);
    tls_is_main = true;
    setup_trampoline_page();

    Dl_info dli;
    if (dladdr((const void *)&tear_det_init, &dli) && dli.dli_fname) {
        if (!realpath(dli.dli_fname, g_self_so_path)) {
            strncpy(g_self_so_path, dli.dli_fname, sizeof(g_self_so_path) - 1);
        }
        const char *slash = strrchr(g_self_so_path, '/');
        if (slash) {
            size_t dlen = (size_t)(slash - g_self_so_path);
            if (dlen + 20 < sizeof(g_self_audit_path)) {
                memcpy(g_self_audit_path, g_self_so_path, dlen);
                strcpy(g_self_audit_path + dlen, "/libtear_audit.so");
            }
        }
    }

    const char *pt_child = getenv("TEAR_PASSTHROUGH_CHILD");
    if (pt_child && strcmp(pt_child, "1") == 0) {
        g_passthrough_child = true;
        default_shm.mode = TEAR_MODE_PASSTHROUGH;
        g_shm = &default_shm;
        g_net_strict = 0;
        g_bun_pool_gate = false;
        g_spoof_1cpu = false;
        g_timer_mode = TIMER_OFF;
        // Install ONLY the SIGSYS handler so inherited seccomp traps forward cleanly
        static int (*real_sa)(int, const struct sigaction *, struct sigaction *);
        if (!real_sa) real_sa = (int (*)(int, const struct sigaction *, struct sigaction *))dlsym(RTLD_NEXT, "sigaction");
        struct sigaction sa;
        memset(&sa, 0, sizeof(sa));
        sa.sa_sigaction = sigsys_handler;
        sa.sa_flags = SA_SIGINFO | SA_NODEFER;
        sigemptyset(&sa.sa_mask);
        real_sa(SIGSYS, &sa, NULL);
        g_sigsys_installed = 1;
        ensure_segv_guard_handler();
        return;
    }

    bool existing_shm_page = false;
    const char *shm_path = getenv("TEAR_SHM_PATH");
    if (shm_path && shm_path[0]) {
        strncpy(g_shm_path_saved, shm_path, sizeof(g_shm_path_saved) - 1);
        int fd = (int)tear_raw_syscall6(SYS_openat, AT_FDCWD, (long)shm_path, O_RDWR | O_CREAT | O_CLOEXEC, 0600, 0, 0);
        if (fd >= 0) {
            struct stat st;
            bool file_initialized_shm = false;
            if (tear_raw_syscall6(SYS_fstat, fd, (long)&st, 0, 0, 0, 0) == 0) {
                if (st.st_size < (off_t)sizeof(tear_shm_t)) {
                    if (tear_raw_syscall6(SYS_ftruncate, fd, sizeof(tear_shm_t), 0, 0, 0, 0) == 0) {
                        tear_raw_syscall6(SYS_pwrite64, fd, (long)&default_shm, sizeof(tear_shm_t), 0, 0, 0);
                    }
                } else {
                    uint64_t magic = 0;
                    if (tear_raw_syscall6(SYS_pread64, fd, (long)&magic, (long)sizeof magic, 0, 0, 0) == (long)sizeof magic &&
                        magic == TEAR_SHM_MAGIC) {
                        file_initialized_shm = true;
                    }
                }
            }
            void *p = (void *)tear_raw_syscall6(SYS_mmap, 0, sizeof(tear_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
            tear_raw_syscall6(SYS_close, fd, 0, 0, 0, 0, 0);
            if ((long)p > 0 || (uintptr_t)p < (uintptr_t)-4096ULL) {
                g_shm = (tear_shm_t *)p;
                existing_shm_page = file_initialized_shm;
            }
        }
    }

    const char *seed_env = getenv("TEAR_SEED");
    if (!existing_shm_page && seed_env && g_shm->magic == TEAR_SHM_MAGIC && g_shm->rng_counter == 0) {
        g_shm->seed = strtoull(seed_env, NULL, 0);
    }

    // Scrub ELF auxiliary vector AT_RANDOM (16 bytes on stack used by Swift/Go/glibc)
    uint8_t *at_rand = (uint8_t *)getauxval(AT_RANDOM);
    if (at_rand) {
        uint64_t r0 = splitmix64_stateless(g_shm->seed ^ 0x415452414e443031ULL, 0);
        uint64_t r1 = splitmix64_stateless(g_shm->seed ^ 0x415452414e443031ULL, 1);
        memcpy(at_rand, &r0, 8);
        memcpy(at_rand + 8, &r1, 8);
    }

    const char *tm = existing_shm_page ? NULL : getenv("TEAR_TIMER_MODE");
    if (tm) {
        if (!strcmp(tm, "idle") || !strcmp(tm, "auto")) g_timer_mode = TIMER_IDLE;
        else if (!strcmp(tm, "external")) g_timer_mode = TIMER_EXTERNAL;
        else g_timer_mode = TIMER_OFF;
        g_shm->timer_mode = g_timer_mode == TIMER_IDLE ? TEAR_TIMER_AUTO :
                            g_timer_mode == TIMER_EXTERNAL ? TEAR_TIMER_EXTERNAL : TEAR_TIMER_OFF;
    } else if (g_shm->timer_mode == TEAR_TIMER_AUTO) {
        g_timer_mode = TIMER_IDLE;
    } else if (g_shm->timer_mode == TEAR_TIMER_EXTERNAL) {
        g_timer_mode = TIMER_EXTERNAL;
    }
    const char *grace = getenv("TEAR_IDLE_GRACE_US");
    if (grace) g_idle_grace_ns = strtoull(grace, NULL, 10) * 1000ULL;

    if (getenv("TEAR_NO_1CPU")) g_spoof_1cpu = false;
    if (getenv("TEAR_NO_BUN_POOL_GATE")) g_bun_pool_gate = false;
    if (g_bun_pool_gate) {
        // Prevent JSC concurrent GC Collector Thread from contending on JSC::Heap WTF::Lock
        // and sending the main thread into WTF::ParkingLot::parkConditionally -> clock_gettime(CLOCK_REALTIME) (R4-17).
        setenv("BUN_JSC_useConcurrentGC", "0", 0);
    }
    const char *ns_env = getenv("TEAR_NET_STRICT");
    if (ns_env && ns_env[0]) {
        int v = atoi(ns_env);
        g_net_strict = (v > 0) ? v : 1;
    }
    if (getenv("TEAR_STRICT_EXEC")) g_strict_exec = true;
    if (getenv("TEAR_STRICT_SLEEP")) g_strict_sleep = true;
    if (getenv("TEAR_FIXED_INO")) g_fixed_ino = true;

    const char *sw = getenv("TEAR_SWITCH_PORT");
    if (sw) g_switch_port = (uint16_t)atoi(sw);
    const char *usw = getenv("TEAR_UDP_SWITCH_PORT");
    if (usw) g_udp_switch_port = (uint16_t)atoi(usw);
    const char *lp = getenv("TEAR_LINK_PORT");
    if (lp) g_link_port = (uint16_t)atoi(lp);
    const char *alp = getenv("TEAR_ALLOW_LOOPBACK_PORTS");
    if (alp && alp[0]) {
        strncpy(g_allow_loopback_ports_str, alp, sizeof(g_allow_loopback_ports_str) - 1);
        g_allow_loopback_ports_str[sizeof(g_allow_loopback_ports_str) - 1] = '\0';
        const char *p = alp;
        while (*p && g_allow_loopback_ports_len < MAX_ALLOW_LOOPBACK_PORTS) {
            while (*p == ',' || *p == ' ') p++;
            if (!*p) break;
            int v = atoi(p);
            if (v > 0 && v <= 65535) g_allow_loopback_ports[g_allow_loopback_ports_len++] = (uint16_t)v;
            while (*p && *p != ',') p++;
        }
    }
    const char *dd = getenv("TEAR_DATA_DIR");
    if (dd && dd[0]) {
        resolve_path_symlinks(NULL, 0, dd, true, g_data_dir, sizeof(g_data_dir));
        g_data_dir_len = strlen(g_data_dir);
        while (g_data_dir_len > 1 && g_data_dir[g_data_dir_len - 1] == '/') g_data_dir[--g_data_dir_len] = '\0';
    }
    const char *sd = getenv("TEAR_SHARED_DIR");
    if (sd && sd[0]) {
        resolve_path_symlinks(NULL, 0, sd, true, g_shared_dir, sizeof(g_shared_dir));
        g_shared_dir_len = strlen(g_shared_dir);
        while (g_shared_dir_len > 1 && g_shared_dir[g_shared_dir_len - 1] == '/') g_shared_dir[--g_shared_dir_len] = '\0';
    }
    const char *hm = getenv("HOME");
    if (hm && hm[0] == '/' && hm[1] != '\0') {
        resolve_path_symlinks(NULL, 0, hm, true, g_home_dir, sizeof(g_home_dir));
        g_home_dir_len = strlen(g_home_dir);
        while (g_home_dir_len > 1 && g_home_dir[g_home_dir_len - 1] == '/') g_home_dir[--g_home_dir_len] = '\0';
        if (g_home_dir_len <= 1) g_home_dir_len = 0;
    }
    const char *um = getenv("TEAR_UNAME_MACHINE");
    if (um && um[0]) { strncpy(g_uname_machine, um, sizeof(g_uname_machine) - 1); g_uname_machine[sizeof(g_uname_machine) - 1] = '\0'; }

#if defined(__x86_64__)
    if (!getenv("TEAR_NO_TSC_TRAP")) {
        static int (*real_sa)(int, const struct sigaction *, struct sigaction *);
        if (!real_sa) real_sa = (int (*)(int, const struct sigaction *, struct sigaction *))dlsym(RTLD_NEXT, "sigaction");
        struct sigaction old_segv = {0};
        struct sigaction segv_sa = {0};
        segv_sa.sa_sigaction = tsc_sigsegv_handler;
        segv_sa.sa_flags = SA_SIGINFO | SA_NODEFER;
        sigemptyset(&segv_sa.sa_mask);
        if (real_sa(SIGSEGV, &segv_sa, &old_segv) == 0) {
            if (old_segv.sa_handler != SIG_DFL && old_segv.sa_handler != SIG_IGN) {
                g_chained_sigsegv = old_segv;
                g_has_chained_sigsegv = true;
            }
            g_segv_handler_installed = true;
            if (tear_raw_syscall6(SYS_prctl, PR_SET_TSC, PR_TSC_SIGSEGV, 0, 0, 0, 0) == 0) {
                g_tsc_trap = true;
            }
        }
    }
#endif
    ensure_segv_guard_handler();

    patch_vdso();
#if defined(__x86_64__)
    const char *bssl_off = getenv("TEAR_PATCH_BSSL_OFFSET");
    if (bssl_off && bssl_off[0]) {
        // Hot-patch statically linked BoringSSL CRYPTO_sysrand(uint8_t *out, size_t len) (defeats hardware RDRAND in workerd!)
        uintptr_t exe_phdr = (uintptr_t)getauxval(AT_PHDR);
        const Elf64_Phdr *eph = (const Elf64_Phdr *)exe_phdr;
        size_t ephnum = (size_t)getauxval(AT_PHNUM);
        uintptr_t exe_base = 0;
        for (size_t i = 0; i < ephnum; i++) {
            if (eph[i].p_type == PT_PHDR) { exe_base = exe_phdr - eph[i].p_vaddr; break; }
        }
        uintptr_t target_va = exe_base + strtoull(bssl_off, NULL, 0);
        uintptr_t pg = target_va & ~4095ULL;
        if (tear_raw_syscall6(SYS_mprotect, (long)pg, 8192, PROT_READ | PROT_WRITE | PROT_EXEC, 0, 0, 0) == 0) {
            write_vdso_jmp((void *)target_va, (void *)fill_det_random, 32);
            tear_raw_syscall6(SYS_mprotect, (long)pg, 8192, PROT_READ | PROT_EXEC, 0, 0, 0);
        }
    }
#endif
    const char *ossl_mode = getenv("TEAR_OSSL_MODE");
    if (ossl_mode && ossl_mode[0]) {
        strncpy(g_ossl_mode_str, ossl_mode, sizeof(g_ossl_mode_str) - 1);
        g_ossl_mode_str[sizeof(g_ossl_mode_str) - 1] = '\0';
        init_ossl_hooks(ossl_mode);
    }
    ensure_vpid();
    install_swift_concurrency_hooks();
    if (!getenv("TEAR_NO_SECCOMP")) {
        install_seccomp_trap();
    }
}

__attribute__((destructor))
static void tear_det_fini(void) {
    if (!getenv("TEAR_DET_SUMMARY")) return;
    char buf[768];
    int n = snprintf(buf, sizeof(buf),
        "[libtear_det] clock(libc=%llu vdso=%llu seccomp=%llu tsc=%llu) "
        "rand(libc=%llu vdso=%llu seccomp=%llu dev=%llu) "
        "fs(stat=%llu wr=%llu dirsort=%llu mktemp=%llu) "
        "sys(uname=%llu math=%llu timers=%llu poolgates=%llu exec=%llu/%llu) "
        "net(redir=%llu blk=%llu dns=%llu)\n",
        (unsigned long long)g_shm->cnt_libc_clock,
        (unsigned long long)g_shm->cnt_vdso_clock,
        (unsigned long long)g_shm->cnt_seccomp_clock,
        (unsigned long long)g_shm->cnt_tsc_traps,
        (unsigned long long)g_shm->cnt_libc_rand,
        (unsigned long long)g_shm->cnt_vdso_rand,
        (unsigned long long)g_shm->cnt_seccomp_rand,
        (unsigned long long)g_shm->cnt_dev_rand,
        (unsigned long long)g_shm->cnt_stat,
        (unsigned long long)g_shm->cnt_write_tracked,
        (unsigned long long)g_shm->cnt_readdir_sorted,
        (unsigned long long)g_shm->cnt_mkdtemp,
        (unsigned long long)g_shm->cnt_uname,
        (unsigned long long)g_shm->cnt_math,
        (unsigned long long)g_shm->cnt_timers_fired,
        (unsigned long long)g_shm->cnt_pool_gates,
        (unsigned long long)g_shm->cnt_execve,
        (unsigned long long)g_shm->cnt_execve_blocked,
        (unsigned long long)g_shm->cnt_net_redirect,
        (unsigned long long)g_shm->cnt_net_blocked,
        (unsigned long long)g_shm->cnt_dns);
    if (n > 0) tear_raw_syscall6(SYS_write, 2, (long)buf, n, 0, 0, 0);
}

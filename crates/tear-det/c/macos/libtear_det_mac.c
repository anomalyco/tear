// libtear_det_mac.c: macOS determinism interposition + inline hooking + virtual timer + network dylib.
// Loaded via DYLD_INSERT_LIBRARIES on SIP-enabled macOS (ARM64 + x86_64).
// Note: Mach-O __DATA,__interpose rebinds imports of all OTHER images, while calls inside this
// dylib itself reach the real libSystem/framework implementations directly.

#include <stdio.h>
#include <stdint.h>
#include <stddef.h>
#include <stdbool.h>
#include <stdlib.h>
#include <stdarg.h>
#include <string.h>
#include <strings.h>
#include <unistd.h>
#include <fcntl.h>
#include <errno.h>
#include <time.h>
#include <pthread.h>
#include <dirent.h>
#include <netdb.h>
#include <dlfcn.h>
#include <pwd.h>
#include <poll.h>
#include <spawn.h>
#include <signal.h>
#include <execinfo.h>
#include <math.h>
#include <limits.h>
#include <arpa/inet.h>
#include <netinet/in.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <sys/mount.h>
#include <sys/time.h>
#include <sys/times.h>
#include <sys/stat.h>
#include <sys/mman.h>
#include <sys/uio.h>
#include <sys/utsname.h>
#include <sys/sysctl.h>
#include <sys/resource.h>
#include <sys/event.h>
#include <sys/select.h>
#include <sys/random.h>
#include <mach/mach.h>
#include <mach/mach_time.h>
#include <uuid/uuid.h>
#include <libkern/OSCacheControl.h>
#include <mach-o/dyld.h>
#include <mach-o/loader.h>
#include <sched.h>
#include <sys/attr.h>

#include "../tear_shm.h"

#ifndef MAP_JIT
#define MAP_JIT 0x0800
#endif
#ifndef F_GETPATH
#define F_GETPATH 50
#endif

#define DYLD_INTERPOSE(_replacement, _replacee)                                      \
    __attribute__((used)) static struct {                                            \
        const void *replacement;                                                     \
        const void *replacee;                                                        \
    } _interpose_##_replacee __attribute__((section("__DATA,__interpose"))) = {      \
        (const void *)(unsigned long)&_replacement, (const void *)(unsigned long)&_replacee};

// ---- External framework / private libSystem declarations ----
typedef int32_t CCRNGStatus;
extern CCRNGStatus CCRandomGenerateBytes(void *bytes, size_t count);
extern int CCRandomCopyBytes(const void *rnd, void *bytes, size_t count);
typedef const struct __SecRandom *SecRandomRef;
extern int SecRandomCopyBytes(SecRandomRef rnd, size_t count, void *bytes);
extern double CFAbsoluteTimeGetCurrent(void);
extern const void *CFUUIDCreate(const void *alloc);
extern const void *CFUUIDCreateWithBytes(const void *alloc,
    uint8_t b0, uint8_t b1, uint8_t b2, uint8_t b3,
    uint8_t b4, uint8_t b5, uint8_t b6, uint8_t b7,
    uint8_t b8, uint8_t b9, uint8_t b10, uint8_t b11,
    uint8_t b12, uint8_t b13, uint8_t b14, uint8_t b15);
extern const void *CFStringCreateWithCString(const void *alloc, const char *cStr, uint32_t encoding);
extern const void *CFNumberCreate(const void *alloc, long theType, const void *valuePtr);
extern const void *CFDictionaryCreate(const void *alloc, const void **keys, const void **values,
    long numValues, const void *keyCallBacks, const void *valueCallBacks);
extern const void *CFRetain(const void *cf);
extern const char kCFTypeDictionaryKeyCallBacks[];
extern const char kCFTypeDictionaryValueCallBacks[];

#ifndef TEAR_NO_NET_FRAMEWORKS
extern void *nw_endpoint_create_host(const char *hostname, const char *port);
extern const void *CFNetworkCopySystemProxySettings(void);
#endif

extern kern_return_t mach_get_times(uint64_t *absolute_time, uint64_t *continuous_time, struct timespec *tp);
extern uint64_t dispatch_time(uint64_t when, int64_t delta);
extern ssize_t __read_nocancel(int, void *, size_t);
extern ssize_t __write_nocancel(int, const void *, size_t);
extern int __open_nocancel(const char *, int, ...);
typedef void (*getaddrinfo_async_callback)(int32_t status, struct addrinfo *res, void *context);
extern int32_t getaddrinfo_async_start(mach_port_t *p, const char *nodename, const char *servname,
                                       const struct addrinfo *hints, getaddrinfo_async_callback callback,
                                       void *context);
extern char ***_NSGetEnviron(void);
extern int proc_pid_rusage(int pid, int flavor, rusage_info_t *buffer);
extern kern_return_t mk_timer_arm(mach_port_name_t name, uint64_t expire_time);
extern kern_return_t mk_timer_arm_leeway(mach_port_name_t name, uint64_t mk_timer_flags,
                                         uint64_t mk_timer_expire_time, uint64_t mk_timer_leeway);

typedef void (*tear_dnssd_query_cb)(
    void *sdRef, uint32_t flags, uint32_t interfaceIndex, int32_t errorCode,
    const char *fullname, uint16_t rrtype, uint16_t rrclass,
    uint16_t rdlen, const void *rdata, uint32_t ttl, void *context);
extern int32_t DNSServiceQueryRecord(
    void **sdRef, uint32_t flags, uint32_t interfaceIndex, const char *fullname,
    uint16_t rrtype, uint16_t rrclass, tear_dnssd_query_cb callBack, void *context);
extern int32_t DNSServiceQueryRecordWithAttribute(
    void **sdRef, uint32_t flags, uint32_t interfaceIndex, const char *fullname,
    uint16_t rrtype, uint16_t rrclass, const void *attr, tear_dnssd_query_cb callBack, void *context);

extern void tear_install_objc_urlsession_swizzle(uint16_t proxy_port);
extern void tear_install_objc_ident_swizzle(void);
extern int __openat_nocancel(int, const char *, int, ...);
extern int __close_nocancel(int);
extern int open_dprotected_np(const char *, int, int, int, ...);
extern ssize_t __pwrite_nocancel(int, const void *, size_t, off_t);
extern ssize_t __writev_nocancel(int, const struct iovec *, int);
extern ssize_t __pwritev_nocancel(int, const struct iovec *, int, off_t);
extern ssize_t __getdirentries64(int fd, void *buf, size_t bufsize, off_t *basep);
extern void *_Block_copy(const void *aBlock);
extern void _Block_release(const void *aBlock);
extern void dispatch_after(uint64_t when, void *queue, void *block);
extern void dispatch_after_f(uint64_t when, void *queue, void *context, void (*work)(void *));
extern void dispatch_source_set_timer(void *source, uint64_t start, uint64_t interval, uint64_t leeway);
extern intptr_t dispatch_semaphore_wait(void *dsema, uint64_t timeout);
extern int __ulock_wait(uint32_t operation, void *addr, uint64_t value, uint32_t timeout);
extern int __ulock_wait2(uint32_t operation, void *addr, uint64_t value, uint64_t timeout, uint64_t value2);
extern int __ulock_wake(uint32_t operation, void *addr, uint64_t wake_value);
#ifndef TEAR_NO_NET_FRAMEWORKS
extern const void *SCDynamicStoreCopyLocalHostName(const void *store);
extern const void *SCDynamicStoreCopyComputerName(const void *store, uint32_t *nameEncoding);
#endif

struct tear_kevent_qos_s {
    uint64_t ident;
    int16_t  filter;
    uint16_t flags;
    int32_t  qos;
    uint64_t udata;
    uint32_t fflags;
    uint32_t xflags;
    int64_t  data;
    uint64_t ext[4];
};
extern int kevent_qos(int kq, const struct tear_kevent_qos_s *changelist, int nchanges,
                      struct tear_kevent_qos_s *eventlist, int nevents,
                      void *data_out, size_t *data_available, unsigned int flags);
extern int kevent_id(uint64_t id, const struct tear_kevent_qos_s *changelist, int nchanges,
                     struct tear_kevent_qos_s *eventlist, int nevents,
                     void *data_out, size_t *data_available, unsigned int flags);

// ---- Global state ----
static tear_shm_t default_shm = {
    .magic = TEAR_SHM_MAGIC,
    .realtime_ns = TEAR_DEFAULT_EPOCH_NS,
    .epoch_ns = TEAR_DEFAULT_EPOCH_NS,
    .mono_base_ns = TEAR_DEFAULT_MONO_NS,
    .rng_counter = 0,
    .seed = TEAR_DEFAULT_SEED,
    .mode = TEAR_MODE_PATCH,
    .timer_mode = TEAR_TIMER_OFF,
    .vpid = 4242,
    .vppid = 4241,
    .vpid_alloc = 4242,
    .vtid_alloc = TEAR_VTID_BASE,
};
static tear_shm_t *volatile g_shm = &default_shm;
static volatile int g_init_state = 0;
static volatile int g_ready = 0;

static uint64_t g_real_start_ns = 0;
static mach_timebase_info_data_t g_real_tb = {1, 1};

#define MAX_SYS_RANGES 256
typedef struct { uintptr_t start, end; } addr_range_t;
static addr_range_t g_sys_ranges[MAX_SYS_RANGES];
static size_t g_num_sys_ranges = 0;
static uintptr_t g_sys_min = UINTPTR_MAX, g_sys_max = 0;

static bool is_apple_plumbing_image(const char *name) {
    if (!name) return false;
    return !strncmp(name, "/usr/lib/system/", 16) ||
           !strncmp(name, "/usr/lib/libxpc", 15) ||
           !strncmp(name, "/usr/lib/libnetwork", 19) ||
           !strncmp(name, "/System/Library/Frameworks/Security.framework/", 46) ||
           !strncmp(name, "/System/Library/Frameworks/CFNetwork.framework/", 47) ||
           !strncmp(name, "/System/Library/Frameworks/Network.framework/", 45) ||
           !strncmp(name, "/System/Library/PrivateFrameworks/", 34);
}

static void init_sys_ranges(void) {
    uint32_t n = _dyld_image_count();
    for (uint32_t i = 0; i < n && g_num_sys_ranges < MAX_SYS_RANGES; i++) {
        const char *name = _dyld_get_image_name(i);
        if (!is_apple_plumbing_image(name)) continue;
        const struct mach_header_64 *mh = (const struct mach_header_64 *)_dyld_get_image_header(i);
        if (!mh || mh->magic != MH_MAGIC_64) continue;
        intptr_t slide = _dyld_get_image_vmaddr_slide(i);
        const struct load_command *lc = (const struct load_command *)(mh + 1);
        for (uint32_t c = 0; c < mh->ncmds; c++) {
            if (lc->cmd == LC_SEGMENT_64) {
                const struct segment_command_64 *seg = (const struct segment_command_64 *)lc;
                if (!strcmp(seg->segname, "__TEXT") && seg->vmsize > 0) {
                    uintptr_t st = (uintptr_t)((intptr_t)seg->vmaddr + slide);
                    uintptr_t en = st + (uintptr_t)seg->vmsize;
                    g_sys_ranges[g_num_sys_ranges].start = st;
                    g_sys_ranges[g_num_sys_ranges].end = en;
                    if (st < g_sys_min) g_sys_min = st;
                    if (en > g_sys_max) g_sys_max = en;
                    g_num_sys_ranges++;
                    break;
                }
            }
            lc = (const struct load_command *)((const char *)lc + lc->cmdsize);
        }
    }
}

static inline bool caller_is_apple_sys(const void *ra) {
    uintptr_t a = (uintptr_t)ra;
    if (__builtin_expect(a < g_sys_min || a >= g_sys_max, 1)) return false;
    for (size_t i = 0; i < g_num_sys_ranges; i++) {
        if (a >= g_sys_ranges[i].start && a < g_sys_ranges[i].end) return true;
    }
    return false;
}

static inline uint64_t real_mach_to_ns(uint64_t ticks) {
    uint32_t num = g_real_tb.numer ? g_real_tb.numer : 1;
    uint32_t den = g_real_tb.denom ? g_real_tb.denom : 1;
    if (num == den) return ticks;
    return (uint64_t)(((__uint128_t)ticks * (__uint128_t)num) / (__uint128_t)den);
}

static inline uint64_t ns_to_real_mach(uint64_t ns) {
    uint32_t num = g_real_tb.numer ? g_real_tb.numer : 1;
    uint32_t den = g_real_tb.denom ? g_real_tb.denom : 1;
    if (num == den) return ns;
    return (uint64_t)(((__uint128_t)ns * (__uint128_t)den) / (__uint128_t)num);
}
static bool g_mach_real = false;
static bool g_mach_spin_guard = true;
static int g_net_strict = 0;
static char g_net_strict_str[16] = "";
static bool g_sort_dirs = true;
static bool g_stat_ino = true;
static bool g_fixed_ino = false;
static bool g_hook_pid = true;
static bool g_hook_tid = false;
static bool g_hook_user = true;
static bool g_off_all = false;
static bool g_off_clock = false;
static bool g_off_rand = false;
static bool g_off_stat = false;
static bool g_off_ident = false;
static bool g_nw_hook = true;
static bool g_cfproxy_hook = false;
static bool g_single_worker = false;
static int g_vtimer_mode = 0;      // 0 = off/frozen, 1 = auto-advance, 2 = external-shm-poll
static int g_ncpu = 2;             // virtual CPU count (default 2, 0 = real)
static uint16_t g_switch_port = 0; // HTTP/TCP switch port
static uint16_t g_udp_port = 0;    // UDP switch port
static uint16_t g_proxy_port = 0;  // HTTP forward proxy port
static uint16_t g_link_port = 0;   // TEAR_LINK_PORT
static uint16_t g_allow_loopback_ports[64];
static int g_allow_loopback_ports_len = 0;
static char g_allow_loopback_ports_str[256] = "";
static char g_ossl_mode_str[32] = "";
static bool g_is_root_proc = true;
static pid_t g_my_vpid = 4242;
static pid_t g_my_vppid = 4241;

static inline pid_t current_vpid(void) {
    if (g_is_root_proc && g_shm) {
        uint64_t vp = __atomic_load_n(&g_shm->vpid, __ATOMIC_RELAXED);
        if (vp >= 2) return (pid_t)vp;
    }
    return g_my_vpid;
}
static inline pid_t current_vppid(void) {
    if (g_is_root_proc && g_shm) {
        uint64_t vpp = __atomic_load_n(&g_shm->vppid, __ATOMIC_RELAXED);
        if (vpp >= 1) return (pid_t)vpp;
    }
    return g_my_vppid;
}
static uid_t g_real_uid = 0;
static gid_t g_real_gid = 0;
static char g_scratch_dir[PATH_MAX] = "";
static char g_data_dir[PATH_MAX] = "";
static size_t g_data_dir_len = 0;
static char g_shared_dir[PATH_MAX] = "";
static size_t g_shared_dir_len = 0;
static char g_dylib_path[PATH_MAX] = "";
static char g_shm_path_saved[PATH_MAX] = "";
static dev_t g_shm_dev = 0;
static ino_t g_shm_ino = 0;
static bool g_shm_dev_valid = false;
static volatile int g_shm_pwrite_epoch_seen = 0;
static volatile uint64_t g_mktemp_counter = 0;
static char g_inline_status[256] = "not_run";
static char g_ossl_status[256] = "not_run";

#define CNT(f) __atomic_add_fetch(&g_shm->f, 1, __ATOMIC_RELAXED)

static bool csv_has(const char *csv, const char *tok) {
    if (!csv || !tok) return false;
    size_t tl = strlen(tok);
    for (const char *p = csv; *p;) {
        const char *c = strchr(p, ',');
        size_t l = c ? (size_t)(c - p) : strlen(p);
        if (l == tl && strncmp(p, tok, tl) == 0) return true;
        if (!c) break;
        p = c + 1;
    }
    return false;
}

static void init_ossl_hooks(const char *mode);
void tear_note_cfproxy_hook(void) { CNT(cnt_cfproxy_hook); }
void tear_note_ident_hook(void) { CNT(cnt_uname); }
static void install_swift_concurrency_hooks(void);


/* Whether DYLD_INSERT_LIBRARIES names this library: a launch dyld interposed, the variable SIP
 * strips through /bin/sh and /usr/bin/env. A later dlopen of the library (sqlite's
 * loadExtension) or another inserted library doesn't count. */
static bool dyld_inserted_this_shim(void) {
    const char *list = getenv("DYLD_INSERT_LIBRARIES");
    if (!list || !list[0] || !g_dylib_path[0]) return false;
    char self_real[PATH_MAX];
    if (!realpath(g_dylib_path, self_real)) strlcpy(self_real, g_dylib_path, sizeof self_real);
    for (const char *p = list; *p;) {
        const char *end = strchr(p, ':');
        size_t len = end ? (size_t)(end - p) : strlen(p);
        if (len > 0 && len < PATH_MAX) {
            char entry[PATH_MAX], entry_real[PATH_MAX];
            memcpy(entry, p, len);
            entry[len] = '\0';
            if (!strcmp(realpath(entry, entry_real) ? entry_real : entry, self_real)) return true;
        }
        if (!end) break;
        p = end + 1;
    }
    return false;
}

/* With TEAR_SIMULATE_SIP_SHELL_STRIP set, an image under a SIP-protected path that loaded the
 * shim anyway (a Mac with SIP disabled) acts as SIP would have made it: no DYLD_* in its
 * environment, no claim, no hooks, so what it execs runs without the shim, as with SIP on. */
static bool is_sip_protected_path(const char *p) {
    static const char *const prefixes[] = {"/bin/", "/sbin/", "/usr/bin/", "/usr/sbin/",
                                           "/usr/libexec/", "/System/"};
    for (size_t i = 0; i < sizeof prefixes / sizeof prefixes[0]; i++) {
        if (!strncmp(p, prefixes[i], strlen(prefixes[i]))) return true;
    }
    return false;
}

static void simulate_sip_strip_of_this_image(void) {
    if (!getenv("TEAR_SIMULATE_SIP_SHELL_STRIP")) return;
    char exe[PATH_MAX], exe_real[PATH_MAX];
    uint32_t size = sizeof exe;
    if (_NSGetExecutablePath(exe, &size) != 0) return;
    if (!is_sip_protected_path(realpath(exe, exe_real) ? exe_real : exe)) return;
    char **env = *_NSGetEnviron();
    for (size_t i = 0; env && env[i];) {
        if (!strncmp(env[i], "DYLD_", 5)) {
            char name[256];
            const char *eq = strchr(env[i], '=');
            size_t n = eq ? (size_t)(eq - env[i]) : strlen(env[i]);
            if (n >= sizeof name) n = sizeof name - 1;
            memcpy(name, env[i], n);
            name[n] = '\0';
            unsetenv(name);
            continue; /* unsetenv shifted the entries down */
        }
        i++;
    }
    g_off_all = true;
}

/* tear_shm_t.shim_pid: the first image launched with the shim claims the page with its pid. */
static void shim_claim_page(void) {
    if (!dyld_inserted_this_shim()) return;
    uint32_t expected = 0;
    __atomic_compare_exchange_n(&g_shm->shim_pid, &expected, (uint32_t)getpid(), false,
                                __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
}

/* An execve replaces this image: give the claim up first, so the next image holds it only if
 * it loads the shim too. Returns whether it was ours, to take back if the exec fails. */
static bool shim_release_for_exec(void) {
    uint32_t me = (uint32_t)getpid();
    return __atomic_compare_exchange_n(&g_shm->shim_pid, &me, 0, false, __ATOMIC_SEQ_CST,
                                       __ATOMIC_SEQ_CST);
}

static void shim_reclaim_after_failed_exec(bool released) {
    if (!released) return;
    uint32_t expected = 0;
    __atomic_compare_exchange_n(&g_shm->shim_pid, &expected, (uint32_t)getpid(), false,
                                __ATOMIC_SEQ_CST, __ATOMIC_SEQ_CST);
}

static void tear_init_once(void) {
    int expected = 0;
    if (!__atomic_compare_exchange_n(&g_init_state, &expected, 1, false, __ATOMIC_ACQ_REL, __ATOMIC_ACQUIRE)) {
        return;
    }
    mach_timebase_info(&g_real_tb);
    init_sys_ranges();
    g_real_uid = getuid();
    g_real_gid = getgid();
    struct timespec rts;
    if (clock_gettime(CLOCK_REALTIME, &rts) == 0) {
        g_real_start_ns = (uint64_t)rts.tv_sec * 1000000000ULL + (uint64_t)rts.tv_nsec;
    }

    Dl_info dli;
    if (dladdr((const void *)&tear_init_once, &dli) && dli.dli_fname) {
        strlcpy(g_dylib_path, dli.dli_fname, sizeof g_dylib_path);
    }

    simulate_sip_strip_of_this_image();

    bool existing_shm_page = false;
    const char *shm_path = getenv("TEAR_SHM_PATH");
    if (shm_path && shm_path[0]) {
        strlcpy(g_shm_path_saved, shm_path, sizeof g_shm_path_saved);
        int fd = open(shm_path, O_RDWR | O_CREAT, 0600);
        if (fd >= 0) {
            struct stat st;
            bool file_initialized_shm = false;
            if (fstat(fd, &st) == 0) {
                g_shm_dev = st.st_dev;
                g_shm_ino = st.st_ino;
                g_shm_dev_valid = true;
                if (st.st_size < (off_t)sizeof(tear_shm_t)) {
                    tear_shm_t init_buf = default_shm;
                    if (st.st_size >= 48) {
                        pread(fd, &init_buf, (size_t)st.st_size < sizeof(init_buf) ? (size_t)st.st_size : sizeof(init_buf), 0);
                        if (init_buf.vpid_alloc == 0) init_buf.vpid_alloc = 4243;
                        if (init_buf.vtid_alloc == 0) init_buf.vtid_alloc = TEAR_VTID_BASE;
                    }
                    pwrite(fd, &init_buf, sizeof init_buf, 0);
                } else {
                    uint64_t magic = 0;
                    if (pread(fd, &magic, sizeof magic, 0) == (ssize_t)sizeof magic && magic == TEAR_SHM_MAGIC) {
                        file_initialized_shm = true;
                    }
                }
            }
            void *p = mmap(NULL, sizeof(tear_shm_t), PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
            close(fd);
            if (p != MAP_FAILED) {
                g_shm = (tear_shm_t *)p;
                existing_shm_page = file_initialized_shm;
                shim_claim_page();
            }
        }
    }

    const char *s = getenv("TEAR_SEED");
    if (!existing_shm_page && s && s[0]) {
        uint64_t sv = strtoull(s, NULL, 0);
        if (sv) g_shm->seed = sv;
    }

    const char *off = getenv("TEAR_HOOKS_OFF");
    const char *on = getenv("TEAR_HOOKS_ON");
    if (csv_has(off, "all")) g_off_all = true;
    if (csv_has(off, "clock")) g_off_clock = true;
    if (csv_has(off, "rand")) g_off_rand = true;
    if (csv_has(off, "stat")) g_off_stat = true;
    if (csv_has(off, "ident")) { g_off_ident = true; g_hook_pid = false; g_hook_user = false; }
    if (csv_has(off, "pid")) g_hook_pid = false;
    if (csv_has(off, "user")) g_hook_user = false;
    if (csv_has(on, "tid")) g_hook_tid = true;

    if (g_hook_pid) {
        const char *pvp = getenv("TEAR_PARENT_VPID");
        if (pvp && pvp[0]) {
            g_is_root_proc = false;
            uint64_t vp = __atomic_fetch_add(&g_shm->vpid_alloc, 1, __ATOMIC_SEQ_CST);
            if (vp < 4243) vp = 4243;
            g_my_vpid = (pid_t)vp;
            g_my_vppid = (pid_t)atoi(pvp);
        } else {
            g_is_root_proc = true;
            uint64_t vp = __atomic_load_n(&g_shm->vpid, __ATOMIC_SEQ_CST);
            uint64_t vpp = __atomic_load_n(&g_shm->vppid, __ATOMIC_SEQ_CST);
            g_my_vpid = (vp >= 2) ? (pid_t)vp : 4242;
            g_my_vppid = (vpp >= 1) ? (pid_t)vpp : (g_my_vpid - 1);
        }
    }

    s = getenv("TEAR_NCPU");
    if (s && s[0]) g_ncpu = atoi(s);

    s = getenv("TEAR_SCRATCH");
    if (s && s[0]) {
        char rp[PATH_MAX];
        const char *sp = realpath(s, rp) ? rp : s;
        if (!strncmp(sp, "/private/", 9)) sp += 8;
        strlcpy(g_scratch_dir, sp, sizeof g_scratch_dir);
    }

    s = getenv("TEAR_DATA_DIR");
    if (s && s[0]) {
        char rp[PATH_MAX];
        const char *sp = realpath(s, rp) ? rp : s;
        if (!strncmp(sp, "/private/", 9)) sp += 8;
        strlcpy(g_data_dir, sp, sizeof g_data_dir);
        size_t len = strlen(g_data_dir);
        while (len > 1 && g_data_dir[len - 1] == '/') g_data_dir[--len] = '\0';
        g_data_dir_len = len;
    }

    s = getenv("TEAR_SHARED_DIR");
    if (s && s[0]) {
        char rp[PATH_MAX];
        const char *sp = realpath(s, rp) ? rp : s;
        if (!strncmp(sp, "/private/", 9)) sp += 8;
        strlcpy(g_shared_dir, sp, sizeof g_shared_dir);
        size_t len = strlen(g_shared_dir);
        while (len > 1 && g_shared_dir[len - 1] == '/') g_shared_dir[--len] = '\0';
        g_shared_dir_len = len;
    }

    g_mach_real = getenv("TEAR_MACH_REAL") != NULL;
    if (getenv("TEAR_NO_MACH_SPIN_GUARD")) g_mach_spin_guard = false;
    s = getenv("TEAR_NET_STRICT");
    if (s && s[0]) {
        strlcpy(g_net_strict_str, s, sizeof g_net_strict_str);
        int v = atoi(s);
        g_net_strict = v > 0 ? v : 1;
    }
    g_sort_dirs = getenv("TEAR_NO_DIRSORT") == NULL;
    g_stat_ino = getenv("TEAR_REAL_INO") == NULL;
    g_fixed_ino = getenv("TEAR_FIXED_INO") != NULL;
    if (getenv("TEAR_NO_NW_HOOK")) g_nw_hook = false;
    if (getenv("TEAR_CFPROXY_HOOK")) g_cfproxy_hook = true;
    if (getenv("TEAR_SINGLE_WORKER")) g_single_worker = true;

    s = existing_shm_page ? NULL : getenv("TEAR_TIMER_MODE");
    if (!existing_shm_page && (!s || !s[0])) s = getenv("TEAR_VIRTUAL_TIMERS");
    if (s && s[0]) {
        if (!strcmp(s, "1") || !strcmp(s, "auto") || !strcmp(s, "idle")) g_vtimer_mode = 1;
        else if (!strcmp(s, "2") || !strcmp(s, "external")) g_vtimer_mode = 2;
        else g_vtimer_mode = 0;
        g_shm->timer_mode = g_vtimer_mode == 1 ? TEAR_TIMER_AUTO :
                            g_vtimer_mode == 2 ? TEAR_TIMER_EXTERNAL : TEAR_TIMER_OFF;
    } else if (g_shm->timer_mode == TEAR_TIMER_AUTO) {
        g_vtimer_mode = 1;
    } else if (g_shm->timer_mode == TEAR_TIMER_EXTERNAL) {
        g_vtimer_mode = 2;
    }

    s = getenv("TEAR_SWITCH_PORT");
    if (s && s[0]) g_switch_port = (uint16_t)atoi(s);
    s = getenv("TEAR_UDP_SWITCH_PORT");
    if (!s || !s[0]) s = getenv("TEAR_UDP_PORT");
    if (s && s[0]) g_udp_port = (uint16_t)atoi(s);
    s = getenv("TEAR_PROXY_PORT");
    if (s && s[0]) g_proxy_port = (uint16_t)atoi(s);
    s = getenv("TEAR_LINK_PORT");
    if (s && s[0]) g_link_port = (uint16_t)atoi(s);
    s = getenv("TEAR_ALLOW_LOOPBACK_PORTS");
    if (s && s[0]) {
        strlcpy(g_allow_loopback_ports_str, s, sizeof g_allow_loopback_ports_str);
        const char *p = s;
        while (*p && g_allow_loopback_ports_len < 64) {
            while (*p == ',' || *p == ' ') p++;
            if (!*p) break;
            int port = atoi(p);
            if (port > 0 && port <= 65535) {
                g_allow_loopback_ports[g_allow_loopback_ports_len++] = (uint16_t)port;
            }
            while (*p && *p != ',') p++;
        }
    }

    __atomic_store_n(&g_init_state, 2, __ATOMIC_RELEASE);
}

#define INIT() ((void)0)
#define READY() (__builtin_expect(g_ready != 0 && __atomic_load_n(&g_shm->mode, __ATOMIC_RELAXED) != TEAR_MODE_PASSTHROUGH, 1))

static void tear_crash_handler(int sig) {
    char msg[96];
    int n = snprintf(msg, sizeof msg, "[libtear_det] FATAL signal=%d in pid=%d\n", sig, (int)getpid());
    if (n > 0) write(2, msg, (size_t)n);
    void *bt[32];
    int frames = backtrace(bt, 32);
    backtrace_symbols_fd(bt, frames, 2);
    _exit(128 + sig);
}

__attribute__((constructor(101))) static void tear_ctor(void) {
    if (!getenv("TEAR_NO_CRASH_BT")) {
        signal(SIGSEGV, tear_crash_handler);
        signal(SIGBUS, tear_crash_handler);
        signal(SIGILL, tear_crash_handler);
        signal(SIGTRAP, tear_crash_handler);
        signal(SIGABRT, tear_crash_handler);
    }
    tear_init_once();
    const char *ossl_mode = getenv("TEAR_OSSL_MODE");
    if (!ossl_mode && (csv_has(getenv("TEAR_HOOKS_ON"), "ossl") || getenv("TEAR_OSSL"))) {
        ossl_mode = "both";
    }
    if (!g_off_rand && ossl_mode && ossl_mode[0] && strcmp(ossl_mode, "off") != 0) {
        strlcpy(g_ossl_mode_str, ossl_mode, sizeof g_ossl_mode_str);
        init_ossl_hooks(ossl_mode);
    }
    if (getenv("TEAR_DET_HELLO")) {
        char b[256];
        int n = snprintf(b, sizeof b, "[libtear_det] loaded real_pid=%d vpid=%d ossl=%s inline=%s\n",
                         getpid(), (int)g_my_vpid, g_ossl_status, g_inline_status);
        if (n > 0) write(2, b, (size_t)n);
    }
#ifndef TEAR_NO_NET_FRAMEWORKS
    if (!g_off_ident) tear_install_objc_ident_swizzle();
    if (g_cfproxy_hook && g_proxy_port > 0) tear_install_objc_urlsession_swizzle(g_proxy_port);
#endif
    if (g_vtimer_mode >= 1) install_swift_concurrency_hooks();
    if (!g_off_all) __atomic_store_n(&g_ready, 1, __ATOMIC_SEQ_CST);
}

static __thread uint64_t tls_mono_spin_reads = 0;
static __thread uint64_t tls_last_mono_rt = 0;
static __thread uint64_t tls_last_mono_ep = 0;
static volatile uint64_t g_mono_spin_offset = 0;
static volatile uint64_t g_mono_floor = 0;

static inline void reset_mono_trial_state(void) {
    tls_mono_spin_reads = 0;
    __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_SEQ_CST);
    __atomic_store_n(&g_mono_floor, 0, __ATOMIC_SEQ_CST);
    __atomic_store_n(&g_mktemp_counter, 0, __ATOMIC_SEQ_CST);
}

tear_shm_t *tear_det_shm(void) { INIT(); return g_shm; }
void tear_det_advance_ns(uint64_t d) {
    INIT();
    tls_mono_spin_reads = 0;
    __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_RELAXED);
    __atomic_add_fetch(&g_shm->realtime_ns, d, __ATOMIC_SEQ_CST);
}
const char *tear_det_inline_status(void) { INIT(); return g_inline_status; }
const char *tear_det_ossl_status(void) { INIT(); return g_ossl_status; }

// ---- Deterministic PRNG (SplitMix64) ----
static uint64_t splitmix64(uint64_t seed, uint64_t idx) {
    uint64_t z = seed + (idx + 1) * 0x9e3779b97f4a7c15ULL;
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
    return z ^ (z >> 31);
}
static uint64_t g_next_bg_sid = 1;
static __thread uint64_t tls_bg_rng_sid = 0;
static __thread uint64_t tls_bg_rng_cnt = 0;
static __thread uint32_t tls_bg_rng_tgen = 0;

static uint64_t next_bg_rand64(void) {
    uint32_t tgen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    uint64_t sid = tls_bg_rng_sid;
    if (__builtin_expect(sid == 0, 0)) {
        sid = __atomic_fetch_add(&g_next_bg_sid, 1, __ATOMIC_RELAXED);
        tls_bg_rng_sid = sid;
        tls_bg_rng_cnt = 0;
        tls_bg_rng_tgen = tgen;
    } else if (__builtin_expect(tgen != tls_bg_rng_tgen, 0)) {
        tls_bg_rng_cnt = 0;
        tls_bg_rng_tgen = tgen;
    }
    uint64_t cnt = tls_bg_rng_cnt++;
    uint64_t seed = __atomic_load_n(&g_shm->seed, __ATOMIC_RELAXED);
    return splitmix64(seed ^ (sid * 0x517cc1b727220a95ULL), cnt);
}

static void fill_rand(void *buf, size_t len) {
    uint8_t *o = (uint8_t *)buf;
    bool is_main = pthread_main_np() != 0;
    if (is_main) __atomic_add_fetch(&g_shm->cnt_main_rand, 1, __ATOMIC_RELAXED);
    uint32_t slot = __atomic_load_n(&g_shm->active_slot, __ATOMIC_RELAXED);
    size_t pos = 0;
    while (pos < len) {
        uint64_t w;
        if (is_main) {
            if (slot > 0 && slot <= TEAR_SHM_MAX_SLOTS) {
                uint64_t s = __atomic_load_n(&g_shm->slots[slot - 1].seed, __ATOMIC_RELAXED);
                uint64_t idx = __atomic_fetch_add(&g_shm->slots[slot - 1].rng_counter, 1, __ATOMIC_RELAXED);
                w = splitmix64(s, idx);
            } else {
                w = splitmix64(g_shm->seed, __atomic_fetch_add(&g_shm->rng_counter, 1, __ATOMIC_RELAXED));
            }
        } else {
            w = next_bg_rand64();
        }
        size_t n = len - pos < 8 ? len - pos : 8;
        memcpy(o + pos, &w, n);
        pos += n;
    }
}
static uint64_t rand64(void) { uint64_t v; fill_rand(&v, 8); return v; }

// ---- Inline Hook Engine (ARM64 + x86_64) & OpenSSL RAND_METHOD ----
// Safely probes XNU W^X rules on a remapped scratch copy first so we NEVER leave a live __TEXT page non-executable!
static size_t build_jump_patch(uint8_t out[32], void *replacement) {
#if defined(__aarch64__)
    uint64_t a = (uint64_t)(uintptr_t)replacement;
    uint32_t insns[6] = {
        0xd503245fu,                                           // bti c (architectural NOP on non-BTI)
        0xd2800010u | (uint32_t)(((a >>  0) & 0xffffu) << 5),  // movz x16, #imm0
        0xf2a00010u | (uint32_t)(((a >> 16) & 0xffffu) << 5),  // movk x16, #imm1, lsl #16
        0xf2c00010u | (uint32_t)(((a >> 32) & 0xffffu) << 5),  // movk x16, #imm2, lsl #32
        0xf2e00010u | (uint32_t)(((a >> 48) & 0xffffu) << 5),  // movk x16, #imm3, lsl #48
        0xd61f0200u,                                           // br x16
    };
    memcpy(out, insns, sizeof insns);
    return sizeof insns; // 24 bytes
#elif defined(__x86_64__)
    uint64_t a = (uint64_t)(uintptr_t)replacement;
    out[0] = 0xff; out[1] = 0x25; // jmp QWORD PTR [rip + 0]
    out[2] = 0; out[3] = 0; out[4] = 0; out[5] = 0;
    memcpy(out + 6, &a, 8);
    return 14;
#else
    (void)out; (void)replacement;
    return 0;
#endif
}

// Exported so c_probe can test machine-code inline hooking directly and read exact kern_return_t diagnostics.
int tear_test_inline_hook(void *target, void *replacement, char *diag, size_t diag_len) {
    INIT();
    uint8_t patch[32];
    size_t plen = build_jump_patch(patch, replacement);
    if (plen == 0) {
        snprintf(diag, diag_len, "unsupported_arch");
        CNT(cnt_inline_fail);
        return -1;
    }
    vm_size_t ps = vm_page_size ? vm_page_size : 16384;
    vm_address_t pstart = (vm_address_t)((uintptr_t)target & ~(uintptr_t)(ps - 1));
    vm_address_t pend = (vm_address_t)(((uintptr_t)target + plen + ps - 1) & ~(uintptr_t)(ps - 1));
    vm_size_t span = pend - pstart;
    size_t off = (size_t)((uintptr_t)target - (uintptr_t)pstart);

    uint8_t *orig_copy = (uint8_t *)malloc(span);
    if (!orig_copy) return -1;
    memcpy(orig_copy, (const void *)pstart, span);

    // Phase 1: Test COW RW -> RX on a harmless vm_remap scratch copy first so pstart is NEVER left RW-!
    vm_address_t scratch = 0;
    vm_prot_t cur_p = 0, max_p = 0;
    kern_return_t kr_probe_remap = vm_remap(mach_task_self(), &scratch, span, 0, VM_FLAGS_ANYWHERE,
                                            mach_task_self(), pstart, TRUE, &cur_p, &max_p, VM_INHERIT_COPY);
    kern_return_t kr_probe_rw = -1, kr_probe_rx = -1;
    if (kr_probe_remap == KERN_SUCCESS) {
        kr_probe_rw = vm_protect(mach_task_self(), scratch, span, FALSE, VM_PROT_READ | VM_PROT_WRITE | VM_PROT_COPY);
        if (kr_probe_rw == KERN_SUCCESS) {
            memcpy((uint8_t *)scratch + off, patch, plen);
            kr_probe_rx = vm_protect(mach_task_self(), scratch, span, FALSE, VM_PROT_READ | VM_PROT_EXECUTE);
        }
        if (kr_probe_rw == KERN_SUCCESS && kr_probe_rx == KERN_SUCCESS) {
            // Safe to either remap scratch over pstart OR apply vm_protect directly on pstart!
            vm_deallocate(mach_task_self(), scratch, span);
            kern_return_t kr1 = vm_protect(mach_task_self(), pstart, span, FALSE, VM_PROT_READ | VM_PROT_WRITE | VM_PROT_COPY);
            kern_return_t kr2 = -1;
            if (kr1 == KERN_SUCCESS) {
                memcpy(target, patch, plen);
                kr2 = vm_protect(mach_task_self(), pstart, span, FALSE, VM_PROT_READ | VM_PROT_EXECUTE);
                if (kr2 == KERN_SUCCESS) {
                    sys_icache_invalidate(target, plen);
                    free(orig_copy);
                    snprintf(diag, diag_len, "ok:vm_protect_cow");
                    strlcpy(g_inline_status, diag, sizeof g_inline_status);
                    CNT(cnt_inline_ok);
                    return 0;
                }
            }
        } else {
            vm_deallocate(mach_task_self(), scratch, span);
        }
    }

    // Phase 2: Try MAP_JIT page + vm_remap(VM_FLAGS_FIXED | VM_FLAGS_OVERWRITE)
    kern_return_t kr_jit_remap = -1;
    vm_prot_t jit_cur = 0, jit_max = 0;
    void *jit_mem = mmap(NULL, span, PROT_READ | PROT_WRITE | PROT_EXEC, MAP_PRIVATE | MAP_ANON | MAP_JIT, -1, 0);
    int jit_errno = (jit_mem == MAP_FAILED) ? errno : 0;
    if (jit_mem != MAP_FAILED) {
        void (*jit_wp)(int) = (void (*)(int))dlsym(RTLD_DEFAULT, "pthread_jit_write_protect_np");
        if (jit_wp) jit_wp(0);
        memcpy(jit_mem, orig_copy, span);
        memcpy((uint8_t *)jit_mem + off, patch, plen);
        if (jit_wp) jit_wp(1);
        sys_icache_invalidate(jit_mem, span);

        vm_address_t dst = pstart;
        kr_jit_remap = vm_remap(mach_task_self(), &dst, span, 0, VM_FLAGS_FIXED | VM_FLAGS_OVERWRITE,
                                mach_task_self(), (vm_address_t)jit_mem, FALSE, &jit_cur, &jit_max, VM_INHERIT_COPY);
        if (kr_jit_remap == KERN_SUCCESS && (jit_cur & VM_PROT_EXECUTE)) {
            sys_icache_invalidate((void *)pstart, span);
            free(orig_copy);
            // Keep jit_mem backing alive!
            snprintf(diag, diag_len, "ok:map_jit_vm_remap(cur=%d,max=%d)", (int)jit_cur, (int)jit_max);
            strlcpy(g_inline_status, diag, sizeof g_inline_status);
            CNT(cnt_inline_ok);
            return 0;
        }
        munmap(jit_mem, span);
    }

    free(orig_copy);
    snprintf(diag, diag_len, "fail:probe_rw=%d,probe_rx=%d,jit_errno=%d,jit_remap=%d(cur=%d)",
             (int)kr_probe_rw, (int)kr_probe_rx, jit_errno, (int)kr_jit_remap, (int)jit_cur);
    strlcpy(g_inline_status, diag, sizeof g_inline_status);
    CNT(cnt_inline_fail);
    return -1;
}

// OpenSSL RAND_METHOD + inline hook targets
typedef struct {
    int (*seed)(const void *buf, int num);
    int (*bytes)(unsigned char *buf, int num);
    void (*cleanup)(void);
    int (*add)(const void *buf, int num, double randomness);
    int (*pseudorand)(unsigned char *buf, int num);
    int (*status)(void);
} tear_ossl_rand_meth_t;

static int ossl_seed(const void *b, int n) { (void)b; (void)n; return 1; }
static int ossl_bytes(unsigned char *b, int n) {
    if (!READY() || g_off_rand) { if (n > 0) (void)CCRandomGenerateBytes(b, (size_t)n); return 1; }
    CNT(cnt_ossl_rand);
    if (n > 0) fill_rand(b, (size_t)n);
    return 1;
}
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

static void fill_rand_priv(void *buf, size_t len) {
    uint8_t *o = (uint8_t *)buf;
    if (pthread_main_np() != 0) __atomic_add_fetch(&g_shm->cnt_main_rand, 1, __ATOMIC_RELAXED);
    uint32_t slot = __atomic_load_n(&g_shm->active_slot, __ATOMIC_RELAXED);
    uint64_t base_seed = (slot > 0 && slot <= TEAR_SHM_MAX_SLOTS)
        ? __atomic_load_n(&g_shm->slots[slot - 1].seed, __ATOMIC_RELAXED)
        : __atomic_load_n(&g_shm->seed, __ATOMIC_RELAXED);
    uint64_t s = base_seed ^ 0x5052495652414e44ULL; /* "PRIVRAND" */
    size_t pos = 0;
    while (pos < len) {
        uint64_t idx = __atomic_fetch_add(&g_shm->priv_rng_counter, 1, __ATOMIC_RELAXED);
        uint64_t w = splitmix64(s, idx);
        size_t n = len - pos < 8 ? len - pos : 8;
        memcpy(o + pos, &w, n);
        pos += n;
    }
}

static int my_RAND_bytes(unsigned char *b, int n) {
    if (!READY() || g_off_rand) { if (n > 0) (void)CCRandomGenerateBytes(b, (size_t)n); return 1; }
    CNT(cnt_ossl_rand);
    if (n > 0) fill_rand(b, (size_t)n);
    return 1;
}
static int my_RAND_priv_bytes(unsigned char *b, int n) {
    if (!READY() || g_off_rand) { if (n > 0) (void)CCRandomGenerateBytes(b, (size_t)n); return 1; }
    CNT(cnt_ossl_rand);
    if (n > 0) fill_rand_priv(b, (size_t)n);
    return 1;
}
static int my_RAND_bytes_ex(void *ctx, unsigned char *b, size_t n, unsigned int st) {
    (void)ctx; (void)st;
    if (!READY() || g_off_rand) { if (n > 0) (void)CCRandomGenerateBytes(b, n); return 1; }
    CNT(cnt_ossl_rand);
    fill_rand(b, n);
    return 1;
}
static int my_RAND_priv_bytes_ex(void *ctx, unsigned char *b, size_t n, unsigned int st) {
    (void)ctx; (void)st;
    if (!READY() || g_off_rand) { if (n > 0) (void)CCRandomGenerateBytes(b, n); return 1; }
    CNT(cnt_ossl_rand);
    fill_rand_priv(b, n);
    return 1;
}

static void init_ossl_hooks(const char *mode) {
    bool try_inline = !strcmp(mode, "inline") || !strcmp(mode, "both");
    bool try_meth = !strcmp(mode, "meth") || !strcmp(mode, "both");
    int inline_ok = 0, inline_found = 0, meth_ok = 0;
    char diag[160] = "skipped";

    if (try_inline) {
        const char *names[4] = {"RAND_bytes", "RAND_priv_bytes", "RAND_bytes_ex", "RAND_priv_bytes_ex"};
        void *repls[4] = {(void *)&my_RAND_bytes, (void *)&my_RAND_priv_bytes, (void *)&my_RAND_bytes_ex, (void *)&my_RAND_priv_bytes_ex};
        for (int i = 0; i < 4; i++) {
            void *sym = dlsym(RTLD_MAIN_ONLY, names[i]);
            if (sym) {
                inline_found++;
                if (tear_test_inline_hook(sym, repls[i], diag, sizeof diag) == 0) inline_ok++;
            }
        }
    }
    if (try_meth && inline_ok < 4) {
        int (*set_meth)(const tear_ossl_rand_meth_t *) =
            (int (*)(const tear_ossl_rand_meth_t *))dlsym(RTLD_MAIN_ONLY, "RAND_set_rand_method");
        if (set_meth) {
            meth_ok = set_meth(&g_tear_rand_meth);
        }
    }
    snprintf(g_ossl_status, sizeof g_ossl_status, "mode=%s,inline=%d/%d(%s),meth=%d",
             mode, inline_ok, inline_found, diag, meth_ok);
}

// ---- Deterministic Clocks ----
static inline uint64_t v_real(void) { INIT(); return __atomic_load_n(&g_shm->realtime_ns, __ATOMIC_SEQ_CST); }
static inline uint64_t v_mono(void) {
    uint64_t rt = v_real();
    uint64_t ep = __atomic_load_n(&g_shm->epoch_ns, __ATOMIC_SEQ_CST);
    if (__builtin_expect(ep != tls_last_mono_ep, 0)) {
        tls_last_mono_ep = ep;
        tls_last_mono_rt = rt;
        tls_mono_spin_reads = 0;
        if (rt == ep) {
            __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_RELAXED);
            __atomic_store_n(&g_mono_floor, 0, __ATOMIC_RELAXED);
        }
    } else if (__builtin_expect(rt != tls_last_mono_rt, 0)) {
        tls_last_mono_rt = rt;
        tls_mono_spin_reads = 0;
        uint64_t base_now = g_shm->mono_base_ns + (rt >= ep ? (rt - ep) : 0ULL);
        if (base_now >= __atomic_load_n(&g_mono_floor, __ATOMIC_RELAXED)) {
            __atomic_store_n(&g_mono_spin_offset, 0, __ATOMIC_RELAXED);
        }
    }
    uint64_t sr = ++tls_mono_spin_reads;
    uint64_t off = __atomic_load_n(&g_mono_spin_offset, __ATOMIC_RELAXED);
    if (__builtin_expect(g_vtimer_mode == 1, 0)) {
        if (__builtin_expect(sr > 16384, 0)) {
            tls_mono_spin_reads = 0;
            rt = __atomic_add_fetch(&g_shm->realtime_ns, 1000ULL, __ATOMIC_SEQ_CST);
        }
    } else if (__builtin_expect(sr > 32768, 0)) {
        tls_mono_spin_reads = 0;
        off = __atomic_add_fetch(&g_mono_spin_offset, 1000ULL, __ATOMIC_RELAXED);
    }
    uint64_t base = g_shm->mono_base_ns + (rt >= ep ? (rt - ep) : 0ULL);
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

static uint64_t v_clock_ns(clockid_t c) {
    switch (c) {
        case CLOCK_REALTIME: return v_real();
        case CLOCK_PROCESS_CPUTIME_ID:
        case CLOCK_THREAD_CPUTIME_ID: return 1000000ULL;
        default: return v_mono(); // MONOTONIC, MONOTONIC_RAW(_APPROX), UPTIME_RAW(_APPROX)
    }
}

static __thread const pthread_mutex_t *tls_cond_mutex = NULL;
static __thread uint32_t tls_cond_rt_clk_pending = 0;

static inline void note_main_rt_clk(uint64_t vr) {
    (void)vr;
    CNT(cnt_main_realtime_clock);
    if (tls_cond_mutex != NULL) {
        tls_cond_rt_clk_pending++;
    }
}

static inline void reconcile_cond_rt_clk(const pthread_mutex_t *mutex) {
    if (pthread_main_np() != 0 && mutex != NULL && tls_cond_mutex == mutex && tls_cond_rt_clk_pending > 0) {
        uint64_t sub = (uint64_t)tls_cond_rt_clk_pending;
        tls_cond_rt_clk_pending = 0;
        uint64_t prev = __atomic_load_n(&g_shm->cnt_main_realtime_clock, __ATOMIC_RELAXED);
        while (prev > 0) {
            uint64_t next = prev > sub ? (prev - sub) : 0ULL;
            if (__atomic_compare_exchange_n(&g_shm->cnt_main_realtime_clock, &prev, next, true, __ATOMIC_RELAXED, __ATOMIC_RELAXED)) {
                break;
            }
        }
    }
}

static int t_clock_gettime(clockid_t c, struct timespec *tp) {
    if (!READY() || g_off_clock) return clock_gettime(c, tp);
    CNT(cnt_libc_clock);
    if (!tp) { errno = EFAULT; return -1; }
    uint64_t ns = v_clock_ns(c);
    if (c == CLOCK_REALTIME && pthread_main_np() != 0 && !caller_is_apple_sys(__builtin_return_address(0))) {
        note_main_rt_clk(ns);
    }
    tp->tv_sec = (time_t)(ns / 1000000000ULL);
    tp->tv_nsec = (long)(ns % 1000000000ULL);
    return 0;
}
DYLD_INTERPOSE(t_clock_gettime, clock_gettime)

static uint64_t t_clock_gettime_nsec_np(clockid_t c) {
    if (!READY() || g_off_clock) return clock_gettime_nsec_np(c);
    CNT(cnt_libc_clock);
    uint64_t ns = v_clock_ns(c);
    if (c == CLOCK_REALTIME && pthread_main_np() != 0 && !caller_is_apple_sys(__builtin_return_address(0))) {
        note_main_rt_clk(ns);
    }
    return ns;
}
DYLD_INTERPOSE(t_clock_gettime_nsec_np, clock_gettime_nsec_np)

static int t_gettimeofday(struct timeval *tv, void *tz) {
    if (!READY() || g_off_clock) return gettimeofday(tv, tz);
    CNT(cnt_libc_clock);
    uint64_t r = v_real();
    if (pthread_main_np() != 0 && !caller_is_apple_sys(__builtin_return_address(0))) {
        note_main_rt_clk(r);
    }
    if (tz) memset(tz, 0, sizeof(struct timezone));
    if (tv) {
        tv->tv_sec = (time_t)(r / 1000000000ULL);
        tv->tv_usec = (suseconds_t)((r / 1000ULL) % 1000000ULL);
    }
    return 0;
}
DYLD_INTERPOSE(t_gettimeofday, gettimeofday)

static time_t t_time(time_t *t) {
    if (!READY() || g_off_clock) return time(t);
    CNT(cnt_libc_clock);
    uint64_t r = v_real();
    if (pthread_main_np() != 0 && !caller_is_apple_sys(__builtin_return_address(0))) {
        note_main_rt_clk(r);
    }
    time_t s = (time_t)(r / 1000000000ULL);
    if (t) *t = s;
    return s;
}
DYLD_INTERPOSE(t_time, time)

static clock_t t_clock(void) {
    if (!READY() || g_off_clock) return clock();
    CNT(cnt_libc_clock);
    return (clock_t)1000; // 1000 us CPU time
}
DYLD_INTERPOSE(t_clock, clock)

static clock_t t_times(struct tms *buf) {
    if (!READY() || g_off_clock) return times(buf);
    CNT(cnt_libc_clock);
    if (buf) {
        memset(buf, 0, sizeof *buf);
        buf->tms_utime = 1;
    }
    return (clock_t)(v_mono() / 10000000ULL);
}
DYLD_INTERPOSE(t_times, times)

static double t_CFAbsoluteTimeGetCurrent(void) {
    if (!READY() || g_off_clock) return CFAbsoluteTimeGetCurrent();
    CNT(cnt_cf_clock);
    uint64_t r = v_real();
    if (pthread_main_np() != 0 && !caller_is_apple_sys(__builtin_return_address(0))) {
        note_main_rt_clk(r);
    }
    // kCFAbsoluteTimeIntervalSince1970 = 978307200.0
    return (double)r / 1000000000.0 - 978307200.0;
}
DYLD_INTERPOSE(t_CFAbsoluteTimeGetCurrent, CFAbsoluteTimeGetCurrent)

// Keep hardware mach_timebase_info (125/3 on ARM64, 1/1 on x86_64) so commpage readers & function callers agree 100%,
// and return virtual nanoseconds scaled into hardware ticks (v_mono() * denom / numer)!
static inline bool use_real_mach_clock(const void *ra) {
    return !READY() || g_mach_real || g_off_clock || pthread_main_np() == 0 || caller_is_apple_sys(ra);
}
static uint64_t g_last_vmach_base = 0;
static uint64_t g_vmach_same_polls = 0;
static uint64_t g_vmach_nudge_ticks = 0;
// Keep Mach absolute/continuous ticks strictly non-zero (1.0s offset) even when
// TEAR_DEFAULT_MONO_NS == 0 so mach_absolute_time() and dispatch_time(DISPATCH_TIME_NOW, 0)
// never return 0 (DISPATCH_TIME_NOW / TimeTicks::IsNull()).
#define TEAR_MACH_NONZERO_OFFSET_NS 1000000000ULL
static inline uint64_t vmach_ticks(void) {
    uint64_t vm = v_mono() + TEAR_MACH_NONZERO_OFFSET_NS;
    if (vm != g_last_vmach_base) {
        g_last_vmach_base = vm;
        g_vmach_same_polls = 0;
        g_vmach_nudge_ticks = 0;
    } else if (__builtin_expect(++g_vmach_same_polls >= 64, 0) && g_mach_spin_guard) {
        // Deterministic spin-escape: +1 tick every 64 consecutive identical reads
        g_vmach_nudge_ticks = (g_vmach_same_polls - 64) / 64 + 1;
    }
    uint64_t ticks = ns_to_real_mach(vm) + g_vmach_nudge_ticks;
    return ticks ? ticks : 1ULL;
}
static uint64_t t_mach_absolute_time(void) {
    if (use_real_mach_clock(__builtin_return_address(0))) return mach_absolute_time();
    CNT(cnt_mach_clock);
    return vmach_ticks();
}
static uint64_t t_mach_approximate_time(void) {
    if (use_real_mach_clock(__builtin_return_address(0))) return mach_approximate_time();
    CNT(cnt_mach_clock);
    return vmach_ticks();
}
static uint64_t t_mach_continuous_time(void) {
    if (use_real_mach_clock(__builtin_return_address(0))) return mach_continuous_time();
    CNT(cnt_mach_clock);
    return vmach_ticks();
}
static uint64_t t_mach_continuous_approximate_time(void) {
    if (use_real_mach_clock(__builtin_return_address(0))) return mach_continuous_approximate_time();
    CNT(cnt_mach_clock);
    return vmach_ticks();
}
static kern_return_t t_mach_timebase_info(mach_timebase_info_t info) {
    return mach_timebase_info(info);
}
static kern_return_t t_mach_get_times(uint64_t *abs, uint64_t *cont, struct timespec *tp) {
    if (use_real_mach_clock(__builtin_return_address(0))) return mach_get_times(abs, cont, tp);
    CNT(cnt_mach_clock);
    uint64_t mt = ns_to_real_mach(v_mono() + TEAR_MACH_NONZERO_OFFSET_NS);
    if (!mt) mt = 1ULL;
    if (abs) *abs = mt;
    if (cont) *cont = mt;
    if (tp) { uint64_t r = v_real(); tp->tv_sec = (time_t)(r / 1000000000ULL); tp->tv_nsec = (long)(r % 1000000000ULL); }
    return KERN_SUCCESS;
}
static uint64_t t_dispatch_time(uint64_t when, int64_t delta) {
    if (!READY() || g_mach_real || g_off_clock || caller_is_apple_sys(__builtin_return_address(0))) {
        return dispatch_time(when, delta);
    }
    if (when == 0) { // DISPATCH_TIME_NOW
        CNT(cnt_mach_clock);
        int64_t res = (int64_t)(v_mono() + TEAR_MACH_NONZERO_OFFSET_NS) + delta;
        uint64_t ticks = ns_to_real_mach(res > 0 ? (uint64_t)res : 1ULL);
        return ticks ? ticks : 1ULL;
    }
    return dispatch_time(when, delta);
}
DYLD_INTERPOSE(t_dispatch_time, dispatch_time)
DYLD_INTERPOSE(t_mach_absolute_time, mach_absolute_time)
DYLD_INTERPOSE(t_mach_approximate_time, mach_approximate_time)
DYLD_INTERPOSE(t_mach_continuous_time, mach_continuous_time)
DYLD_INTERPOSE(t_mach_continuous_approximate_time, mach_continuous_approximate_time)
DYLD_INTERPOSE(t_mach_timebase_info, mach_timebase_info)
DYLD_INTERPOSE(t_mach_get_times, mach_get_times)

static int t_getrusage(int who, struct rusage *ru) {
    if (!READY() || g_off_clock) return getrusage(who, ru);
    CNT(cnt_rusage);
    if (ru) {
        memset(ru, 0, sizeof *ru);
        ru->ru_utime.tv_usec = 1000;
        ru->ru_maxrss = 64L * 1024L * 1024L; // 64 MiB in bytes on Darwin
    }
    (void)who;
    return 0;
}
DYLD_INTERPOSE(t_getrusage, getrusage)

static kern_return_t t_task_info(task_name_t target_task, task_flavor_t flavor,
                                 task_info_t task_info_out, mach_msg_type_number_t *task_info_outCnt) {
    if (!READY() || g_off_clock) return task_info(target_task, flavor, task_info_out, task_info_outCnt);
    kern_return_t kr = task_info(target_task, flavor, task_info_out, task_info_outCnt);
    if (kr == KERN_SUCCESS && target_task == mach_task_self() && task_info_out && task_info_outCnt) {
        if (flavor == MACH_TASK_BASIC_INFO && *task_info_outCnt >= MACH_TASK_BASIC_INFO_COUNT) {
            mach_task_basic_info_t bi = (mach_task_basic_info_t)task_info_out;
            bi->resident_size = 64ULL * 1024ULL * 1024ULL;
            bi->resident_size_max = 64ULL * 1024ULL * 1024ULL;
            bi->virtual_size = 4ULL * 1024ULL * 1024ULL * 1024ULL;
            bi->user_time.seconds = 0; bi->user_time.microseconds = 1000;
            bi->system_time.seconds = 0; bi->system_time.microseconds = 0;
        } else if (flavor == TASK_BASIC_INFO_64 && *task_info_outCnt >= TASK_BASIC_INFO_64_COUNT) {
            task_basic_info_64_t bi = (task_basic_info_64_t)task_info_out;
            bi->resident_size = 64ULL * 1024ULL * 1024ULL;
            bi->virtual_size = 4ULL * 1024ULL * 1024ULL * 1024ULL;
            bi->user_time.seconds = 0; bi->user_time.microseconds = 1000;
            bi->system_time.seconds = 0; bi->system_time.microseconds = 0;
#if defined(TASK_BASIC_INFO) && (TASK_BASIC_INFO != TASK_BASIC_INFO_64)
        } else if (flavor == TASK_BASIC_INFO && *task_info_outCnt >= TASK_BASIC_INFO_COUNT) {
            task_basic_info_t bi = (task_basic_info_t)task_info_out;
            bi->resident_size = 64ULL * 1024ULL * 1024ULL;
            bi->virtual_size = 4ULL * 1024ULL * 1024ULL * 1024ULL;
            bi->user_time.seconds = 0; bi->user_time.microseconds = 1000;
            bi->system_time.seconds = 0; bi->system_time.microseconds = 0;
#endif
        } else if (flavor == TASK_VM_INFO && *task_info_outCnt >= TASK_VM_INFO_REV0_COUNT) {
            task_vm_info_t vi = (task_vm_info_t)task_info_out;
            vi->resident_size = 64ULL * 1024ULL * 1024ULL;
            vi->resident_size_peak = 64ULL * 1024ULL * 1024ULL;
            vi->internal = 64ULL * 1024ULL * 1024ULL;
            vi->internal_peak = 64ULL * 1024ULL * 1024ULL;
            if (*task_info_outCnt >= TASK_VM_INFO_REV1_COUNT) vi->phys_footprint = 64ULL * 1024ULL * 1024ULL;
            if (*task_info_outCnt >= TASK_VM_INFO_REV3_COUNT) vi->ledger_phys_footprint_peak = 64LL * 1024LL * 1024LL;
        } else if (flavor == TASK_THREAD_TIMES_INFO && *task_info_outCnt >= TASK_THREAD_TIMES_INFO_COUNT) {
            task_thread_times_info_t ti = (task_thread_times_info_t)task_info_out;
            ti->user_time.seconds = 0; ti->user_time.microseconds = 1000;
            ti->system_time.seconds = 0; ti->system_time.microseconds = 0;
        } else if (flavor == TASK_ABSOLUTETIME_INFO && *task_info_outCnt >= TASK_ABSOLUTETIME_INFO_COUNT) {
            task_absolutetime_info_t ai = (task_absolutetime_info_t)task_info_out;
            ai->total_user = 1000000ULL;
            ai->total_system = 0;
        }
    }
    return kr;
}
DYLD_INTERPOSE(t_task_info, task_info)

static int t_proc_pid_rusage(int pid, int flavor, rusage_info_t *buffer) {
    if (!READY()) return proc_pid_rusage(pid, flavor, buffer);
    if (g_hook_pid && pid == (int)current_vpid()) pid = (int)getpid();
    if (g_off_clock) return proc_pid_rusage(pid, flavor, buffer);
    int r = proc_pid_rusage(pid, flavor, buffer);
    if (r == 0 && buffer && pid == (int)getpid()) {
        CNT(cnt_rusage);
        struct rusage_info_v0 *v0 = (struct rusage_info_v0 *)buffer;
        memset(v0->ri_uuid, 0x42, 16);
        v0->ri_user_time = 1000000ULL;
        v0->ri_system_time = 0;
        v0->ri_pkg_idle_wkups = 0;
        v0->ri_interrupt_wkups = 0;
        v0->ri_pageins = 0;
        v0->ri_wired_size = 0;
        v0->ri_resident_size = 64ULL * 1024ULL * 1024ULL;
        v0->ri_phys_footprint = 64ULL * 1024ULL * 1024ULL;
        v0->ri_proc_start_abstime = 1000000000ULL;
        if (flavor >= RUSAGE_INFO_V4) {
            struct rusage_info_v4 *v4 = (struct rusage_info_v4 *)buffer;
            v4->ri_lifetime_max_phys_footprint = 64ULL * 1024ULL * 1024ULL;
            v4->ri_interval_max_phys_footprint = 64ULL * 1024ULL * 1024ULL;
            v4->ri_instructions = 100000ULL;
            v4->ri_cycles = 100000ULL;
            v4->ri_runnable_time = 1000000ULL;
        }
    }
    return r;
}
DYLD_INTERPOSE(t_proc_pid_rusage, proc_pid_rusage)

// ---- Entropy APIs ----
static int t_getentropy(void *buf, size_t len) {
    if (!READY() || g_off_rand) return getentropy(buf, len);
    if (len > 256) { errno = EIO; return -1; }
    if (!buf && len > 0) { errno = EFAULT; return -1; }
    CNT(cnt_libc_rand);
    fill_rand(buf, len);
    return 0;
}
DYLD_INTERPOSE(t_getentropy, getentropy)

static uint32_t t_arc4random(void) { if (!READY() || g_off_rand) return arc4random(); CNT(cnt_libc_rand); return (uint32_t)rand64(); }
static void t_arc4random_buf(void *b, size_t n) { if (!READY() || g_off_rand) { arc4random_buf(b, n); return; } CNT(cnt_libc_rand); fill_rand(b, n); }
static uint32_t t_arc4random_uniform(uint32_t ub) {
    if (!READY() || g_off_rand) return arc4random_uniform(ub);
    CNT(cnt_libc_rand);
    if (ub < 2) return 0;
    uint32_t min = (uint32_t)(-ub) % ub;
    for (;;) { uint32_t r = (uint32_t)rand64(); if (r >= min) return r % ub; }
}
DYLD_INTERPOSE(t_arc4random, arc4random)
DYLD_INTERPOSE(t_arc4random_buf, arc4random_buf)
DYLD_INTERPOSE(t_arc4random_uniform, arc4random_uniform)

static CCRNGStatus t_CCRandomGenerateBytes(void *b, size_t n) { if (!READY() || g_off_rand) return CCRandomGenerateBytes(b, n); CNT(cnt_cc_rand); fill_rand(b, n); return 0; }
static int t_CCRandomCopyBytes(const void *rnd, void *b, size_t n) { if (!READY() || g_off_rand) return CCRandomCopyBytes(rnd, b, n); (void)rnd; CNT(cnt_cc_rand); fill_rand(b, n); return 0; }
static int t_SecRandomCopyBytes(SecRandomRef rnd, size_t n, void *b) { if (!READY() || g_off_rand) return SecRandomCopyBytes(rnd, n, b); (void)rnd; CNT(cnt_cc_rand); fill_rand(b, n); return 0; }
DYLD_INTERPOSE(t_CCRandomGenerateBytes, CCRandomGenerateBytes)
DYLD_INTERPOSE(t_CCRandomCopyBytes, CCRandomCopyBytes)
#ifndef TEAR_NO_SECURITY
DYLD_INTERPOSE(t_SecRandomCopyBytes, SecRandomCopyBytes)
#endif

static void fill_det_uuid(uuid_t out) {
    CNT(cnt_cc_rand);
    fill_rand(out, 16);
    out[6] = (out[6] & 0x0F) | 0x40;
    out[8] = (out[8] & 0x3F) | 0x80;
}
static void t_uuid_generate_random(uuid_t out) {
    if (!READY() || g_off_rand) { uuid_generate_random(out); return; }
    fill_det_uuid(out);
}
static void t_uuid_generate(uuid_t out) {
    if (!READY() || g_off_rand) { uuid_generate(out); return; }
    fill_det_uuid(out);
}
static void t_uuid_generate_time(uuid_t out) {
    if (!READY() || g_off_rand) { uuid_generate_time(out); return; }
    fill_det_uuid(out);
}
DYLD_INTERPOSE(t_uuid_generate_random, uuid_generate_random)
DYLD_INTERPOSE(t_uuid_generate, uuid_generate)
DYLD_INTERPOSE(t_uuid_generate_time, uuid_generate_time)

static const void *t_CFUUIDCreate(const void *alloc) {
    if (!READY() || g_off_rand) return CFUUIDCreate(alloc);
    uint8_t b[16];
    fill_det_uuid(b);
    return CFUUIDCreateWithBytes(alloc, b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7],
                                 b[8], b[9], b[10], b[11], b[12], b[13], b[14], b[15]);
}
DYLD_INTERPOSE(t_CFUUIDCreate, CFUUIDCreate)

static void t_srandomdev(void) {
    if (!READY() || g_off_rand) { srandomdev(); return; }
    srandom((unsigned)rand64());
}
static void t_sranddev(void) {
    if (!READY() || g_off_rand) { sranddev(); return; }
    srand((unsigned)rand64());
}
DYLD_INTERPOSE(t_srandomdev, srandomdev)
DYLD_INTERPOSE(t_sranddev, sranddev)

// ---- /dev/urandom, /dev/random & Write-Tracking for APFS stat ----
#define MAX_TRACKED_FD 16384
static uint8_t g_randfd[MAX_TRACKED_FD / 8];
static uint8_t g_writefd[MAX_TRACKED_FD / 8];
static uint8_t g_dirtyfd[MAX_TRACKED_FD / 8];
static uint8_t g_shmfd[MAX_TRACKED_FD / 8];
static volatile int g_main_in_poll = 0;

static inline void worker_wait_for_main_poll(void) {
    if (__builtin_expect(g_single_worker && pthread_main_np() == 0, 0)) {
        for (int i = 0; i < 4000 && !__atomic_load_n(&g_main_in_poll, __ATOMIC_ACQUIRE); i++) {
            if (i < 200) sched_yield();
            else { struct timespec ts = {0, 25000}; nanosleep(&ts, NULL); if (i > 240) break; }
        }
    }
}

static inline bool is_randfd(int fd) {
    return fd >= 0 && fd < MAX_TRACKED_FD && ((g_randfd[fd >> 3] >> (fd & 7)) & 1);
}
static inline void set_randfd(int fd, bool on) {
    if (fd < 0 || fd >= MAX_TRACKED_FD) return;
    if (on) __atomic_or_fetch(&g_randfd[fd >> 3], (uint8_t)(1u << (fd & 7)), __ATOMIC_RELAXED);
    else __atomic_and_fetch(&g_randfd[fd >> 3], (uint8_t)~(1u << (fd & 7)), __ATOMIC_RELAXED);
}
static inline bool is_writefd(int fd) {
    return fd >= 0 && fd < MAX_TRACKED_FD && ((g_writefd[fd >> 3] >> (fd & 7)) & 1);
}
static inline void set_writefd(int fd, bool on) {
    if (fd < 0 || fd >= MAX_TRACKED_FD) return;
    if (on) __atomic_or_fetch(&g_writefd[fd >> 3], (uint8_t)(1u << (fd & 7)), __ATOMIC_RELAXED);
    else __atomic_and_fetch(&g_writefd[fd >> 3], (uint8_t)~(1u << (fd & 7)), __ATOMIC_RELAXED);
}
static inline bool is_dirtyfd(int fd) {
    return fd >= 0 && fd < MAX_TRACKED_FD && ((g_dirtyfd[fd >> 3] >> (fd & 7)) & 1);
}
static inline void set_dirtyfd(int fd, bool on) {
    if (fd < 0 || fd >= MAX_TRACKED_FD) return;
    if (on) __atomic_or_fetch(&g_dirtyfd[fd >> 3], (uint8_t)(1u << (fd & 7)), __ATOMIC_RELAXED);
    else __atomic_and_fetch(&g_dirtyfd[fd >> 3], (uint8_t)~(1u << (fd & 7)), __ATOMIC_RELAXED);
}
static inline bool is_shmfd(int fd) {
    return fd >= 0 && fd < MAX_TRACKED_FD && ((g_shmfd[fd >> 3] >> (fd & 7)) & 1);
}
static inline void set_shmfd(int fd, bool on) {
    if (fd < 0 || fd >= MAX_TRACKED_FD) return;
    if (on) __atomic_or_fetch(&g_shmfd[fd >> 3], (uint8_t)(1u << (fd & 7)), __ATOMIC_RELAXED);
    else __atomic_and_fetch(&g_shmfd[fd >> 3], (uint8_t)~(1u << (fd & 7)), __ATOMIC_RELAXED);
}
static bool is_rand_path(const char *p) {
    return p && (!strcmp(p, "/dev/urandom") || !strcmp(p, "/dev/random"));
}

// ---- Linux-Parity Inode, Path-Generation, and Timestamp Tracking ----
typedef struct {
    uint64_t real_dev;
    uint64_t real_ino;
    uint64_t virt_ino;
    uint64_t virt_btime_ns;
    uint64_t virt_atime_ns;
    uint64_t virt_mtime_ns;
    uint64_t virt_ctime_ns;
    mode_t   fmt;
    bool     used;
} inode_track_t;

#define MAX_TRACKED_INODES 32768
#define MAX_INODE_PROBES   64
#define UNTOUCHED_FILE_AGE_NS 86400000000000ULL /* 1 day before epoch */
static inode_track_t g_inodes[MAX_TRACKED_INODES];
static uint32_t g_inode_evict_hand = 0;
static pthread_mutex_t g_inode_mu = PTHREAD_MUTEX_INITIALIZER;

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
    sync_trial_gen_locked();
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
    uint64_t h = splitmix64(mix_seed, (uint64_t)pgen + 1ULL);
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

static bool resolve_canonical_path(int dirfd, const char *raw_path, int fd, bool follow_leaf, char *out, size_t out_cap) {
    char tmp[PATH_MAX];
    const char *p = NULL;
    if (fd >= 0 && fcntl(fd, F_GETPATH, tmp) == 0) {
        p = tmp;
    } else if (raw_path && raw_path[0]) {
        if (raw_path[0] == '/') {
            strlcpy(tmp, raw_path, sizeof tmp);
            p = tmp;
        } else if (dirfd != AT_FDCWD && dirfd >= 0 && fcntl(dirfd, F_GETPATH, tmp) == 0) {
            size_t dl = strlen(tmp);
            snprintf(tmp + dl, sizeof(tmp) - dl, "/%s", raw_path);
            p = tmp;
        } else {
            char cwd[PATH_MAX];
            if (getcwd(cwd, sizeof cwd)) {
                snprintf(tmp, sizeof tmp, "%s/%s", cwd, raw_path);
                p = tmp;
            } else {
                strlcpy(tmp, raw_path, sizeof tmp);
                p = tmp;
            }
        }
        if (follow_leaf) {
            char rp[PATH_MAX];
            if (realpath(p, rp) != NULL) {
                strlcpy(tmp, rp, sizeof tmp);
                p = tmp;
            }
        } else {
            // Resolve parent directory symlinks but preserve leaf symlink name
            size_t tl = strlen(tmp);
            while (tl > 1 && tmp[tl - 1] == '/') tmp[--tl] = '\0';
            char *slash = strrchr(tmp, '/');
            if (slash && slash != tmp) {
                char saved_leaf[PATH_MAX];
                strlcpy(saved_leaf, slash + 1, sizeof saved_leaf);
                *slash = '\0';
                char rp[PATH_MAX];
                if (realpath(tmp, rp) != NULL) {
                    snprintf(tmp, sizeof tmp, "%s/%s", rp, saved_leaf);
                    p = tmp;
                } else {
                    *slash = '/';
                }
            }
        }
    }
    if (!p || !p[0]) return false;
    normalize_path_inplace(tmp);
    const char *src = tmp;
    if (!strncmp(src, "/private/", 9)) src += 8;
    strlcpy(out, src, out_cap);
    return true;
}

static uint64_t fnv1a_path_ino(const char *path) {
    if (!path || !path[0]) return 0;
    uint64_t h = 14695981039346656037ULL;
    if (g_data_dir_len > 0 && is_under_dir(path, g_data_dir, g_data_dir_len)) {
        h = fnv1a_feed(h, "/tear/data");
        h = fnv1a_feed(h, path + g_data_dir_len);
    } else if (g_shared_dir_len > 0 && is_under_dir(path, g_shared_dir, g_shared_dir_len)) {
        h = fnv1a_feed(h, "/tear/shared");
        h = fnv1a_feed(h, path + g_shared_dir_len);
    } else if (g_scratch_dir[0]) {
        size_t sl = strlen(g_scratch_dir);
        if (is_under_dir(path, g_scratch_dir, sl)) {
            h = fnv1a_feed(h, "/tear-scratch");
            h = fnv1a_feed(h, path + sl);
        } else {
            h = fnv1a_feed(h, path);
        }
    } else {
        h = fnv1a_feed(h, path);
    }
    uint64_t ino = h & 0x000fffffffffffffULL;
    return ino == 0 ? 1ULL : ino;
}

static void bump_path_gen_for_path(int dirfd, const char *pathname) {
    if (!pathname || !pathname[0]) return;
    char canon[PATH_MAX];
    if (!resolve_canonical_path(dirfd, pathname, -1, false, canon, sizeof canon)) return;
    uint64_t base_pino = fnv1a_path_ino(canon);
    if (base_pino == 0) return;
    pthread_mutex_lock(&g_inode_mu);
    bump_path_gen_locked(base_pino);
    pthread_mutex_unlock(&g_inode_mu);
}

static inline uint32_t inode_hash(uint64_t rdev, uint64_t rino) {
    return (uint32_t)((rdev * 1315423911ULL) ^ (rino * 11400714819323198485ULL));
}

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

static inode_track_t *upsert_inode_locked(
    uint64_t rdev, uint64_t rino,
    bool created_or_written, bool is_create,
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
                if (has_explicit_mtime) e->virt_mtime_ns = explicit_mtime_ns;
                e->virt_ctime_ns = v_real();
                CNT(cnt_write_tracked);
            } else if (created_or_written) {
                uint64_t now = v_real();
                if (is_create) {
                    e->virt_btime_ns = now;
                    e->virt_atime_ns = now;
                }
                e->virt_mtime_ns = now;
                e->virt_ctime_ns = now;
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
    slot->virt_ino = g_fixed_ino ? 424242ULL : (path_ino ? path_ino : 424242ULL);
    uint64_t base_ts = created_or_written ? v_real() : untouched_file_ns();
    slot->virt_btime_ns = base_ts;
    slot->virt_atime_ns = has_explicit_atime ? explicit_atime_ns : base_ts;
    slot->virt_mtime_ns = has_explicit_mtime ? explicit_mtime_ns : base_ts;
    slot->virt_ctime_ns = (has_explicit_atime || has_explicit_mtime) ? v_real() : base_ts;
    if (created_or_written || has_explicit_atime || has_explicit_mtime) CNT(cnt_write_tracked);
    return slot;
}

static void record_fd_write_ex(int fd, bool is_create) {
    struct stat st;
    if (fstat(fd, &st) == 0) {
        char canon[PATH_MAX];
        uint64_t base_pino = (!g_fixed_ino && resolve_canonical_path(AT_FDCWD, NULL, fd, true, canon, sizeof canon))
            ? fnv1a_path_ino(canon) : 0;
        pthread_mutex_lock(&g_inode_mu);
        uint64_t vino = (g_fixed_ino || base_pino == 0) ? (g_fixed_ino ? 424242ULL : 0) : compute_virt_ino_locked(base_pino);
        upsert_inode_locked(
            (uint64_t)st.st_dev, (uint64_t)st.st_ino,
            true, is_create, false, 0, false, 0,
            (mode_t)(st.st_mode & S_IFMT), vino);
        pthread_mutex_unlock(&g_inode_mu);
    }
}

static void on_open_fd(int fd, const char *path, int flags, bool existed_before) {
    if (fd < 0 || fd >= MAX_TRACKED_FD) return;
    set_randfd(fd, false);
    set_writefd(fd, false);
    set_dirtyfd(fd, false);
    set_shmfd(fd, false);
    if (is_rand_path(path)) {
        set_randfd(fd, true);
        return;
    }
    struct stat st;
    bool have_st = (fstat(fd, &st) == 0);
    if (have_st && g_shm_dev_valid && st.st_dev == g_shm_dev && st.st_ino == g_shm_ino) {
        set_shmfd(fd, true);
        return;
    }
    if (flags & (O_WRONLY | O_RDWR | O_CREAT | O_TRUNC | O_APPEND)) {
        if (have_st && S_ISREG(st.st_mode)) {
            set_writefd(fd, true);
            bool newly_created = ((flags & O_CREAT) != 0) && !existed_before;
            bool truncated = (flags & O_TRUNC) != 0;
            if (newly_created || truncated) {
                record_fd_write_ex(fd, newly_created);
            }
        }
    }
}

static bool path_exists_before(int dfd, const char *path, int flags) {
    if (!(flags & O_CREAT) || !path) return true;
    struct stat st;
    return fstatat(dfd, path, &st, 0) == 0;
}

static int t_open(const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & O_CREAT) { va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap); }
    bool existed = READY() ? path_exists_before(AT_FDCWD, path, flags) : true;
    int fd = open(path, flags, mode);
    if (READY() && fd >= 0) { on_open_fd(fd, path, flags, existed); }
    return fd;
}
#ifndef TEAR_NO_NOCANCEL
static int t_open_nocancel(const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & O_CREAT) { va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap); }
    bool existed = READY() ? path_exists_before(AT_FDCWD, path, flags) : true;
    int fd = __open_nocancel(path, flags, mode);
    if (READY() && fd >= 0) { on_open_fd(fd, path, flags, existed); }
    return fd;
}
static int t_openat_nocancel(int dfd, const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & O_CREAT) { va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap); }
    bool existed = READY() ? path_exists_before(dfd, path, flags) : true;
    int fd = __openat_nocancel(dfd, path, flags, mode);
    if (READY() && fd >= 0) { on_open_fd(fd, path, flags, existed); }
    return fd;
}
#endif
static int t_openat(int dfd, const char *path, int flags, ...) {
    mode_t mode = 0;
    if (flags & O_CREAT) { va_list ap; va_start(ap, flags); mode = (mode_t)va_arg(ap, int); va_end(ap); }
    bool existed = READY() ? path_exists_before(dfd, path, flags) : true;
    int fd = openat(dfd, path, flags, mode);
    if (READY() && fd >= 0) { on_open_fd(fd, path, flags, existed); }
    return fd;
}
static int t_open_dprotected_np(const char *path, int flags, int dpclass, int dpflags, ...) {
    mode_t mode = 0;
    if (flags & O_CREAT) { va_list ap; va_start(ap, dpflags); mode = (mode_t)va_arg(ap, int); va_end(ap); }
    bool existed = READY() ? path_exists_before(AT_FDCWD, path, flags) : true;
    int fd = open_dprotected_np(path, flags, dpclass, dpflags, mode);
    if (READY() && fd >= 0) { on_open_fd(fd, path, flags, existed); }
    return fd;
}
static int t_creat(const char *path, mode_t mode) {
    bool existed = READY() ? path_exists_before(AT_FDCWD, path, O_CREAT) : true;
    int fd = creat(path, mode);
    if (READY() && fd >= 0) { on_open_fd(fd, path, O_CREAT | O_WRONLY | O_TRUNC, existed); }
    return fd;
}
static FILE *t_fopen(const char *path, const char *mode) {
    if (!READY()) return fopen(path, mode);
    int fl = O_RDONLY;
    if (mode) {
        if (strchr(mode, 'w')) fl = O_WRONLY | O_CREAT | O_TRUNC;
        else if (strchr(mode, 'a')) fl = O_WRONLY | O_CREAT | O_APPEND;
        else if (strchr(mode, '+')) fl = O_RDWR;
    }
    bool existed = path_exists_before(AT_FDCWD, path, fl);
    FILE *fp = fopen(path, mode);
    if (fp) {
        int fd = fileno(fp);
        on_open_fd(fd, path, fl, existed);
    }
    return fp;
}
DYLD_INTERPOSE(t_open, open)
#ifndef TEAR_NO_NOCANCEL
DYLD_INTERPOSE(t_open_nocancel, __open_nocancel)
DYLD_INTERPOSE(t_openat_nocancel, __openat_nocancel)
#endif
DYLD_INTERPOSE(t_openat, openat)
DYLD_INTERPOSE(t_open_dprotected_np, open_dprotected_np)
DYLD_INTERPOSE(t_creat, creat)
DYLD_INTERPOSE(t_fopen, fopen)

static ssize_t t_read(int fd, void *b, size_t n) {
    if (READY() && is_randfd(fd)) { CNT(cnt_dev_rand); fill_rand(b, n); return (ssize_t)n; }
    return read(fd, b, n);
}
#ifndef TEAR_NO_NOCANCEL
static ssize_t t_read_nocancel(int fd, void *b, size_t n) {
    if (READY() && is_randfd(fd)) { CNT(cnt_dev_rand); fill_rand(b, n); return (ssize_t)n; }
    return __read_nocancel(fd, b, n);
}
#endif
static ssize_t t_pread(int fd, void *b, size_t n, off_t off) {
    if (READY() && is_randfd(fd)) { CNT(cnt_dev_rand); fill_rand(b, n); return (ssize_t)n; }
    return pread(fd, b, n, off);
}
static ssize_t t_readv(int fd, const struct iovec *iov, int cnt) {
    if (READY() && is_randfd(fd)) {
        CNT(cnt_dev_rand);
        ssize_t t = 0;
        for (int i = 0; i < cnt; i++) { fill_rand(iov[i].iov_base, iov[i].iov_len); t += (ssize_t)iov[i].iov_len; }
        return t;
    }
    return readv(fd, iov, cnt);
}
DYLD_INTERPOSE(t_read, read)
#ifndef TEAR_NO_NOCANCEL
DYLD_INTERPOSE(t_read_nocancel, __read_nocancel)
#endif
DYLD_INTERPOSE(t_pread, pread)
DYLD_INTERPOSE(t_readv, readv)

static inline void note_fd_write(int fd) {
    if (!READY() || fd <= 2 || fd >= MAX_TRACKED_FD) return;
    if (!is_writefd(fd)) {
        struct stat st;
        if (fstat(fd, &st) == 0 && S_ISREG(st.st_mode)) {
            if (g_shm_dev_valid && st.st_dev == g_shm_dev && st.st_ino == g_shm_ino) {
                set_shmfd(fd, true);
                return;
            }
            set_writefd(fd, true);
        } else {
            return;
        }
    }
    set_dirtyfd(fd, true);
    record_fd_write_ex(fd, false);
}
static inline void maybe_handle_shm_pwrite(int fd, off_t off) {
    if (!READY()) return;
    if (off == (off_t)offsetof(tear_shm_t, epoch_ns) && g_shm_dev_valid && fd >= 0) {
        struct stat st;
        if (fstat(fd, &st) == 0 && st.st_dev == g_shm_dev && st.st_ino == g_shm_ino) {
            set_shmfd(fd, true);
            __atomic_store_n(&g_shm->rng_counter, 0, __ATOMIC_SEQ_CST);
            if (__atomic_exchange_n(&g_shm_pwrite_epoch_seen, 1, __ATOMIC_SEQ_CST) != 0) {
                __atomic_fetch_add(&g_shm->trial_gen, 1, __ATOMIC_SEQ_CST);
            }
            reset_mono_trial_state();
            return;
        } else if (is_shmfd(fd)) {
            set_shmfd(fd, false);
        }
    }
    note_fd_write(fd);
}
static ssize_t t_write(int fd, const void *b, size_t n) {
    ssize_t r = write(fd, b, n);
    if (r >= 0) note_fd_write(fd);
    return r;
}
#ifndef TEAR_NO_NOCANCEL
static ssize_t t_write_nocancel(int fd, const void *b, size_t n) {
    ssize_t r = __write_nocancel(fd, b, n);
    if (r >= 0) note_fd_write(fd);
    return r;
}
static ssize_t t_pwrite_nocancel(int fd, const void *b, size_t n, off_t off) {
    ssize_t r = __pwrite_nocancel(fd, b, n, off);
    if (r >= 0) maybe_handle_shm_pwrite(fd, off);
    return r;
}
static ssize_t t_writev_nocancel(int fd, const struct iovec *iov, int cnt) {
    ssize_t r = __writev_nocancel(fd, iov, cnt);
    if (r >= 0) note_fd_write(fd);
    return r;
}
static ssize_t t_pwritev_nocancel(int fd, const struct iovec *iov, int cnt, off_t off) {
    ssize_t r = __pwritev_nocancel(fd, iov, cnt, off);
    if (r >= 0) maybe_handle_shm_pwrite(fd, off);
    return r;
}
#endif
static ssize_t t_pwrite(int fd, const void *b, size_t n, off_t off) {
    ssize_t r = pwrite(fd, b, n, off);
    if (r >= 0) maybe_handle_shm_pwrite(fd, off);
    return r;
}
static ssize_t t_writev(int fd, const struct iovec *iov, int cnt) {
    ssize_t r = writev(fd, iov, cnt);
    if (r >= 0) note_fd_write(fd);
    return r;
}
static ssize_t t_pwritev(int fd, const struct iovec *iov, int cnt, off_t off) {
    ssize_t r = pwritev(fd, iov, cnt, off);
    if (r >= 0) maybe_handle_shm_pwrite(fd, off);
    return r;
}
static int t_ftruncate(int fd, off_t length) {
    int r = ftruncate(fd, length);
    if (r == 0) note_fd_write(fd);
    return r;
}
static int t_truncate(const char *path, off_t length) {
    int r = truncate(path, length);
    if (READY() && r == 0 && path) {
        struct stat st;
        if (stat(path, &st) == 0) {
            char canon[PATH_MAX];
            uint64_t base_pino = (!g_fixed_ino && resolve_canonical_path(AT_FDCWD, path, -1, true, canon, sizeof canon))
                ? fnv1a_path_ino(canon) : 0;
            pthread_mutex_lock(&g_inode_mu);
            uint64_t vino = (g_fixed_ino || base_pino == 0) ? (g_fixed_ino ? 424242ULL : 0) : compute_virt_ino_locked(base_pino);
            upsert_inode_locked((uint64_t)st.st_dev, (uint64_t)st.st_ino, true, false, false, 0, false, 0, (mode_t)(st.st_mode & S_IFMT), vino);
            pthread_mutex_unlock(&g_inode_mu);
        }
    }
    return r;
}
static void clear_tracked_fd_before_close(int fd) {
    if (fd >= 0 && fd < MAX_TRACKED_FD) {
        if (READY() && is_dirtyfd(fd)) {
            record_fd_write_ex(fd, false);
        }
        set_randfd(fd, false);
        set_writefd(fd, false);
        set_dirtyfd(fd, false);
        set_shmfd(fd, false);
    }
}
static void copy_tracked_fd(int oldfd, int newfd) {
    if (newfd < 0 || newfd >= MAX_TRACKED_FD) return;
    set_randfd(newfd, is_randfd(oldfd));
    set_writefd(newfd, is_writefd(oldfd));
    set_dirtyfd(newfd, is_dirtyfd(oldfd));
    set_shmfd(newfd, is_shmfd(oldfd));
}
static int t_close(int fd) {
    clear_tracked_fd_before_close(fd);
    return close(fd);
}
#ifndef TEAR_NO_NOCANCEL
static int t_close_nocancel(int fd) {
    clear_tracked_fd_before_close(fd);
    return __close_nocancel(fd);
}
#endif
static int t_dup(int oldfd) {
    int r = dup(oldfd);
    if (READY() && r >= 0) copy_tracked_fd(oldfd, r);
    return r;
}
static int t_dup2(int oldfd, int newfd) {
    if (READY() && oldfd != newfd && newfd >= 0 && newfd < MAX_TRACKED_FD && is_dirtyfd(newfd)) {
        record_fd_write_ex(newfd, false);
    }
    int r = dup2(oldfd, newfd);
    if (READY() && r >= 0 && oldfd != r) {
        set_randfd(r, false);
        set_writefd(r, false);
        set_dirtyfd(r, false);
        set_shmfd(r, false);
        copy_tracked_fd(oldfd, r);
    }
    return r;
}
DYLD_INTERPOSE(t_write, write)
#ifndef TEAR_NO_NOCANCEL
DYLD_INTERPOSE(t_write_nocancel, __write_nocancel)
DYLD_INTERPOSE(t_pwrite_nocancel, __pwrite_nocancel)
DYLD_INTERPOSE(t_writev_nocancel, __writev_nocancel)
DYLD_INTERPOSE(t_pwritev_nocancel, __pwritev_nocancel)
DYLD_INTERPOSE(t_close_nocancel, __close_nocancel)
#endif
DYLD_INTERPOSE(t_pwrite, pwrite)
DYLD_INTERPOSE(t_writev, writev)
DYLD_INTERPOSE(t_pwritev, pwritev)
DYLD_INTERPOSE(t_ftruncate, ftruncate)
DYLD_INTERPOSE(t_truncate, truncate)
DYLD_INTERPOSE(t_close, close)
DYLD_INTERPOSE(t_dup, dup)
DYLD_INTERPOSE(t_dup2, dup2)

// ---- utimes / futimes / utimensat / futimens & unlink / rename / rmdir ----
static void record_utimens_target(int dirfd, const char *path, int fd, int flags, const struct timespec times[2]) {
    struct stat st;
    int sr = (fd >= 0) ? fstat(fd, &st) : fstatat(dirfd, path, &st, flags);
    if (sr != 0) return;
    bool has_at = true, has_mt = true;
    uint64_t at_ns = v_real(), mt_ns = v_real();
    if (times) {
        if (times[0].tv_nsec == UTIME_OMIT) has_at = false;
        else if (times[0].tv_nsec == UTIME_NOW) at_ns = v_real();
        else at_ns = (uint64_t)times[0].tv_sec * 1000000000ULL + (uint64_t)times[0].tv_nsec;

        if (times[1].tv_nsec == UTIME_OMIT) has_mt = false;
        else if (times[1].tv_nsec == UTIME_NOW) mt_ns = v_real();
        else mt_ns = (uint64_t)times[1].tv_sec * 1000000000ULL + (uint64_t)times[1].tv_nsec;
    }
    if (!has_at && !has_mt) return;
    char canon[PATH_MAX];
    bool follow = (flags & AT_SYMLINK_NOFOLLOW) == 0;
    uint64_t base_pino = (!g_fixed_ino && resolve_canonical_path(dirfd, path, fd, follow, canon, sizeof canon))
        ? fnv1a_path_ino(canon) : 0;
    pthread_mutex_lock(&g_inode_mu);
    uint64_t vino = (g_fixed_ino || base_pino == 0) ? (g_fixed_ino ? 424242ULL : 0) : compute_virt_ino_locked(base_pino);
    upsert_inode_locked((uint64_t)st.st_dev, (uint64_t)st.st_ino, false, false, has_at, at_ns, has_mt, mt_ns, (mode_t)(st.st_mode & S_IFMT), vino);
    pthread_mutex_unlock(&g_inode_mu);
}

static int t_utimensat(int dirfd, const char *path, const struct timespec times[2], int flags) {
    int r = utimensat(dirfd, path, times, flags);
    if (READY() && r == 0 && path) record_utimens_target(dirfd, path, -1, flags, times);
    return r;
}
static int t_futimens(int fd, const struct timespec times[2]) {
    int r = futimens(fd, times);
    if (READY() && r == 0) {
        record_utimens_target(AT_FDCWD, NULL, fd, 0, times);
        set_dirtyfd(fd, false);
    }
    return r;
}
static int t_utimes(const char *path, const struct timeval times[2]) {
    int r = utimes(path, times);
    if (READY() && r == 0 && path) {
        struct timespec ts[2];
        if (times) {
            ts[0].tv_sec = times[0].tv_sec; ts[0].tv_nsec = (long)times[0].tv_usec * 1000L;
            ts[1].tv_sec = times[1].tv_sec; ts[1].tv_nsec = (long)times[1].tv_usec * 1000L;
            record_utimens_target(AT_FDCWD, path, -1, 0, ts);
        } else {
            record_utimens_target(AT_FDCWD, path, -1, 0, NULL);
        }
    }
    return r;
}
static int t_lutimes(const char *path, const struct timeval times[2]) {
    int r = lutimes(path, times);
    if (READY() && r == 0 && path) {
        struct timespec ts[2];
        if (times) {
            ts[0].tv_sec = times[0].tv_sec; ts[0].tv_nsec = (long)times[0].tv_usec * 1000L;
            ts[1].tv_sec = times[1].tv_sec; ts[1].tv_nsec = (long)times[1].tv_usec * 1000L;
            record_utimens_target(AT_FDCWD, path, -1, AT_SYMLINK_NOFOLLOW, ts);
        } else {
            record_utimens_target(AT_FDCWD, path, -1, AT_SYMLINK_NOFOLLOW, NULL);
        }
    }
    return r;
}
static int t_futimes(int fd, const struct timeval times[2]) {
    int r = futimes(fd, times);
    if (READY() && r == 0) {
        struct timespec ts[2];
        if (times) {
            ts[0].tv_sec = times[0].tv_sec; ts[0].tv_nsec = (long)times[0].tv_usec * 1000L;
            ts[1].tv_sec = times[1].tv_sec; ts[1].tv_nsec = (long)times[1].tv_usec * 1000L;
            record_utimens_target(AT_FDCWD, NULL, fd, 0, ts);
        } else {
            record_utimens_target(AT_FDCWD, NULL, fd, 0, NULL);
        }
        set_dirtyfd(fd, false);
    }
    return r;
}
DYLD_INTERPOSE(t_utimensat, utimensat)
DYLD_INTERPOSE(t_futimens, futimens)
DYLD_INTERPOSE(t_utimes, utimes)
DYLD_INTERPOSE(t_lutimes, lutimes)
DYLD_INTERPOSE(t_futimes, futimes)

static int t_unlink(const char *path) {
    int r = unlink(path);
    if (READY() && r == 0) bump_path_gen_for_path(AT_FDCWD, path);
    return r;
}
static int t_unlinkat(int dfd, const char *path, int flags) {
    int r = unlinkat(dfd, path, flags);
    if (READY() && r == 0) bump_path_gen_for_path(dfd, path);
    return r;
}
static int t_rmdir(const char *path) {
    int r = rmdir(path);
    if (READY() && r == 0) bump_path_gen_for_path(AT_FDCWD, path);
    return r;
}
static int t_rename(const char *oldpath, const char *newpath) {
    int r = rename(oldpath, newpath);
    if (READY() && r == 0) {
        bump_path_gen_for_path(AT_FDCWD, oldpath);
        bump_path_gen_for_path(AT_FDCWD, newpath);
    }
    return r;
}
static int t_renameat(int olddfd, const char *oldpath, int newdfd, const char *newpath) {
    int r = renameat(olddfd, oldpath, newdfd, newpath);
    if (READY() && r == 0) {
        bump_path_gen_for_path(olddfd, oldpath);
        bump_path_gen_for_path(newdfd, newpath);
    }
    return r;
}
static int t_renameatx_np(int olddfd, const char *oldpath, int newdfd, const char *newpath, unsigned int flags) {
    int r = renameatx_np(olddfd, oldpath, newdfd, newpath, flags);
    if (READY() && r == 0) {
        bump_path_gen_for_path(olddfd, oldpath);
        bump_path_gen_for_path(newdfd, newpath);
    }
    return r;
}
DYLD_INTERPOSE(t_unlink, unlink)
DYLD_INTERPOSE(t_unlinkat, unlinkat)
DYLD_INTERPOSE(t_rmdir, rmdir)
DYLD_INTERPOSE(t_rename, rename)
DYLD_INTERPOSE(t_renameat, renameat)
DYLD_INTERPOSE(t_renameatx_np, renameatx_np)

// ---- Identity, CPU Topology, Process & User Virtualization ----
static const char *HOSTNAME = "tear-node";
static const char *USERNAME = "tear";
static const char *CPU_BRAND = "Tear Virtual CPU";

static int t_gethostname(char *name, size_t len) {
    if (!READY()) return gethostname(name, len);
    CNT(cnt_uname);
    if (!name || len == 0) { errno = EINVAL; return -1; }
    strlcpy(name, HOSTNAME, len);
    return 0;
}
DYLD_INTERPOSE(t_gethostname, gethostname)

static int t_uname(struct utsname *u) {
    if (!READY()) return uname(u);
    CNT(cnt_uname);
    int r = uname(u);
    if (r == 0 && u) strlcpy(u->nodename, HOSTNAME, sizeof u->nodename);
    return r;
}
DYLD_INTERPOSE(t_uname, uname)

static int t_getnameinfo(const struct sockaddr *sa, socklen_t salen, char *host, socklen_t hostlen,
                         char *serv, socklen_t servlen, int flags) {
    if (!READY() || g_off_ident) return getnameinfo(sa, salen, host, hostlen, serv, servlen, flags);
    if (host && hostlen > 0 && !(flags & NI_NUMERICHOST)) {
        CNT(cnt_uname);
        strlcpy(host, HOSTNAME, hostlen);
        if (serv && servlen > 0) {
            return getnameinfo(sa, salen, NULL, 0, serv, servlen, flags);
        }
        return 0;
    }
    return getnameinfo(sa, salen, host, hostlen, serv, servlen, flags);
}
DYLD_INTERPOSE(t_getnameinfo, getnameinfo)

#ifndef TEAR_NO_NET_FRAMEWORKS
static const void *t_SCDynamicStoreCopyLocalHostName(const void *store) {
    if (!READY() || g_off_ident) return SCDynamicStoreCopyLocalHostName(store);
    CNT(cnt_uname);
    return CFStringCreateWithCString(NULL, HOSTNAME, 0x08000100);
}
static const void *t_SCDynamicStoreCopyComputerName(const void *store, uint32_t *enc) {
    if (!READY() || g_off_ident) return SCDynamicStoreCopyComputerName(store, enc);
    CNT(cnt_uname);
    if (enc) *enc = 0x08000100;
    return CFStringCreateWithCString(NULL, HOSTNAME, 0x08000100);
}
DYLD_INTERPOSE(t_SCDynamicStoreCopyLocalHostName, SCDynamicStoreCopyLocalHostName)
DYLD_INTERPOSE(t_SCDynamicStoreCopyComputerName, SCDynamicStoreCopyComputerName)
#endif

static pid_t t_getpid(void) {
    if (!READY() || !g_hook_pid || caller_is_apple_sys(__builtin_return_address(0))) return getpid();
    return current_vpid();
}
static pid_t t_getppid(void) {
    if (!READY() || !g_hook_pid || caller_is_apple_sys(__builtin_return_address(0))) return getppid();
    return current_vppid();
}
DYLD_INTERPOSE(t_getpid, getpid)
DYLD_INTERPOSE(t_getppid, getppid)

static uid_t t_getuid(void) {
    if (!READY() || !g_hook_user || caller_is_apple_sys(__builtin_return_address(0))) return getuid();
    return 1000;
}
static uid_t t_geteuid(void) {
    if (!READY() || !g_hook_user || caller_is_apple_sys(__builtin_return_address(0))) return geteuid();
    return 1000;
}
static gid_t t_getgid(void) {
    if (!READY() || !g_hook_user || caller_is_apple_sys(__builtin_return_address(0))) return getgid();
    return 1000;
}
static gid_t t_getegid(void) {
    if (!READY() || !g_hook_user || caller_is_apple_sys(__builtin_return_address(0))) return getegid();
    return 1000;
}
DYLD_INTERPOSE(t_getuid, getuid)
DYLD_INTERPOSE(t_geteuid, geteuid)
DYLD_INTERPOSE(t_getgid, getgid)
DYLD_INTERPOSE(t_getegid, getegid)

static int t_kill(pid_t pid, int sig) {
    if (READY() && g_hook_pid && pid == current_vpid()) pid = getpid();
    return kill(pid, sig);
}
DYLD_INTERPOSE(t_kill, kill)

static char *t_getlogin(void) {
    if (!READY() || !g_hook_user) return getlogin();
    return (char *)USERNAME;
}
static struct passwd g_fake_pw;
static char g_fake_pw_dir[PATH_MAX] = "/tmp";
static char g_fake_pw_shell[32] = "/bin/sh";
static char g_fake_pw_pass[8] = "*";
static char g_fake_pw_gecos[16] = "tear";
static struct passwd *t_getpwuid(uid_t uid) {
    if (!READY() || !g_hook_user || caller_is_apple_sys(__builtin_return_address(0))) return getpwuid(uid);
    const char *hm = getenv("HOME");
    if (hm && hm[0]) strlcpy(g_fake_pw_dir, hm, sizeof g_fake_pw_dir);
    memset(&g_fake_pw, 0, sizeof g_fake_pw);
    g_fake_pw.pw_name = (char *)USERNAME;
    g_fake_pw.pw_passwd = g_fake_pw_pass;
    g_fake_pw.pw_uid = 1000;
    g_fake_pw.pw_gid = 1000;
    g_fake_pw.pw_gecos = g_fake_pw_gecos;
    g_fake_pw.pw_dir = g_fake_pw_dir;
    g_fake_pw.pw_shell = g_fake_pw_shell;
    return &g_fake_pw;
}
static int t_getpwuid_r(uid_t uid, struct passwd *pwd, char *buffer, size_t bufsize, struct passwd **result) {
    if (!READY() || !g_hook_user || caller_is_apple_sys(__builtin_return_address(0))) return getpwuid_r(uid, pwd, buffer, bufsize, result);
    if (!pwd || !buffer || !result || bufsize < 64) { if (result) *result = NULL; return ERANGE; }
    const char *hm = getenv("HOME");
    if (!hm || !hm[0]) hm = "/tmp";
    size_t n1 = strlen(USERNAME) + 1, n2 = strlen(hm) + 1, n3 = strlen("/bin/sh") + 1, n4 = 2;
    if (n1 + n2 + n3 + n4 > bufsize) { *result = NULL; return ERANGE; }
    memset(pwd, 0, sizeof *pwd);
    char *p = buffer;
    memcpy(p, USERNAME, n1); pwd->pw_name = p; p += n1;
    memcpy(p, hm, n2); pwd->pw_dir = p; p += n2;
    memcpy(p, "/bin/sh", n3); pwd->pw_shell = p; p += n3;
    memcpy(p, "*", n4); pwd->pw_passwd = p; pwd->pw_gecos = pwd->pw_name;
    pwd->pw_uid = 1000;
    pwd->pw_gid = 1000;
    *result = pwd;
    return 0;
}
DYLD_INTERPOSE(t_getlogin, getlogin)
DYLD_INTERPOSE(t_getpwuid, getpwuid)
DYLD_INTERPOSE(t_getpwuid_r, getpwuid_r)

// Virtual thread ID mapping (first-seen order)
#define MAX_VTIDS 256
// Each cache entry is stamped with the trial_gen it was allocated in.
// sync_trial resets vtid_alloc to TEAR_VTID_BASE and bumps trial_gen, so an entry from a
// previous trial is stale: a surviving warm thread must reallocate under
// the new generation instead of keeping its old id while a new thread is
// handed the same id by the reset allocator.
static struct { pthread_t pt; uint64_t vtid; uint32_t gen; } g_vtids[MAX_VTIDS];
static pthread_mutex_t g_vtid_mu = PTHREAD_MUTEX_INITIALIZER;
static int t_pthread_threadid_np(pthread_t thread, uint64_t *thread_id) {
    if (!READY() || !g_hook_tid) return pthread_threadid_np(thread, thread_id);
    if (!thread) thread = pthread_self();
    uint64_t out = 0;
    pthread_mutex_lock(&g_vtid_mu);
    uint32_t cur_gen = __atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE);
    int first_reusable = -1;
    int match = -1;
    for (int i = 0; i < MAX_VTIDS; i++) {
        if (g_vtids[i].vtid != 0 && pthread_equal(g_vtids[i].pt, thread)) { match = i; break; }
        if (first_reusable < 0 && (g_vtids[i].vtid == 0 || g_vtids[i].gen != cur_gen)) first_reusable = i;
    }
    if (match >= 0 && g_vtids[match].gen == cur_gen) {
        out = g_vtids[match].vtid;
    } else {
        int slot = match >= 0 ? match : first_reusable;
        if (slot >= 0) {
            out = __atomic_fetch_add(&g_shm->vtid_alloc, 1, __ATOMIC_RELAXED);
            g_vtids[slot].pt = thread;
            g_vtids[slot].vtid = out;
            g_vtids[slot].gen = cur_gen;
        }
    }
    pthread_mutex_unlock(&g_vtid_mu);
    if (thread_id) *thread_id = out ? out : 1;
    return 0;
}
DYLD_INTERPOSE(t_pthread_threadid_np, pthread_threadid_np)

// Worker-pool serialization (TEAR_SINGLE_WORKER=1): tracks newly spawned threads for Bun Pool gate
static volatile int g_unsettled_pool_threads = 0;

static int t_pthread_create(pthread_t *thread, const pthread_attr_t *attr,
                            void *(*start_routine)(void *), void *arg) {
    if (!READY() || !g_single_worker || !start_routine || caller_is_apple_sys(__builtin_return_address(0)) || caller_is_apple_sys((const void *)start_routine)) {
        return pthread_create(thread, attr, start_routine, arg);
    }
    if (pthread_main_np() != 0) __atomic_add_fetch(&g_unsettled_pool_threads, 1, __ATOMIC_SEQ_CST);
    return pthread_create(thread, attr, start_routine, arg);
}
DYLD_INTERPOSE(t_pthread_create, pthread_create)

static volatile int g_bun_pool_seen = 0;
static volatile int g_pool0_ready = 0;
static volatile int g_pool0_busy = 0;
static volatile uint32_t g_pool0_park_epoch = 0;
static volatile int g_turn_submitted_pool_work = 0;
static volatile uintptr_t g_bun_pool_uaddr = 0;
static volatile uint32_t g_bun_pool_uop = 1;
static pthread_t g_pool0_pt;
static volatile int g_pool0_pt_set = 0;

static inline bool is_pool0_thread(void) {
    return g_pool0_pt_set && pthread_equal(pthread_self(), g_pool0_pt);
}

static int t_pthread_setname_np(const char *name) {
    int r = pthread_setname_np(name);
    if (!READY() || !g_single_worker || !name) return r;
    if (strncmp(name, "Bun Pool", 8) == 0) {
        int idx = __atomic_fetch_add(&g_bun_pool_seen, 1, __ATOMIC_SEQ_CST);
        if (__atomic_load_n(&g_unsettled_pool_threads, __ATOMIC_SEQ_CST) > 0) {
            __atomic_sub_fetch(&g_unsettled_pool_threads, 1, __ATOMIC_SEQ_CST);
        }
        if (idx > 0) {
            // Park extra Bun Pool workers permanently so ONLY Bun Pool 0 ever pops tasks!
            for (;;) { struct timespec ts = {3600, 0}; nanosleep(&ts, NULL); }
        }
        g_pool0_pt = pthread_self();
        __atomic_store_n(&g_pool0_pt_set, 1, __ATOMIC_SEQ_CST);
        __atomic_store_n(&g_turn_submitted_pool_work, 1, __ATOMIC_SEQ_CST);
        __atomic_store_n(&g_pool0_busy, 1, __ATOMIC_SEQ_CST);
        __atomic_store_n(&g_pool0_ready, 1, __ATOMIC_SEQ_CST);
        // Wait until main thread enters kevent/kevent64 before popping item #0 of the first batch
        // (bounded to 100ms so purely synchronous scripts / shutdown never deadlock).
        for (int w = 0; w < 2000 && !__atomic_load_n(&g_main_in_poll, __ATOMIC_ACQUIRE); w++) {
            struct timespec ts = {0, 50000};
            nanosleep(&ts, NULL);
        }
    }
    return r;
}
DYLD_INTERPOSE(t_pthread_setname_np, pthread_setname_np)

static inline void flush_deferred_bun_pool_wake_on_main_block(void) {
    if (g_single_worker && pthread_main_np() != 0 &&
        __atomic_load_n(&g_pool0_ready, __ATOMIC_ACQUIRE) &&
        __atomic_exchange_n(&g_turn_submitted_pool_work, 0, __ATOMIC_SEQ_CST)) {
        uintptr_t pua = __atomic_load_n(&g_bun_pool_uaddr, __ATOMIC_SEQ_CST);
        uint32_t uop = __atomic_load_n(&g_bun_pool_uop, __ATOMIC_SEQ_CST);
        __atomic_store_n(&g_main_in_poll, 1, __ATOMIC_SEQ_CST);
        if (pua != 0) __ulock_wake(uop | 0x00000100u /* ULF_WAKE_ALL */, (void *)pua, 0);
    }
}
static int t_ulock_wait(uint32_t op, void *addr, uint64_t val, uint32_t timeout) {
    if (READY() && g_single_worker) {
        if (is_pool0_thread()) {
            __atomic_store_n(&g_bun_pool_uaddr, (uintptr_t)addr, __ATOMIC_SEQ_CST);
            __atomic_store_n(&g_bun_pool_uop, op & 0xffu, __ATOMIC_SEQ_CST);
            __atomic_store_n(&g_pool0_busy, 0, __ATOMIC_SEQ_CST);
            __atomic_add_fetch(&g_pool0_park_epoch, 1, __ATOMIC_SEQ_CST);
            int r = __ulock_wait(op, addr, val, timeout);
            __atomic_store_n(&g_pool0_busy, 1, __ATOMIC_SEQ_CST);
            for (int w = 0; w < 2000 && !__atomic_load_n(&g_main_in_poll, __ATOMIC_ACQUIRE); w++) {
                struct timespec ts = {0, 50000};
                nanosleep(&ts, NULL);
            }
            return r;
        }
        if (pthread_main_np() != 0) {
            flush_deferred_bun_pool_wake_on_main_block();
            int r = __ulock_wait(op, addr, val, timeout);
            __atomic_store_n(&g_main_in_poll, 0, __ATOMIC_SEQ_CST);
            return r;
        }
    }
    return __ulock_wait(op, addr, val, timeout);
}
static int t_ulock_wait2(uint32_t op, void *addr, uint64_t val, uint64_t timeout, uint64_t val2) {
    if (READY() && g_single_worker) {
        if (is_pool0_thread()) {
            __atomic_store_n(&g_bun_pool_uaddr, (uintptr_t)addr, __ATOMIC_SEQ_CST);
            __atomic_store_n(&g_bun_pool_uop, op & 0xffu, __ATOMIC_SEQ_CST);
            __atomic_store_n(&g_pool0_busy, 0, __ATOMIC_SEQ_CST);
            __atomic_add_fetch(&g_pool0_park_epoch, 1, __ATOMIC_SEQ_CST);
            int r = __ulock_wait2(op, addr, val, timeout, val2);
            __atomic_store_n(&g_pool0_busy, 1, __ATOMIC_SEQ_CST);
            for (int w = 0; w < 2000 && !__atomic_load_n(&g_main_in_poll, __ATOMIC_ACQUIRE); w++) {
                struct timespec ts = {0, 50000};
                nanosleep(&ts, NULL);
            }
            return r;
        }
        if (pthread_main_np() != 0) {
            flush_deferred_bun_pool_wake_on_main_block();
            int r = __ulock_wait2(op, addr, val, timeout, val2);
            __atomic_store_n(&g_main_in_poll, 0, __ATOMIC_SEQ_CST);
            return r;
        }
    }
    return __ulock_wait2(op, addr, val, timeout, val2);
}
static int t_ulock_wake(uint32_t op, void *addr, uint64_t wake_val) {
    if (READY() && g_single_worker && pthread_main_np() != 0) {
        uintptr_t pua = __atomic_load_n(&g_bun_pool_uaddr, __ATOMIC_SEQ_CST);
        if (pua != 0 && (uintptr_t)addr == pua) {
            // Defer waking Bun Pool 0 until main JS turn reaches kevent/kevent64!
            __atomic_store_n(&g_turn_submitted_pool_work, 1, __ATOMIC_SEQ_CST);
            return 0;
        }
    }
    return __ulock_wake(op, addr, wake_val);
}
DYLD_INTERPOSE(t_ulock_wait, __ulock_wait)
DYLD_INTERPOSE(t_ulock_wait2, __ulock_wait2)
DYLD_INTERPOSE(t_ulock_wake, __ulock_wake)

static void drain_bun_pool_at_kevent(void) {
    if (!g_single_worker || !READY() || pthread_main_np() == 0) return;
    // Give newly spawned thread up to 3ms to hit pthread_setname_np("Bun Pool 0")
    for (int i = 0; i < 30 && __atomic_load_n(&g_unsettled_pool_threads, __ATOMIC_SEQ_CST) > 0; i++) {
        struct timespec ts = {0, 100000};
        nanosleep(&ts, NULL);
    }
    __atomic_store_n(&g_unsettled_pool_threads, 0, __ATOMIC_SEQ_CST);
    if (__atomic_load_n(&g_pool0_ready, __ATOMIC_SEQ_CST) &&
        __atomic_exchange_n(&g_turn_submitted_pool_work, 0, __ATOMIC_SEQ_CST)) {
        uint32_t start_ep = __atomic_load_n(&g_pool0_park_epoch, __ATOMIC_SEQ_CST);
        __atomic_store_n(&g_main_in_poll, 1, __ATOMIC_SEQ_CST);
        uintptr_t pua = __atomic_load_n(&g_bun_pool_uaddr, __ATOMIC_SEQ_CST);
        uint32_t uop = __atomic_load_n(&g_bun_pool_uop, __ATOMIC_SEQ_CST);
        if (pua != 0) __ulock_wake(uop | 0x00000100u /* ULF_WAKE_ALL */, (void *)pua, 0);
        for (int tries = 0; tries < 2000 && __atomic_load_n(&g_pool0_park_epoch, __ATOMIC_SEQ_CST) == start_ep; tries++) {
            if (tries >= 20 && !__atomic_load_n(&g_pool0_busy, __ATOMIC_SEQ_CST)) break;
            struct timespec ts = {0, 250000};
            nanosleep(&ts, NULL);
            pua = __atomic_load_n(&g_bun_pool_uaddr, __ATOMIC_SEQ_CST);
            if (pua != 0) __ulock_wake(uop | 0x00000100u, (void *)pua, 0);
        }
        __atomic_store_n(&g_main_in_poll, 0, __ATOMIC_SEQ_CST);
    }
}

// Fork & posix_spawn child inheritance
static pid_t t_fork(void) {
    if (!READY()) return fork();
    pid_t parent_vpid = current_vpid();
    pid_t r = fork();
    if (r == 0 && g_hook_pid) {
        g_is_root_proc = false;
        g_my_vppid = parent_vpid;
        g_my_vpid = (pid_t)__atomic_fetch_add(&g_shm->vpid_alloc, 1, __ATOMIC_SEQ_CST);
    }
    return r;
}
DYLD_INTERPOSE(t_fork, fork)

static bool is_shell_prog(const char *p) {
    if (!p) return false;
    return !strcmp(p, "/bin/sh") || !strcmp(p, "/bin/bash") || !strcmp(p, "/bin/zsh") ||
           !strcmp(p, "/bin/dash") || !strcmp(p, "sh") || !strcmp(p, "bash") || !strcmp(p, "zsh");
}

static char **maybe_rewrite_shell_argv(const char *prog, char *const argv[], char **rewritten_cmd_out) {
    *rewritten_cmd_out = NULL;
    if (!g_dylib_path[0] || !is_shell_prog(prog) || !argv || !argv[0]) return (char **)argv;
    // Find "-c" followed by command string (typically argv[1] == "-c", argv[2] == cmd)
    int c_idx = -1;
    size_t argc = 0;
    while (argv[argc]) {
        if (c_idx < 0 && argc >= 1 && !strcmp(argv[argc], "-c") && argv[argc + 1]) c_idx = (int)argc;
        argc++;
    }
    if (c_idx < 0) return (char **)argv;
    const char *orig_cmd = argv[c_idx + 1];
    const char *prefix = "export DYLD_INSERT_LIBRARIES=\"$TEAR_SAVED_DYLD_INSERT\"; ";
    size_t new_len = strlen(prefix) + strlen(orig_cmd) + 1;
    char *ncmd = (char *)malloc(new_len);
    if (!ncmd) return (char **)argv;
    snprintf(ncmd, new_len, "%s%s", prefix, orig_cmd);
    char **nargv = (char **)calloc(argc + 1, sizeof(char *));
    if (!nargv) { free(ncmd); return (char **)argv; }
    for (size_t i = 0; i < argc; i++) nargv[i] = argv[i];
    nargv[c_idx + 1] = ncmd;
    nargv[argc] = NULL;
    *rewritten_cmd_out = ncmd;
    return nargv;
}

static bool is_no_child_preload_target(const char *prog, char *const envp[]) {
    if (envp) {
        for (size_t i = 0; envp[i]; i++) {
            if (!strcmp(envp[i], "TEAR_NO_CHILD_PRELOAD=1")) return true;
        }
    }
    if (prog) {
        const char *base = strrchr(prog, '/');
        base = base ? base + 1 : prog;
        if (strstr(base, "chrome-headless-shell") != NULL || strstr(base, "chromium") != NULL) {
            return true;
        }
    }
    return false;
}

typedef struct {
    char **envp;
    char *owned[32];
    size_t n_owned;
} child_env_t;

static void free_child_env(child_env_t *ce, char *const orig_envp[]) {
    for (size_t i = 0; i < ce->n_owned; i++) free(ce->owned[i]);
    if (ce->envp && ce->envp != (char **)orig_envp) free(ce->envp);
}

static char *dup_kv(const char *k, const char *v) {
    size_t kl = strlen(k), vl = strlen(v);
    char *s = (char *)malloc(kl + 1 + vl + 1);
    if (!s) return NULL;
    memcpy(s, k, kl);
    s[kl] = '=';
    memcpy(s + kl + 1, v, vl + 1);
    return s;
}

static child_env_t augment_child_env(const char *prog, char *const envp[]) {
    child_env_t ce;
    memset(&ce, 0, sizeof ce);
    if (!envp) envp = *_NSGetEnviron();
    bool no_preload = is_no_child_preload_target(prog, envp);
    bool sim_sip_strip = is_shell_prog(prog) && getenv("TEAR_SIMULATE_SIP_SHELL_STRIP") != NULL;
    size_t n = 0;
    bool has_dyld = false, has_shm = false, has_strict = false, has_allow = false, has_data = false, has_shared = false, has_ossl = false;
    bool has_tz = false, has_lc_all = false, has_lang = false, has_ossl_ia32 = false, has_ossl_arm = false, has_swift_hash = false;
    const char *child_shm_path = NULL;
    while (envp && envp[n]) {
        if (!strncmp(envp[n], "DYLD_INSERT_LIBRARIES=", 22)) has_dyld = true;
        else if (!strncmp(envp[n], "TEAR_SHM_PATH=", 14)) {
            has_shm = true;
            if (!child_shm_path) child_shm_path = envp[n] + 14;
        }
        else if (!strncmp(envp[n], "TEAR_NET_STRICT=", 16)) has_strict = true;
        else if (!strncmp(envp[n], "TEAR_ALLOW_LOOPBACK_PORTS=", 26)) has_allow = true;
        else if (!strncmp(envp[n], "TEAR_DATA_DIR=", 14)) has_data = true;
        else if (!strncmp(envp[n], "TEAR_SHARED_DIR=", 16)) has_shared = true;
        else if (!strncmp(envp[n], "TEAR_OSSL_MODE=", 15)) has_ossl = true;
        else if (!strncmp(envp[n], "TZ=", 3)) has_tz = true;
        else if (!strncmp(envp[n], "LC_ALL=", 7)) has_lc_all = true;
        else if (!strncmp(envp[n], "LANG=", 5)) has_lang = true;
        else if (!strncmp(envp[n], "OPENSSL_ia32cap=", 16)) has_ossl_ia32 = true;
        else if (!strncmp(envp[n], "OPENSSL_armcap=", 15)) has_ossl_arm = true;
        else if (!strncmp(envp[n], "SWIFT_DETERMINISTIC_HASHING=", 28)) has_swift_hash = true;
        n++;
    }
    char **out = (char **)calloc(n + 32, sizeof(char *));
    if (!out) { ce.envp = (char **)envp; return ce; }
    bool same_shm_path = g_shm_path_saved[0] &&
        (!has_shm || (child_shm_path && child_shm_path[0] && !strcmp(child_shm_path, g_shm_path_saved)));
    bool strip_shm_env = !no_preload && same_shm_path;
    size_t k = 0;
    for (size_t i = 0; i < n; i++) {
        if (!strncmp(envp[i], "TEAR_PARENT_VPID=", 17)) continue;
        if (!strncmp(envp[i], "TEAR_SAVED_DYLD_INSERT=", 23)) continue;
        if (!strncmp(envp[i], "TZDIR=", 6)) continue;
        if (strip_shm_env && (!strncmp(envp[i], "TEAR_SEED=", 10) ||
                              !strncmp(envp[i], "TEAR_TIMER_MODE=", 16) ||
                              !strncmp(envp[i], "TEAR_VIRTUAL_TIMERS=", 20))) continue;
        if (no_preload && (!strncmp(envp[i], "DYLD_INSERT_LIBRARIES=", 22) || !strncmp(envp[i], "TEAR_SHM_PATH=", 14) || !strncmp(envp[i], "TEAR_DET_LIB=", 13))) continue;
        if (sim_sip_strip && !strncmp(envp[i], "DYLD_", 5)) continue;
        out[k++] = envp[i];
    }
    if (!no_preload) {
        char pv_num[32];
        snprintf(pv_num, sizeof pv_num, "%d", (int)current_vpid());
        char *kv = dup_kv("TEAR_PARENT_VPID", pv_num);
        if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
        if (g_dylib_path[0]) {
            kv = dup_kv("TEAR_SAVED_DYLD_INSERT", g_dylib_path);
            if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
            if (!sim_sip_strip && !has_dyld) {
                kv = dup_kv("DYLD_INSERT_LIBRARIES", g_dylib_path);
                if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
            }
        }
        if (!has_shm && g_shm_path_saved[0]) {
            kv = dup_kv("TEAR_SHM_PATH", g_shm_path_saved);
            if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
        }
        if (!has_strict && g_net_strict_str[0]) {
            kv = dup_kv("TEAR_NET_STRICT", g_net_strict_str);
            if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
        }
        if (!has_allow && g_allow_loopback_ports_str[0]) {
            kv = dup_kv("TEAR_ALLOW_LOOPBACK_PORTS", g_allow_loopback_ports_str);
            if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
        }
        if (!has_data && g_data_dir[0]) {
            kv = dup_kv("TEAR_DATA_DIR", g_data_dir);
            if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
        }
        if (!has_shared && g_shared_dir[0]) {
            kv = dup_kv("TEAR_SHARED_DIR", g_shared_dir);
            if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
        }
        if (!has_ossl && g_ossl_mode_str[0]) {
            kv = dup_kv("TEAR_OSSL_MODE", g_ossl_mode_str);
            if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
        }
    }
    if (!has_tz) {
        char *kv = dup_kv("TZ", "UTC");
        if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
    }
    if (!has_lc_all) {
        char *kv = dup_kv("LC_ALL", "C");
        if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
    }
    if (!has_lang) {
        char *kv = dup_kv("LANG", "C");
        if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
    }
    if (!has_ossl_ia32) {
        char *kv = dup_kv("OPENSSL_ia32cap", "0:0");
        if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
    }
    if (!has_ossl_arm) {
        char *kv = dup_kv("OPENSSL_armcap", "0");
        if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
    }
    if (!has_swift_hash) {
        char *kv = dup_kv("SWIFT_DETERMINISTIC_HASHING", "1");
        if (kv) { out[k++] = kv; ce.owned[ce.n_owned++] = kv; }
    }
    out[k] = NULL;
    ce.envp = out;
    return ce;
}

/* POSIX_SPAWN_SETEXEC replaces the caller's image, as execve does. */
static bool spawn_execs_in_place(const posix_spawnattr_t *attrp) {
    short flags = 0;
    return attrp && posix_spawnattr_getflags(attrp, &flags) == 0 && (flags & POSIX_SPAWN_SETEXEC);
}

static int t_posix_spawn(pid_t *restrict pid, const char *restrict path,
                         const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *restrict attrp,
                         char *const argv[restrict], char *const envp[restrict]) {
    /* The claim is given up whether or not the hooks are on: the image is replaced either way. */
    bool released = spawn_execs_in_place(attrp) && shim_release_for_exec();
    int rc;
    if (!READY()) {
        rc = posix_spawn(pid, path, fa, attrp, argv, envp);
    } else {
        CNT(cnt_execve);
        char *rcmd = NULL;
        char **a2 = is_no_child_preload_target(path, envp) ? (char **)argv : maybe_rewrite_shell_argv(path, argv, &rcmd);
        child_env_t ce = augment_child_env(path, envp);
        rc = posix_spawn(pid, path, fa, attrp, a2, ce.envp);
        free_child_env(&ce, envp);
        if (a2 != (char **)argv) free(a2);
        if (rcmd) free(rcmd);
    }
    shim_reclaim_after_failed_exec(released);
    return rc;
}
static int t_posix_spawnp(pid_t *restrict pid, const char *restrict file,
                          const posix_spawn_file_actions_t *fa, const posix_spawnattr_t *restrict attrp,
                          char *const argv[restrict], char *const envp[restrict]) {
    bool released = spawn_execs_in_place(attrp) && shim_release_for_exec();
    int rc;
    if (!READY()) {
        rc = posix_spawnp(pid, file, fa, attrp, argv, envp);
    } else {
        CNT(cnt_execve);
        char *rcmd = NULL;
        char **a2 = is_no_child_preload_target(file, envp) ? (char **)argv : maybe_rewrite_shell_argv(file, argv, &rcmd);
        child_env_t ce = augment_child_env(file, envp);
        rc = posix_spawnp(pid, file, fa, attrp, a2, ce.envp);
        free_child_env(&ce, envp);
        if (a2 != (char **)argv) free(a2);
        if (rcmd) free(rcmd);
    }
    shim_reclaim_after_failed_exec(released);
    return rc;
}
static int t_execve(const char *path, char *const argv[], char *const envp[]) {
    bool released = shim_release_for_exec();
    int rc;
    if (!READY()) {
        rc = execve(path, argv, envp);
    } else {
        CNT(cnt_execve);
        char *rcmd = NULL;
        char **a2 = is_no_child_preload_target(path, envp) ? (char **)argv : maybe_rewrite_shell_argv(path, argv, &rcmd);
        child_env_t ce = augment_child_env(path, envp);
        rc = execve(path, a2, ce.envp);
        free_child_env(&ce, envp);
        if (a2 != (char **)argv) free(a2);
        if (rcmd) free(rcmd);
    }
    shim_reclaim_after_failed_exec(released);
    return rc;
}
static int t_execv(const char *path, char *const argv[]) {
    return t_execve(path, argv, *_NSGetEnviron());
}
DYLD_INTERPOSE(t_posix_spawn, posix_spawn)
DYLD_INTERPOSE(t_posix_spawnp, posix_spawnp)
DYLD_INTERPOSE(t_execve, execve)
DYLD_INTERPOSE(t_execv, execv)

// Sysctl / sysconf / loadavg / Mach host statistics
static void write_sysctl_int(void *oldp, size_t *oldlenp, uint64_t val, size_t def_sz) {
    if (!oldlenp) return;
    if (!oldp) { *oldlenp = def_sz; return; }
    if (*oldlenp >= 8) { uint64_t v64 = val; memcpy(oldp, &v64, 8); *oldlenp = 8; }
    else if (*oldlenp >= 4) { uint32_t v32 = (uint32_t)val; memcpy(oldp, &v32, 4); *oldlenp = 4; }
}

static void write_sysctl_str(void *oldp, size_t *oldlenp, const char *str) {
    size_t need = strlen(str) + 1;
    if (oldp && oldlenp && *oldlenp > 0) {
        size_t cp = *oldlenp < need ? *oldlenp : need;
        memcpy(oldp, str, cp);
        ((char *)oldp)[cp - 1] = 0;
    }
    if (oldlenp) *oldlenp = need;
}

static int fix_sysctl_mib(const int *mib, u_int n, void *oldp, size_t *oldlenp) {
    if (n == 2 && mib[0] == CTL_KERN && mib[1] == KERN_HOSTNAME) {
        CNT(cnt_uname);
        write_sysctl_str(oldp, oldlenp, HOSTNAME);
        return 1;
    }
    if (n == 2 && mib[0] == CTL_KERN && mib[1] == KERN_BOOTTIME) {
        CNT(cnt_uname);
        if (oldp && oldlenp && *oldlenp >= sizeof(struct timeval)) {
            struct timeval *tv = (struct timeval *)oldp;
            uint64_t b = __atomic_load_n(&g_shm->epoch_ns, __ATOMIC_SEQ_CST);
            tv->tv_sec = (time_t)(b / 1000000000ULL);
            tv->tv_usec = 0;
        }
        if (oldlenp) *oldlenp = sizeof(struct timeval);
        return 1;
    }
    if (n == 2 && mib[0] == CTL_HW && mib[1] == HW_MEMSIZE) {
        CNT(cnt_uname);
        write_sysctl_int(oldp, oldlenp, 8ULL << 30, 8);
        return 1;
    }
    if (n == 2 && mib[0] == CTL_HW && (mib[1] == HW_NCPU || mib[1] == HW_AVAILCPU) && g_ncpu > 0) {
        CNT(cnt_uname);
        write_sysctl_int(oldp, oldlenp, (uint64_t)g_ncpu, 4);
        return 1;
    }
    if (n == 2 && mib[0] == CTL_VM && mib[1] == VM_LOADAVG) {
        CNT(cnt_uname);
        if (oldp && oldlenp && *oldlenp >= sizeof(struct loadavg)) {
            struct loadavg la;
            memset(&la, 0, sizeof la);
            la.fscale = FSCALE;
            memcpy(oldp, &la, sizeof la);
        }
        if (oldlenp) *oldlenp = sizeof(struct loadavg);
        return 1;
    }
    return 0;
}

static int t_sysctl(int *mib, u_int n, void *oldp, size_t *oldlenp, void *newp, size_t newlen) {
    if (!READY() || g_off_ident) return sysctl(mib, n, oldp, oldlenp, newp, newlen);
    if (!newp && mib && fix_sysctl_mib(mib, n, oldp, oldlenp)) return 0;
    // Translate virtual self-PID in KERN_PROCARGS2 or KERN_PROC_PID
    int local_mib[8];
    if (g_hook_pid && mib && n >= 3 && n <= 8 && mib[0] == CTL_KERN) {
        memcpy(local_mib, mib, n * sizeof(int));
        if (local_mib[1] == KERN_PROCARGS2 && local_mib[2] == (int)current_vpid()) {
            local_mib[2] = (int)getpid();
            mib = local_mib;
        } else if (n >= 4 && local_mib[1] == KERN_PROC && local_mib[2] == KERN_PROC_PID && local_mib[3] == (int)current_vpid()) {
            local_mib[3] = (int)getpid();
            mib = local_mib;
        }
    }
    return sysctl(mib, n, oldp, oldlenp, newp, newlen);
}

static bool is_ncpu_sysctl_name(const char *name) {
    return !strcmp(name, "hw.ncpu") || !strcmp(name, "hw.availcpu") || !strcmp(name, "hw.activecpu") ||
           !strcmp(name, "hw.logicalcpu") || !strcmp(name, "hw.logicalcpu_max") ||
           !strcmp(name, "hw.physicalcpu") || !strcmp(name, "hw.physicalcpu_max") || !strcmp(name, "hw.packages");
}

static int t_sysctlbyname(const char *name, void *oldp, size_t *oldlenp, void *newp, size_t newlen) {
    if (!READY() || g_off_ident) return sysctlbyname(name, oldp, oldlenp, newp, newlen);
    if (!newp && name) {
        if (!strcmp(name, "kern.hostname")) { int m[2] = {CTL_KERN, KERN_HOSTNAME}; fix_sysctl_mib(m, 2, oldp, oldlenp); return 0; }
        if (!strcmp(name, "kern.boottime")) { int m[2] = {CTL_KERN, KERN_BOOTTIME}; fix_sysctl_mib(m, 2, oldp, oldlenp); return 0; }
        if (!strcmp(name, "hw.memsize")) { int m[2] = {CTL_HW, HW_MEMSIZE}; fix_sysctl_mib(m, 2, oldp, oldlenp); return 0; }
        if (!strcmp(name, "vm.loadavg")) { int m[2] = {CTL_VM, VM_LOADAVG}; fix_sysctl_mib(m, 2, oldp, oldlenp); return 0; }
        if (!strcmp(name, "machdep.cpu.brand_string")) { CNT(cnt_uname); write_sysctl_str(oldp, oldlenp, CPU_BRAND); return 0; }
        if (g_ncpu > 0 && is_ncpu_sysctl_name(name)) {
            CNT(cnt_uname);
            write_sysctl_int(oldp, oldlenp, (uint64_t)g_ncpu, 4);
            return 0;
        }
    }
    return sysctlbyname(name, oldp, oldlenp, newp, newlen);
}
DYLD_INTERPOSE(t_sysctl, sysctl)
DYLD_INTERPOSE(t_sysctlbyname, sysctlbyname)

static long t_sysconf(int name) {
    if (!READY()) return sysconf(name);
    if (g_ncpu > 0 && (name == _SC_NPROCESSORS_ONLN || name == _SC_NPROCESSORS_CONF)) {
        CNT(cnt_uname);
        return g_ncpu;
    }
    return sysconf(name);
}
DYLD_INTERPOSE(t_sysconf, sysconf)

static int t_getloadavg(double loadavg[], int nelem) {
    CNT(cnt_uname);
    if (nelem <= 0 || !loadavg) return 0;
    if (nelem > 3) nelem = 3;
    for (int i = 0; i < nelem; i++) loadavg[i] = 0.0;
    return nelem;
}
DYLD_INTERPOSE(t_getloadavg, getloadavg)

static kern_return_t t_host_statistics64(host_t h, host_flavor_t f, host_info64_t info, mach_msg_type_number_t *cnt) {
    if (!READY()) return host_statistics64(h, f, info, cnt);
    kern_return_t r = host_statistics64(h, f, info, cnt);
    if (r == KERN_SUCCESS && f == HOST_VM_INFO64 && info) {
        vm_statistics64_t v = (vm_statistics64_t)info;
        vm_size_t ps = vm_page_size ? vm_page_size : 16384;
        v->free_count = (natural_t)((4ULL << 30) / ps);
        v->inactive_count = 0;
        v->speculative_count = 0;
    }
    return r;
}
static kern_return_t t_host_statistics(host_t h, host_flavor_t f, host_info_t info, mach_msg_type_number_t *cnt) {
    if (!READY()) return host_statistics(h, f, info, cnt);
    kern_return_t r = host_statistics(h, f, info, cnt);
    if (r == KERN_SUCCESS && f == HOST_VM_INFO && info) {
        vm_statistics_t v = (vm_statistics_t)info;
        vm_size_t ps = vm_page_size ? vm_page_size : 16384;
        v->free_count = (natural_t)((4ULL << 30) / ps);
        v->inactive_count = 0;
        v->speculative_count = 0;
    }
    return r;
}
static kern_return_t t_host_processor_info(host_t h, processor_flavor_t f, natural_t *n,
                                           processor_info_array_t *a, mach_msg_type_number_t *cnt) {
    if (!READY()) return host_processor_info(h, f, n, a, cnt);
    kern_return_t r = host_processor_info(h, f, n, a, cnt);
    if (r == KERN_SUCCESS && f == PROCESSOR_CPU_LOAD_INFO && a && *a && n && cnt) {
        memset(*a, 0, (size_t)*cnt * sizeof(integer_t));
        if (g_ncpu > 0 && *n > (natural_t)g_ncpu) {
            *n = (natural_t)g_ncpu;
            *cnt = (mach_msg_type_number_t)(g_ncpu * CPU_STATE_MAX);
        }
    }
    return r;
}
static kern_return_t t_host_info(host_t h, host_flavor_t f, host_info_t info, mach_msg_type_number_t *cnt) {
    if (!READY()) return host_info(h, f, info, cnt);
    kern_return_t r = host_info(h, f, info, cnt);
    if (r == KERN_SUCCESS && f == HOST_BASIC_INFO && info) {
        host_basic_info_t bi = (host_basic_info_t)info;
        if (g_ncpu > 0) {
            bi->max_cpus = g_ncpu;
            bi->avail_cpus = g_ncpu;
            bi->logical_cpu = g_ncpu;
            bi->logical_cpu_max = g_ncpu;
            bi->physical_cpu = g_ncpu;
            bi->physical_cpu_max = g_ncpu;
        }
        bi->max_mem = 8ULL << 30;
    }
    return r;
}
DYLD_INTERPOSE(t_host_statistics64, host_statistics64)
DYLD_INTERPOSE(t_host_statistics, host_statistics)
DYLD_INTERPOSE(t_host_processor_info, host_processor_info)
DYLD_INTERPOSE(t_host_info, host_info)

// ---- Filesystem Metadata: Write-Tracking + Path-Hashed ino + Sorted readdir ----
static struct timespec ns_to_ts(uint64_t ns) {
    struct timespec ts = {(time_t)(ns / 1000000000ULL), (long)(ns % 1000000000ULL)};
    return ts;
}

static void fix_stat(int dirfd, const char *path, int fd, bool follow_leaf, struct stat *st) {
    INIT();
    CNT(cnt_stat);
    char canon[PATH_MAX];
    bool resolved = resolve_canonical_path(dirfd, path, fd, follow_leaf, canon, sizeof canon);
    uint64_t base_pino = g_fixed_ino ? 424242ULL
        : (resolved ? fnv1a_path_ino(canon) : ((path && path[0]) ? fnv1a_path_ino(path) : 0));
    uint64_t def_ts = untouched_file_ns();
    uint64_t vat = def_ts, vmt = def_ts, vct = def_ts, vbt = def_ts, vino = 424242ULL;

    pthread_mutex_lock(&g_inode_mu);
    inode_track_t *e = lookup_inode_locked((uint64_t)st->st_dev, (uint64_t)st->st_ino, (mode_t)(st->st_mode & S_IFMT));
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
    pthread_mutex_unlock(&g_inode_mu);

    st->st_atimespec = ns_to_ts(vat);
    st->st_mtimespec = ns_to_ts(vmt);
    st->st_ctimespec = ns_to_ts(vct);
    st->st_birthtimespec = ns_to_ts(vbt);
    if (g_stat_ino) {
        st->st_ino = (ino_t)vino;
    }
    if (S_ISDIR(st->st_mode) && resolved &&
        !is_under_dir(canon, g_data_dir, g_data_dir_len) &&
        !is_under_dir(canon, g_shared_dir, g_shared_dir_len)) {
        st->st_nlink = 2;
        st->st_size = 4096;
        st->st_blocks = 8;
    }
    if (g_hook_user) {
        if (st->st_uid == g_real_uid) st->st_uid = 1000;
        if (st->st_gid == g_real_gid) st->st_gid = 1000;
    }
}

static int t_stat(const char *p, struct stat *st) { int r = stat(p, st); if (READY() && !g_off_stat && !r && st) { fix_stat(AT_FDCWD, p, -1, true, st); } return r; }
static int t_lstat(const char *p, struct stat *st) { int r = lstat(p, st); if (READY() && !g_off_stat && !r && st) { fix_stat(AT_FDCWD, p, -1, false, st); } return r; }
static int t_fstat(int fd, struct stat *st) { int r = fstat(fd, st); if (READY() && !g_off_stat && !r && st) { fix_stat(AT_FDCWD, NULL, fd, true, st); } return r; }
static int t_fstatat(int d, const char *p, struct stat *st, int fl) {
    int r = fstatat(d, p, st, fl);
    if (READY() && !g_off_stat && !r && st) {
        bool follow = (fl & AT_SYMLINK_NOFOLLOW) == 0;
        if (!follow && p && p[0]) {
            size_t pl = strlen(p);
            if (p[pl - 1] == '/') follow = true;
        }
        fix_stat(d, p, -1, follow, st);
    }
    return r;
}
DYLD_INTERPOSE(t_stat, stat)
DYLD_INTERPOSE(t_lstat, lstat)
DYLD_INTERPOSE(t_fstat, fstat)
DYLD_INTERPOSE(t_fstatat, fstatat)

static void apply_det_statfs(struct statfs *s) {
    if (!s) return;
    memset(s, 0, sizeof(*s));
    s->f_bsize  = 4096;
    s->f_iosize = 4096;
    s->f_blocks = 16777216;   /* 64 GiB */
    s->f_bfree  = 8388608;    /* 32 GiB */
    s->f_bavail = 8388608;    /* 32 GiB */
    s->f_files  = 4194304;
    s->f_ffree  = 2097152;
    s->f_type   = 0xEF53;
    s->f_flags  = 0x1000;
    strlcpy(s->f_fstypename, "apfs", sizeof s->f_fstypename);
    strlcpy(s->f_mntonname, "/", sizeof s->f_mntonname);
    strlcpy(s->f_mntfromname, "/dev/disk0", sizeof s->f_mntfromname);
}
static int t_statfs(const char *p, struct statfs *buf) {
    int r = statfs(p, buf);
    if (READY() && !g_off_stat && r == 0 && buf) apply_det_statfs(buf);
    return r;
}
static int t_fstatfs(int fd, struct statfs *buf) {
    int r = fstatfs(fd, buf);
    if (READY() && !g_off_stat && r == 0 && buf) apply_det_statfs(buf);
    return r;
}
DYLD_INTERPOSE(t_statfs, statfs)
DYLD_INTERPOSE(t_fstatfs, fstatfs)

static const char ALNUM[] = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
static uint64_t next_mktemp_idx(void) {
    pthread_mutex_lock(&g_inode_mu);
    sync_trial_gen_locked();
    uint64_t idx = __atomic_fetch_add(&g_mktemp_counter, 1, __ATOMIC_RELAXED);
    pthread_mutex_unlock(&g_inode_mu);
    return idx;
}
static int fill_template(char *tmpl, int suffixlen, uint64_t idx, int attempt) {
    size_t len = strlen(tmpl);
    if ((size_t)suffixlen + 6 > len) { errno = EINVAL; return -1; }
    char *x = tmpl + len - suffixlen;
    int nx = 0;
    while (nx < 6 && x - nx > tmpl && x[-nx - 1] == 'X') nx++;
    if (nx < 6) { errno = EINVAL; return -1; }
    uint64_t seed = __atomic_load_n(&g_shm->seed, __ATOMIC_RELAXED) ^ 0x4d4b54454d505f31ULL;
    uint64_t r = splitmix64(seed, (idx << 8) | (uint64_t)(attempt & 0xff));
    for (int i = 0; i < nx; i++) {
        x[-nx + i] = ALNUM[r % 62];
        r /= 62;
        if (!r) r = splitmix64(seed ^ 0x9e3779b97f4a7c15ULL, (idx << 8) | (uint64_t)((attempt + i + 1) & 0xff));
    }
    return 0;
}
static char *t_mkdtemp(char *t) {
    if (!READY() || g_off_rand) return mkdtemp(t);
    if (!t) { errno = EINVAL; return NULL; }
    size_t len = strlen(t);
    if (len < 6) { errno = EINVAL; return NULL; }
    uint64_t idx = next_mktemp_idx();
    for (int a = 0; a < 64; a++) {
        if (a > 0) memcpy(t + len - 6, "XXXXXX", 6);
        if (fill_template(t, 0, idx, a)) return NULL;
        if (mkdir(t, 0700) == 0) { CNT(cnt_mkdtemp); return t; }
        if (errno != EEXIST) return NULL;
    }
    errno = EEXIST; return NULL;
}
static int mkstemp_common(char *t, int suffixlen, int flags) {
    if (!READY() || g_off_rand) {
        if (suffixlen == 0 && flags == 0) return mkstemp(t);
        if (flags == 0) return mkstemps(t, suffixlen);
        if (suffixlen == 0) return mkostemp(t, flags);
        return mkostemps(t, suffixlen, flags);
    }
    if (!t || suffixlen < 0) { errno = EINVAL; return -1; }
    size_t len = strlen(t);
    if ((size_t)suffixlen + 6 > len) { errno = EINVAL; return -1; }
    uint64_t idx = next_mktemp_idx();
    for (int a = 0; a < 64; a++) {
        if (a > 0) memcpy(t + len - (size_t)suffixlen - 6, "XXXXXX", 6);
        if (fill_template(t, suffixlen, idx, a)) return -1;
        int fd = open(t, O_RDWR | O_CREAT | O_EXCL | flags, 0600);
        if (fd >= 0) { CNT(cnt_mkdtemp); on_open_fd(fd, t, O_RDWR | O_CREAT, false); return fd; }
        if (errno != EEXIST) return -1;
    }
    errno = EEXIST; return -1;
}
static int t_mkstemp(char *t) { return mkstemp_common(t, 0, 0); }
static int t_mkstemps(char *t, int s) { return mkstemp_common(t, s, 0); }
static int t_mkostemp(char *t, int f) { return mkstemp_common(t, 0, f); }
static int t_mkostemps(char *t, int s, int f) { return mkstemp_common(t, s, f); }
DYLD_INTERPOSE(t_mkdtemp, mkdtemp)
DYLD_INTERPOSE(t_mkstemp, mkstemp)
DYLD_INTERPOSE(t_mkstemps, mkstemps)
DYLD_INTERPOSE(t_mkostemp, mkostemp)
DYLD_INTERPOSE(t_mkostemps, mkostemps)

// Sorted readdir
typedef struct sorted_dir { DIR *d; struct dirent *ents; size_t n, pos; struct sorted_dir *next; } sorted_dir;
static sorted_dir *g_dirs;
static pthread_mutex_t g_dirs_mu = PTHREAD_MUTEX_INITIALIZER;
static int cmp_dirent(const void *a, const void *b) {
    return strcmp(((const struct dirent *)a)->d_name, ((const struct dirent *)b)->d_name);
}
static DIR *wrap_dir(DIR *d) {
    if (!READY() || !d || !g_sort_dirs) return d;
    sorted_dir *s = (sorted_dir *)calloc(1, sizeof *s);
    size_t cap = 32;
    s->ents = (struct dirent *)malloc(cap * sizeof(struct dirent));
    struct dirent *e;
    while ((e = readdir(d))) {
        if (s->n == cap) { cap *= 2; s->ents = (struct dirent *)realloc(s->ents, cap * sizeof(struct dirent)); }
        s->ents[s->n++] = *e;
    }
    qsort(s->ents, s->n, sizeof(struct dirent), cmp_dirent);
    s->d = d;
    pthread_mutex_lock(&g_dirs_mu); s->next = g_dirs; g_dirs = s; pthread_mutex_unlock(&g_dirs_mu);
    CNT(cnt_readdir_sorted);
    return d;
}
static sorted_dir *find_dir(DIR *d) {
    sorted_dir *s;
    pthread_mutex_lock(&g_dirs_mu);
    for (s = g_dirs; s && s->d != d; s = s->next) {}
    pthread_mutex_unlock(&g_dirs_mu);
    return s;
}
static DIR *t_opendir(const char *p) { return wrap_dir(opendir(p)); }
static DIR *t_fdopendir(int fd) { return wrap_dir(fdopendir(fd)); }
static struct dirent *t_readdir(DIR *d) {
    if (!READY()) return readdir(d);
    sorted_dir *s = find_dir(d);
    if (!s) return readdir(d);
    return s->pos < s->n ? &s->ents[s->pos++] : NULL;
}
static void t_rewinddir(DIR *d) { sorted_dir *s = find_dir(d); if (s) s->pos = 0; else rewinddir(d); }
static int t_closedir(DIR *d) {
    if (!READY()) return closedir(d);
    pthread_mutex_lock(&g_dirs_mu);
    for (sorted_dir **pp = &g_dirs; *pp; pp = &(*pp)->next) {
        if ((*pp)->d == d) { sorted_dir *s = *pp; *pp = s->next; free(s->ents); free(s); break; }
    }
    pthread_mutex_unlock(&g_dirs_mu);
    return closedir(d);
}
DYLD_INTERPOSE(t_opendir, opendir)
DYLD_INTERPOSE(t_fdopendir, fdopendir)
DYLD_INTERPOSE(t_readdir, readdir)
#pragma clang diagnostic push
#pragma clang diagnostic ignored "-Wdeprecated-declarations"
static int t_readdir_r(DIR *d, struct dirent *entry, struct dirent **result) {
    if (!READY()) return readdir_r(d, entry, result);
    sorted_dir *s = find_dir(d);
    if (!s) return readdir_r(d, entry, result);
    if (s->pos < s->n) {
        *entry = s->ents[s->pos++];
        *result = entry;
    } else {
        *result = NULL;
    }
    return 0;
}
DYLD_INTERPOSE(t_readdir_r, readdir_r)
#pragma clang diagnostic pop
DYLD_INTERPOSE(t_rewinddir, rewinddir)
DYLD_INTERPOSE(t_closedir, closedir)

typedef struct { const uint8_t *ptr; size_t len; const char *name; } raw_dent_slice_t;
static int cmp_dent_slice(const void *a, const void *b) {
    const char *na = ((const raw_dent_slice_t *)a)->name;
    const char *nb = ((const raw_dent_slice_t *)b)->name;
    bool a_dot = (!strcmp(na, ".") || !strcmp(na, ".."));
    bool b_dot = (!strcmp(nb, ".") || !strcmp(nb, ".."));
    if (a_dot != b_dot) return a_dot ? -1 : 1;
    return strcmp(na, nb);
}

static ssize_t t_getdirentries64(int fd, void *buf, size_t bufsize, off_t *basep) {
    ssize_t nbytes = __getdirentries64(fd, buf, bufsize, basep);
    if (!READY() || !g_sort_dirs || nbytes <= 0 || !buf) return nbytes;

    size_t cap = 64, n = 0, pos = 0;
    raw_dent_slice_t *slices = (raw_dent_slice_t *)malloc(cap * sizeof(raw_dent_slice_t));
    if (!slices) return nbytes;

    const uint8_t *raw = (const uint8_t *)buf;
    bool valid = true;
    while (pos < (size_t)nbytes) {
        const struct dirent *d = (const struct dirent *)(raw + pos);
        if (d->d_reclen < 20 || pos + d->d_reclen > (size_t)nbytes) { valid = false; break; }
        if (n == cap) { cap *= 2; slices = (raw_dent_slice_t *)realloc(slices, cap * sizeof(raw_dent_slice_t)); }
        slices[n].ptr = raw + pos;
        slices[n].len = d->d_reclen;
        slices[n].name = d->d_name;
        n++;
        pos += d->d_reclen;
    }
    if (valid && n > 1) {
        qsort(slices, n, sizeof(raw_dent_slice_t), cmp_dent_slice);
        uint8_t *tmp = (uint8_t *)malloc((size_t)nbytes);
        if (tmp) {
            size_t out = 0;
            for (size_t i = 0; i < n; i++) {
                memcpy(tmp + out, slices[i].ptr, slices[i].len);
                out += slices[i].len;
            }
            memcpy(buf, tmp, out);
            free(tmp);
            CNT(cnt_readdir_sorted);
        }
    }
    free(slices);
    return nbytes;
}
DYLD_INTERPOSE(t_getdirentries64, __getdirentries64)

static int t_getattrlistbulk(int dirfd, void *alist_vp, void *attributeBuffer, size_t bufferSize, uint64_t options) {
    int count = getattrlistbulk(dirfd, alist_vp, attributeBuffer, bufferSize, options);
    if (!READY() || !g_sort_dirs || count <= 1 || !alist_vp || !attributeBuffer) return count;

    const struct attrlist *al = (const struct attrlist *)alist_vp;
    if (!(al->commonattr & ATTR_CMN_RETURNED_ATTRS) || !(al->commonattr & ATTR_CMN_NAME)) return count;

    raw_dent_slice_t *slices = (raw_dent_slice_t *)malloc((size_t)count * sizeof(raw_dent_slice_t));
    if (!slices) return count;

    const uint8_t *raw = (const uint8_t *)attributeBuffer;
    size_t pos = 0;
    bool valid = true;
    for (int i = 0; i < count; i++) {
        if (pos + 24 > bufferSize) { valid = false; break; }
        uint32_t rec_len = 0;
        memcpy(&rec_len, raw + pos, 4);
        if (rec_len < 24 || pos + rec_len > bufferSize) { valid = false; break; }
        attribute_set_t ret_attrs;
        memcpy(&ret_attrs, raw + pos + 4, sizeof ret_attrs);
        if (!(ret_attrs.commonattr & ATTR_CMN_NAME)) { valid = false; break; }
        size_t nref_off = 4 + sizeof(attribute_set_t) + ((ret_attrs.commonattr & ATTR_CMN_ERROR) ? 4 : 0);
        if (nref_off + sizeof(attrreference_t) > rec_len) { valid = false; break; }
        attrreference_t nref;
        memcpy(&nref, raw + pos + nref_off, sizeof nref);
        if (nref.attr_dataoffset < 0 || nref_off + (size_t)nref.attr_dataoffset >= rec_len) { valid = false; break; }
        const char *name = (const char *)(raw + pos + nref_off) + nref.attr_dataoffset;
        slices[i].ptr = raw + pos;
        slices[i].len = rec_len;
        slices[i].name = name;
        pos += rec_len;
    }
    if (valid) {
        qsort(slices, (size_t)count, sizeof(raw_dent_slice_t), cmp_dent_slice);
        uint8_t *tmp = (uint8_t *)malloc(pos);
        if (tmp) {
            size_t out = 0;
            for (int i = 0; i < count; i++) {
                memcpy(tmp + out, slices[i].ptr, slices[i].len);
                out += slices[i].len;
            }
            memcpy(attributeBuffer, tmp, out);
            free(tmp);
            CNT(cnt_readdir_sorted);
        }
    }
    free(slices);
    return count;
}
DYLD_INTERPOSE(t_getattrlistbulk, getattrlistbulk)

// ---- Portable libm (musl fdlibm, -ffp-contract=off, FMA disabled) ----
#define MATH1(f) extern double tear_m_##f(double); \
    static double t_##f(double x) { CNT(cnt_math); return tear_m_##f(x); } DYLD_INTERPOSE(t_##f, f)
#define MATH2(f) extern double tear_m_##f(double, double); \
    static double t_##f(double x, double y) { CNT(cnt_math); return tear_m_##f(x, y); } DYLD_INTERPOSE(t_##f, f)
MATH1(sin) MATH1(cos) MATH1(tan) MATH1(asin) MATH1(acos) MATH1(atan) MATH2(atan2)
MATH1(exp) MATH1(exp2) MATH1(log) MATH1(log2) MATH1(log10) MATH2(pow)
MATH1(sinh) MATH1(cosh) MATH1(tanh) MATH1(asinh) MATH1(acosh) MATH1(atanh)
MATH1(expm1) MATH1(log1p) MATH1(cbrt) MATH2(hypot)
static struct __double2 t_sincos_stret(double x) {
    CNT(cnt_math);
    struct __double2 r = {tear_m_sin(x), tear_m_cos(x)};
    return r;
}
DYLD_INTERPOSE(t_sincos_stret, __sincos_stret)

// ---- Virtual Event-Loop Timers & Sleeps (TEAR_VIRTUAL_TIMERS=auto | external) ----
static int t_nanosleep(const struct timespec *req, struct timespec *rem) {
    if (!READY() || g_vtimer_mode == 0) return nanosleep(req, rem);
    if (g_vtimer_mode == 1 && req) {
        uint64_t ns = (uint64_t)req->tv_sec * 1000000000ULL + (uint64_t)req->tv_nsec;
        tear_det_advance_ns(ns);
        CNT(cnt_vsleep);
        if (rem) { rem->tv_sec = 0; rem->tv_nsec = 0; }
        return 0;
    }
    if (g_vtimer_mode == 2 && req) {
        uint64_t dur = (uint64_t)req->tv_sec * 1000000000ULL + (uint64_t)req->tv_nsec;
        if (dur < 10000000ULL) return nanosleep(req, rem); // allow <10ms internal runtime backoff
        uint64_t target = v_mono() + dur;
        struct timespec slice = {0, 2000000};
        while (v_mono() < target) nanosleep(&slice, NULL);
        CNT(cnt_vsleep);
        if (rem) { rem->tv_sec = 0; rem->tv_nsec = 0; }
        return 0;
    }
    return nanosleep(req, rem);
}
static int t_usleep(useconds_t usec) {
    INIT();
    if (g_vtimer_mode >= 1) {
        struct timespec req = {(time_t)(usec / 1000000u), (long)((usec % 1000000u) * 1000L)};
        return t_nanosleep(&req, NULL);
    }
    return usleep(usec);
}
static unsigned int t_sleep(unsigned int sec) {
    INIT();
    if (g_vtimer_mode >= 1) {
        struct timespec req = {(time_t)sec, 0};
        t_nanosleep(&req, NULL);
        return 0;
    }
    return sleep(sec);
}
static kern_return_t t_mach_wait_until(uint64_t deadline_ticks) {
    if (!READY() || g_off_clock) return mach_wait_until(deadline_ticks);
    uint64_t raw_dl = real_mach_to_ns(deadline_ticks);
    uint64_t deadline = raw_dl > TEAR_MACH_NONZERO_OFFSET_NS ? (raw_dl - TEAR_MACH_NONZERO_OFFSET_NS) : 0ULL;
    if (g_vtimer_mode == 1) {
        uint64_t now = v_mono();
        if (deadline > now) tear_det_advance_ns(deadline - now);
        CNT(cnt_vsleep);
        return KERN_SUCCESS;
    }
    if (g_vtimer_mode == 2) {
        struct timespec slice = {0, 2000000};
        while (v_mono() < deadline) nanosleep(&slice, NULL);
        CNT(cnt_vsleep);
        return KERN_SUCCESS;
    }
    return mach_wait_until(deadline_ticks);
}
static int t_pthread_mutex_lock(pthread_mutex_t *mutex) {
    int rc = pthread_mutex_lock(mutex);
    if (rc == 0 && READY() && pthread_main_np() != 0) {
        tls_cond_mutex = mutex;
        tls_cond_rt_clk_pending = 0;
    }
    return rc;
}
DYLD_INTERPOSE(t_pthread_mutex_lock, pthread_mutex_lock)

static int t_pthread_mutex_trylock(pthread_mutex_t *mutex) {
    int rc = pthread_mutex_trylock(mutex);
    if (rc == 0 && READY() && pthread_main_np() != 0) {
        tls_cond_mutex = mutex;
        tls_cond_rt_clk_pending = 0;
    }
    return rc;
}
DYLD_INTERPOSE(t_pthread_mutex_trylock, pthread_mutex_trylock)

static int t_pthread_mutex_unlock(pthread_mutex_t *mutex) {
    if (READY() && pthread_main_np() != 0 && tls_cond_mutex == mutex) {
        tls_cond_mutex = NULL;
        tls_cond_rt_clk_pending = 0;
    }
    return pthread_mutex_unlock(mutex);
}
DYLD_INTERPOSE(t_pthread_mutex_unlock, pthread_mutex_unlock)

static int t_pthread_cond_wait(pthread_cond_t *cond, pthread_mutex_t *mutex) {
    if (READY() && !g_off_clock) {
        reconcile_cond_rt_clk(mutex);
    }
    return pthread_cond_wait(cond, mutex);
}
DYLD_INTERPOSE(t_pthread_cond_wait, pthread_cond_wait)

static int t_pthread_cond_timedwait(pthread_cond_t *cond, pthread_mutex_t *mutex, const struct timespec *abstime) {
    if (!READY() || !abstime || g_off_clock ||
        abstime->tv_sec < 0 || abstime->tv_nsec < 0 || abstime->tv_nsec >= 1000000000L) {
        return pthread_cond_timedwait(cond, mutex, abstime);
    }
    reconcile_cond_rt_clk(mutex);
    __uint128_t abs_ns = (__uint128_t)(uint64_t)abstime->tv_sec * 1000000000ULL + (uint64_t)abstime->tv_nsec;
    uint64_t vr = v_real();
    uint64_t ep = __atomic_load_n(&g_shm->epoch_ns, __ATOMIC_RELAXED);
    uint64_t min_virt = ep > 10000000000ULL ? (ep - 10000000000ULL) : 0ULL;
    // Translate virtual CLOCK_REALTIME abstime to real CLOCK_REALTIME so runtime threads
    // (e.g. JSC ParkingLot / JSCWarmUp / GC) sleep instead of spinning with ETIMEDOUT on a frozen clock.
    if (abs_ns >= (__uint128_t)min_virt && abs_ns <= (__uint128_t)vr + 315360000000000000ULL) {
        uint64_t delta_ns = abs_ns > (__uint128_t)vr ? (uint64_t)(abs_ns - (__uint128_t)vr) : 0ULL;
        struct timespec real_now;
        if (clock_gettime(CLOCK_REALTIME, &real_now) == 0) {
            __uint128_t real_ns = (__uint128_t)(uint64_t)real_now.tv_sec * 1000000000ULL +
                                  (uint64_t)real_now.tv_nsec + delta_ns;
            struct timespec real_abs = {
                (time_t)(real_ns / 1000000000ULL),
                (long)(real_ns % 1000000000ULL),
            };
            return pthread_cond_timedwait(cond, mutex, &real_abs);
        }
    }
    return pthread_cond_timedwait(cond, mutex, abstime);
}
DYLD_INTERPOSE(t_pthread_cond_timedwait, pthread_cond_timedwait)
DYLD_INTERPOSE(t_nanosleep, nanosleep)
DYLD_INTERPOSE(t_usleep, usleep)
DYLD_INTERPOSE(t_sleep, sleep)
DYLD_INTERPOSE(t_mach_wait_until, mach_wait_until)

static uint64_t translate_mk_expire(uint64_t v_expire_ticks) {
    if (!READY() || g_mach_real || g_off_clock || pthread_main_np() == 0) return v_expire_ticks;
    uint64_t raw_exp = real_mach_to_ns(v_expire_ticks);
    uint64_t v_expire = raw_exp > TEAR_MACH_NONZERO_OFFSET_NS ? (raw_exp - TEAR_MACH_NONZERO_OFFSET_NS) : 0ULL;
    uint64_t vnow = v_mono();
    uint64_t wait_ns = v_expire > vnow ? (v_expire - vnow) : 0;
    uint64_t real_wait_ns = 0;
    if (g_vtimer_mode == 1) {
        if (wait_ns > 0 && wait_ns <= 10000000000ULL) {
            tear_det_advance_ns(wait_ns);
            CNT(cnt_vtimer);
            real_wait_ns = 0;
        } else {
            real_wait_ns = wait_ns > 0 ? 60000000000ULL : 0;
        }
    } else if (g_vtimer_mode == 2) {
        real_wait_ns = wait_ns > 0 ? 2000000ULL : 0;
    } else {
        real_wait_ns = wait_ns > 0 ? 60000000000ULL : 0;
    }
    return mach_absolute_time() + ns_to_real_mach(real_wait_ns);
}

static kern_return_t t_mk_timer_arm(mach_port_name_t name, uint64_t expire_time) {
    return mk_timer_arm(name, translate_mk_expire(expire_time));
}
static kern_return_t t_mk_timer_arm_leeway(mach_port_name_t name, uint64_t flags, uint64_t expire_time, uint64_t leeway) {
    return mk_timer_arm_leeway(name, flags, translate_mk_expire(expire_time), leeway);
}
DYLD_INTERPOSE(t_mk_timer_arm, mk_timer_arm)
DYLD_INTERPOSE(t_mk_timer_arm_leeway, mk_timer_arm_leeway)

// ---- GCD dispatch_after & Swift Concurrency Task.sleep Virtual Timer Wheel ----
typedef __attribute__((swiftcall)) void (*swift_enqueue_global_fn)(void *job);
typedef __attribute__((swiftcall)) void (*swift_enqueue_delay_orig_fn)(unsigned long long delay, void *job);
typedef __attribute__((swiftcall)) void (*swift_enqueue_delay_hook_fn)(unsigned long long delay, void *job, swift_enqueue_delay_orig_fn orig);
typedef __attribute__((swiftcall)) void (*swift_enqueue_deadline_orig_fn)(long long sec, long long nsec, long long tsec, long long tnsec, int clock, void *job);
typedef __attribute__((swiftcall)) void (*swift_enqueue_deadline_hook_fn)(long long sec, long long nsec, long long tsec, long long tnsec, int clock, void *job, swift_enqueue_deadline_orig_fn orig);

static swift_enqueue_global_fn g_swift_enqueue_global = NULL;

typedef enum { ASYNC_VT_BLOCK = 1, ASYNC_VT_FUNC = 2, ASYNC_VT_SWIFT_JOB = 3 } async_vt_kind_t;
typedef struct {
    bool active;
    async_vt_kind_t kind;
    uint64_t deadline_ns;
    uint64_t seq;
    void *queue;
    void *block_or_job;
    void *ctx;
    void (*work)(void *);
} async_vtimer_t;

#define MAX_ASYNC_VTIMERS 256
static async_vtimer_t g_async_vt[MAX_ASYNC_VTIMERS];
static uint64_t g_async_vt_seq = 0;
static bool g_async_vt_thread_started = false;
static pthread_mutex_t g_async_vt_mu = PTHREAD_MUTEX_INITIALIZER;

static void *async_vtimer_worker(void *unused) {
    (void)unused;
    struct timespec settle = {0, 3000000}; // 3ms settle so concurrent Task.sleep / asyncAfter calls register first
    for (;;) {
        nanosleep(&settle, NULL);
        for (;;) {
            int best = -1;
            pthread_mutex_lock(&g_async_vt_mu);
            for (int i = 0; i < MAX_ASYNC_VTIMERS; i++) {
                if (!g_async_vt[i].active) continue;
                if (best < 0 || g_async_vt[i].deadline_ns < g_async_vt[best].deadline_ns ||
                    (g_async_vt[i].deadline_ns == g_async_vt[best].deadline_ns && g_async_vt[i].seq < g_async_vt[best].seq)) {
                    best = i;
                }
            }
            if (best < 0) {
                pthread_mutex_unlock(&g_async_vt_mu);
                break;
            }
            uint64_t now = v_mono();
            if (g_vtimer_mode == 1 && g_async_vt[best].deadline_ns > now) {
                tear_det_advance_ns(g_async_vt[best].deadline_ns - now);
                CNT(cnt_vtimer);
                now = v_mono();
            }
            if (g_async_vt[best].deadline_ns > now) {
                // External mode: wait until external driver advances v_mono() >= deadline_ns
                pthread_mutex_unlock(&g_async_vt_mu);
                break;
            }
            async_vtimer_t item = g_async_vt[best];
            g_async_vt[best].active = false;
            pthread_mutex_unlock(&g_async_vt_mu);

            if (item.kind == ASYNC_VT_BLOCK) {
                dispatch_after(0, item.queue, item.block_or_job);
                _Block_release(item.block_or_job);
            } else if (item.kind == ASYNC_VT_FUNC) {
                dispatch_after_f(0, item.queue, item.ctx, item.work);
            } else if (item.kind == ASYNC_VT_SWIFT_JOB && g_swift_enqueue_global) {
                g_swift_enqueue_global(item.block_or_job);
            }
            // Brief 1ms pause between distinct timer steps so awakened task runs before clock steps further!
            struct timespec step_gap = {0, 1000000};
            nanosleep(&step_gap, NULL);
        }
    }
    return NULL;
}

static void enqueue_async_vtimer(async_vt_kind_t kind, uint64_t deadline_ns, void *queue, void *block_or_job, void *ctx, void (*work)(void *)) {
    pthread_mutex_lock(&g_async_vt_mu);
    if (!g_async_vt_thread_started) {
        g_async_vt_thread_started = true;
        pthread_t th;
        pthread_attr_t at;
        pthread_attr_init(&at);
        pthread_attr_setdetachstate(&at, PTHREAD_CREATE_DETACHED);
        pthread_create(&th, &at, async_vtimer_worker, NULL);
        pthread_attr_destroy(&at);
    }
    for (int i = 0; i < MAX_ASYNC_VTIMERS; i++) {
        if (!g_async_vt[i].active) {
            g_async_vt[i].active = true;
            g_async_vt[i].kind = kind;
            g_async_vt[i].deadline_ns = deadline_ns;
            g_async_vt[i].seq = ++g_async_vt_seq;
            g_async_vt[i].queue = queue;
            g_async_vt[i].block_or_job = (kind == ASYNC_VT_BLOCK) ? _Block_copy(block_or_job) : block_or_job;
            g_async_vt[i].ctx = ctx;
            g_async_vt[i].work = work;
            break;
        }
    }
    pthread_mutex_unlock(&g_async_vt_mu);
}

static void t_dispatch_after(uint64_t when, void *queue, void *block) {
    if (!READY() || g_vtimer_mode == 0 || when == 0 || when == ~0ULL || (int64_t)when < 0 || caller_is_apple_sys(__builtin_return_address(0))) {
        dispatch_after(when, queue, block);
        return;
    }
    uint64_t raw_ns = real_mach_to_ns(when);
    uint64_t target_ns = raw_ns >= TEAR_MACH_NONZERO_OFFSET_NS ? (raw_ns - TEAR_MACH_NONZERO_OFFSET_NS) : 0ULL;
    if (target_ns > v_mono() + 60000000000ULL) {
        dispatch_after(when, queue, block);
        return;
    }
    enqueue_async_vtimer(ASYNC_VT_BLOCK, target_ns, queue, block, NULL, NULL);
}
static void t_dispatch_after_f(uint64_t when, void *queue, void *ctx, void (*work)(void *)) {
    if (!READY() || g_vtimer_mode == 0 || when == 0 || when == ~0ULL || (int64_t)when < 0 || caller_is_apple_sys(__builtin_return_address(0))) {
        dispatch_after_f(when, queue, ctx, work);
        return;
    }
    uint64_t raw_ns = real_mach_to_ns(when);
    uint64_t target_ns = raw_ns >= TEAR_MACH_NONZERO_OFFSET_NS ? (raw_ns - TEAR_MACH_NONZERO_OFFSET_NS) : 0ULL;
    if (target_ns > v_mono() + 60000000000ULL) {
        dispatch_after_f(when, queue, ctx, work);
        return;
    }
    enqueue_async_vtimer(ASYNC_VT_FUNC, target_ns, queue, NULL, ctx, work);
}
static intptr_t t_dispatch_semaphore_wait(void *dsema, uint64_t timeout) {
    if (READY() && g_vtimer_mode >= 1 && timeout != 0 && timeout != ~0ULL && (int64_t)timeout > 0 && !caller_is_apple_sys(__builtin_return_address(0))) {
        uint64_t raw_ns = real_mach_to_ns(timeout);
        uint64_t target_ns = raw_ns >= TEAR_MACH_NONZERO_OFFSET_NS ? (raw_ns - TEAR_MACH_NONZERO_OFFSET_NS) : 0ULL;
        uint64_t now = v_mono();
        int64_t delta = target_ns > now ? (int64_t)(target_ns - now) : 1000000000LL;
        return dispatch_semaphore_wait(dsema, dispatch_time(0, delta));
    }
    return dispatch_semaphore_wait(dsema, timeout);
}
DYLD_INTERPOSE(t_dispatch_after, dispatch_after)
DYLD_INTERPOSE(t_dispatch_after_f, dispatch_after_f)
DYLD_INTERPOSE(t_dispatch_semaphore_wait, dispatch_semaphore_wait)

static __attribute__((swiftcall)) void my_swift_enqueue_delay_hook(
    unsigned long long delay, void *job, swift_enqueue_delay_orig_fn orig) {
    if (!READY() || g_vtimer_mode == 0 || !g_swift_enqueue_global) {
        orig(delay, job);
        return;
    }
    enqueue_async_vtimer(ASYNC_VT_SWIFT_JOB, v_mono() + (uint64_t)delay, NULL, job, NULL, NULL);
}

static __attribute__((swiftcall)) void my_swift_enqueue_deadline_hook(
    long long sec, long long nsec, long long tsec, long long tnsec, int clock, void *job,
    swift_enqueue_deadline_orig_fn orig) {
    if (!READY() || g_vtimer_mode == 0 || !g_swift_enqueue_global) {
        orig(sec, nsec, tsec, tnsec, clock, job);
        return;
    }
    uint64_t total_ns = (sec > 0 ? (uint64_t)sec * 1000000000ULL : 0ULL) + (nsec > 0 ? (uint64_t)nsec : 0ULL);
    uint64_t now = v_mono();
    uint64_t deadline_ns = (total_ns >= now) ? total_ns : (now + total_ns);
    enqueue_async_vtimer(ASYNC_VT_SWIFT_JOB, deadline_ns, NULL, job, NULL, NULL);
}

static void install_swift_concurrency_hooks(void) {
    g_swift_enqueue_global = (swift_enqueue_global_fn)dlsym(RTLD_DEFAULT, "swift_task_enqueueGlobal");
    swift_enqueue_delay_hook_fn *p_delay = (swift_enqueue_delay_hook_fn *)dlsym(RTLD_DEFAULT, "swift_task_enqueueGlobalWithDelay_hook");
    swift_enqueue_deadline_hook_fn *p_deadline = (swift_enqueue_deadline_hook_fn *)dlsym(RTLD_DEFAULT, "swift_task_enqueueGlobalWithDeadline_hook");
    if (g_swift_enqueue_global && p_delay) *p_delay = my_swift_enqueue_delay_hook;
    if (g_swift_enqueue_global && p_deadline) *p_deadline = my_swift_enqueue_deadline_hook;
}

// User-space EVFILT_TIMER table for kqueue (kevent & kevent64)
#define MAX_VTIMERS 256
typedef struct {
    bool active;
    int kq;
    uint64_t ident;
    uint16_t flags;
    uint32_t fflags;
    uint64_t period_ns;
    uint64_t deadline_ns;
    uint64_t udata;
    uint64_t ext0, ext1;
} vtimer_t;
static vtimer_t g_vtimers[MAX_VTIMERS];
static pthread_mutex_t g_vtimer_mu = PTHREAD_MUTEX_INITIALIZER;

static uint64_t evtimer_to_ns(int64_t data, uint32_t fflags) {
    if (data <= 0) return 0;
    uint64_t u = (uint64_t)data;
    if (fflags & NOTE_SECONDS) return u * 1000000000ULL;
    if (fflags & NOTE_USECONDS) return u * 1000ULL;
    if (fflags & NOTE_NSECONDS) return u;
    if (fflags & NOTE_MACHTIME) return real_mach_to_ns(u);
    return u * 1000000ULL; // default: milliseconds
}

static void vtimer_apply_change(int kq, uint64_t ident, uint16_t flags, uint32_t fflags, int64_t data,
                                uint64_t udata, uint64_t ext0, uint64_t ext1) {
    pthread_mutex_lock(&g_vtimer_mu);
    int slot = -1, free_slot = -1;
    for (int i = 0; i < MAX_VTIMERS; i++) {
        if (g_vtimers[i].active && g_vtimers[i].kq == kq && g_vtimers[i].ident == ident) { slot = i; break; }
        if (!g_vtimers[i].active && free_slot < 0) free_slot = i;
    }
    if (flags & EV_DELETE) {
        if (slot >= 0) g_vtimers[slot].active = false;
        pthread_mutex_unlock(&g_vtimer_mu);
        return;
    }
    if (flags & EV_ADD) {
        if (slot < 0) slot = free_slot;
        if (slot >= 0) {
            uint64_t now = v_mono();
            uint64_t ns = evtimer_to_ns(data, fflags);
            uint64_t dl;
            if (fflags & NOTE_ABSOLUTE) {
                if (fflags & NOTE_MACHTIME) dl = ns > TEAR_MACH_NONZERO_OFFSET_NS ? (ns - TEAR_MACH_NONZERO_OFFSET_NS) : 0ULL;
                else {
                    // NOTE_ABSOLUTE without NOTE_MACHTIME uses wall clock
                    uint64_t r = v_real();
                    dl = ns > r ? now + (ns - r) : now;
                }
            } else {
                dl = now + ns;
            }
            g_vtimers[slot].active = !(flags & EV_DISABLE);
            g_vtimers[slot].kq = kq;
            g_vtimers[slot].ident = ident;
            g_vtimers[slot].flags = flags;
            g_vtimers[slot].fflags = fflags;
            g_vtimers[slot].period_ns = ns;
            g_vtimers[slot].deadline_ns = dl;
            g_vtimers[slot].udata = udata;
            g_vtimers[slot].ext0 = ext0;
            g_vtimers[slot].ext1 = ext1;
        }
    } else if (slot >= 0) {
        if (flags & EV_DISABLE) g_vtimers[slot].active = false;
        if (flags & EV_ENABLE) g_vtimers[slot].active = true;
    }
    pthread_mutex_unlock(&g_vtimer_mu);
}

static uint64_t vtimer_next_wait_ns(int kq, uint64_t now) {
    uint64_t best = UINT64_MAX;
    pthread_mutex_lock(&g_vtimer_mu);
    for (int i = 0; i < MAX_VTIMERS; i++) {
        if (!g_vtimers[i].active || g_vtimers[i].kq != kq) continue;
        uint64_t d = g_vtimers[i].deadline_ns <= now ? 0 : (g_vtimers[i].deadline_ns - now);
        if (d < best) best = d;
    }
    pthread_mutex_unlock(&g_vtimer_mu);
    return best;
}

static int vtimer_collect_due_32(int kq, uint64_t now, struct kevent *evlist, int maxev) {
    int out = 0;
    pthread_mutex_lock(&g_vtimer_mu);
    for (int i = 0; i < MAX_VTIMERS && out < maxev; i++) {
        vtimer_t *vt = &g_vtimers[i];
        if (!vt->active || vt->kq != kq || vt->deadline_ns > now) continue;
        memset(&evlist[out], 0, sizeof evlist[out]);
        evlist[out].ident = (uintptr_t)vt->ident;
        evlist[out].filter = EVFILT_TIMER;
        evlist[out].flags = vt->flags & ~(EV_ADD | EV_RECEIPT);
        evlist[out].data = 1;
        evlist[out].udata = (void *)(uintptr_t)vt->udata;
        out++;
        if ((vt->flags & EV_ONESHOT) || (vt->fflags & NOTE_ABSOLUTE)) vt->active = false;
        else vt->deadline_ns = now + (vt->period_ns ? vt->period_ns : 1000000ULL);
    }
    pthread_mutex_unlock(&g_vtimer_mu);
    return out;
}

static int vtimer_collect_due_64(int kq, uint64_t now, struct kevent64_s *evlist, int maxev) {
    int out = 0;
    pthread_mutex_lock(&g_vtimer_mu);
    for (int i = 0; i < MAX_VTIMERS && out < maxev; i++) {
        vtimer_t *vt = &g_vtimers[i];
        if (!vt->active || vt->kq != kq || vt->deadline_ns > now) continue;
        memset(&evlist[out], 0, sizeof evlist[out]);
        evlist[out].ident = vt->ident;
        evlist[out].filter = EVFILT_TIMER;
        evlist[out].flags = vt->flags & ~(EV_ADD | EV_RECEIPT);
        evlist[out].data = 1;
        evlist[out].udata = vt->udata;
        evlist[out].ext[0] = vt->ext0;
        evlist[out].ext[1] = vt->ext1;
        out++;
        if ((vt->flags & EV_ONESHOT) || (vt->fflags & NOTE_ABSOLUTE)) vt->active = false;
        else vt->deadline_ns = now + (vt->period_ns ? vt->period_ns : 1000000ULL);
    }
    pthread_mutex_unlock(&g_vtimer_mu);
    return out;
}

static int t_kevent(int kq, const struct kevent *changelist, int nchanges,
                    struct kevent *eventlist, int nevents, const struct timespec *timeout) {
    bool is_main = READY() && pthread_main_np() != 0;
    if (is_main) drain_bun_pool_at_kevent();
    if (!is_main || g_vtimer_mode == 0) {
        bool gate = g_single_worker && is_main && nevents > 0;
        if (gate) __atomic_store_n(&g_main_in_poll, 1, __ATOMIC_RELEASE);
        int r0 = kevent(kq, changelist, nchanges, eventlist, nevents, timeout);
        if (gate) __atomic_store_n(&g_main_in_poll, 0, __ATOMIC_RELEASE);
        return r0;
    }

    struct kevent stack_ch[64];
    struct kevent *real_ch = NULL;
    int n_real = 0, receipts = 0;
    if (nchanges > 0 && changelist) {
        real_ch = nchanges <= 64 ? stack_ch : (struct kevent *)malloc((size_t)nchanges * sizeof(struct kevent));
        for (int i = 0; i < nchanges; i++) {
            if (changelist[i].filter == EVFILT_TIMER) {
                vtimer_apply_change(kq, (uint64_t)changelist[i].ident, changelist[i].flags,
                                    changelist[i].fflags, (int64_t)changelist[i].data,
                                    (uint64_t)(uintptr_t)changelist[i].udata, 0, 0);
                if ((changelist[i].flags & EV_RECEIPT) && eventlist && receipts < nevents) {
                    eventlist[receipts] = changelist[i];
                    eventlist[receipts].flags = EV_ERROR;
                    eventlist[receipts].data = 0;
                    receipts++;
                }
            } else {
                real_ch[n_real++] = changelist[i];
            }
        }
    }

    if (nevents <= 0) {
        int rc = n_real > 0 ? kevent(kq, real_ch, n_real, NULL, 0, NULL) : 0;
        if (real_ch && real_ch != stack_ch) free(real_ch);
        return rc;
    }

    struct timespec zero = {0, 0};
    int rc = kevent(kq, real_ch, n_real, eventlist + receipts, nevents - receipts, &zero);
    if (real_ch && real_ch != stack_ch) free(real_ch);
    if (rc < 0) return receipts > 0 ? receipts : rc;
    if (rc > 0 || receipts > 0) return receipts + rc;

    int due = vtimer_collect_due_32(kq, v_mono(), eventlist, nevents);
    if (due > 0) { CNT(cnt_vtimer); return due; }
    if (timeout && timeout->tv_sec == 0 && timeout->tv_nsec == 0) return 0;

    uint64_t t_ns = timeout ? ((uint64_t)timeout->tv_sec * 1000000000ULL + (uint64_t)timeout->tv_nsec) : UINT64_MAX;
    if (g_vtimer_mode == 1) {
        uint64_t vt_ns = vtimer_next_wait_ns(kq, v_mono());
        uint64_t step = vt_ns < t_ns ? vt_ns : t_ns;
        if (step == UINT64_MAX) {
            return kevent(kq, NULL, 0, eventlist, nevents, NULL);
        }
        // Brief 200us real I/O check before advancing virtual clock
        struct timespec brief = {0, 200000};
        rc = kevent(kq, NULL, 0, eventlist, nevents, &brief);
        if (rc != 0) return rc;
        tear_det_advance_ns(step);
        CNT(cnt_vtimer);
        return vtimer_collect_due_32(kq, v_mono(), eventlist, nevents);
    } else {
        uint64_t start = v_mono();
        uint64_t vt_ns = vtimer_next_wait_ns(kq, start);
        uint64_t step = vt_ns < t_ns ? vt_ns : t_ns;
        uint64_t target_rt = (step != UINT64_MAX) ? (v_real() + step) : 0;
        if (target_rt != 0) __atomic_store_n(&g_shm->next_timer_ns, target_rt, __ATOMIC_SEQ_CST);
        struct timespec slice = {0, 2000000};
        for (;;) {
            rc = kevent(kq, NULL, 0, eventlist, nevents, &slice);
            if (rc != 0) return rc;
            due = vtimer_collect_due_32(kq, v_mono(), eventlist, nevents);
            if (due > 0) {
                if (target_rt != 0) { uint64_t exp = target_rt; __atomic_compare_exchange_n(&g_shm->next_timer_ns, &exp, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED); }
                CNT(cnt_vtimer); return due;
            }
            if (step != UINT64_MAX && (v_mono() - start) >= step) {
                if (target_rt != 0) { uint64_t exp = target_rt; __atomic_compare_exchange_n(&g_shm->next_timer_ns, &exp, 0, false, __ATOMIC_SEQ_CST, __ATOMIC_RELAXED); }
                CNT(cnt_vtimer); return 0;
            }
        }
    }
}
DYLD_INTERPOSE(t_kevent, kevent)

static int t_kevent64(int kq, const struct kevent64_s *changelist, int nchanges,
                      struct kevent64_s *eventlist, int nevents, unsigned int flags,
                      const struct timespec *timeout) {
    bool is_main = READY() && pthread_main_np() != 0;
    if (is_main) drain_bun_pool_at_kevent();
    if (!is_main || g_vtimer_mode == 0) {
        bool gate = g_single_worker && is_main && nevents > 0 && !(flags & KEVENT_FLAG_IMMEDIATE);
        if (gate) __atomic_store_n(&g_main_in_poll, 1, __ATOMIC_RELEASE);
        int r0 = kevent64(kq, changelist, nchanges, eventlist, nevents, flags, timeout);
        if (gate) __atomic_store_n(&g_main_in_poll, 0, __ATOMIC_RELEASE);
        return r0;
    }

    struct kevent64_s stack_ch[64];
    struct kevent64_s *real_ch = NULL;
    int n_real = 0, receipts = 0;
    if (nchanges > 0 && changelist) {
        real_ch = nchanges <= 64 ? stack_ch : (struct kevent64_s *)malloc((size_t)nchanges * sizeof(struct kevent64_s));
        for (int i = 0; i < nchanges; i++) {
            if (changelist[i].filter == EVFILT_TIMER) {
                vtimer_apply_change(kq, changelist[i].ident, changelist[i].flags,
                                    changelist[i].fflags, changelist[i].data,
                                    changelist[i].udata, changelist[i].ext[0], changelist[i].ext[1]);
                if ((changelist[i].flags & EV_RECEIPT) && eventlist && receipts < nevents) {
                    eventlist[receipts] = changelist[i];
                    eventlist[receipts].flags = EV_ERROR;
                    eventlist[receipts].data = 0;
                    receipts++;
                }
            } else {
                real_ch[n_real++] = changelist[i];
            }
        }
    }

    if (nevents <= 0 || (flags & KEVENT_FLAG_IMMEDIATE)) {
        struct timespec zero = {0, 0};
        int rc = (n_real > 0 || nevents > 0)
            ? kevent64(kq, real_ch, n_real, eventlist ? eventlist + receipts : NULL,
                       nevents > receipts ? nevents - receipts : 0, flags | KEVENT_FLAG_IMMEDIATE, &zero)
            : 0;
        if (real_ch && real_ch != stack_ch) free(real_ch);
        if (rc < 0) return receipts > 0 ? receipts : rc;
        if (nevents > receipts + rc && eventlist) {
            rc += vtimer_collect_due_64(kq, v_mono(), eventlist + receipts + rc, nevents - receipts - rc);
        }
        return receipts + rc;
    }

    struct timespec zero = {0, 0};
    int rc = kevent64(kq, real_ch, n_real, eventlist + receipts, nevents - receipts, flags | KEVENT_FLAG_IMMEDIATE, &zero);
    if (real_ch && real_ch != stack_ch) free(real_ch);
    if (rc < 0) return receipts > 0 ? receipts : rc;
    if (rc > 0 || receipts > 0) return receipts + rc;

    int due = vtimer_collect_due_64(kq, v_mono(), eventlist, nevents);
    if (due > 0) { CNT(cnt_vtimer); return due; }
    if (timeout && timeout->tv_sec == 0 && timeout->tv_nsec == 0) return 0;

    uint64_t t_ns = timeout ? ((uint64_t)timeout->tv_sec * 1000000000ULL + (uint64_t)timeout->tv_nsec) : UINT64_MAX;
    if (g_vtimer_mode == 1) {
        uint64_t vt_ns = vtimer_next_wait_ns(kq, v_mono());
        uint64_t step = vt_ns < t_ns ? vt_ns : t_ns;
        if (step == UINT64_MAX) {
            return kevent64(kq, NULL, 0, eventlist, nevents, flags, NULL);
        }
        struct timespec brief = {0, 200000};
        rc = kevent64(kq, NULL, 0, eventlist, nevents, flags & ~KEVENT_FLAG_IMMEDIATE, &brief);
        if (rc != 0) return rc;
        tear_det_advance_ns(step);
        CNT(cnt_vtimer);
        return vtimer_collect_due_64(kq, v_mono(), eventlist, nevents);
    } else {
        uint64_t start = v_mono();
        struct timespec slice = {0, 2000000};
        for (;;) {
            rc = kevent64(kq, NULL, 0, eventlist, nevents, flags & ~KEVENT_FLAG_IMMEDIATE, &slice);
            if (rc != 0) return rc;
            due = vtimer_collect_due_64(kq, v_mono(), eventlist, nevents);
            if (due > 0) { CNT(cnt_vtimer); return due; }
            if (v_mono() > start) { CNT(cnt_vtimer); return 0; }
        }
    }
}
DYLD_INTERPOSE(t_kevent64, kevent64)

static const struct tear_kevent_qos_s *translate_qos_timers(
    const struct tear_kevent_qos_s *changelist, int nchanges,
    struct tear_kevent_qos_s *stack_buf, struct tear_kevent_qos_s **heap_buf) {
    *heap_buf = NULL;
    if (!READY() || g_mach_real || g_vtimer_mode != 1 || nchanges <= 0 || !changelist) return changelist;
    bool has_timer = false;
    for (int i = 0; i < nchanges; i++) {
        if (changelist[i].filter == EVFILT_TIMER && (changelist[i].flags & EV_ADD) && !(changelist[i].flags & EV_DELETE)) {
            has_timer = true;
            break;
        }
    }
    if (!has_timer) return changelist;

    struct tear_kevent_qos_s *out = nchanges <= 32 ? stack_buf
        : (*heap_buf = (struct tear_kevent_qos_s *)malloc((size_t)nchanges * sizeof(struct tear_kevent_qos_s)));
    memcpy(out, changelist, (size_t)nchanges * sizeof(struct tear_kevent_qos_s));

    uint64_t real_now = mach_absolute_time();
    for (int i = 0; i < nchanges; i++) {
        struct tear_kevent_qos_s *k = &out[i];
        if (k->filter != EVFILT_TIMER || !(k->flags & EV_ADD) || (k->flags & EV_DELETE)) continue;

        uint64_t wait_ns = 0;
        if (k->fflags & NOTE_ABSOLUTE) {
            if (k->fflags & NOTE_MACHTIME) {
                // libdispatch read real_now; delta is (uint64_t)k->data - real_now in hardware ticks!
                uint64_t target_ticks = (uint64_t)k->data;
                wait_ns = target_ticks > real_now ? real_mach_to_ns(target_ticks - real_now) : 0;
            } else {
                uint64_t target = evtimer_to_ns(k->data, k->fflags);
                uint64_t base = v_real();
                wait_ns = target > base ? (target - base) : 0;
            }
        } else {
            wait_ns = evtimer_to_ns(k->data, k->fflags);
        }

        uint64_t real_wait_ns = 0;
        if (g_vtimer_mode == 1) {
            // Auto-advance virtual clock for reasonable application timers (<= 10s); park huge scavenger timers
            if (wait_ns > 0 && wait_ns <= 10000000000ULL) {
                tear_det_advance_ns(wait_ns);
                CNT(cnt_vtimer);
                real_wait_ns = 0;
            } else {
                real_wait_ns = wait_ns > 0 ? 60000000000ULL : 0;
            }
        } else if (g_vtimer_mode == 2) {
            real_wait_ns = wait_ns > 0 ? 2000000ULL : 0; // wake every 2ms to re-check v_mono()
        } else {
            // Frozen virtual clock: park background GCD timers so they never busy-spin!
            real_wait_ns = wait_ns > 0 ? 60000000000ULL : 0;
        }

        k->fflags = (k->fflags & ~(NOTE_SECONDS | NOTE_USECONDS | NOTE_NSECONDS | NOTE_MACH_CONTINUOUS_TIME))
                    | NOTE_ABSOLUTE | NOTE_MACHTIME;
        k->data = (int64_t)(real_now + ns_to_real_mach(real_wait_ns));
    }
    return out;
}

static int t_kevent_qos(int kq, const struct tear_kevent_qos_s *changelist, int nchanges,
                        struct tear_kevent_qos_s *eventlist, int nevents,
                        void *data_out, size_t *data_available, unsigned int flags) {
    struct tear_kevent_qos_s sbuf[32], *hbuf = NULL;
    const struct tear_kevent_qos_s *ch = translate_qos_timers(changelist, nchanges, sbuf, &hbuf);
    int rc = kevent_qos(kq, ch, nchanges, eventlist, nevents, data_out, data_available, flags);
    if (hbuf) free(hbuf);
    return rc;
}
static int t_kevent_id(uint64_t id, const struct tear_kevent_qos_s *changelist, int nchanges,
                       struct tear_kevent_qos_s *eventlist, int nevents,
                       void *data_out, size_t *data_available, unsigned int flags) {
    struct tear_kevent_qos_s sbuf[32], *hbuf = NULL;
    const struct tear_kevent_qos_s *ch = translate_qos_timers(changelist, nchanges, sbuf, &hbuf);
    int rc = kevent_id(id, ch, nchanges, eventlist, nevents, data_out, data_available, flags);
    if (hbuf) free(hbuf);
    return rc;
}
DYLD_INTERPOSE(t_kevent_qos, kevent_qos)
DYLD_INTERPOSE(t_kevent_id, kevent_id)

static int t_poll(struct pollfd *fds, nfds_t nfds, int timeout_ms) {
    if (!READY() || g_vtimer_mode == 0 || timeout_ms <= 0) return poll(fds, nfds, timeout_ms);
    int r = poll(fds, nfds, 0);
    if (r != 0) return r;
    if (g_vtimer_mode == 1) {
        r = poll(fds, nfds, 1);
        if (r != 0) return r;
        tear_det_advance_ns((uint64_t)timeout_ms * 1000000ULL);
        CNT(cnt_vtimer);
        return 0;
    } else {
        uint64_t target = v_mono() + (uint64_t)timeout_ms * 1000000ULL;
        while (v_mono() < target) {
            r = poll(fds, nfds, 2);
            if (r != 0) return r;
        }
        CNT(cnt_vtimer);
        return 0;
    }
}
DYLD_INTERPOSE(t_poll, poll)

static int t_select(int nfds, fd_set *restrict rfds, fd_set *restrict wfds, fd_set *restrict efds, struct timeval *restrict timeout) {
    if (!READY() || g_vtimer_mode == 0 || !timeout || (timeout->tv_sec == 0 && timeout->tv_usec == 0)) {
        return select(nfds, rfds, wfds, efds, timeout);
    }
    uint64_t wait_ns = (uint64_t)timeout->tv_sec * 1000000000ULL + (uint64_t)timeout->tv_usec * 1000ULL;
    fd_set r0, w0, e0;
    if (rfds) r0 = *rfds;
    if (wfds) w0 = *wfds;
    if (efds) e0 = *efds;
    struct timeval brief = {0, 500};
    int rc = select(nfds, rfds ? &r0 : NULL, wfds ? &w0 : NULL, efds ? &e0 : NULL, &brief);
    if (rc != 0) {
        if (rfds) *rfds = r0;
        if (wfds) *wfds = w0;
        if (efds) *efds = e0;
        return rc;
    }
    if (g_vtimer_mode == 1) {
        tear_det_advance_ns(wait_ns);
        CNT(cnt_vtimer);
        if (rfds) FD_ZERO(rfds);
        if (wfds) FD_ZERO(wfds);
        if (efds) FD_ZERO(efds);
        return 0;
    } else {
        uint64_t target = v_mono() + wait_ns;
        while (v_mono() < target) {
            if (rfds) r0 = *rfds;
            if (wfds) w0 = *wfds;
            if (efds) e0 = *efds;
            struct timeval sl = {0, 2000};
            rc = select(nfds, rfds ? &r0 : NULL, wfds ? &w0 : NULL, efds ? &e0 : NULL, &sl);
            if (rc != 0) {
                if (rfds) *rfds = r0;
                if (wfds) *wfds = w0;
                if (efds) *efds = e0;
                return rc;
            }
        }
        CNT(cnt_vtimer);
        if (rfds) FD_ZERO(rfds);
        if (wfds) FD_ZERO(wfds);
        if (efds) FD_ZERO(efds);
        return 0;
    }
}
DYLD_INTERPOSE(t_select, select)

// ---- Networking: *.tear.test -> 198.18.0.0/15, TCP/UDP switch redirect, strict isolation, Network.framework ----
static bool is_tear_host(const char *h) {
    if (!h) return false;
    size_t n = strlen(h), s = strlen(".tear.test");
    return n > s && !strcasecmp(h + n - s, ".tear.test");
}
static bool is_local_host_str(const char *h) {
    if (!h) return true;
    return !strcasecmp(h, "localhost") || !strcasecmp(h, "localhost.") ||
           !strcmp(h, "127.0.0.1") || !strcmp(h, "::1") || !strcmp(h, "0.0.0.0");
}
static void sentinel_for(const char *h, char out[32]) {
    uint32_t x = 2166136261u;
    for (const char *p = h; *p; p++) x = (x ^ (uint8_t)(*p | 0x20)) * 16777619u;
    snprintf(out, 32, "198.18.%u.%u", (x >> 8) & 0xff, (x & 0xfe) | 1);
}

static inline int effective_net_strict(void) {
    if (g_shm) {
        uint32_t dyn = __atomic_load_n(&g_shm->net_strict, __ATOMIC_ACQUIRE);
        if (dyn == TEAR_NET_STRICT_UNSET) return g_net_strict;
        return (dyn >= TEAR_NET_STRICT_ALL) ? TEAR_NET_STRICT_ALL : TEAR_NET_STRICT_EXTERNAL;
    }
    return g_net_strict;
}

static inline bool is_allowed_loopback_port(uint16_t port) {
    if (port == 0) return false;
    if ((g_switch_port != 0 && port == g_switch_port) ||
        (g_udp_port != 0 && port == g_udp_port) ||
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

static int t_getaddrinfo(const char *node, const char *serv, const struct addrinfo *hints, struct addrinfo **res) {
    if (!READY()) return getaddrinfo(node, serv, hints, res);
    if (is_tear_host(node)) {
        CNT(cnt_dns);
        char ip[32]; sentinel_for(node, ip);
        struct addrinfo h;
        memset(&h, 0, sizeof h);
        if (hints) h = *hints;
        h.ai_family = AF_INET;
        h.ai_flags = (h.ai_flags & ~AI_CANONNAME) | AI_NUMERICHOST;
        return getaddrinfo(ip, serv, &h, res);
    }
    if (effective_net_strict() && node && !is_local_host_str(node)) {
        struct in_addr v4; struct in6_addr v6;
        if (inet_pton(AF_INET, node, &v4) != 1 && inet_pton(AF_INET6, node, &v6) != 1) {
            CNT(cnt_net_blocked);
            return EAI_NONAME;
        }
    }
    return getaddrinfo(node, serv, hints, res);
}
DYLD_INTERPOSE(t_getaddrinfo, getaddrinfo)

static int32_t t_getaddrinfo_async_start(mach_port_t *p, const char *node, const char *serv, const struct addrinfo *hints,
                                         getaddrinfo_async_callback cb, void *ctx) {
    if (!READY()) return getaddrinfo_async_start(p, node, serv, hints, cb, ctx);
    if (is_tear_host(node)) {
        CNT(cnt_dns);
        char ip[32]; sentinel_for(node, ip);
        struct addrinfo h;
        memset(&h, 0, sizeof h);
        if (hints) h = *hints;
        h.ai_family = AF_INET;
        h.ai_flags = (h.ai_flags & ~AI_CANONNAME) | AI_NUMERICHOST;
        return getaddrinfo_async_start(p, ip, serv, &h, cb, ctx);
    }
    if (effective_net_strict() && node && !is_local_host_str(node)) {
        struct in_addr v4; struct in6_addr v6;
        if (inet_pton(AF_INET, node, &v4) != 1 && inet_pton(AF_INET6, node, &v6) != 1) {
            CNT(cnt_net_blocked);
            if (cb) cb(EAI_NONAME, NULL, ctx);
            return 0;
        }
    }
    return getaddrinfo_async_start(p, node, serv, hints, cb, ctx);
}
DYLD_INTERPOSE(t_getaddrinfo_async_start, getaddrinfo_async_start)

typedef struct {
    tear_dnssd_query_cb orig_cb;
    void *orig_ctx;
    char orig_name[256];
    uint32_t ipv4_net;
    bool block;
} dnssd_wrap_t;

static void our_dnssd_query_cb(void *sdRef, uint32_t flags, uint32_t ifIdx, int32_t err,
                               const char *fullname, uint16_t rrtype, uint16_t rrclass,
                               uint16_t rdlen, const void *rdata, uint32_t ttl, void *ctx) {
    dnssd_wrap_t *w = (dnssd_wrap_t *)ctx;
    if (!w) return;
    tear_dnssd_query_cb cb = w->orig_cb;
    void *uctx = w->orig_ctx;
    if (w->block) {
        // -65554 = kDNSServiceErr_NoSuchRecord
        cb(sdRef, flags & ~1u, ifIdx, -65554, w->orig_name, rrtype, rrclass, 0, NULL, 0, uctx);
    } else if (rrtype == 1) { // kDNSServiceType_A
        uint32_t ip = w->ipv4_net;
        cb(sdRef, 2u /* kDNSServiceFlagsAdd */, ifIdx, 0, w->orig_name, 1, 1, 4, &ip, 60, uctx);
    } else {
        // Return NoSuchRecord for AAAA so client uses our IPv4 sentinel
        cb(sdRef, 0, ifIdx, -65554, w->orig_name, rrtype, rrclass, 0, NULL, 0, uctx);
    }
    free(w);
    (void)err; (void)fullname; (void)rdlen; (void)rdata; (void)ttl;
}

static bool dnssd_strip_dot(const char *in, char out[256]) {
    if (!in) return false;
    strlcpy(out, in, 256);
    size_t n = strlen(out);
    if (n > 0 && out[n - 1] == '.') out[n - 1] = 0;
    return true;
}

static int32_t t_DNSServiceQueryRecordWithAttribute(
    void **sdRef, uint32_t flags, uint32_t ifIdx, const char *fullname,
    uint16_t rrtype, uint16_t rrclass, const void *attr, tear_dnssd_query_cb cb, void *ctx) {
    if (!READY() || !fullname) {
        return DNSServiceQueryRecordWithAttribute(sdRef, flags, ifIdx, fullname, rrtype, rrclass, attr, cb, ctx);
    }
    char clean[256];
    dnssd_strip_dot(fullname, clean);
    if (is_tear_host(clean)) {
        CNT(cnt_dns);
        char ip_str[32]; sentinel_for(clean, ip_str);
        dnssd_wrap_t *w = (dnssd_wrap_t *)calloc(1, sizeof *w);
        w->orig_cb = cb; w->orig_ctx = ctx; w->block = false;
        strlcpy(w->orig_name, fullname, sizeof w->orig_name);
        inet_pton(AF_INET, ip_str, &w->ipv4_net);
        return DNSServiceQueryRecordWithAttribute(sdRef, flags, ifIdx, "localhost", 1, rrclass, attr, our_dnssd_query_cb, w);
    }
    if (effective_net_strict() && !is_local_host_str(clean)) {
        CNT(cnt_net_blocked);
        dnssd_wrap_t *w = (dnssd_wrap_t *)calloc(1, sizeof *w);
        w->orig_cb = cb; w->orig_ctx = ctx; w->block = true;
        strlcpy(w->orig_name, fullname, sizeof w->orig_name);
        return DNSServiceQueryRecordWithAttribute(sdRef, flags, ifIdx, "localhost", 1, rrclass, attr, our_dnssd_query_cb, w);
    }
    return DNSServiceQueryRecordWithAttribute(sdRef, flags, ifIdx, fullname, rrtype, rrclass, attr, cb, ctx);
}
DYLD_INTERPOSE(t_DNSServiceQueryRecordWithAttribute, DNSServiceQueryRecordWithAttribute)

static int32_t t_DNSServiceQueryRecord(
    void **sdRef, uint32_t flags, uint32_t ifIdx, const char *fullname,
    uint16_t rrtype, uint16_t rrclass, tear_dnssd_query_cb cb, void *ctx) {
    return t_DNSServiceQueryRecordWithAttribute(sdRef, flags, ifIdx, fullname, rrtype, rrclass, NULL, cb, ctx);
}
DYLD_INTERPOSE(t_DNSServiceQueryRecord, DNSServiceQueryRecord)

static bool is_loopback(const struct sockaddr *sa, socklen_t len) {
    if (sa->sa_family == AF_INET) {
        if (len < (socklen_t)sizeof(struct sockaddr_in)) return false;
        return (ntohl(((const struct sockaddr_in *)sa)->sin_addr.s_addr) >> 24) == 127;
    }
    if (sa->sa_family == AF_INET6) {
        if (len < (socklen_t)sizeof(struct sockaddr_in6)) return false;
        const struct in6_addr *a = &((const struct sockaddr_in6 *)sa)->sin6_addr;
        return IN6_IS_ADDR_LOOPBACK(a) || (IN6_IS_ADDR_V4MAPPED(a) && a->s6_addr[12] == 127);
    }
    return true;
}

static uint16_t pick_port_for_fd(int fd) {
    int stype = SOCK_STREAM;
    socklen_t slen = sizeof stype;
    if (fd >= 0) getsockopt(fd, SOL_SOCKET, SO_TYPE, &stype, &slen);
    if (stype == SOCK_DGRAM && g_udp_port) return g_udp_port;
    return g_switch_port;
}

// returns: 0 = pass through, 1 = rewritten into *out, -1 = block (ENETUNREACH), -2 = block (EACCES)
static int route_sock(int fd, const struct sockaddr *sa, socklen_t len, const void *ra,
                      struct sockaddr_storage *out, socklen_t *outlen) {
    if (!READY() || !sa) return 0;
    int net_strict = effective_net_strict();
    if (sa->sa_family == AF_UNIX) {
        if (net_strict >= 2 && !caller_is_apple_sys(ra)) {
            const size_t sun_off = offsetof(struct sockaddr_un, sun_path);
            if ((size_t)len > sun_off) {
                const struct sockaddr_un *sun = (const struct sockaddr_un *)sa;
                size_t path_max = (size_t)len - sun_off;
                if (path_max > sizeof(sun->sun_path)) path_max = sizeof(sun->sun_path);
                if (path_max > 0 && sun->sun_path[0] != '\0') {
                    char raw_path[sizeof(sun->sun_path) + 1];
                    size_t plen = strnlen(sun->sun_path, path_max);
                    memcpy(raw_path, sun->sun_path, plen);
                    raw_path[plen] = '\0';
                    char canon[PATH_MAX];
                    bool ok = resolve_canonical_path(AT_FDCWD, raw_path, -1, true, canon, sizeof canon);
                    bool allowed = ok && (
                        is_under_dir(canon, g_data_dir, g_data_dir_len) ||
                        is_under_dir(canon, g_shared_dir, g_shared_dir_len)
                    );
                    if (!allowed) {
                        CNT(cnt_net_blocked);
                        return -2;
                    }
                }
            }
        }
        return 0;
    }
    if (sa->sa_family != AF_INET && sa->sa_family != AF_INET6) return 0;
    if (sa->sa_family == AF_INET && len >= (socklen_t)sizeof(struct sockaddr_in)) {
        const struct sockaddr_in *s = (const struct sockaddr_in *)sa;
        uint32_t ip = ntohl(s->sin_addr.s_addr);
        if ((ip & 0xfffe0000u) == 0xc6120000u || ip == 0x7f00002au) { // 198.18.0.0/15 or 127.0.0.42
            uint16_t port = pick_port_for_fd(fd);
            if (!port) { CNT(cnt_net_blocked); return -1; }
            struct sockaddr_in r = *s;
            r.sin_addr.s_addr = htonl(INADDR_LOOPBACK);
            r.sin_port = htons(port);
            memcpy(out, &r, sizeof r);
            *outlen = sizeof r;
            CNT(cnt_net_redirect);
            return 1;
        }
    } else if (sa->sa_family == AF_INET6 && len >= (socklen_t)sizeof(struct sockaddr_in6)) {
        const struct sockaddr_in6 *s6 = (const struct sockaddr_in6 *)sa;
        if (IN6_IS_ADDR_V4MAPPED(&s6->sin6_addr)) {
            const uint8_t *a = s6->sin6_addr.s6_addr;
            uint32_t ip = ((uint32_t)a[12] << 24) | ((uint32_t)a[13] << 16) | ((uint32_t)a[14] << 8) | a[15];
            if ((ip & 0xfffe0000u) == 0xc6120000u || ip == 0x7f00002au) {
                uint16_t port = pick_port_for_fd(fd);
                if (!port) { CNT(cnt_net_blocked); return -1; }
                int v6only = 0;
                socklen_t v6len = sizeof(v6only);
                if (fd >= 0 && getsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &v6only, &v6len) == 0 && v6only != 0) {
                    int zero = 0;
                    (void)setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, &zero, sizeof(zero));
                }
                struct sockaddr_in6 r = *s6;
                r.sin6_addr.s6_addr[12] = 127;
                r.sin6_addr.s6_addr[13] = 0;
                r.sin6_addr.s6_addr[14] = 0;
                r.sin6_addr.s6_addr[15] = 1;
                r.sin6_port = htons(port);
                memcpy(out, &r, sizeof r);
                *outlen = sizeof r;
                CNT(cnt_net_redirect);
                return 1;
            }
        }
    }
    if (net_strict >= 1) {
        if (!is_loopback(sa, len)) {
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

static int t_connect(int fd, const struct sockaddr *sa, socklen_t len) {
    struct sockaddr_storage ss; socklen_t sl;
    int r = route_sock(fd, sa, len, __builtin_return_address(0), &ss, &sl);
    if (r == 1) return connect(fd, (struct sockaddr *)&ss, sl);
    if (r == -2) { errno = EACCES; return -1; }
    if (r == -1) { errno = ENETUNREACH; return -1; }
    return connect(fd, sa, len);
}
DYLD_INTERPOSE(t_connect, connect)

static int t_connectx(int s, const sa_endpoints_t *eps, sae_associd_t aid, unsigned int flags,
                      const struct iovec *iov, unsigned int iovcnt, size_t *len, sae_connid_t *cid) {
    if (eps && eps->sae_dstaddr) {
        struct sockaddr_storage ss; socklen_t sl;
        int r = route_sock(s, eps->sae_dstaddr, eps->sae_dstaddrlen, __builtin_return_address(0), &ss, &sl);
        if (r == -2) { errno = EACCES; return -1; }
        if (r == -1) { errno = ENETUNREACH; return -1; }
        if (r == 1) {
            sa_endpoints_t e2 = *eps;
            e2.sae_dstaddr = (struct sockaddr *)&ss;
            e2.sae_dstaddrlen = sl;
            return connectx(s, &e2, aid, flags, iov, iovcnt, len, cid);
        }
    }
    return connectx(s, eps, aid, flags, iov, iovcnt, len, cid);
}
DYLD_INTERPOSE(t_connectx, connectx)

static ssize_t t_sendto(int fd, const void *b, size_t n, int fl, const struct sockaddr *sa, socklen_t len) {
    if (sa) {
        struct sockaddr_storage ss; socklen_t sl;
        int r = route_sock(fd, sa, len, __builtin_return_address(0), &ss, &sl);
        if (r == -2) { errno = EACCES; return -1; }
        if (r == -1) { errno = ENETUNREACH; return -1; }
        if (r == 1) return sendto(fd, b, n, fl, (struct sockaddr *)&ss, sl);
    }
    return sendto(fd, b, n, fl, sa, len);
}
DYLD_INTERPOSE(t_sendto, sendto)

static ssize_t t_sendmsg(int fd, const struct msghdr *msg, int flags) {
    if (msg && msg->msg_name && msg->msg_namelen > 0) {
        struct sockaddr_storage ss; socklen_t sl;
        int r = route_sock(fd, (const struct sockaddr *)msg->msg_name, msg->msg_namelen, __builtin_return_address(0), &ss, &sl);
        if (r == -2) { errno = EACCES; return -1; }
        if (r == -1) { errno = ENETUNREACH; return -1; }
        if (r == 1) {
            struct msghdr m2 = *msg;
            m2.msg_name = &ss;
            m2.msg_namelen = sl;
            return sendmsg(fd, &m2, flags);
        }
    }
    return sendmsg(fd, msg, flags);
}
DYLD_INTERPOSE(t_sendmsg, sendmsg)

#ifndef TEAR_NO_NET_FRAMEWORKS
// Network.framework & CFNetwork interposition for Swift URLSession / NWConnection
static void *t_nw_endpoint_create_host(const char *hostname, const char *port) {
    if (!READY()) return nw_endpoint_create_host(hostname, port);
    if (g_nw_hook && hostname) {
        if (is_tear_host(hostname) && g_switch_port) {
            char pstr[16];
            snprintf(pstr, sizeof pstr, "%u", (unsigned)g_switch_port);
            CNT(cnt_nw_hook);
            return nw_endpoint_create_host("127.0.0.1", pstr);
        }
        if (effective_net_strict() && !is_local_host_str(hostname)) {
            CNT(cnt_net_blocked);
            return nw_endpoint_create_host("127.0.0.1", "1");
        }
    }
    return nw_endpoint_create_host(hostname, port);
}
DYLD_INTERPOSE(t_nw_endpoint_create_host, nw_endpoint_create_host)

static const void *g_cached_proxy_dict = NULL;
static pthread_mutex_t g_proxy_mu = PTHREAD_MUTEX_INITIALIZER;
static const void *t_CFNetworkCopySystemProxySettings(void) {
    if (!READY()) return CFNetworkCopySystemProxySettings();
    if (g_cfproxy_hook && g_proxy_port > 0) {
        pthread_mutex_lock(&g_proxy_mu);
        if (!g_cached_proxy_dict) {
            int en = 1, pt = (int)g_proxy_port;
            const void *k[6], *v[6];
            // kCFStringEncodingUTF8 = 0x08000100, kCFNumberIntType = 9
            k[0] = CFStringCreateWithCString(NULL, "HTTPEnable", 0x08000100);
            v[0] = CFNumberCreate(NULL, 9, &en);
            k[1] = CFStringCreateWithCString(NULL, "HTTPProxy", 0x08000100);
            v[1] = CFStringCreateWithCString(NULL, "127.0.0.1", 0x08000100);
            k[2] = CFStringCreateWithCString(NULL, "HTTPPort", 0x08000100);
            v[2] = CFNumberCreate(NULL, 9, &pt);
            k[3] = CFStringCreateWithCString(NULL, "HTTPSEnable", 0x08000100);
            v[3] = CFNumberCreate(NULL, 9, &en);
            k[4] = CFStringCreateWithCString(NULL, "HTTPSProxy", 0x08000100);
            v[4] = CFStringCreateWithCString(NULL, "127.0.0.1", 0x08000100);
            k[5] = CFStringCreateWithCString(NULL, "HTTPSPort", 0x08000100);
            v[5] = CFNumberCreate(NULL, 9, &pt);
            g_cached_proxy_dict = CFDictionaryCreate(NULL, k, v, 6,
                                                     kCFTypeDictionaryKeyCallBacks,
                                                     kCFTypeDictionaryValueCallBacks);
        }
        const void *ret = g_cached_proxy_dict ? CFRetain(g_cached_proxy_dict) : NULL;
        pthread_mutex_unlock(&g_proxy_mu);
        if (ret) {
            CNT(cnt_cfproxy_hook);
            return ret;
        }
    }
    return CFNetworkCopySystemProxySettings();
}
DYLD_INTERPOSE(t_CFNetworkCopySystemProxySettings, CFNetworkCopySystemProxySettings)

#endif

__attribute__((destructor)) static void tear_fini(void) {
    if (!getenv("TEAR_DET_SUMMARY")) return;
    tear_shm_t *s = g_shm;
    char b[896];
    int n = snprintf(b, sizeof b,
        "[libtear_det] clock(libc=%llu mach=%llu cf=%llu rusage=%llu) "
        "rand(libc=%llu cc/sec/uuid=%llu devrandom=%llu ossl=%llu) "
        "stat=%llu mktemp=%llu ident=%llu math=%llu dirsort=%llu "
        "timer(ev=%llu sleep=%llu) inline(ok=%llu fail=%llu) "
        "net(redirect=%llu blocked=%llu dns=%llu nw=%llu cfproxy=%llu) "
        "ossl_status=[%s]\n",
        (unsigned long long)s->cnt_libc_clock, (unsigned long long)s->cnt_mach_clock,
        (unsigned long long)s->cnt_cf_clock, (unsigned long long)s->cnt_rusage,
        (unsigned long long)s->cnt_libc_rand, (unsigned long long)s->cnt_cc_rand,
        (unsigned long long)s->cnt_dev_rand, (unsigned long long)s->cnt_ossl_rand,
        (unsigned long long)s->cnt_stat, (unsigned long long)s->cnt_mkdtemp,
        (unsigned long long)s->cnt_uname, (unsigned long long)s->cnt_math,
        (unsigned long long)s->cnt_readdir_sorted,
        (unsigned long long)s->cnt_vtimer, (unsigned long long)s->cnt_vsleep,
        (unsigned long long)s->cnt_inline_ok, (unsigned long long)s->cnt_inline_fail,
        (unsigned long long)s->cnt_net_redirect, (unsigned long long)s->cnt_net_blocked,
        (unsigned long long)s->cnt_dns, (unsigned long long)s->cnt_nw_hook,
        (unsigned long long)s->cnt_cfproxy_hook, g_ossl_status);
    if (n > 0) write(2, b, (size_t)n);
}

/* Exported SQLite3 determinism extension (sqlite3_tearsqlite_init) */
static tear_shm_t *tear_sql_get_shm(void) { INIT(); return g_shm; }
static int tear_sql_is_main_thread(void) { return pthread_main_np() != 0 ? 1 : 0; }
#include "../sqlite3_ext_min.h"

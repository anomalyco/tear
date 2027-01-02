/* tear_det.dll: Windows deterministic execution runtime for tear.
 * Injected by tear_launch.exe (Detours DetourCreateProcessWithDllExW, i.e. an extra import
 * table entry, so it runs before the target's CRT/main). Hooks the exported OS/CRT entry points
 * that clocks, timers, entropy, identity, fs metadata, math and sockets funnel through, and serves
 * them from a file-backed shared page (TEAR_SHM_PATH) that the launcher or tear can advance.
 *
 * Env:
 *   TEAR_SHM_PATH          file backing tear_shm_t (created/initialised if short)
 *   TEAR_SEED              initial seed for a new page (ignored for an existing page)
 *   TEAR_HOOKS_OFF         comma list of groups to skip: time,rand,id,pid,tid,sys,fs,net,proc,load,ossl,math,timer,heap
 *   TEAR_HOOKS_ON          comma list of default-off groups to enable (tid,ossl,timer,heap)
 *   TEAR_NCPU              report this many CPUs (GetSystemInfo, PEB, GetActiveProcessorCount, Affinity, LogicalProc)
 *   TEAR_SWITCH_PORT       redirect TCP/UDP/WS traffic to 127.77.0.0/16 -> 127.0.0.1:<port>
 *   TEAR_HOSTNAME / TEAR_USERNAME
 *   TEAR_PID_MODE          smart (default: unique vpid + OS IPC DLL passthrough) | unique | legacy
 *   TEAR_TIMER_MODE        off (default) | auto (idle-wait virtual time warp) | manual (slice waits for shm advance); ignored for an existing page
 *   TEAR_TIMER_ALL_THREADS 1 = allow non-main threads to warp virtual clock
 *   TEAR_PIN_THREADS       1 = pin every newly created thread to CPU 0
 *   TEAR_OSSL_SHARED_STREAM 1 = share rng_counter between RAND_bytes* and RAND_priv_bytes*
 *   TEAR_SORT_DIR          0 = disable NtQueryDirectoryFile lexical entry sorting (default 1)
 *   TEAR_DIAG_LOG          file path for forensic crash/VEH/loader logging
 *   TEAR_DET_SUMMARY=1     print hook/attach counters to stderr at exit
 */
#define WIN32_LEAN_AND_MEAN
#define _CRT_SECURE_NO_WARNINGS
#include <winsock2.h>
#include <ws2tcpip.h>
#include <mswsock.h>
#include <windows.h>
#include <winternl.h>
#include <bcrypt.h>
#include <psapi.h>
#include <wincrypt.h>
#include <rpc.h>
#include <timeapi.h>
#include <winperf.h>
#include <intrin.h>
#include <stdint.h>
#include <stdio.h>
#include <string.h>
#include <stdlib.h>
#include "detours.h"
#include "tear_dll_path.h"
#include "../tear_shm.h"

#ifdef _MSC_VER
#pragma intrinsic(_ReturnAddress)
#define RET_ADDR() _ReturnAddress()
#else
#define RET_ADDR() __builtin_return_address(0)
#endif

#ifndef NT_SUCCESS
#define NT_SUCCESS(s) (((NTSTATUS)(s)) >= 0)
#endif
#define STATUS_PENDING_ ((NTSTATUS)0x00000103L)
#define STATUS_INFO_LENGTH_MISMATCH_ ((NTSTATUS)0xC0000004L)
#define STATUS_BUFFER_OVERFLOW_ ((NTSTATUS)0x80000005L)
#define FT_UNIX_OFFSET 116444736000000000LL

/* portable libm (tmath) declarations */
double tear_m_sin(double);      double tear_m_cos(double);      double tear_m_tan(double);
double tear_m_asin(double);     double tear_m_acos(double);     double tear_m_atan(double);
double tear_m_atan2(double, double);
double tear_m_exp(double);      double tear_m_exp2(double);     double tear_m_log(double);
double tear_m_log2(double);     double tear_m_log10(double);    double tear_m_pow(double, double);
double tear_m_sinh(double);     double tear_m_cosh(double);     double tear_m_tanh(double);
double tear_m_asinh(double);    double tear_m_acosh(double);    double tear_m_atanh(double);
double tear_m_expm1(double);    double tear_m_log1p(double);    double tear_m_cbrt(double);
double tear_m_hypot(double, double);

/* ------------------------------------------------------------------ state */
static tear_shm_t g_default_shm = {
    .magic        = TEAR_SHM_MAGIC,
    .realtime_ns  = TEAR_DEFAULT_EPOCH_NS,
    .epoch_ns     = TEAR_DEFAULT_EPOCH_NS,
    .mono_base_ns = TEAR_DEFAULT_MONO_NS,
    .rng_counter  = 0,
    .seed         = TEAR_DEFAULT_SEED,
    .mode         = TEAR_MODE_PATCH,
    .timer_mode   = TEAR_TIMER_OFF,
    .vpid         = 4242,
    .vppid        = 4241,
    .vpid_alloc   = 4243,
    .vtid_alloc   = 1,
};
static volatile tear_shm_t *g_shm = &g_default_shm;
static int64_t g_real_start_ft;
static DWORD g_ncpu;
static uint16_t g_switch_port;
static uint16_t g_udp_switch_port;
static uint16_t g_link_port;
static int g_net_strict;
#define MAX_ALLOW_PORTS 32
static uint16_t g_allow_ports[MAX_ALLOW_PORTS];
static int g_nallow_ports;
static wchar_t g_data_dir_nt[MAX_PATH];
static size_t g_data_dir_nt_len;
static wchar_t g_data_dir_long_nt[MAX_PATH];
static size_t g_data_dir_long_nt_len;
static wchar_t g_shared_dir_nt[MAX_PATH];
static size_t g_shared_dir_nt_len;
static wchar_t g_shared_dir_long_nt[MAX_PATH];
static size_t g_shared_dir_long_nt_len;
static wchar_t g_shm_path_nt[MAX_PATH];
static size_t g_shm_path_nt_len;
static wchar_t g_shm_path_long_nt[MAX_PATH];
static size_t g_shm_path_long_nt_len;
static volatile LONG g_shm_pwrite_epoch_seen;
static char *g_dll_path = NULL;
static wchar_t g_hostname[64] = L"tear-node";
static wchar_t g_username[64] = L"tear";

static DWORD g_real_pid;
static DWORD g_real_ppid;
static DWORD g_main_real_tid;
static DWORD g_my_vpid = 4242;
static DWORD g_my_vppid = 4241;
enum { PID_SMART = 0, PID_UNIQUE = 1, PID_LEGACY = 2 };
static int g_pid_mode = PID_SMART;
static int g_ossl_shared_stream = 0;
static int g_sort_dir = 1;
static int g_pin_threads = 0;
static int g_single_worker = 0;
static char g_unix_switch[108] = "";
static int g_net_passthrough_ext = 0;

enum { TIMER_OFF = 0, TIMER_AUTO = 1, TIMER_MANUAL = 2 };
static int g_timer_mode = TIMER_OFF;
static int g_timer_all_threads = 0;

static wchar_t g_diag_log[MAX_PATH];
static int g_diag_pid = 0;

enum { G_TIME, G_RAND, G_ID, G_PID, G_TID, G_SYS, G_FS, G_NET, G_PROC, G_LOAD, G_OSSL, G_MATH, G_TIMER, G_HEAP, G_SW, G_COUNT };
static const char *g_group_names[G_COUNT] = {
    "time","rand","id","pid","tid","sys","fs","net","proc","load","ossl","math","timer","heap","sw"
};
static int g_group_on[G_COUNT] = {1,1,1,1,0,1,1,1,1,1,0,1,0,0,0};

#define MAX_HOOKS 256
static volatile LONG64 g_calls[MAX_HOOKS];
#define COUNT(i) InterlockedIncrement64(&g_calls[i])

static __inline DWORD real_tid(void) {
    return (DWORD)(ULONG_PTR)((PULONG_PTR)NtCurrentTeb())[9];
}
static __inline DWORD real_pid_teb(void) {
    return (DWORD)(ULONG_PTR)((PULONG_PTR)NtCurrentTeb())[8];
}

/* ------------------------------------------------------------------ safe env readers */
/* Check whether a UTF-16 env var is set to a non-empty value without copying its contents. */
static int env_is_nonempty_w(const wchar_t *name) {
    return GetEnvironmentVariableW(name, NULL, 0) > 1;
}

/* Read a UTF-16 env var into a fixed buffer. On missing, empty, or truncated (n >= cap),
 * explicitly NUL-terminates buf[0] = 0 and returns 0. */
static DWORD env_read_w(const wchar_t *name, wchar_t *buf, DWORD cap) {
    if (!buf || cap == 0) return 0;
    buf[0] = 0;
    DWORD n = GetEnvironmentVariableW(name, buf, cap);
    if (n == 0 || n >= cap) {
        buf[0] = 0;
        return 0;
    }
    buf[n] = 0;
    return n;
}

/* Read an ANSI env var into a fixed buffer. On missing, empty, or truncated (n >= cap),
 * explicitly NUL-terminates buf[0] = 0 and returns 0. */
static DWORD env_read_a(const char *name, char *buf, DWORD cap) {
    if (!buf || cap == 0) return 0;
    buf[0] = 0;
    DWORD n = GetEnvironmentVariableA(name, buf, cap);
    if (n == 0 || n >= cap) {
        buf[0] = 0;
        return 0;
    }
    buf[n] = 0;
    return n;
}

/* Read a UTF-16 env var of arbitrary length without truncation.
 * Fast-paths through stack_buf[stack_cap]; falls back to HeapAlloc on truncation.
 * Sets *heap_out = 1 iff the returned pointer must be freed with HeapFree(GetProcessHeap(), 0, p). */
static wchar_t *env_read_w_dyn(const wchar_t *name, wchar_t *stack_buf, DWORD stack_cap,
                               DWORD *out_len, int *heap_out) {
    if (out_len) *out_len = 0;
    if (heap_out) *heap_out = 0;
    DWORD n = 0;
    if (stack_buf && stack_cap > 0) {
        stack_buf[0] = 0;
        n = GetEnvironmentVariableW(name, stack_buf, stack_cap);
        if (n == 0) {
            stack_buf[0] = 0;
            return NULL;
        }
        if (n < stack_cap) {
            stack_buf[n] = 0;
            if (out_len) *out_len = n;
            return stack_buf;
        }
        stack_buf[0] = 0;
    } else {
        n = GetEnvironmentVariableW(name, NULL, 0);
        if (n <= 1) return NULL;
    }
    HANDLE heap = GetProcessHeap();
    if (!heap) return NULL;
    for (int attempt = 0; attempt < 4; attempt++) {
        if (n > 65536) return NULL;
        wchar_t *p = (wchar_t *)HeapAlloc(heap, 0, (size_t)n * sizeof(wchar_t));
        if (!p) return NULL;
        DWORD n2 = GetEnvironmentVariableW(name, p, n);
        if (n2 == 0) {
            HeapFree(heap, 0, p);
            return NULL;
        }
        if (n2 < n) {
            p[n2] = 0;
            if (out_len) *out_len = n2;
            if (heap_out) *heap_out = 1;
            return p;
        }
        HeapFree(heap, 0, p);
        n = n2;
    }
    return NULL;
}

/* ------------------------------------------------------------------ forensic diag logger */
static void diag_write(const char *msg) {
    if (!g_diag_log[0]) return;
    HANDLE f = CreateFileW(g_diag_log, FILE_APPEND_DATA, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (f == INVALID_HANDLE_VALUE) return;
    DWORD w;
    WriteFile(f, msg, (DWORD)strlen(msg), &w, NULL);
    CloseHandle(f);
}

static void format_addr(const void *addr, char *out, size_t cap) {
    HMODULE mod = NULL;
    if (addr && GetModuleHandleExW(GET_MODULE_HANDLE_EX_FLAG_FROM_ADDRESS | GET_MODULE_HANDLE_EX_FLAG_UNCHANGED_REFCOUNT,
                                   (LPCWSTR)addr, &mod) && mod) {
        wchar_t path[MAX_PATH];
        if (GetModuleFileNameW(mod, path, MAX_PATH)) {
            const wchar_t *base = wcsrchr(path, L'\\');
            char nameA[64];
            WideCharToMultiByte(CP_UTF8, 0, base ? base + 1 : path, -1, nameA, 64, NULL, NULL);
            _snprintf(out, cap, "%s+0x%llx", nameA, (unsigned long long)((uintptr_t)addr - (uintptr_t)mod));
            return;
        }
    }
    _snprintf(out, cap, "%p", addr);
}

static LONG WINAPI diag_veh(PEXCEPTION_POINTERS ep) {
    if (!ep || !ep->ExceptionRecord) return EXCEPTION_CONTINUE_SEARCH;
    DWORD code = ep->ExceptionRecord->ExceptionCode;
    if (code < 0x80000000U) return EXCEPTION_CONTINUE_SEARCH;
    char where[128], msg[512];
    format_addr(ep->ExceptionRecord->ExceptionAddress, where, sizeof where);
    unsigned long long info0 = ep->ExceptionRecord->NumberParameters > 0 ? (unsigned long long)ep->ExceptionRecord->ExceptionInformation[0] : 0;
    unsigned long long info1 = ep->ExceptionRecord->NumberParameters > 1 ? (unsigned long long)ep->ExceptionRecord->ExceptionInformation[1] : 0;
    _snprintf(msg, sizeof msg, "[VEH pid=%lu vpid=%lu tid=%lu code=0x%08lx at=%s info0=0x%llx info1=0x%llx]\n",
              g_real_pid, g_my_vpid, real_tid(), code, where, info0, info1);
    diag_write(msg);
    return EXCEPTION_CONTINUE_SEARCH;
}

/* ------------------------------------------------------------------ system IPC DLL range table */
#define MAX_SYS_MODS 16
static struct { uintptr_t lo, hi; } g_sys_mods[MAX_SYS_MODS];
static volatile LONG g_nsys_mods = 0;
static const wchar_t *g_sys_ipc_dlls[] = {
    L"ntdll.dll", L"kernelbase.dll", L"rpcrt4.dll", L"cryptsp.dll", L"rsaenh.dll",
    L"sechost.dll", L"combase.dll", L"user32.dll", L"imm32.dll", L"sspicli.dll", L"bcrypt.dll"
};

static void refresh_sys_mods(void) {
    LONG n = 0;
    for (size_t i = 0; i < sizeof(g_sys_ipc_dlls) / sizeof(g_sys_ipc_dlls[0]) && n < MAX_SYS_MODS; i++) {
        HMODULE m = GetModuleHandleW(g_sys_ipc_dlls[i]);
        if (!m) continue;
        const IMAGE_DOS_HEADER *dos = (const IMAGE_DOS_HEADER *)m;
        if (dos->e_magic != IMAGE_DOS_SIGNATURE) continue;
        const IMAGE_NT_HEADERS *nt = (const IMAGE_NT_HEADERS *)((const uint8_t *)m + dos->e_lfanew);
        if (nt->Signature != IMAGE_NT_SIGNATURE) continue;
        g_sys_mods[n].lo = (uintptr_t)m;
        g_sys_mods[n].hi = (uintptr_t)m + nt->OptionalHeader.SizeOfImage;
        n++;
    }
    InterlockedExchange(&g_nsys_mods, n);
}

static __inline int is_sys_ipc_caller(const void *ret_addr) {
    uintptr_t a = (uintptr_t)ret_addr;
    LONG n = g_nsys_mods;
    for (LONG i = 0; i < n; i++) {
        if (a >= g_sys_mods[i].lo && a < g_sys_mods[i].hi) return 1;
    }
    return 0;
}

/* ------------------------------------------------------------------ virtual physics */
static __inline int is_passthrough_mode(void) { return g_shm->mode == TEAR_MODE_PASSTHROUGH; }
static __inline int is_main_thread_win(void) { return (g_main_real_tid == 0 || real_tid() == g_main_real_tid) ? 1 : 0; }
static __inline void bump_main_rt_clk(void) {
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_libc_clock);
    if (is_main_thread_win()) InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_main_realtime_clock);
}
static __inline uint64_t v_unix_ns(void) { return *(volatile uint64_t *)&g_shm->realtime_ns; }
static volatile LONG g_mono_seen_trial_gen = 0;
static volatile LONG64 g_mono_trial_offset_ns = 0;
static volatile LONG64 g_mono_high_water_ns = 0;
static volatile LONG64 g_mono_spin_offset_ns = 0;
static __declspec(thread) uint64_t t_last_mono_ep = 0;
static __declspec(thread) uint64_t t_last_mono_rt = 0;
static __declspec(thread) uint64_t t_mono_spin_reads = 0;
static __inline uint64_t v_mono_ns(void) {
    uint64_t rt = v_unix_ns();
    uint64_t ep = *(volatile uint64_t *)&g_shm->epoch_ns;
    LONG tgen = InterlockedCompareExchange((volatile LONG *)&g_shm->trial_gen, 0, 0);
    LONG seen = InterlockedCompareExchange(&g_mono_seen_trial_gen, 0, 0);
    if (tgen != seen) {
        if (InterlockedCompareExchange(&g_mono_seen_trial_gen, tgen, seen) == seen) {
            LONG64 hw = InterlockedCompareExchange64(&g_mono_high_water_ns, 0, 0);
            InterlockedExchange64(&g_mono_trial_offset_ns, hw);
            InterlockedExchange64(&g_mono_spin_offset_ns, 0);
        }
    }
    uint64_t base = (uint64_t)InterlockedCompareExchange64(&g_mono_trial_offset_ns, 0, 0);
    if (ep != t_last_mono_ep) {
        t_last_mono_ep = ep;
        t_last_mono_rt = rt;
        t_mono_spin_reads = 0;
    } else if (rt != t_last_mono_rt) {
        t_last_mono_rt = rt;
        t_mono_spin_reads = 0;
        uint64_t base_now = g_shm->mono_base_ns + base + (rt >= ep ? (rt - ep) : 0ULL);
        if (base_now >= (uint64_t)InterlockedCompareExchange64(&g_mono_high_water_ns, 0, 0)) {
            InterlockedExchange64(&g_mono_spin_offset_ns, 0);
        }
    }
    uint64_t sr = ++t_mono_spin_reads;
    uint64_t spin_off = (uint64_t)InterlockedCompareExchange64(&g_mono_spin_offset_ns, 0, 0);
    if (sr > 32768) {
        /* Break out of JSC JSRunLoopTimer::Manager 1-ULP IEEE-754 double boundary spin
         * (e.g. 1.1 + 0.1 = 1.2 + 2^-52 > 1.2, truncated to 0ns by Bun's int64 timer wheel)
         * without mutating g_shm->realtime_ns. */
        t_mono_spin_reads = 0;
        spin_off = (uint64_t)InterlockedAdd64(&g_mono_spin_offset_ns, 1000LL);
    }
    uint64_t cur = g_shm->mono_base_ns + base + (rt >= ep ? (rt - ep) : 0ULL) + spin_off;
    for (;;) {
        LONG64 hw = InterlockedCompareExchange64(&g_mono_high_water_ns, 0, 0);
        if ((uint64_t)hw >= cur) return (uint64_t)hw;
        if (InterlockedCompareExchange64(&g_mono_high_water_ns, (LONG64)cur, hw) == hw) return cur;
    }
}
static __inline int64_t v_ft(void) { return (int64_t)(v_unix_ns() / 100) + FT_UNIX_OFFSET; }
static __inline int64_t v_epoch_ft(void) { return (int64_t)(g_shm->epoch_ns / 100) + FT_UNIX_OFFSET; }
static __inline void put_ft(void *p, int64_t ft) { memcpy(p, &ft, 8); }
static __inline void advance_vclock_ns(uint64_t delta_ns) {
    if (!delta_ns) return;
    InterlockedAdd64((volatile LONG64 *)&g_shm->realtime_ns, (LONG64)delta_ns);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_timer_advances);
}

static uint64_t splitmix64(uint64_t seed, uint64_t idx) {
    uint64_t z = seed + (idx + 1) * 0x9e3779b97f4a7c15ULL;
    z = (z ^ (z >> 30)) * 0xbf58476d1ce4e5b9ULL;
    z = (z ^ (z >> 27)) * 0x94d049bb133111ebULL;
    return z ^ (z >> 31);
}
static __declspec(thread) uint64_t t_bg_rng_idx;
static void fill_random(void *buf, size_t len) {
    uint8_t *out = (uint8_t *)buf;
    size_t pos = 0;
    int is_bg = (g_main_real_tid != 0 && real_tid() != g_main_real_tid);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_libc_rand);
    if (!is_bg) InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_main_rand);
    uint32_t slot = g_shm->active_slot;
    while (pos < len) {
        uint64_t seed;
        uint64_t idx;
        if (is_bg) {
            seed = g_shm->seed ^ 0x4247544852454144ULL;
            idx = t_bg_rng_idx++;
        } else if (slot > 0 && slot <= TEAR_SHM_MAX_SLOTS) {
            seed = g_shm->slots[slot - 1].seed;
            idx = (uint64_t)InterlockedIncrement64((volatile LONG64 *)&g_shm->slots[slot - 1].rng_counter) - 1;
        } else {
            seed = g_shm->seed;
            idx = (uint64_t)InterlockedIncrement64((volatile LONG64 *)&g_shm->rng_counter) - 1;
        }
        uint64_t w = splitmix64(seed, idx);
        size_t n = len - pos < 8 ? len - pos : 8;
        memcpy(out + pos, &w, n);
        pos += n;
    }
}
static void fill_priv_random(void *buf, size_t len) {
    if (g_ossl_shared_stream) { fill_random(buf, len); return; }
    uint8_t *out = (uint8_t *)buf;
    size_t pos = 0;
    uint64_t pseed = g_shm->seed ^ 0x5052495652414e44ULL;
    while (pos < len) {
        uint64_t idx = (uint64_t)InterlockedIncrement64((volatile LONG64 *)&g_shm->priv_rng_counter) - 1;
        uint64_t w = splitmix64(pseed, idx);
        size_t n = len - pos < 8 ? len - pos : 8;
        memcpy(out + pos, &w, n);
        pos += n;
    }
}

/* real-timestamp -> virtual-timestamp map */
#define FTMAP_SIZE 8192
#define MAP_MAX_PROBES 64
static struct { int64_t real, virt; } g_ftmap[FTMAP_SIZE];
static uint32_t g_ftmap_trial_gen = 0;
static SRWLOCK g_ftmap_lock = SRWLOCK_INIT;
static int64_t map_ft(int64_t real) {
    if (real <= 0) return real;
    if (real < g_real_start_ft) return v_epoch_ft() - 864000000000LL;
    uint64_t h0 = ((uint64_t)real * 0x9e3779b97f4a7c15ULL) >> 51;
    uint64_t h = h0;
    int64_t out = 0;
    int found = 0;
    uint32_t tgen = (uint32_t)InterlockedCompareExchange((volatile LONG *)&g_shm->trial_gen, 0, 0);
    AcquireSRWLockExclusive(&g_ftmap_lock);
    if (tgen != g_ftmap_trial_gen) {
        ZeroMemory(g_ftmap, sizeof g_ftmap);
        g_ftmap_trial_gen = tgen;
    }
    for (int n = 0; n < MAP_MAX_PROBES; n++, h = (h + 1) & (FTMAP_SIZE - 1)) {
        if (g_ftmap[h].real == real) { out = g_ftmap[h].virt; found = 1; break; }
        if (g_ftmap[h].real == 0) { g_ftmap[h].real = real; g_ftmap[h].virt = out = v_ft(); found = 1; break; }
    }
    if (!found) {
        g_ftmap[h0].real = real;
        g_ftmap[h0].virt = out = v_ft();
    }
    ReleaseSRWLockExclusive(&g_ftmap_lock);
    return out;
}
static void map_ft_at(uint8_t *p) { int64_t t; memcpy(&t, p, 8); t = map_ft(t); memcpy(p, &t, 8); }
static void map_4ft(uint8_t *p) { for (int i = 0; i < 4; i++) map_ft_at(p + 8 * i); }

#define WMAP_SIZE 4096
static struct { uint64_t ino; int64_t atime; int64_t mtime; int64_t ctime; } g_wmap[WMAP_SIZE];
static uint32_t g_wmap_trial_gen = 0;
static SRWLOCK g_wmap_lock = SRWLOCK_INIT;
static volatile LONG g_wmap_used;
static void sync_wmap_trial_gen_locked(void) {
    uint32_t tgen = (uint32_t)InterlockedCompareExchange((volatile LONG *)&g_shm->trial_gen, 0, 0);
    if (tgen != g_wmap_trial_gen) {
        ZeroMemory(g_wmap, sizeof g_wmap);
        g_wmap_trial_gen = tgen;
        InterlockedExchange(&g_wmap_used, 0);
    }
}
static void wmap_put(uint64_t ino, int64_t vft) {
    uint64_t h0 = (ino * 0x9e3779b97f4a7c15ULL) >> 52;
    uint64_t h = h0;
    int placed = 0;
    AcquireSRWLockExclusive(&g_wmap_lock);
    sync_wmap_trial_gen_locked();
    for (int n = 0; n < MAP_MAX_PROBES; n++, h = (h + 1) & (WMAP_SIZE - 1)) {
        if (g_wmap[h].ino == ino || g_wmap[h].ino == 0) {
            g_wmap[h].ino = ino;
            g_wmap[h].mtime = vft;
            g_wmap[h].ctime = vft;
            placed = 1;
            break;
        }
    }
    if (!placed) {
        g_wmap[h0].ino = ino;
        g_wmap[h0].atime = 0;
        g_wmap[h0].mtime = vft;
        g_wmap[h0].ctime = vft;
    }
    InterlockedExchange(&g_wmap_used, 1);
    ReleaseSRWLockExclusive(&g_wmap_lock);
}
static void wmap_put_utimes(uint64_t ino, int64_t atime, int64_t mtime, int64_t ctime) {
    uint64_t h0 = (ino * 0x9e3779b97f4a7c15ULL) >> 52;
    uint64_t h = h0;
    int placed = 0;
    AcquireSRWLockExclusive(&g_wmap_lock);
    sync_wmap_trial_gen_locked();
    for (int n = 0; n < MAP_MAX_PROBES; n++, h = (h + 1) & (WMAP_SIZE - 1)) {
        if (g_wmap[h].ino == ino || g_wmap[h].ino == 0) {
            g_wmap[h].ino = ino;
            if (atime > 0) g_wmap[h].atime = atime;
            if (mtime > 0) g_wmap[h].mtime = mtime;
            if (ctime > 0) g_wmap[h].ctime = ctime;
            placed = 1;
            break;
        }
    }
    if (!placed) {
        g_wmap[h0].ino = ino;
        g_wmap[h0].atime = atime > 0 ? atime : 0;
        g_wmap[h0].mtime = mtime > 0 ? mtime : 0;
        g_wmap[h0].ctime = ctime > 0 ? ctime : 0;
    }
    InterlockedExchange(&g_wmap_used, 1);
    ReleaseSRWLockExclusive(&g_wmap_lock);
}
static void apply_written(uint8_t *p, uint64_t ino) {
    if (!g_wmap_used || !ino) return;
    int64_t at = 0, mt = 0, ct = 0;
    uint64_t h = (ino * 0x9e3779b97f4a7c15ULL) >> 52;
    uint32_t tgen = (uint32_t)InterlockedCompareExchange((volatile LONG *)&g_shm->trial_gen, 0, 0);
    AcquireSRWLockShared(&g_wmap_lock);
    if (tgen == g_wmap_trial_gen) {
        for (int n = 0; n < MAP_MAX_PROBES; n++, h = (h + 1) & (WMAP_SIZE - 1)) {
            if (g_wmap[h].ino == ino) { at = g_wmap[h].atime; mt = g_wmap[h].mtime; ct = g_wmap[h].ctime; break; }
            if (g_wmap[h].ino == 0) break;
        }
    }
    ReleaseSRWLockShared(&g_wmap_lock);
    /* FILE_BASIC_INFORMATION layout: +0 Creation, +8 LastAccess, +16 LastWrite, +24 Change */
    if (at) memcpy(p + 8, &at, 8);
    if (mt) memcpy(p + 16, &mt, 8);
    if (ct) memcpy(p + 24, &ct, 8);
}

static uint64_t fnv1a_w(const wchar_t *s, size_t n) {
    uint64_t h = 14695981039346656037ULL;
    for (size_t i = 0; i < n; i++) {
        wchar_t c = s[i];
        if (c >= L'A' && c <= L'Z') c = (wchar_t)(c + 32);
        if (c == L'/') c = L'\\';
        h = (h ^ (uint16_t)c) * 1099511628211ULL;
    }
    return h;
}

/* Normalize a Win32/NT path to lowercase backslash without drive prefix (matches FileNameInformation) */
static size_t norm_nt_path(const wchar_t *src, size_t src_len, wchar_t *dst, size_t cap) {
    if (!src || !src_len || cap < 2) { if (cap) dst[0] = 0; return 0; }
    /* Strip \??\X: or \\?\X: or X: */
    if (src_len >= 6 && (src[0] == L'\\') && (src[1] == L'?' || src[1] == L'\\') &&
        src[2] == L'?' && src[3] == L'\\' && src[5] == L':') {
        src += 6; src_len -= 6;
    } else if (src_len >= 2 && src[1] == L':') {
        src += 2; src_len -= 2;
    }
    while (src_len > 1 && (src[src_len - 1] == L'\\' || src[src_len - 1] == L'/')) src_len--;
    size_t out = 0;
    for (size_t i = 0; i < src_len && out + 1 < cap; i++) {
        wchar_t c = src[i];
        if (c >= L'A' && c <= L'Z') c = (wchar_t)(c + 32);
        if (c == L'/') c = L'\\';
        if (c == L'\\' && out > 0 && dst[out - 1] == L'\\') continue;
        dst[out++] = c;
    }
    dst[out] = 0;
    return out;
}

static int path_starts_with_dir(const wchar_t *path, size_t plen, const wchar_t *dir, size_t dlen) {
    if (!dlen || plen < dlen) return 0;
    if (memcmp(path, dir, dlen * sizeof(wchar_t)) != 0) return 0;
    return plen == dlen || path[dlen] == L'\\';
}

/* Canonical 52-bit base path hash (replaces TEAR_DATA_DIR -> \tear\data, TEAR_SHARED_DIR -> \tear\shared) */
static uint64_t canonical_base_ino(const wchar_t *nt_path, size_t nt_len) {
    wchar_t canon[MAX_PATH * 2];
    const wchar_t *p = nt_path;
    size_t n = nt_len;
    size_t match_len = 0;
    const wchar_t *pfx = NULL;
    size_t pl = 0;
    if (g_shared_dir_nt_len && path_starts_with_dir(nt_path, nt_len, g_shared_dir_nt, g_shared_dir_nt_len)) {
        pfx = L"\\tear\\shared"; pl = 12; match_len = g_shared_dir_nt_len;
    } else if (g_shared_dir_long_nt_len && path_starts_with_dir(nt_path, nt_len, g_shared_dir_long_nt, g_shared_dir_long_nt_len)) {
        pfx = L"\\tear\\shared"; pl = 12; match_len = g_shared_dir_long_nt_len;
    } else if (g_data_dir_nt_len && path_starts_with_dir(nt_path, nt_len, g_data_dir_nt, g_data_dir_nt_len)) {
        pfx = L"\\tear\\data"; pl = 10; match_len = g_data_dir_nt_len;
    } else if (g_data_dir_long_nt_len && path_starts_with_dir(nt_path, nt_len, g_data_dir_long_nt, g_data_dir_long_nt_len)) {
        pfx = L"\\tear\\data"; pl = 10; match_len = g_data_dir_long_nt_len;
    }
    if (pfx) {
        size_t rem = nt_len - match_len;
        if (pl + rem < sizeof(canon) / sizeof(canon[0])) {
            memcpy(canon, pfx, pl * sizeof(wchar_t));
            memcpy(canon + pl, nt_path + match_len, rem * sizeof(wchar_t));
            p = canon; n = pl + rem;
        }
    }
    uint64_t ino = fnv1a_w(p, n) & 0x000fffffffffffffULL;
    return ino == 0 ? 1ULL : ino;
}

/* Per-path file-ID generation table + TEAR_SHM->trial_gen (prevents warm SQLite / rename collisions) */
#define MAX_PATH_GENS 4096
typedef struct {
    uint64_t path_hash;
    uint32_t gen;
    uint32_t used;
} tear_path_gen_t;
static tear_path_gen_t g_path_gens[MAX_PATH_GENS];
static uint32_t g_last_seen_trial_gen = 0;
static SRWLOCK g_ino_lock = SRWLOCK_INIT;

static void sync_trial_gen_locked(void) {
    uint32_t tgen = (uint32_t)InterlockedCompareExchange((volatile LONG *)&g_shm->trial_gen, 0, 0);
    if (tgen != g_last_seen_trial_gen) {
        ZeroMemory(g_path_gens, sizeof g_path_gens);
        g_last_seen_trial_gen = tgen;
    }
}

static uint32_t lookup_path_gen_locked(uint64_t base_pino) {
    uint32_t h = (uint32_t)(base_pino ^ (base_pino >> 32));
    for (uint32_t probe = 0; probe < 64; probe++) {
        tear_path_gen_t *e = &g_path_gens[(h + probe) & (MAX_PATH_GENS - 1)];
        if (!e->used) return 0;
        if (e->path_hash == base_pino) return e->gen;
    }
    return 0;
}

static void bump_path_gen_base(uint64_t base_pino) {
    if (!base_pino) return;
    AcquireSRWLockExclusive(&g_ino_lock);
    sync_trial_gen_locked();
    uint32_t h = (uint32_t)(base_pino ^ (base_pino >> 32));
    tear_path_gen_t *empty = NULL;
    for (uint32_t probe = 0; probe < 64; probe++) {
        tear_path_gen_t *e = &g_path_gens[(h + probe) & (MAX_PATH_GENS - 1)];
        if (!e->used) { empty = e; break; }
        if (e->path_hash == base_pino) {
            e->gen++;
            ReleaseSRWLockExclusive(&g_ino_lock);
            return;
        }
    }
    tear_path_gen_t *slot = empty ? empty : &g_path_gens[h & (MAX_PATH_GENS - 1)];
    slot->used = 1;
    slot->path_hash = base_pino;
    slot->gen = 1;
    ReleaseSRWLockExclusive(&g_ino_lock);
}

static uint64_t compute_virt_ino(uint64_t base_pino) {
    if (!base_pino) return 1ULL;
    AcquireSRWLockExclusive(&g_ino_lock);
    sync_trial_gen_locked();
    uint32_t tgen = g_last_seen_trial_gen;
    uint32_t pgen = lookup_path_gen_locked(base_pino);
    ReleaseSRWLockExclusive(&g_ino_lock);
    if (tgen == 0 && pgen == 0) return base_pino;
    uint64_t mix_seed = base_pino ^ ((uint64_t)tgen * 0x9e3779b97f4a7c15ULL);
    uint64_t h = splitmix64(mix_seed, (uint64_t)pgen + 1ULL);
    uint64_t ino = h & 0x000fffffffffffffULL;
    return ino == 0 ? 1ULL : ino;
}

static void bump_path_gen_win(const wchar_t *path) {
    if (!path || !path[0]) return;
    wchar_t full[MAX_PATH * 2];
    DWORD flen = GetFullPathNameW(path, MAX_PATH * 2, full, NULL);
    wchar_t norm[MAX_PATH * 2];
    size_t n = norm_nt_path(flen ? full : path, flen ? (size_t)flen : wcslen(path), norm, MAX_PATH * 2);
    if (n) bump_path_gen_base(canonical_base_ino(norm, n));
}

/* ------------------------------------------------------------------ hook table */
typedef struct {
    const wchar_t *dll;   /* NULL = main executable */
    const char *name;
    void **real;
    void *mine;
    int group;
    int state;            /* 0 pending, 1 attached, 2 missing export, 3 duplicate target, 4 failed */
} hook_t;

#define DECL(ret, name, args) \
    typedef ret (WINAPI *name##_t) args; static name##_t Real_##name; static ret WINAPI My_##name args

enum {
    H_NtQuerySystemTime, H_RtlGetSystemTimePrecise, H_RtlQueryPerformanceCounter, H_RtlQueryPerformanceFrequency,
    H_NtQueryPerformanceCounter, H_NtGetTickCount, H_GetSystemTimeAsFileTime, H_GetSystemTimePreciseAsFileTime,
    H_GetSystemTime, H_GetLocalTime, H_GetTickCount, H_GetTickCount64, H_QueryUnbiasedInterruptTime,
    H_QueryUnbiasedInterruptTimePrecise, H_QueryInterruptTime, H_QueryInterruptTimePrecise,
    H_QueryPerformanceCounter, H_QueryPerformanceFrequency, H_timeGetTime, H_clock, H_GetSystemTimes, H_GetProcessTimes,
    H_BCryptGenRandom, H_ProcessPrng, H_SystemFunction036, H_CryptGenRandom, H_UuidCreate,
    H_GetComputerNameExW, H_GetComputerNameExA, H_GetComputerNameW, H_GetComputerNameA, H_gethostname,
    H_GetHostNameW, H_GetUserNameW, H_GetUserNameA, H_GetUserProfileDirectoryW, H_GetCurrentProcessId, H_NtQueryInformationProcess, H_getpid,
    H_GetCurrentThreadId, H_GetSystemInfo, H_GetNativeSystemInfo, H_GetActiveProcessorCount, H_GetMaximumProcessorCount,
    H_GetProcessAffinityMask, H_GetLogicalProcessorInformation, H_GetLogicalProcessorInformationEx,
    H_NtQuerySystemInformation, H_GlobalMemoryStatusEx, H_K32GetProcessMemoryInfo,
    H_NtQueryInformationFile, H_NtQueryInformationByName, H_NtQueryAttributesFile, H_NtQueryFullAttributesFile,
    H_NtQueryDirectoryFile, H_NtQueryDirectoryFileEx, H_GetTempFileNameW, H_GetTempFileNameA,
    H_NtSetInformationFile, H_DeleteFileW, H_MoveFileExW, H_GetDiskFreeSpaceExW, H_GetDiskFreeSpaceExA,
    H_socket, H_WSASocketW, H_closesocket, H_bind, H_ioctlsocket, H_WSAEventSelect,
    H_setsockopt, H_getsockopt, H_getsockname, H_getpeername,
    H_CreateIoCompletionPort, H_SetFileCompletionNotificationModes,
    H_connect, H_WSAConnect, H_ConnectEx, H_WSAIoctl, H_WSAConnectByNameW, H_WSAConnectByNameA,
    H_sendto, H_WSASendTo, H_recvfrom, H_WSARecvFrom,
    H_getaddrinfo, H_GetAddrInfoW, H_GetAddrInfoExW, H_CreateProcessW, H_CreateProcessA, H_CreateProcessAsUserW, H_CreateProcessAsUserA, H_CreateProcessWithTokenW, H_CreateProcessWithLogonW, H_INJECT_FAIL, H_CHILD_SKIP, H_CreateThread, H_NtCreateThreadEx,
    H_SetThreadDescription, H_NtSetInformationThread, H_RtlWaitOnAddress, H_RtlWakeAddress, H_SINGLE_WORKER_PARKED, H_POOL_GATES, H_UNIX_BRIDGE_CONN, H_LdrLoadDll,
    H_RAND_bytes, H_RAND_priv_bytes, H_RAND_bytes_ex, H_RAND_priv_bytes_ex, H_NET_BLOCKED, H_NET_REDIRECTED,
    H_NtWriteFile, H_RegQueryValueExW, H_math,
    H_NtDelayExecution, H_GetQueuedCompletionStatus, H_GetQueuedCompletionStatusEx,
    H_CreateWaitableTimerW, H_CreateWaitableTimerExW, H_SetWaitableTimer, H_SetWaitableTimerEx,
    H_NtCreateTimer2, H_NtSetTimer2, H_NtCancelTimer2, H_CancelWaitableTimer, H_CloseHandle, H_WaitForSingleObject, H_WaitForSingleObjectEx, H_WaitForMultipleObjectsEx,
    H_WaitOnAddress, H_SetThreadpoolTimer, H_CreateTimerQueueTimer,
    H_ucrt_malloc, H_ucrt_free, H_ucrt_realloc, H_ucrt_calloc,
    H_COUNT
};

/* ---------- time ---------- */
DECL(NTSTATUS, NtQuerySystemTime, (PLARGE_INTEGER t)) {
    if (is_passthrough_mode()) return Real_NtQuerySystemTime(t);
    COUNT(H_NtQuerySystemTime); bump_main_rt_clk(); if (t) t->QuadPart = v_ft(); return 0;
}
DECL(LONGLONG, RtlGetSystemTimePrecise, (void)) {
    if (is_passthrough_mode()) return Real_RtlGetSystemTimePrecise();
    COUNT(H_RtlGetSystemTimePrecise); bump_main_rt_clk(); return v_ft();
}
/* libuv src/win/util.c asserts counter.QuadPart != 0; offset QPC by 1s (10M ticks at 10 MHz)
 * so relative deltas (performance.now(), process.uptime(), Instant::elapsed()) stay 0-based. */
#define TEAR_QPC_BOOT_OFFSET 10000000LL
DECL(BOOLEAN, RtlQueryPerformanceCounter, (PLARGE_INTEGER c)) {
    if (is_passthrough_mode()) return Real_RtlQueryPerformanceCounter(c);
    COUNT(H_RtlQueryPerformanceCounter); c->QuadPart = (LONGLONG)(v_mono_ns() / 100) + TEAR_QPC_BOOT_OFFSET; return TRUE;
}
DECL(BOOLEAN, RtlQueryPerformanceFrequency, (PLARGE_INTEGER f)) {
    if (is_passthrough_mode()) return Real_RtlQueryPerformanceFrequency(f);
    COUNT(H_RtlQueryPerformanceFrequency); f->QuadPart = 10000000; return TRUE;
}
DECL(NTSTATUS, NtQueryPerformanceCounter, (PLARGE_INTEGER c, PLARGE_INTEGER f)) {
    if (is_passthrough_mode()) return Real_NtQueryPerformanceCounter(c, f);
    COUNT(H_NtQueryPerformanceCounter);
    if (c) c->QuadPart = (LONGLONG)(v_mono_ns() / 100) + TEAR_QPC_BOOT_OFFSET;
    if (f) f->QuadPart = 10000000;
    return 0;
}
DECL(ULONG, NtGetTickCount, (void)) {
    if (is_passthrough_mode()) return Real_NtGetTickCount();
    COUNT(H_NtGetTickCount); return (ULONG)(v_mono_ns() / 1000000);
}
DECL(void, GetSystemTimeAsFileTime, (LPFILETIME ft)) {
    if (is_passthrough_mode()) { Real_GetSystemTimeAsFileTime(ft); return; }
    COUNT(H_GetSystemTimeAsFileTime); bump_main_rt_clk(); put_ft(ft, v_ft());
}
DECL(void, GetSystemTimePreciseAsFileTime, (LPFILETIME ft)) {
    if (is_passthrough_mode()) { Real_GetSystemTimePreciseAsFileTime(ft); return; }
    COUNT(H_GetSystemTimePreciseAsFileTime); bump_main_rt_clk(); put_ft(ft, v_ft());
}
DECL(void, GetSystemTime, (LPSYSTEMTIME st)) {
    if (is_passthrough_mode()) { Real_GetSystemTime(st); return; }
    FILETIME ft; COUNT(H_GetSystemTime); bump_main_rt_clk(); put_ft(&ft, v_ft()); FileTimeToSystemTime(&ft, st);
}
DECL(void, GetLocalTime, (LPSYSTEMTIME st)) {
    if (is_passthrough_mode()) { Real_GetLocalTime(st); return; }
    FILETIME ft; COUNT(H_GetLocalTime); bump_main_rt_clk(); put_ft(&ft, v_ft()); FileTimeToSystemTime(&ft, st);
}
DECL(DWORD, GetTickCount, (void)) {
    if (is_passthrough_mode()) return Real_GetTickCount();
    COUNT(H_GetTickCount); return (DWORD)(v_mono_ns() / 1000000);
}
DECL(ULONGLONG, GetTickCount64, (void)) {
    if (is_passthrough_mode()) return Real_GetTickCount64();
    COUNT(H_GetTickCount64); return v_mono_ns() / 1000000;
}
DECL(BOOL, QueryUnbiasedInterruptTime, (PULONGLONG t)) {
    if (is_passthrough_mode()) return Real_QueryUnbiasedInterruptTime(t);
    COUNT(H_QueryUnbiasedInterruptTime); *t = v_mono_ns() / 100; return TRUE;
}
DECL(void, QueryUnbiasedInterruptTimePrecise, (PULONGLONG t)) {
    if (is_passthrough_mode()) { Real_QueryUnbiasedInterruptTimePrecise(t); return; }
    COUNT(H_QueryUnbiasedInterruptTimePrecise); *t = v_mono_ns() / 100;
}
DECL(void, QueryInterruptTime, (PULONGLONG t)) {
    if (is_passthrough_mode()) { Real_QueryInterruptTime(t); return; }
    COUNT(H_QueryInterruptTime); *t = v_mono_ns() / 100;
}
DECL(void, QueryInterruptTimePrecise, (PULONGLONG t)) {
    if (is_passthrough_mode()) { Real_QueryInterruptTimePrecise(t); return; }
    COUNT(H_QueryInterruptTimePrecise); *t = v_mono_ns() / 100;
}
DECL(BOOL, QueryPerformanceCounter, (LARGE_INTEGER *c)) {
    if (is_passthrough_mode()) return Real_QueryPerformanceCounter(c);
    COUNT(H_QueryPerformanceCounter); c->QuadPart = (LONGLONG)(v_mono_ns() / 100) + TEAR_QPC_BOOT_OFFSET; return TRUE;
}
DECL(BOOL, QueryPerformanceFrequency, (LARGE_INTEGER *f)) {
    if (is_passthrough_mode()) return Real_QueryPerformanceFrequency(f);
    COUNT(H_QueryPerformanceFrequency); f->QuadPart = 10000000; return TRUE;
}
DECL(DWORD, timeGetTime, (void)) {
    if (is_passthrough_mode()) return Real_timeGetTime();
    COUNT(H_timeGetTime); return (DWORD)(v_mono_ns() / 1000000);
}
typedef long (__cdecl *clock_fn_t)(void);
static clock_fn_t Real_clock, Real_msvcrt_clock;
static long __cdecl My_clock(void) {
    if (is_passthrough_mode()) {
        if (Real_clock) return Real_clock();
        if (Real_msvcrt_clock) return Real_msvcrt_clock();
    }
    COUNT(H_clock);
    return (long)((v_unix_ns() - g_shm->epoch_ns) / 1000000ULL);
}

typedef BOOL (WINAPI *CompareObjectHandles_t)(HANDLE, HANDLE);
static int is_self_process(HANDLE h) {
    static CompareObjectHandles_t coh;
    if (h == GetCurrentProcess()) return 1;
    if (!coh) coh = (CompareObjectHandles_t)GetProcAddress(GetModuleHandleW(L"kernelbase.dll"), "CompareObjectHandles");
    return coh && coh(h, GetCurrentProcess());
}
DECL(BOOL, GetSystemTimes, (PFILETIME idle, PFILETIME kernel, PFILETIME user)) {
    if (is_passthrough_mode()) return Real_GetSystemTimes(idle, kernel, user);
    COUNT(H_GetSystemTimes);
    int64_t up = (int64_t)(v_mono_ns() / 100);
    if (idle) put_ft(idle, up); if (kernel) put_ft(kernel, up); if (user) put_ft(user, 0);
    return TRUE;
}
DECL(BOOL, GetProcessTimes, (HANDLE h, LPFILETIME c, LPFILETIME e, LPFILETIME k, LPFILETIME u)) {
    if (is_passthrough_mode()) return Real_GetProcessTimes(h, c, e, k, u);
    COUNT(H_GetProcessTimes);
    if (!is_self_process(h)) return Real_GetProcessTimes(h, c, e, k, u);
    put_ft(c, v_epoch_ft()); put_ft(e, 0); put_ft(k, 0); put_ft(u, 10000);
    return TRUE;
}

/* ---------- entropy ---------- */
DECL(NTSTATUS, BCryptGenRandom, (BCRYPT_ALG_HANDLE a, PUCHAR b, ULONG n, ULONG f)) {
    if (is_passthrough_mode()) return Real_BCryptGenRandom(a, b, n, f);
    COUNT(H_BCryptGenRandom); (void)a; (void)f; fill_random(b, n); return 0;
}
DECL(BOOL, ProcessPrng, (PBYTE b, SIZE_T n)) {
    if (is_passthrough_mode()) return Real_ProcessPrng(b, n);
    COUNT(H_ProcessPrng); fill_random(b, n); return TRUE;
}
DECL(BOOLEAN, SystemFunction036, (PVOID b, ULONG n)) {
    if (is_passthrough_mode()) return Real_SystemFunction036(b, n);
    COUNT(H_SystemFunction036); fill_random(b, n); return TRUE;
}
DECL(BOOL, CryptGenRandom, (HCRYPTPROV p, DWORD n, BYTE *b)) {
    if (is_passthrough_mode()) return Real_CryptGenRandom(p, n, b);
    COUNT(H_CryptGenRandom); (void)p; fill_random(b, n); return TRUE;
}
DECL(RPC_STATUS, UuidCreate, (UUID *u)) {
    if (is_passthrough_mode()) return Real_UuidCreate(u);
    COUNT(H_UuidCreate);
    uint8_t *b = (uint8_t *)u; fill_random(b, 16);
    u->Data3 = (unsigned short)((u->Data3 & 0x0fff) | 0x4000);
    b[8] = (uint8_t)((b[8] & 0x3f) | 0x80);
    return 0;
}

/* ---------- identity ---------- */
static BOOL put_name_w(const wchar_t *src, LPWSTR buf, LPDWORD size, int count_null_on_success) {
    DWORD len = (DWORD)wcslen(src);
    if (!size) { SetLastError(ERROR_INVALID_PARAMETER); return FALSE; }
    if (!buf || *size < len + 1) { *size = len + 1; SetLastError(ERROR_MORE_DATA); return FALSE; }
    memcpy(buf, src, (len + 1) * sizeof(wchar_t));
    *size = count_null_on_success ? len + 1 : len;
    return TRUE;
}
static BOOL put_name_a(const wchar_t *src, LPSTR buf, LPDWORD size, int count_null_on_success) {
    char tmp[64]; int len = WideCharToMultiByte(CP_ACP, 0, src, -1, tmp, sizeof tmp, NULL, NULL) - 1;
    if (!size) { SetLastError(ERROR_INVALID_PARAMETER); return FALSE; }
    if (!buf || *size < (DWORD)len + 1) { *size = len + 1; SetLastError(ERROR_MORE_DATA); return FALSE; }
    memcpy(buf, tmp, len + 1);
    *size = count_null_on_success ? len + 1 : len;
    return TRUE;
}
DECL(BOOL, GetComputerNameExW, (COMPUTER_NAME_FORMAT f, LPWSTR b, LPDWORD s)) {
    if (is_passthrough_mode()) return Real_GetComputerNameExW(f, b, s);
    COUNT(H_GetComputerNameExW);
    if (f == ComputerNameDnsDomain || f == ComputerNamePhysicalDnsDomain) return put_name_w(L"", b, s, 0);
    return put_name_w(g_hostname, b, s, 0);
}
DECL(BOOL, GetComputerNameExA, (COMPUTER_NAME_FORMAT f, LPSTR b, LPDWORD s)) {
    if (is_passthrough_mode()) return Real_GetComputerNameExA(f, b, s);
    COUNT(H_GetComputerNameExA);
    if (f == ComputerNameDnsDomain || f == ComputerNamePhysicalDnsDomain) return put_name_a(L"", b, s, 0);
    return put_name_a(g_hostname, b, s, 0);
}
DECL(BOOL, GetComputerNameW, (LPWSTR b, LPDWORD s)) { if (is_passthrough_mode()) return Real_GetComputerNameW(b, s); COUNT(H_GetComputerNameW); return put_name_w(g_hostname, b, s, 0); }
DECL(BOOL, GetComputerNameA, (LPSTR b, LPDWORD s)) { if (is_passthrough_mode()) return Real_GetComputerNameA(b, s); COUNT(H_GetComputerNameA); return put_name_a(g_hostname, b, s, 0); }
typedef int (WSAAPI *gethostname_t)(char *, int); static gethostname_t Real_gethostname;
static int WSAAPI My_gethostname(char *name, int len) {
    if (is_passthrough_mode()) return Real_gethostname(name, len);
    COUNT(H_gethostname);
    char tmp[64]; int n = WideCharToMultiByte(CP_ACP, 0, g_hostname, -1, tmp, sizeof tmp, NULL, NULL);
    if (!name || len < n) { WSASetLastError(WSAEFAULT); return SOCKET_ERROR; }
    memcpy(name, tmp, n); return 0;
}
typedef int (WSAAPI *GetHostNameW_t)(PWSTR, int); static GetHostNameW_t Real_GetHostNameW;
static int WSAAPI My_GetHostNameW(PWSTR name, int len) {
    if (is_passthrough_mode()) return Real_GetHostNameW(name, len);
    COUNT(H_GetHostNameW);
    int n = (int)wcslen(g_hostname) + 1;
    if (!name || len < n) { WSASetLastError(WSAEFAULT); return SOCKET_ERROR; }
    memcpy(name, g_hostname, n * sizeof(wchar_t)); return 0;
}
DECL(BOOL, GetUserNameW, (LPWSTR b, LPDWORD s)) { if (is_passthrough_mode()) return Real_GetUserNameW(b, s); COUNT(H_GetUserNameW); return put_name_w(g_username, b, s, 1); }
DECL(BOOL, GetUserNameA, (LPSTR b, LPDWORD s)) { if (is_passthrough_mode()) return Real_GetUserNameA(b, s); COUNT(H_GetUserNameA); return put_name_a(g_username, b, s, 1); }
DECL(BOOL, GetUserProfileDirectoryW, (HANDLE tok, LPWSTR b, LPDWORD s)) {
    if (is_passthrough_mode()) return Real_GetUserProfileDirectoryW(tok, b, s);
    COUNT(H_GetUserProfileDirectoryW);
    wchar_t stack_home[MAX_PATH];
    DWORD len = 0;
    int heap_alloc = 0;
    wchar_t *home = env_read_w_dyn(L"USERPROFILE", stack_home, MAX_PATH, &len, &heap_alloc);
    if (!home) {
        home = env_read_w_dyn(L"HOME", stack_home, MAX_PATH, &len, &heap_alloc);
    }
    if (home && len > 0 && s) {
        DWORD need = len + 1;
        if (!b || *s < need) {
            *s = need;
            if (heap_alloc) HeapFree(GetProcessHeap(), 0, home);
            SetLastError(ERROR_INSUFFICIENT_BUFFER);
            return FALSE;
        }
        memcpy(b, home, (size_t)need * sizeof(wchar_t));
        *s = need;
        if (heap_alloc) HeapFree(GetProcessHeap(), 0, home);
        return TRUE;
    }
    if (heap_alloc) HeapFree(GetProcessHeap(), 0, home);
    return Real_GetUserProfileDirectoryW(tok, b, s);
}

/* ---------- pid / tid ---------- */
static __declspec(thread) int t_in_diag;
DECL(DWORD, GetCurrentProcessId, (void)) {
    if (is_passthrough_mode()) return Real_GetCurrentProcessId();
    const void *caller = RET_ADDR();
    COUNT(H_GetCurrentProcessId);
    if (g_diag_pid && g_diag_log[0] && !t_in_diag) {
        t_in_diag = 1;
        char w[128], m[256];
        format_addr(caller, w, sizeof w);
        _snprintf(m, sizeof m, "[PID pid=%lu vpid=%lu caller=%s sys=%d]\n", g_real_pid, g_my_vpid, w, is_sys_ipc_caller(caller));
        diag_write(m);
        t_in_diag = 0;
    }
    if (g_pid_mode == PID_SMART && is_sys_ipc_caller(caller)) return g_real_pid;
    return g_my_vpid;
}
typedef int (__cdecl *getpid_fn_t)(void);
static getpid_fn_t Real__getpid, Real_msvcrt__getpid;
static int __cdecl My__getpid(void) {
    if (is_passthrough_mode()) return (int)g_real_pid;
    COUNT(H_getpid);
    return (int)g_my_vpid;
}

typedef struct { NTSTATUS ExitStatus; PVOID Peb; ULONG_PTR Affinity; LONG BasePriority; ULONG_PTR Pid; ULONG_PTR ParentPid; } PBI_;
DECL(NTSTATUS, NtQueryInformationProcess, (HANDLE h, ULONG cls, PVOID buf, ULONG len, PULONG ret)) {
    const void *caller = RET_ADDR();
    NTSTATUS st = Real_NtQueryInformationProcess(h, cls, buf, len, ret);
    if (is_passthrough_mode()) return st;
    if (NT_SUCCESS(st) && cls == 0 && (h == (HANDLE)(LONG_PTR)-1 || is_self_process(h)) && len >= sizeof(PBI_)) {
        if (g_diag_pid && g_diag_log[0] && !t_in_diag) {
            t_in_diag = 1;
            char w[128], m[256];
            format_addr(caller, w, sizeof w);
            _snprintf(m, sizeof m, "[NTQIP pid=%lu vpid=%lu caller=%s sys=%d]\n", g_real_pid, g_my_vpid, w, is_sys_ipc_caller(caller));
            diag_write(m);
            t_in_diag = 0;
        }
        if (g_pid_mode != PID_SMART || !is_sys_ipc_caller(caller)) {
            COUNT(H_NtQueryInformationProcess);
            ((PBI_ *)buf)->Pid = (ULONG_PTR)g_my_vpid;
            ((PBI_ *)buf)->ParentPid = (ULONG_PTR)g_my_vppid;
        }
    }
    return st;
}

static volatile LONG g_tid_real[1024];
static volatile LONG g_tid_n;
static __declspec(thread) DWORD t_vtid;
DECL(DWORD, GetCurrentThreadId, (void)) {
    if (is_passthrough_mode()) return Real_GetCurrentThreadId();
    COUNT(H_GetCurrentThreadId);
    if (t_vtid) return t_vtid;
    DWORD real = real_tid();
    LONG n = g_tid_n;
    for (LONG i = 0; i < n && i < 1024; i++) if ((DWORD)g_tid_real[i] == real) return t_vtid = (DWORD)(g_my_vpid + 4 + 4 * i);
    LONG slot = InterlockedIncrement(&g_tid_n) - 1;
    if (slot < 1024) g_tid_real[slot] = (LONG)real;
    return t_vtid = (DWORD)(g_my_vpid + 4 + 4 * slot);
}

/* ---------- sys (CPU, affinity, memory) ---------- */
DECL(void, GetSystemInfo, (LPSYSTEM_INFO si)) {
    if (is_passthrough_mode()) { Real_GetSystemInfo(si); return; }
    COUNT(H_GetSystemInfo); Real_GetSystemInfo(si);
    if (g_ncpu) { si->dwNumberOfProcessors = g_ncpu; si->dwActiveProcessorMask = ((DWORD_PTR)1 << g_ncpu) - 1; }
}
DECL(void, GetNativeSystemInfo, (LPSYSTEM_INFO si)) {
    if (is_passthrough_mode()) { Real_GetNativeSystemInfo(si); return; }
    COUNT(H_GetNativeSystemInfo); Real_GetNativeSystemInfo(si);
    if (g_ncpu) { si->dwNumberOfProcessors = g_ncpu; si->dwActiveProcessorMask = ((DWORD_PTR)1 << g_ncpu) - 1; }
}
DECL(DWORD, GetActiveProcessorCount, (WORD grp)) { if (is_passthrough_mode()) return Real_GetActiveProcessorCount(grp); COUNT(H_GetActiveProcessorCount); return g_ncpu ? g_ncpu : Real_GetActiveProcessorCount(grp); }
DECL(DWORD, GetMaximumProcessorCount, (WORD grp)) { if (is_passthrough_mode()) return Real_GetMaximumProcessorCount(grp); COUNT(H_GetMaximumProcessorCount); return g_ncpu ? g_ncpu : Real_GetMaximumProcessorCount(grp); }
DECL(BOOL, GetProcessAffinityMask, (HANDLE h, PDWORD_PTR procMask, PDWORD_PTR sysMask)) {
    if (is_passthrough_mode()) return Real_GetProcessAffinityMask(h, procMask, sysMask);
    COUNT(H_GetProcessAffinityMask);
    BOOL ok = Real_GetProcessAffinityMask(h, procMask, sysMask);
    if (ok && g_ncpu && is_self_process(h)) {
        DWORD_PTR m = ((DWORD_PTR)1 << g_ncpu) - 1;
        if (procMask) *procMask = m;
        if (sysMask) *sysMask = m;
    }
    return ok;
}
DECL(BOOL, GetLogicalProcessorInformation, (PSYSTEM_LOGICAL_PROCESSOR_INFORMATION buf, PDWORD len)) {
    if (is_passthrough_mode()) return Real_GetLogicalProcessorInformation(buf, len);
    COUNT(H_GetLogicalProcessorInformation);
    BOOL ok = Real_GetLogicalProcessorInformation(buf, len);
    if (ok && g_ncpu && buf && len) {
        DWORD cnt = *len / (DWORD)sizeof(SYSTEM_LOGICAL_PROCESSOR_INFORMATION);
        ULONG_PTR mask = ((ULONG_PTR)1 << g_ncpu) - 1;
        for (DWORD i = 0; i < cnt; i++) buf[i].ProcessorMask &= mask ? mask : 1;
    }
    return ok;
}
DECL(BOOL, GetLogicalProcessorInformationEx, (LOGICAL_PROCESSOR_RELATIONSHIP rel, PSYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX buf, PDWORD len)) {
    if (is_passthrough_mode()) return Real_GetLogicalProcessorInformationEx(rel, buf, len);
    COUNT(H_GetLogicalProcessorInformationEx);
    BOOL ok = Real_GetLogicalProcessorInformationEx(rel, buf, len);
    if (ok && g_ncpu && buf && len) {
        KAFFINITY mask = ((KAFFINITY)1 << g_ncpu) - 1;
        uint8_t *p = (uint8_t *)buf, *end = p + *len;
        while (p + sizeof(LOGICAL_PROCESSOR_RELATIONSHIP) + sizeof(DWORD) <= end) {
            PSYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX ex = (PSYSTEM_LOGICAL_PROCESSOR_INFORMATION_EX)p;
            if (!ex->Size) break;
            if (ex->Relationship == RelationProcessorCore || ex->Relationship == RelationNumaNode || ex->Relationship == RelationCache) {
                ex->Processor.GroupMask[0].Mask &= mask;
                if (!ex->Processor.GroupMask[0].Mask) ex->Processor.GroupMask[0].Mask = 1;
            } else if (ex->Relationship == RelationGroup && ex->Group.ActiveGroupCount > 0) {
                ex->Group.GroupInfo[0].ActiveProcessorCount = (BYTE)g_ncpu;
                ex->Group.GroupInfo[0].MaximumProcessorCount = (BYTE)g_ncpu;
                ex->Group.GroupInfo[0].ActiveProcessorMask = mask;
            }
            p += ex->Size;
        }
    }
    return ok;
}

#define SPPI_SIZE 48
DECL(NTSTATUS, NtQuerySystemInformation, (ULONG cls, PVOID buf, ULONG len, PULONG ret)) {
    if (is_passthrough_mode()) return Real_NtQuerySystemInformation(cls, buf, len, ret);
    if (cls == 8 /* SystemProcessorPerformanceInformation */) {
        COUNT(H_NtQuerySystemInformation);
        SYSTEM_INFO si; Real_GetSystemInfo ? Real_GetSystemInfo(&si) : GetSystemInfo(&si);
        DWORD n = g_ncpu ? g_ncpu : si.dwNumberOfProcessors;
        if (len < n * SPPI_SIZE) { if (ret) *ret = n * SPPI_SIZE; return STATUS_INFO_LENGTH_MISMATCH_; }
        int64_t up = (int64_t)(v_mono_ns() / 100);
        for (DWORD i = 0; i < n; i++) {
            uint8_t *e = (uint8_t *)buf + i * SPPI_SIZE;
            memset(e, 0, SPPI_SIZE);
            int64_t idle = up / 2, kern = up / 2 + up / 4, user = up / 4;
            memcpy(e, &idle, 8); memcpy(e + 8, &kern, 8); memcpy(e + 16, &user, 8);
        }
        if (ret) *ret = n * SPPI_SIZE;
        return 0;
    }
    NTSTATUS st = Real_NtQuerySystemInformation(cls, buf, len, ret);
    if (NT_SUCCESS(st) && cls == 3 /* SystemTimeOfDayInformation */ && len >= 16) {
        COUNT(H_NtQuerySystemInformation);
        put_ft(buf, v_epoch_ft() - 10000000LL); put_ft((uint8_t *)buf + 8, v_ft());
    }
    if (NT_SUCCESS(st) && cls == 0 /* SystemBasicInformation */ && g_ncpu && len >= 64) {
        /* NumberOfProcessors is at offset 56 (CCHAR) on 64-bit SYSTEM_BASIC_INFORMATION */
        ((uint8_t *)buf)[56] = (uint8_t)g_ncpu;
    }
    return st;
}
DECL(BOOL, GlobalMemoryStatusEx, (LPMEMORYSTATUSEX m)) {
    if (is_passthrough_mode()) return Real_GlobalMemoryStatusEx(m);
    COUNT(H_GlobalMemoryStatusEx);
    BOOL ok = Real_GlobalMemoryStatusEx(m);
    if (ok) {
        m->dwMemoryLoad = 50;
        m->ullTotalPhys = 8ULL << 30; m->ullAvailPhys = 4ULL << 30;
        m->ullTotalPageFile = 16ULL << 30; m->ullAvailPageFile = 8ULL << 30;
    }
    return ok;
}
DECL(BOOL, K32GetProcessMemoryInfo, (HANDLE h, PPROCESS_MEMORY_COUNTERS c, DWORD cb)) {
    if (is_passthrough_mode()) return Real_K32GetProcessMemoryInfo(h, c, cb);
    COUNT(H_K32GetProcessMemoryInfo);
    BOOL ok = Real_K32GetProcessMemoryInfo(h, c, cb);
    if (ok && is_self_process(h)) {
        c->PageFaultCount = 1000;
        c->WorkingSetSize = c->PeakWorkingSetSize = 16ULL << 20;
        c->QuotaPagedPoolUsage = c->QuotaPeakPagedPoolUsage = 1 << 20;
        c->QuotaNonPagedPoolUsage = c->QuotaPeakNonPagedPoolUsage = 1 << 16;
        c->PagefileUsage = c->PeakPagefileUsage = 16ULL << 20;
        if (cb >= sizeof(PROCESS_MEMORY_COUNTERS_EX)) ((PPROCESS_MEMORY_COUNTERS_EX)c)->PrivateUsage = 16ULL << 20;
    }
    return ok;
}

/* ---------- fs metadata, directory sorting & temp files ---------- */
static uint64_t ino_for_handle(HANDLE h);
static void put_ino(uint8_t *p, uint64_t ino) { memcpy(p, &ino, 8); }
#define INO() (name_ino ? name_ino : (name_ino = ino_for_handle(h)))
static void rewrite_file_info(HANDLE h, uint64_t name_ino, uint8_t *b, ULONG len, ULONG cls) {
    switch (cls) {
    case 4:
    case 34:
        if (len >= 32) { map_4ft(b); if (g_wmap_used) apply_written(b, INO()); } break;
    case 18:
        if (len >= 32) { map_4ft(b); if (g_wmap_used) apply_written(b, INO()); }
        if (len >= 72) put_ino(b + 64, INO()); break;
    case 6:
        if (len >= 8) put_ino(b, name_ino ? name_ino : ino_for_handle(h)); break;
    case 59:
        if (len >= 24) { put_ino(b + 8, name_ino ? name_ino : ino_for_handle(h)); memset(b + 16, 0, 8); } break;
    case 68: case 70: case 77:
        if (len >= 40) { put_ino(b, INO()); map_4ft(b + 8); apply_written(b + 8, INO()); } break;
    }
}
DECL(NTSTATUS, NtQueryInformationFile, (HANDLE h, PIO_STATUS_BLOCK io, PVOID b, ULONG len, ULONG cls)) {
    if (is_passthrough_mode()) return Real_NtQueryInformationFile(h, io, b, len, cls);
    NTSTATUS st = Real_NtQueryInformationFile(h, io, b, len, cls);
    if ((NT_SUCCESS(st) && st != STATUS_PENDING_) || st == STATUS_BUFFER_OVERFLOW_) {
        COUNT(H_NtQueryInformationFile);
        rewrite_file_info(h, 0, (uint8_t *)b, len, cls);
    }
    return st;
}
static size_t nt_path_for_handle(HANDLE h, wchar_t *norm, size_t cap) {
    union { FILE_NAME_INFO fi; uint8_t raw[2048]; } u;
    IO_STATUS_BLOCK io;
    if (!h || !Real_NtQueryInformationFile) return 0;
    if (!NT_SUCCESS(Real_NtQueryInformationFile(h, &io, &u, sizeof u - 2, 9))) return 0;
    return norm_nt_path(u.fi.FileName, u.fi.FileNameLength / 2, norm, cap);
}
static int is_shm_handle(HANDLE h) {
    if ((!g_shm_path_nt_len && !g_shm_path_long_nt_len) || !h) return 0;
    wchar_t norm[MAX_PATH * 2];
    size_t n = nt_path_for_handle(h, norm, MAX_PATH * 2);
    if (g_shm_path_nt_len && n == g_shm_path_nt_len && memcmp(norm, g_shm_path_nt, n * sizeof(wchar_t)) == 0) return 1;
    if (g_shm_path_long_nt_len && n == g_shm_path_long_nt_len && memcmp(norm, g_shm_path_long_nt, n * sizeof(wchar_t)) == 0) return 1;
    return 0;
}
static uint64_t base_ino_for_handle(HANDLE h) {
    wchar_t norm[MAX_PATH * 2];
    size_t n = nt_path_for_handle(h, norm, MAX_PATH * 2);
    if (!n) return 424242ULL;
    return canonical_base_ino(norm, n);
}
static uint64_t ino_for_handle(HANDLE h) {
    return compute_virt_ino(base_ino_for_handle(h));
}
static uint64_t ino_for_oa(POBJECT_ATTRIBUTES oa) {
    if (!oa || !oa->ObjectName || !oa->ObjectName->Buffer) return 424242ULL;
    wchar_t norm[MAX_PATH * 2];
    size_t n = norm_nt_path(oa->ObjectName->Buffer, oa->ObjectName->Length / 2, norm, MAX_PATH * 2);
    if (!n) return 424242ULL;
    return compute_virt_ino(canonical_base_ino(norm, n));
}
DECL(NTSTATUS, NtQueryInformationByName, (POBJECT_ATTRIBUTES oa, PIO_STATUS_BLOCK io, PVOID b, ULONG len, ULONG cls)) {
    if (is_passthrough_mode()) return Real_NtQueryInformationByName(oa, io, b, len, cls);
    NTSTATUS st = Real_NtQueryInformationByName(oa, io, b, len, cls);
    if (NT_SUCCESS(st) || st == STATUS_BUFFER_OVERFLOW_) { COUNT(H_NtQueryInformationByName); rewrite_file_info(NULL, ino_for_oa(oa), (uint8_t *)b, len, cls); }
    return st;
}
DECL(NTSTATUS, NtQueryAttributesFile, (POBJECT_ATTRIBUTES oa, PVOID basic)) {
    if (is_passthrough_mode()) return Real_NtQueryAttributesFile(oa, basic);
    NTSTATUS st = Real_NtQueryAttributesFile(oa, basic);
    if (NT_SUCCESS(st)) { COUNT(H_NtQueryAttributesFile); map_4ft((uint8_t *)basic); apply_written((uint8_t *)basic, ino_for_oa(oa)); }
    return st;
}
DECL(NTSTATUS, NtQueryFullAttributesFile, (POBJECT_ATTRIBUTES oa, PVOID netopen)) {
    if (is_passthrough_mode()) return Real_NtQueryFullAttributesFile(oa, netopen);
    NTSTATUS st = Real_NtQueryFullAttributesFile(oa, netopen);
    if (NT_SUCCESS(st)) { COUNT(H_NtQueryFullAttributesFile); map_4ft((uint8_t *)netopen); apply_written((uint8_t *)netopen, ino_for_oa(oa)); }
    return st;
}

/* Directory entry timestamp rewrite + optional lexical sort (handles non-NTFS filesystems like FAT32/exFAT/ReFS) */
static int dir_cls_layout(ULONG cls, ULONG *name_len_off, ULONG *name_off, int *has_4ft) {
    *name_len_off = 60; *has_4ft = 1;
    switch (cls) {
    case 1:  *name_off = 64; return 1;  /* FileDirectoryInformation */
    case 2:  *name_off = 68; return 1;  /* FileFullDirectoryInformation */
    case 3:  *name_off = 94; return 1;  /* FileBothDirectoryInformation */
    case 12: *name_len_off = 8; *name_off = 12; *has_4ft = 0; return 1; /* FileNamesInformation */
    case 37: *name_off = 104; return 1; /* FileIdBothDirectoryInformation */
    case 38: *name_off = 80; return 1;  /* FileIdFullDirectoryInformation */
    case 60: case 63: case 78: case 79: case 80: case 81: *name_off = 0; return 1; /* rewrite times only */
    default: return 0;
    }
}
typedef struct {
    uint8_t *ptr;
    ULONG raw_len;
    const wchar_t *name;
    ULONG name_chars;
} dir_ent_ref_t;

static int is_dot_entry(const wchar_t *s, ULONG n) {
    if (n == 1 && s[0] == L'.') return 1;
    if (n == 2 && s[0] == L'.' && s[1] == L'.') return 2;
    return 0;
}
static int __cdecl cmp_dir_ent(const void *a, const void *b) {
    const dir_ent_ref_t *ea = (const dir_ent_ref_t *)a, *eb = (const dir_ent_ref_t *)b;
    int da = is_dot_entry(ea->name, ea->name_chars), db = is_dot_entry(eb->name, eb->name_chars);
    if (da || db) return da != db ? (da ? (db ? da - db : -1) : 1) : 0;
    /* Match NTFS case-insensitive collation with deterministic exact tie-break */
    int r = CompareStringOrdinal(ea->name, (int)ea->name_chars, eb->name, (int)eb->name_chars, TRUE);
    if (r != CSTR_EQUAL) return r - 2;
    return CompareStringOrdinal(ea->name, (int)ea->name_chars, eb->name, (int)eb->name_chars, FALSE) - 2;
}

void tear_sort_and_rewrite_dir_buffer(uint8_t *b, ULONG used_len, ULONG buf_cap, ULONG cls) {
    ULONG nlen_off = 0, name_off = 0;
    int has_4ft = 0;
    if (!dir_cls_layout(cls, &nlen_off, &name_off, &has_4ft)) return;

    dir_ent_ref_t ents[512];
    int nents = 0;
    ULONG off = 0;
    for (;;) {
        if (off + (has_4ft ? 40U : 12U) > used_len) break;
        uint8_t *e = b + off;
        if (has_4ft) map_4ft(e + 8);
        ULONG next; memcpy(&next, e, 4);
        if (g_sort_dir && name_off && nents < 512 && off + name_off <= used_len) {
            ULONG nbytes = 0; memcpy(&nbytes, e + nlen_off, 4);
            ULONG raw_sz = name_off + nbytes;
            if (next && next < raw_sz) raw_sz = next;
            if (off + raw_sz <= used_len) {
                ents[nents].ptr = e;
                ents[nents].raw_len = raw_sz;
                ents[nents].name = (const wchar_t *)(e + name_off);
                ents[nents].name_chars = nbytes / 2;
                nents++;
            }
        }
        if (!next) break;
        off += next;
    }
    if (!g_sort_dir || !name_off || nents < 2 || used_len > 65536) return;
    /* Check if already sorted to avoid needless copy on NTFS */
    int sorted = 1;
    for (int i = 1; i < nents; i++) {
        if (cmp_dir_ent(&ents[i - 1], &ents[i]) > 0) { sorted = 0; break; }
    }
    if (sorted) return;

    uint8_t tmp[65536];
    ULONG pos = 0;
    qsort(ents, (size_t)nents, sizeof(ents[0]), cmp_dir_ent);
    for (int i = 0; i < nents; i++) {
        ULONG aligned = (ents[i].raw_len + 7U) & ~7U;
        ULONG write_sz = (i + 1 < nents) ? aligned : ents[i].raw_len;
        if (pos + write_sz > buf_cap || pos + write_sz > sizeof(tmp)) return;
        memset(tmp + pos, 0, write_sz);
        memcpy(tmp + pos, ents[i].ptr, ents[i].raw_len);
        ULONG next_val = (i + 1 < nents) ? aligned : 0;
        memcpy(tmp + pos, &next_val, 4);
        pos += write_sz;
    }
    memcpy(b, tmp, pos);
}

DECL(NTSTATUS, NtQueryDirectoryFile, (HANDLE h, HANDLE ev, PIO_APC_ROUTINE apc, PVOID ctx, PIO_STATUS_BLOCK io, PVOID b,
                                      ULONG len, ULONG cls, BOOLEAN single, PUNICODE_STRING name, BOOLEAN restart)) {
    if (is_passthrough_mode()) return Real_NtQueryDirectoryFile(h, ev, apc, ctx, io, b, len, cls, single, name, restart);
    NTSTATUS st = Real_NtQueryDirectoryFile(h, ev, apc, ctx, io, b, len, cls, single, name, restart);
    if (NT_SUCCESS(st) && st != STATUS_PENDING_) {
        COUNT(H_NtQueryDirectoryFile);
        ULONG used = (io && io->Information && io->Information <= len) ? (ULONG)io->Information : len;
        tear_sort_and_rewrite_dir_buffer((uint8_t *)b, used, len, cls);
    }
    return st;
}
DECL(NTSTATUS, NtQueryDirectoryFileEx, (HANDLE h, HANDLE ev, PIO_APC_ROUTINE apc, PVOID ctx, PIO_STATUS_BLOCK io, PVOID b,
                                        ULONG len, ULONG cls, ULONG flags, PUNICODE_STRING name)) {
    if (is_passthrough_mode()) return Real_NtQueryDirectoryFileEx(h, ev, apc, ctx, io, b, len, cls, flags, name);
    NTSTATUS st = Real_NtQueryDirectoryFileEx(h, ev, apc, ctx, io, b, len, cls, flags, name);
    if (NT_SUCCESS(st) && st != STATUS_PENDING_) {
        COUNT(H_NtQueryDirectoryFileEx);
        ULONG used = (io && io->Information && io->Information <= len) ? (ULONG)io->Information : len;
        tear_sort_and_rewrite_dir_buffer((uint8_t *)b, used, len, cls);
    }
    return st;
}

DECL(UINT, GetTempFileNameW, (LPCWSTR path, LPCWSTR pfx, UINT unique, LPWSTR out)) {
    if (is_passthrough_mode()) return Real_GetTempFileNameW(path, pfx, unique, out);
    COUNT(H_GetTempFileNameW);
    if (!path || !out) { SetLastError(ERROR_INVALID_PARAMETER); return 0; }
    if (unique != 0) return Real_GetTempFileNameW(path, pfx, unique, out);
    uint16_t rnd = 0;
    fill_random(&rnd, sizeof rnd);
    if (rnd == 0) rnd = 1;
    for (unsigned int i = 0; i < 65535; i++) {
        UINT u = (UINT)rnd;
        if (!Real_GetTempFileNameW(path, pfx, u, out)) return 0;
        HANDLE f = CreateFileW(out, GENERIC_READ | GENERIC_WRITE, 0, NULL, CREATE_NEW, FILE_ATTRIBUTE_NORMAL, NULL);
        if (f != INVALID_HANDLE_VALUE) {
            CloseHandle(f);
            return u;
        }
        if (GetLastError() != ERROR_FILE_EXISTS && GetLastError() != ERROR_ALREADY_EXISTS) return 0;
        rnd = (rnd == 0xFFFF) ? 1 : (uint16_t)(rnd + 1);
    }
    SetLastError(ERROR_FILE_EXISTS);
    return 0;
}
DECL(UINT, GetTempFileNameA, (LPCSTR path, LPCSTR pfx, UINT unique, LPSTR out)) {
    if (is_passthrough_mode()) return Real_GetTempFileNameA(path, pfx, unique, out);
    COUNT(H_GetTempFileNameA);
    if (!path || !out) { SetLastError(ERROR_INVALID_PARAMETER); return 0; }
    wchar_t pathW[MAX_PATH], pfxW[64] = L"", outW[MAX_PATH];
    if (!MultiByteToWideChar(CP_ACP, 0, path, -1, pathW, MAX_PATH)) return 0;
    if (pfx) MultiByteToWideChar(CP_ACP, 0, pfx, -1, pfxW, 64);
    UINT r = My_GetTempFileNameW(pathW, pfx ? pfxW : NULL, unique, outW);
    if (r) WideCharToMultiByte(CP_ACP, 0, outW, -1, out, MAX_PATH, NULL, NULL);
    return r;
}

DECL(NTSTATUS, NtWriteFile, (HANDLE h, HANDLE ev, PIO_APC_ROUTINE apc, PVOID ctx, PIO_STATUS_BLOCK io, PVOID buf, ULONG len,
                             PLARGE_INTEGER off, PULONG key)) {
    NTSTATUS st = Real_NtWriteFile(h, ev, apc, ctx, io, buf, len, off, key);
    if ((NT_SUCCESS(st) || st == STATUS_PENDING_) && len && GetFileType(h) == FILE_TYPE_DISK) {
        if (off && off->QuadPart >= 0 && off->QuadPart + (LONGLONG)len <= (LONGLONG)sizeof(tear_shm_t) && is_shm_handle(h)) {
            if (off->QuadPart == (LONGLONG)offsetof(tear_shm_t, epoch_ns)) {
                InterlockedExchange64((volatile LONG64 *)&g_shm->rng_counter, 0);
                if (InterlockedExchange(&g_shm_pwrite_epoch_seen, 1) != 0) {
                    InterlockedIncrement((volatile LONG *)&g_shm->trial_gen);
                }
            }
        } else if (!is_passthrough_mode()) {
            COUNT(H_NtWriteFile);
            InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_write_tracked);
            wmap_put(ino_for_handle(h), v_ft());
        }
    }
    return st;
}

DECL(NTSTATUS, NtSetInformationFile, (HANDLE h, PIO_STATUS_BLOCK io, PVOID info, ULONG len, ULONG cls)) {
    if (is_passthrough_mode()) return Real_NtSetInformationFile(h, io, info, len, cls);
    uint64_t pre_base = 0;
    if (cls == 10 /* FileRenameInformation */ || cls == 65 /* FileRenameInformationEx */ ||
        cls == 13 /* FileDispositionInformation */ || cls == 64 /* FileDispositionInformationEx */) {
        pre_base = base_ino_for_handle(h);
    }
    NTSTATUS st = Real_NtSetInformationFile(h, io, info, len, cls);
    if (NT_SUCCESS(st) && cls == 4 /* FileBasicInformation */ && info && len >= 32) {
        int64_t at = 0, mt = 0, ct = 0;
        memcpy(&at, (const uint8_t *)info + 8, 8);
        memcpy(&mt, (const uint8_t *)info + 16, 8);
        memcpy(&ct, (const uint8_t *)info + 24, 8);
        if (at > 0 || mt > 0 || ct > 0) {
            uint64_t ino = ino_for_handle(h);
            wmap_put_utimes(ino, at, mt, ct > 0 ? ct : v_ft());
            g_wmap_used = 1;
        }
    }
    if (NT_SUCCESS(st) && pre_base) {
        COUNT(H_NtSetInformationFile);
        bump_path_gen_base(pre_base);
        if ((cls == 10 || cls == 65) && info && len >= 24) {
            /* FILE_RENAME_INFORMATION on 64-bit: offset 16 = FileNameLength (ULONG), offset 20 = FileName[] */
            ULONG flen = 0;
            memcpy(&flen, (const uint8_t *)info + 16, 4);
            if (flen > 0 && 20 + flen <= len) {
                wchar_t norm[MAX_PATH * 2];
                size_t n = norm_nt_path((const wchar_t *)((const uint8_t *)info + 20), flen / 2, norm, MAX_PATH * 2);
                if (n) bump_path_gen_base(canonical_base_ino(norm, n));
            }
        }
    }
    return st;
}
DECL(BOOL, DeleteFileW, (LPCWSTR path)) {
    if (is_passthrough_mode()) return Real_DeleteFileW(path);
    BOOL ok = Real_DeleteFileW(path);
    if (ok) { COUNT(H_DeleteFileW); bump_path_gen_win(path); }
    return ok;
}
DECL(BOOL, MoveFileExW, (LPCWSTR src, LPCWSTR dst, DWORD flags)) {
    if (is_passthrough_mode()) return Real_MoveFileExW(src, dst, flags);
    BOOL ok = Real_MoveFileExW(src, dst, flags);
    if (ok) { COUNT(H_MoveFileExW); bump_path_gen_win(src); bump_path_gen_win(dst); }
    return ok;
}
DECL(BOOL, GetDiskFreeSpaceExW, (LPCWSTR dir, PULARGE_INTEGER avail, PULARGE_INTEGER total, PULARGE_INTEGER free_b)) {
    if (is_passthrough_mode()) return Real_GetDiskFreeSpaceExW(dir, avail, total, free_b);
    COUNT(H_GetDiskFreeSpaceExW);
    (void)dir;
    if (avail) avail->QuadPart = 32ULL << 30;
    if (total) total->QuadPart = 64ULL << 30;
    if (free_b) free_b->QuadPart = 32ULL << 30;
    return TRUE;
}
DECL(BOOL, GetDiskFreeSpaceExA, (LPCSTR dir, PULARGE_INTEGER avail, PULARGE_INTEGER total, PULARGE_INTEGER free_b)) {
    if (is_passthrough_mode()) return Real_GetDiskFreeSpaceExA(dir, avail, total, free_b);
    COUNT(H_GetDiskFreeSpaceExA);
    (void)dir;
    if (avail) avail->QuadPart = 32ULL << 30;
    if (total) total->QuadPart = 64ULL << 30;
    if (free_b) free_b->QuadPart = 32ULL << 30;
    return TRUE;
}

static void patch_perf_data(uint8_t *data, DWORD len) {
    PERF_DATA_BLOCK *pdb = (PERF_DATA_BLOCK *)data;
    if (len < sizeof *pdb || memcmp(pdb->Signature, L"PERF", 8) != 0) return;
    uint8_t *obj = data + pdb->HeaderLength, *end = data + len;
    for (DWORD i = 0; i < pdb->NumObjectTypes && obj + sizeof(PERF_OBJECT_TYPE) <= end; i++) {
        PERF_OBJECT_TYPE *ot = (PERF_OBJECT_TYPE *)obj;
        if (ot->NumInstances == PERF_NO_INSTANCES) {
            uint8_t *block = obj + ot->DefinitionLength;
            PERF_COUNTER_DEFINITION *cd = (PERF_COUNTER_DEFINITION *)(obj + ot->HeaderLength);
            for (DWORD c = 0; c < ot->NumCounters && (uint8_t *)(cd + 1) <= end; c++) {
                if (cd->CounterNameTitleIndex == 674 && cd->CounterSize == 8 && block + cd->CounterOffset + 8 <= end) {
                    uint64_t up = (v_mono_ns() / 1000000ULL) * (uint64_t)ot->PerfFreq.QuadPart / 1000ULL;
                    uint64_t val = (uint64_t)ot->PerfTime.QuadPart - up;
                    memcpy(block + cd->CounterOffset, &val, 8);
                    COUNT(H_RegQueryValueExW);
                }
                cd = (PERF_COUNTER_DEFINITION *)((uint8_t *)cd + cd->ByteLength);
            }
        }
        if (!ot->TotalByteLength) break;
        obj += ot->TotalByteLength;
    }
}
DECL(LSTATUS, RegQueryValueExW, (HKEY k, LPCWSTR name, LPDWORD res, LPDWORD type, LPBYTE data, LPDWORD cb)) {
    LSTATUS st = Real_RegQueryValueExW(k, name, res, type, data, cb);
    if (!is_passthrough_mode() && st == ERROR_SUCCESS && k == HKEY_PERFORMANCE_DATA && data && cb) patch_perf_data(data, *cb);
    return st;
}

/* ---------- network (TCP, ConnectEx, WSAConnectByName, UDP sendto/recvfrom, sync/async DNS) ---------- */
static __inline int effective_net_strict(void) {
    if (g_shm) {
        uint32_t dyn = (uint32_t)InterlockedCompareExchange((volatile LONG *)&g_shm->net_strict, 0, 0);
        if (dyn == TEAR_NET_STRICT_UNSET) return g_net_strict;
        return (dyn >= TEAR_NET_STRICT_ALL) ? TEAR_NET_STRICT_ALL : TEAR_NET_STRICT_EXTERNAL;
    }
    return g_net_strict;
}

static __inline int is_allowed_loopback_port(uint16_t port) {
    if (port == 0) return 0;
    if (g_switch_port && port == g_switch_port) return 1;
    if (g_udp_switch_port && port == g_udp_switch_port) return 1;
    if (g_link_port && port == g_link_port) return 1;
    for (int i = 0; i < g_nallow_ports; i++) {
        if (g_allow_ports[i] == port) return 1;
    }
    if (g_shm) {
        uint32_t n = (uint32_t)InterlockedCompareExchange((volatile LONG *)&g_shm->allow_loopback_ports_len, 0, 0);
        if (n > TEAR_SHM_ALLOW_PORTS_LEN) n = TEAR_SHM_ALLOW_PORTS_LEN;
        for (uint32_t i = 0; i < n; i++) {
            uint16_t p = *(volatile uint16_t *)&g_shm->allow_loopback_ports[i];
            if (p == port) return 1;
        }
    }
    return 0;
}

typedef int (WSAAPI *setsockopt_t)(SOCKET, int, int, const char *, int);
static setsockopt_t Real_setsockopt;
typedef int (WSAAPI *getsockopt_t)(SOCKET, int, int, char *, int *);
static getsockopt_t Real_getsockopt;

static int net_route_ex(SOCKET s, const struct sockaddr *sa, int len, struct sockaddr_storage *out, int is_udp) {
    if (!sa || is_passthrough_mode()) return 0;
    int net_strict = effective_net_strict();
    uint16_t sw_port = (is_udp && g_udp_switch_port) ? g_udp_switch_port : g_switch_port;
    int block_ext = (net_strict >= 1 || g_switch_port != 0 || g_udp_switch_port != 0 || g_unix_switch[0] != 0);
    if (sa->sa_family == 1 /* AF_UNIX */) {
        if (net_strict >= 2 && len > (int)sizeof(ADDRESS_FAMILY)) {
            const char *raw = ((const char *)sa) + sizeof(ADDRESS_FAMILY);
            size_t max_len = (size_t)(len - (int)sizeof(ADDRESS_FAMILY));
            if (max_len > 108) max_len = 108;
            if (max_len > 0) {
                if (raw[0] == '\0') return -2;
                char spath[128];
                size_t n = 0;
                while (n < max_len && raw[n] != '\0') { spath[n] = raw[n]; n++; }
                spath[n] = '\0';
                wchar_t wpath[MAX_PATH], wfull[MAX_PATH], wnorm[MAX_PATH * 2];
                int wn = MultiByteToWideChar(CP_UTF8, 0, spath, -1, wpath, MAX_PATH);
                if (wn <= 1) return -2;
                DWORD fn = GetFullPathNameW(wpath, MAX_PATH, wfull, NULL);
                const wchar_t *src = (fn > 0 && fn < MAX_PATH) ? wfull : wpath;
                size_t src_len = (fn > 0 && fn < MAX_PATH) ? (size_t)fn : (size_t)(wn - 1);
                size_t nlen = norm_nt_path(src, src_len, wnorm, MAX_PATH * 2);
                int allowed = (nlen > 0) && (
                    path_starts_with_dir(wnorm, nlen, g_data_dir_nt, g_data_dir_nt_len) ||
                    path_starts_with_dir(wnorm, nlen, g_data_dir_long_nt, g_data_dir_long_nt_len) ||
                    path_starts_with_dir(wnorm, nlen, g_shared_dir_nt, g_shared_dir_nt_len) ||
                    path_starts_with_dir(wnorm, nlen, g_shared_dir_long_nt, g_shared_dir_long_nt_len)
                );
                if (!allowed) return -2;
            }
        }
        return 0;
    }
    if (sa->sa_family == AF_INET && len >= (int)sizeof(struct sockaddr_in)) {
        const struct sockaddr_in *in = (const struct sockaddr_in *)sa;
        uint32_t ip = ntohl(in->sin_addr.s_addr);
        uint16_t port = ntohs(in->sin_port);
        if ((ip >> 16) == 0x7F4D) {
            if (!sw_port) return net_strict >= 2 ? -1 : 0;
            struct sockaddr_in *o = (struct sockaddr_in *)out; memcpy(o, in, sizeof *in);
            o->sin_addr.s_addr = htonl(0x7F000001); o->sin_port = htons(sw_port);
            return 1;
        }
        if ((ip >> 24) == 127 || ip == 0) {
            if (net_strict >= 2 && !(ip == 0 && port == 0) && !is_allowed_loopback_port(port)) return -1;
            return 0;
        }
        return block_ext ? -1 : 0;
    }
    if (sa->sa_family == AF_INET6 && len >= (int)sizeof(struct sockaddr_in6)) {
        const struct sockaddr_in6 *in6 = (const struct sockaddr_in6 *)sa;
        uint16_t port = ntohs(in6->sin6_port);
        if (IN6_IS_ADDR_LOOPBACK(&in6->sin6_addr) || IN6_IS_ADDR_UNSPECIFIED(&in6->sin6_addr)) {
            if (net_strict >= 2 && !(IN6_IS_ADDR_UNSPECIFIED(&in6->sin6_addr) && port == 0) && !is_allowed_loopback_port(port)) return -1;
            return 0;
        }
        if (IN6_IS_ADDR_V4MAPPED(&in6->sin6_addr)) {
            const uint8_t *a = in6->sin6_addr.s6_addr;
            uint32_t ip = ((uint32_t)a[12] << 24) | ((uint32_t)a[13] << 16) | ((uint32_t)a[14] << 8) | a[15];
            if ((ip >> 16) == 0x7F4D && sw_port) {
                DWORD v6only = 0;
                int v6len = (int)sizeof(v6only);
                int gso_rc = (s != INVALID_SOCKET)
                    ? (Real_getsockopt
                        ? Real_getsockopt(s, IPPROTO_IPV6, IPV6_V6ONLY, (char *)&v6only, &v6len)
                        : getsockopt(s, IPPROTO_IPV6, IPV6_V6ONLY, (char *)&v6only, &v6len))
                    : -1;
                if (gso_rc == 0 && v6only != 0) {
                    DWORD zero = 0;
                    if (Real_setsockopt) (void)Real_setsockopt(s, IPPROTO_IPV6, IPV6_V6ONLY, (const char *)&zero, (int)sizeof(zero));
                    else (void)setsockopt(s, IPPROTO_IPV6, IPV6_V6ONLY, (const char *)&zero, (int)sizeof(zero));
                }
                struct sockaddr_in6 *o = (struct sockaddr_in6 *)out; memcpy(o, in6, sizeof *in6);
                o->sin6_addr.s6_addr[12] = 127; o->sin6_addr.s6_addr[13] = 0; o->sin6_addr.s6_addr[14] = 0; o->sin6_addr.s6_addr[15] = 1;
                o->sin6_port = htons(sw_port);
                return 1;
            }
            if ((ip >> 24) == 127) {
                if (net_strict >= 2 && !is_allowed_loopback_port(port)) return -1;
                return 0;
            }
        }
        return block_ext ? -1 : 0;
    }
    return 0;
}
static int socket_is_udp(SOCKET s) {
    if (s == INVALID_SOCKET) return 0;
    int stype = 0;
    int slen = (int)sizeof(stype);
    int rc = Real_getsockopt
        ? Real_getsockopt(s, SOL_SOCKET, SO_TYPE, (char *)&stype, &slen)
        : getsockopt(s, SOL_SOCKET, SO_TYPE, (char *)&stype, &slen);
    return (rc == 0 && stype == SOCK_DGRAM) ? 1 : 0;
}
static int net_route(SOCKET s, const struct sockaddr *sa, int len, struct sockaddr_storage *out) {
    return net_route_ex(s, sa, len, out, socket_is_udp(s));
}

/* Track virtual UDP peer per socket so recvfrom/WSARecvFrom rewrites switch's 127.0.0.1:<switch> back to 127.77.x.y:<vport> */
#define MAX_UDP_PEERS 64
static struct { SOCKET s; struct sockaddr_in vpeer; } g_udp_peers[MAX_UDP_PEERS];
static volatile LONG g_udp_idx;
static void record_udp_peer(SOCKET s, const struct sockaddr *sa) {
    if (!sa || sa->sa_family != AF_INET) return;
    for (int i = 0; i < MAX_UDP_PEERS; i++) {
        if (g_udp_peers[i].s == s) { g_udp_peers[i].vpeer = *(const struct sockaddr_in *)sa; return; }
    }
    LONG idx = (InterlockedIncrement(&g_udp_idx) - 1) & (MAX_UDP_PEERS - 1);
    g_udp_peers[idx].s = s;
    g_udp_peers[idx].vpeer = *(const struct sockaddr_in *)sa;
}
static void restore_udp_peer(SOCKET s, struct sockaddr *from, int *fromlen) {
    if (!from || !fromlen || *fromlen < (int)sizeof(struct sockaddr_in) || from->sa_family != AF_INET) return;
    struct sockaddr_in *in = (struct sockaddr_in *)from;
    uint16_t udp_port = g_udp_switch_port ? g_udp_switch_port : g_switch_port;
    if (ntohl(in->sin_addr.s_addr) == 0x7F000001 && udp_port && ntohs(in->sin_port) == udp_port) {
        for (int i = 0; i < MAX_UDP_PEERS; i++) {
            if (g_udp_peers[i].s == s && g_udp_peers[i].vpeer.sin_family == AF_INET) {
                *in = g_udp_peers[i].vpeer;
                return;
            }
        }
    }
}

/* ---------- Transparent AF_INET -> AF_UNIX socket bridge (for Zero-Admin AppContainer!) ---------- */
#ifndef AF_UNIX
#define AF_UNIX 1
#endif
typedef struct { ADDRESS_FAMILY sun_family; char sun_path[108]; } tear_sockaddr_un_t;

#define MAX_USOCKS 256
typedef struct {
    SOCKET s;
    HANDLE iocp;
    ULONG_PTR comp_key;
    UCHAR notif_flags;
    int nonblocking;
    int bound;
    struct sockaddr_in peer;
} usock_entry_t;

static usock_entry_t g_usocks[MAX_USOCKS];
static SRWLOCK g_usock_lock = SRWLOCK_INIT;
static __declspec(thread) int t_in_net;

static void usock_add(SOCKET s) {
    if (!s || s == INVALID_SOCKET) return;
    AcquireSRWLockExclusive(&g_usock_lock);
    int slot = -1;
    for (int i = 0; i < MAX_USOCKS; i++) {
        if (g_usocks[i].s == s) { slot = i; break; }
        if (slot < 0 && !g_usocks[i].s) slot = i;
    }
    if (slot < 0) slot = (int)((uintptr_t)s >> 2) & (MAX_USOCKS - 1);
    ZeroMemory(&g_usocks[slot], sizeof(usock_entry_t));
    g_usocks[slot].s = s;
    g_usocks[slot].peer.sin_family = AF_INET;
    g_usocks[slot].peer.sin_addr.s_addr = htonl(0x7F4D0001);
    g_usocks[slot].peer.sin_port = htons(80);
    ReleaseSRWLockExclusive(&g_usock_lock);
}
static int usock_get(SOCKET s, usock_entry_t *out) {
    if (!g_unix_switch[0] || !s || s == INVALID_SOCKET) return 0;
    int found = 0;
    AcquireSRWLockShared(&g_usock_lock);
    for (int i = 0; i < MAX_USOCKS; i++) {
        if (g_usocks[i].s == s) { if (out) *out = g_usocks[i]; found = 1; break; }
    }
    ReleaseSRWLockShared(&g_usock_lock);
    return found;
}
static void usock_set_iocp(SOCKET s, HANDLE iocp, ULONG_PTR key) {
    if (!g_unix_switch[0]) return;
    AcquireSRWLockExclusive(&g_usock_lock);
    for (int i = 0; i < MAX_USOCKS; i++) if (g_usocks[i].s == s) { g_usocks[i].iocp = iocp; g_usocks[i].comp_key = key; break; }
    ReleaseSRWLockExclusive(&g_usock_lock);
}
static void usock_set_notif(SOCKET s, UCHAR flags) {
    if (!g_unix_switch[0]) return;
    AcquireSRWLockExclusive(&g_usock_lock);
    for (int i = 0; i < MAX_USOCKS; i++) if (g_usocks[i].s == s) { g_usocks[i].notif_flags = flags; break; }
    ReleaseSRWLockExclusive(&g_usock_lock);
}
static void usock_set_nb(SOCKET s, int nb) {
    if (!g_unix_switch[0]) return;
    AcquireSRWLockExclusive(&g_usock_lock);
    for (int i = 0; i < MAX_USOCKS; i++) if (g_usocks[i].s == s) { g_usocks[i].nonblocking = nb; break; }
    ReleaseSRWLockExclusive(&g_usock_lock);
}
static void usock_set_peer(SOCKET s, const struct sockaddr *sa) {
    if (!g_unix_switch[0] || !sa || sa->sa_family != AF_INET) return;
    AcquireSRWLockExclusive(&g_usock_lock);
    for (int i = 0; i < MAX_USOCKS; i++) if (g_usocks[i].s == s) { g_usocks[i].peer = *(const struct sockaddr_in *)sa; break; }
    ReleaseSRWLockExclusive(&g_usock_lock);
}
static void usock_del(SOCKET s) {
    if (!g_unix_switch[0] || !s) return;
    AcquireSRWLockExclusive(&g_usock_lock);
    for (int i = 0; i < MAX_USOCKS; i++) if (g_usocks[i].s == s) { g_usocks[i].s = 0; break; }
    ReleaseSRWLockExclusive(&g_usock_lock);
}

typedef SOCKET (WSAAPI *WSASocketW_t)(int, int, int, LPWSAPROTOCOL_INFOW, GROUP, DWORD);
static WSASocketW_t Real_WSASocketW;
typedef SOCKET (WSAAPI *socket_t)(int, int, int);
static socket_t Real_socket;
typedef int (WSAAPI *closesocket_t)(SOCKET);
static closesocket_t Real_closesocket;
typedef int (WSAAPI *bind_t)(SOCKET, const struct sockaddr *, int);
static bind_t Real_bind;
typedef int (WSAAPI *ioctlsocket_t)(SOCKET, long, u_long *);
static ioctlsocket_t Real_ioctlsocket;
typedef int (WSAAPI *WSAEventSelect_t)(SOCKET, WSAEVENT, long);
static WSAEventSelect_t Real_WSAEventSelect;
typedef int (WSAAPI *getsockname_t)(SOCKET, struct sockaddr *, int *);
static getsockname_t Real_getsockname;
typedef int (WSAAPI *getpeername_t)(SOCKET, struct sockaddr *, int *);
static getpeername_t Real_getpeername;

static SOCKET WSAAPI My_WSASocketW(int af, int type, int proto, LPWSAPROTOCOL_INFOW info, GROUP g, DWORD flags) {
    if (is_passthrough_mode()) return Real_WSASocketW(af, type, proto, info, g, flags);
    if (g_unix_switch[0] && !t_in_net && (af == AF_INET || af == AF_INET6) && type == SOCK_STREAM && !info) {
        COUNT(H_WSASocketW);
        t_in_net = 1;
        SOCKET s = Real_WSASocketW(AF_UNIX, SOCK_STREAM, 0, NULL, 0, flags | WSA_FLAG_OVERLAPPED);
        t_in_net = 0;
        if (s != INVALID_SOCKET) usock_add(s);
        return s;
    }
    return Real_WSASocketW(af, type, proto, info, g, flags);
}
static SOCKET WSAAPI My_socket(int af, int type, int proto) {
    if (is_passthrough_mode()) return Real_socket(af, type, proto);
    if (g_unix_switch[0] && !t_in_net && (af == AF_INET || af == AF_INET6) && type == SOCK_STREAM) {
        COUNT(H_socket);
        t_in_net = 1;
        SOCKET s = Real_WSASocketW ? Real_WSASocketW(AF_UNIX, SOCK_STREAM, 0, NULL, 0, WSA_FLAG_OVERLAPPED)
                                   : Real_socket(AF_UNIX, SOCK_STREAM, 0);
        t_in_net = 0;
        if (s != INVALID_SOCKET) usock_add(s);
        return s;
    }
    return Real_socket(af, type, proto);
}
static int WSAAPI My_closesocket(SOCKET s) {
    if (g_unix_switch[0]) { COUNT(H_closesocket); usock_del(s); }
    return Real_closesocket(s);
}
static int WSAAPI My_bind(SOCKET s, const struct sockaddr *name, int namelen) {
    if (usock_get(s, NULL) && name && (name->sa_family == AF_INET || name->sa_family == AF_INET6)) {
        COUNT(H_bind);
        return 0;
    }
    return Real_bind(s, name, namelen);
}
static int WSAAPI My_ioctlsocket(SOCKET s, long cmd, u_long *argp) {
    int r = Real_ioctlsocket(s, cmd, argp);
    if (r == 0 && cmd == (long)FIONBIO && argp && usock_get(s, NULL)) {
        COUNT(H_ioctlsocket);
        usock_set_nb(s, *argp != 0);
    }
    return r;
}
static int WSAAPI My_WSAEventSelect(SOCKET s, WSAEVENT ev, long mask) {
    int r = Real_WSAEventSelect(s, ev, mask);
    if (r == 0 && usock_get(s, NULL)) {
        COUNT(H_WSAEventSelect);
        if (mask) usock_set_nb(s, 1);
    }
    return r;
}
static int WSAAPI My_setsockopt(SOCKET s, int level, int optname, const char *optval, int optlen) {
    if (usock_get(s, NULL)) {
        COUNT(H_setsockopt);
        if (level == IPPROTO_TCP || level == IPPROTO_IPV6 ||
            (level == SOL_SOCKET && (optname == SO_KEEPALIVE || optname == 0x7010 /* SO_UPDATE_CONNECT_CONTEXT */))) {
            return 0;
        }
    }
    return Real_setsockopt(s, level, optname, optval, optlen);
}
static int WSAAPI My_getsockopt(SOCKET s, int level, int optname, char *optval, int *optlen) {
    if (usock_get(s, NULL) && level == IPPROTO_TCP) {
        COUNT(H_getsockopt);
        if (optval && optlen && *optlen >= 4) memset(optval, 0, 4);
        return 0;
    }
    return Real_getsockopt(s, level, optname, optval, optlen);
}
static int WSAAPI My_getsockname(SOCKET s, struct sockaddr *name, int *namelen) {
    if (usock_get(s, NULL) && name && namelen && *namelen >= (int)sizeof(struct sockaddr_in)) {
        COUNT(H_getsockname);
        struct sockaddr_in *in = (struct sockaddr_in *)name;
        ZeroMemory(in, sizeof *in);
        in->sin_family = AF_INET;
        in->sin_addr.s_addr = htonl(0x7F000001);
        in->sin_port = htons(54321);
        *namelen = sizeof(struct sockaddr_in);
        return 0;
    }
    return Real_getsockname(s, name, namelen);
}
static int WSAAPI My_getpeername(SOCKET s, struct sockaddr *name, int *namelen) {
    usock_entry_t ue;
    if (usock_get(s, &ue) && name && namelen && *namelen >= (int)sizeof(struct sockaddr_in)) {
        COUNT(H_getpeername);
        memcpy(name, &ue.peer, sizeof(struct sockaddr_in));
        *namelen = sizeof(struct sockaddr_in);
        return 0;
    }
    return Real_getpeername(s, name, namelen);
}
DECL(HANDLE, CreateIoCompletionPort, (HANDLE fh, HANDLE existing, ULONG_PTR key, DWORD threads)) {
    HANDLE h = Real_CreateIoCompletionPort(fh, existing, key, threads);
    if (h && existing && g_unix_switch[0] && usock_get((SOCKET)fh, NULL)) {
        COUNT(H_CreateIoCompletionPort);
        usock_set_iocp((SOCKET)fh, h, key);
    }
    return h;
}
DECL(BOOL, SetFileCompletionNotificationModes, (HANDLE fh, UCHAR flags)) {
    BOOL ok = Real_SetFileCompletionNotificationModes(fh, flags);
    if (ok && g_unix_switch[0] && usock_get((SOCKET)fh, NULL)) {
        COUNT(H_SetFileCompletionNotificationModes);
        usock_set_notif((SOCKET)fh, flags);
    }
    return ok;
}

typedef int (WSAAPI *connect_t)(SOCKET, const struct sockaddr *, int);
static connect_t Real_connect;

static DWORD probe_real_ext_connect_err(const struct sockaddr *sa, int len) {
    t_in_net = 1;
    SOCKET ts = Real_WSASocketW ? Real_WSASocketW(sa->sa_family, SOCK_STREAM, IPPROTO_TCP, NULL, 0, WSA_FLAG_OVERLAPPED)
                                : Real_socket(sa->sa_family, SOCK_STREAM, IPPROTO_TCP);
    DWORD err = WSAENETUNREACH;
    if (ts != INVALID_SOCKET) {
        if (Real_connect(ts, sa, len) == 0) err = 0;
        else err = (DWORD)WSAGetLastError();
        Real_closesocket(ts);
    }
    t_in_net = 0;
    return err ? err : WSAEACCES;
}


static int WSAAPI My_connect(SOCKET s, const struct sockaddr *sa, int len) {
    if (is_passthrough_mode() || t_in_net) return Real_connect(s, sa, len);
    struct sockaddr_storage tmp; COUNT(H_connect);
    int r = net_route(s, sa, len, &tmp);
    usock_entry_t ue;
    if (usock_get(s, &ue)) {
        if (r < 0) {
            COUNT(H_NET_BLOCKED);
            WSASetLastError(g_net_passthrough_ext ? (int)probe_real_ext_connect_err(sa, len) : WSAENETUNREACH);
            return SOCKET_ERROR;
        }
        usock_set_peer(s, sa);
        tear_sockaddr_un_t su; ZeroMemory(&su, sizeof su);
        su.sun_family = AF_UNIX;
        strncpy(su.sun_path, g_unix_switch, sizeof(su.sun_path) - 1);
        COUNT(H_UNIX_BRIDGE_CONN);
        u_long z = 0, one = 1;
        if (ue.nonblocking && Real_ioctlsocket) Real_ioctlsocket(s, FIONBIO, &z);
        int cr = Real_connect(s, (struct sockaddr *)&su, sizeof su);
        int cerr = WSAGetLastError();
        if (ue.nonblocking && Real_ioctlsocket) Real_ioctlsocket(s, FIONBIO, &one);
        if (cr == SOCKET_ERROR) WSASetLastError(cerr);
        return cr;
    }
    if (r < 0) {
        if (r == -1 && g_net_passthrough_ext) return Real_connect(s, sa, len);
        COUNT(H_NET_BLOCKED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_blocked); WSASetLastError(r == -2 ? WSAEACCES : WSAENETUNREACH); return SOCKET_ERROR;
    }
    if (r > 0) { COUNT(H_NET_REDIRECTED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_redirect); if (socket_is_udp(s)) record_udp_peer(s, sa); return Real_connect(s, (struct sockaddr *)&tmp, len); }
    return Real_connect(s, sa, len);
}
typedef int (WSAAPI *WSAConnect_t)(SOCKET, const struct sockaddr *, int, LPWSABUF, LPWSABUF, LPQOS, LPQOS); static WSAConnect_t Real_WSAConnect;
static int WSAAPI My_WSAConnect(SOCKET s, const struct sockaddr *sa, int len, LPWSABUF a, LPWSABUF b, LPQOS c, LPQOS d) {
    if (is_passthrough_mode()) return Real_WSAConnect(s, sa, len, a, b, c, d);
    struct sockaddr_storage tmp; COUNT(H_WSAConnect);
    int r = net_route(s, sa, len, &tmp);
    if (r < 0) { COUNT(H_NET_BLOCKED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_blocked); WSASetLastError(r == -2 ? WSAEACCES : WSAENETUNREACH); return SOCKET_ERROR; }
    if (r > 0) { COUNT(H_NET_REDIRECTED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_redirect); if (socket_is_udp(s)) record_udp_peer(s, sa); }
    return Real_WSAConnect(s, r > 0 ? (struct sockaddr *)&tmp : sa, len, a, b, c, d);
}
typedef int (WSAAPI *send_fn_t)(SOCKET, const char *, int, int);
static LPFN_CONNECTEX Real_ConnectEx;
static BOOL PASCAL My_ConnectEx(SOCKET s, const struct sockaddr *sa, int len, PVOID buf, DWORD n, LPDWORD sent, LPOVERLAPPED ov) {
    if (is_passthrough_mode()) return Real_ConnectEx(s, sa, len, buf, n, sent, ov);
    struct sockaddr_storage tmp; COUNT(H_ConnectEx);
    int r = net_route(s, sa, len, &tmp);
    usock_entry_t ue;
    if (usock_get(s, &ue)) {
        if (r < 0) {
            COUNT(H_NET_BLOCKED);
            WSASetLastError(g_net_passthrough_ext ? (int)probe_real_ext_connect_err(sa, len) : WSAENETUNREACH);
            return FALSE;
        }
        usock_set_peer(s, sa);
        tear_sockaddr_un_t su; ZeroMemory(&su, sizeof su);
        su.sun_family = AF_UNIX;
        strncpy(su.sun_path, g_unix_switch, sizeof(su.sun_path) - 1);
        COUNT(H_UNIX_BRIDGE_CONN);
        if (Real_ConnectEx) {
            BOOL cok = Real_ConnectEx(s, (struct sockaddr *)&su, sizeof su, buf, n, sent, ov);
            if (cok || WSAGetLastError() == ERROR_IO_PENDING) return cok;
        }
        /* Synchronous AF_UNIX connect fallback + IOCP/OVERLAPPED completion */
        u_long z = 0, one = 1;
        if (ue.nonblocking && Real_ioctlsocket) Real_ioctlsocket(s, FIONBIO, &z);
        int cr = Real_connect(s, (struct sockaddr *)&su, sizeof su);
        int cerr = WSAGetLastError();
        if (ue.nonblocking && Real_ioctlsocket) Real_ioctlsocket(s, FIONBIO, &one);
        if (cr == SOCKET_ERROR && cerr != WSAEISCONN) { WSASetLastError(cerr); return FALSE; }
        DWORD bsent = 0;
        if (buf && n > 0) {
            send_fn_t sfn = (send_fn_t)GetProcAddress(GetModuleHandleW(L"ws2_32.dll"), "send");
            int sn = sfn ? sfn(s, (const char *)buf, (int)n, 0) : 0;
            if (sn > 0) bsent = (DWORD)sn;
        }
        if (sent) *sent = bsent;
        if (ov) {
            ov->Internal = 0;
            ov->InternalHigh = bsent;
            if ((ue.notif_flags & 0x1 /* FILE_SKIP_COMPLETION_PORT_ON_SUCCESS */) || !ue.iocp) {
                if (!(ue.notif_flags & 0x2) && ov->hEvent && ((uintptr_t)ov->hEvent & 1) == 0)
                    SetEvent(ov->hEvent);
                return TRUE;
            }
            PostQueuedCompletionStatus(ue.iocp, bsent, ue.comp_key, ov);
            WSASetLastError(WSA_IO_PENDING);
            return FALSE;
        }
        return TRUE;
    }
    if (r < 0) {
        if (r == -1 && g_net_passthrough_ext) return Real_ConnectEx(s, sa, len, buf, n, sent, ov);
        COUNT(H_NET_BLOCKED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_blocked); WSASetLastError(r == -2 ? WSAEACCES : WSAENETUNREACH); return FALSE;
    }
    if (r > 0) { COUNT(H_NET_REDIRECTED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_redirect); }
    return Real_ConnectEx(s, r > 0 ? (struct sockaddr *)&tmp : sa, len, buf, n, sent, ov);
}
typedef int (WSAAPI *WSAIoctl_t)(SOCKET, DWORD, LPVOID, DWORD, LPVOID, DWORD, LPDWORD, LPWSAOVERLAPPED, LPWSAOVERLAPPED_COMPLETION_ROUTINE);
static WSAIoctl_t Real_WSAIoctl;
static int WSAAPI My_WSAIoctl(SOCKET s, DWORD code, LPVOID in, DWORD inlen, LPVOID out, DWORD outlen, LPDWORD ret,
                              LPWSAOVERLAPPED ov, LPWSAOVERLAPPED_COMPLETION_ROUTINE cr) {
    static const GUID connectex = WSAID_CONNECTEX;
    int r = Real_WSAIoctl(s, code, in, inlen, out, outlen, ret, ov, cr);
    if (code == SIO_GET_EXTENSION_FUNCTION_POINTER && in && inlen >= sizeof(GUID) &&
        memcmp(in, &connectex, sizeof(GUID)) == 0 && out && outlen >= sizeof(void *)) {
        COUNT(H_WSAIoctl);
        if (r == 0) Real_ConnectEx = *(LPFN_CONNECTEX *)out;
        *(LPFN_CONNECTEX *)out = My_ConnectEx;
        if (ret) *ret = sizeof(void *);
        return 0;
    }
    /* SIO_BASE_HANDLE (0x48000022) / SIO_BSP_HANDLE_POLL (0x4800001D) fallback for AF_UNIX */
    if (r != 0 && (code == 0x48000022 || code == 0x4800001D) && usock_get(s, NULL) && out && outlen >= sizeof(SOCKET)) {
        *(SOCKET *)out = s;
        if (ret) *ret = sizeof(SOCKET);
        return 0;
    }
    return r;
}

typedef int (WSAAPI *sendto_t)(SOCKET, const char *, int, int, const struct sockaddr *, int); static sendto_t Real_sendto;
static int WSAAPI My_sendto(SOCKET s, const char *buf, int len, int flags, const struct sockaddr *to, int tolen) {
    if (is_passthrough_mode()) return Real_sendto(s, buf, len, flags, to, tolen);
    struct sockaddr_storage tmp; COUNT(H_sendto);
    if (to) {
        int r = net_route_ex(s, to, tolen, &tmp, 1);
        if (r < 0 && !(r == -1 && g_net_passthrough_ext)) { COUNT(H_NET_BLOCKED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_blocked); WSASetLastError(r == -2 ? WSAEACCES : WSAENETUNREACH); return SOCKET_ERROR; }
        if (r > 0) { COUNT(H_NET_REDIRECTED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_redirect); record_udp_peer(s, to); return Real_sendto(s, buf, len, flags, (struct sockaddr *)&tmp, tolen); }
    }
    return Real_sendto(s, buf, len, flags, to, tolen);
}
typedef int (WSAAPI *WSASendTo_t)(SOCKET, LPWSABUF, DWORD, LPDWORD, DWORD, const struct sockaddr *, int, LPWSAOVERLAPPED, LPWSAOVERLAPPED_COMPLETION_ROUTINE);
static WSASendTo_t Real_WSASendTo;
static int WSAAPI My_WSASendTo(SOCKET s, LPWSABUF bufs, DWORD cnt, LPDWORD sent, DWORD flags, const struct sockaddr *to, int tolen,
                               LPWSAOVERLAPPED ov, LPWSAOVERLAPPED_COMPLETION_ROUTINE cr) {
    if (is_passthrough_mode()) return Real_WSASendTo(s, bufs, cnt, sent, flags, to, tolen, ov, cr);
    struct sockaddr_storage tmp; COUNT(H_WSASendTo);
    if (to) {
        int r = net_route_ex(s, to, tolen, &tmp, 1);
        if (r < 0 && !(r == -1 && g_net_passthrough_ext)) { COUNT(H_NET_BLOCKED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_blocked); WSASetLastError(r == -2 ? WSAEACCES : WSAENETUNREACH); return SOCKET_ERROR; }
        if (r > 0) { COUNT(H_NET_REDIRECTED); InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_redirect); record_udp_peer(s, to); return Real_WSASendTo(s, bufs, cnt, sent, flags, (struct sockaddr *)&tmp, tolen, ov, cr); }
    }
    return Real_WSASendTo(s, bufs, cnt, sent, flags, to, tolen, ov, cr);
}
typedef int (WSAAPI *recvfrom_t)(SOCKET, char *, int, int, struct sockaddr *, int *); static recvfrom_t Real_recvfrom;
static int WSAAPI My_recvfrom(SOCKET s, char *buf, int len, int flags, struct sockaddr *from, int *fromlen) {
    if (is_passthrough_mode()) return Real_recvfrom(s, buf, len, flags, from, fromlen);
    COUNT(H_recvfrom);
    int r = Real_recvfrom(s, buf, len, flags, from, fromlen);
    if (r >= 0) restore_udp_peer(s, from, fromlen);
    return r;
}
typedef int (WSAAPI *WSARecvFrom_t)(SOCKET, LPWSABUF, DWORD, LPDWORD, LPDWORD, struct sockaddr *, LPINT, LPWSAOVERLAPPED, LPWSAOVERLAPPED_COMPLETION_ROUTINE);
static WSARecvFrom_t Real_WSARecvFrom;
static int WSAAPI My_WSARecvFrom(SOCKET s, LPWSABUF bufs, DWORD cnt, LPDWORD recvd, LPDWORD flags, struct sockaddr *from, LPINT fromlen,
                                 LPWSAOVERLAPPED ov, LPWSAOVERLAPPED_COMPLETION_ROUTINE cr) {
    if (is_passthrough_mode()) return Real_WSARecvFrom(s, bufs, cnt, recvd, flags, from, fromlen, ov, cr);
    COUNT(H_WSARecvFrom);
    int r = Real_WSARecvFrom(s, bufs, cnt, recvd, flags, from, fromlen, ov, cr);
    if (r == 0) restore_udp_peer(s, from, fromlen);
    return r;
}

static int dns_route_w(PCWSTR name) {
    if (!name || !*name || is_passthrough_mode()) return 0;
    int block_ext = (effective_net_strict() >= 1 || g_switch_port != 0 || g_udp_switch_port != 0 || g_unix_switch[0] != 0);
    size_t n = wcslen(name);
    IN_ADDR a4; IN6_ADDR a6;
    if (InetPtonW(AF_INET, name, &a4) == 1) {
        uint32_t ip = ntohl(a4.s_addr);
        if ((ip >> 16) == 0x7F4D) return 1;
        if ((ip >> 24) == 127 || ip == 0) return 0;
        return block_ext ? -2 : 0; /* literal external IP */
    }
    if (InetPtonW(AF_INET6, name, &a6) == 1) {
        if (IN6_IS_ADDR_LOOPBACK(&a6) || IN6_IS_ADDR_UNSPECIFIED(&a6)) return 0;
        if (IN6_IS_ADDR_V4MAPPED(&a6)) {
            const uint8_t *b = a6.u.Byte;
            uint32_t ip = ((uint32_t)b[12] << 24) | ((uint32_t)b[13] << 16) | ((uint32_t)b[14] << 8) | b[15];
            if ((ip >> 16) == 0x7F4D) return 1;
            if ((ip >> 24) == 127) return 0;
        }
        return block_ext ? -2 : 0;
    }
    if (_wcsicmp(name, L"localhost") == 0 || _wcsicmp(name, L"localhost.") == 0) return 0;
    if (n >= 10 && _wcsicmp(name + n - 10, L".tear.test") == 0) return 1;
    return block_ext ? -1 : 0;
}
static int dns_route_a(PCSTR name) {
    wchar_t w[512];
    if (!name) return 0;
    if (!MultiByteToWideChar(CP_UTF8, 0, name, -1, w, 512)) return -1;
    return dns_route_w(w);
}

typedef BOOL (PASCAL *WSAConnectByNameW_t)(SOCKET, LPWSTR, LPWSTR, LPDWORD, LPSOCKADDR, LPDWORD, LPSOCKADDR, const struct timeval *, LPWSAOVERLAPPED);
static WSAConnectByNameW_t Real_WSAConnectByNameW;
static BOOL PASCAL My_WSAConnectByNameW(SOCKET s, LPWSTR node, LPWSTR srv, LPDWORD loclen, LPSOCKADDR loc, LPDWORD remlen, LPSOCKADDR rem,
                                        const struct timeval *tv, LPWSAOVERLAPPED ov) {
    if (is_passthrough_mode()) return Real_WSAConnectByNameW(s, node, srv, loclen, loc, remlen, rem, tv, ov);
    COUNT(H_WSAConnectByNameW);
    int net_strict = effective_net_strict();
    int d = dns_route_w(node);
    if (net_strict >= 1) {
        if (d == -1) { COUNT(H_NET_BLOCKED); WSASetLastError(WSAHOST_NOT_FOUND); return FALSE; }
        if (d == -2) { COUNT(H_NET_BLOCKED); WSASetLastError(WSAENETUNREACH); return FALSE; }
        if (net_strict >= 2 && d == 0) {
            int p = srv ? _wtoi(srv) : 0;
            if (p <= 0 && srv && srv[0]) {
                char srvA[128];
                if (WideCharToMultiByte(CP_UTF8, 0, srv, -1, srvA, (int)sizeof(srvA), NULL, NULL) > 0) {
                    struct servent *se = getservbyname(srvA, NULL);
                    if (se) p = (int)ntohs((uint16_t)se->s_port);
                }
            }
            if (p <= 0 || p > 65535 || !is_allowed_loopback_port((uint16_t)p)) {
                COUNT(H_NET_BLOCKED);
                WSASetLastError(WSAENETUNREACH);
                return FALSE;
            }
        }
    }
    if (d == 1 && g_switch_port) {
        wchar_t hostW[] = L"127.0.0.1", portW[16];
        swprintf(portW, 16, L"%u", (unsigned)g_switch_port);
        COUNT(H_NET_REDIRECTED);
        return Real_WSAConnectByNameW(s, hostW, portW, loclen, loc, remlen, rem, tv, ov);
    }
    return Real_WSAConnectByNameW(s, node, srv, loclen, loc, remlen, rem, tv, ov);
}
typedef BOOL (PASCAL *WSAConnectByNameA_t)(SOCKET, LPCSTR, LPCSTR, LPDWORD, LPSOCKADDR, LPDWORD, LPSOCKADDR, const struct timeval *, LPWSAOVERLAPPED);
static WSAConnectByNameA_t Real_WSAConnectByNameA;
static BOOL PASCAL My_WSAConnectByNameA(SOCKET s, LPCSTR node, LPCSTR srv, LPDWORD loclen, LPSOCKADDR loc, LPDWORD remlen, LPSOCKADDR rem,
                                        const struct timeval *tv, LPWSAOVERLAPPED ov) {
    if (is_passthrough_mode()) return Real_WSAConnectByNameA(s, node, srv, loclen, loc, remlen, rem, tv, ov);
    COUNT(H_WSAConnectByNameA);
    int net_strict = effective_net_strict();
    int d = dns_route_a(node);
    if (net_strict >= 1) {
        if (d == -1) { COUNT(H_NET_BLOCKED); WSASetLastError(WSAHOST_NOT_FOUND); return FALSE; }
        if (d == -2) { COUNT(H_NET_BLOCKED); WSASetLastError(WSAENETUNREACH); return FALSE; }
        if (net_strict >= 2 && d == 0) {
            int p = srv ? atoi(srv) : 0;
            if (p <= 0 && srv && srv[0]) {
                struct servent *se = getservbyname(srv, NULL);
                if (se) p = (int)ntohs((uint16_t)se->s_port);
            }
            if (p <= 0 || p > 65535 || !is_allowed_loopback_port((uint16_t)p)) {
                COUNT(H_NET_BLOCKED);
                WSASetLastError(WSAENETUNREACH);
                return FALSE;
            }
        }
    }
    if (d == 1 && g_switch_port) {
        char portA[16]; sprintf(portA, "%u", (unsigned)g_switch_port);
        COUNT(H_NET_REDIRECTED);
        return Real_WSAConnectByNameA(s, "127.0.0.1", portA, loclen, loc, remlen, rem, tv, ov);
    }
    return Real_WSAConnectByNameA(s, node, srv, loclen, loc, remlen, rem, tv, ov);
}

typedef INT (WSAAPI *getaddrinfo_t)(PCSTR, PCSTR, const ADDRINFOA *, PADDRINFOA *); static getaddrinfo_t Real_getaddrinfo;
static INT WSAAPI My_getaddrinfo(PCSTR n, PCSTR s, const ADDRINFOA *h, PADDRINFOA *r) {
    if (is_passthrough_mode()) return Real_getaddrinfo(n, s, h, r);
    COUNT(H_getaddrinfo);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_dns);
    int d = dns_route_a(n);
    if (d == -1) {
        COUNT(H_NET_BLOCKED);
        InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_blocked);
        WSASetLastError(WSAHOST_NOT_FOUND);
        return WSAHOST_NOT_FOUND;
    }
    if (d == 1) {
        ADDRINFOA hh;
        ZeroMemory(&hh, sizeof(hh));
        if (h) hh = *h;
        hh.ai_family = AF_INET;
#ifdef AI_CANONNAME
        hh.ai_flags &= ~AI_CANONNAME;
#endif
#ifdef AI_ADDRCONFIG
        hh.ai_flags &= ~AI_ADDRCONFIG;
#endif
#ifdef AI_V4MAPPED
        hh.ai_flags &= ~AI_V4MAPPED;
#endif
        hh.ai_flags |= AI_NUMERICHOST;
        return Real_getaddrinfo("127.77.0.1", s, &hh, r);
    }
    return Real_getaddrinfo(n, s, h, r);
}
typedef INT (WSAAPI *GetAddrInfoW_t)(PCWSTR, PCWSTR, const ADDRINFOW *, PADDRINFOW *); static GetAddrInfoW_t Real_GetAddrInfoW;
static INT WSAAPI My_GetAddrInfoW(PCWSTR n, PCWSTR s, const ADDRINFOW *h, PADDRINFOW *r) {
    if (is_passthrough_mode()) return Real_GetAddrInfoW(n, s, h, r);
    COUNT(H_GetAddrInfoW);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_dns);
    int d = dns_route_w(n);
    if (d == -1) {
        COUNT(H_NET_BLOCKED);
        InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_blocked);
        WSASetLastError(WSAHOST_NOT_FOUND);
        return WSAHOST_NOT_FOUND;
    }
    if (d == 1) {
        ADDRINFOW hh;
        ZeroMemory(&hh, sizeof(hh));
        if (h) hh = *h;
        hh.ai_family = AF_INET;
#ifdef AI_CANONNAME
        hh.ai_flags &= ~AI_CANONNAME;
#endif
#ifdef AI_ADDRCONFIG
        hh.ai_flags &= ~AI_ADDRCONFIG;
#endif
#ifdef AI_V4MAPPED
        hh.ai_flags &= ~AI_V4MAPPED;
#endif
        hh.ai_flags |= AI_NUMERICHOST;
        return Real_GetAddrInfoW(L"127.77.0.1", s, &hh, r);
    }
    return Real_GetAddrInfoW(n, s, h, r);
}
typedef INT (WSAAPI *GetAddrInfoExW_t)(PCWSTR, PCWSTR, DWORD, LPGUID, const ADDRINFOEXW *, PADDRINFOEXW *, struct timeval *,
                                      LPOVERLAPPED, LPLOOKUPSERVICE_COMPLETION_ROUTINE, LPHANDLE);
static GetAddrInfoExW_t Real_GetAddrInfoExW;
static INT WSAAPI My_GetAddrInfoExW(PCWSTR n, PCWSTR s, DWORD ns, LPGUID id, const ADDRINFOEXW *h, PADDRINFOEXW *r,
                                    struct timeval *tv, LPOVERLAPPED ov, LPLOOKUPSERVICE_COMPLETION_ROUTINE cr, LPHANDLE hn) {
    if (is_passthrough_mode()) return Real_GetAddrInfoExW(n, s, ns, id, h, r, tv, ov, cr, hn);
    COUNT(H_GetAddrInfoExW);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_dns);
    int d = dns_route_w(n);
    if (d == -1) {
        COUNT(H_NET_BLOCKED);
        InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_net_blocked);
        WSASetLastError(WSAHOST_NOT_FOUND);
        if (ov) { ov->Internal = (ULONG_PTR)WSAHOST_NOT_FOUND; if (ov->hEvent) SetEvent(ov->hEvent); }
        return WSAHOST_NOT_FOUND;
    }
    if (d == 1) {
        ADDRINFOEXW hh;
        ZeroMemory(&hh, sizeof(hh));
        if (h) hh = *h;
        hh.ai_family = AF_INET;
#ifdef AI_CANONNAME
        hh.ai_flags &= ~AI_CANONNAME;
#endif
#ifdef AI_ADDRCONFIG
        hh.ai_flags &= ~AI_ADDRCONFIG;
#endif
#ifdef AI_V4MAPPED
        hh.ai_flags &= ~AI_V4MAPPED;
#endif
        hh.ai_flags |= AI_NUMERICHOST;
        return Real_GetAddrInfoExW(L"127.77.0.1", s, ns, id, &hh, r, tv, ov, cr, hn);
    }
    return Real_GetAddrInfoExW(n, s, ns, id, h, r, tv, ov, cr, hn);
}

/* ---------- child processes & thread pinning ---------- */
static int wcs_icontains(const wchar_t *hay, const wchar_t *needle) {
    if (!hay || !needle || !*needle) return 0;
    size_t nl = wcslen(needle);
    for (const wchar_t *p = hay; *p; p++) {
        size_t i = 0;
        while (i < nl && p[i]) {
            wchar_t a = p[i], b = needle[i];
            if (a >= L'A' && a <= L'Z') a = (wchar_t)(a + 32);
            if (b >= L'A' && b <= L'Z') b = (wchar_t)(b + 32);
            if (a != b) break;
            i++;
        }
        if (i == nl) return 1;
    }
    return 0;
}
static wchar_t g_shm_path_saved[4096];
static wchar_t g_saved_allow_ports[512];
static wchar_t g_saved_switch_port[32];
static wchar_t g_saved_udp_switch_port[32];
static wchar_t g_saved_udp_port[32];
static wchar_t g_saved_link_port[32];
static wchar_t g_saved_unix_switch[256];
static wchar_t g_saved_data_dir[4096];
static wchar_t g_saved_shared_dir[4096];
static wchar_t g_saved_ossl_mode[64];
static wchar_t g_saved_single_worker[64];
static wchar_t g_saved_net_passthrough_ext[64];
static wchar_t g_saved_hooks_off[256];
static wchar_t g_saved_hooks_on[256];

static void save_env_w(const wchar_t *name, wchar_t *dst, size_t cap) {
    if (!dst || cap == 0) return;
    dst[0] = 0;
    if (cap < 2) return;
    env_read_w(name, dst, (DWORD)cap);
}

static int is_c_space_w(wchar_t c) {
    return c == L' ' || c == L'\t' || c == L'\n' || c == L'\v' || c == L'\f' || c == L'\r';
}

static int is_c_space_a(char c) {
    return c == ' ' || c == '\t' || c == '\n' || c == '\v' || c == '\f' || c == '\r';
}

static int parse_net_strict_w(const wchar_t *s) {
    if (!s) return 0;
    while (is_c_space_w(*s)) s++;
    if (*s == L'+') s++;
    if (*s < L'0' || *s > L'9') return 0;
    int base = 10;
    if (s[0] == L'0' && (s[1] == L'x' || s[1] == L'X')) {
        s += 2;
        if (!((*s >= L'0' && *s <= L'9') || (*s >= L'a' && *s <= L'f') || (*s >= L'A' && *s <= L'F'))) return 0;
        base = 16;
    }
    wchar_t *end = NULL;
    unsigned long long v = _wcstoui64(s, &end, base);
    if (end == s) return 0;
    if (v > (unsigned long long)TEAR_NET_STRICT_ALL) return TEAR_NET_STRICT_ALL;
    return (int)v;
}

static int parse_net_strict_a(const char *s) {
    if (!s) return 0;
    while (is_c_space_a(*s)) s++;
    if (*s == '+') s++;
    if (*s < '0' || *s > '9') return 0;
    int base = 10;
    if (s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) {
        s += 2;
        if (!((*s >= '0' && *s <= '9') || (*s >= 'a' && *s <= 'f') || (*s >= 'A' && *s <= 'F'))) return 0;
        base = 16;
    }
    char *end = NULL;
    unsigned long long v = _strtoui64(s, &end, base);
    if (end == s) return 0;
    if (v > (unsigned long long)TEAR_NET_STRICT_ALL) return TEAR_NET_STRICT_ALL;
    return (int)v;
}

static int child_shm_path_matches_saved_w(const wchar_t *child) {
    return child && child[0] && _wcsicmp(child, g_shm_path_saved) == 0;
}
static int child_shm_path_matches_saved_a(const char *child) {
    if (!child || !child[0]) return 0;
    wchar_t w[4096];
    int n = MultiByteToWideChar(CP_ACP, 0, child, -1, w, 4096);
    return n > 0 && _wcsicmp(w, g_shm_path_saved) == 0;
}
static LPVOID build_env_with_shm(LPVOID env, DWORD fl, DWORD *out_fl, BOOL inherit_on_null, BOOL *out_failed) {
    *out_fl = fl;
    if (out_failed) *out_failed = FALSE;
    int have_saved_shm = (g_shm_path_saved[0] != 0);
    static const wchar_t pfx_w[] = L"TEAR_SHM_PATH=";
    const size_t pfx_w_len = 14;
    static const wchar_t strict_pfx_w[] = L"TEAR_NET_STRICT=";
    static const char strict_pfx_a[] = "TEAR_NET_STRICT=";
    const size_t strict_pfx_len = 16;
    static const struct { const wchar_t *name; const wchar_t *pfx; size_t pfx_len; const wchar_t *kv; size_t kv_len; } req_w[] = {
        { L"TZ",                          L"TZ=",                          3, L"TZ=UTC",                        6 },
        { L"LC_ALL",                      L"LC_ALL=",                      7, L"LC_ALL=C",                      8 },
        { L"LANG",                        L"LANG=",                        5, L"LANG=C",                        6 },
        { L"OPENSSL_ia32cap",             L"OPENSSL_ia32cap=",            16, L"OPENSSL_ia32cap=0:0",          19 },
        { L"OPENSSL_armcap",              L"OPENSSL_armcap=",             15, L"OPENSSL_armcap=0",             16 },
        { L"SWIFT_DETERMINISTIC_HASHING", L"SWIFT_DETERMINISTIC_HASHING=",28, L"SWIFT_DETERMINISTIC_HASHING=1",29 },
    };
    const size_t n_req = sizeof(req_w) / sizeof(req_w[0]);
    /* Propagate and enforce sandbox/policy env vars captured at parent init() so a child
     * spawned with a custom or mutated environment cannot escape network or path isolation.
     * Because Windows has no kernel netns/Seatbelt layer beneath tear_det.dll:
     *  1) TEAR_NET_STRICT is computed monotonically as max(parent_strict, child_max_strict)
     *     (where parent_strict = max(g_net_strict, effective_net_strict())) and ALWAYS
     *     re-emitted as a canonical single-digit "1" or "2" after stripping all old entries,
     *     eliminating length/padding/duplicate-key mismatches with child init().
     *  2) Hook-gating / passthrough escape switches (TEAR_NET_PASSTHROUGH_EXT,
     *     TEAR_HOOKS_OFF, TEAR_HOOKS_ON) are ALWAYS locked to parent values (or stripped
     *     if unset in parent) so a child cannot disable net/fs/clock hooks or bypass blocks.
     *  3) Network/path isolation boundary vars (allowlist ports, switch/link ports, unix
     *     switch, data/shared dirs) are locked to parent values when configured, and
     *     stripped if child-injected when parent_strict >= TEAR_NET_STRICT_ALL (2).
     *  4) Runtime-tuning vars (TEAR_OSSL_MODE, TEAR_SINGLE_WORKER) preserve non-empty
     *     child overrides but restore parent values when omitted or set empty ("NAME="). */
    int eff_strict = effective_net_strict();
    int parent_strict = (eff_strict > g_net_strict) ? eff_strict : g_net_strict;
    enum {
        POL_ALLOW_PORTS = 0,
        POL_SWITCH_PORT,
        POL_UDP_SWITCH_PORT,
        POL_UDP_PORT,
        POL_LINK_PORT,
        POL_UNIX_SWITCH,
        POL_DATA_DIR,
        POL_SHARED_DIR,
        POL_NET_PASSTHROUGH_EXT,
        POL_HOOKS_OFF,
        POL_HOOKS_ON,
        POL_OSSL_MODE,
        POL_SINGLE_WORKER,
        N_POL
    };
    enum { LOCK_SOFT = 0, LOCK_ISOLATION = 1, LOCK_ALWAYS = 2 };
    const struct {
        const wchar_t *name_w;
        const wchar_t *pfx_w;
        size_t pfx_len;
        const char *pfx_a;
        const wchar_t *val_w;
        int lock_mode;
    } pol[N_POL] = {
        { L"TEAR_ALLOW_LOOPBACK_PORTS", L"TEAR_ALLOW_LOOPBACK_PORTS=", 26, "TEAR_ALLOW_LOOPBACK_PORTS=", g_saved_allow_ports,         LOCK_ISOLATION },
        { L"TEAR_SWITCH_PORT",          L"TEAR_SWITCH_PORT=",          17, "TEAR_SWITCH_PORT=",          g_saved_switch_port,         LOCK_ISOLATION },
        { L"TEAR_UDP_SWITCH_PORT",      L"TEAR_UDP_SWITCH_PORT=",      21, "TEAR_UDP_SWITCH_PORT=",      g_saved_udp_switch_port,     LOCK_ISOLATION },
        { L"TEAR_UDP_PORT",             L"TEAR_UDP_PORT=",             14, "TEAR_UDP_PORT=",             g_saved_udp_port,            LOCK_ISOLATION },
        { L"TEAR_LINK_PORT",            L"TEAR_LINK_PORT=",            15, "TEAR_LINK_PORT=",            g_saved_link_port,           LOCK_ISOLATION },
        { L"TEAR_UNIX_SWITCH",          L"TEAR_UNIX_SWITCH=",          17, "TEAR_UNIX_SWITCH=",          g_saved_unix_switch,         LOCK_ISOLATION },
        { L"TEAR_DATA_DIR",             L"TEAR_DATA_DIR=",             14, "TEAR_DATA_DIR=",             g_saved_data_dir,            LOCK_ISOLATION },
        { L"TEAR_SHARED_DIR",           L"TEAR_SHARED_DIR=",           16, "TEAR_SHARED_DIR=",           g_saved_shared_dir,          LOCK_ISOLATION },
        { L"TEAR_NET_PASSTHROUGH_EXT",  L"TEAR_NET_PASSTHROUGH_EXT=",  25, "TEAR_NET_PASSTHROUGH_EXT=",  g_saved_net_passthrough_ext, LOCK_ALWAYS },
        { L"TEAR_HOOKS_OFF",            L"TEAR_HOOKS_OFF=",            15, "TEAR_HOOKS_OFF=",            g_saved_hooks_off,           LOCK_ALWAYS },
        { L"TEAR_HOOKS_ON",             L"TEAR_HOOKS_ON=",             14, "TEAR_HOOKS_ON=",             g_saved_hooks_on,            LOCK_ALWAYS },
        { L"TEAR_OSSL_MODE",            L"TEAR_OSSL_MODE=",            15, "TEAR_OSSL_MODE=",            g_saved_ossl_mode,           LOCK_SOFT },
        { L"TEAR_SINGLE_WORKER",        L"TEAR_SINGLE_WORKER=",        19, "TEAR_SINGLE_WORKER=",        g_saved_single_worker,       LOCK_SOFT },
    };
    int pol_force[N_POL] = {0};
    for (size_t i = 0; i < N_POL; i++) {
        if (pol[i].lock_mode == LOCK_ALWAYS ||
            (pol[i].lock_mode == LOCK_ISOLATION && (pol[i].val_w[0] != 0 || parent_strict >= (int)TEAR_NET_STRICT_ALL))) {
            pol_force[i] = 1;
        }
    }
    if (g_saved_udp_switch_port[0] || g_saved_udp_port[0]) {
        pol_force[POL_UDP_SWITCH_PORT] = 1;
        pol_force[POL_UDP_PORT] = 1;
    }
    if (!env) {
        LPWCH cur = GetEnvironmentStringsW();
        if (!cur) {
            DWORD e = GetLastError();
            if (!e) e = ERROR_NOT_ENOUGH_MEMORY;
            if (out_failed) *out_failed = TRUE;
            SetLastError(e);
            return NULL;
        }
        size_t total = 0;
        int found_shm = 0;
        const wchar_t *child_shm_val = NULL;
        int has_tzdir = 0;
        int has_shm_env_entry = 0;
        int strict_entries = 0;
        int strict_noncanonical = 0;
        int child_max_strict = 0;
        int found_req[6] = {0, 0, 0, 0, 0, 0};
        int found_pol[N_POL] = {0};
        int pol_entries[N_POL] = {0};
        int pol_mismatch = 0;
        for (const wchar_t *p = cur; *p; p += wcslen(p) + 1) {
            if (_wcsnicmp(p, L"TZDIR=", 6) == 0) has_tzdir = 1;
            if (_wcsnicmp(p, L"TEAR_SEED=", 10) == 0 || _wcsnicmp(p, L"TEAR_TIMER_MODE=", 16) == 0) {
                has_shm_env_entry = 1;
            }
            if (_wcsnicmp(p, pfx_w, pfx_w_len) == 0) {
                found_shm = 1;
                if (!child_shm_val) child_shm_val = p + pfx_w_len;
            }
            if (_wcsnicmp(p, strict_pfx_w, strict_pfx_len) == 0) {
                const wchar_t *sv_str = p + strict_pfx_len;
                int sv = parse_net_strict_w(sv_str);
                strict_entries++;
                if (sv > child_max_strict) child_max_strict = sv;
                if (!(sv_str[0] == (wchar_t)(L'0' + sv) && sv_str[1] == 0)) strict_noncanonical = 1;
            } else {
                for (size_t i = 0; i < N_POL; i++) {
                    if (_wcsnicmp(p, pol[i].pfx_w, pol[i].pfx_len) == 0) {
                        pol_entries[i]++;
                        if (pol_force[i]) {
                            if (!pol[i].val_w[0] ||
                                wcscmp(p + pol[i].pfx_len, pol[i].val_w) != 0 ||
                                pol_entries[i] > 1) {
                                pol_mismatch = 1;
                            }
                        } else if (pol[i].val_w[0] && p[pol[i].pfx_len] == 0) {
                            pol_mismatch = 1;
                        } else {
                            found_pol[i] = 1;
                        }
                        break;
                    }
                }
            }
            for (size_t i = 0; i < n_req; i++) {
                if (_wcsnicmp(p, req_w[i].pfx, req_w[i].pfx_len) == 0) found_req[i] = 1;
            }
            total += wcslen(p) + 1;
        }
        int final_strict = (parent_strict > child_max_strict) ? parent_strict : child_max_strict;
        int strip_shm_env = !found_shm || child_shm_path_matches_saved_w(child_shm_val);
        if (!have_saved_shm) strip_shm_env = 0;
        int need_shm = have_saved_shm && !found_shm;
        int strict_needs_rewrite = (final_strict > 0) &&
            (strict_entries != 1 || strict_noncanonical || child_max_strict != final_strict);
        int pol_needs_rewrite = pol_mismatch;
        for (size_t i = 0; !pol_needs_rewrite && i < N_POL; i++) {
            if (pol_force[i]) {
                if (pol[i].val_w[0] && pol_entries[i] != 1) pol_needs_rewrite = 1;
            } else if (pol[i].val_w[0] && !found_pol[i]) {
                pol_needs_rewrite = 1;
            }
        }
        int req_needs_rewrite = 0;
        for (size_t i = 0; !req_needs_rewrite && i < n_req; i++) {
            if (!found_req[i]) req_needs_rewrite = 1;
        }
        if (inherit_on_null && !need_shm && !has_tzdir && !(strip_shm_env && has_shm_env_entry) &&
            !strict_needs_rewrite && !pol_needs_rewrite && !req_needs_rewrite) {
            FreeEnvironmentStringsW(cur);
            return NULL;
        }
        size_t val_len = wcslen(g_shm_path_saved);
        size_t add_len = need_shm ? (pfx_w_len + val_len + 1) : 0;
        if (final_strict > 0) add_len += strict_pfx_len + 2;
        for (size_t i = 0; i < N_POL; i++) {
            int emit = pol_force[i] ? (pol[i].val_w[0] != 0) : (pol[i].val_w[0] != 0 && !found_pol[i]);
            if (emit) {
                add_len += pol[i].pfx_len + wcslen(pol[i].val_w) + 1;
            }
        }
        for (size_t i = 0; i < n_req; i++) {
            if (!found_req[i]) add_len += req_w[i].kv_len + 1;
        }
        wchar_t *buf = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (total + add_len + 1) * sizeof(wchar_t));
        if (!buf) {
            DWORD e = GetLastError();
            if (!e) e = ERROR_NOT_ENOUGH_MEMORY;
            FreeEnvironmentStringsW(cur);
            if (out_failed) *out_failed = TRUE;
            SetLastError(e);
            return NULL;
        }
        size_t pos = 0;
        for (const wchar_t *p = cur; *p; p += wcslen(p) + 1) {
            if (_wcsnicmp(p, L"TZDIR=", 6) == 0) continue;
            if (strip_shm_env && (_wcsnicmp(p, L"TEAR_SEED=", 10) == 0 || _wcsnicmp(p, L"TEAR_TIMER_MODE=", 16) == 0)) continue;
            if (final_strict > 0 && _wcsnicmp(p, strict_pfx_w, strict_pfx_len) == 0) continue;
            int skip_pol = 0;
            for (size_t i = 0; i < N_POL; i++) {
                if (_wcsnicmp(p, pol[i].pfx_w, pol[i].pfx_len) == 0) {
                    if (pol_force[i] || (pol[i].val_w[0] && p[pol[i].pfx_len] == 0)) skip_pol = 1;
                    break;
                }
            }
            if (skip_pol) continue;
            size_t len = wcslen(p) + 1;
            memcpy(buf + pos, p, len * sizeof(wchar_t));
            pos += len;
        }
        if (need_shm) {
            memcpy(buf + pos, pfx_w, pfx_w_len * sizeof(wchar_t));
            pos += pfx_w_len;
            memcpy(buf + pos, g_shm_path_saved, (val_len + 1) * sizeof(wchar_t));
            pos += val_len + 1;
        }
        if (final_strict > 0) {
            const wchar_t *s_kv = (final_strict >= (int)TEAR_NET_STRICT_ALL) ? L"TEAR_NET_STRICT=2" : L"TEAR_NET_STRICT=1";
            memcpy(buf + pos, s_kv, (strict_pfx_len + 2) * sizeof(wchar_t));
            pos += strict_pfx_len + 2;
        }
        for (size_t i = 0; i < N_POL; i++) {
            int emit = pol_force[i] ? (pol[i].val_w[0] != 0) : (pol[i].val_w[0] != 0 && !found_pol[i]);
            if (emit) {
                size_t pv_len = wcslen(pol[i].val_w);
                memcpy(buf + pos, pol[i].pfx_w, pol[i].pfx_len * sizeof(wchar_t));
                pos += pol[i].pfx_len;
                memcpy(buf + pos, pol[i].val_w, (pv_len + 1) * sizeof(wchar_t));
                pos += pv_len + 1;
            }
        }
        for (size_t i = 0; i < n_req; i++) {
            if (!found_req[i]) {
                memcpy(buf + pos, req_w[i].kv, (req_w[i].kv_len + 1) * sizeof(wchar_t));
                pos += req_w[i].kv_len + 1;
            }
        }
        buf[pos] = 0;
        FreeEnvironmentStringsW(cur);
        *out_fl = fl | CREATE_UNICODE_ENVIRONMENT;
        return buf;
    }
    if (fl & CREATE_UNICODE_ENVIRONMENT) {
        size_t total = 0;
        int found_shm = 0;
        const wchar_t *child_shm_val = NULL;
        int dropped_tzdir = 0;
        int dropped_pol = 0;
        int child_max_strict = 0;
        int has_shm_env_entry = 0;
        int found_req[6] = {0, 0, 0, 0, 0, 0};
        int found_pol[N_POL] = {0};
        for (const wchar_t *p = (const wchar_t *)env; *p; p += wcslen(p) + 1) {
            if (_wcsnicmp(p, L"TZDIR=", 6) == 0) { dropped_tzdir = 1; continue; }
            if (_wcsnicmp(p, L"TEAR_SEED=", 10) == 0 || _wcsnicmp(p, L"TEAR_TIMER_MODE=", 16) == 0) {
                has_shm_env_entry = 1;
            }
            if (_wcsnicmp(p, pfx_w, pfx_w_len) == 0) {
                found_shm = 1;
                if (!child_shm_val) child_shm_val = p + pfx_w_len;
            }
            if (_wcsnicmp(p, strict_pfx_w, strict_pfx_len) == 0) {
                int sv = parse_net_strict_w(p + strict_pfx_len);
                if (sv > child_max_strict) child_max_strict = sv;
                total += wcslen(p) + 1;
                continue;
            }
            int matched_pol = 0;
            for (size_t i = 0; i < N_POL; i++) {
                if (_wcsnicmp(p, pol[i].pfx_w, pol[i].pfx_len) == 0) {
                    matched_pol = 1;
                    if (pol_force[i] || (pol[i].val_w[0] && p[pol[i].pfx_len] == 0)) {
                        dropped_pol = 1;
                    } else {
                        found_pol[i] = 1;
                        total += wcslen(p) + 1;
                    }
                    break;
                }
            }
            if (matched_pol) continue;
            for (size_t i = 0; i < n_req; i++) {
                if (_wcsnicmp(p, req_w[i].pfx, req_w[i].pfx_len) == 0) found_req[i] = 1;
            }
            total += wcslen(p) + 1;
        }
        int final_strict = (parent_strict > child_max_strict) ? parent_strict : child_max_strict;
        int strip_shm_env = !found_shm || child_shm_path_matches_saved_w(child_shm_val);
        if (!have_saved_shm) strip_shm_env = 0;
        int dropped_shm_env = strip_shm_env && has_shm_env_entry;
        size_t val_len = wcslen(g_shm_path_saved);
        size_t add_len = (have_saved_shm && !found_shm) ? (pfx_w_len + val_len + 1) : 0;
        if (final_strict > 0) add_len += strict_pfx_len + 2;
        for (size_t i = 0; i < N_POL; i++) {
            int emit = pol_force[i] ? (pol[i].val_w[0] != 0) : (pol[i].val_w[0] != 0 && !found_pol[i]);
            if (emit) {
                add_len += pol[i].pfx_len + wcslen(pol[i].val_w) + 1;
            }
        }
        for (size_t i = 0; i < n_req; i++) {
            if (!found_req[i]) add_len += req_w[i].kv_len + 1;
        }
        if (add_len == 0 && !dropped_tzdir && !dropped_shm_env && !dropped_pol) return NULL;
        wchar_t *buf = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (total + add_len + 1) * sizeof(wchar_t));
        if (!buf) {
            DWORD e = GetLastError();
            if (!e) e = ERROR_NOT_ENOUGH_MEMORY;
            if (out_failed) *out_failed = TRUE;
            SetLastError(e);
            return NULL;
        }
        size_t pos = 0;
        for (const wchar_t *p = (const wchar_t *)env; *p; p += wcslen(p) + 1) {
            if (_wcsnicmp(p, L"TZDIR=", 6) == 0) continue;
            if (strip_shm_env && (_wcsnicmp(p, L"TEAR_SEED=", 10) == 0 || _wcsnicmp(p, L"TEAR_TIMER_MODE=", 16) == 0)) continue;
            if (final_strict > 0 && _wcsnicmp(p, strict_pfx_w, strict_pfx_len) == 0) continue;
            int skip_pol = 0;
            for (size_t i = 0; i < N_POL; i++) {
                if (_wcsnicmp(p, pol[i].pfx_w, pol[i].pfx_len) == 0) {
                    if (pol_force[i] || (pol[i].val_w[0] && p[pol[i].pfx_len] == 0)) skip_pol = 1;
                    break;
                }
            }
            if (skip_pol) continue;
            size_t len = wcslen(p) + 1;
            memcpy(buf + pos, p, len * sizeof(wchar_t));
            pos += len;
        }
        if (have_saved_shm && !found_shm) {
            memcpy(buf + pos, pfx_w, pfx_w_len * sizeof(wchar_t));
            pos += pfx_w_len;
            memcpy(buf + pos, g_shm_path_saved, (val_len + 1) * sizeof(wchar_t));
            pos += val_len + 1;
        }
        if (final_strict > 0) {
            const wchar_t *s_kv = (final_strict >= (int)TEAR_NET_STRICT_ALL) ? L"TEAR_NET_STRICT=2" : L"TEAR_NET_STRICT=1";
            memcpy(buf + pos, s_kv, (strict_pfx_len + 2) * sizeof(wchar_t));
            pos += strict_pfx_len + 2;
        }
        for (size_t i = 0; i < N_POL; i++) {
            int emit = pol_force[i] ? (pol[i].val_w[0] != 0) : (pol[i].val_w[0] != 0 && !found_pol[i]);
            if (emit) {
                size_t pv_len = wcslen(pol[i].val_w);
                memcpy(buf + pos, pol[i].pfx_w, pol[i].pfx_len * sizeof(wchar_t));
                pos += pol[i].pfx_len;
                memcpy(buf + pos, pol[i].val_w, (pv_len + 1) * sizeof(wchar_t));
                pos += pv_len + 1;
            }
        }
        for (size_t i = 0; i < n_req; i++) {
            if (!found_req[i]) {
                memcpy(buf + pos, req_w[i].kv, (req_w[i].kv_len + 1) * sizeof(wchar_t));
                pos += req_w[i].kv_len + 1;
            }
        }
        buf[pos] = 0;
        return buf;
    }
    static const char pfx_a[] = "TEAR_SHM_PATH=";
    const size_t pfx_a_len = 14;
    static const struct { const char *pfx; size_t pfx_len; const char *kv; size_t kv_len; } req_a[] = {
        { "TZ=",                          3, "TZ=UTC",                        6 },
        { "LC_ALL=",                      7, "LC_ALL=C",                      8 },
        { "LANG=",                        5, "LANG=C",                        6 },
        { "OPENSSL_ia32cap=",            16, "OPENSSL_ia32cap=0:0",          19 },
        { "OPENSSL_armcap=",             15, "OPENSSL_armcap=0",             16 },
        { "SWIFT_DETERMINISTIC_HASHING=",28, "SWIFT_DETERMINISTIC_HASHING=1",29 },
    };
    size_t total = 0;
    int found_shm = 0;
    const char *child_shm_val = NULL;
    int dropped_tzdir = 0;
    int dropped_pol = 0;
    int child_max_strict = 0;
    int has_shm_env_entry = 0;
    int found_req[6] = {0, 0, 0, 0, 0, 0};
    int found_pol[N_POL] = {0};
    for (const char *p = (const char *)env; *p; p += strlen(p) + 1) {
        if (_strnicmp(p, "TZDIR=", 6) == 0) { dropped_tzdir = 1; continue; }
        if (_strnicmp(p, "TEAR_SEED=", 10) == 0 || _strnicmp(p, "TEAR_TIMER_MODE=", 16) == 0) {
            has_shm_env_entry = 1;
        }
        if (_strnicmp(p, pfx_a, pfx_a_len) == 0) {
            found_shm = 1;
            if (!child_shm_val) child_shm_val = p + pfx_a_len;
        }
        if (_strnicmp(p, strict_pfx_a, strict_pfx_len) == 0) {
            int sv = parse_net_strict_a(p + strict_pfx_len);
            if (sv > child_max_strict) child_max_strict = sv;
            total += strlen(p) + 1;
            continue;
        }
        int matched_pol = 0;
        for (size_t i = 0; i < N_POL; i++) {
            if (_strnicmp(p, pol[i].pfx_a, pol[i].pfx_len) == 0) {
                matched_pol = 1;
                if (pol_force[i] || (pol[i].val_w[0] && p[pol[i].pfx_len] == '\0')) {
                    dropped_pol = 1;
                } else {
                    found_pol[i] = 1;
                    total += strlen(p) + 1;
                }
                break;
            }
        }
        if (matched_pol) continue;
        for (size_t i = 0; i < n_req; i++) {
            if (_strnicmp(p, req_a[i].pfx, req_a[i].pfx_len) == 0) found_req[i] = 1;
        }
        total += strlen(p) + 1;
    }
    int final_strict = (parent_strict > child_max_strict) ? parent_strict : child_max_strict;
    int strip_shm_env = !found_shm || child_shm_path_matches_saved_a(child_shm_val);
    if (!have_saved_shm) strip_shm_env = 0;
    int dropped_shm_env = strip_shm_env && has_shm_env_entry;
    int need = 0;
    int pol_need[N_POL] = {0};
    size_t add_len = 0;
    if (have_saved_shm && !found_shm) {
        need = WideCharToMultiByte(CP_ACP, 0, g_shm_path_saved, -1, NULL, 0, NULL, NULL);
        if (need <= 0) {
            DWORD e = GetLastError();
            if (!e) e = ERROR_NO_UNICODE_TRANSLATION;
            if (out_failed) *out_failed = TRUE;
            SetLastError(e);
            return NULL;
        }
        add_len += pfx_a_len + (size_t)need;
    }
    if (final_strict > 0) add_len += strict_pfx_len + 2;
    for (size_t i = 0; i < N_POL; i++) {
        int emit = pol_force[i] ? (pol[i].val_w[0] != 0) : (pol[i].val_w[0] != 0 && !found_pol[i]);
        if (emit) {
            int pn = WideCharToMultiByte(CP_ACP, 0, pol[i].val_w, -1, NULL, 0, NULL, NULL);
            if (pn <= 0) {
                DWORD e = GetLastError();
                if (!e) e = ERROR_NO_UNICODE_TRANSLATION;
                if (out_failed) *out_failed = TRUE;
                SetLastError(e);
                return NULL;
            }
            pol_need[i] = pn;
            add_len += pol[i].pfx_len + (size_t)pn;
        }
    }
    for (size_t i = 0; i < n_req; i++) {
        if (!found_req[i]) add_len += req_a[i].kv_len + 1;
    }
    if (add_len == 0 && !dropped_tzdir && !dropped_shm_env && !dropped_pol) return NULL;
    char *buf = (char *)HeapAlloc(GetProcessHeap(), 0, total + add_len + 1);
    if (!buf) {
        DWORD e = GetLastError();
        if (!e) e = ERROR_NOT_ENOUGH_MEMORY;
        if (out_failed) *out_failed = TRUE;
        SetLastError(e);
        return NULL;
    }
    size_t pos = 0;
    for (const char *p = (const char *)env; *p; p += strlen(p) + 1) {
        if (_strnicmp(p, "TZDIR=", 6) == 0) continue;
        if (strip_shm_env && (_strnicmp(p, "TEAR_SEED=", 10) == 0 || _strnicmp(p, "TEAR_TIMER_MODE=", 16) == 0)) continue;
        if (final_strict > 0 && _strnicmp(p, strict_pfx_a, strict_pfx_len) == 0) continue;
        int skip_pol = 0;
        for (size_t i = 0; i < N_POL; i++) {
            if (_strnicmp(p, pol[i].pfx_a, pol[i].pfx_len) == 0) {
                if (pol_force[i] || (pol[i].val_w[0] && p[pol[i].pfx_len] == '\0')) skip_pol = 1;
                break;
            }
        }
        if (skip_pol) continue;
        size_t len = strlen(p) + 1;
        memcpy(buf + pos, p, len);
        pos += len;
    }
    if (have_saved_shm && !found_shm) {
        memcpy(buf + pos, pfx_a, pfx_a_len);
        pos += pfx_a_len;
        int written = WideCharToMultiByte(CP_ACP, 0, g_shm_path_saved, -1, buf + pos, need, NULL, NULL);
        if (written <= 0 || written > need) {
            DWORD e = GetLastError();
            if (!e) e = ERROR_NO_UNICODE_TRANSLATION;
            HeapFree(GetProcessHeap(), 0, buf);
            if (out_failed) *out_failed = TRUE;
            SetLastError(e);
            return NULL;
        }
        pos += (size_t)written;
    }
    if (final_strict > 0) {
        const char *s_kv = (final_strict >= (int)TEAR_NET_STRICT_ALL) ? "TEAR_NET_STRICT=2" : "TEAR_NET_STRICT=1";
        memcpy(buf + pos, s_kv, strict_pfx_len + 2);
        pos += strict_pfx_len + 2;
    }
    for (size_t i = 0; i < N_POL; i++) {
        if (pol_need[i] > 0) {
            memcpy(buf + pos, pol[i].pfx_a, pol[i].pfx_len);
            pos += pol[i].pfx_len;
            int written = WideCharToMultiByte(CP_ACP, 0, pol[i].val_w, -1, buf + pos, pol_need[i], NULL, NULL);
            if (written <= 0 || written > pol_need[i]) {
                DWORD e = GetLastError();
                if (!e) e = ERROR_NO_UNICODE_TRANSLATION;
                HeapFree(GetProcessHeap(), 0, buf);
                if (out_failed) *out_failed = TRUE;
                SetLastError(e);
                return NULL;
            }
            pos += (size_t)written;
        }
    }
    for (size_t i = 0; i < n_req; i++) {
        if (!found_req[i]) {
            memcpy(buf + pos, req_a[i].kv, req_a[i].kv_len + 1);
            pos += req_a[i].kv_len + 1;
        }
    }
    buf[pos] = 0;
    return buf;
}
static int env_block_has_no_preload(LPVOID env, DWORD fl) {
    if (!env) {
        wchar_t v[8];
        return env_read_w(L"TEAR_NO_CHILD_PRELOAD", v, 8) == 1 && v[0] == L'1';
    }
    if (fl & CREATE_UNICODE_ENVIRONMENT) {
        for (const wchar_t *p = (const wchar_t *)env; *p; p += wcslen(p) + 1) {
            if (_wcsicmp(p, L"TEAR_NO_CHILD_PRELOAD=1") == 0) return 1;
        }
    } else {
        for (const char *p = (const char *)env; *p; p += strlen(p) + 1) {
            if (_stricmp(p, "TEAR_NO_CHILD_PRELOAD=1") == 0) return 1;
        }
    }
    return 0;
}
static void extract_argv0_w(LPCWSTR app, LPCWSTR cmd, wchar_t *out, size_t cap) {
    out[0] = 0;
    if (app && *app) {
        size_t n = wcslen(app);
        if (n >= cap) n = cap - 1;
        memcpy(out, app, n * sizeof(wchar_t));
        out[n] = 0;
        return;
    }
    if (!cmd) return;
    while (*cmd == L' ' || *cmd == L'\t') cmd++;
    if (!*cmd) return;
    size_t n = 0;
    if (*cmd == L'"') {
        cmd++;
        while (*cmd && *cmd != L'"' && n + 1 < cap) out[n++] = *cmd++;
    } else {
        while (*cmd && *cmd != L' ' && *cmd != L'\t' && n + 1 < cap) out[n++] = *cmd++;
    }
    out[n] = 0;
}
static int exe_matches_skip_target_w(const wchar_t *exe) {
    if (!exe || !exe[0]) return 0;
    const wchar_t *targets[] = { L"chrome-headless-shell", L"headless_shell", L"chromium", L"chrome.exe", L"ffmpeg.exe" };
    for (size_t i = 0; i < sizeof(targets) / sizeof(targets[0]); i++) {
        if (wcs_icontains(exe, targets[i])) return 1;
    }
    return 0;
}
static void extract_argv0_a(LPCSTR app, LPCSTR cmd, char *out, size_t cap) {
    if (!cap) return;
    out[0] = 0;
    if (app && *app) {
        size_t n = strlen(app);
        if (n >= cap) n = cap - 1;
        memcpy(out, app, n);
        out[n] = 0;
        return;
    }
    if (!cmd) return;
    while (*cmd == ' ' || *cmd == '\t') cmd++;
    if (!*cmd) return;
    size_t n = 0;
    if (*cmd == '"') {
        cmd++;
        while (*cmd && *cmd != '"' && n + 1 < cap) out[n++] = *cmd++;
    } else {
        while (*cmd && *cmd != ' ' && *cmd != '\t' && n + 1 < cap) out[n++] = *cmd++;
    }
    out[n] = 0;
}
static int should_skip_child_inject(LPCWSTR app, LPCWSTR cmd, LPVOID env, DWORD fl) {
    if (env_block_has_no_preload(env, fl)) return 1;
    wchar_t exe[MAX_PATH];
    extract_argv0_w(app, cmd, exe, MAX_PATH);
    return exe_matches_skip_target_w(exe);
}
static int should_skip_child_inject_a(LPCSTR app, LPCSTR cmd, LPVOID env, DWORD fl) {
    if (env_block_has_no_preload(env, fl)) return 1;
    char exe_a[MAX_PATH * 4];
    extract_argv0_a(app, cmd, exe_a, sizeof exe_a);
    if (!exe_a[0]) return 0;
    wchar_t exe_w[MAX_PATH * 4];
    int n = MultiByteToWideChar(CP_ACP, 0, exe_a, -1, exe_w, (int)(sizeof(exe_w) / sizeof(exe_w[0])));
    if (n <= 0) return 0;
    return exe_matches_skip_target_w(exe_w);
}
typedef struct {
    USHORT ProcessMachine;
    USHORT Res0;
    ULONG MachineAttributes;
} TEAR_PROCESS_MACHINE_INFO;
typedef BOOL (WINAPI *GetProcessInformation_t)(HANDLE, DWORD, LPVOID, DWORD);
static int child_matches_native_arch(HANDLE hProcess) {
    static GetProcessInformation_t fn_gpi;
    static int resolved;
    if (!resolved) {
        HMODULE kb = GetModuleHandleW(L"kernelbase.dll");
        if (!kb) kb = GetModuleHandleW(L"kernel32.dll");
        if (kb) fn_gpi = (GetProcessInformation_t)GetProcAddress(kb, "GetProcessInformation");
        resolved = 1;
    }
    if (!fn_gpi) return 1;
    TEAR_PROCESS_MACHINE_INFO mti;
    ZeroMemory(&mti, sizeof mti);
    if (!fn_gpi(hProcess, 9 /* ProcessMachineTypeInfo */, &mti, sizeof mti)) return 1;
#if defined(_M_ARM64)
    return mti.ProcessMachine == 0xAA64;
#elif defined(_M_X64) || defined(_M_AMD64)
    return mti.ProcessMachine == 0x8664;
#else
    return mti.ProcessMachine == 0x014C;
#endif
}
static void finish_child_process_inject(const PROCESS_INFORMATION *local_pi, DWORD orig_flags, LPPROCESS_INFORMATION out_pi) {
    if (!child_matches_native_arch(local_pi->hProcess)) {
        COUNT(H_CHILD_SKIP);
    } else if (!g_dll_path || !g_dll_path[0]) {
        COUNT(H_INJECT_FAIL);
        InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_inline_fail);
        if (g_diag_log[0]) {
            char msg[256];
            _snprintf(msg, sizeof msg, "[INJECT_FAIL pid=%lu child_pid=%lu err=0 reason=no_dll_path]\n",
                      g_real_pid, local_pi->dwProcessId);
            diag_write(msg);
        }
    } else {
        LPCSTR dll = g_dll_path;
        if (!DetourUpdateProcessWithDll(local_pi->hProcess, &dll, 1)) {
            DWORD inj_err = GetLastError();
            COUNT(H_INJECT_FAIL);
            InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_inline_fail);
            if (g_diag_log[0]) {
                char msg[256];
                _snprintf(msg, sizeof msg, "[INJECT_FAIL pid=%lu child_pid=%lu err=%lu]\n",
                          g_real_pid, local_pi->dwProcessId, inj_err);
                diag_write(msg);
            }
        }
    }
    if (!(orig_flags & CREATE_SUSPENDED)) {
        ResumeThread(local_pi->hThread);
    }
    if (out_pi) {
        *out_pi = *local_pi;
    } else {
        CloseHandle(local_pi->hThread);
        CloseHandle(local_pi->hProcess);
    }
}
static __declspec(thread) int t_in_create_process;
DECL(BOOL, CreateProcessW, (LPCWSTR app, LPWSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta, BOOL inh, DWORD fl,
                            LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi)) {
    if (is_passthrough_mode()) {
        return Real_CreateProcessW(app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
    }
    if (t_in_create_process) {
        return Real_CreateProcessW(app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
    }
    COUNT(H_CreateProcessW);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_execve);
    if (should_skip_child_inject(app, cmd, env, fl)) {
        COUNT(H_CHILD_SKIP);
        t_in_create_process = 1;
        BOOL ok = Real_CreateProcessW(app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
        DWORD err = ok ? 0 : GetLastError();
        t_in_create_process = 0;
        if (!ok) SetLastError(err);
        return ok;
    }
    PROCESS_INFORMATION local_pi;
    ZeroMemory(&local_pi, sizeof local_pi);
    DWORD child_fl = fl;
    BOOL env_failed = FALSE;
    LPVOID patched_env = build_env_with_shm(env, fl, &child_fl, TRUE, &env_failed);
    if (env_failed) {
        DWORD err = GetLastError();
        SetLastError(err ? err : ERROR_NOT_ENOUGH_MEMORY);
        return FALSE;
    }
    t_in_create_process = 1;
    BOOL ok = Real_CreateProcessW(app, cmd, pa, ta, inh, child_fl | CREATE_SUSPENDED, patched_env ? patched_env : env, cwd, si, &local_pi);
    DWORD err = ok ? 0 : GetLastError();
    t_in_create_process = 0;
    if (patched_env) HeapFree(GetProcessHeap(), 0, patched_env);
    if (!ok) { SetLastError(err); return FALSE; }
    finish_child_process_inject(&local_pi, fl, pi);
    return TRUE;
}
DECL(BOOL, CreateProcessA, (LPCSTR app, LPSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta, BOOL inh, DWORD fl,
                            LPVOID env, LPCSTR cwd, LPSTARTUPINFOA si, LPPROCESS_INFORMATION pi)) {
    if (is_passthrough_mode()) {
        return Real_CreateProcessA(app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
    }
    if (t_in_create_process) {
        return Real_CreateProcessA(app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
    }
    COUNT(H_CreateProcessA);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_execve);
    if (should_skip_child_inject_a(app, cmd, env, fl)) {
        COUNT(H_CHILD_SKIP);
        t_in_create_process = 1;
        BOOL ok = Real_CreateProcessA(app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
        DWORD err = ok ? 0 : GetLastError();
        t_in_create_process = 0;
        if (!ok) SetLastError(err);
        return ok;
    }
    PROCESS_INFORMATION local_pi;
    ZeroMemory(&local_pi, sizeof local_pi);
    DWORD child_fl = fl;
    BOOL env_failed = FALSE;
    LPVOID patched_env = build_env_with_shm(env, fl, &child_fl, TRUE, &env_failed);
    if (env_failed) {
        DWORD err = GetLastError();
        SetLastError(err ? err : ERROR_NOT_ENOUGH_MEMORY);
        return FALSE;
    }
    t_in_create_process = 1;
    BOOL ok = Real_CreateProcessA(app, cmd, pa, ta, inh, child_fl | CREATE_SUSPENDED, patched_env ? patched_env : env, cwd, si, &local_pi);
    DWORD err = ok ? 0 : GetLastError();
    t_in_create_process = 0;
    if (patched_env) HeapFree(GetProcessHeap(), 0, patched_env);
    if (!ok) { SetLastError(err); return FALSE; }
    finish_child_process_inject(&local_pi, fl, pi);
    return TRUE;
}
DECL(BOOL, CreateProcessAsUserW, (HANDLE tok, LPCWSTR app, LPWSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta,
                                  BOOL inh, DWORD fl, LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi)) {
    if (is_passthrough_mode()) {
        return Real_CreateProcessAsUserW(tok, app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
    }
    if (t_in_create_process) {
        return Real_CreateProcessAsUserW(tok, app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
    }
    COUNT(H_CreateProcessAsUserW);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_execve);
    if (should_skip_child_inject(app, cmd, env, fl)) {
        COUNT(H_CHILD_SKIP);
        t_in_create_process = 1;
        BOOL ok = Real_CreateProcessAsUserW(tok, app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
        DWORD err = ok ? 0 : GetLastError();
        t_in_create_process = 0;
        if (!ok) SetLastError(err);
        return ok;
    }
    PROCESS_INFORMATION local_pi;
    ZeroMemory(&local_pi, sizeof local_pi);
    DWORD child_fl = fl;
    BOOL env_failed = FALSE;
    LPVOID patched_env = build_env_with_shm(env, fl, &child_fl, TRUE, &env_failed);
    if (env_failed) {
        DWORD err = GetLastError();
        SetLastError(err ? err : ERROR_NOT_ENOUGH_MEMORY);
        return FALSE;
    }
    t_in_create_process = 1;
    BOOL ok = Real_CreateProcessAsUserW(tok, app, cmd, pa, ta, inh, child_fl | CREATE_SUSPENDED, patched_env ? patched_env : env, cwd, si, &local_pi);
    DWORD err = ok ? 0 : GetLastError();
    t_in_create_process = 0;
    if (patched_env) HeapFree(GetProcessHeap(), 0, patched_env);
    if (!ok) { SetLastError(err); return FALSE; }
    finish_child_process_inject(&local_pi, fl, pi);
    return TRUE;
}
DECL(BOOL, CreateProcessAsUserA, (HANDLE tok, LPCSTR app, LPSTR cmd, LPSECURITY_ATTRIBUTES pa, LPSECURITY_ATTRIBUTES ta,
                                  BOOL inh, DWORD fl, LPVOID env, LPCSTR cwd, LPSTARTUPINFOA si, LPPROCESS_INFORMATION pi)) {
    if (is_passthrough_mode()) {
        return Real_CreateProcessAsUserA(tok, app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
    }
    if (t_in_create_process) {
        return Real_CreateProcessAsUserA(tok, app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
    }
    COUNT(H_CreateProcessAsUserA);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_execve);
    if (should_skip_child_inject_a(app, cmd, env, fl)) {
        COUNT(H_CHILD_SKIP);
        t_in_create_process = 1;
        BOOL ok = Real_CreateProcessAsUserA(tok, app, cmd, pa, ta, inh, fl, env, cwd, si, pi);
        DWORD err = ok ? 0 : GetLastError();
        t_in_create_process = 0;
        if (!ok) SetLastError(err);
        return ok;
    }
    PROCESS_INFORMATION local_pi;
    ZeroMemory(&local_pi, sizeof local_pi);
    DWORD child_fl = fl;
    BOOL env_failed = FALSE;
    LPVOID patched_env = build_env_with_shm(env, fl, &child_fl, TRUE, &env_failed);
    if (env_failed) {
        DWORD err = GetLastError();
        SetLastError(err ? err : ERROR_NOT_ENOUGH_MEMORY);
        return FALSE;
    }
    t_in_create_process = 1;
    BOOL ok = Real_CreateProcessAsUserA(tok, app, cmd, pa, ta, inh, child_fl | CREATE_SUSPENDED, patched_env ? patched_env : env, cwd, si, &local_pi);
    DWORD err = ok ? 0 : GetLastError();
    t_in_create_process = 0;
    if (patched_env) HeapFree(GetProcessHeap(), 0, patched_env);
    if (!ok) { SetLastError(err); return FALSE; }
    finish_child_process_inject(&local_pi, fl, pi);
    return TRUE;
}
DECL(BOOL, CreateProcessWithTokenW, (HANDLE tok, DWORD logon_fl, LPCWSTR app, LPWSTR cmd, DWORD fl,
                                     LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi)) {
    if (is_passthrough_mode()) {
        return Real_CreateProcessWithTokenW(tok, logon_fl, app, cmd, fl, env, cwd, si, pi);
    }
    if (t_in_create_process) {
        return Real_CreateProcessWithTokenW(tok, logon_fl, app, cmd, fl, env, cwd, si, pi);
    }
    COUNT(H_CreateProcessWithTokenW);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_execve);
    if (should_skip_child_inject(app, cmd, env, fl)) {
        COUNT(H_CHILD_SKIP);
        t_in_create_process = 1;
        BOOL ok = Real_CreateProcessWithTokenW(tok, logon_fl, app, cmd, fl, env, cwd, si, pi);
        DWORD err = ok ? 0 : GetLastError();
        t_in_create_process = 0;
        if (!ok) SetLastError(err);
        return ok;
    }
    PROCESS_INFORMATION local_pi;
    ZeroMemory(&local_pi, sizeof local_pi);
    DWORD child_fl = fl;
    BOOL env_failed = FALSE;
    LPVOID patched_env = build_env_with_shm(env, fl, &child_fl, FALSE, &env_failed);
    if (env_failed) {
        DWORD err = GetLastError();
        SetLastError(err ? err : ERROR_NOT_ENOUGH_MEMORY);
        return FALSE;
    }
    t_in_create_process = 1;
    BOOL ok = Real_CreateProcessWithTokenW(tok, logon_fl, app, cmd, child_fl | CREATE_SUSPENDED, patched_env ? patched_env : env, cwd, si, &local_pi);
    DWORD err = ok ? 0 : GetLastError();
    t_in_create_process = 0;
    if (patched_env) HeapFree(GetProcessHeap(), 0, patched_env);
    if (!ok) { SetLastError(err); return FALSE; }
    finish_child_process_inject(&local_pi, fl, pi);
    return TRUE;
}
DECL(BOOL, CreateProcessWithLogonW, (LPCWSTR user, LPCWSTR domain, LPCWSTR pass, DWORD logon_fl, LPCWSTR app, LPWSTR cmd,
                                     DWORD fl, LPVOID env, LPCWSTR cwd, LPSTARTUPINFOW si, LPPROCESS_INFORMATION pi)) {
    if (is_passthrough_mode()) {
        return Real_CreateProcessWithLogonW(user, domain, pass, logon_fl, app, cmd, fl, env, cwd, si, pi);
    }
    if (t_in_create_process) {
        return Real_CreateProcessWithLogonW(user, domain, pass, logon_fl, app, cmd, fl, env, cwd, si, pi);
    }
    COUNT(H_CreateProcessWithLogonW);
    InterlockedIncrement64((volatile LONG64 *)&g_shm->cnt_execve);
    if (should_skip_child_inject(app, cmd, env, fl)) {
        COUNT(H_CHILD_SKIP);
        t_in_create_process = 1;
        BOOL ok = Real_CreateProcessWithLogonW(user, domain, pass, logon_fl, app, cmd, fl, env, cwd, si, pi);
        DWORD err = ok ? 0 : GetLastError();
        t_in_create_process = 0;
        if (!ok) SetLastError(err);
        return ok;
    }
    PROCESS_INFORMATION local_pi;
    ZeroMemory(&local_pi, sizeof local_pi);
    DWORD child_fl = fl;
    BOOL env_failed = FALSE;
    LPVOID patched_env = build_env_with_shm(env, fl, &child_fl, FALSE, &env_failed);
    if (env_failed) {
        DWORD err = GetLastError();
        SetLastError(err ? err : ERROR_NOT_ENOUGH_MEMORY);
        return FALSE;
    }
    t_in_create_process = 1;
    BOOL ok = Real_CreateProcessWithLogonW(user, domain, pass, logon_fl, app, cmd, child_fl | CREATE_SUSPENDED, patched_env ? patched_env : env, cwd, si, &local_pi);
    DWORD err = ok ? 0 : GetLastError();
    t_in_create_process = 0;
    if (patched_env) HeapFree(GetProcessHeap(), 0, patched_env);
    if (!ok) { SetLastError(err); return FALSE; }
    finish_child_process_inject(&local_pi, fl, pi);
    return TRUE;
}
/* ---------- Self-Discovering Turn-Synchronous Worker Pool Gate (TEAR_SINGLE_WORKER=1) ---------- */
typedef NTSTATUS (WINAPI *RtlWaitOnAddress_t)(volatile VOID *, PVOID, SIZE_T, PLARGE_INTEGER);
typedef VOID (WINAPI *RtlWakeAddressSingle_t)(PVOID);
typedef VOID (WINAPI *RtlWakeAddressAll_t)(PVOID);
typedef HRESULT (WINAPI *SetThreadDescription_t)(HANDLE, PCWSTR);
typedef NTSTATUS (WINAPI *NtSetInformationThread_t)(HANDLE, ULONG, PVOID, ULONG);

static RtlWaitOnAddress_t Real_RtlWaitOnAddress;
static RtlWakeAddressSingle_t Real_RtlWakeAddressSingle;
static RtlWakeAddressAll_t Real_RtlWakeAddressAll;
static SetThreadDescription_t Real_SetThreadDescription;
static NtSetInformationThread_t Real_NtSetInformationThread;

static uintptr_t g_exe_lo, g_exe_hi;
static void init_exe_bounds(void) {
    HMODULE m = GetModuleHandleW(NULL);
    if (!m) return;
    const IMAGE_DOS_HEADER *dos = (const IMAGE_DOS_HEADER *)m;
    if (dos->e_magic != IMAGE_DOS_SIGNATURE) return;
    const IMAGE_NT_HEADERS *nt = (const IMAGE_NT_HEADERS *)((const uint8_t *)m + dos->e_lfanew);
    if (nt->Signature != IMAGE_NT_SIGNATURE) return;
    g_exe_lo = (uintptr_t)m;
    g_exe_hi = (uintptr_t)m + nt->OptionalHeader.SizeOfImage;
}
static __inline int is_in_main_exe(uintptr_t a) {
    if (!g_exe_lo) init_exe_bounds();
    return g_exe_lo && a >= g_exe_lo && a < g_exe_hi;
}

/* The Windows worker-pool gate (TEAR_SINGLE_WORKER=1) parks duplicate CreateThread workers
 * inside the main executable, which is specific to Bun's Zig ThreadPool. Restrict it to real
 * Bun runtimes (using PE section / runtime export signatures rather than bare filenames or
 * export-name prefixes) so inherited TEAR_SINGLE_WORKER=1 never parks threads in native child
 * tools, wrapper shims named bun.exe, or helpers with bun-* export names. */
static int is_bun_process(void) {
    HMODULE m = GetModuleHandleW(NULL);
    if (!m) return 0;

    const IMAGE_DOS_HEADER *dos = (const IMAGE_DOS_HEADER *)m;
    if (dos->e_magic != IMAGE_DOS_SIGNATURE || dos->e_lfanew < 0) return 0;
    const IMAGE_NT_HEADERS *nt = (const IMAGE_NT_HEADERS *)((const uint8_t *)m + dos->e_lfanew);
    if (nt->Signature != IMAGE_NT_SIGNATURE) return 0;

    size_t img_size = (size_t)nt->OptionalHeader.SizeOfImage;
    const IMAGE_SECTION_HEADER *sec = IMAGE_FIRST_SECTION(nt);
    for (WORD i = 0; i < nt->FileHeader.NumberOfSections; i++) {
        if (memcmp(sec[i].Name, ".bunblt", 7) == 0 && sec[i].Name[7] == '\0') {
            return 1;
        }
    }

    /* Fallback if a Bun build omits .bunblt: require Node-API exports plus a Bun/JSC runtime
     * marker (never matching Node/V8 or plain native binaries named bun.exe / bun-*.exe). */
    if (GetProcAddress(m, "napi_module_register") != NULL) {
        if (GetProcAddress(m, "?scavenge@api@bmalloc@@YAXXZ") != NULL ||
            GetProcAddress(m, "dumpBtjsTrace") != NULL) {
            return 1;
        }
        if (nt->OptionalHeader.NumberOfRvaAndSizes > IMAGE_DIRECTORY_ENTRY_EXPORT) {
            const IMAGE_DATA_DIRECTORY *exp_dir = &nt->OptionalHeader.DataDirectory[IMAGE_DIRECTORY_ENTRY_EXPORT];
            if (exp_dir->VirtualAddress &&
                exp_dir->Size >= sizeof(IMAGE_EXPORT_DIRECTORY) &&
                (size_t)exp_dir->VirtualAddress + sizeof(IMAGE_EXPORT_DIRECTORY) <= img_size) {
                const IMAGE_EXPORT_DIRECTORY *exp = (const IMAGE_EXPORT_DIRECTORY *)((const uint8_t *)m + exp_dir->VirtualAddress);
                if (exp->Name && (size_t)exp->Name < img_size) {
                    const char *ename = (const char *)((const uint8_t *)m + exp->Name);
                    size_t max_len = img_size - (size_t)exp->Name;
                    if ((max_len >= 8 && _strnicmp(ename, "bun.exe", 8) == 0) ||
                        (max_len >= 4 && _strnicmp(ename, "bun-", 4) == 0)) {
                        return 1;
                    }
                }
            }
        }
    }
    return 0;
}

static volatile LONG g_main_in_iocp = 0;
static volatile LONG g_pool0_ready = 0;
static volatile LONG g_pending_new_workers = 0;
static volatile LONG g_pool_slot = 0;
static volatile LONG g_pool0_park_epoch = 0;
static volatile LONG g_turn_submitted_pool_work = 0;
static volatile ULONG_PTR g_bun_pool_uaddr = 0;
static __declspec(thread) int t_worker_slot = 0;

#define MAX_WSTARTS 32
static struct { uintptr_t k1, k2; LONG count; } g_wstarts[MAX_WSTARTS];
static SRWLOCK g_wstart_lock = SRWLOCK_INIT;

typedef struct {
    LPTHREAD_START_ROUTINE real_start;
    PVOID real_arg;
    int slot;
} worker_wrap_t;

static DWORD WINAPI parked_worker_proc(LPVOID param) {
    (void)param;
    for (;;) Sleep(INFINITE);
    return 0;
}

static DWORD WINAPI first_worker_trampoline(LPVOID param) {
    worker_wrap_t *w = (worker_wrap_t *)param;
    LPTHREAD_START_ROUTINE fn = w->real_start;
    PVOID arg = w->real_arg;
    t_worker_slot = w->slot;
    HeapFree(GetProcessHeap(), 0, w);
    /* Hold newly spawned exe worker up to 30ms (250ms once pool slot confirmed) until JS turn enters IOCP! */
    for (int i = 0; !InterlockedCompareExchange(&g_main_in_iocp, 0, 0); i++) {
        int is_pool = (t_worker_slot == InterlockedCompareExchange(&g_pool_slot, 0, 0));
        if (i >= (is_pool ? 1250 : 150)) break;
        LONG zero = 0;
        LARGE_INTEGER t200us; t200us.QuadPart = -2000LL;
        if (Real_RtlWaitOnAddress) Real_RtlWaitOnAddress(&g_main_in_iocp, &zero, sizeof zero, &t200us);
        else Sleep(1);
    }
    return fn(arg);
}

/* Returns: 0 = pass untouched, >0 = first worker of slot (wrap), <0 = duplicate worker of -slot (park) */
static int classify_worker_spawn(PVOID start, PVOID arg) {
    if (!g_single_worker || !start) return 0;
    uintptr_t k1 = (uintptr_t)start, k2 = 0;
    if (arg) {
        MEMORY_BASIC_INFORMATION mbi, mbi2;
        if (VirtualQuery(arg, &mbi, sizeof mbi) == sizeof mbi && mbi.State == MEM_COMMIT &&
            (mbi.Protect & (PAGE_READONLY | PAGE_READWRITE | PAGE_WRITECOPY | PAGE_EXECUTE_READ | PAGE_EXECUTE_READWRITE))) {
            uintptr_t cand = *(uintptr_t *)arg;
            if (is_in_main_exe(cand) && VirtualQuery((LPCVOID)cand, &mbi2, sizeof mbi2) == sizeof mbi2 &&
                mbi2.State == MEM_COMMIT && (mbi2.Protect & (PAGE_EXECUTE | PAGE_EXECUTE_READ | PAGE_EXECUTE_READWRITE | PAGE_EXECUTE_WRITECOPY))) {
                /* Statically-linked _beginthreadex wrapper (used by JSC WTF::Thread / GC helpers):
                 * do not park JSC threads; only gate Zig's direct CreateThread WorkPool workers. */
                if (is_in_main_exe(k1)) return 0;
                k2 = cand;
            }
        }
    }
    if (!is_in_main_exe(k1) && !is_in_main_exe(k2)) return 0;
    int res = 0;
    AcquireSRWLockExclusive(&g_wstart_lock);
    for (int i = 0; i < MAX_WSTARTS; i++) {
        if (g_wstarts[i].k1 == k1 && g_wstarts[i].k2 == k2) {
            g_wstarts[i].count++;
            res = -(i + 1);
            break;
        }
        if (g_wstarts[i].k1 == 0 && g_wstarts[i].k2 == 0) {
            g_wstarts[i].k1 = k1;
            g_wstarts[i].k2 = k2;
            g_wstarts[i].count = 1;
            res = (i + 1);
            break;
        }
    }
    ReleaseSRWLockExclusive(&g_wstart_lock);
    if (res > 0) {
        InterlockedIncrement(&g_pending_new_workers);
        InterlockedExchange(&g_turn_submitted_pool_work, 1);
    } else if (res < 0) {
        /* 2nd thread of the same start routine proves this slot IS the multi-worker ThreadPool! */
        InterlockedExchange(&g_pool_slot, (LONG)(-res));
        InterlockedExchange(&g_pool0_ready, 1);
        InterlockedExchange(&g_turn_submitted_pool_work, 1);
        if (Real_RtlWakeAddressAll) Real_RtlWakeAddressAll((PVOID)&g_pool0_ready);
    }
    return res;
}

static HRESULT WINAPI My_SetThreadDescription(HANDLE hThread, PCWSTR desc) {
    COUNT(H_SetThreadDescription);
    return Real_SetThreadDescription(hThread, desc);
}
static NTSTATUS WINAPI My_NtSetInformationThread(HANDLE hThread, ULONG cls, PVOID info, ULONG len) {
    if (cls == 38) COUNT(H_NtSetInformationThread);
    return Real_NtSetInformationThread(hThread, cls, info, len);
}

static NTSTATUS WINAPI My_RtlWaitOnAddress(volatile VOID *addr, PVOID cmp, SIZE_T sz, PLARGE_INTEGER timeout) {
    /* Note: Bun's Zig ThreadPool calls Futex.timedWait (timeout != NULL idle keepalive), so do NOT require timeout == NULL! */
    if (g_single_worker && t_worker_slot > 0 && t_worker_slot == InterlockedCompareExchange(&g_pool_slot, 0, 0) && addr && cmp && sz == 4) {
        COUNT(H_RtlWaitOnAddress);
        InterlockedExchangePointer((PVOID volatile *)&g_bun_pool_uaddr, (PVOID)addr);
        InterlockedExchange(&g_pool0_ready, 1);
        if (*(volatile uint32_t *)addr != *(const uint32_t *)cmp)
            return Real_RtlWaitOnAddress(addr, cmp, sz, timeout);
        InterlockedIncrement(&g_pool0_park_epoch);
        if (Real_RtlWakeAddressAll) Real_RtlWakeAddressAll((PVOID)&g_pool0_park_epoch);
        NTSTATUS st = Real_RtlWaitOnAddress(addr, cmp, sz, NULL /* keep single worker alive across turns */);
        for (int i = 0; i < 250 && !InterlockedCompareExchange(&g_main_in_iocp, 0, 0); i++) {
            LONG zero = 0;
            LARGE_INTEGER t200us; t200us.QuadPart = -2000LL;
            Real_RtlWaitOnAddress(&g_main_in_iocp, &zero, sizeof zero, &t200us);
        }
        return st;
    }
    return Real_RtlWaitOnAddress(addr, cmp, sz, timeout);
}

static VOID WINAPI My_RtlWakeAddressSingle(PVOID addr) {
    if (g_single_worker && real_tid() == g_main_real_tid) {
        ULONG_PTR pua = (ULONG_PTR)g_bun_pool_uaddr;
        if (pua != 0 && (ULONG_PTR)addr == pua) {
            COUNT(H_RtlWakeAddress);
            InterlockedExchange(&g_turn_submitted_pool_work, 1);
            return;
        }
    }
    Real_RtlWakeAddressSingle(addr);
}

static VOID WINAPI My_RtlWakeAddressAll(PVOID addr) {
    if (g_single_worker && real_tid() == g_main_real_tid) {
        ULONG_PTR pua = (ULONG_PTR)g_bun_pool_uaddr;
        if (pua != 0 && (ULONG_PTR)addr == pua) {
            COUNT(H_RtlWakeAddress);
            InterlockedExchange(&g_turn_submitted_pool_work, 1);
            return;
        }
    }
    Real_RtlWakeAddressAll(addr);
}

static void drain_bun_pool_at_iocp(void) {
    if (!g_single_worker || real_tid() != g_main_real_tid || !Real_RtlWaitOnAddress || !Real_RtlWakeAddressAll) return;
    LONG pend = InterlockedExchange(&g_pending_new_workers, 0);
    if (pend > 0 && !InterlockedCompareExchange(&g_pool0_ready, 0, 0)) {
        /* Release first_worker_trampoline so Bun Pool 0 can enter Worker.run() and spawn Bun Pool 1 (<0.1ms)! */
        LONG start_epoch = InterlockedCompareExchange(&g_pool0_park_epoch, 0, 0);
        InterlockedExchange(&g_main_in_iocp, 1);
        Real_RtlWakeAddressAll((PVOID)&g_main_in_iocp);
        for (int i = 0; i < 75 && !InterlockedCompareExchange(&g_pool0_ready, 0, 0); i++) {
            LONG zero = 0;
            LARGE_INTEGER t200us; t200us.QuadPart = -2000LL; /* up to 15ms for LdrInitializeThunk + spawnWorker */
            Real_RtlWaitOnAddress(&g_pool0_ready, &zero, sizeof zero, &t200us);
        }
        if (InterlockedCompareExchange(&g_pool0_ready, 0, 0)) {
            COUNT(H_POOL_GATES);
            InterlockedExchange(&g_turn_submitted_pool_work, 0);
            for (int tries = 0; tries < 250 && InterlockedCompareExchange(&g_pool0_park_epoch, 0, 0) == start_epoch; tries++) {
                LARGE_INTEGER t2ms; t2ms.QuadPart = -20000LL;
                Real_RtlWaitOnAddress(&g_pool0_park_epoch, &start_epoch, sizeof start_epoch, &t2ms);
                ULONG_PTR pua = (ULONG_PTR)g_bun_pool_uaddr;
                if (pua) Real_RtlWakeAddressAll((PVOID)pua);
            }
        }
        InterlockedExchange(&g_main_in_iocp, 0);
        return;
    }
    if (InterlockedCompareExchange(&g_pool0_ready, 0, 0) &&
        InterlockedExchange(&g_turn_submitted_pool_work, 0)) {
        COUNT(H_POOL_GATES);
        LONG start_epoch = InterlockedCompareExchange(&g_pool0_park_epoch, 0, 0);
        InterlockedExchange(&g_main_in_iocp, 1);
        Real_RtlWakeAddressAll((PVOID)&g_main_in_iocp);
        ULONG_PTR pua = (ULONG_PTR)g_bun_pool_uaddr;
        if (pua) Real_RtlWakeAddressAll((PVOID)pua);
        for (int tries = 0; tries < 250 && InterlockedCompareExchange(&g_pool0_park_epoch, 0, 0) == start_epoch; tries++) {
            LARGE_INTEGER t2ms; t2ms.QuadPart = -20000LL; /* 2ms */
            Real_RtlWaitOnAddress(&g_pool0_park_epoch, &start_epoch, sizeof start_epoch, &t2ms);
            pua = (ULONG_PTR)g_bun_pool_uaddr;
            if (pua) Real_RtlWakeAddressAll((PVOID)pua);
        }
        InterlockedExchange(&g_main_in_iocp, 0);
    }
}

DECL(HANDLE, CreateThread, (LPSECURITY_ATTRIBUTES sa, SIZE_T stack, LPTHREAD_START_ROUTINE start, LPVOID param, DWORD flags, LPDWORD tid)) {
    COUNT(H_CreateThread);
    int cls = classify_worker_spawn((PVOID)start, param);
    if (cls < 0) { COUNT(H_SINGLE_WORKER_PARKED); start = parked_worker_proc; param = NULL; }
    else if (cls > 0) {
        worker_wrap_t *w = (worker_wrap_t *)HeapAlloc(GetProcessHeap(), 0, sizeof *w);
        w->real_start = start; w->real_arg = param; w->slot = cls;
        start = first_worker_trampoline; param = w;
    }
    HANDLE h = Real_CreateThread(sa, stack, start, param, flags | (g_pin_threads ? CREATE_SUSPENDED : 0), tid);
    if (h && g_pin_threads) {
        SetThreadAffinityMask(h, 1);
        if (!(flags & CREATE_SUSPENDED)) ResumeThread(h);
    }
    return h;
}
DECL(NTSTATUS, NtCreateThreadEx, (PHANDLE ph, ACCESS_MASK acc, PVOID oa, HANDLE proc, PVOID start, PVOID arg, ULONG flags,
                                  SIZE_T zeroBits, SIZE_T stackSz, SIZE_T maxStackSz, PVOID attrList)) {
    COUNT(H_NtCreateThreadEx);
    int self = is_self_process(proc);
    int cls = self ? classify_worker_spawn(start, arg) : 0;
    if (cls < 0) { COUNT(H_SINGLE_WORKER_PARKED); start = (PVOID)parked_worker_proc; arg = NULL; }
    else if (cls > 0) {
        worker_wrap_t *w = (worker_wrap_t *)HeapAlloc(GetProcessHeap(), 0, sizeof *w);
        w->real_start = (LPTHREAD_START_ROUTINE)start; w->real_arg = arg; w->slot = cls;
        start = (PVOID)first_worker_trampoline; arg = w;
    }
    NTSTATUS st = Real_NtCreateThreadEx(ph, acc, oa, proc, start, arg, flags, zeroBits, stackSz, maxStackSz, attrList);
    if (NT_SUCCESS(st) && self && g_pin_threads && ph && *ph) {
        SetThreadAffinityMask(*ph, 1);
    }
    return st;
}

/* ---------- OpenSSL exports (node.exe) ---------- */
typedef int (*RAND_bytes_t)(unsigned char *, int); static RAND_bytes_t Real_RAND_bytes, Real_RAND_priv_bytes;
static int My_RAND_bytes(unsigned char *b, int n) {
    if (is_passthrough_mode() && Real_RAND_bytes) return Real_RAND_bytes(b, n);
    COUNT(H_RAND_bytes); if (n > 0) fill_random(b, (size_t)n); return 1;
}
static int My_RAND_priv_bytes(unsigned char *b, int n) {
    if (is_passthrough_mode() && Real_RAND_priv_bytes) return Real_RAND_priv_bytes(b, n);
    COUNT(H_RAND_priv_bytes); if (n > 0) fill_priv_random(b, (size_t)n); return 1;
}
typedef int (*RAND_bytes_ex_t)(void *, unsigned char *, size_t, unsigned int); static RAND_bytes_ex_t Real_RAND_bytes_ex, Real_RAND_priv_bytes_ex;
static int My_RAND_bytes_ex(void *c, unsigned char *b, size_t n, unsigned int s) {
    if (is_passthrough_mode() && Real_RAND_bytes_ex) return Real_RAND_bytes_ex(c, b, n, s);
    COUNT(H_RAND_bytes_ex); (void)c; (void)s; fill_random(b, n); return 1;
}
static int My_RAND_priv_bytes_ex(void *c, unsigned char *b, size_t n, unsigned int s) {
    if (is_passthrough_mode() && Real_RAND_priv_bytes_ex) return Real_RAND_priv_bytes_ex(c, b, n, s);
    COUNT(H_RAND_priv_bytes_ex); (void)c; (void)s; fill_priv_random(b, n); return 1;
}

/* ---------- portable libm (ucrtbase.dll / msvcrt.dll) ---------- */
#define M1(fn) typedef double (__cdecl *m_##fn##_t)(double); static m_##fn##_t Real_##fn, Real_ms_##fn; \
               static double __cdecl My_##fn(double x) { if (is_passthrough_mode()) { m_##fn##_t r = Real_##fn ? Real_##fn : Real_ms_##fn; if (r) return r(x); } COUNT(H_math); return tear_m_##fn(x); }
#define M2(fn) typedef double (__cdecl *m_##fn##_t)(double, double); static m_##fn##_t Real_##fn, Real_ms_##fn; \
               static double __cdecl My_##fn(double x, double y) { if (is_passthrough_mode()) { m_##fn##_t r = Real_##fn ? Real_##fn : Real_ms_##fn; if (r) return r(x, y); } COUNT(H_math); return tear_m_##fn(x, y); }
M1(sin) M1(cos) M1(tan) M1(asin) M1(acos) M1(atan) M2(atan2)
M1(exp) M1(exp2) M1(log) M1(log2) M1(log10) M2(pow)
M1(sinh) M1(cosh) M1(tanh) M1(asinh) M1(acosh) M1(atanh)
M1(expm1) M1(log1p) M1(cbrt) M2(hypot)

/* ---------- virtual event-loop timers & sleeps (G_TIMER) ---------- */
static __declspec(thread) int t_in_timer;
static __inline int can_drive_timers(void) {
    return !is_passthrough_mode() && g_timer_mode != TIMER_OFF && !t_in_timer && (g_timer_all_threads || real_tid() == g_main_real_tid);
}

#define MAX_WTIMERS 128
static struct {
    HANDLE h;
    uint64_t due_mono_ns;
    LONG period_ms;
    int is_nt2;
    int armed;
} g_wtimers[MAX_WTIMERS];
static SRWLOCK g_wt_lock = SRWLOCK_INIT;

static void wt_register(HANDLE h, int is_nt2) {
    if (!h) return;
    AcquireSRWLockExclusive(&g_wt_lock);
    int slot = -1;
    for (int i = 0; i < MAX_WTIMERS; i++) {
        if (g_wtimers[i].h == h) { slot = i; break; }
        if (slot < 0 && !g_wtimers[i].h) slot = i;
    }
    if (slot < 0) slot = (int)((uintptr_t)h >> 2) & (MAX_WTIMERS - 1);
    g_wtimers[slot].h = h;
    g_wtimers[slot].is_nt2 = is_nt2;
    g_wtimers[slot].armed = 0;
    ReleaseSRWLockExclusive(&g_wt_lock);
}
static int wt_arm(HANDLE h, LONGLONG due_100ns, LONG period_ms, int is_nt2) {
    if (!h) return 0;
    uint64_t now = v_mono_ns();
    uint64_t wait_ns = (due_100ns <= 0) ? (uint64_t)(-due_100ns) * 100ULL
                                        : ((due_100ns > v_ft()) ? (uint64_t)(due_100ns - v_ft()) * 100ULL : 0);
    AcquireSRWLockExclusive(&g_wt_lock);
    int slot = -1;
    for (int i = 0; i < MAX_WTIMERS; i++) if (g_wtimers[i].h == h) { slot = i; break; }
    if (slot < 0) {
        for (int i = 0; i < MAX_WTIMERS; i++) if (!g_wtimers[i].h) { slot = i; break; }
        if (slot < 0) slot = 0;
        g_wtimers[slot].h = h;
    }
    g_wtimers[slot].due_mono_ns = now + wait_ns;
    g_wtimers[slot].period_ms = period_ms;
    g_wtimers[slot].is_nt2 = is_nt2;
    g_wtimers[slot].armed = 1;
    ReleaseSRWLockExclusive(&g_wt_lock);
    return wait_ns > 0;
}
static int wt_find_handle(HANDLE h, uint64_t *due_out, LONG *period_out, int *nt2_out) {
    int found = 0;
    AcquireSRWLockShared(&g_wt_lock);
    for (int i = 0; i < MAX_WTIMERS; i++) {
        if (g_wtimers[i].h == h && g_wtimers[i].armed) {
            *due_out = g_wtimers[i].due_mono_ns;
            *period_out = g_wtimers[i].period_ms;
            *nt2_out = g_wtimers[i].is_nt2;
            found = 1;
            break;
        }
    }
    ReleaseSRWLockShared(&g_wt_lock);
    return found;
}
static HANDLE wt_earliest_armed(uint64_t *due_out, int *nt2_out) {
    HANDLE best_h = NULL;
    uint64_t best_due = UINT64_MAX;
    int best_nt2 = 0;
    AcquireSRWLockShared(&g_wt_lock);
    for (int i = 0; i < MAX_WTIMERS; i++) {
        if (g_wtimers[i].h && g_wtimers[i].armed && g_wtimers[i].due_mono_ns < best_due) {
            best_due = g_wtimers[i].due_mono_ns;
            best_h = g_wtimers[i].h;
            best_nt2 = g_wtimers[i].is_nt2;
        }
    }
    ReleaseSRWLockShared(&g_wt_lock);
    if (best_h) { *due_out = best_due; *nt2_out = best_nt2; }
    return best_h;
}
static void wt_disarm(HANDLE h) {
    if (!h) return;
    AcquireSRWLockExclusive(&g_wt_lock);
    for (int i = 0; i < MAX_WTIMERS; i++) {
        if (g_wtimers[i].h == h) g_wtimers[i].armed = 0;
    }
    ReleaseSRWLockExclusive(&g_wt_lock);
}
static void wt_unregister(HANDLE h) {
    if (!h) return;
    AcquireSRWLockExclusive(&g_wt_lock);
    for (int i = 0; i < MAX_WTIMERS; i++) {
        if (g_wtimers[i].h == h) {
            g_wtimers[i].h = NULL;
            g_wtimers[i].armed = 0;
        }
    }
    ReleaseSRWLockExclusive(&g_wt_lock);
}
static void wt_consume(HANDLE h) {
    AcquireSRWLockExclusive(&g_wt_lock);
    for (int i = 0; i < MAX_WTIMERS; i++) {
        if (g_wtimers[i].h == h && g_wtimers[i].armed) {
            if (g_wtimers[i].period_ms > 0) g_wtimers[i].due_mono_ns = v_mono_ns() + (uint64_t)g_wtimers[i].period_ms * 1000000ULL;
            else g_wtimers[i].armed = 0;
            break;
        }
    }
    ReleaseSRWLockExclusive(&g_wt_lock);
}

DECL(NTSTATUS, NtDelayExecution, (BOOLEAN alertable, PLARGE_INTEGER interval)) {
    if (!interval || interval->QuadPart == 0 || !can_drive_timers())
        return Real_NtDelayExecution(alertable, interval);
    COUNT(H_NtDelayExecution);
    t_in_timer = 1;
    LONGLONG d = interval->QuadPart;
    uint64_t wait_ns = (d < 0) ? (uint64_t)(-d) * 100ULL : ((d > v_ft()) ? (uint64_t)(d - v_ft()) * 100ULL : 0);
    NTSTATUS st = 0;
    if (g_timer_mode == TIMER_AUTO) {
        advance_vclock_ns(wait_ns);
        if (alertable) { LARGE_INTEGER z = {0}; st = Real_NtDelayExecution(TRUE, &z); }
    } else if (g_timer_mode == TIMER_MANUAL) {
        uint64_t t0 = v_mono_ns();
        uint64_t target_rt = v_unix_ns() + wait_ns;
        InterlockedExchange64((volatile LONG64 *)&g_shm->next_timer_ns, (LONG64)target_rt);
        while (v_mono_ns() - t0 < wait_ns) {
            LARGE_INTEGER s1; s1.QuadPart = -10000LL; /* 1ms slice */
            st = Real_NtDelayExecution(alertable, &s1);
            if (st != 0) break;
        }
        InterlockedCompareExchange64((volatile LONG64 *)&g_shm->next_timer_ns, 0, (LONG64)target_rt);
    }
    t_in_timer = 0;
    return st;
}

DECL(HANDLE, CreateWaitableTimerW, (LPSECURITY_ATTRIBUTES sa, BOOL manual, LPCWSTR name)) {
    COUNT(H_CreateWaitableTimerW);
    t_in_timer++;
    HANDLE h = Real_CreateWaitableTimerW(sa, manual, name);
    t_in_timer--;
    if (h && (g_timer_all_threads || real_tid() == g_main_real_tid)) wt_register(h, 0);
    return h;
}
DECL(HANDLE, CreateWaitableTimerExW, (LPSECURITY_ATTRIBUTES sa, LPCWSTR name, DWORD flags, DWORD access)) {
    COUNT(H_CreateWaitableTimerExW);
    t_in_timer++;
    HANDLE h = Real_CreateWaitableTimerExW(sa, name, flags, access);
    t_in_timer--;
    if (h && (g_timer_all_threads || real_tid() == g_main_real_tid)) wt_register(h, 0);
    return h;
}
DECL(BOOL, SetWaitableTimer, (HANDLE h, const LARGE_INTEGER *due, LONG period, PTIMERAPCROUTINE fn, LPVOID arg, BOOL resume)) {
    if (!due || !can_drive_timers()) return Real_SetWaitableTimer(h, due, period, fn, arg, resume);
    COUNT(H_SetWaitableTimer);
    t_in_timer = 1;
    int hold = wt_arm(h, due->QuadPart, period, 0);
    LARGE_INTEGER far_due; far_due.QuadPart = hold ? -864000000000LL : 0LL;
    BOOL ok = Real_SetWaitableTimer(h, &far_due, period, fn, arg, resume);
    t_in_timer = 0;
    return ok;
}
DECL(BOOL, SetWaitableTimerEx, (HANDLE h, const LARGE_INTEGER *due, LONG period, PTIMERAPCROUTINE fn, LPVOID arg, PREASON_CONTEXT rc, ULONG tol)) {
    if (!due || !can_drive_timers()) return Real_SetWaitableTimerEx(h, due, period, fn, arg, rc, tol);
    COUNT(H_SetWaitableTimerEx);
    t_in_timer = 1;
    int hold = wt_arm(h, due->QuadPart, period, 0);
    LARGE_INTEGER far_due; far_due.QuadPart = hold ? -864000000000LL : 0LL;
    BOOL ok = Real_SetWaitableTimerEx(h, &far_due, period, fn, arg, rc, tol);
    t_in_timer = 0;
    return ok;
}
DECL(NTSTATUS, NtCreateTimer2, (PHANDLE ph, PVOID r1, PVOID oa, ULONG attr, ACCESS_MASK access)) {
    COUNT(H_NtCreateTimer2);
    NTSTATUS st = Real_NtCreateTimer2(ph, r1, oa, attr, access);
    if (NT_SUCCESS(st) && ph && *ph && !t_in_timer && (g_timer_all_threads || real_tid() == g_main_real_tid))
        wt_register(*ph, 1);
    return st;
}
DECL(NTSTATUS, NtSetTimer2, (HANDLE h, PLARGE_INTEGER due, PLARGE_INTEGER period, PVOID params)) {
    if (!due || !can_drive_timers()) return Real_NtSetTimer2(h, due, period, params);
    COUNT(H_NtSetTimer2);
    t_in_timer = 1;
    LONG p_ms = period ? (LONG)(period->QuadPart < 0 ? (-period->QuadPart) / 10000LL : period->QuadPart / 10000LL) : 0;
    int hold = wt_arm(h, due->QuadPart, p_ms, 1);
    LARGE_INTEGER far_due; far_due.QuadPart = hold ? -864000000000LL : 0LL;
    NTSTATUS st = Real_NtSetTimer2(h, &far_due, period, params);
    t_in_timer = 0;
    return st;
}

DECL(NTSTATUS, NtCancelTimer2, (HANDLE h, PVOID params)) {
    COUNT(H_NtCancelTimer2);
    wt_disarm(h);
    return Real_NtCancelTimer2(h, params);
}
DECL(BOOL, CancelWaitableTimer, (HANDLE h)) {
    COUNT(H_CancelWaitableTimer);
    wt_disarm(h);
    return Real_CancelWaitableTimer(h);
}
DECL(BOOL, CloseHandle, (HANDLE h)) {
    COUNT(H_CloseHandle);
    wt_unregister(h);
    return Real_CloseHandle(h);
}

static void trigger_real_timer_now(HANDLE h, int is_nt2) {
    LARGE_INTEGER zero = {0};
    if (is_nt2 && Real_NtSetTimer2) {
        uint64_t zp[2] = {0, 0}; /* T2_SET_PARAMETERS { ULONG Version=0; ULONG Reserved=0; LONGLONG NoWakeTolerance=0; } */
        Real_NtSetTimer2(h, &zero, NULL, zp);
    } else if (Real_SetWaitableTimer) {
        Real_SetWaitableTimer(h, &zero, 0, NULL, NULL, FALSE);
    }
}

static BOOL (WINAPI *Real_GetQueuedCompletionStatus)(HANDLE, LPDWORD, PULONG_PTR, LPOVERLAPPED *, DWORD);
static BOOL (WINAPI *Real_GetQueuedCompletionStatusEx)(HANDLE, LPOVERLAPPED_ENTRY, ULONG, PULONG, DWORD, BOOL);

static BOOL call_real_gqcs(HANDLE port, LPDWORD bytes, PULONG_PTR key, LPOVERLAPPED *ov, DWORD ms) {
    int mark = (g_single_worker && ms != 0 && real_tid() == g_main_real_tid);
    if (mark) {
        InterlockedExchange(&g_main_in_iocp, 1);
        if (Real_RtlWakeAddressAll) Real_RtlWakeAddressAll((PVOID)&g_main_in_iocp);
    }
    BOOL ok = Real_GetQueuedCompletionStatus(port, bytes, key, ov, ms);
    if (mark) InterlockedExchange(&g_main_in_iocp, 0);
    return ok;
}

static BOOL call_real_gqcsex(HANDLE port, LPOVERLAPPED_ENTRY entries, ULONG count, PULONG removed, DWORD ms, BOOL alertable) {
    int mark = (g_single_worker && ms != 0 && real_tid() == g_main_real_tid);
    if (mark) {
        InterlockedExchange(&g_main_in_iocp, 1);
        if (Real_RtlWakeAddressAll) Real_RtlWakeAddressAll((PVOID)&g_main_in_iocp);
    }
    BOOL ok = Real_GetQueuedCompletionStatusEx(port, entries, count, removed, ms, alertable);
    if (mark) InterlockedExchange(&g_main_in_iocp, 0);
    return ok;
}

static BOOL WINAPI My_GetQueuedCompletionStatus(HANDLE port, LPDWORD bytes, PULONG_PTR key, LPOVERLAPPED *ov, DWORD ms) {
    if (g_single_worker && !t_in_timer) drain_bun_pool_at_iocp();
    if (ms == 0 || !can_drive_timers()) return call_real_gqcs(port, bytes, key, ov, ms);
    COUNT(H_GetQueuedCompletionStatus);
    t_in_timer = 1;
    BOOL ok = FALSE;
    if (g_timer_mode == TIMER_AUTO) {
        DWORD grace = (ms < 25) ? ms : 25;
        ok = call_real_gqcs(port, bytes, key, ov, grace);
        if (!ok && GetLastError() == WAIT_TIMEOUT) {
            if (ms == INFINITE) {
                uint64_t kt_due = 0; int kt_nt2 = 0;
                HANDLE kt = wt_earliest_armed(&kt_due, &kt_nt2);
                if (kt) {
                    uint64_t now = v_mono_ns();
                    if (kt_due > now) advance_vclock_ns(kt_due - now);
                    wt_consume(kt);
                    trigger_real_timer_now(kt, kt_nt2);
                    ok = call_real_gqcs(port, bytes, key, ov, 25);
                } else {
                    t_in_timer = 0;
                    return call_real_gqcs(port, bytes, key, ov, INFINITE);
                }
            } else {
                advance_vclock_ns((uint64_t)ms * 1000000ULL);
                SetLastError(WAIT_TIMEOUT);
            }
        }
    } else if (g_timer_mode == TIMER_MANUAL) {
        uint64_t t0 = v_mono_ns(), budget = (ms == INFINITE) ? UINT64_MAX : (uint64_t)ms * 1000000ULL;
        for (;;) {
            ok = call_real_gqcs(port, bytes, key, ov, 2);
            if (ok || GetLastError() != WAIT_TIMEOUT) break;
            if (ms == INFINITE) {
                uint64_t kt_due = 0; int kt_nt2 = 0;
                HANDLE kt = wt_earliest_armed(&kt_due, &kt_nt2);
                if (kt && v_mono_ns() >= kt_due) {
                    wt_consume(kt);
                    trigger_real_timer_now(kt, kt_nt2);
                    ok = call_real_gqcs(port, bytes, key, ov, 25);
                    break;
                }
            } else if ((v_mono_ns() - t0) >= budget) {
                SetLastError(WAIT_TIMEOUT);
                break;
            }
        }
    }
    t_in_timer = 0;
    return ok;
}

static BOOL WINAPI My_GetQueuedCompletionStatusEx(HANDLE port, LPOVERLAPPED_ENTRY entries, ULONG count, PULONG removed, DWORD ms, BOOL alertable) {
    if (g_single_worker && !t_in_timer) drain_bun_pool_at_iocp();
    if (ms == 0 || !can_drive_timers()) return call_real_gqcsex(port, entries, count, removed, ms, alertable);
    COUNT(H_GetQueuedCompletionStatusEx);
    t_in_timer = 1;
    BOOL ok = FALSE;
    if (g_timer_mode == TIMER_AUTO) {
        DWORD grace = (ms < 25) ? ms : 25;
        ok = call_real_gqcsex(port, entries, count, removed, grace, alertable);
        if (!ok && GetLastError() == WAIT_TIMEOUT) {
            if (ms == INFINITE) {
                uint64_t kt_due = 0; int kt_nt2 = 0;
                HANDLE kt = wt_earliest_armed(&kt_due, &kt_nt2);
                if (kt) {
                    uint64_t now = v_mono_ns();
                    if (kt_due > now) advance_vclock_ns(kt_due - now);
                    wt_consume(kt);
                    trigger_real_timer_now(kt, kt_nt2);
                    ok = call_real_gqcsex(port, entries, count, removed, 25, alertable);
                } else {
                    t_in_timer = 0;
                    return call_real_gqcsex(port, entries, count, removed, INFINITE, alertable);
                }
            } else {
                advance_vclock_ns((uint64_t)ms * 1000000ULL);
                SetLastError(WAIT_TIMEOUT);
            }
        }
    } else if (g_timer_mode == TIMER_MANUAL) {
        uint64_t t0 = v_mono_ns(), budget = (ms == INFINITE) ? UINT64_MAX : (uint64_t)ms * 1000000ULL;
        for (;;) {
            ok = call_real_gqcsex(port, entries, count, removed, 2, alertable);
            if (ok || GetLastError() != WAIT_TIMEOUT) break;
            if (ms == INFINITE) {
                uint64_t kt_due = 0; int kt_nt2 = 0;
                HANDLE kt = wt_earliest_armed(&kt_due, &kt_nt2);
                if (kt && v_mono_ns() >= kt_due) {
                    wt_consume(kt);
                    trigger_real_timer_now(kt, kt_nt2);
                    ok = call_real_gqcsex(port, entries, count, removed, 25, alertable);
                    break;
                }
            } else if ((v_mono_ns() - t0) >= budget) {
                SetLastError(WAIT_TIMEOUT);
                break;
            }
        }
    }
    t_in_timer = 0;
    return ok;
}

typedef DWORD (WINAPI *WaitForSingleObject_t)(HANDLE, DWORD);
static WaitForSingleObject_t Real_WaitForSingleObject;
typedef DWORD (WINAPI *WaitForSingleObjectEx_t)(HANDLE, DWORD, BOOL);
static WaitForSingleObjectEx_t Real_WaitForSingleObjectEx;

static DWORD wait_single_impl(HANDLE h, DWORD ms, BOOL alertable, int use_ex) {
    t_in_timer = 1;
    uint64_t wt_due = 0; LONG wt_period = 0; int wt_nt2 = 0;
    int is_wt = wt_find_handle(h, &wt_due, &wt_period, &wt_nt2);
    DWORD r;
    if (is_wt) {
        if (g_timer_mode == TIMER_AUTO) {
            uint64_t now = v_mono_ns();
            uint64_t cap_due = (ms == INFINITE) ? UINT64_MAX : (now + (uint64_t)ms * 1000000ULL);
            if (wt_due <= cap_due) {
                if (wt_due > now) advance_vclock_ns(wt_due - now);
                wt_consume(h);
                trigger_real_timer_now(h, wt_nt2);
                r = use_ex ? Real_WaitForSingleObjectEx(h, 20, alertable) : Real_WaitForSingleObject(h, 20);
                t_in_timer = 0;
                return r;
            }
        } else if (g_timer_mode == TIMER_MANUAL) {
            uint64_t t0 = v_mono_ns();
            uint64_t budget = (ms == INFINITE) ? UINT64_MAX : (uint64_t)ms * 1000000ULL;
            for (;;) {
                if (v_mono_ns() >= wt_due) {
                    wt_consume(h);
                    trigger_real_timer_now(h, wt_nt2);
                    r = use_ex ? Real_WaitForSingleObjectEx(h, 20, alertable) : Real_WaitForSingleObject(h, 20);
                    t_in_timer = 0;
                    return r;
                }
                if (ms != INFINITE && (v_mono_ns() - t0) >= budget) { t_in_timer = 0; return WAIT_TIMEOUT; }
                r = use_ex ? Real_WaitForSingleObjectEx(h, 1, alertable) : Real_WaitForSingleObject(h, 1);
                if (r != WAIT_TIMEOUT) { t_in_timer = 0; return r; }
            }
        }
    }
    if (ms == 0 || ms == INFINITE) {
        t_in_timer = 0;
        return use_ex ? Real_WaitForSingleObjectEx(h, ms, alertable) : Real_WaitForSingleObject(h, ms);
    }
    if (g_timer_mode == TIMER_AUTO) {
        DWORD grace = (ms < 2) ? ms : 2;
        r = use_ex ? Real_WaitForSingleObjectEx(h, grace, alertable) : Real_WaitForSingleObject(h, grace);
        if (r == WAIT_TIMEOUT) advance_vclock_ns((uint64_t)ms * 1000000ULL);
    } else {
        uint64_t t0 = v_mono_ns(), budget = (uint64_t)ms * 1000000ULL;
        for (;;) {
            r = use_ex ? Real_WaitForSingleObjectEx(h, 2, alertable) : Real_WaitForSingleObject(h, 2);
            if (r != WAIT_TIMEOUT || (v_mono_ns() - t0) >= budget) break;
        }
    }
    t_in_timer = 0;
    return r;
}

static DWORD WINAPI My_WaitForSingleObject(HANDLE h, DWORD ms) {
    if (!can_drive_timers()) return Real_WaitForSingleObject(h, ms);
    COUNT(H_WaitForSingleObject);
    return wait_single_impl(h, ms, FALSE, 0);
}
static DWORD WINAPI My_WaitForSingleObjectEx(HANDLE h, DWORD ms, BOOL alertable) {
    if (!can_drive_timers()) return Real_WaitForSingleObjectEx(h, ms, alertable);
    COUNT(H_WaitForSingleObjectEx);
    return wait_single_impl(h, ms, alertable, 1);
}
DECL(DWORD, WaitForMultipleObjectsEx, (DWORD cnt, const HANDLE *handles, BOOL waitAll, DWORD ms, BOOL alertable)) {
    if (ms == 0 || ms == INFINITE || !can_drive_timers())
        return Real_WaitForMultipleObjectsEx(cnt, handles, waitAll, ms, alertable);
    COUNT(H_WaitForMultipleObjectsEx);
    t_in_timer = 1;
    DWORD r;
    if (g_timer_mode == TIMER_AUTO) {
        DWORD grace = (ms < 2) ? ms : 2;
        r = Real_WaitForMultipleObjectsEx(cnt, handles, waitAll, grace, alertable);
        if (r == WAIT_TIMEOUT) advance_vclock_ns((uint64_t)ms * 1000000ULL);
    } else {
        uint64_t t0 = v_mono_ns(), budget = (uint64_t)ms * 1000000ULL;
        for (;;) {
            r = Real_WaitForMultipleObjectsEx(cnt, handles, waitAll, 2, alertable);
            if (r != WAIT_TIMEOUT || (v_mono_ns() - t0) >= budget) break;
        }
    }
    t_in_timer = 0;
    return r;
}
DECL(BOOL, WaitOnAddress, (volatile VOID *addr, PVOID cmp, SIZE_T sz, DWORD ms)) {
    if (ms == 0 || ms == INFINITE || !can_drive_timers()) return Real_WaitOnAddress(addr, cmp, sz, ms);
    COUNT(H_WaitOnAddress);
    t_in_timer = 1;
    BOOL ok;
    if (g_timer_mode == TIMER_AUTO) {
        DWORD grace = (ms < 2) ? ms : 2;
        ok = Real_WaitOnAddress(addr, cmp, sz, grace);
        if (!ok && GetLastError() == ERROR_TIMEOUT) {
            advance_vclock_ns((uint64_t)ms * 1000000ULL);
            SetLastError(ERROR_TIMEOUT);
        }
    } else {
        uint64_t t0 = v_mono_ns(), budget = (uint64_t)ms * 1000000ULL;
        for (;;) {
            ok = Real_WaitOnAddress(addr, cmp, sz, 2);
            if (ok || GetLastError() != ERROR_TIMEOUT || (v_mono_ns() - t0) >= budget) break;
        }
        if (!ok) SetLastError(ERROR_TIMEOUT);
    }
    t_in_timer = 0;
    return ok;
}

DECL(void, SetThreadpoolTimer, (PTP_TIMER pti, PFILETIME due, DWORD period, DWORD win)) {
    if (!due || g_timer_mode != TIMER_AUTO || !can_drive_timers()) {
        Real_SetThreadpoolTimer(pti, due, period, win);
        return;
    }
    COUNT(H_SetThreadpoolTimer);
    t_in_timer = 1;
    int64_t d; memcpy(&d, due, 8);
    uint64_t wait_ns = (d < 0) ? (uint64_t)(-d) * 100ULL : ((d > v_ft()) ? (uint64_t)(d - v_ft()) * 100ULL : 0);
    advance_vclock_ns(wait_ns);
    FILETIME imm = {0, 0};
    Real_SetThreadpoolTimer(pti, &imm, period, 0);
    t_in_timer = 0;
}
DECL(BOOL, CreateTimerQueueTimer, (PHANDLE phNew, HANDLE q, WAITORTIMERCALLBACK cb, PVOID param, DWORD due, DWORD period, ULONG flags)) {
    if (g_timer_mode != TIMER_AUTO || !can_drive_timers())
        return Real_CreateTimerQueueTimer(phNew, q, cb, param, due, period, flags);
    COUNT(H_CreateTimerQueueTimer);
    t_in_timer = 1;
    if (due > 0) advance_vclock_ns((uint64_t)due * 1000000ULL);
    BOOL ok = Real_CreateTimerQueueTimer(phNew, q, cb, param, 0, period, flags);
    t_in_timer = 0;
    return ok;
}

/* ---------- deterministic fixed-address heap arena (G_HEAP, experimental) ---------- */
#define ARENA_BASE_ADDR ((uintptr_t)0x0000018000000000ULL)
#define ARENA_RESERVE_SZ (1024ULL << 20) /* 1 GiB reserved */
#define ARENA_COMMIT_STEP (16ULL << 20)  /* 16 MiB commit chunks */
#define ARENA_HDR_MAGIC 0x5445415248454150ULL

typedef struct arena_hdr {
    uint64_t magic;
    size_t req_size;
    size_t cap_size;
    struct arena_hdr *next_free;
} arena_hdr_t; /* 32 bytes -> payload is 32-byte aligned */

static uint8_t *g_arena_base;
static size_t g_arena_used;
static size_t g_arena_committed;
static arena_hdr_t *g_arena_free[16]; /* power-of-2 buckets: 32B .. 1MB */
static SRWLOCK g_arena_lock = SRWLOCK_INIT;
static int g_arena_ready;
static __declspec(thread) int t_in_heap;

static int arena_bucket(size_t sz, size_t *cap_out) {
    size_t c = 32;
    int b = 0;
    while (b < 15 && c < sz) { c <<= 1; b++; }
    if (sz <= c) { *cap_out = c; return b; }
    *cap_out = (sz + 31U) & ~(size_t)31U;
    return -1;
}
static __inline int is_arena_ptr(const void *p) {
    uintptr_t u = (uintptr_t)p;
    return g_arena_base && u >= (uintptr_t)g_arena_base + sizeof(arena_hdr_t) && u < (uintptr_t)g_arena_base + ARENA_RESERVE_SZ;
}
static void init_arena(void) {
    void *p = VirtualAlloc((void *)ARENA_BASE_ADDR, ARENA_RESERVE_SZ, MEM_RESERVE, PAGE_READWRITE);
    if (!p) return;
    if (!VirtualAlloc(p, ARENA_COMMIT_STEP, MEM_COMMIT, PAGE_READWRITE)) return;
    g_arena_base = (uint8_t *)p;
    g_arena_committed = ARENA_COMMIT_STEP;
    g_arena_used = 0;
    g_arena_ready = 1;
}

typedef void *(__cdecl *ucrt_malloc_t)(size_t);
typedef void *(__cdecl *ucrt_calloc_t)(size_t, size_t);
typedef void *(__cdecl *ucrt_realloc_t)(void *, size_t);
typedef void (__cdecl *ucrt_free_t)(void *);
typedef size_t (__cdecl *ucrt_msize_t)(void *);
static ucrt_malloc_t Real_ucrt_malloc;
static ucrt_calloc_t Real_ucrt_calloc;
static ucrt_realloc_t Real_ucrt_realloc;
static ucrt_free_t Real_ucrt_free;
static ucrt_msize_t Real_ucrt_msize;

static void *arena_alloc(size_t size, int zero) {
    size_t req = size ? size : 1;
    size_t cap = 0;
    int b = arena_bucket(req, &cap);
    void *out = NULL;
    AcquireSRWLockExclusive(&g_arena_lock);
    if (b >= 0 && g_arena_free[b]) {
        arena_hdr_t *hdr = g_arena_free[b];
        g_arena_free[b] = hdr->next_free;
        hdr->req_size = size;
        hdr->next_free = NULL;
        out = (void *)(hdr + 1);
        if (zero) memset(out, 0, cap);
    } else {
        size_t total = sizeof(arena_hdr_t) + cap;
        if (g_arena_used + total <= ARENA_RESERVE_SZ) {
            while (g_arena_used + total > g_arena_committed) {
                if (!VirtualAlloc(g_arena_base + g_arena_committed, ARENA_COMMIT_STEP, MEM_COMMIT, PAGE_READWRITE)) goto done;
                g_arena_committed += ARENA_COMMIT_STEP;
            }
            arena_hdr_t *hdr = (arena_hdr_t *)(g_arena_base + g_arena_used);
            g_arena_used += total;
            hdr->magic = ARENA_HDR_MAGIC;
            hdr->req_size = size;
            hdr->cap_size = cap;
            hdr->next_free = NULL;
            out = (void *)(hdr + 1);
        }
    }
done:
    ReleaseSRWLockExclusive(&g_arena_lock);
    return out;
}

static void *__cdecl My_ucrt_malloc(size_t size) {
    if (!g_arena_ready || t_in_heap) return Real_ucrt_malloc(size);
    COUNT(H_ucrt_malloc);
    t_in_heap = 1;
    void *p = arena_alloc(size, 0);
    t_in_heap = 0;
    return p ? p : Real_ucrt_malloc(size);
}
static void *__cdecl My_ucrt_calloc(size_t n, size_t sz) {
    if (!g_arena_ready || t_in_heap) return Real_ucrt_calloc(n, sz);
    COUNT(H_ucrt_calloc);
    t_in_heap = 1;
    void *p = arena_alloc(n * sz, 1);
    t_in_heap = 0;
    return p ? p : Real_ucrt_calloc(n, sz);
}
static void __cdecl My_ucrt_free(void *ptr) {
    if (!ptr) return;
    if (!is_arena_ptr(ptr)) { Real_ucrt_free(ptr); return; }
    COUNT(H_ucrt_free);
    arena_hdr_t *hdr = ((arena_hdr_t *)ptr) - 1;
    if (hdr->magic != ARENA_HDR_MAGIC) return;
    size_t dummy = 0;
    int b = arena_bucket(hdr->cap_size, &dummy);
    if (b >= 0) {
        AcquireSRWLockExclusive(&g_arena_lock);
        hdr->next_free = g_arena_free[b];
        g_arena_free[b] = hdr;
        ReleaseSRWLockExclusive(&g_arena_lock);
    }
}
static size_t __cdecl My_ucrt_msize(void *ptr) {
    if (!ptr) return 0;
    if (!is_arena_ptr(ptr)) return Real_ucrt_msize(ptr);
    arena_hdr_t *hdr = ((arena_hdr_t *)ptr) - 1;
    return hdr->magic == ARENA_HDR_MAGIC ? hdr->req_size : 0;
}
static void *__cdecl My_ucrt_realloc(void *ptr, size_t size) {
    if (!ptr) return My_ucrt_malloc(size);
    if (size == 0) { My_ucrt_free(ptr); return NULL; }
    if (!is_arena_ptr(ptr)) return Real_ucrt_realloc(ptr, size);
    COUNT(H_ucrt_realloc);
    arena_hdr_t *hdr = ((arena_hdr_t *)ptr) - 1;
    if (hdr->magic != ARENA_HDR_MAGIC) return NULL;
    if (size <= hdr->cap_size) { hdr->req_size = size; return ptr; }
    void *nw = My_ucrt_malloc(size);
    if (!nw) return NULL;
    memcpy(nw, ptr, hdr->req_size < size ? hdr->req_size : size);
    My_ucrt_free(ptr);
    return nw;
}

/* ---------- late-loaded DLLs ---------- */
static void rescan(void);
static __declspec(thread) int t_in_rescan;
DECL(NTSTATUS, LdrLoadDll, (PWSTR path, PULONG chars, PUNICODE_STRING name, PVOID *base)) {
    if (g_diag_log[0] && name && name->Buffer && !t_in_diag) {
        t_in_diag = 1;
        char nA[128], m[256];
        int nl = WideCharToMultiByte(CP_UTF8, 0, name->Buffer, name->Length / 2, nA, 120, NULL, NULL);
        nA[nl > 0 ? nl : 0] = 0;
        _snprintf(m, sizeof m, "[LDR_BEGIN pid=%lu dll=%s]\n", g_real_pid, nA);
        diag_write(m);
        t_in_diag = 0;
    }
    NTSTATUS st = Real_LdrLoadDll(path, chars, name, base);
    if (g_diag_log[0] && name && name->Buffer && !t_in_diag) {
        t_in_diag = 1;
        char nA[128], m[256];
        int nl = WideCharToMultiByte(CP_UTF8, 0, name->Buffer, name->Length / 2, nA, 120, NULL, NULL);
        nA[nl > 0 ? nl : 0] = 0;
        _snprintf(m, sizeof m, "[LDR_END pid=%lu dll=%s st=0x%08lx]\n", g_real_pid, nA, (unsigned long)st);
        diag_write(m);
        t_in_diag = 0;
    }
    if (NT_SUCCESS(st) && !t_in_rescan) { COUNT(H_LdrLoadDll); rescan(); }
    return st;
}

#define H(dll, fn, grp) { dll, #fn, (void **)&Real_##fn, (void *)My_##fn, grp, 0 }
#define HA(dll, sym, realvar, myfn, grp) { dll, sym, (void **)&realvar, (void *)myfn, grp, 0 }
static hook_t g_hooks[] = {
    H(L"ntdll.dll", NtQuerySystemTime, G_TIME),
    H(L"ntdll.dll", RtlGetSystemTimePrecise, G_TIME),
    H(L"ntdll.dll", RtlQueryPerformanceCounter, G_TIME),
    H(L"ntdll.dll", RtlQueryPerformanceFrequency, G_TIME),
    H(L"ntdll.dll", NtQueryPerformanceCounter, G_TIME),
    H(L"ntdll.dll", NtGetTickCount, G_TIME),
    H(L"kernelbase.dll", GetSystemTimeAsFileTime, G_TIME),
    H(L"kernelbase.dll", GetSystemTimePreciseAsFileTime, G_TIME),
    H(L"kernelbase.dll", GetSystemTime, G_TIME),
    H(L"kernelbase.dll", GetLocalTime, G_TIME),
    H(L"kernelbase.dll", GetTickCount, G_TIME),
    H(L"kernelbase.dll", GetTickCount64, G_TIME),
    H(L"kernelbase.dll", QueryUnbiasedInterruptTime, G_TIME),
    H(L"kernelbase.dll", QueryUnbiasedInterruptTimePrecise, G_TIME),
    H(L"kernelbase.dll", QueryInterruptTime, G_TIME),
    H(L"kernelbase.dll", QueryInterruptTimePrecise, G_TIME),
    H(L"kernelbase.dll", QueryPerformanceCounter, G_TIME),
    H(L"kernelbase.dll", QueryPerformanceFrequency, G_TIME),
    H(L"kernel32.dll", GetSystemTimeAsFileTime, G_TIME),
    H(L"kernel32.dll", GetSystemTimePreciseAsFileTime, G_TIME),
    H(L"kernel32.dll", GetSystemTime, G_TIME),
    H(L"kernel32.dll", GetLocalTime, G_TIME),
    H(L"kernel32.dll", GetTickCount, G_TIME),
    H(L"kernel32.dll", GetTickCount64, G_TIME),
    H(L"kernel32.dll", QueryUnbiasedInterruptTime, G_TIME),
    H(L"kernel32.dll", QueryPerformanceCounter, G_TIME),
    H(L"kernel32.dll", QueryPerformanceFrequency, G_TIME),
    H(L"winmm.dll", timeGetTime, G_TIME),
    HA(L"ucrtbase.dll", "clock", Real_clock, My_clock, G_TIME),
    HA(L"msvcrt.dll", "clock", Real_msvcrt_clock, My_clock, G_TIME),
    H(L"kernelbase.dll", GetSystemTimes, G_SYS),
    H(L"kernelbase.dll", GetProcessTimes, G_SYS),
    H(L"kernel32.dll", GetSystemTimes, G_SYS),
    H(L"kernel32.dll", GetProcessTimes, G_SYS),

    H(L"bcryptprimitives.dll", ProcessPrng, G_RAND),
    H(L"bcrypt.dll", BCryptGenRandom, G_RAND),
    H(L"cryptbase.dll", SystemFunction036, G_RAND),
    H(L"advapi32.dll", SystemFunction036, G_RAND),
    H(L"cryptsp.dll", CryptGenRandom, G_RAND),
    H(L"advapi32.dll", CryptGenRandom, G_RAND),
    H(L"rpcrt4.dll", UuidCreate, G_RAND),

    H(L"kernelbase.dll", GetComputerNameExW, G_ID),
    H(L"kernelbase.dll", GetComputerNameExA, G_ID),
    H(L"kernel32.dll", GetComputerNameExW, G_ID),
    H(L"kernel32.dll", GetComputerNameExA, G_ID),
    H(L"kernel32.dll", GetComputerNameW, G_ID),
    H(L"kernel32.dll", GetComputerNameA, G_ID),
    H(L"ws2_32.dll", gethostname, G_ID),
    H(L"ws2_32.dll", GetHostNameW, G_ID),
    H(L"sechost.dll", GetUserNameW, G_ID),
    H(L"advapi32.dll", GetUserNameW, G_ID),
    H(L"advapi32.dll", GetUserNameA, G_ID),
    H(L"userenv.dll", GetUserProfileDirectoryW, G_ID),

    H(L"kernelbase.dll", GetCurrentProcessId, G_PID),
    H(L"kernel32.dll", GetCurrentProcessId, G_PID),
    H(L"ntdll.dll", NtQueryInformationProcess, G_PID),
    HA(L"ucrtbase.dll", "_getpid", Real__getpid, My__getpid, G_PID),
    HA(L"msvcrt.dll", "_getpid", Real_msvcrt__getpid, My__getpid, G_PID),
    H(L"kernelbase.dll", GetCurrentThreadId, G_TID),
    H(L"kernel32.dll", GetCurrentThreadId, G_TID),

    H(L"kernelbase.dll", GetSystemInfo, G_SYS),
    H(L"kernelbase.dll", GetNativeSystemInfo, G_SYS),
    H(L"kernel32.dll", GetSystemInfo, G_SYS),
    H(L"kernel32.dll", GetNativeSystemInfo, G_SYS),
    H(L"kernel32.dll", GetActiveProcessorCount, G_SYS),
    H(L"kernelbase.dll", GetActiveProcessorCount, G_SYS),
    H(L"kernel32.dll", GetMaximumProcessorCount, G_SYS),
    H(L"kernelbase.dll", GetMaximumProcessorCount, G_SYS),
    H(L"kernelbase.dll", GetProcessAffinityMask, G_SYS),
    H(L"kernel32.dll", GetProcessAffinityMask, G_SYS),
    H(L"kernelbase.dll", GetLogicalProcessorInformation, G_SYS),
    H(L"kernel32.dll", GetLogicalProcessorInformation, G_SYS),
    H(L"kernelbase.dll", GetLogicalProcessorInformationEx, G_SYS),
    H(L"kernel32.dll", GetLogicalProcessorInformationEx, G_SYS),
    H(L"ntdll.dll", NtQuerySystemInformation, G_SYS),
    H(L"kernelbase.dll", GlobalMemoryStatusEx, G_SYS),
    H(L"kernel32.dll", GlobalMemoryStatusEx, G_SYS),
    H(L"kernelbase.dll", K32GetProcessMemoryInfo, G_SYS),
    H(L"kernel32.dll", K32GetProcessMemoryInfo, G_SYS),

    H(L"ntdll.dll", NtQueryInformationFile, G_FS),
    H(L"ntdll.dll", NtQueryInformationByName, G_FS),
    H(L"ntdll.dll", NtQueryAttributesFile, G_FS),
    H(L"ntdll.dll", NtQueryFullAttributesFile, G_FS),
    H(L"ntdll.dll", NtQueryDirectoryFile, G_FS),
    H(L"ntdll.dll", NtQueryDirectoryFileEx, G_FS),
    H(L"ntdll.dll", NtWriteFile, G_FS),
    H(L"ntdll.dll", NtSetInformationFile, G_FS),
    H(L"kernelbase.dll", DeleteFileW, G_FS),
    H(L"kernel32.dll", DeleteFileW, G_FS),
    H(L"kernelbase.dll", MoveFileExW, G_FS),
    H(L"kernel32.dll", MoveFileExW, G_FS),
    H(L"kernelbase.dll", GetDiskFreeSpaceExW, G_FS),
    H(L"kernel32.dll", GetDiskFreeSpaceExW, G_FS),
    H(L"kernelbase.dll", GetDiskFreeSpaceExA, G_FS),
    H(L"kernel32.dll", GetDiskFreeSpaceExA, G_FS),
    H(L"kernelbase.dll", GetTempFileNameW, G_FS),
    H(L"kernel32.dll", GetTempFileNameW, G_FS),
    H(L"kernelbase.dll", GetTempFileNameA, G_FS),
    H(L"kernel32.dll", GetTempFileNameA, G_FS),
    H(L"kernelbase.dll", RegQueryValueExW, G_SYS),
    H(L"advapi32.dll", RegQueryValueExW, G_SYS),

    H(L"ws2_32.dll", WSASocketW, G_NET),
    H(L"ws2_32.dll", socket, G_NET),
    H(L"ws2_32.dll", closesocket, G_NET),
    H(L"ws2_32.dll", bind, G_NET),
    H(L"ws2_32.dll", ioctlsocket, G_NET),
    H(L"ws2_32.dll", WSAEventSelect, G_NET),
    H(L"ws2_32.dll", setsockopt, G_NET),
    H(L"ws2_32.dll", getsockopt, G_NET),
    H(L"ws2_32.dll", getsockname, G_NET),
    H(L"ws2_32.dll", getpeername, G_NET),
    H(L"kernelbase.dll", CreateIoCompletionPort, G_NET),
    H(L"kernel32.dll", CreateIoCompletionPort, G_NET),
    H(L"kernelbase.dll", SetFileCompletionNotificationModes, G_NET),
    H(L"kernel32.dll", SetFileCompletionNotificationModes, G_NET),
    H(L"ws2_32.dll", connect, G_NET),
    H(L"ws2_32.dll", WSAConnect, G_NET),
    H(L"ws2_32.dll", WSAIoctl, G_NET),
    H(L"ws2_32.dll", WSAConnectByNameW, G_NET),
    H(L"ws2_32.dll", WSAConnectByNameA, G_NET),
    H(L"ws2_32.dll", sendto, G_NET),
    H(L"ws2_32.dll", WSASendTo, G_NET),
    H(L"ws2_32.dll", recvfrom, G_NET),
    H(L"ws2_32.dll", WSARecvFrom, G_NET),
    H(L"ws2_32.dll", getaddrinfo, G_NET),
    H(L"ws2_32.dll", GetAddrInfoW, G_NET),
    H(L"ws2_32.dll", GetAddrInfoExW, G_NET),

    H(L"kernelbase.dll", CreateProcessW, G_PROC),
    H(L"kernel32.dll", CreateProcessW, G_PROC),
    H(L"kernelbase.dll", CreateProcessA, G_PROC),
    H(L"kernel32.dll", CreateProcessA, G_PROC),
    H(L"kernelbase.dll", CreateProcessAsUserW, G_PROC),
    H(L"kernel32.dll", CreateProcessAsUserW, G_PROC),
    H(L"advapi32.dll", CreateProcessAsUserW, G_PROC),
    H(L"kernelbase.dll", CreateProcessAsUserA, G_PROC),
    H(L"kernel32.dll", CreateProcessAsUserA, G_PROC),
    H(L"advapi32.dll", CreateProcessAsUserA, G_PROC),
    H(L"advapi32.dll", CreateProcessWithTokenW, G_PROC),
    H(L"advapi32.dll", CreateProcessWithLogonW, G_PROC),
    H(L"kernelbase.dll", CreateThread, G_PROC),
    H(L"kernel32.dll", CreateThread, G_PROC),
    H(L"ntdll.dll", NtCreateThreadEx, G_PROC),
    H(L"kernelbase.dll", SetThreadDescription, G_SW),
    H(L"ntdll.dll", NtSetInformationThread, G_SW),
    H(L"ntdll.dll", RtlWaitOnAddress, G_SW),
    H(L"ntdll.dll", RtlWakeAddressSingle, G_SW),
    H(L"ntdll.dll", RtlWakeAddressAll, G_SW),

    H(NULL, RAND_bytes, G_OSSL),
    H(NULL, RAND_priv_bytes, G_OSSL),
    H(NULL, RAND_bytes_ex, G_OSSL),
    H(NULL, RAND_priv_bytes_ex, G_OSSL),

#define HMATH(fn) HA(L"ucrtbase.dll", #fn, Real_##fn, My_##fn, G_MATH), HA(L"msvcrt.dll", #fn, Real_ms_##fn, My_##fn, G_MATH)
    HMATH(sin), HMATH(cos), HMATH(tan), HMATH(asin), HMATH(acos), HMATH(atan), HMATH(atan2),
    HMATH(exp), HMATH(exp2), HMATH(log), HMATH(log2), HMATH(log10), HMATH(pow),
    HMATH(sinh), HMATH(cosh), HMATH(tanh), HMATH(asinh), HMATH(acosh), HMATH(atanh),
    HMATH(expm1), HMATH(log1p), HMATH(cbrt), HMATH(hypot),
#undef HMATH

    H(L"ntdll.dll", NtDelayExecution, G_TIMER),

    H(L"kernelbase.dll", CancelWaitableTimer, G_TIMER),
    H(L"kernel32.dll", CancelWaitableTimer, G_TIMER),
    H(L"kernelbase.dll", CloseHandle, G_TIMER),
    H(L"kernel32.dll", CloseHandle, G_TIMER),
    H(L"kernelbase.dll", GetQueuedCompletionStatus, G_TIMER),
    H(L"kernel32.dll", GetQueuedCompletionStatus, G_TIMER),
    H(L"kernelbase.dll", GetQueuedCompletionStatusEx, G_TIMER),
    H(L"kernel32.dll", GetQueuedCompletionStatusEx, G_TIMER),
    H(L"kernelbase.dll", CreateWaitableTimerW, G_TIMER),
    H(L"kernel32.dll", CreateWaitableTimerW, G_TIMER),
    H(L"kernelbase.dll", CreateWaitableTimerExW, G_TIMER),
    H(L"kernel32.dll", CreateWaitableTimerExW, G_TIMER),
    H(L"kernelbase.dll", SetWaitableTimer, G_TIMER),
    H(L"kernel32.dll", SetWaitableTimer, G_TIMER),
    H(L"kernelbase.dll", SetWaitableTimerEx, G_TIMER),
    H(L"kernel32.dll", SetWaitableTimerEx, G_TIMER),
    H(L"kernelbase.dll", WaitForSingleObject, G_TIMER),
    H(L"kernel32.dll", WaitForSingleObject, G_TIMER),
    H(L"kernelbase.dll", WaitForSingleObjectEx, G_TIMER),
    H(L"kernel32.dll", WaitForSingleObjectEx, G_TIMER),
    H(L"kernelbase.dll", WaitForMultipleObjectsEx, G_TIMER),
    H(L"kernel32.dll", WaitForMultipleObjectsEx, G_TIMER),
    H(L"kernelbase.dll", WaitOnAddress, G_TIMER),
    H(L"kernelbase.dll", SetThreadpoolTimer, G_TIMER),
    H(L"kernel32.dll", SetThreadpoolTimer, G_TIMER),
    H(L"kernelbase.dll", CreateTimerQueueTimer, G_TIMER),
    H(L"kernel32.dll", CreateTimerQueueTimer, G_TIMER),

    HA(L"ucrtbase.dll", "malloc", Real_ucrt_malloc, My_ucrt_malloc, G_HEAP),
    HA(L"ucrtbase.dll", "calloc", Real_ucrt_calloc, My_ucrt_calloc, G_HEAP),
    HA(L"ucrtbase.dll", "realloc", Real_ucrt_realloc, My_ucrt_realloc, G_HEAP),
    HA(L"ucrtbase.dll", "free", Real_ucrt_free, My_ucrt_free, G_HEAP),
    HA(L"ucrtbase.dll", "_msize", Real_ucrt_msize, My_ucrt_msize, G_HEAP),

    H(L"ntdll.dll", LdrLoadDll, G_LOAD),
};
#define NHOOKS (sizeof g_hooks / sizeof g_hooks[0])
static void *g_targets[NHOOKS];
static int g_ntargets;
static SRWLOCK g_hook_lock = SRWLOCK_INIT;
static LONG g_attach_errors;

static void attach_pending(void) {
    int any = 0;
    DetourTransactionBegin();
    DetourUpdateThread(GetCurrentThread());
    for (size_t i = 0; i < NHOOKS; i++) {
        hook_t *h = &g_hooks[i];
        int want = g_group_on[h->group] || (g_single_worker && strncmp(h->name, "GetQueuedCompletionStatus", 25) == 0);
        if (h->state != 0 || !want) continue;
        HMODULE m = h->dll ? GetModuleHandleW(h->dll) : GetModuleHandleW(NULL);
        if (!m) continue;
        void *p = (void *)GetProcAddress(m, h->name);
        if (!p) { h->state = 2; continue; }
        void *code = DetourCodeFromPointer(p, NULL);
        int dup = 0;
        for (int j = 0; j < g_ntargets; j++) if (g_targets[j] == code) dup = 1;
        int pure = h->group == G_TIME || h->group == G_RAND || h->group == G_ID || h->group == G_PID || h->group == G_TID || h->group == G_MATH;
        if (!pure)
            for (size_t j = 0; j < NHOOKS; j++) if (j != i && g_hooks[j].state == 1 && strcmp(g_hooks[j].name, h->name) == 0) dup = 1;
        if (dup) { h->state = 3; continue; }
        *h->real = p;
        LONG e = DetourAttach(h->real, h->mine);
        if (e != NO_ERROR) { h->state = 4; *h->real = NULL; InterlockedIncrement(&g_attach_errors); continue; }
        g_targets[g_ntargets++] = code;
        h->state = 1; any = 1;
    }
    if (any) {
        LONG e = DetourTransactionCommit();
        if (e != NO_ERROR) InterlockedIncrement(&g_attach_errors);
    } else {
        DetourTransactionAbort();
    }
}
static void fix_duplicate_reals(void) {
    for (size_t i = 0; i < NHOOKS; i++) {
        if (g_hooks[i].state != 3 || *g_hooks[i].real) continue;
        for (size_t j = 0; j < NHOOKS; j++)
            if (g_hooks[j].state == 1 && strcmp(g_hooks[j].name, g_hooks[i].name) == 0) { *g_hooks[i].real = *g_hooks[j].real; break; }
    }
}
static void rescan(void) {
    t_in_rescan = 1;
    AcquireSRWLockExclusive(&g_hook_lock);
    refresh_sys_mods();
    attach_pending();
    fix_duplicate_reals();
    ReleaseSRWLockExclusive(&g_hook_lock);
    t_in_rescan = 0;
}

void tear_det_advance_ns(uint64_t ns) { advance_vclock_ns(ns); }

/* ------------------------------------------------------------------ init */
static int env_has(const wchar_t *var, const char *group) {
    wchar_t stack_w[256];
    int heap_alloc = 0;
    wchar_t *w = env_read_w_dyn(var, stack_w, 256, NULL, &heap_alloc);
    if (!w) return 0;
    size_t gl = strlen(group);
    int found = 0;
    for (const wchar_t *p = w; *p;) {
        const wchar_t *c = wcschr(p, L',');
        size_t l = c ? (size_t)(c - p) : wcslen(p);
        if (l == gl) {
            size_t k = 0;
            while (k < gl && (unsigned int)p[k] == (unsigned char)group[k]) k++;
            if (k == gl) {
                found = 1;
                break;
            }
        }
        if (!c) break;
        p = c + 1;
    }
    if (heap_alloc) HeapFree(GetProcessHeap(), 0, w);
    return found;
}
static uint64_t env_u64(const wchar_t *var, uint64_t def) {
    wchar_t stack_w[64];
    int heap_alloc = 0;
    wchar_t *w = env_read_w_dyn(var, stack_w, 64, NULL, &heap_alloc);
    if (!w) return def;
    uint64_t val = _wcstoui64(w, NULL, 0);
    if (heap_alloc) HeapFree(GetProcessHeap(), 0, w);
    return val;
}
static void load_env_nt_dir(const wchar_t *var,
                            wchar_t *nt_dst, size_t *nt_len_out,
                            wchar_t *long_nt_dst, size_t *long_nt_len_out,
                            size_t cap) {
    if (nt_dst && cap > 0) nt_dst[0] = 0;
    if (nt_len_out) *nt_len_out = 0;
    if (long_nt_dst && cap > 0) long_nt_dst[0] = 0;
    if (long_nt_len_out) *long_nt_len_out = 0;
    if (!nt_dst || !nt_len_out || !long_nt_dst || !long_nt_len_out || cap < 2) return;
    size_t eff_cap = cap <= MAX_PATH ? cap : MAX_PATH;
    wchar_t stack_dir[MAX_PATH], long_dir[MAX_PATH];
    DWORD len = 0;
    int heap_alloc = 0;
    wchar_t *dir = env_read_w_dyn(var, stack_dir, MAX_PATH, &len, &heap_alloc);
    if (!dir) return;
    /* Only register the normalized path if it fits without truncation;
     * a truncated directory prefix would falsely match sibling paths. */
    wchar_t probe[MAX_PATH + 1];
    size_t probe_cap = eff_cap + 1;
    size_t n = norm_nt_path(dir, (size_t)len, probe, probe_cap);
    if (n > 0 && n < eff_cap && n < probe_cap - 1) {
        memcpy(nt_dst, probe, (n + 1) * sizeof(wchar_t));
        *nt_len_out = n;
    }
    DWORD ln = GetLongPathNameW(dir, long_dir, MAX_PATH);
    if (ln > 0 && ln < MAX_PATH) {
        size_t nl = norm_nt_path(long_dir, (size_t)ln, probe, probe_cap);
        if (nl > 0 && nl < eff_cap && nl < probe_cap - 1) {
            memcpy(long_nt_dst, probe, (nl + 1) * sizeof(wchar_t));
            *long_nt_len_out = nl;
        }
    }
    if (heap_alloc) HeapFree(GetProcessHeap(), 0, dir);
}
static int map_shm(void) {
    wchar_t path[4096];
    DWORD n = env_read_w(L"TEAR_SHM_PATH", path, 4096);
    if (!n) return 0;
    HANDLE f = CreateFileW(path, GENERIC_READ | GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                           NULL, OPEN_ALWAYS, FILE_ATTRIBUTE_NORMAL, NULL);
    if (f == INVALID_HANDLE_VALUE) return 0;
    int existing_shm_page = 0;
    LARGE_INTEGER sz;
    sz.QuadPart = 0;
    GetFileSizeEx(f, &sz);
    if (sz.QuadPart < (LONGLONG)sizeof(tear_shm_t)) {
        tear_shm_t init_s = g_default_shm;
        if (sz.QuadPart >= 64) {
            DWORD rd = 0;
            SetFilePointer(f, 0, NULL, FILE_BEGIN);
            ReadFile(f, &init_s, (DWORD)sz.QuadPart, &rd, NULL);
            if (!init_s.vpid_alloc) init_s.vpid_alloc = 4243;
        }
        DWORD w; SetFilePointer(f, 0, NULL, FILE_BEGIN);
        WriteFile(f, &init_s, sizeof init_s, &w, NULL);
    } else {
        uint64_t magic = 0;
        DWORD rd = 0;
        SetFilePointer(f, 0, NULL, FILE_BEGIN);
        if (ReadFile(f, &magic, sizeof magic, &rd, NULL) && rd == sizeof magic && magic == TEAR_SHM_MAGIC) {
            existing_shm_page = 1;
        }
    }
    HANDLE m = CreateFileMappingW(f, NULL, PAGE_READWRITE, 0, sizeof(tear_shm_t), NULL);
    CloseHandle(f);
    if (!m) return 0;
    void *v = MapViewOfFile(m, FILE_MAP_ALL_ACCESS, 0, 0, sizeof(tear_shm_t));
    CloseHandle(m);
    if (v) {
        g_shm = (volatile tear_shm_t *)v;
        memcpy(g_shm_path_saved, path, (n + 1) * sizeof(wchar_t));
        return existing_shm_page;
    }
    return 0;
}
static void set_peb_ncpu(DWORD n) {
#if defined(_M_X64) || defined(_M_ARM64) || defined(__x86_64__) || defined(__aarch64__)
    uint8_t *peb = (uint8_t *)NtCurrentTeb()->ProcessEnvironmentBlock;
    *(ULONG *)(peb + 0xB8) = n;
#endif
}

static void assign_vpid(void) {
    typedef NTSTATUS (WINAPI *NtQIP_t)(HANDLE, ULONG, PVOID, ULONG, PULONG);
    NtQIP_t qip = (NtQIP_t)GetProcAddress(GetModuleHandleW(L"ntdll.dll"), "NtQueryInformationProcess");
    PBI_ pbi;
    ZeroMemory(&pbi, sizeof pbi);
    if (qip && NT_SUCCESS(qip(GetCurrentProcess(), 0, &pbi, sizeof pbi, NULL))) {
        g_real_ppid = (DWORD)pbi.ParentPid;
    }
    wchar_t pm[32];
    if (env_read_w(L"TEAR_PID_MODE", pm, 32)) {
        if (_wcsicmp(pm, L"legacy") == 0) g_pid_mode = PID_LEGACY;
        else if (_wcsicmp(pm, L"unique") == 0) g_pid_mode = PID_UNIQUE;
        else g_pid_mode = PID_SMART;
    }
    if (g_pid_mode == PID_LEGACY) {
        g_my_vpid = (DWORD)g_shm->vpid;
        g_my_vppid = (DWORD)g_shm->vppid;
        return;
    }
    if (!g_shm->vpid_alloc) g_shm->vpid_alloc = 4243;
    LONGLONG prev_root = InterlockedCompareExchange64((volatile LONG64 *)&g_shm->root_real_pid, (LONG64)g_real_pid, 0);
    if (prev_root == 0 || (DWORD)prev_root == g_real_pid) {
        g_my_vpid = (DWORD)g_shm->vpid;
        g_my_vppid = (DWORD)g_shm->vppid;
    } else {
        g_my_vpid = (DWORD)(InterlockedIncrement64((volatile LONG64 *)&g_shm->vpid_alloc) - 1);
        g_my_vppid = (DWORD)g_shm->vpid;
        for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
            if (g_shm->pid_map[i].real_pid == g_real_ppid && g_shm->pid_map[i].virt_pid) {
                g_my_vppid = g_shm->pid_map[i].virt_pid;
                break;
            }
        }
    }
    for (int i = 0; i < TEAR_SHM_PID_MAP_LEN; i++) {
        LONG prev = InterlockedCompareExchange((volatile LONG *)&g_shm->pid_map[i].real_pid, (LONG)g_real_pid, 0);
        if (prev == 0 || (DWORD)prev == g_real_pid) {
            g_shm->pid_map[i].virt_pid = g_my_vpid;
            break;
        }
    }
}

#define TEAR_MAX_MODULE_PATH_WCHARS 32768u

static void init_dll_path(HMODULE self) {
    if (g_dll_path) {
        HeapFree(GetProcessHeap(), 0, g_dll_path);
        g_dll_path = NULL;
    }

    DWORD cap = 512;
    wchar_t *wide = NULL;
    DWORD win_err = 0;

    for (;;) {
        wchar_t *buf = (wchar_t *)HeapAlloc(GetProcessHeap(), 0, (SIZE_T)cap * sizeof(wchar_t));
        if (!buf) {
            win_err = ERROR_OUTOFMEMORY;
            break;
        }
        SetLastError(0);
        DWORD n = GetModuleFileNameW(self, buf, cap);
        DWORD last_err = GetLastError();
        if (n == 0) {
            win_err = last_err;
            HeapFree(GetProcessHeap(), 0, buf);
            break;
        }
        if (n < cap && last_err != ERROR_INSUFFICIENT_BUFFER) {
            buf[n] = L'\0';
            wide = buf;
            break;
        }
        HeapFree(GetProcessHeap(), 0, buf);
        if (cap >= TEAR_MAX_MODULE_PATH_WCHARS) {
            win_err = ERROR_FILENAME_EXCED_RANGE;
            break;
        }
        cap = (cap > TEAR_MAX_MODULE_PATH_WCHARS / 2) ? TEAR_MAX_MODULE_PATH_WCHARS : (cap * 2);
    }

    if (!wide) {
        if (g_diag_log[0]) {
            char msg[256];
            _snprintf(msg, sizeof msg, "[DLL_PATH_FAIL pid=%lu stage=GetModuleFileNameW err=%lu]\n",
                      g_real_pid, win_err);
            diag_write(msg);
        }
        return;
    }

    UINT acp = GetACP();
    char *ansi = NULL;
    int ansi_bytes = 0;
    DWORD conv_err = 0;
    tear_dll_path_status_t st = tear_convert_dll_path_for_cp(
        acp, wide, FALSE, &ansi, &ansi_bytes, &conv_err);
    HeapFree(GetProcessHeap(), 0, wide);

    if (st == TEAR_DLL_PATH_OK && ansi && ansi[0]) {
        g_dll_path = ansi;
    } else {
        if (ansi) HeapFree(GetProcessHeap(), 0, ansi);
        g_dll_path = NULL;
        if (g_diag_log[0]) {
            char msg[256];
            _snprintf(msg, sizeof msg,
                      "[DLL_PATH_FAIL pid=%lu stage=convert acp=%u st=%d err=%lu]\n",
                      g_real_pid, (unsigned)acp, (int)st, conv_err);
            diag_write(msg);
        }
    }
}

static void init(HMODULE self) {
    g_real_pid = GetCurrentProcessId();
    g_main_real_tid = real_tid();
    env_read_w(L"TEAR_DIAG_LOG", g_diag_log, MAX_PATH);
    g_diag_pid = (int)env_u64(L"TEAR_DIAG_PID", 0);
    if (g_diag_log[0]) {
        AddVectoredExceptionHandler(1, diag_veh);
        char m[256];
        _snprintf(m, sizeof m, "[INIT_START pid=%lu tid=%lu]\n", g_real_pid, g_main_real_tid);
        diag_write(m);
    }

    FILETIME ft; GetSystemTimeAsFileTime(&ft);
    memcpy(&g_real_start_ft, &ft, 8);
    init_dll_path(self);
    int existing_shm_page = map_shm();
    assign_vpid();

    uint64_t seed = env_u64(L"TEAR_SEED", 0);
    if (seed && !existing_shm_page) g_shm->seed = seed;
    g_ncpu = (DWORD)env_u64(L"TEAR_NCPU", 0);
    g_switch_port = (uint16_t)env_u64(L"TEAR_SWITCH_PORT", 0);
    if (g_switch_port) {
        _snwprintf(g_saved_switch_port, sizeof(g_saved_switch_port) / sizeof(g_saved_switch_port[0]), L"%u", (unsigned)g_switch_port);
        g_saved_switch_port[sizeof(g_saved_switch_port) / sizeof(g_saved_switch_port[0]) - 1] = 0;
    }
    int udp_from_switch = 0;
    g_udp_switch_port = (uint16_t)env_u64(L"TEAR_UDP_SWITCH_PORT", 0);
    if (g_udp_switch_port) {
        udp_from_switch = 1;
        _snwprintf(g_saved_udp_switch_port, sizeof(g_saved_udp_switch_port) / sizeof(g_saved_udp_switch_port[0]), L"%u", (unsigned)g_udp_switch_port);
        g_saved_udp_switch_port[sizeof(g_saved_udp_switch_port) / sizeof(g_saved_udp_switch_port[0]) - 1] = 0;
    }
    if (!g_udp_switch_port) g_udp_switch_port = (uint16_t)env_u64(L"TEAR_UDP_PORT", 0);
    if (g_udp_switch_port && !udp_from_switch) {
        _snwprintf(g_saved_udp_port, sizeof(g_saved_udp_port) / sizeof(g_saved_udp_port[0]), L"%u", (unsigned)g_udp_switch_port);
        g_saved_udp_port[sizeof(g_saved_udp_port) / sizeof(g_saved_udp_port[0]) - 1] = 0;
    }
    g_link_port = (uint16_t)env_u64(L"TEAR_LINK_PORT", 0);
    if (g_link_port) {
        _snwprintf(g_saved_link_port, sizeof(g_saved_link_port) / sizeof(g_saved_link_port[0]), L"%u", (unsigned)g_link_port);
        g_saved_link_port[sizeof(g_saved_link_port) / sizeof(g_saved_link_port[0]) - 1] = 0;
    }
    {
        wchar_t ns_buf[64];
        int heap_alloc = 0;
        wchar_t *ns = env_read_w_dyn(L"TEAR_NET_STRICT", ns_buf, 64, NULL, &heap_alloc);
        if (ns) {
            g_net_strict = parse_net_strict_w(ns);
            if (heap_alloc) HeapFree(GetProcessHeap(), 0, ns);
        }
    }
    save_env_w(L"TEAR_ALLOW_LOOPBACK_PORTS", g_saved_allow_ports, sizeof(g_saved_allow_ports) / sizeof(g_saved_allow_ports[0]));
    {
        wchar_t stack_ap[256];
        int heap_alloc = 0;
        wchar_t *ap = env_read_w_dyn(L"TEAR_ALLOW_LOOPBACK_PORTS", stack_ap, 256, NULL, &heap_alloc);
        if (ap) {
            wchar_t *p = ap;
            while (*p && g_nallow_ports < MAX_ALLOW_PORTS) {
                while (*p == L',' || *p == L' ') p++;
                if (!*p) break;
                unsigned long v = wcstoul(p, &p, 10);
                if (v > 0 && v <= 65535) g_allow_ports[g_nallow_ports++] = (uint16_t)v;
                while (*p && *p != L',') p++;
            }
            if (heap_alloc) HeapFree(GetProcessHeap(), 0, ap);
        }
        if (!g_saved_allow_ports[0] && g_nallow_ports > 0) {
            size_t cap = sizeof(g_saved_allow_ports) / sizeof(g_saved_allow_ports[0]);
            size_t pos = 0;
            for (int i = 0; i < g_nallow_ports && pos + 8 < cap; i++) {
                int w = _snwprintf(g_saved_allow_ports + pos, cap - pos, i ? L",%u" : L"%u", (unsigned)g_allow_ports[i]);
                if (w <= 0 || (size_t)w >= cap - pos) break;
                pos += (size_t)w;
            }
            g_saved_allow_ports[pos < cap ? pos : cap - 1] = 0;
        }
    }
    save_env_w(L"TEAR_DATA_DIR", g_saved_data_dir, sizeof(g_saved_data_dir) / sizeof(g_saved_data_dir[0]));
    save_env_w(L"TEAR_SHARED_DIR", g_saved_shared_dir, sizeof(g_saved_shared_dir) / sizeof(g_saved_shared_dir[0]));
    load_env_nt_dir(L"TEAR_DATA_DIR", g_data_dir_nt, &g_data_dir_nt_len,
                    g_data_dir_long_nt, &g_data_dir_long_nt_len, MAX_PATH);
    load_env_nt_dir(L"TEAR_SHARED_DIR", g_shared_dir_nt, &g_shared_dir_nt_len,
                    g_shared_dir_long_nt, &g_shared_dir_long_nt_len, MAX_PATH);
    load_env_nt_dir(L"TEAR_SHM_PATH", g_shm_path_nt, &g_shm_path_nt_len,
                    g_shm_path_long_nt, &g_shm_path_long_nt_len, MAX_PATH);
    g_ossl_shared_stream = (int)env_u64(L"TEAR_OSSL_SHARED_STREAM", 0);
    g_sort_dir = (int)env_u64(L"TEAR_SORT_DIR", 1);
    g_pin_threads = (int)env_u64(L"TEAR_PIN_THREADS", 0);
    /* Auto-enable G_OSSL whenever the target exports RAND_bytes (e.g. node.exe) */
    if (GetProcAddress(GetModuleHandleW(NULL), "RAND_bytes") != NULL) {
        g_group_on[G_OSSL] = 1;
    }
    {
        uint64_t sw_val = env_u64(L"TEAR_SINGLE_WORKER", 0);
        save_env_w(L"TEAR_SINGLE_WORKER", g_saved_single_worker, sizeof(g_saved_single_worker) / sizeof(g_saved_single_worker[0]));
        if (sw_val && !g_saved_single_worker[0]) {
            wcscpy(g_saved_single_worker, L"1");
        }
        if (sw_val && is_bun_process()) {
            g_single_worker = 1;
            g_group_on[G_SW] = 1;
        }
    }
    g_net_passthrough_ext = (int)env_u64(L"TEAR_NET_PASSTHROUGH_EXT", 0);
    if (g_net_passthrough_ext) {
        save_env_w(L"TEAR_NET_PASSTHROUGH_EXT", g_saved_net_passthrough_ext, sizeof(g_saved_net_passthrough_ext) / sizeof(g_saved_net_passthrough_ext[0]));
        if (!g_saved_net_passthrough_ext[0]) {
            wcscpy(g_saved_net_passthrough_ext, L"1");
        }
    }
    save_env_w(L"TEAR_OSSL_MODE", g_saved_ossl_mode, sizeof(g_saved_ossl_mode) / sizeof(g_saved_ossl_mode[0]));
    {
        char ossl_m[32];
        if (env_read_a("TEAR_OSSL_MODE", ossl_m, (DWORD)(sizeof ossl_m)) > 0 &&
            _stricmp(ossl_m, "off") != 0 && strcmp(ossl_m, "0") != 0) {
            g_group_on[G_OSSL] = 1;
        }
    }
    save_env_w(L"TEAR_UNIX_SWITCH", g_saved_unix_switch, sizeof(g_saved_unix_switch) / sizeof(g_saved_unix_switch[0]));
    env_read_a("TEAR_UNIX_SWITCH", g_unix_switch, (DWORD)(sizeof g_unix_switch));
    g_timer_all_threads = (int)env_u64(L"TEAR_TIMER_ALL_THREADS", 0);

    wchar_t tm[32];
    if (!existing_shm_page && env_read_w(L"TEAR_TIMER_MODE", tm, 32)) {
        if (_wcsicmp(tm, L"auto") == 0 || _wcsicmp(tm, L"idle") == 0) { g_timer_mode = TIMER_AUTO; g_group_on[G_TIMER] = 1; g_shm->timer_mode = TEAR_TIMER_AUTO; }
        else if (_wcsicmp(tm, L"manual") == 0 || _wcsicmp(tm, L"external") == 0) { g_timer_mode = TIMER_MANUAL; g_group_on[G_TIMER] = 1; g_shm->timer_mode = TEAR_TIMER_EXTERNAL; }
        else g_shm->timer_mode = TEAR_TIMER_OFF;
    } else if (g_shm->timer_mode == TEAR_TIMER_AUTO) {
        g_timer_mode = TIMER_AUTO; g_group_on[G_TIMER] = 1;
    } else if (g_shm->timer_mode == TEAR_TIMER_EXTERNAL) {
        g_timer_mode = TIMER_MANUAL; g_group_on[G_TIMER] = 1;
    }

    {
        wchar_t tmp_name[64];
        DWORD hn = env_read_w(L"TEAR_HOSTNAME", tmp_name, 64);
        if (hn > 0) memcpy(g_hostname, tmp_name, ((size_t)hn + 1) * sizeof(wchar_t));
        DWORD un = env_read_w(L"TEAR_USERNAME", tmp_name, 64);
        if (un > 0) memcpy(g_username, tmp_name, ((size_t)un + 1) * sizeof(wchar_t));
    }
    save_env_w(L"TEAR_HOOKS_OFF", g_saved_hooks_off, sizeof(g_saved_hooks_off) / sizeof(g_saved_hooks_off[0]));
    save_env_w(L"TEAR_HOOKS_ON", g_saved_hooks_on, sizeof(g_saved_hooks_on) / sizeof(g_saved_hooks_on[0]));
    {
        int need_canon_off = (g_saved_hooks_off[0] == 0);
        int need_canon_on = (g_saved_hooks_on[0] == 0);
        size_t off_pos = 0, on_pos = 0;
        const size_t off_cap = sizeof(g_saved_hooks_off) / sizeof(g_saved_hooks_off[0]);
        const size_t on_cap = sizeof(g_saved_hooks_on) / sizeof(g_saved_hooks_on[0]);
        for (int g = 0; g < G_COUNT; g++) {
            if (env_has(L"TEAR_HOOKS_OFF", g_group_names[g])) {
                g_group_on[g] = 0;
                if (need_canon_off) {
                    int w = _snwprintf(g_saved_hooks_off + off_pos, off_cap - off_pos,
                                       off_pos ? L",%hs" : L"%hs", g_group_names[g]);
                    if (w > 0 && (size_t)w < off_cap - off_pos) off_pos += (size_t)w;
                }
            }
            if (env_has(L"TEAR_HOOKS_ON", g_group_names[g])) {
                g_group_on[g] = 1;
                if (need_canon_on) {
                    int w = _snwprintf(g_saved_hooks_on + on_pos, on_cap - on_pos,
                                       on_pos ? L",%hs" : L"%hs", g_group_names[g]);
                    if (w > 0 && (size_t)w < on_cap - on_pos) on_pos += (size_t)w;
                }
            }
        }
        if (need_canon_off) g_saved_hooks_off[off_pos < off_cap ? off_pos : off_cap - 1] = 0;
        if (need_canon_on) g_saved_hooks_on[on_pos < on_cap ? on_pos : on_cap - 1] = 0;
    }
    if (!g_group_on[G_SW]) g_single_worker = 0;
    if (g_group_on[G_TIMER] && g_timer_mode == TIMER_OFF) g_timer_mode = TIMER_AUTO;
    if (g_group_on[G_HEAP]) init_arena();
    if (g_ncpu && g_group_on[G_SYS]) set_peb_ncpu(g_ncpu);
    rescan();

    if (g_diag_log[0]) {
        char m[256];
        _snprintf(m, sizeof m, "[INIT_DONE pid=%lu vpid=%lu vppid=%lu mode=%d err=%ld]\n",
                  g_real_pid, g_my_vpid, g_my_vppid, g_pid_mode, g_attach_errors);
        diag_write(m);
    }
}

static const char *hook_name(int i) {
    static const char *names[H_COUNT] = {
        "NtQuerySystemTime","RtlGetSystemTimePrecise","RtlQueryPerformanceCounter","RtlQueryPerformanceFrequency",
        "NtQueryPerformanceCounter","NtGetTickCount","GetSystemTimeAsFileTime","GetSystemTimePreciseAsFileTime",
        "GetSystemTime","GetLocalTime","GetTickCount","GetTickCount64","QueryUnbiasedInterruptTime",
        "QueryUnbiasedInterruptTimePrecise","QueryInterruptTime","QueryInterruptTimePrecise",
        "QueryPerformanceCounter","QueryPerformanceFrequency","timeGetTime","clock","GetSystemTimes","GetProcessTimes",
        "BCryptGenRandom","ProcessPrng","SystemFunction036","CryptGenRandom","UuidCreate",
        "GetComputerNameExW","GetComputerNameExA","GetComputerNameW","GetComputerNameA","gethostname",
        "GetHostNameW","GetUserNameW","GetUserNameA","GetUserProfileDirectoryW","GetCurrentProcessId","NtQueryInformationProcess","_getpid",
        "GetCurrentThreadId","GetSystemInfo","GetNativeSystemInfo","GetActiveProcessorCount","GetMaximumProcessorCount",
        "GetProcessAffinityMask","GetLogicalProcessorInformation","GetLogicalProcessorInformationEx",
        "NtQuerySystemInformation","GlobalMemoryStatusEx","K32GetProcessMemoryInfo",
        "NtQueryInformationFile","NtQueryInformationByName","NtQueryAttributesFile","NtQueryFullAttributesFile",
        "NtQueryDirectoryFile","NtQueryDirectoryFileEx","GetTempFileNameW","GetTempFileNameA",
        "NtSetInformationFile","DeleteFileW","MoveFileExW","GetDiskFreeSpaceExW","GetDiskFreeSpaceExA",
        "socket","WSASocketW","closesocket","bind","ioctlsocket","WSAEventSelect",
        "setsockopt","getsockopt","getsockname","getpeername",
        "CreateIoCompletionPort","SetFileCompletionNotificationModes",
        "connect","WSAConnect","ConnectEx","WSAIoctl(ConnectEx)","WSAConnectByNameW","WSAConnectByNameA",
        "sendto","WSASendTo","recvfrom","WSARecvFrom",
        "getaddrinfo","GetAddrInfoW","GetAddrInfoExW","CreateProcessW","CreateProcessA","CreateProcessAsUserW","CreateProcessAsUserA","CreateProcessWithTokenW","CreateProcessWithLogonW","inject_fail","child_skip","CreateThread","NtCreateThreadEx",
        "SetThreadDescription","NtSetInformationThread","RtlWaitOnAddress","RtlWakeAddress","single_worker_parked","pool_gates","unix_bridge_conn","LdrLoadDll",
        "RAND_bytes","RAND_priv_bytes","RAND_bytes_ex","RAND_priv_bytes_ex","net_blocked","net_redirected",
        "NtWriteFile","RegQueryValueExW(perf uptime)","libm",
        "NtDelayExecution","GetQueuedCompletionStatus","GetQueuedCompletionStatusEx",
        "CreateWaitableTimerW","CreateWaitableTimerExW","SetWaitableTimer","SetWaitableTimerEx",
        "NtCreateTimer2","NtSetTimer2","NtCancelTimer2","CancelWaitableTimer","CloseHandle","WaitForSingleObject","WaitForSingleObjectEx","WaitForMultipleObjectsEx",
        "WaitOnAddress","SetThreadpoolTimer","CreateTimerQueueTimer",
        "ucrt_malloc","ucrt_free","ucrt_realloc","ucrt_calloc"
    };
    return names[i];
}
static void summary(void) {
    char buf[8192]; int n = 0;
    n += _snprintf(buf + n, sizeof buf - n, "[tear_det] vpid=%lu vppid=%lu attach_errors=%ld calls:", g_my_vpid, g_my_vppid, g_attach_errors);
    for (int i = 0; i < H_COUNT && n < 8000; i++)
        if (g_calls[i]) n += _snprintf(buf + n, sizeof buf - n, " %s=%lld", hook_name(i), (long long)g_calls[i]);
    n += _snprintf(buf + n, sizeof buf - n, "\n");
    DWORD w; WriteFile(GetStdHandle(STD_ERROR_HANDLE), buf, (DWORD)n, &w, NULL);
}

BOOL WINAPI DllMain(HINSTANCE h, DWORD reason, LPVOID reserved) {
    (void)reserved;
    if (DetourIsHelperProcess()) return TRUE;
    if (reason == DLL_PROCESS_ATTACH) {
        DisableThreadLibraryCalls(h);
        DetourRestoreAfterWith();
        init(h);
    } else if (reason == DLL_PROCESS_DETACH) {
        if (env_is_nonempty_w(L"TEAR_DET_SUMMARY")) summary();
    }
    return TRUE;
}

/* Exported SQLite3 determinism extension (sqlite3_tearsqlite_init) */
static tear_shm_t *tear_sql_get_shm(void) { return (tear_shm_t *)g_shm; }
static int tear_sql_is_main_thread(void) { return (g_main_real_tid == 0 || real_tid() == g_main_real_tid) ? 1 : 0; }
#include "../sqlite3_ext_min.h"

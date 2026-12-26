//! Permanent regression tests for Linux misc syscall virtualization in
//! libtear_det: session/process-group ids, sched_getattr, and pidfd_open.
//! Later sections cover clock/getrandom EINVAL validation and bad-pointer
//! EFAULT handling on the seccomp path. All probes are C programs run under
//! a fresh TEAR_SHM via DetEnv (the same LD_PRELOAD path `tear det exec`
//! uses), compiled at test time like the other Ring-1 C probes.

#![cfg(target_os = "linux")]

use std::path::{Path, PathBuf};
use std::process::Command;
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS};

const PROBE_C: &str = r#"
#define _GNU_SOURCE
#include <stdio.h>
#include <string.h>
#include <errno.h>
#include <time.h>
#include <pthread.h>
#include <unistd.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/auxv.h>
#include <sys/random.h>
#include <sys/wait.h>
#include <sys/timerfd.h>
#include <signal.h>
#include <setjmp.h>
#include <elf.h>
#include <linux/sched/types.h>

__attribute__((weak)) int sched_getattr(pid_t pid, struct sched_attr *attr, unsigned int size, unsigned int flags);
__attribute__((weak)) int pidfd_open(pid_t pid, unsigned int flags);

static int mode_ids(void) {
    pid_t vp = getpid();
    pid_t vpp = getppid();
    printf("getpid=%d getppid=%d\n", (int)vp, (int)vpp);
    errno=0; pid_t a=getsid(0); int e=errno; printf("getsid_libc0=%d errno=%d\n",(int)a,e);
    errno=0; a=getpgid(0); e=errno; printf("getpgid_libc0=%d errno=%d\n",(int)a,e);
    errno=0; a=getsid(vp); e=errno; printf("getsid_libcv=%d errno=%d\n",(int)a,e);
    errno=0; a=getpgid(vp); e=errno; printf("getpgid_libcv=%d errno=%d\n",(int)a,e);
    errno=0; long r=syscall(SYS_getsid,0); e=errno; printf("getsid_sys0=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getpgid,0); e=errno; printf("getpgid_sys0=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getsid,vp); e=errno; printf("getsid_sysv=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getpgid,vp); e=errno; printf("getpgid_sysv=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getsid,vpp); e=errno; printf("getsid_syspp=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getpgid,vpp); e=errno; printf("getpgid_syspp=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_getsid,999999); e=errno; printf("getsid_sysbad=%ld errno=%d\n",r,e);
    struct sched_attr sa; memset(&sa,0xAA,sizeof(sa));
    errno=0; r=syscall(SYS_sched_getattr,vp,&sa,sizeof(sa),0); e=errno;
    printf("sched_sysv r=%ld errno=%d size=%u policy=%u run=%llu utilmax=%u\n",r,e,sa.size,sa.sched_policy,(unsigned long long)sa.sched_runtime,sa.sched_util_max);
    memset(&sa,0xAA,sizeof(sa));
    errno=0; r=syscall(SYS_sched_getattr,0,&sa,sizeof(sa),0); e=errno;
    printf("sched_sys0 r=%ld errno=%d size=%u policy=%u run=%llu\n",r,e,sa.size,sa.sched_policy,(unsigned long long)sa.sched_runtime);
    if (sched_getattr) {
        memset(&sa,0xAA,sizeof(sa)); errno=0; int sr=sched_getattr(vp,&sa,sizeof(sa),0); e=errno;
        printf("sched_libcv r=%d errno=%d size=%u policy=%u run=%llu\n",sr,e,sa.size,sa.sched_policy,(unsigned long long)sa.sched_runtime);
    } else printf("sched_libcv missing\n");
    static unsigned char sched_big[16384];
    // Oversized means above the kernel page size: 4 KiB on x86_64, but 16
    // or 64 KiB on arm64 kernels, where 4097 and 8192 are valid sizes.
    // Derive the oversized inputs from AT_PAGESZ exactly as the shim does
    // instead of hardcoding 4097/8192. On a 4 KiB page host page+1 is
    // 4097 and 2*page is 8192, as before. The buffer is never written for
    // these cases: size validation, and pid lookup for the unknown-pid
    // valid-size case, reject before any copy.
    unsigned long page_sz = getauxval(AT_PAGESZ);
    if (page_sz == 0) page_sz = 4096;
    printf("sched_pagesz=%lu\n", page_sz);
    errno=0; r=syscall(SYS_sched_getattr,0,sched_big,2*page_sz,0); e=errno; printf("sched_sys2page r=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_sched_getattr,0,sched_big,page_sz+1,0); e=errno; printf("sched_syspageplus1 r=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_sched_getattr,999999,sched_big,page_sz+1,0); e=errno; printf("sched_sysbadpageplus1 r=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_sched_getattr,999999,sched_big,sizeof(sa),0); e=errno; printf("sched_sysbadvalid r=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_sched_getattr,vp,(void *)1,sizeof(sa),0); e=errno; printf("sched_sysbadptr r=%ld errno=%d survived\n",r,e);
    if (sched_getattr) {
        errno=0; int sr=sched_getattr(vp,(struct sched_attr *)1,sizeof(sa),0); e=errno;
        printf("sched_libcbadptr r=%d errno=%d survived\n",sr,e);
    } else printf("sched_libcbadptr missing\n");
    errno=0; r=syscall(SYS_pidfd_open,vp,0); e=errno;
    printf("pidfd_sysv ok=%d errno=%d\n", r>=0?1:0, e); if (r>=0) close((int)r);
    errno=0; r=syscall(SYS_pidfd_open,0,0); e=errno;
    printf("pidfd_sys0 r=%ld errno=%d\n",r,e);
    errno=0; r=syscall(SYS_pidfd_open,1,0); e=errno;
    printf("pidfd_sys1 r=%ld errno=%d\n",r,e); if (r>=0) close((int)r);
    if (pidfd_open) {
        errno=0; int fd1=pidfd_open(1,0); e=errno; printf("pidfd_libc1 r=%d errno=%d\n",fd1,e); if(fd1>=0) close(fd1);
    } else printf("pidfd_libc1 missing\n");
    if (pidfd_open) {
        errno=0; int fd=pidfd_open(vp,0); e=errno; printf("pidfd_libcv ok=%d errno=%d\n",fd>=0?1:0,e); if(fd>=0) close(fd);
    } else printf("pidfd_libcv missing\n");
    return 0;
}

static void hex8(const unsigned char *b) { for (int i = 0; i < 8; i++) printf("%02x", b[i]); }

static int mode_rand(int bad) {
    unsigned char b1[8] = {0}, bb[16] = {0}, b2[8] = {0};
    errno = 0; ssize_t r = getrandom(b1, 8, 0); int e = errno;
    printf("draw1 r=%zd errno=%d hex=", r, e); hex8(b1); printf("\n");
    if (bad) {
        errno = 0; r = getrandom(bb, 16, 0x9999); e = errno;
        printf("badflags_libc r=%zd errno=%d\n", r, e);
        errno = 0; long sr = syscall(SYS_getrandom, bb, 16, 0x9999); e = errno;
        printf("badflags_sys r=%ld errno=%d\n", sr, e);
        errno = 0; sr = syscall(SYS_getrandom, bb, 0, 0x9999); e = errno;
        printf("badflags_sys_len0 r=%ld errno=%d\n", sr, e);
        errno = 0; r = getrandom(bb, 0, 0x9999); e = errno;
        printf("badflags_libc_len0 r=%zd errno=%d\n", r, e);
        errno = 0; r = getrandom(bb, 16, 0x6); e = errno;
        printf("combo_libc r=%zd errno=%d\n", r, e);
        errno = 0; sr = syscall(SYS_getrandom, bb, 16, 0x6); e = errno;
        printf("combo_sys r=%ld errno=%d\n", sr, e);
        errno = 0; sr = syscall(SYS_getrandom, bb, 0, 0x6); e = errno;
        printf("combo_sys_len0 r=%ld errno=%d\n", sr, e);
        errno = 0; r = getrandom(bb, 0, 0x6); e = errno;
        printf("combo_libc_len0 r=%zd errno=%d\n", r, e);
    }
    errno = 0; r = getrandom(b2, 8, 0); e = errno;
    printf("draw2 r=%zd errno=%d hex=", r, e); hex8(b2); printf("\n");
    return 0;
}

static int mode_clocks(void) {
    struct timespec tp; long r; int e;
    errno = 0; r = clock_gettime(999, &tp); e = errno; printf("libc_gettime999 r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_getres(999, &tp); e = errno; printf("libc_getres999 r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_getres(999, NULL); e = errno; printf("libc_getres999null r=%ld errno=%d\n", r, e);
    errno = 0; r = syscall(SYS_clock_gettime, 999, &tp); e = errno; printf("sys_gettime999 r=%ld errno=%d\n", r, e);
    errno = 0; r = syscall(SYS_clock_getres, 999, &tp); e = errno; printf("sys_getres999 r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_gettime(CLOCK_MONOTONIC, &tp); e = errno; printf("libc_gettime_mono r=%ld errno=%d sec=%ld\n", r, e, (long)tp.tv_sec);
    clockid_t dyn = 0, dynp = 0;
    errno = 0; int pr = pthread_getcpuclockid(pthread_self(), &dyn); e = errno;
    printf("pthread_getcpuclockid r=%d errno=%d neg=%d\n", pr, e, (long)dyn < 0 ? 1 : 0);
    errno = 0; r = clock_gettime(dyn, &tp); e = errno; printf("libc_gettime_dyn r=%ld errno=%d\n", r, e);
    errno = 0; r = syscall(SYS_clock_gettime, (long)dyn, &tp); e = errno; printf("sys_gettime_dyn r=%ld errno=%d\n", r, e);
    errno = 0; pr = clock_getcpuclockid(0, &dynp); e = errno;
    printf("clock_getcpuclockid0 r=%d errno=%d neg=%d\n", pr, e, (long)dynp < 0 ? 1 : 0);
    errno = 0; r = clock_gettime(dynp, &tp); e = errno; printf("libc_gettime_dynp r=%ld errno=%d\n", r, e);
    errno = 0; r = syscall(SYS_clock_getres, (long)dyn, &tp); e = errno; printf("sys_getres_dyn r=%ld errno=%d\n", r, e);
    // CPUCLOCK_PROF dynamic ids: process form -(1<<3)-0 = -8 (magnitude
    // residue 0) and current-thread form -(0<<3)-4 = -4 (residue 4), plus
    // a task-part form built the same way from this process id. All three
    // succeed natively for both clock_gettime and clock_getres.
    clockid_t prof_proc = (clockid_t)-8;
    clockid_t prof_thread = (clockid_t)-4;
    clockid_t prof_tid = (clockid_t)(-(((int)getpid() << 3) + 4));
    clockid_t prof_pid = (clockid_t)(-(((int)getpid() << 3)));
    errno = 0; r = clock_gettime(prof_proc, &tp); e = errno; printf("libc_gettime_profproc r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_getres(prof_proc, &tp); e = errno; printf("libc_getres_profproc r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_gettime(prof_thread, &tp); e = errno; printf("libc_gettime_profthread r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_getres(prof_thread, &tp); e = errno; printf("libc_getres_profthread r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_gettime(prof_tid, &tp); e = errno; printf("libc_gettime_proftid r=%ld errno=%d\n", r, e);
    errno = 0; r = syscall(SYS_clock_gettime, (long)prof_proc, &tp); e = errno; printf("sys_gettime_profproc r=%ld errno=%d\n", r, e);
    errno = 0; r = syscall(SYS_clock_getres, (long)prof_thread, &tp); e = errno; printf("sys_getres_profthread r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_gettime(prof_pid, &tp); e = errno; printf("libc_gettime_profpid r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_gettime((clockid_t)-1, &tp); e = errno; printf("libc_gettime_neg1 r=%ld errno=%d\n", r, e);
    errno = 0; r = clock_gettime((clockid_t)-5, &tp); e = errno; printf("libc_gettime_neg5 r=%ld errno=%d\n", r, e);
    return 0;
}

typedef int (*vdso_clock_fn)(clockid_t, struct timespec *);
typedef ssize_t (*vdso_rand_fn)(void *, size_t, unsigned int, void *, size_t);
static void *find_vdso(const char *name) {
    uintptr_t vdso = getauxval(AT_SYSINFO_EHDR);
    if (!vdso) return NULL;
    const Elf64_Ehdr *eh = (const Elf64_Ehdr *)vdso;
    if (memcmp(eh->e_ident, ELFMAG, SELFMAG)) return NULL;
    const Elf64_Phdr *ph = (const Elf64_Phdr *)(vdso + eh->e_phoff);
    uintptr_t load_bias = vdso; const Elf64_Dyn *dyn = NULL;
    for (int i = 0; i < eh->e_phnum; i++) {
        if (ph[i].p_type == PT_LOAD) load_bias = vdso - ph[i].p_vaddr;
        else if (ph[i].p_type == PT_DYNAMIC) dyn = (const Elf64_Dyn *)(load_bias + ph[i].p_vaddr);
    }
    if (!dyn) return NULL;
    const Elf64_Sym *syms = NULL; const char *strs = NULL; const uint32_t *hash = NULL;
    for (const Elf64_Dyn *d = dyn; d->d_tag; d++) {
        uintptr_t p = d->d_un.d_ptr; if (p < vdso) p += load_bias;
        if (d->d_tag == DT_SYMTAB) syms = (const Elf64_Sym *)p;
        else if (d->d_tag == DT_STRTAB) strs = (const char *)p;
        else if (d->d_tag == DT_HASH) hash = (const uint32_t *)p;
    }
    if (!syms || !strs) return NULL;
    size_t n = hash ? hash[1] : ((uintptr_t)strs - (uintptr_t)syms) / sizeof(Elf64_Sym);
    for (size_t j = 0; j < n; j++) {
        if (!strcmp(strs + syms[j].st_name, name)) return (void *)(load_bias + syms[j].st_value);
    }
    return NULL;
}

// Resolve a vdso entry by suffix across the spellings hosts actually use,
// in arch-preferred order: x86_64 exports __vdso_*, aarch64 exports
// __kernel_*, and the shim patcher in libtear_det.c accepts those plus the
// bare name. Older kernels may lack some entries entirely (__vdso_getrandom
// arrived after the clock entries), so callers must treat NULL as absent.
static void *find_vdso_suffix(const char *suffix) {
#if defined(__aarch64__)
    const char *prefixes[] = { "__kernel_", "__vdso_", "" };
#else
    const char *prefixes[] = { "__vdso_", "__kernel_", "" };
#endif
    char name[64];
    for (size_t i = 0; i < sizeof(prefixes) / sizeof(prefixes[0]); i++) {
        snprintf(name, sizeof(name), "%s%s", prefixes[i], suffix);
        void *p = find_vdso(name);
        if (p) return p;
    }
    return NULL;
}

static int mode_vdso(void) {
    struct timespec tp; long r; int e;
    vdso_clock_fn cg = (vdso_clock_fn)find_vdso_suffix("clock_gettime");
    vdso_clock_fn cr = (vdso_clock_fn)find_vdso_suffix("clock_getres");
    vdso_rand_fn gr = (vdso_rand_fn)find_vdso_suffix("getrandom");
    printf("vdso_found cg=%d cr=%d gr=%d\n", cg ? 1 : 0, cr ? 1 : 0, gr ? 1 : 0);
    if (cg) { errno = 0; r = cg(999, &tp); e = errno; printf("vdso_gettime999 r=%ld errno=%d\n", r, e); }
    if (cr) { errno = 0; r = cr(999, &tp); e = errno; printf("vdso_getres999 r=%ld errno=%d\n", r, e); }
    if (cr) { errno = 0; r = cr(999, NULL); e = errno; printf("vdso_getres999null r=%ld errno=%d\n", r, e); }
    if (cg) { errno = 0; r = cg(CLOCK_MONOTONIC, &tp); e = errno; printf("vdso_gettime_mono r=%ld errno=%d\n", r, e); }
    if (gr) { unsigned char buf[16]; errno = 0; r = gr(buf, 16, 0x9999, NULL, 0); e = errno; printf("vdso_getrandom_badflags r=%ld errno=%d\n", r, e); }
    if (gr) { unsigned char buf[16]; errno = 0; r = gr(buf, 16, 0x6, NULL, 0); e = errno; printf("vdso_getrandom_combo r=%ld errno=%d\n", r, e); }
    clockid_t dyn = 0; pthread_getcpuclockid(pthread_self(), &dyn);
    if (cg) { errno = 0; r = cg(dyn, &tp); e = errno; printf("vdso_gettime_dyn r=%ld errno=%d\n", r, e); }
    return 0;
}

static void query_all_child(const char *label, pid_t h) {
    long r; int e;
    errno=0; r=syscall(SYS_getsid,h); e=errno; printf("%s getsid_sys h=%d r=%ld errno=%d\n",label,(int)h,r,e);
    errno=0; r=syscall(SYS_getpgid,h); e=errno; printf("%s getpgid_sys h=%d r=%ld errno=%d\n",label,(int)h,r,e);
    errno=0; pid_t lr=getpgid(h); e=errno; printf("%s getpgid_libc h=%d r=%d errno=%d\n",label,(int)h,(int)lr,e);
    struct sched_attr sa; memset(&sa,0,sizeof(sa));
    errno=0; r=syscall(SYS_sched_getattr,h,&sa,sizeof(sa),0); e=errno; printf("%s sched_sys h=%d r=%ld errno=%d\n",label,(int)h,r,e);
    if (sched_getattr) { memset(&sa,0,sizeof(sa)); errno=0; int sr=sched_getattr(h,&sa,sizeof(sa),0); e=errno; printf("%s sched_libc h=%d r=%d errno=%d\n",label,(int)h,sr,e); }
    errno=0; r=syscall(SYS_pidfd_open,h,0); e=errno; printf("%s pidfd_sys h=%d ok=%d errno=%d\n",label,(int)h,r>=0?1:0,e); if (r>=0) close((int)r);
    if (pidfd_open) { errno=0; int fd=pidfd_open(h,0); e=errno; printf("%s pidfd_libc h=%d ok=%d errno=%d\n",label,(int)h,fd>=0?1:0,e); if(fd>=0) close(fd); }
}

static int mode_child(void) {
    int pfd[2];
    if (pipe(pfd) != 0) { printf("child pipe_failed\n"); return 2; }
    // fork() returns the virtual pid to the parent, so this is the same
    // virtual handle the child reports as getpid(), not a real host pid.
    pid_t fork_return = fork();
    if (fork_return == 0) {
        pid_t vp = getpid();
        close(pfd[0]);
        (void)!write(pfd[1], &vp, sizeof(vp));
        close(pfd[1]);
        for (;;) pause();
    }
    if (fork_return < 0) { printf("child fork_failed errno=%d\n", errno); return 2; }
    close(pfd[1]);
    pid_t vp = 0; size_t got = 0;
    while (got < sizeof(vp)) { ssize_t n = read(pfd[0], (char *)&vp + got, sizeof(vp) - got); if (n <= 0) break; got += (size_t)n; }
    close(pfd[0]);
    printf("child_virtual=%d child_fork_return=%d\n", (int)vp, (int)fork_return);
    fflush(stdout);
    query_all_child("alive_virtual", vp);
    query_all_child("alive_fork_return", fork_return);
    long kr = syscall(SYS_kill, fork_return, SIGKILL);
    int st = 0; pid_t w = waitpid(fork_return, &st, 0);
    printf("child_kill r=%ld waitpid=%d reaped=%d\n", kr, (int)w, (int)fork_return);
    fflush(stdout);
    query_all_child("reaped_virtual", vp);
    query_all_child("reaped_fork_return", fork_return);
    return 0;
}

static int mode_bad_timerfd(void) {
    int fd = timerfd_create(CLOCK_MONOTONIC, 0);
    printf("timerfd_create fd=%d errno=%d\n", fd, errno); fflush(stdout);
    if (fd < 0) return 2;
    struct itimerspec its; memset(&its, 0, sizeof(its));
    its.it_value.tv_sec = 1; its.it_interval.tv_sec = 1;
    errno = 0; long r = syscall(SYS_timerfd_settime, fd, 0, &its, NULL);
    printf("timerfd_settime_valid r=%ld errno=%d\n", r, errno); fflush(stdout);
    struct itimerspec out; memset(&out, 0, sizeof(out));
    errno = 0; r = syscall(SYS_timerfd_gettime, fd, (void *)1);
    printf("timerfd_gettime_bad r=%ld errno=%d survived\n", r, errno); fflush(stdout);
    errno = 0; r = syscall(SYS_timerfd_gettime, fd, &out);
    printf("timerfd_gettime_valid r=%ld errno=%d survived\n", r, errno); fflush(stdout);
    errno = 0; r = syscall(SYS_timerfd_settime, fd, 0, (const void *)1, NULL);
    printf("timerfd_settime_badnew r=%ld errno=%d survived\n", r, errno); fflush(stdout);
    errno = 0; r = syscall(SYS_timerfd_settime, fd, 0, &its, (void *)1);
    printf("timerfd_settime_badold r=%ld errno=%d survived\n", r, errno); fflush(stdout);
    memset(&out, 0, sizeof(out));
    errno = 0; r = syscall(SYS_timerfd_gettime, fd, &out);
    printf("timerfd_gettime_valid2 r=%ld errno=%d survived\n", r, errno); fflush(stdout);
    return 0;
}

static sigjmp_buf app_segv_jb;
static void app_segv_handler(int sig) { (void)sig; siglongjmp(app_segv_jb, 1); }
static volatile unsigned char *app_fault_ptr;
static void fault_outside_guards(void) {
    volatile unsigned char *p = app_fault_ptr;
    *p = 1;
}
static int mode_segv_app(void) {
    struct sigaction sa; memset(&sa, 0, sizeof(sa));
    sa.sa_handler = app_segv_handler;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGSEGV, &sa, NULL) != 0) { printf("segv_app install_failed errno=%d\n", errno); return 2; }
    if (sigsetjmp(app_segv_jb, 1) == 0) {
        fault_outside_guards();
        printf("segv_app no_fault\n");
        return 3;
    }
    printf("segv_app recovered=1\n"); fflush(stdout);
    struct timespec tp;
    errno = 0; long r = clock_gettime(CLOCK_MONOTONIC, &tp);
    printf("segv_app clock_after r=%ld errno=%d survived\n", r, errno); fflush(stdout);
    if (sigsetjmp(app_segv_jb, 1) == 0) {
        fault_outside_guards();
        printf("segv_app no_fault2\n");
        return 4;
    }
    printf("segv_app recovered=2 survived\n"); fflush(stdout);
    return 0;
}

static volatile sig_atomic_t explicit_segv_count;
static volatile int explicit_segv_code;
static void explicit_segv_handler(int sig, siginfo_t *info, void *uctx) {
    (void)sig; (void)uctx;
    explicit_segv_count++;
    if (info) explicit_segv_code = info->si_code;
    // Return normally: sigreturn resumes the interrupted context, exactly
    // as a natively delivered handler would. No sigsetjmp recovery here.
}
static int mode_segv_explicit(void) {
    struct sigaction sa; memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = explicit_segv_handler;
    sa.sa_flags = SA_SIGINFO;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGSEGV, &sa, NULL) != 0) { printf("segv_explicit install_failed errno=%d\n", errno); return 2; }
    explicit_segv_count = 0;
    explicit_segv_code = 999;
    errno = 0; long r = syscall(SYS_kill, getpid(), SIGSEGV); int e = errno;
    printf("segv_explicit kill r=%ld errno=%d count=%d code=%d\n", r, e, (int)explicit_segv_count, explicit_segv_code);
    fflush(stdout);
    struct timespec tp; errno = 0; long cr = clock_gettime(CLOCK_MONOTONIC, &tp);
    printf("segv_explicit clock_after r=%ld errno=%d survived\n", cr, errno); fflush(stdout);
    return 0;
}

static sigjmp_buf longjmp_segv_jb;
static volatile sig_atomic_t longjmp_segv_count;
static volatile unsigned char *longjmp_fault_ptr;
static void fault_longjmp_outside(void) {
    volatile unsigned char *p = longjmp_fault_ptr;
    *p = 1;
}
static void longjmp_segv_info_handler(int sig, siginfo_t *info, void *uctx) {
    (void)sig; (void)info; (void)uctx;
    longjmp_segv_count++;
    siglongjmp(longjmp_segv_jb, 1);
}
static void longjmp_segv_plain_handler(int sig) {
    (void)sig;
    longjmp_segv_count++;
    siglongjmp(longjmp_segv_jb, 1);
}
static int mode_segv_longjmp_after_kill(int use_info) {
    const char *label = use_info ? "info" : "plain";
    struct sigaction sa; memset(&sa, 0, sizeof(sa));
    if (use_info) {
        sa.sa_sigaction = longjmp_segv_info_handler;
        sa.sa_flags = SA_SIGINFO;
    } else {
        sa.sa_handler = longjmp_segv_plain_handler;
    }
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGSEGV, &sa, NULL) != 0) { printf("segv_longjmp_%s install_failed errno=%d\n", label, errno); return 2; }
    longjmp_segv_count = 0;
    if (sigsetjmp(longjmp_segv_jb, 1) == 0) {
        errno = 0;
        long r = syscall(SYS_kill, getpid(), SIGSEGV);
        printf("segv_longjmp_%s kill_returned r=%ld errno=%d count=%d no_longjmp\n", label, r, errno, (int)longjmp_segv_count);
        return 3;
    }
    printf("segv_longjmp_%s kill_delivered count=%d\n", label, (int)longjmp_segv_count); fflush(stdout);
    if (sigsetjmp(longjmp_segv_jb, 1) == 0) {
        fault_longjmp_outside();
        printf("segv_longjmp_%s no_fault2\n", label);
        return 4;
    }
    printf("segv_longjmp_%s fault2 chained count=%d\n", label, (int)longjmp_segv_count); fflush(stdout);
    struct timespec tp;
    errno = 0; long cr = clock_gettime(CLOCK_MONOTONIC, &tp);
    printf("segv_longjmp_%s clock_after r=%ld errno=%d alive\n", label, cr, errno); fflush(stdout);
    return 0;
}

static int mode_segv_rdtsc(void) {
#if defined(__x86_64__)
    unsigned int lo = 0, hi = 0, aux = 0;
    __asm__ volatile("rdtsc" : "=a"(lo), "=d"(hi));
    unsigned long long ticks = ((unsigned long long)hi << 32) | (unsigned long long)lo;
    unsigned int lo2 = 0, hi2 = 0;
    __asm__ volatile("rdtscp" : "=a"(lo2), "=d"(hi2), "=c"(aux));
    unsigned long long ticks2 = ((unsigned long long)hi2 << 32) | (unsigned long long)lo2;
    printf("rdtsc_ticks=%llu rdtscp_ticks=%llu aux=%u\n", ticks, ticks2, aux);
#else
    printf("rdtsc_ticks unsupported\n");
#endif
    return 0;
}

int main(int argc, char **argv) {
    const char *m = argc > 1 ? argv[1] : "";
    if (!strcmp(m, "ids")) return mode_ids();
    if (!strcmp(m, "clocks")) return mode_clocks();
    if (!strcmp(m, "vdso")) return mode_vdso();
    if (!strcmp(m, "child")) return mode_child();
    if (!strcmp(m, "bad_timerfd")) return mode_bad_timerfd();
    if (!strcmp(m, "segv_app")) return mode_segv_app();
    if (!strcmp(m, "segv_explicit")) return mode_segv_explicit();
    if (!strcmp(m, "segv_longjmp_info")) return mode_segv_longjmp_after_kill(1);
    if (!strcmp(m, "segv_longjmp_plain")) return mode_segv_longjmp_after_kill(0);
    if (!strcmp(m, "segv_rdtsc")) return mode_segv_rdtsc();
    if (!strcmp(m, "rand_bad")) return mode_rand(1);
    if (!strcmp(m, "rand_clean")) return mode_rand(0);
    if (!strcmp(m, "bad_sys_random")) { errno = 0; long r = syscall(SYS_getrandom, (void *)1, 16, 0); printf("bad_sys_random r=%ld errno=%d survived\n", r, errno); return 0; }
    if (!strcmp(m, "bad_sys_clock")) { errno = 0; long r = syscall(SYS_clock_gettime, CLOCK_MONOTONIC, (void *)1); printf("bad_sys_clock r=%ld errno=%d survived\n", r, errno); return 0; }
    if (!strcmp(m, "bad_sys_getres")) { errno = 0; long r = syscall(SYS_clock_getres, CLOCK_MONOTONIC, (void *)1); printf("bad_sys_getres r=%ld errno=%d survived\n", r, errno); return 0; }
    if (!strcmp(m, "bad_libc_random")) { errno = 0; ssize_t r = getrandom((void *)1, 16, 0); printf("bad_libc_random r=%zd errno=%d survived\n", r, errno); return 0; }
    if (!strcmp(m, "bad_libc_clock")) { errno = 0; int r = clock_gettime(CLOCK_MONOTONIC, (void *)1); printf("bad_libc_clock r=%d errno=%d survived\n", r, errno); return 0; }
    if (!strcmp(m, "bad_libc_getres")) { errno = 0; int r = clock_getres(CLOCK_MONOTONIC, (void *)1); printf("bad_libc_getres r=%d errno=%d survived\n", r, errno); return 0; }
    if (!strcmp(m, "bad_vdso_random")) { vdso_rand_fn gr = (vdso_rand_fn)find_vdso_suffix("getrandom"); if (!gr) { printf("bad_vdso_random missing\n"); return 0; } errno = 0; ssize_t r = gr((void *)1, 16, 0, NULL, 0); printf("bad_vdso_random r=%zd errno=%d survived\n", r, errno); return 0; }
    if (!strcmp(m, "bad_vdso_getres")) { vdso_clock_fn cr = (vdso_clock_fn)find_vdso_suffix("clock_getres"); if (!cr) { printf("bad_vdso_getres missing\n"); return 0; } errno = 0; int r = cr(CLOCK_MONOTONIC, (void *)1); printf("bad_vdso_getres r=%d errno=%d survived\n", r, errno); return 0; }
    printf("unknown mode\n");
    return 2;
}
"#;

fn compile_probe(dir: &Path) -> PathBuf {
    let c_path = dir.join("det_misc_probe.c");
    let bin_path = dir.join("det_misc_probe");
    std::fs::write(&c_path, PROBE_C).expect("write probe source");
    let st = Command::new("cc")
        .arg("-O1")
        .arg("-o")
        .arg(&bin_path)
        .arg(&c_path)
        .arg("-lpthread")
        .status()
        .expect("invoke cc");
    assert!(st.success(), "cc failed for det_misc_probe");
    bin_path
}

fn run_det(bin: &Path, mode: &str) -> String {
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Rust, 12345);
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let out = det_env
        .build_command(bin, &[mode.to_owned()])
        .output()
        .expect("run det probe");
    assert!(
        out.status.success(),
        "det probe {mode} failed: status={:?} stdout={} stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn run_det_external_timeout(bin: &Path, mode: &str, timeout: std::time::Duration) -> String {
    use std::io::Read;
    let shm = TearShm::create_temp(
        12345,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::External,
    )
    .expect("create shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 12345);
    cfg.timer_mode = TimerMode::External;
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let mut child = det_env
        .build_command(bin, &[mode.to_owned()])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .expect("spawn det probe");
    let deadline = std::time::Instant::now() + timeout;
    let status = loop {
        if let Some(st) = child.try_wait().expect("try_wait det probe") {
            break st;
        }
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!(
                "det probe {mode} timed out after {timeout:?} (planted bug: a spinlock was left held after an EFAULT return and the next timerfd op spins forever)"
            );
        }
        std::thread::sleep(std::time::Duration::from_millis(10));
    };
    let mut stdout = String::new();
    let mut stderr = String::new();
    if let Some(mut so) = child.stdout.take() {
        let _ = so.read_to_string(&mut stdout);
    }
    if let Some(mut se) = child.stderr.take() {
        let _ = se.read_to_string(&mut stderr);
    }
    assert!(
        status.success(),
        "det probe {mode} failed: status={status:?} stdout={stdout} stderr={stderr}"
    );
    stdout
}

#[test]
fn det_ids_virtual_session_pgid_sched_getattr_and_pidfd() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "ids");
    let second = run_det(&bin, "ids");
    assert_eq!(
        first, second,
        "ids probe must be identical across two fresh-SHM runs with the same seed/vpid (planted-bug check: host session/pgid leaked before the fix)"
    );
    for needle in [
        "getpid=4242 getppid=4241",
        "getsid_libc0=4242 errno=0",
        "getpgid_libc0=4242 errno=0",
        "getsid_libcv=4242 errno=0",
        "getpgid_libcv=4242 errno=0",
        "getsid_sys0=4242 errno=0",
        "getpgid_sys0=4242 errno=0",
        "getsid_sysv=4242 errno=0",
        "getpgid_sysv=4242 errno=0",
        "getsid_syspp=4242 errno=0",
        "getpgid_syspp=4242 errno=0",
        "getsid_sysbad=-1 errno=3",
        "sched_sysv r=0 errno=0 size=56 policy=0 run=0 utilmax=0",
        "sched_sys0 r=0 errno=0 size=56 policy=0 run=0",
        "sched_libcv r=0 errno=0 size=56 policy=0 run=0",
        "sched_sys2page r=-1 errno=22",
        "sched_syspageplus1 r=-1 errno=22",
        "sched_sysbadpageplus1 r=-1 errno=22",
        "sched_sysbadvalid r=-1 errno=3",
        "sched_sysbadptr r=-1 errno=14 survived",
        "sched_libcbadptr r=-1 errno=14 survived",
        "pidfd_sysv ok=1 errno=0",
        "pidfd_sys0 r=-1 errno=22",
        "pidfd_sys1 r=-1 errno=3",
        "pidfd_libc1 r=-1 errno=3",
        "pidfd_libcv ok=1 errno=0",
    ] {
        assert!(
            first.contains(needle),
            "ids probe missing {needle:?}; full output:\n{first}"
        );
    }
    // The oversized sched sizes above are derived from the host page size
    // (AT_PAGESZ in the probe): on this host that is 4096, so page+1 and
    // 2*page are the old 4097 and 8192 cases. Assert the reported page
    // size is a sane power of two so a hardcoded-size regression on a
    // 16/64 KiB page kernel would be visible here instead of passing by
    // accident on 4 KiB page hosts only.
    let pagesz: u64 = first
        .lines()
        .find_map(|l| l.strip_prefix("sched_pagesz="))
        .expect("sched_pagesz line")
        .trim()
        .parse()
        .expect("parse sched_pagesz");
    assert!(
        pagesz >= 4096 && pagesz.is_power_of_two(),
        "sched_pagesz must be a power-of-two page size >= 4096, got {pagesz}; full output:\n{first}"
    );
}

#[test]
fn det_clock_ids_and_getrandom_flags_return_einval() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());

    let clocks = run_det(&bin, "clocks");
    for needle in [
        "libc_gettime999 r=-1 errno=22",
        "libc_getres999 r=-1 errno=22",
        "libc_getres999null r=-1 errno=22",
        "sys_gettime999 r=-1 errno=22",
        "sys_getres999 r=-1 errno=22",
        "libc_gettime_mono r=0 errno=0 sec=1",
        "pthread_getcpuclockid r=0 errno=0 neg=1",
        "libc_gettime_dyn r=0 errno=0",
        "sys_gettime_dyn r=0 errno=0",
        "clock_getcpuclockid0 r=0 errno=0 neg=1",
        "libc_gettime_dynp r=0 errno=0",
        "sys_getres_dyn r=0 errno=0",
        "libc_gettime_profproc r=0 errno=0",
        "libc_getres_profproc r=0 errno=0",
        "libc_gettime_profthread r=0 errno=0",
        "libc_getres_profthread r=0 errno=0",
        "libc_gettime_proftid r=0 errno=0",
        "sys_gettime_profproc r=0 errno=0",
        "sys_getres_profthread r=0 errno=0",
        "libc_gettime_profpid r=0 errno=0",
        "libc_gettime_neg1 r=-1 errno=22",
        "libc_gettime_neg5 r=-1 errno=22",
    ] {
        assert!(
            clocks.contains(needle),
            "clocks probe missing {needle:?}; full output:\n{clocks}"
        );
    }

    let vdso = run_det(&bin, "vdso");
    // Each vdso sub-assertion is tied to the symbol it calls: if that symbol
    // (under either the __vdso_* or __kernel_* spelling) is absent on this
    // host, skip that sub-assertion by name instead of failing the test.
    // On x86_64 hosts with all three symbols present the asserted lines are
    // exactly the ones checked before this split.
    let vdso_found = |key: &str| -> bool {
        let line = vdso
            .lines()
            .find(|l| l.starts_with("vdso_found "))
            .expect("vdso_found line");
        let prefix = format!("{key}=");
        line.split_whitespace()
            .find_map(|tok| tok.strip_prefix(&prefix))
            .expect("vdso_found field")
            .parse::<i32>()
            .expect("vdso_found value")
            == 1
    };
    let vdso_groups: [(&str, &str, &[&str]); 3] = [
        (
            "cg",
            "vdso_clock_gettime",
            &[
                "vdso_gettime999 r=-22 errno=0",
                "vdso_gettime_mono r=0 errno=0",
                "vdso_gettime_dyn r=0 errno=0",
            ],
        ),
        (
            "cr",
            "vdso_clock_getres",
            &[
                "vdso_getres999 r=-22 errno=0",
                "vdso_getres999null r=-22 errno=0",
            ],
        ),
        (
            "gr",
            "vdso_getrandom",
            &[
                "vdso_getrandom_badflags r=-22 errno=0",
                "vdso_getrandom_combo r=-22 errno=0",
            ],
        ),
    ];
    for (key, symbol_name, needles) in vdso_groups {
        if !vdso_found(key) {
            eprintln!("skipping {symbol_name} vdso sub-assertions: symbol absent on this host");
            continue;
        }
        for needle in needles {
            assert!(
                vdso.contains(needle),
                "vdso probe missing {needle:?}; full output:\n{vdso}"
            );
        }
    }

    let bad = run_det(&bin, "rand_bad");
    let clean = run_det(&bin, "rand_clean");
    for needle in [
        "badflags_libc r=-1 errno=22",
        "badflags_sys r=-1 errno=22",
        "badflags_sys_len0 r=-1 errno=22",
        "badflags_libc_len0 r=-1 errno=22",
        "combo_libc r=-1 errno=22",
        "combo_sys r=-1 errno=22",
        "combo_sys_len0 r=-1 errno=22",
        "combo_libc_len0 r=-1 errno=22",
    ] {
        assert!(
            bad.contains(needle),
            "rand_bad probe missing {needle:?}; full output:\n{bad}"
        );
    }
    let draw1 = |s: &str| {
        s.lines()
            .find(|l| l.starts_with("draw1"))
            .expect("draw1 line")
            .to_owned()
    };
    let draw2 = |s: &str| {
        s.lines()
            .find(|l| l.starts_with("draw2"))
            .expect("draw2 line")
            .to_owned()
    };
    assert_eq!(
        draw1(&bad),
        draw1(&clean),
        "first deterministic draw must match across modes"
    );
    assert_eq!(
        draw2(&bad),
        draw2(&clean),
        "rejected getrandom calls must not advance the deterministic stream (planted bug: bad-flag draws consumed stream words before the fix)"
    );
}

#[test]
fn det_bad_user_pointers_return_efault_and_survive() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    // Each mode runs in a fresh det process: on unpatched code every one of
    // these segfaulted the process (exit by SIGSEGV) instead of returning
    // EFAULT. The syscall forms match the host kernel exactly (errno 14);
    // vdso forms return the negative errno directly, as host vdso does.
    // Note: direct vdso clock_gettime is a 5-byte thunk on this kernel and
    // the pre-existing vdso patcher skips entries smaller than its jump, so
    // that one entry keeps host vdso behavior and is not asserted here.
    for (mode, needle) in [
        ("bad_sys_random", "bad_sys_random r=-1 errno=14 survived"),
        ("bad_sys_clock", "bad_sys_clock r=-1 errno=14 survived"),
        ("bad_sys_getres", "bad_sys_getres r=-1 errno=14 survived"),
        ("bad_libc_random", "bad_libc_random r=-1 errno=14 survived"),
        ("bad_libc_clock", "bad_libc_clock r=-1 errno=14 survived"),
        ("bad_libc_getres", "bad_libc_getres r=-1 errno=14 survived"),
    ] {
        let out = run_det(&bin, mode);
        assert!(
            out.contains(needle),
            "bad-pointer mode {mode} missing {needle:?}; full output:\n{out}"
        );
    }
    // The vdso modes are optional per symbol: on hosts whose vdso lacks the
    // entry under either spelling the probe prints missing, and that
    // sub-assertion is skipped by name rather than failing the test.
    for (mode, needle, symbol_name) in [
        (
            "bad_vdso_random",
            "bad_vdso_random r=-14 errno=0 survived",
            "vdso_getrandom",
        ),
        (
            "bad_vdso_getres",
            "bad_vdso_getres r=-14 errno=0 survived",
            "vdso_clock_getres",
        ),
    ] {
        let out = run_det(&bin, mode);
        if out.contains("missing") {
            eprintln!("skipping {mode} sub-assertion: {symbol_name} absent on this host");
            continue;
        }
        assert!(
            out.contains(needle),
            "bad-pointer mode {mode} missing {needle:?}; full output:\n{out}"
        );
    }
}

#[test]
fn det_child_handles_resolve_alive_and_esrch_after_reap() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    // fork() returns the virtual pid to the parent, so both parsed values
    // are the child's virtual pid. Query both through the lifecycle checks.
    // This no longer covers the real-pid spelling of det_resolve_pid.
    for run in 0..2 {
        let out = run_det(&bin, "child");
        let parse_field = |key: &str| -> String {
            let line = out
                .lines()
                .find(|l| l.starts_with("child_virtual="))
                .expect("child_virtual line");
            line.split_whitespace()
                .find_map(|tok| tok.strip_prefix(key))
                .expect("child handle field")
                .to_owned()
        };
        let vp = parse_field("child_virtual=");
        let fr = parse_field("child_fork_return=");
        assert!(
            vp.parse::<i64>().expect("virtual handle") > 0
                && fr.parse::<i64>().expect("fork return") > 0,
            "child handles must be positive on run {run}; full output:\n{out}"
        );
        for needle in [
            format!("alive_virtual getsid_sys h={vp} r=4242 errno=0"),
            format!("alive_virtual getpgid_sys h={vp} r=4242 errno=0"),
            format!("alive_virtual getpgid_libc h={vp} r=4242 errno=0"),
            format!("alive_virtual sched_sys h={vp} r=0 errno=0"),
            format!("alive_virtual sched_libc h={vp} r=0 errno=0"),
            format!("alive_virtual pidfd_sys h={vp} ok=1 errno=0"),
            format!("alive_virtual pidfd_libc h={vp} ok=1 errno=0"),
            format!("alive_fork_return getsid_sys h={fr} r=4242 errno=0"),
            format!("alive_fork_return getpgid_sys h={fr} r=4242 errno=0"),
            format!("alive_fork_return getpgid_libc h={fr} r=4242 errno=0"),
            format!("alive_fork_return sched_sys h={fr} r=0 errno=0"),
            format!("alive_fork_return sched_libc h={fr} r=0 errno=0"),
            format!("alive_fork_return pidfd_sys h={fr} ok=1 errno=0"),
            format!("alive_fork_return pidfd_libc h={fr} ok=1 errno=0"),
            format!("child_kill r=0 waitpid={fr} reaped={fr}"),
            format!("reaped_virtual getsid_sys h={vp} r=-1 errno=3"),
            format!("reaped_virtual getpgid_sys h={vp} r=-1 errno=3"),
            format!("reaped_virtual getpgid_libc h={vp} r=-1 errno=3"),
            format!("reaped_virtual sched_sys h={vp} r=-1 errno=3"),
            format!("reaped_virtual sched_libc h={vp} r=-1 errno=3"),
            format!("reaped_virtual pidfd_sys h={vp} ok=0 errno=3"),
            format!("reaped_virtual pidfd_libc h={vp} ok=0 errno=3"),
            format!("reaped_fork_return getsid_sys h={fr} r=-1 errno=3"),
            format!("reaped_fork_return getpgid_sys h={fr} r=-1 errno=3"),
            format!("reaped_fork_return getpgid_libc h={fr} r=-1 errno=3"),
            format!("reaped_fork_return sched_sys h={fr} r=-1 errno=3"),
            format!("reaped_fork_return sched_libc h={fr} r=-1 errno=3"),
            format!("reaped_fork_return pidfd_sys h={fr} ok=0 errno=3"),
            format!("reaped_fork_return pidfd_libc h={fr} ok=0 errno=3"),
        ] {
            assert!(
                out.contains(&needle),
                "child lifecycle run {run} missing {needle:?}; full output:\n{out}"
            );
        }
    }
}

#[test]
fn det_bad_timerfd_pointers_return_efault_without_holding_its_lock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    // Virtual timerfd requires TIMER_EXTERNAL. On the planted bug each bad
    // pointer faults inside handle_timerfd_* while g_vtfd_lk is held, the
    // whole handler guard longjmps past the unlock, and the next timerfd
    // op spins on the lock forever. The timeout in run_det_external_timeout
    // turns that spin into a test failure instead of a hung suite.
    let out = run_det_external_timeout(&bin, "bad_timerfd", std::time::Duration::from_secs(5));
    for needle in [
        "timerfd_settime_valid r=0 errno=0",
        "timerfd_gettime_bad r=-1 errno=14 survived",
        "timerfd_gettime_valid r=0 errno=0 survived",
        "timerfd_settime_badnew r=-1 errno=14 survived",
        "timerfd_settime_badold r=-1 errno=14 survived",
        "timerfd_gettime_valid2 r=0 errno=0 survived",
    ] {
        assert!(
            out.contains(needle),
            "bad timerfd probe missing {needle:?}; full output:\n{out}"
        );
    }
}

#[test]
fn det_segv_app_handler_recovers_outside_guards_and_rdtsc_is_virtual() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    // A genuine app fault outside any fault guard must chain to the app
    // SIGSEGV handler (here sigsetjmp/siglongjmp recovery), twice, and the
    // process must keep working afterwards.
    let app = run_det(&bin, "segv_app");
    for needle in [
        "segv_app recovered=1",
        "segv_app clock_after r=0 errno=0 survived",
        "segv_app recovered=2 survived",
    ] {
        assert!(
            app.contains(needle),
            "segv_app probe missing {needle:?}; full output:\n{app}"
        );
    }
    // rdtsc/rdtscp must still return virtual ticks after the guard work:
    // identical nonzero ticks across two fresh-SHM runs (real ticks differ
    // per process start). Skipped by name where the instruction is absent.
    let first = run_det(&bin, "segv_rdtsc");
    if first.contains("rdtsc_ticks unsupported") {
        eprintln!("skipping rdtsc sub-assertion: rdtsc instruction unavailable on this arch");
        return;
    }
    let second = run_det(&bin, "segv_rdtsc");
    let ticks_of = |s: &str| -> String {
        s.lines()
            .find(|l| l.starts_with("rdtsc_ticks="))
            .expect("rdtsc_ticks line")
            .to_owned()
    };
    assert_eq!(
        ticks_of(&first),
        ticks_of(&second),
        "rdtsc must return identical virtual ticks across fresh runs"
    );
    let first_ticks = ticks_of(&first);
    let ticks: u64 = first_ticks
        .trim_start_matches("rdtsc_ticks=")
        .split_whitespace()
        .next()
        .expect("ticks value")
        .parse()
        .expect("parse rdtsc ticks");
    assert!(ticks > 0, "rdtsc virtual ticks must be nonzero: {first}");
}

#[test]
fn det_segv_handler_siglongjmp_after_kill_leaves_no_dangling_fault_guard() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    // Regression sequence: a SIGSEGV handler that siglongjmps out is first
    // reached through an explicit raw kill forwarded inside the seccomp
    // trap, whose whole-handler fault guard frame is abandoned by the
    // siglongjmp. A later genuine bad write must then chain to the app
    // handler again, not longjmp into the dead guard frame. Before the fix
    // the second fault crashed the probe instead of recovering. Both
    // handler forms are covered: SA_SIGINFO and plain sa_handler.
    for (mode, label) in [
        ("segv_longjmp_info", "info"),
        ("segv_longjmp_plain", "plain"),
    ] {
        let out = run_det(&bin, mode);
        for needle in [
            format!("segv_longjmp_{label} kill_delivered count=1"),
            format!("segv_longjmp_{label} fault2 chained count=2"),
            format!("segv_longjmp_{label} clock_after r=0 errno=0 alive"),
        ] {
            assert!(
                out.contains(&needle),
                "{mode} probe missing {needle:?}; full output:\n{out}"
            );
        }
    }
}

#[test]
fn det_explicit_kill_sigsegv_chains_to_app_handler() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    // An explicitly sent SIGSEGV (raw SYS_kill to self) must chain to the
    // app handler and the kill must return 0, exactly as natively. The raw
    // kill reaches the seccomp trap, whose whole-handler fault guard must
    // not swallow a user-generated signal (si_code SI_USER, not a hardware
    // SEGV fault code) as a spurious EFAULT (planted bug: kill returned
    // -1/EFAULT and the handler never ran).
    let out = run_det(&bin, "segv_explicit");
    for needle in [
        "segv_explicit kill r=0 errno=0 count=1",
        "segv_explicit clock_after r=0 errno=0 survived",
    ] {
        assert!(
            out.contains(needle),
            "segv_explicit probe missing {needle:?}; full output:\n{out}"
        );
    }
}

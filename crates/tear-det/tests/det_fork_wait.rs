//! Permanent regression tests for Linux fork and wait virtualization in
//! libtear_det: fork, _Fork, fork-like clone, posix_spawn and posix_spawnp
//! return the child's virtual pid to the parent, and waitpid, wait4 and
//! waitid accept virtual pids and report virtual pids back. The libc vfork
//! wrapper is virtualized on x86_64 only, so vfork probes run only there and
//! report a skip on other Linux architectures (aarch64 vfork is out of
//! scope). All probes are C programs run under a fresh TEAR_SHM via DetEnv,
//! compiled at test time like the other Ring-1 C probes.

#![cfg(target_os = "linux")]

use std::path::{Path, PathBuf};
use std::process::Command;
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS};

const PROBE_C: &str = r#"
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <limits.h>
#include <pthread.h>
#include <sched.h>
#include <setjmp.h>
#include <spawn.h>
#include <stdbool.h>
#include <stdint.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/prctl.h>
#include <sys/resource.h>
#include <sys/syscall.h>
#include <sys/types.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;
extern pid_t _Fork(void) __attribute__((weak));

struct child_info {
    pid_t vpid;
    pid_t vppid;
};

struct real_child_info {
    pid_t vpid;
    pid_t real_pid;
};

struct pgid_child_info {
    pid_t vpid;
    pid_t vppid;
    int set_r;
    int set_errno;
    int self_pgid;
    int kill_r;
    int kill_errno;
};

struct group_child_info {
    pid_t vpid;
    pid_t vppid;
    pid_t real_pid;
};

struct group_root_child {
    pid_t vpid;
    int selfpg;
    int join_r;
    int join_errno;
    int zero_r;
    int zero_errno;
    int pg_zero;
    int back_r;
    int back_errno;
    int pg_back;
};

struct member_child_info {
    pid_t vpid;
    pid_t real_pid;
    int set_r;
    int set_errno;
    int pgid0;
};

static volatile sig_atomic_t g_chld_calls = 0;
static volatile sig_atomic_t g_chld_pid = 0;
static volatile sig_atomic_t g_chld_code = 0;
static volatile sig_atomic_t g_chld_status = 0;
static volatile sig_atomic_t g_simple_calls = 0;

static volatile sig_atomic_t g_delivery_check = 0;
static volatile unsigned int g_delivery_good = 0;
static volatile unsigned int g_delivery_bad = 0;

static void delivery_check_mask(int which) {
    uint64_t mask = 0;
    (void)syscall(SYS_rt_sigprocmask, SIG_BLOCK, 0, &mask, 8);
    int usr1 = (int)((mask >> (SIGUSR1 - 1)) & 1ULL);
    int usr2 = (int)((mask >> (SIGUSR2 - 1)) & 1ULL);
    if ((which == 0 && usr1 == 1 && usr2 == 0) ||
        (which == 1 && usr1 == 0 && usr2 == 1)) {
        __atomic_fetch_add(&g_delivery_good, 1, __ATOMIC_RELAXED);
    } else {
        __atomic_fetch_add(&g_delivery_bad, 1, __ATOMIC_RELAXED);
    }
}

static void chld_info_handler(int sig, siginfo_t *si, void *uctx) {
    (void)sig;
    (void)uctx;
    g_chld_calls++;
    if (__atomic_load_n(&g_delivery_check, __ATOMIC_RELAXED)) delivery_check_mask(0);
    if (si) {
        g_chld_pid = (int)si->si_pid;
        g_chld_code = (int)si->si_code;
        g_chld_status = (int)si->si_status;
    }
}

static void chld_simple_handler(int sig) {
    (void)sig;
    g_simple_calls++;
    if (__atomic_load_n(&g_delivery_check, __ATOMIC_RELAXED)) delivery_check_mask(1);
}

struct raw_ksa {
    void (*handler)(int);
    unsigned long flags;
    void (*restorer)(void);
    uint64_t mask;
};

static int raw_query_sigchld(struct raw_ksa *out) {
    memset(out, 0, sizeof(*out));
    return (int)syscall(SYS_rt_sigaction, SIGCHLD, 0, out, 8);
}

static int action_is_a_or_b(const struct sigaction *q, int *which) {
    if (q->sa_sigaction == chld_info_handler && (q->sa_flags & SA_SIGINFO) &&
        (q->sa_flags & SA_RESTART) && sigismember(&q->sa_mask, SIGUSR1) == 1 &&
        sigismember(&q->sa_mask, SIGUSR2) == 0) {
        if (which) *which = 0;
        return 1;
    }
    if (q->sa_handler == chld_simple_handler && !(q->sa_flags & SA_SIGINFO) &&
        (q->sa_flags & SA_RESTART) && sigismember(&q->sa_mask, SIGUSR2) == 1 &&
        sigismember(&q->sa_mask, SIGUSR1) == 0) {
        if (which) *which = 1;
        return 1;
    }
    return 0;
}

static int kernel_matches_user_action(const struct sigaction *q) {
    struct raw_ksa k;
    if (raw_query_sigchld(&k) != 0) return 0;
    if (!(k.flags & SA_SIGINFO)) return 0;
    if (k.handler == NULL || k.handler == (void (*)(int))SIG_DFL ||
        k.handler == (void (*)(int))SIG_IGN) {
        return 0;
    }
    if (q->sa_flags & SA_SIGINFO) {
        if (k.handler == (void (*)(int))q->sa_sigaction) return 0;
    } else if (k.handler == q->sa_handler) {
        return 0;
    }
    unsigned long raw_flags = k.flags & ~0x04000000UL;
    unsigned long expected_flags = (unsigned long)(q->sa_flags | SA_SIGINFO) & ~0x04000000UL;
    if (raw_flags != expected_flags) return 0;
    int q_usr1 = sigismember((sigset_t *)&q->sa_mask, SIGUSR1) == 1;
    int q_usr2 = sigismember((sigset_t *)&q->sa_mask, SIGUSR2) == 1;
    int k_usr1 = (k.mask & (1ULL << (SIGUSR1 - 1))) != 0;
    int k_usr2 = (k.mask & (1ULL << (SIGUSR2 - 1))) != 0;
    return q_usr1 == k_usr1 && q_usr2 == k_usr2;
}

static int chld_action_kind(const struct sigaction *q) {
    int usr1 = sigismember((sigset_t *)&q->sa_mask, SIGUSR1) == 1;
    int usr2 = sigismember((sigset_t *)&q->sa_mask, SIGUSR2) == 1;
    if (q->sa_sigaction == chld_info_handler && (q->sa_flags & SA_SIGINFO) &&
        (q->sa_flags & SA_RESTART) && usr1 && !usr2) {
        return 0;
    }
    if (q->sa_handler == chld_simple_handler && !(q->sa_flags & SA_SIGINFO) && !usr1) {
        if ((q->sa_flags & SA_RESTART) && usr2) return 1;
        if (!(q->sa_flags & SA_RESTART) && !usr2) return 2;
    }
    return -1;
}

typedef struct {
    volatile unsigned int count;
    volatile unsigned int gen;
} spin_barrier_t;

static void spin_barrier_wait(spin_barrier_t *bar, int nthreads) {
    unsigned int gen = __atomic_load_n(&bar->gen, __ATOMIC_ACQUIRE);
    if ((int)__atomic_add_fetch(&bar->count, 1, __ATOMIC_ACQ_REL) == nthreads) {
        __atomic_store_n(&bar->count, 0, __ATOMIC_RELAXED);
        __atomic_add_fetch(&bar->gen, 1, __ATOMIC_SEQ_CST);
    } else {
        while (__atomic_load_n(&bar->gen, __ATOMIC_ACQUIRE) == gen) {
            sched_yield();
        }
    }
}

struct two_writer_arg {
    const struct sigaction *act;
    spin_barrier_t *bar;
    int rounds;
    volatile int *bad;
};

static void *two_writer_thread(void *p) {
    struct two_writer_arg *a = (struct two_writer_arg *)p;
    for (int i = 0; i < a->rounds; i++) {
        spin_barrier_wait(a->bar, 2);
        struct sigaction prev;
        memset(&prev, 0, sizeof(prev));
        if (sigaction(SIGCHLD, a->act, &prev) != 0) {
            __atomic_add_fetch(a->bad, 1, __ATOMIC_RELAXED);
        } else if (!action_is_a_or_b(&prev, NULL)) {
            __atomic_add_fetch(a->bad, 1, __ATOMIC_RELAXED);
        }
        spin_barrier_wait(a->bar, 2);
        struct sigaction q;
        memset(&q, 0, sizeof(q));
        if (sigaction(SIGCHLD, NULL, &q) != 0 || !action_is_a_or_b(&q, NULL) ||
            !kernel_matches_user_action(&q)) {
            __atomic_add_fetch(a->bad, 1, __ATOMIC_RELAXED);
        }
        spin_barrier_wait(a->bar, 2);
    }
    return NULL;
}

static volatile sig_atomic_t g_conc_bad = 0;
static volatile sig_atomic_t g_conc_stop = 0;
static volatile sig_atomic_t g_conc_queries = 0;

static void *conc_sigaction_writer(void *arg) {
    (void)arg;
    struct sigaction a, b;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    for (int i = 0; i < 100000; i++) {
        const struct sigaction *sa = (i & 1) ? &a : &b;
        if (sigaction(SIGCHLD, sa, NULL) != 0) {
            __atomic_add_fetch(&g_conc_bad, 1, __ATOMIC_RELAXED);
        }
    }
    __atomic_store_n(&g_conc_stop, 1, __ATOMIC_RELEASE);
    return NULL;
}

static void *conc_sigaction_reader(void *arg) {
    (void)arg;
    for (int i = 0; i < 40000; i++) {
        struct sigaction q;
        memset(&q, 0, sizeof(q));
        if (sigaction(SIGCHLD, NULL, &q) != 0) {
            __atomic_add_fetch(&g_conc_bad, 1, __ATOMIC_RELAXED);
            continue;
        }
        __atomic_add_fetch(&g_conc_queries, 1, __ATOMIC_RELAXED);
        if (q.sa_sigaction == chld_info_handler) {
            if (!(q.sa_flags & SA_SIGINFO) || !(q.sa_flags & SA_RESTART) ||
                sigismember(&q.sa_mask, SIGUSR1) != 1) {
                __atomic_add_fetch(&g_conc_bad, 1, __ATOMIC_RELAXED);
            }
        } else if (q.sa_handler == chld_simple_handler) {
            if ((q.sa_flags & SA_SIGINFO) || !(q.sa_flags & SA_RESTART) ||
                sigismember(&q.sa_mask, SIGUSR1) == 1) {
                __atomic_add_fetch(&g_conc_bad, 1, __ATOMIC_RELAXED);
            }
        } else if (q.sa_handler != SIG_DFL && q.sa_handler != SIG_IGN) {
            __atomic_add_fetch(&g_conc_bad, 1, __ATOMIC_RELAXED);
        }
    }
    return NULL;
}

static void *conc_sigaction_sender(void *arg) {
    (void)arg;
    for (int i = 0; i < 2000; i++) {
        pthread_kill(pthread_self(), SIGCHLD);
        sched_yield();
    }
    return NULL;
}

static volatile sig_atomic_t g_reentrant_bad = 0;
static volatile sig_atomic_t g_reentrant_calls = 0;
static volatile sig_atomic_t g_reentrant_stop = 0;
static pthread_t g_sig_target;

static void usr1_reentrant_handler(int sig) {
    (void)sig;
    struct sigaction q;
    memset(&q, 0, sizeof(q));
    if (sigaction(SIGCHLD, NULL, &q) != 0) {
        __atomic_add_fetch(&g_reentrant_bad, 1, __ATOMIC_RELAXED);
        return;
    }
    __atomic_add_fetch(&g_reentrant_calls, 1, __ATOMIC_RELAXED);
    if (q.sa_sigaction == chld_info_handler) {
        if (!(q.sa_flags & SA_SIGINFO) || !(q.sa_flags & SA_RESTART) ||
            sigismember(&q.sa_mask, SIGUSR1) != 1) {
            __atomic_add_fetch(&g_reentrant_bad, 1, __ATOMIC_RELAXED);
        }
    } else if (q.sa_handler == chld_simple_handler) {
        if ((q.sa_flags & SA_SIGINFO) || !(q.sa_flags & SA_RESTART) ||
            sigismember(&q.sa_mask, SIGUSR1) == 1) {
            __atomic_add_fetch(&g_reentrant_bad, 1, __ATOMIC_RELAXED);
        }
    } else if (q.sa_handler != SIG_DFL && q.sa_handler != SIG_IGN) {
        __atomic_add_fetch(&g_reentrant_bad, 1, __ATOMIC_RELAXED);
    }
}

static void *usr1_flood_thread(void *arg) {
    (void)arg;
    while (!__atomic_load_n(&g_reentrant_stop, __ATOMIC_ACQUIRE)) {
        pthread_kill(g_sig_target, SIGUSR1);
    }
    return NULL;
}

static void *fork_install_loop(void *arg) {
    volatile sig_atomic_t *stop = (volatile sig_atomic_t *)arg;
    struct sigaction a, b;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    for (int i = 0; !__atomic_load_n(stop, __ATOMIC_ACQUIRE); i++) {
        const struct sigaction *sa = (i & 1) ? &a : &b;
        (void)sigaction(SIGCHLD, sa, NULL);
    }
    return NULL;
}

static int write_all(int fd, const void *p, size_t n) {
    const char *b = (const char *)p;
    size_t off = 0;
    while (off < n) {
        ssize_t w = write(fd, b + off, n - off);
        if (w <= 0) return -1;
        off += (size_t)w;
    }
    return 0;
}

static int read_all(int fd, void *p, size_t n) {
    char *b = (char *)p;
    size_t off = 0;
    while (off < n) {
        ssize_t r = read(fd, b + off, n - off);
        if (r <= 0) return -1;
        off += (size_t)r;
    }
    return 0;
}

static pid_t fork_report_child(int exit_code, struct child_info *ci) {
    int p[2];
    if (pipe(p) != 0) return -1;
    pid_t c = fork();
    if (c == 0) {
        close(p[0]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        _exit(exit_code);
    }
    close(p[1]);
    if (read_all(p[0], ci, sizeof(*ci)) != 0) {
        ci->vpid = -1;
        ci->vppid = -1;
    }
    close(p[0]);
    return c;
}

// Real host pid of this probe process. Every probe that calls this is
// single-threaded, so SYS_set_tid_address returns its real kernel TID which
// equals its real host PID. The syscall is neither a proc view nor one of
// the virtualized pid/tid syscalls, so it stays a real handle after PR #272.
static pid_t real_host_self_pid(void) {
    long r = syscall(SYS_set_tid_address, 0);
    return r > 0 ? (pid_t)r : 0;
}

// Real host pid of the Rust test process that launched this probe. The test
// passes std::process::id() in DET_FORK_WAIT_REAL_PARENT_PID (a non-TEAR name
// that survives DetEnv and shim exec pruning).
static pid_t real_host_parent_pid(void) {
    const char *v = getenv("DET_FORK_WAIT_REAL_PARENT_PID");
    if (!v || !*v) return 0;
    char *end = NULL;
    errno = 0;
    long p = strtol(v, &end, 10);
    if (errno != 0 || !end || *end != '\0' || p <= 0) return 0;
    return (pid_t)p;
}

struct clone_report_arg {
    int fd;
    int exit_code;
};

static int clone_report_child_fn(void *p) {
    struct clone_report_arg *a = (struct clone_report_arg *)p;
    struct child_info mine = { getpid(), getppid() };
    (void)!write_all(a->fd, &mine, sizeof(mine));
    close(a->fd);
    _exit(a->exit_code);
    return 0;
}

static pid_t spawn_clone_report_child(int exit_code, struct child_info *ci_out, pid_t *real_out) {
    int p[2];
    if (pipe(p) != 0) return -1;
    static char stacks[16][65536] __attribute__((aligned(16)));
    static volatile unsigned int next_stack = 0;
    unsigned int slot = __atomic_fetch_add(&next_stack, 1, __ATOMIC_RELAXED) & 15u;
    struct clone_report_arg arg = { p[1], exit_code };
    pid_t real = (pid_t)clone(clone_report_child_fn, stacks[slot] + sizeof(stacks[slot]), SIGCHLD, &arg);
    close(p[1]);
    if (real < 0) {
        close(p[0]);
        if (ci_out) {
            ci_out->vpid = -1;
            ci_out->vppid = -1;
        }
        if (real_out) *real_out = -1;
        return -1;
    }
    struct child_info out = {0, 0};
    if (read_all(p[0], &out, sizeof(out)) != 0 || out.vpid <= 0) {
        out.vpid = -1;
        out.vppid = -1;
    }
    close(p[0]);
    if (ci_out) *ci_out = out;
    if (real_out) *real_out = real;
    return real;
}

static pid_t fork_report_real_child(int exit_code, struct real_child_info *ci) {
    struct child_info out = {0, 0};
    pid_t real = -1;
    (void)spawn_clone_report_child(exit_code, &out, &real);
    memset(ci, 0, sizeof(*ci));
    ci->vpid = out.vpid;
    ci->real_pid = real;
    return real;
}

static int status_code(int status) {
    return WIFEXITED(status) ? WEXITSTATUS(status) : -1;
}

static int mode_fork(void) {
    struct child_info ci = {0, 0};
    pid_t c = fork_report_child(7, &ci);
    pid_t pv = getpid();
    pid_t ppp = getppid();
    printf("fork parent_vpid=%d parent_vppid=%d return=%d child_vpid=%d child_vppid=%d match=%d ppid_ok=%d\n",
           (int)pv, (int)ppp, (int)c, (int)ci.vpid, (int)ci.vppid,
           c == ci.vpid ? 1 : 0, ci.vppid == pv ? 1 : 0);
    int st = 0;
    errno = 0;
    pid_t w = waitpid(ci.vpid, &st, 0);
    int e = errno;
    printf("fork_wait child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w != ci.vpid) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }
    return 0;
}

static int mode_underscore_fork(void) {
    pid_t (*fn)(void) = _Fork;
    if (!fn) {
        printf("_fork unsupported\n");
        return 0;
    }
    int p[2];
    if (pipe(p) != 0) return 2;
    pid_t c = fn();
    if (c == 0) {
        close(p[0]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        _exit(11);
    }
    close(p[1]);
    struct child_info ci = {0, 0};
    (void)read_all(p[0], &ci, sizeof(ci));
    close(p[0]);
    pid_t pv = getpid();
    printf("_fork parent_vpid=%d return=%d child_vpid=%d child_vppid=%d match=%d ppid_ok=%d\n",
           (int)pv, (int)c, (int)ci.vpid, (int)ci.vppid,
           c == ci.vpid ? 1 : 0, ci.vppid == pv ? 1 : 0);
    int st = 0;
    errno = 0;
    pid_t w = waitpid(ci.vpid, &st, 0);
    int e = errno;
    printf("_fork_wait child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w != ci.vpid) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }
    return 0;
}

static int mode_vfork(int argc, char **argv) {
    (void)argc;
    int p[2];
    if (pipe(p) != 0) return 2;
    char *cargv[] = { argv[0], "--child", NULL };
    pid_t c = vfork();
    if (c == 0) {
        close(p[0]);
        dup2(p[1], STDOUT_FILENO);
        if (p[1] != STDOUT_FILENO) close(p[1]);
        execv(argv[0], cargv);
        _exit(127);
    }
    close(p[1]);
    char buf[256];
    memset(buf, 0, sizeof(buf));
    ssize_t n = read(p[0], buf, sizeof(buf) - 1);
    close(p[0]);
    if (n < 0) n = 0;
    buf[n] = '\0';
    int cv = -1, cpp = -1;
    (void)sscanf(buf, "child_vpid=%d child_vppid=%d", &cv, &cpp);
    pid_t pv = getpid();
    printf("vfork parent_vpid=%d return=%d child_vpid=%d child_vppid=%d match=%d ppid_ok=%d\n",
           (int)pv, (int)c, cv, cpp, c == cv ? 1 : 0, cpp == pv ? 1 : 0);
    int st = 0;
    errno = 0;
    pid_t w = waitpid(cv, &st, 0);
    int e = errno;
    printf("vfork_wait child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           cv, (int)w, e, w == cv ? 1 : 0, status_code(st));
    if (w != cv) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }
    return 0;
}

static int mode_vfork_noexec(void) {
    // vfork child exits without exec: it never establishes an identity, so
    // the parent gets the raw real pid, consumes no virtual pid, and can wait
    // on that raw handle. The next forked child must still get 4243.
    pid_t c = vfork();
    if (c == 0) {
        _exit(23);
    }
    pid_t pv = getpid();
    printf("vfork_noexec parent_vpid=%d return_positive=%d return_is_4243=%d return_is_parent=%d\n",
           (int)pv, c > 0 ? 1 : 0, c == 4243 ? 1 : 0, c == pv ? 1 : 0);
    int st = 0;
    errno = 0;
    pid_t w = waitpid(c, &st, 0);
    int e = errno;
    printf("vfork_noexec_wait handle_is_4243=%d ret_matches_handle=%d errno=%d code=%d\n",
           c == 4243 ? 1 : 0, w == c ? 1 : 0, e, status_code(st));
    if (w != c) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }
    int p[2];
    if (pipe(p) != 0) return 2;
    pid_t next = fork();
    if (next == 0) {
        close(p[0]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        _exit(0);
    }
    close(p[1]);
    struct child_info ci = {0, 0};
    (void)read_all(p[0], &ci, sizeof(ci));
    close(p[0]);
    int st3 = 0;
    (void)waitpid(next, &st3, 0);
    printf("vfork_noexec_next child_vpid=%d match_return=%d\n",
           (int)ci.vpid, next == ci.vpid ? 1 : 0);
    return 0;
}

static int mode_capacity(void) {
    enum { N = 48 };
    int gate[2];
    if (pipe(gate) != 0) return 2;
    pid_t handles[N];
    int ok = 0, eagain = 0, other = 0;
    for (int i = 0; i < N; i++) {
        pid_t c = fork();
        if (c == 0) {
            close(gate[1]);
            char ch;
            (void)!read(gate[0], &ch, 1);
            _exit(0);
        }
        if (c < 0) {
            if (errno == EAGAIN) eagain++;
            else other++;
            continue;
        }
        handles[ok++] = c;
    }
    int alive = 0, nohang_bad = 0;
    for (int i = 0; i < ok; i++) {
        int st = 0;
        errno = 0;
        pid_t w = waitpid(handles[i], &st, WNOHANG);
        if (w == 0) alive++;
        else nohang_bad++;
    }
    pid_t sp_pid = 0;
    char *sargv[] = { "/bin/true", NULL };
    errno = 0;
    int sp_rc = posix_spawn(&sp_pid, "/bin/true", NULL, NULL, sargv, environ);
#ifdef SYS_clone
    errno = 0;
    long clone_rc = syscall(SYS_clone, SIGCHLD, 0, 0, 0, 0);
    int clone_errno = errno;
#else
    long clone_rc = -1;
    int clone_errno = 0;
#endif
    char *spargv2[] = { "/bin/true", NULL };
    pid_t sp_pid2 = 0;
    errno = 0;
    int spp_rc = posix_spawnp(&sp_pid2, "/bin/true", NULL, NULL, spargv2, environ);
    close(gate[1]);
    int reaped = 0, reap_bad = 0;
    for (int i = 0; i < ok; i++) {
        int st = 0;
        errno = 0;
        pid_t w = waitpid(handles[i], &st, 0);
        if (w == handles[i] && WIFEXITED(st) && WEXITSTATUS(st) == 0) reaped++;
        else reap_bad++;
    }
    int st = 0;
    errno = 0;
    pid_t orphan = waitpid(-1, &st, 0);
    int orphan_errno = errno;
    int orphan_echild = (orphan == -1 && orphan_errno == ECHILD) ? 1 : 0;
    int orphan_raw = (orphan > 0) ? 1 : 0;
    if (orphan > 0 || (orphan == -1 && orphan_errno == EINTR)) {
        while (waitpid(-1, &st, 0) > 0) {}
    }
    int lp[2];
    if (pipe(lp) != 0) return 3;
    pid_t last = fork();
    if (last == 0) {
        close(lp[0]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(lp[1], &mine, sizeof(mine));
        close(lp[1]);
        _exit(42);
    }
    close(lp[1]);
    struct child_info ci = {0, 0};
    (void)read_all(lp[0], &ci, sizeof(ci));
    close(lp[0]);
    int st2 = 0;
    errno = 0;
    pid_t any = waitpid(-1, &st2, 0);
    int any_errno = errno;
    printf("capacity ok=%d eagain=%d other=%d alive=%d nohang_bad=%d posix_rc=%d posix_pid0=%d clone_rc=%ld clone_errno=%d spp_rc=%d spp_pid0=%d reaped=%d reap_bad=%d orphan_echild=%d orphan_raw=%d last_vpid=%d last_match=%d any_ret=%d any_match=%d any_errno=%d any_code=%d\n",
           ok, eagain, other, alive, nohang_bad, sp_rc, sp_pid == 0 ? 1 : 0,
           clone_rc, clone_errno, spp_rc, sp_pid2 == 0 ? 1 : 0,
           reaped, reap_bad, orphan_echild, orphan_raw,
           (int)ci.vpid, last == ci.vpid ? 1 : 0, (int)any, any == ci.vpid ? 1 : 0,
           any_errno, status_code(st2));
    if (any != ci.vpid) {
        int st3 = 0;
        (void)waitpid(last, &st3, 0);
    }
    return 0;
}

static int mode_sigchld(void) {
    sigset_t block, oldmask, waitmask;
    sigemptyset(&block);
    sigaddset(&block, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &block, &oldmask) != 0) return 2;
    waitmask = oldmask;
    sigdelset(&waitmask, SIGCHLD);

    struct sigaction orig;
    memset(&orig, 0, sizeof(orig));
    (void)sigaction(SIGCHLD, NULL, &orig);

    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = chld_info_handler;
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&sa.sa_mask);
    sigaddset(&sa.sa_mask, SIGUSR1);
    struct sigaction prev;
    memset(&prev, 0, sizeof(prev));
    errno = 0;
    int irc = sigaction(SIGCHLD, &sa, &prev);
    int ie = errno;

    struct sigaction q;
    memset(&q, 0, sizeof(q));
    errno = 0;
    int qrc = sigaction(SIGCHLD, NULL, &q);
    int qe = errno;
    int q_handler = (q.sa_sigaction == chld_info_handler) ? 1 : 0;
    int q_info = (q.sa_flags & SA_SIGINFO) ? 1 : 0;
    int q_restart = (q.sa_flags & SA_RESTART) ? 1 : 0;
    int q_mask = sigismember(&q.sa_mask, SIGUSR1) == 1 ? 1 : 0;

    struct child_info ci = {0, 0};
    pid_t c = fork_report_child(23, &ci);
    if (c < 0) return 3;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    int st = 0;
    errno = 0;
    pid_t w = waitpid(ci.vpid, &st, 0);
    int we = errno;
    printf("sigchld_info install=%d install_errno=%d query=%d query_errno=%d q_handler=%d q_info=%d q_restart=%d q_mask=%d calls=%d si_pid=%d si_pid_match=%d si_code=%d si_status=%d wait=%d wait_errno=%d wait_match=%d code=%d\n",
           irc, ie, qrc, qe, q_handler, q_info, q_restart, q_mask,
           (int)g_chld_calls, (int)g_chld_pid, g_chld_pid == ci.vpid ? 1 : 0,
           (int)g_chld_code, (int)g_chld_status, (int)w, we,
           w == ci.vpid ? 1 : 0, status_code(st));
    if (w != ci.vpid) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }

    g_simple_calls = 0;
    struct sigaction ss;
    memset(&ss, 0, sizeof(ss));
    ss.sa_handler = chld_simple_handler;
    ss.sa_flags = SA_RESTART;
    sigemptyset(&ss.sa_mask);
    errno = 0;
    int sirc = sigaction(SIGCHLD, &ss, NULL);
    int sie = errno;
    memset(&q, 0, sizeof(q));
    errno = 0;
    int sqrc = sigaction(SIGCHLD, NULL, &q);
    int sqe = errno;
    int sq_handler = (q.sa_handler == chld_simple_handler) ? 1 : 0;
    struct child_info ci2 = {0, 0};
    pid_t c2 = fork_report_child(17, &ci2);
    while (g_simple_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    int st2 = 0;
    errno = 0;
    pid_t w2 = waitpid(ci2.vpid, &st2, 0);
    int w2e = errno;
    printf("sigchld_simple install=%d install_errno=%d query=%d query_errno=%d q_handler=%d calls=%d wait=%d wait_errno=%d wait_match=%d code=%d\n",
           sirc, sie, sqrc, sqe, sq_handler, (int)g_simple_calls,
           (int)w2, w2e, w2 == ci2.vpid ? 1 : 0, status_code(st2));
    if (w2 != ci2.vpid) {
        int st3 = 0;
        (void)waitpid(c2, &st3, 0);
    }

    struct sigaction di;
    memset(&di, 0, sizeof(di));
    di.sa_handler = SIG_IGN;
    int iirc = sigaction(SIGCHLD, &di, NULL);
    memset(&q, 0, sizeof(q));
    int iqrc = sigaction(SIGCHLD, NULL, &q);
    int iq_ign = (q.sa_handler == SIG_IGN) ? 1 : 0;
    struct sigaction df;
    memset(&df, 0, sizeof(df));
    df.sa_handler = SIG_DFL;
    int drc = sigaction(SIGCHLD, &df, NULL);
    memset(&q, 0, sizeof(q));
    int dqrc = sigaction(SIGCHLD, NULL, &q);
    int dq_dfl = (q.sa_handler == SIG_DFL) ? 1 : 0;
    int rrc = sigaction(SIGCHLD, &orig, NULL);
    memset(&q, 0, sizeof(q));
    int rqrc = sigaction(SIGCHLD, NULL, &q);
    int rq_match = (q.sa_handler == orig.sa_handler) ? 1 : 0;
    printf("sigchld_dispositions ign_install=%d ign_query=%d ign_match=%d dfl_install=%d dfl_query=%d dfl_match=%d restore=%d restore_query=%d restore_match=%d\n",
           iirc, iqrc, iq_ign, drc, dqrc, dq_dfl, rrc, rqrc, rq_match);
    sigprocmask(SIG_SETMASK, &oldmask, NULL);
    return 0;
}

static int mode_pgid(void) {
    int p[2], g[2];
    if (pipe(p) != 0 || pipe(g) != 0) return 2;
    pid_t c = fork();
    if (c == 0) {
        close(p[0]);
        close(g[1]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        char ch;
        (void)!read(g[0], &ch, 1);
        close(g[0]);
        _exit(33);
    }
    close(p[1]);
    close(g[0]);
    struct child_info ci = {0, 0};
    (void)read_all(p[0], &ci, sizeof(ci));
    close(p[0]);
    errno = 0;
    int sr = setpgid(ci.vpid, ci.vpid);
    int se = errno;
    errno = 0;
    pid_t pg = getpgid(ci.vpid);
    int pge = errno;
    errno = 0;
    long spg = syscall(SYS_getpgid, ci.vpid);
    int spge = errno;
    errno = 0;
    pid_t pg0 = getpgid(0);
    int pg0e = errno;
    errno = 0;
    int kr = kill(-ci.vpid, 0);
    int ke = errno;
    int st = 0;
    errno = 0;
    pid_t wn = waitpid(-ci.vpid, &st, WNOHANG);
    int wne = errno;
    char go = 'x';
    (void)!write(g[1], &go, 1);
    close(g[1]);
    errno = 0;
    pid_t w = waitpid(-ci.vpid, &st, 0);
    int we = errno;
    if (w != ci.vpid) {
        int stx = 0;
        (void)waitpid(c, &stx, 0);
    }
    printf("pgid_leader vpid=%d set=%d set_errno=%d getpgid=%d getpgid_errno=%d sys_getpgid=%ld sys_errno=%d parent_getpgid0=%d parent_pgid0_errno=%d kill_neg=%d kill_errno=%d nohang=%d nohang_errno=%d wait_neg=%d wait_errno=%d wait_match=%d code=%d\n",
           (int)ci.vpid, sr, se, (int)pg, pge, spg, spge, (int)pg0, pg0e,
           kr, ke, (int)wn, wne, (int)w, we, w == ci.vpid ? 1 : 0, status_code(st));

    int p2[2], g2[2];
    if (pipe(p2) != 0 || pipe(g2) != 0) return 2;
    pid_t c2 = fork();
    if (c2 == 0) {
        close(p2[0]);
        close(g2[1]);
        errno = 0;
        int cs = (int)syscall(SYS_setpgid, 0, 0);
        int cse = errno;
        pid_t myv = getpid();
        pid_t selfpg = getpgid(0);
        errno = 0;
        int ck = kill(-myv, 0);
        int cke = errno;
        struct pgid_child_info mine;
        memset(&mine, 0, sizeof(mine));
        mine.vpid = myv;
        mine.vppid = getppid();
        mine.set_r = cs;
        mine.set_errno = cse;
        mine.self_pgid = (int)selfpg;
        mine.kill_r = ck;
        mine.kill_errno = cke;
        (void)!write_all(p2[1], &mine, sizeof(mine));
        close(p2[1]);
        char ch;
        (void)!read(g2[0], &ch, 1);
        close(g2[0]);
        _exit(34);
    }
    close(p2[1]);
    close(g2[0]);
    struct pgid_child_info ci2;
    memset(&ci2, 0, sizeof(ci2));
    (void)read_all(p2[0], &ci2, sizeof(ci2));
    close(p2[0]);
    errno = 0;
    pid_t pg2 = getpgid(ci2.vpid);
    int pg2e = errno;
    char go2 = 'y';
    (void)!write(g2[1], &go2, 1);
    close(g2[1]);
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    errno = 0;
    int wir = waitid(P_PGID, (id_t)ci2.vpid, &si, WEXITED);
    int wie = errno;
    if (wir != 0) {
        int st2 = 0;
        (void)waitpid(ci2.vpid, &st2, 0);
    }
    printf("pgid_self vpid=%d child_set=%d child_set_errno=%d child_self_pgid=%d child_kill_neg=%d child_kill_errno=%d parent_getpgid=%d parent_getpgid_errno=%d waitid_ret=%d waitid_errno=%d waitid_matchpid=%d waitid_code=%d waitid_status=%d\n",
           (int)ci2.vpid, ci2.set_r, ci2.set_errno, ci2.self_pgid,
           ci2.kill_r, ci2.kill_errno, (int)pg2, pg2e, wir, wie,
           si.si_pid == ci2.vpid ? 1 : 0, (int)si.si_code, (int)si.si_status);
    return 0;
}

static int mode_clone(void) {
#ifdef SYS_clone
    int p[2];
    if (pipe(p) != 0) return 2;
    pid_t c = (pid_t)syscall(SYS_clone, SIGCHLD, 0, 0, 0, 0);
    if (c == 0) {
        close(p[0]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        _exit(12);
    }
    close(p[1]);
    struct child_info ci = {0, 0};
    (void)read_all(p[0], &ci, sizeof(ci));
    close(p[0]);
    pid_t pv = getpid();
    printf("clone parent_vpid=%d return=%d child_vpid=%d child_vppid=%d match=%d ppid_ok=%d\n",
           (int)pv, (int)c, (int)ci.vpid, (int)ci.vppid,
           c == ci.vpid ? 1 : 0, ci.vppid == pv ? 1 : 0);
    int st = 0;
    errno = 0;
    pid_t w = waitpid(ci.vpid, &st, 0);
    int e = errno;
    printf("clone_wait child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w != ci.vpid) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }
#else
    printf("clone unsupported\n");
#endif
    return 0;
}

static int mode_raw_fork(void) {
#ifdef SYS_fork
    int p[2];
    if (pipe(p) != 0) return 2;
    pid_t c = (pid_t)syscall(SYS_fork);
    if (c == 0) {
        close(p[0]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        _exit(17);
    }
    close(p[1]);
    struct child_info ci = {0, 0};
    (void)read_all(p[0], &ci, sizeof(ci));
    close(p[0]);
    pid_t pv = getpid();
    printf("rawfork parent_vpid=%d return=%d child_vpid=%d child_vppid=%d match=%d ppid_ok=%d\n",
           (int)pv, (int)c, (int)ci.vpid, (int)ci.vppid,
           c == ci.vpid ? 1 : 0, ci.vppid == pv ? 1 : 0);
    int st = 0;
    errno = 0;
    pid_t w = waitpid(ci.vpid, &st, 0);
    int e = errno;
    printf("rawfork_wait child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w != ci.vpid) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }
#else
    printf("rawfork unsupported\n");
#endif
    return 0;
}

static int mode_wait(void) {
    struct child_info ci = {0, 0};

    pid_t c = fork_report_child(7, &ci);
    int st = 0;
    errno = 0;
    pid_t w = waitpid(ci.vpid, &st, 0);
    int e = errno;
    printf("waitpid_vpid child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w != ci.vpid) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }

    c = fork_report_child(9, &ci);
    st = 0;
    errno = 0;
    w = waitpid(-1, &st, 0);
    e = errno;
    printf("waitpid_any child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w <= 0) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }

    c = fork_report_child(8, &ci);
    st = 0;
    errno = 0;
    w = waitpid(0, &st, 0);
    e = errno;
    printf("waitpid_zero child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w <= 0) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }

    c = fork_report_child(20, &ci);
    st = 0;
    errno = 0;
    w = wait(&st);
    e = errno;
    printf("wait_libc child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w <= 0) {
        int stw = 0;
        (void)waitpid(c, &stw, 0);
    }

    int ig[2], gg[2];
    if (pipe(ig) != 0 || pipe(gg) != 0) return 3;
    c = fork();
    if (c == 0) {
        close(ig[0]);
        close(gg[1]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(ig[1], &mine, sizeof(mine));
        close(ig[1]);
        char ch;
        (void)!read(gg[0], &ch, 1);
        close(gg[0]);
        _exit(3);
    }
    close(ig[1]);
    close(gg[0]);
    ci.vpid = -1;
    ci.vppid = -1;
    (void)read_all(ig[0], &ci, sizeof(ci));
    close(ig[0]);
    st = 0;
    errno = 0;
    pid_t w1 = waitpid(ci.vpid, &st, WNOHANG);
    int e1 = errno;
    printf("wait_nohang_before child_vpid=%d ret=%d errno=%d\n",
           (int)ci.vpid, (int)w1, e1);
    char go = 'x';
    (void)!write(gg[1], &go, 1);
    close(gg[1]);
    int st2 = 0;
    errno = 0;
    pid_t w2 = waitpid(ci.vpid, &st2, 0);
    int e2 = errno;
    printf("wait_nohang_after child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w2, e2, w2 == ci.vpid ? 1 : 0, status_code(st2));
    if (w2 != ci.vpid) {
        int st3 = 0;
        (void)waitpid(c, &st3, 0);
    }

    c = fork_report_child(5, &ci);
    st = 0;
    errno = 0;
    long wr = syscall(SYS_wait4, ci.vpid, &st, 0, NULL);
    e = errno;
    printf("wait4_vpid child_vpid=%d ret=%ld errno=%d match=%d code=%d\n",
           (int)ci.vpid, wr, e, wr == ci.vpid ? 1 : 0, status_code(st));
    if (wr != ci.vpid) {
        int st4 = 0;
        (void)waitpid(c, &st4, 0);
    }

    c = fork_report_child(15, &ci);
    st = 0;
    errno = 0;
    wr = syscall(SYS_wait4, -1, &st, 0, NULL);
    e = errno;
    printf("wait4_any child_vpid=%d ret=%ld errno=%d match=%d code=%d\n",
           (int)ci.vpid, wr, e, wr == ci.vpid ? 1 : 0, status_code(st));
    if (wr <= 0) {
        int st5 = 0;
        (void)waitpid(c, &st5, 0);
    }

    c = fork_report_child(19, &ci);
    st = 0;
    errno = 0;
    w = wait4(ci.vpid, &st, 0, NULL);
    e = errno;
    printf("wait4_libc child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           (int)ci.vpid, (int)w, e, w == ci.vpid ? 1 : 0, status_code(st));
    if (w != ci.vpid) {
        int st5 = 0;
        (void)waitpid(c, &st5, 0);
    }

    c = fork_report_child(4, &ci);
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    errno = 0;
    int ir = waitid(P_PID, ci.vpid, &si, WEXITED);
    e = errno;
    printf("waitid_vpid child_vpid=%d ret=%d errno=%d matchpid=%d code=%d status=%d\n",
           (int)ci.vpid, ir, e, si.si_pid == ci.vpid ? 1 : 0, si.si_code, si.si_status);
    if (ir != 0) {
        int st6 = 0;
        (void)waitpid(c, &st6, 0);
    }

    c = fork_report_child(6, &ci);
    memset(&si, 0, sizeof(si));
    errno = 0;
    long isr = syscall(SYS_waitid, P_PID, ci.vpid, &si, WEXITED, NULL);
    e = errno;
    printf("waitid_sys child_vpid=%d ret=%ld errno=%d matchpid=%d code=%d status=%d\n",
           (int)ci.vpid, isr, e, si.si_pid == ci.vpid ? 1 : 0, si.si_code, si.si_status);
    if (isr != 0) {
        int st7 = 0;
        (void)waitpid(c, &st7, 0);
    }

    c = fork_report_child(13, &ci);
    memset(&si, 0, sizeof(si));
    errno = 0;
    ir = waitid(P_PID, ci.vpid, &si, WEXITED | WNOWAIT);
    int e_now = errno;
    int now_pid = si.si_pid;
    int st8 = 0;
    errno = 0;
    w = waitpid(ci.vpid, &st8, 0);
    int e_after = errno;
    printf("waitid_nowait child_vpid=%d ret=%d errno=%d matchpid=%d wait_ret=%d wait_errno=%d wait_match=%d code=%d\n",
           (int)ci.vpid, ir, e_now, now_pid == ci.vpid ? 1 : 0,
           (int)w, e_after, w == ci.vpid ? 1 : 0, status_code(st8));
    if (ir != 0 || w != ci.vpid) {
        int st9 = 0;
        (void)waitpid(c, &st9, 0);
    }

    c = fork_report_child(14, &ci);
    memset(&si, 0, sizeof(si));
    errno = 0;
    ir = waitid(P_ALL, 0, &si, WEXITED);
    e = errno;
    printf("waitid_all child_vpid=%d ret=%d errno=%d matchpid=%d code=%d status=%d\n",
           (int)ci.vpid, ir, e, si.si_pid == ci.vpid ? 1 : 0, si.si_code, si.si_status);
    if (ir != 0) {
        int st10 = 0;
        (void)waitpid(c, &st10, 0);
    }

    errno = 0;
    w = waitpid(ci.vpid, &st, 0);
    e = errno;
    printf("waitpid_reaped child_vpid=%d ret=%d errno=%d\n", (int)ci.vpid, (int)w, e);

    c = fork_report_child(16, &ci);
    errno = 0;
    isr = syscall(SYS_waitid, P_PID, ci.vpid, (void *)1, WEXITED, NULL);
    e = errno;
    printf("waitid_badptr child_vpid=%d ret=%ld errno=%d\n", (int)ci.vpid, isr, e);
    {
        int st11 = 0;
        (void)waitpid(c, &st11, 0);
    }

    c = fork_report_child(16, &ci);
    errno = 0;
    ir = waitid(P_PID, ci.vpid, (siginfo_t *)1, WEXITED);
    e = errno;
    printf("waitid_libc_badptr child_vpid=%d ret=%d errno=%d\n", (int)ci.vpid, ir, e);
    {
        int st12 = 0;
        (void)waitpid(c, &st12, 0);
    }

    return 0;
}

static int mode_system(void) {
    errno = 0;
    int r0 = system("exit 0");
    int e0 = errno;
    printf("system_zero rc=%d errno=%d exited=%d code=%d\n",
           r0, e0, WIFEXITED(r0) ? 1 : 0, WIFEXITED(r0) ? WEXITSTATUS(r0) : -1);
    errno = 0;
    int r7 = system("exit 7");
    int e7 = errno;
    printf("system_seven rc=%d errno=%d exited=%d code=%d\n",
           r7, e7, WIFEXITED(r7) ? 1 : 0, WIFEXITED(r7) ? WEXITSTATUS(r7) : -1);
    return 0;
}

static int mode_real_handle(void) {
    pid_t pv = getpid();
    struct real_child_info ci;
    int st = 0;
    (void)fork_report_real_child(31, &ci);
    errno = 0;
    pid_t w = waitpid(ci.real_pid, &st, 0);
    int e = errno;
    printf("wait_real_pid parent_vpid=%d virtual_pid=%d real_pid=%d ret=%d errno=%d match_real=%d is_virtual=%d code=%d\n",
           (int)pv, (int)ci.vpid, (int)ci.real_pid, (int)w, e,
           w == ci.real_pid ? 1 : 0, w == ci.vpid ? 1 : 0, status_code(st));
    if (w != ci.real_pid) {
        int st2 = 0;
        (void)waitpid(ci.vpid, &st2, 0);
    }

    (void)fork_report_real_child(32, &ci);
    st = 0;
    errno = 0;
    long wr = syscall(SYS_wait4, ci.real_pid, &st, 0, NULL);
    e = errno;
    printf("wait_real_sys parent_vpid=%d virtual_pid=%d real_pid=%d ret=%ld errno=%d match_real=%d is_virtual=%d code=%d\n",
           (int)pv, (int)ci.vpid, (int)ci.real_pid, wr, e,
           wr == ci.real_pid ? 1 : 0, wr == ci.vpid ? 1 : 0, status_code(st));
    if (wr != ci.real_pid) {
        int st2 = 0;
        (void)waitpid(ci.vpid, &st2, 0);
    }

    (void)fork_report_real_child(33, &ci);
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    errno = 0;
    int ir = waitid(P_PID, ci.real_pid, &si, WEXITED);
    e = errno;
    printf("wait_real_waitid parent_vpid=%d virtual_pid=%d real_pid=%d ret=%d errno=%d si_pid=%d match_real=%d is_virtual=%d code=%d status=%d\n",
           (int)pv, (int)ci.vpid, (int)ci.real_pid, ir, e, (int)si.si_pid,
           si.si_pid == ci.real_pid ? 1 : 0, si.si_pid == ci.vpid ? 1 : 0,
           si.si_code, si.si_status);
    if (ir != 0) {
        int st2 = 0;
        (void)waitpid(ci.vpid, &st2, 0);
    }
    return 0;
}

static int mode_spawn(int argc, char **argv) {
    int p[2];
    if (pipe(p) != 0) return 2;
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addclose(&fa, p[0]);
    posix_spawn_file_actions_adddup2(&fa, p[1], STDOUT_FILENO);
    posix_spawn_file_actions_addclose(&fa, p[1]);
    char *cargv[] = { argv[0], "--child", NULL };
    pid_t c = -1;
    errno = 0;
    int rc = posix_spawn(&c, argv[0], &fa, NULL, cargv, environ);
    int e = errno;
    posix_spawn_file_actions_destroy(&fa);
    close(p[1]);
    char buf[256];
    memset(buf, 0, sizeof(buf));
    ssize_t n = read(p[0], buf, sizeof(buf) - 1);
    close(p[0]);
    if (n < 0) n = 0;
    buf[n] = '\0';
    int cv = -1, cpp = -1;
    (void)sscanf(buf, "child_vpid=%d child_vppid=%d", &cv, &cpp);
    pid_t pv = getpid();
    printf("spawn rc=%d errno=%d return=%d child_vpid=%d child_vppid=%d match=%d ppid_ok=%d\n",
           rc, e, (int)c, cv, cpp, c == cv ? 1 : 0, cpp == pv ? 1 : 0);
    int st = 0;
    errno = 0;
    pid_t w = waitpid(cv, &st, 0);
    int we = errno;
    printf("spawn_wait child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           cv, (int)w, we, w == cv ? 1 : 0, status_code(st));
    if (w != cv) {
        int st2 = 0;
        (void)waitpid(c, &st2, 0);
    }

    char exe[PATH_MAX];
    ssize_t el = readlink("/proc/self/exe", exe, sizeof(exe) - 1);
    if (el <= 0) {
        printf("spawnp unavailable\n");
        return 0;
    }
    exe[el] = '\0';
    char *slash = strrchr(exe, '/');
    if (!slash) {
        printf("spawnp unavailable\n");
        return 0;
    }
    *slash = '\0';
    const char *base = slash + 1;
    const char *old_path = getenv("PATH");
    char new_path[PATH_MAX * 2 + 32];
    snprintf(new_path, sizeof(new_path), "%s:%s", exe, old_path ? old_path : "");
    setenv("PATH", new_path, 1);

    if (pipe(p) != 0) return 2;
    posix_spawn_file_actions_t fa2;
    posix_spawn_file_actions_init(&fa2);
    posix_spawn_file_actions_addclose(&fa2, p[0]);
    posix_spawn_file_actions_adddup2(&fa2, p[1], STDOUT_FILENO);
    posix_spawn_file_actions_addclose(&fa2, p[1]);
    char *cargv2[] = { (char *)base, "--child", NULL };
    pid_t c2 = -1;
    errno = 0;
    rc = posix_spawnp(&c2, base, &fa2, NULL, cargv2, environ);
    e = errno;
    posix_spawn_file_actions_destroy(&fa2);
    close(p[1]);
    memset(buf, 0, sizeof(buf));
    n = read(p[0], buf, sizeof(buf) - 1);
    close(p[0]);
    if (n < 0) n = 0;
    buf[n] = '\0';
    cv = -1;
    cpp = -1;
    (void)sscanf(buf, "child_vpid=%d child_vppid=%d", &cv, &cpp);
    printf("spawnp rc=%d errno=%d return=%d child_vpid=%d child_vppid=%d match=%d ppid_ok=%d\n",
           rc, e, (int)c2, cv, cpp, c2 == cv ? 1 : 0, cpp == pv ? 1 : 0);
    st = 0;
    errno = 0;
    w = waitpid(cv, &st, 0);
    we = errno;
    printf("spawnp_wait child_vpid=%d ret=%d errno=%d match=%d code=%d\n",
           cv, (int)w, we, w == cv ? 1 : 0, status_code(st));
    if (w != cv) {
        int st2 = 0;
        (void)waitpid(c2, &st2, 0);
    }
    return 0;
}

static int mode_waitid_pgid0(void) {
    struct child_info ci = {0, 0};
    pid_t c = fork_report_child(37, &ci);
    if (c < 0) return 2;
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    errno = 0;
    int r = waitid(P_PGID, 0, &si, WEXITED);
    int e = errno;
    printf("waitidpgid0 cvpid=%d ret=%d errno=%d sipid=%d match=%d code=%d status=%d\n",
           (int)ci.vpid, r, e, (int)si.si_pid, si.si_pid == ci.vpid ? 1 : 0,
           (int)si.si_code, (int)si.si_status);
    if (r != 0) {
        int st = 0;
        (void)waitpid(ci.vpid, &st, 0);
    }
    return 0;
}

static int mode_pgid_joined(void) {
    int pa[2], ga[2], pb[2], gb[2];
    if (pipe(pa) != 0 || pipe(ga) != 0 || pipe(pb) != 0 || pipe(gb) != 0) return 2;
    pid_t a = fork();
    if (a == 0) {
        close(pa[0]);
        close(ga[1]);
        struct group_child_info mine = { getpid(), getppid(), real_host_self_pid() };
        (void)!write_all(pa[1], &mine, sizeof(mine));
        close(pa[1]);
        char ch;
        (void)!read(ga[0], &ch, 1);
        close(ga[0]);
        _exit(31);
    }
    close(pa[1]);
    close(ga[0]);
    struct group_child_info ca;
    memset(&ca, 0, sizeof(ca));
    (void)read_all(pa[0], &ca, sizeof(ca));
    close(pa[0]);
    pid_t b = fork();
    if (b == 0) {
        close(pb[0]);
        close(gb[1]);
        struct group_child_info mine = { getpid(), getppid(), real_host_self_pid() };
        (void)!write_all(pb[1], &mine, sizeof(mine));
        close(pb[1]);
        char ch;
        (void)!read(gb[0], &ch, 1);
        close(gb[0]);
        _exit(32);
    }
    close(pb[1]);
    close(gb[0]);
    struct group_child_info cb;
    memset(&cb, 0, sizeof(cb));
    (void)read_all(pb[0], &cb, sizeof(cb));
    close(pb[0]);
    errno = 0;
    int as = setpgid(ca.vpid, ca.vpid);
    int ae = errno;
    errno = 0;
    int bs = setpgid(cb.vpid, ca.vpid);
    int be = errno;
    errno = 0;
    pid_t pga = getpgid(ca.vpid);
    int pgae = errno;
    errno = 0;
    pid_t pgb = getpgid(cb.vpid);
    int pgbe = errno;
    errno = 0;
    pid_t pgb_real = getpgid(cb.real_pid);
    int pgbre = errno;
    errno = 0;
    pid_t pga_real = getpgid(ca.real_pid);
    int pgare = errno;
    errno = 0;
    pid_t curpg = getpgid(cb.vpid);
    int bself = setpgid(cb.vpid, curpg);
    int bse = errno;
    printf("pgid_joined a_vpid=%d b_vpid=%d a_set=%d a_errno=%d b_set=%d b_errno=%d pga=%d pgae=%d pgb=%d pgbe=%d pgb_real=%d pgbre=%d pga_real=%d pgare=%d b_self=%d b_self_errno=%d\n",
           (int)ca.vpid, (int)cb.vpid, as, ae, bs, be, (int)pga, pgae, (int)pgb,
           pgbe, (int)pgb_real, pgbre, (int)pga_real, pgare, bself, bse);
    char go = 'x';
    (void)!write(ga[1], &go, 1);
    close(ga[1]);
    (void)!write(gb[1], &go, 1);
    close(gb[1]);
    int st = 0;
    (void)waitpid(ca.vpid, &st, 0);
    (void)waitpid(cb.vpid, &st, 0);
    return 0;
}

static int mode_pgid_reaped(void) {
    int ga[2], gb[2], pb[2], gc[2], pc[2];
    if (pipe(ga) != 0 || pipe(gb) != 0 || pipe(pb) != 0 || pipe(gc) != 0 || pipe(pc) != 0) {
        return 2;
    }
    pid_t a = fork();
    if (a == 0) {
        close(ga[1]);
        close(gb[0]);
        close(gb[1]);
        close(pb[0]);
        close(pb[1]);
        close(gc[0]);
        close(gc[1]);
        close(pc[0]);
        close(pc[1]);
        char ch;
        (void)!read(ga[0], &ch, 1);
        close(ga[0]);
        _exit(30);
    }
    close(ga[0]);
    pid_t b = fork();
    if (b == 0) {
        close(gb[1]);
        close(ga[1]);
        close(pb[0]);
        struct group_child_info mine = { getpid(), getppid(), real_host_self_pid() };
        (void)!write_all(pb[1], &mine, sizeof(mine));
        close(pb[1]);
        close(gc[0]);
        close(gc[1]);
        close(pc[0]);
        close(pc[1]);
        char ch;
        (void)!read(gb[0], &ch, 1);
        close(gb[0]);
        _exit(34);
    }
    close(gb[0]);
    close(pb[1]);
    struct group_child_info cb;
    memset(&cb, 0, sizeof(cb));
    (void)read_all(pb[0], &cb, sizeof(cb));
    close(pb[0]);
    errno = 0;
    int as = setpgid(a, a);
    int ae = errno;
    errno = 0;
    int bs = setpgid(cb.vpid, a);
    int be = errno;
    char go = 'x';
    (void)!write(ga[1], &go, 1);
    close(ga[1]);
    int st = 0;
    errno = 0;
    pid_t aw = waitpid(a, &st, 0);
    int awe = errno;
    // Leader A is reaped; B still lives in group A.
    pid_t c = fork();
    if (c == 0) {
        close(gc[1]);
        close(gb[1]);
        close(pc[0]);
        struct group_child_info mine = { getpid(), getppid(), real_host_self_pid() };
        (void)!write_all(pc[1], &mine, sizeof(mine));
        close(pc[1]);
        char ch;
        (void)!read(gc[0], &ch, 1);
        close(gc[0]);
        _exit(35);
    }
    close(gc[0]);
    close(pc[1]);
    struct group_child_info cc;
    memset(&cc, 0, sizeof(cc));
    (void)read_all(pc[0], &cc, sizeof(cc));
    close(pc[0]);
    errno = 0;
    int cs = setpgid(cc.vpid, a);
    int cse = errno;
    errno = 0;
    pid_t pgb = getpgid(cb.vpid);
    int pgbe = errno;
    errno = 0;
    pid_t pgc = getpgid(cc.vpid);
    int pgce = errno;
    errno = 0;
    int kn = kill(-a, 0);
    int kne = errno;
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    errno = 0;
    pid_t wn = waitpid(-a, &st, WNOHANG);
    int wne = errno;
    (void)!write(gb[1], &go, 1);
    close(gb[1]);
    memset(&si, 0, sizeof(si));
    errno = 0;
    int wir = waitid(P_PGID, (id_t)a, &si, WEXITED);
    int wie = errno;
    (void)!write(gc[1], &go, 1);
    close(gc[1]);
    int st4 = 0;
    errno = 0;
    long w4 = syscall(SYS_wait4, -a, &st4, 0, NULL);
    int w4e = errno;
    errno = 0;
    int kd = kill(-a, 0);
    int kde = errno;
    printf("pgid_reaped a_vpid=%d b_vpid=%d c_vpid=%d a_set=%d a_errno=%d b_set=%d b_errno=%d a_wait=%d a_wait_errno=%d c_set=%d c_set_errno=%d pgid_b=%d pgid_b_errno=%d pgid_c=%d pgid_c_errno=%d kill_neg=%d kill_errno=%d nohang=%d nohang_errno=%d waitid_ret=%d waitid_errno=%d waitid_sipid=%d waitid_match=%d waitid_code=%d waitid_status=%d wait4_ret=%ld wait4_errno=%d wait4_match=%d wait4_status=%d kill_dead=%d kill_dead_errno=%d\n",
           (int)a, (int)cb.vpid, (int)cc.vpid, as, ae, bs, be, (int)aw, awe, cs, cse,
           (int)pgb, pgbe, (int)pgc, pgce, kn, kne, (int)wn, wne, wir, wie,
           (int)si.si_pid, si.si_pid == cb.vpid ? 1 : 0, (int)si.si_code, (int)si.si_status,
           w4, w4e, w4 == cc.vpid ? 1 : 0, status_code(st4), kd, kde);
    return 0;
}

static int mode_vfork_fail_exec(void) {
    pid_t c = vfork();
    if (c == 0) {
        char *cargv[] = { (char *)"/nonexistent_tear_vfork_fail_xyz", NULL };
        execve(cargv[0], cargv, environ);
        _exit(77);
    }
    pid_t pv = getpid();
    int st = 0;
    errno = 0;
    pid_t w = waitpid(c, &st, 0);
    int we = errno;
    int p[2];
    if (pipe(p) != 0) return 2;
    pid_t next = fork();
    if (next == 0) {
        close(p[0]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        _exit(0);
    }
    close(p[1]);
    struct child_info ci = {0, 0};
    (void)read_all(p[0], &ci, sizeof(ci));
    close(p[0]);
    int st2 = 0;
    (void)waitpid(next, &st2, 0);
    printf("vforkfailexec parent_vpid=%d ret_positive=%d ret_is_4243=%d wait_match=%d wait_errno=%d code=%d next_vpid=%d match_return=%d\n",
           (int)pv, c > 0 ? 1 : 0, c == 4243 ? 1 : 0, w == c ? 1 : 0, we,
           status_code(st), (int)ci.vpid, next == ci.vpid ? 1 : 0);
    return 0;
}

static int mode_spawn_fail(void) {
    pid_t c = -1;
    char *cargv[] = { (char *)"/nonexistent_tear_spawn_fail_xyz", NULL };
    int rc = posix_spawn(&c, "/nonexistent_tear_spawn_fail_xyz", NULL, NULL, cargv, environ);
    pid_t c2 = -1;
    char *cargv2[] = { (char *)"tear_no_such_binary_xyz", NULL };
    int rc2 = posix_spawnp(&c2, "tear_no_such_binary_xyz", NULL, NULL, cargv2, environ);
    int st = 0;
    errno = 0;
    pid_t any = waitpid(-1, &st, WNOHANG);
    int anye = errno;
    int lp[2];
    if (pipe(lp) != 0) return 2;
    pid_t last = fork();
    if (last == 0) {
        close(lp[0]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(lp[1], &mine, sizeof(mine));
        close(lp[1]);
        _exit(0);
    }
    close(lp[1]);
    struct child_info ci = {0, 0};
    (void)read_all(lp[0], &ci, sizeof(ci));
    close(lp[0]);
    int st2 = 0;
    (void)waitpid(last, &st2, 0);
    printf("spawnfail rc=%d pid0=%d rc2=%d pid20=%d any=%d any_errno=%d next_vpid=%d last_match=%d\n",
           rc, c == -1 ? 1 : 0, rc2, c2 == -1 ? 1 : 0, (int)any, anye,
           (int)ci.vpid, last == ci.vpid ? 1 : 0);
    return 0;
}

static int mode_sigchld_delayed(void) {
    sigset_t block, oldmask, waitmask;
    sigemptyset(&block);
    sigaddset(&block, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &block, &oldmask) != 0) return 2;
    waitmask = oldmask;
    sigdelset(&waitmask, SIGCHLD);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = chld_info_handler;
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGCHLD, &sa, NULL) != 0) return 3;

    struct child_info ci1 = {0, 0};
    (void)fork_report_child(41, &ci1);
    int st = 0;
    (void)waitpid(ci1.vpid, &st, 0);
    errno = 0;
    pid_t pg1 = getpgid(ci1.vpid);
    int pg1e = errno;
    g_chld_calls = 0;
    g_chld_pid = 0;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    int calls1 = (int)g_chld_calls;
    int hpid1 = (int)g_chld_pid;
    int match1 = (hpid1 == ci1.vpid) ? 1 : 0;

    sigprocmask(SIG_BLOCK, &block, NULL);
    struct child_info ci2 = {0, 0};
    (void)fork_report_child(42, &ci2);
    (void)waitpid(ci2.vpid, &st, 0);
    errno = 0;
    pid_t pg2 = getpgid(ci2.vpid);
    int pg2e = errno;
    g_chld_calls = 0;
    g_chld_pid = 0;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    int calls2 = (int)g_chld_calls;
    int hpid2 = (int)g_chld_pid;
    int match2 = (hpid2 == ci2.vpid) ? 1 : 0;

    sigprocmask(SIG_BLOCK, &block, NULL);
    struct child_info ci3 = {0, 0};
    (void)fork_report_child(43, &ci3);
    (void)waitpid(ci3.vpid, &st, 0);
    errno = 0;
    pid_t pg3 = getpgid(ci3.vpid);
    int pg3e = errno;
    struct child_info ci4 = {0, 0};
    (void)fork_report_child(44, &ci4);
    (void)waitpid(ci4.vpid, &st, 0);
    errno = 0;
    pid_t pg4 = getpgid(ci4.vpid);
    int pg4e = errno;
    g_chld_calls = 0;
    g_chld_pid = 0;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    int calls_reuse = (int)g_chld_calls;
    int hpid_reuse = (int)g_chld_pid;
    int reuse_virtual = (hpid_reuse == ci3.vpid || hpid_reuse == ci4.vpid) ? 1 : 0;
    printf("sigchlddelayed c1_vpid=%d pg1=%d pg1_errno=%d calls1=%d hpid1=%d match1=%d c2_vpid=%d pg2=%d pg2_errno=%d calls2=%d hpid2=%d match2=%d c3_vpid=%d pg3=%d pg3_errno=%d c4_vpid=%d pg4=%d pg4_errno=%d reuse_calls=%d reuse_virtual=%d\n",
           (int)ci1.vpid, (int)pg1, pg1e, calls1, hpid1, match1,
           (int)ci2.vpid, (int)pg2, pg2e, calls2, hpid2, match2,
           (int)ci3.vpid, (int)pg3, pg3e, (int)ci4.vpid, (int)pg4, pg4e,
           calls_reuse, reuse_virtual);
    sigprocmask(SIG_SETMASK, &oldmask, NULL);
    return 0;
}

static int mode_sigchld_concurrent(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = chld_info_handler;
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&sa.sa_mask);
    sigaddset(&sa.sa_mask, SIGUSR1);
    if (sigaction(SIGCHLD, &sa, NULL) != 0) return 2;
    g_conc_bad = 0;
    g_conc_queries = 0;
    g_conc_stop = 0;
    pthread_t w, r1, r2, s;
    if (pthread_create(&w, NULL, conc_sigaction_writer, NULL) != 0) return 3;
    if (pthread_create(&r1, NULL, conc_sigaction_reader, NULL) != 0) return 3;
    if (pthread_create(&r2, NULL, conc_sigaction_reader, NULL) != 0) return 3;
    if (pthread_create(&s, NULL, conc_sigaction_sender, NULL) != 0) return 3;
    pthread_join(w, NULL);
    pthread_join(r1, NULL);
    pthread_join(r2, NULL);
    pthread_join(s, NULL);
    printf("sigchldconc bad=%d queries=%d\n", (int)g_conc_bad, (int)g_conc_queries);
    return 0;
}

static int mode_pgid_root(void) {
    int p[2], g[2];
    if (pipe(p) != 0 || pipe(g) != 0) return 2;
    pid_t c = fork();
    if (c == 0) {
        close(p[0]);
        close(g[1]);
        struct child_info mine = { getpid(), getppid() };
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        char ch;
        (void)!read(g[0], &ch, 1);
        close(g[0]);
        _exit(38);
    }
    close(p[1]);
    close(g[0]);
    struct child_info ci = {0, 0};
    (void)read_all(p[0], &ci, sizeof(ci));
    close(p[0]);
    pid_t parent_pg = getpgid(0);
    errno = 0;
    int sp = setpgid(ci.vpid, parent_pg);
    int spe = errno;
    errno = 0;
    pid_t pg_after_parent = getpgid(ci.vpid);
    int pagpe = errno;
    errno = 0;
    int zr = setpgid(ci.vpid, 0);
    int ze = errno;
    errno = 0;
    pid_t pg_after_zero = getpgid(ci.vpid);
    int paze = errno;
    errno = 0;
    int nr = setpgid(ci.vpid, -1);
    int ne = errno;
    char go = 'x';
    (void)!write(g[1], &go, 1);
    close(g[1]);
    int st = 0;
    (void)waitpid(ci.vpid, &st, 0);

    int p2[2], g2[2];
    if (pipe(p2) != 0 || pipe(g2) != 0) return 2;
    pid_t c2 = fork();
    if (c2 == 0) {
        close(p2[0]);
        close(g2[1]);
        struct group_root_child mine;
        memset(&mine, 0, sizeof(mine));
        mine.vpid = getpid();
        mine.selfpg = (int)getpgid(0);
        errno = 0;
        mine.join_r = setpgid(0, mine.selfpg);
        mine.join_errno = errno;
        errno = 0;
        mine.zero_r = setpgid(0, 0);
        mine.zero_errno = errno;
        mine.pg_zero = (int)getpgid(0);
        errno = 0;
        mine.back_r = setpgid(0, mine.selfpg);
        mine.back_errno = errno;
        mine.pg_back = (int)getpgid(0);
        (void)!write_all(p2[1], &mine, sizeof(mine));
        close(p2[1]);
        char ch;
        (void)!read(g2[0], &ch, 1);
        close(g2[0]);
        _exit(39);
    }
    close(p2[1]);
    close(g2[0]);
    struct group_root_child ci2;
    memset(&ci2, 0, sizeof(ci2));
    (void)read_all(p2[0], &ci2, sizeof(ci2));
    close(p2[0]);
    char go2 = 'y';
    (void)!write(g2[1], &go2, 1);
    close(g2[1]);
    (void)waitpid(ci2.vpid, &st, 0);
    printf("pgid_root parent_pgid=%d set_parent=%d set_parent_errno=%d pg_after_parent=%d pg_after_parent_errno=%d zero=%d zero_errno=%d pg_after_zero=%d pg_after_zero_errno=%d neg=%d neg_errno=%d\n",
           (int)parent_pg, sp, spe, (int)pg_after_parent, pagpe, zr, ze,
           (int)pg_after_zero, paze, nr, ne);
    printf("pgid_root_child vpid=%d selfpg=%d join_current=%d join_errno=%d zero=%d zero_errno=%d pg_zero=%d back=%d back_errno=%d pg_back=%d\n",
           (int)ci2.vpid, ci2.selfpg, ci2.join_r, ci2.join_errno, ci2.zero_r,
           ci2.zero_errno, ci2.pg_zero, ci2.back_r, ci2.back_errno, ci2.pg_back);
    return 0;
}

static int mode_pgid_member(void) {
    int pa[2], pb[2], qb[2], ga[2], gb[2];
    if (pipe(pa) != 0 || pipe(pb) != 0 || pipe(qb) != 0 || pipe(ga) != 0 || pipe(gb) != 0) {
        return 2;
    }
    pid_t a = fork();
    if (a == 0) {
        close(pa[0]);
        close(pb[0]);
        close(pb[1]);
        close(qb[0]);
        close(qb[1]);
        close(ga[1]);
        close(gb[0]);
        close(gb[1]);
        struct member_child_info mine;
        memset(&mine, 0, sizeof(mine));
        mine.vpid = getpid();
        mine.real_pid = real_host_self_pid();
        errno = 0;
        mine.set_r = setpgid(0, 0);
        mine.set_errno = errno;
        mine.pgid0 = (int)getpgid(0);
        (void)!write_all(pa[1], &mine, sizeof(mine));
        close(pa[1]);
        char ch;
        (void)!read(ga[0], &ch, 1);
        close(ga[0]);
        _exit(40);
    }
    close(pa[1]);
    close(ga[0]);
    struct member_child_info ca;
    memset(&ca, 0, sizeof(ca));
    (void)read_all(pa[0], &ca, sizeof(ca));
    close(pa[0]);

    pid_t b = fork();
    if (b == 0) {
        close(pb[0]);
        close(qb[1]);
        close(ga[1]);
        close(gb[1]);
        close(pa[0]);
        close(pa[1]);
        char ch;
        (void)!read(qb[0], &ch, 1);
        close(qb[0]);
        struct member_child_info mine;
        memset(&mine, 0, sizeof(mine));
        mine.vpid = getpid();
        mine.real_pid = real_host_self_pid();
        mine.pgid0 = (int)getpgid(0);
        (void)!write_all(pb[1], &mine, sizeof(mine));
        close(pb[1]);
        (void)!read(gb[0], &ch, 1);
        close(gb[0]);
        _exit(41);
    }
    close(pb[1]);
    close(qb[0]);
    close(gb[0]);

    errno = 0;
    int bset = setpgid(b, a);
    int bse = errno;
    char go = 'x';
    (void)!write(qb[1], &go, 1);
    close(qb[1]);
    struct member_child_info cb;
    memset(&cb, 0, sizeof(cb));
    (void)read_all(pb[0], &cb, sizeof(cb));
    close(pb[0]);
    errno = 0;
    pid_t pg_b = getpgid(b);
    int pg_be = errno;
    errno = 0;
    pid_t pg_b_real = getpgid(cb.real_pid);
    int pg_bre = errno;
    errno = 0;
    int kn = kill(-a, 0);
    int kne = errno;
    int st = 0;
    errno = 0;
    pid_t wn = waitpid(-a, &st, WNOHANG);
    int wne = errno;
    (void)!write(gb[1], &go, 1);
    close(gb[1]);
    errno = 0;
    pid_t wneg = waitpid(-a, &st, 0);
    int wnege = errno;
    (void)!write(ga[1], &go, 1);
    close(ga[1]);
    int st2 = 0;
    (void)waitpid(a, &st2, 0);
    printf("pgid_member a_vpid=%d b_vpid=%d a_set=%d a_errno=%d a_pgid0=%d b_set=%d b_errno=%d b_pgid0=%d parent_getpgid_b=%d parent_getpgid_b_errno=%d parent_getpgid_b_real=%d parent_getpgid_b_real_errno=%d kill_neg=%d kill_errno=%d nohang=%d nohang_errno=%d wait_neg=%d wait_neg_errno=%d wait_neg_match=%d wait_neg_code=%d\n",
           (int)ca.vpid, (int)cb.vpid, ca.set_r, ca.set_errno, ca.pgid0, bset, bse,
           cb.pgid0, (int)pg_b, pg_be, (int)pg_b_real, pg_bre, kn, kne, (int)wn, wne,
           (int)wneg, wnege, wneg == cb.vpid ? 1 : 0, status_code(st));
    return 0;
}

static volatile sig_atomic_t g_signal_safe_done = 0;

static void *signal_safe_watchdog(void *arg) {
    (void)arg;
    for (unsigned long long i = 0; i < 6000000000ULL; i++) {
        if (__atomic_load_n(&g_signal_safe_done, __ATOMIC_ACQUIRE)) return NULL;
        if ((i & 0xffffULL) == 0) sched_yield();
    }
    if (!__atomic_load_n(&g_signal_safe_done, __ATOMIC_ACQUIRE)) {
        (void)syscall(SYS_exit_group, 99);
    }
    return NULL;
}

static int mode_sigchld_signal_safe(void) {
    g_signal_safe_done = 0;
    pthread_t watchdog;
    if (pthread_create(&watchdog, NULL, signal_safe_watchdog, NULL) != 0) return 2;
    struct sigaction us;
    memset(&us, 0, sizeof(us));
    us.sa_handler = usr1_reentrant_handler;
    us.sa_flags = SA_RESTART;
    sigemptyset(&us.sa_mask);
    if (sigaction(SIGUSR1, &us, NULL) != 0) return 2;

    struct sigaction a, b;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    if (sigaction(SIGCHLD, &a, NULL) != 0) return 3;

    g_reentrant_bad = 0;
    g_reentrant_calls = 0;
    g_reentrant_stop = 0;
    g_sig_target = pthread_self();
    pthread_kill(g_sig_target, SIGUSR1);
    pthread_t flood;
    if (pthread_create(&flood, NULL, usr1_flood_thread, NULL) != 0) return 4;
    for (int i = 0; i < 30000; i++) {
        const struct sigaction *sa = (i & 1) ? &a : &b;
        if (sigaction(SIGCHLD, sa, NULL) != 0) {
            __atomic_add_fetch(&g_reentrant_bad, 1, __ATOMIC_RELAXED);
        }
    }
    __atomic_store_n(&g_reentrant_stop, 1, __ATOMIC_RELEASE);
    pthread_join(flood, NULL);
    int reentrant_calls = (int)__atomic_load_n(&g_reentrant_calls, __ATOMIC_RELAXED);
    int reentrant_bad = (int)__atomic_load_n(&g_reentrant_bad, __ATOMIC_RELAXED);

    volatile sig_atomic_t fstop = 0;
    pthread_t worker;
    if (pthread_create(&worker, NULL, fork_install_loop, (void *)&fstop) != 0) return 5;
    int fork_ok = 0, fork_fail = 0;
    for (int i = 0; i < 200; i++) {
        pid_t c = fork();
        if (c == 0) {
            (void)prctl(PR_SET_PDEATHSIG, SIGKILL, 0, 0, 0);
            struct sigaction q, t;
            memset(&q, 0, sizeof(q));
            memset(&t, 0, sizeof(t));
            t.sa_sigaction = chld_info_handler;
            t.sa_flags = SA_SIGINFO | SA_RESTART;
            sigemptyset(&t.sa_mask);
            sigaddset(&t.sa_mask, SIGUSR1);
            if (sigaction(SIGCHLD, NULL, &q) == 0 &&
                sigaction(SIGCHLD, &t, NULL) == 0) {
                _exit(0);
            }
            _exit(2);
        }
        if (c > 0) {
            int st = 0;
            if (waitpid(c, &st, 0) == c && WIFEXITED(st) && WEXITSTATUS(st) == 0) {
                fork_ok++;
            } else {
                fork_fail++;
            }
        } else {
            fork_fail++;
        }
    }
    __atomic_store_n(&fstop, 1, __ATOMIC_RELEASE);
    pthread_join(worker, NULL);
    __atomic_store_n(&g_signal_safe_done, 1, __ATOMIC_RELEASE);
    pthread_join(watchdog, NULL);
    printf("sigchldsignalsafe reentrant_nonzero=%d reentrant_bad=%d fork_ok=%d fork_fail=%d\n",
           reentrant_calls > 0 ? 1 : 0, reentrant_bad, fork_ok, fork_fail);
    return 0;
}

static int mode_sigchld_many(void) {
    (void)getpid();
    sigset_t block, oldmask, waitmask;
    sigemptyset(&block);
    sigaddset(&block, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &block, &oldmask) != 0) return 2;
    waitmask = oldmask;
    sigdelset(&waitmask, SIGCHLD);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = chld_info_handler;
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGCHLD, &sa, NULL) != 0) return 3;

    pid_t first_real = 0, first_vpid = 0;
    int completed = 0;
    for (int i = 0; i < 140; i++) {
        struct child_info ci = {0, 0};
        pid_t real = 0;
        if (spawn_clone_report_child(0, &ci, &real) < 0) return 4;
        int st = 0;
        if (waitpid(real, &st, 0) != real) return 5;
        if (i == 0) {
            first_real = real;
            first_vpid = ci.vpid;
        }
        errno = 0;
        (void)getpgid(ci.vpid);
        completed++;
    }
    siginfo_t tmp;
    struct timespec zero = {0, 0};
    while (sigtimedwait(&block, &tmp, &zero) == SIGCHLD) {}
    pid_t self_real = real_host_self_pid();
    if (self_real <= 0 || first_real <= 0) return 6;
    siginfo_t fake;
    memset(&fake, 0, sizeof(fake));
    fake.si_signo = SIGCHLD;
    fake.si_code = CLD_EXITED;
    fake.si_pid = first_real;
    fake.si_uid = getuid();
    fake.si_status = 0;
    if (syscall(SYS_rt_sigqueueinfo, self_real, SIGCHLD, &fake) != 0) return 7;
    g_chld_calls = 0;
    g_chld_pid = 0;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    printf("sigchldmany count=%d first_vpid=%d hpid=%d match=%d calls=%d\n",
           completed, (int)first_vpid, (int)g_chld_pid,
           g_chld_pid == first_vpid ? 1 : 0, (int)g_chld_calls);
    sigprocmask(SIG_SETMASK, &oldmask, NULL);
    return 0;
}

static int mode_sigchld_reuse_live(void) {
    (void)getpid();
    sigset_t block, oldmask, waitmask;
    sigemptyset(&block);
    sigaddset(&block, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &block, &oldmask) != 0) return 2;
    waitmask = oldmask;
    sigdelset(&waitmask, SIGCHLD);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = chld_info_handler;
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGCHLD, &sa, NULL) != 0) return 3;
    pid_t self_real = real_host_self_pid();
    pid_t parent_real = real_host_parent_pid();
    if (self_real <= 0 || parent_real <= 0) return 4;

    siginfo_t fake;
    memset(&fake, 0, sizeof(fake));
    fake.si_signo = SIGCHLD;
    fake.si_code = CLD_EXITED;
    fake.si_pid = parent_real;
    fake.si_uid = getuid();
    fake.si_status = 7;
    if (syscall(SYS_rt_sigqueueinfo, self_real, SIGCHLD, &fake) != 0) return 5;
    g_chld_calls = 0;
    g_chld_pid = 0;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    int hpid_exit = (int)g_chld_pid;

    sigprocmask(SIG_BLOCK, &block, NULL);
    memset(&fake, 0, sizeof(fake));
    fake.si_signo = SIGCHLD;
    fake.si_code = CLD_CONTINUED;
    fake.si_pid = parent_real;
    fake.si_uid = getuid();
    fake.si_status = 0;
    if (syscall(SYS_rt_sigqueueinfo, self_real, SIGCHLD, &fake) != 0) return 6;
    g_chld_calls = 0;
    g_chld_pid = 0;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    int hpid_cont = (int)g_chld_pid;
    printf("sigchldreuselive parent_real_found=1 hpid_exit=%d match_old=%d hpid_cont=%d match_live=%d\n",
           hpid_exit, hpid_exit == 4243 ? 1 : 0, hpid_cont, hpid_cont == 4244 ? 1 : 0);
    sigprocmask(SIG_SETMASK, &oldmask, NULL);
    return 0;
}

static int mode_fork_fail(void) {
    (void)getpid();
    struct rlimit old, lim;
    if (getrlimit(RLIMIT_NPROC, &old) != 0) return 2;
    lim = old;
    lim.rlim_cur = 1;
    if (lim.rlim_max != RLIM_INFINITY && lim.rlim_cur > lim.rlim_max) lim.rlim_cur = lim.rlim_max;
    if (setrlimit(RLIMIT_NPROC, &lim) != 0) return 3;
    errno = 0;
    pid_t f = fork();
    int fe = errno;
    if (f > 0) {
        int st = 0;
        (void)waitpid(f, &st, 0);
    }
    errno = 0;
    long cl = (long)syscall(SYS_clone, SIGCHLD, 0, 0, 0, 0);
    int ce = errno;
    if (cl > 0) {
        int st = 0;
        (void)waitpid((pid_t)cl, &st, 0);
    }
    if (setrlimit(RLIMIT_NPROC, &old) != 0) return 4;
    struct child_info ci = {0, 0};
    pid_t nxt = fork_report_child(0, &ci);
    int st = 0;
    if (nxt > 0) (void)waitpid(nxt, &st, 0);
    printf("forkfail fork_ret=%d fork_errno=%d clone_ret=%ld clone_errno=%d next_vpid=%d next_match=%d\n",
           (int)f, fe, cl, ce, (int)ci.vpid, nxt == ci.vpid ? 1 : 0);
    return 0;
}

struct setsid_report {
    pid_t setsid_ret;
    int setsid_errno;
    pid_t vpid;
    pid_t b_vpid;
    int pgid0;
    int sid0;
};

static int mode_setsid_group(void) {
    (void)prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
    int p[2], gate[2];
    if (pipe(p) != 0 || pipe(gate) != 0) return 2;
    pid_t a = fork();
    if (a == 0) {
        close(p[0]);
        close(gate[1]);
        struct setsid_report rep;
        memset(&rep, 0, sizeof(rep));
        errno = 0;
        rep.setsid_ret = setsid();
        rep.setsid_errno = errno;
        rep.vpid = getpid();
        rep.pgid0 = (int)getpgid(0);
        rep.sid0 = (int)getsid(0);
        pid_t b = fork();
        if (b == 0) {
            close(p[1]);
            char ch;
            (void)!read(gate[0], &ch, 1);
            close(gate[0]);
            _exit(45);
        }
        rep.b_vpid = b;
        (void)!write_all(p[1], &rep, sizeof(rep));
        close(p[1]);
        close(gate[0]);
        _exit(0);
    }
    close(p[1]);
    close(gate[0]);
    struct setsid_report rep;
    memset(&rep, 0, sizeof(rep));
    (void)read_all(p[0], &rep, sizeof(rep));
    close(p[0]);
    int st = 0;
    errno = 0;
    pid_t aw = waitpid(a, &st, 0);
    int awe = errno;
    errno = 0;
    pid_t pgb = getpgid(rep.b_vpid);
    int pgbe = errno;
    errno = 0;
    pid_t sgb = getsid(rep.b_vpid);
    int sgbe = errno;
    errno = 0;
    int kn = kill(-a, 0);
    int kne = errno;
    int sts = 0;
    errno = 0;
    pid_t wn = waitpid(-a, &sts, WNOHANG);
    int wne = errno;
    char go = 'x';
    (void)!write(gate[1], &go, 1);
    close(gate[1]);
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    errno = 0;
    int wir = waitid(P_PGID, (id_t)a, &si, WEXITED);
    int wie = errno;
    errno = 0;
    int kd = kill(-a, 0);
    int kde = errno;
    printf("setsidgroup a_vpid=%d b_vpid=%d setsid_ret=%d setsid_errno=%d vpid=%d pgid0=%d sid0=%d a_wait=%d a_wait_errno=%d pgid_b=%d pgid_b_errno=%d sid_b=%d sid_b_errno=%d kill_neg=%d kill_errno=%d nohang=%d nohang_errno=%d waitid_ret=%d waitid_errno=%d waitid_sipid=%d waitid_match=%d waitid_status=%d kill_dead=%d kill_dead_errno=%d\n",
           (int)a, (int)rep.b_vpid, (int)rep.setsid_ret, rep.setsid_errno, (int)rep.vpid,
           rep.pgid0, rep.sid0, (int)aw, awe, (int)pgb, pgbe, (int)sgb, sgbe, kn, kne,
           (int)wn, wne, wir, wie, (int)si.si_pid, si.si_pid == rep.b_vpid ? 1 : 0,
           (int)si.si_status, kd, kde);
    return 0;
}

static int mode_reservation_token(void) {
    (void)getpid();
    const char *shm_path = getenv("TEAR_SHM_PATH");
    if (!shm_path || !shm_path[0]) return 2;
    int fd = open(shm_path, O_RDWR);
    if (fd < 0) return 3;
    unsigned char *shm = (unsigned char *)mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (shm == MAP_FAILED) return 4;
    uint64_t *entries = (uint64_t *)(shm + 408);
    uint64_t fake = ((uint64_t)9999u << 32) | (uint64_t)(0x80000000u | 1234567u);
    int stop[2], done[2];
    if (pipe(stop) != 0 || pipe(done) != 0) return 5;
    pid_t s = fork();
    if (s == 0) {
        close(stop[1]);
        close(done[0]);
        (void)fcntl(stop[0], F_SETFL, O_NONBLOCK);
        unsigned long overwrites = 0;
        for (;;) {
            char ch;
            errno = 0;
            ssize_t rr = read(stop[0], &ch, 1);
            if (rr >= 0) break;
            if (errno != EAGAIN && errno != EWOULDBLOCK) break;
            for (int i = 0; i < 32; i++) {
                uint64_t cur = __atomic_load_n(&entries[i], __ATOMIC_ACQUIRE);
                uint32_t real = (uint32_t)cur;
                uint32_t virt = (uint32_t)(cur >> 32);
                if ((real & 0x80000000u) == 0 || virt == 0 || cur == fake) continue;
                if (__atomic_compare_exchange_n(&entries[i], &cur, fake, false,
                                                __ATOMIC_SEQ_CST, __ATOMIC_RELAXED)) {
                    overwrites++;
                }
            }
        }
        (void)!write_all(done[1], &overwrites, sizeof(overwrites));
        close(done[1]);
        close(stop[0]);
        _exit(0);
    }
    close(stop[0]);
    close(done[1]);
    struct rlimit old, lim;
    if (getrlimit(RLIMIT_NPROC, &old) != 0) return 6;
    lim = old;
    lim.rlim_cur = 1;
    if (lim.rlim_max != RLIM_INFINITY && lim.rlim_cur > lim.rlim_max) lim.rlim_cur = lim.rlim_max;
    if (setrlimit(RLIMIT_NPROC, &lim) != 0) return 7;
    int preserved = 0, attempts = 0;
    for (int i = 0; i < 20000 && !preserved; i++) {
        errno = 0;
        pid_t f = fork();
        attempts++;
        if (f == 0) _exit(0);
        if (f > 0) {
            int st = 0;
            (void)waitpid(f, &st, 0);
        }
        for (int j = 0; j < 32; j++) {
            if (__atomic_load_n(&entries[j], __ATOMIC_ACQUIRE) == fake) {
                preserved = 1;
                break;
            }
        }
    }
    (void)setrlimit(RLIMIT_NPROC, &old);
    char go = 'x';
    (void)!write(stop[1], &go, 1);
    close(stop[1]);
    unsigned long overwrites = 0;
    (void)read_all(done[0], &overwrites, sizeof(overwrites));
    close(done[0]);
    int st = 0;
    (void)waitpid(s, &st, 0);
    printf("reservationtoken preserved=%d overwrites_nonzero=%d attempts_nonzero=%d\n",
           preserved, overwrites > 0 ? 1 : 0, attempts > 0 ? 1 : 0);
    return 0;
}

static int mode_sigchld_two_writer(void) {
    struct sigaction a, b;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    sigaddset(&b.sa_mask, SIGUSR2);
    if (sigaction(SIGCHLD, &a, NULL) != 0) return 2;
    spin_barrier_t bar = {0, 0};
    volatile int bad = 0;
    struct two_writer_arg arg_a = { &a, &bar, 500, &bad };
    struct two_writer_arg arg_b = { &b, &bar, 500, &bad };
    pthread_t t1, t2;
    if (pthread_create(&t1, NULL, two_writer_thread, &arg_a) != 0) return 3;
    if (pthread_create(&t2, NULL, two_writer_thread, &arg_b) != 0) return 3;
    pthread_join(t1, NULL);
    pthread_join(t2, NULL);
    struct sigaction q;
    memset(&q, 0, sizeof(q));
    int final_match = 0;
    if (sigaction(SIGCHLD, NULL, &q) == 0 && action_is_a_or_b(&q, NULL) &&
        kernel_matches_user_action(&q)) {
        final_match = 1;
    }
    printf("sigchldtwowriter rounds=500 bad=%d final_match=%d\n",
           __atomic_load_n(&bad, __ATOMIC_RELAXED), final_match);
    return 0;
}

static int mode_sigchld_moved_group(void) {
    (void)getpid();
    sigset_t block, oldmask, waitmask;
    sigemptyset(&block);
    sigaddset(&block, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &block, &oldmask) != 0) return 2;
    waitmask = oldmask;
    sigdelset(&waitmask, SIGCHLD);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = chld_info_handler;
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGCHLD, &sa, NULL) != 0) return 3;
    struct child_info first = {0, 0};
    pid_t first_real = 0;
    if (spawn_clone_report_child(0, &first, &first_real) < 0) return 4;
    int st = 0;
    if (waitpid(first_real, &st, 0) != first_real) return 5;
    errno = 0;
    (void)getpgid(first.vpid);
    const char *shm_path = getenv("TEAR_SHM_PATH");
    if (!shm_path || !shm_path[0]) return 6;
    int sfd = open(shm_path, O_RDWR);
    if (sfd < 0) return 7;
    unsigned char *shm = (unsigned char *)mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, sfd, 0);
    close(sfd);
    if (shm == MAP_FAILED) return 8;
    pid_t helper = fork();
    if (helper == 0) {
        uint32_t *idx = (uint32_t *)(shm + 3024);
        uint64_t *hist = (uint64_t *)(shm + 2000);
        uint32_t cur = __atomic_load_n(idx, __ATOMIC_ACQUIRE);
        uint64_t packed = ((uint64_t)4244u << 32) | (uint64_t)(uint32_t)first_real;
        __atomic_store_n(&hist[cur % 128u], packed, __ATOMIC_RELEASE);
        __atomic_store_n(idx, cur + 1, __ATOMIC_SEQ_CST);
        _exit(0);
    }
    int hst = 0;
    if (helper > 0) (void)waitpid(helper, &hst, 0);
    (void)munmap(shm, 4096);
    siginfo_t tmp;
    struct timespec zero = {0, 0};
    while (sigtimedwait(&block, &tmp, &zero) == SIGCHLD) {}
    pid_t self_real = real_host_self_pid();
    if (self_real <= 0 || first_real <= 0) return 9;
    siginfo_t fake;
    memset(&fake, 0, sizeof(fake));
    fake.si_signo = SIGCHLD;
    fake.si_code = CLD_EXITED;
    fake.si_pid = first_real;
    fake.si_uid = getuid();
    fake.si_status = 0;
    if (syscall(SYS_rt_sigqueueinfo, self_real, SIGCHLD, &fake) != 0) return 10;
    g_chld_calls = 0;
    g_chld_pid = 0;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    printf("historynewer child_vpid=%d hpid=%d match_shared=%d match_local=%d\n",
           (int)first.vpid, (int)g_chld_pid, g_chld_pid == 4244 ? 1 : 0,
           g_chld_pid == 4243 ? 1 : 0);
    sigprocmask(SIG_SETMASK, &oldmask, NULL);
    return 0;
}

struct moved_leader_report {
    int setsid_ok;
    int setsid_errno;
    pid_t vpid;
    pid_t b_vpid;
};

struct moved_child_report {
    pid_t vpid;
    int setpgid_r;
    int setpgid_errno;
    int pgid0;
    int sid0;
};

struct moved_child_after {
    int pgid0;
    int sid0;
};

static int mode_setsid_moved_group(void) {
    (void)prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0);
    int arep[2], binit[2], query[2], bafter[2], gate[2];
    if (pipe(arep) || pipe(binit) || pipe(query) || pipe(bafter) || pipe(gate)) return 2;
    pid_t a = fork();
    if (a == 0) {
        errno = 0;
        long sr = syscall(SYS_setsid);
        int se = errno;
        struct moved_leader_report ar;
        memset(&ar, 0, sizeof(ar));
        ar.setsid_ok = (sr == (long)getpid()) ? 1 : 0;
        ar.setsid_errno = se;
        ar.vpid = getpid();
        pid_t b = fork();
        if (b == 0) {
            struct moved_child_report bi;
            memset(&bi, 0, sizeof(bi));
            bi.vpid = getpid();
            errno = 0;
            bi.setpgid_r = setpgid(0, 0);
            bi.setpgid_errno = errno;
            bi.pgid0 = (int)getpgid(0);
            bi.sid0 = (int)getsid(0);
            (void)!write_all(binit[1], &bi, sizeof(bi));
            char ch;
            (void)!read(query[0], &ch, 1);
            struct moved_child_after ba;
            ba.pgid0 = (int)getpgid(0);
            ba.sid0 = (int)getsid(0);
            (void)!write_all(bafter[1], &ba, sizeof(ba));
            (void)!read(gate[0], &ch, 1);
            _exit(46);
        }
        ar.b_vpid = b;
        (void)!write_all(arep[1], &ar, sizeof(ar));
        _exit(0);
    }
    struct moved_leader_report ar;
    memset(&ar, 0, sizeof(ar));
    (void)read_all(arep[0], &ar, sizeof(ar));
    int st = 0;
    errno = 0;
    pid_t aw = waitpid(a, &st, 0);
    int awe = errno;
    errno = 0;
    pid_t pga = getpgid(ar.vpid);
    int pgae = errno;
    struct moved_child_report bi;
    memset(&bi, 0, sizeof(bi));
    (void)read_all(binit[0], &bi, sizeof(bi));
    char ch = 'q';
    (void)!write(query[1], &ch, 1);
    struct moved_child_after ba;
    memset(&ba, 0, sizeof(ba));
    (void)read_all(bafter[0], &ba, sizeof(ba));
    errno = 0;
    pid_t sgb = getsid(ar.b_vpid);
    int sgbe = errno;
    errno = 0;
    pid_t pgb = getpgid(ar.b_vpid);
    int pgbe = errno;
    errno = 0;
    int kl = kill(-ar.vpid, 0);
    int kle = errno;
    errno = 0;
    int kb = kill(-ar.b_vpid, 0);
    int kbe = errno;
    errno = 0;
    pid_t wn = waitpid(-ar.b_vpid, &st, WNOHANG);
    int wne = errno;
    char go = 'g';
    (void)!write(gate[1], &go, 1);
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    errno = 0;
    int wir = waitid(P_PGID, (id_t)ar.b_vpid, &si, WEXITED);
    int wie = errno;
    printf("setsidmoved a_vpid=%d b_vpid=%d setsid_ok=%d setsid_errno=%d vpid_ok=%d a_wait=%d a_wait_errno=%d leader_getpgid=%d leader_getpgid_errno=%d b_setpgid=%d b_setpgid_errno=%d b_pgid0=%d b_sid0=%d after_parent_sid=%d after_parent_sid_errno=%d after_parent_pgid=%d after_parent_pgid_errno=%d child_after_sid=%d child_after_pgid=%d kill_leader=%d kill_leader_errno=%d kill_b=%d kill_b_errno=%d nohang_b=%d nohang_b_errno=%d waitid_ret=%d waitid_errno=%d waitid_sipid=%d waitid_match=%d waitid_status=%d\n",
           (int)a, (int)ar.b_vpid, ar.setsid_ok, ar.setsid_errno,
           ar.vpid == a ? 1 : 0, (int)aw, awe, (int)pga, pgae, bi.setpgid_r,
           bi.setpgid_errno, bi.pgid0, bi.sid0, (int)sgb, sgbe, (int)pgb, pgbe,
           ba.sid0, ba.pgid0, kl, kle, kb, kbe, (int)wn, wne, wir, wie,
           (int)si.si_pid, si.si_pid == ar.b_vpid ? 1 : 0, (int)si.si_status);
    return 0;
}

static int spawn_capture_vpid(const char *self, char *const envp[], pid_t *child_out,
                              int *cv_out, int *cpp_out, int *st_out,
                              pid_t *wait_out, int *wait_errno_out) {
    int p[2];
    if (pipe(p) != 0) return -1;
    posix_spawn_file_actions_t fa;
    posix_spawn_file_actions_init(&fa);
    posix_spawn_file_actions_addclose(&fa, p[0]);
    posix_spawn_file_actions_adddup2(&fa, p[1], STDOUT_FILENO);
    posix_spawn_file_actions_addclose(&fa, p[1]);
    char *cargv[] = { (char *)self, "--child", NULL };
    pid_t c = 0;
    errno = 0;
    int rc = posix_spawn(&c, self, &fa, NULL, cargv, envp);
    posix_spawn_file_actions_destroy(&fa);
    close(p[1]);
    char buf[128];
    ssize_t n = read(p[0], buf, sizeof(buf) - 1);
    close(p[0]);
    if (n < 0) n = 0;
    buf[n] = '\0';
    int cv = -1, cpp = -1;
    (void)sscanf(buf, "child_vpid=%d child_vppid=%d", &cv, &cpp);
    int st = 0;
    pid_t w = -1;
    int we = 0;
    if (c > 0) {
        errno = 0;
        w = waitpid(c, &st, 0);
        we = errno;
    }
    *child_out = c;
    *cv_out = cv;
    *cpp_out = cpp;
    *st_out = st;
    *wait_out = w;
    *wait_errno_out = we;
    return rc;
}

static int mode_spawn_large_env(int argc, char **argv) {
    (void)argc;
    enum { ENV_N = 500, ENV_MAX = 520 };
    static char envbuf[ENV_MAX][48];
    static char *envp[ENV_MAX + 1];
    for (int i = 0; i < ENV_MAX; i++) {
        snprintf(envbuf[i], sizeof(envbuf[i]), "TEAR_TEST_ENV_%03d=value_%03d", i, i);
        envp[i] = envbuf[i];
    }
    envp[500] = NULL;
    pid_t c = 0;
    int cv = -1, cpp = -1, st = 0;
    pid_t w = -1;
    int we = 0;
    errno = 0;
    int rc = spawn_capture_vpid(argv[0], envp, &c, &cv, &cpp, &st, &w, &we);
    int e = errno;
    struct child_info next = {0, 0};
    pid_t nx = fork_report_child(0, &next);
    int st2 = 0;
    if (nx > 0) (void)waitpid(nx, &st2, 0);
    printf("spawnlarge rc=%d errno=%d return=%d child_vpid=%d match=%d wait=%d wait_errno=%d wait_match=%d code=%d next_vpid=%d next_match=%d child_ppid_ok=%d\n",
           rc, e, (int)c, cv, c == cv ? 1 : 0, (int)w, we, w == c ? 1 : 0,
           status_code(st), (int)next.vpid, nx == next.vpid ? 1 : 0,
           cpp == 4242 ? 1 : 0);
    (void)ENV_N;

    envp[500] = envbuf[500];
    envp[ENV_MAX] = NULL;
    pid_t c2 = 0;
    int cv2 = -1, cpp2 = -1, st3 = 0;
    pid_t w2 = -1;
    int we2 = 0;
    errno = 0;
    int rc2 = spawn_capture_vpid(argv[0], envp, &c2, &cv2, &cpp2, &st3, &w2, &we2);
    int e2 = errno;
    struct child_info next2 = {0, 0};
    pid_t nx2 = fork_report_child(0, &next2);
    int st4 = 0;
    if (nx2 > 0) (void)waitpid(nx2, &st4, 0);
    printf("spawnlarge520 rc=%d errno=%d return=%d child_vpid=%d match=%d wait=%d wait_errno=%d wait_match=%d code=%d next_vpid=%d next_match=%d child_ppid_ok=%d\n",
           rc2, e2, (int)c2, cv2, c2 == cv2 ? 1 : 0, (int)w2, we2,
           w2 == c2 ? 1 : 0, status_code(st3), (int)next2.vpid,
           nx2 == next2.vpid ? 1 : 0, cpp2 == 4242 ? 1 : 0);
    return 0;
}

static int mode_reservation_owner(void) {
    (void)getpid();
    pid_t parent_real = real_host_self_pid();
    const char *shm_path = getenv("TEAR_SHM_PATH");
    if (!shm_path || !shm_path[0] || parent_real <= 0) return 2;
    int fd = open(shm_path, O_RDWR);
    if (fd < 0) return 3;
    unsigned char *shm = (unsigned char *)mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
    close(fd);
    if (shm == MAP_FAILED) return 4;
    uint64_t *entries = (uint64_t *)(shm + 408);
    int stop[2], done[2];
    if (pipe(stop) || pipe(done)) return 5;
    pid_t s = fork();
    if (s == 0) {
        close(stop[1]);
        close(done[0]);
        (void)fcntl(stop[0], F_SETFL, O_NONBLOCK);
        unsigned long observed = 0, bad = 0;
        for (;;) {
            char ch;
            errno = 0;
            ssize_t rr = read(stop[0], &ch, 1);
            if (rr >= 0) break;
            if (errno != EAGAIN && errno != EWOULDBLOCK) break;
            for (int i = 0; i < 32; i++) {
                uint64_t cur = __atomic_load_n(&entries[i], __ATOMIC_ACQUIRE);
                uint32_t real = (uint32_t)cur;
                uint32_t virt = (uint32_t)(cur >> 32);
                if ((real & 0x80000000u) == 0 || virt == 0) continue;
                observed++;
                uint32_t owner = real & 0x7fffffffu;
                if ((pid_t)owner != parent_real) bad++;
            }
        }
        unsigned long out[2] = { observed, bad };
        (void)!write_all(done[1], out, sizeof(out));
        _exit(0);
    }
    close(stop[0]);
    close(done[1]);
    char *cargv[] = { (char *)"tear_missing_owner_probe", NULL };
    int spawns = 0;
    for (int i = 0; i < 500; i++) {
        pid_t c = -1;
        (void)posix_spawnp(&c, "tear_missing_owner_probe", NULL, NULL, cargv, environ);
        spawns++;
    }
    char go = 'x';
    (void)!write(stop[1], &go, 1);
    close(stop[1]);
    unsigned long out[2] = {0, 0};
    (void)read_all(done[0], out, sizeof(out));
    int st = 0;
    (void)waitpid(s, &st, 0);
    printf("reservationowner observed_nonzero=%d bad_zero=%d spawns_nonzero=%d\n",
           out[0] > 0 ? 1 : 0, out[1] == 0 ? 1 : 0, spawns > 0 ? 1 : 0);
    return 0;
}


static volatile sig_atomic_t g_delivery_stop = 0;

static void *delivery_receiver_thread(void *arg) {
    (void)arg;
    while (!__atomic_load_n(&g_delivery_stop, __ATOMIC_ACQUIRE)) {
        pthread_kill(pthread_self(), SIGCHLD);
    }
    return NULL;
}

static int mode_sigchld_delivery(void) {
    struct sigaction a, b;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    sigaddset(&b.sa_mask, SIGUSR2);
    if (sigaction(SIGCHLD, &a, NULL) != 0) return 2;
    g_delivery_good = 0;
    g_delivery_bad = 0;
    __atomic_store_n(&g_delivery_check, 1, __ATOMIC_RELEASE);
    __atomic_store_n(&g_delivery_stop, 0, __ATOMIC_RELEASE);
    pthread_t r1, r2;
    if (pthread_create(&r1, NULL, delivery_receiver_thread, NULL) != 0) return 3;
    if (pthread_create(&r2, NULL, delivery_receiver_thread, NULL) != 0) return 3;
    volatile int install_fail = 0;
    volatile int old_bad = 0;
    for (int i = 0; i < 30000; i++) {
        const struct sigaction *sa = (i & 1) ? &a : &b;
        struct sigaction prev;
        memset(&prev, 0, sizeof(prev));
        if (sigaction(SIGCHLD, sa, &prev) != 0) install_fail++;
        else if (chld_action_kind(&prev) < 0) old_bad++;
        if ((i & 63) == 0) sched_yield();
    }
    __atomic_store_n(&g_delivery_stop, 1, __ATOMIC_RELEASE);
    pthread_join(r1, NULL);
    pthread_join(r2, NULL);
    __atomic_store_n(&g_delivery_check, 0, __ATOMIC_RELEASE);
    struct sigaction q;
    memset(&q, 0, sizeof(q));
    int final_match = 0;
    if (sigaction(SIGCHLD, NULL, &q) == 0 && chld_action_kind(&q) >= 0 &&
        kernel_matches_user_action(&q)) {
        final_match = 1;
    }
    unsigned int good = __atomic_load_n(&g_delivery_good, __ATOMIC_RELAXED);
    unsigned int bad = __atomic_load_n(&g_delivery_bad, __ATOMIC_RELAXED);
    printf("sigchlddelivery checked_nonzero=%d bad_zero=%d install_fail_zero=%d old_bad_zero=%d final_match=%d\n",
           good > 0 ? 1 : 0, bad == 0 ? 1 : 0, install_fail == 0 ? 1 : 0,
           old_bad == 0 ? 1 : 0, final_match);
    return 0;
}

static volatile sig_atomic_t g_rec_stop = 0;
static volatile sig_atomic_t g_rec_calls = 0;
static volatile sig_atomic_t g_rec_install_fail = 0;
static volatile sig_atomic_t g_rec_checking = 0;
static pthread_t g_rec_target;
static struct sigaction g_rec_c;

static void rec_segv_handler(int sig) {
    (void)sig;
    if (__atomic_load_n(&g_rec_checking, __ATOMIC_ACQUIRE)) return;
    __atomic_fetch_add(&g_rec_calls, 1, __ATOMIC_RELAXED);
    if (sigaction(SIGCHLD, &g_rec_c, NULL) != 0) {
        __atomic_fetch_add(&g_rec_install_fail, 1, __ATOMIC_RELAXED);
    }
}

static void *rec_segv_sender(void *arg) {
    (void)arg;
    while (!__atomic_load_n(&g_rec_stop, __ATOMIC_ACQUIRE)) {
        pthread_kill(g_rec_target, SIGSEGV);
        sched_yield();
    }
    return NULL;
}

static int mode_sigchld_recursive(void) {
    struct sigaction a, b, c, segv;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    sigaddset(&b.sa_mask, SIGUSR2);
    memset(&c, 0, sizeof(c));
    c.sa_handler = chld_simple_handler;
    c.sa_flags = 0;
    sigemptyset(&c.sa_mask);
    g_rec_c = c;
    if (sigaction(SIGCHLD, &a, NULL) != 0) return 2;
    memset(&segv, 0, sizeof(segv));
    segv.sa_handler = rec_segv_handler;
    segv.sa_flags = SA_RESTART;
    sigemptyset(&segv.sa_mask);
    if (sigaction(SIGSEGV, &segv, NULL) != 0) return 3;
    g_rec_target = pthread_self();
    __atomic_store_n(&g_rec_calls, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_rec_install_fail, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_rec_checking, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_rec_stop, 0, __ATOMIC_RELEASE);
    pthread_t sender;
    if (pthread_create(&sender, NULL, rec_segv_sender, NULL) != 0) return 4;
    volatile int install_fail = 0;
    volatile int old_bad = 0;
    volatile int mismatch = 0;
    for (int i = 0; i < 20000; i++) {
        const struct sigaction *sa = (i & 1) ? &a : &b;
        struct sigaction prev;
        memset(&prev, 0, sizeof(prev));
        if (sigaction(SIGCHLD, sa, &prev) != 0) install_fail++;
        else if (chld_action_kind(&prev) < 0) old_bad++;
        __atomic_store_n(&g_rec_checking, 1, __ATOMIC_RELEASE);
        struct sigaction q;
        memset(&q, 0, sizeof(q));
        int qrc = sigaction(SIGCHLD, NULL, &q);
        int kk = chld_action_kind(&q);
        int km = kernel_matches_user_action(&q);
        __atomic_store_n(&g_rec_checking, 0, __ATOMIC_RELEASE);
        if (qrc != 0 || kk < 0 || !km) mismatch++;
        if ((i & 63) == 0) sched_yield();
    }
    __atomic_store_n(&g_rec_stop, 1, __ATOMIC_RELEASE);
    pthread_join(sender, NULL);
    __atomic_store_n(&g_rec_checking, 1, __ATOMIC_RELEASE);
    struct sigaction q;
    memset(&q, 0, sizeof(q));
    int final_match = 0;
    if (sigaction(SIGCHLD, NULL, &q) == 0 && chld_action_kind(&q) >= 0 &&
        kernel_matches_user_action(&q)) {
        final_match = 1;
    }
    __atomic_store_n(&g_rec_checking, 0, __ATOMIC_RELEASE);
    printf("sigchldrecursive calls_nonzero=%d install_fail_zero=%d old_bad_zero=%d mismatch_zero=%d final_match=%d\n",
           __atomic_load_n(&g_rec_calls, __ATOMIC_RELAXED) > 0 ? 1 : 0,
           install_fail == 0 ? 1 : 0, old_bad == 0 ? 1 : 0,
           mismatch == 0 ? 1 : 0, final_match);
    return 0;
}

static volatile int g_vfork_child_before = -1;
static volatile int g_vfork_child_install = -1;
static volatile int g_vfork_child_after = -1;
static volatile int g_vfork_stress_query = -1;
static volatile int g_vfork_stress_install = -1;
static volatile int g_vfork_stress_after = -1;

static int mode_sigchld_vfork(void) {
    (void)getpid();
    struct sigaction a, b;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    sigaddset(&b.sa_mask, SIGUSR2);
    if (sigaction(SIGCHLD, &a, NULL) != 0) return 2;
    pid_t c = vfork();
    if (c == 0) {
        struct sigaction q;
        memset(&q, 0, sizeof(q));
        if (sigaction(SIGCHLD, NULL, &q) == 0) g_vfork_child_before = chld_action_kind(&q);
        g_vfork_child_install = sigaction(SIGCHLD, &b, NULL);
        memset(&q, 0, sizeof(q));
        if (sigaction(SIGCHLD, NULL, &q) == 0) g_vfork_child_after = chld_action_kind(&q);
        _exit(0);
    }
    int st = 0;
    if (c > 0) (void)waitpid(c, &st, 0);
    struct sigaction q;
    memset(&q, 0, sizeof(q));
    int pk = -1;
    if (sigaction(SIGCHLD, NULL, &q) == 0) pk = chld_action_kind(&q);
    int match = (pk >= 0 && kernel_matches_user_action(&q)) ? 1 : 0;
    printf("sigchldvfork child_before=%d child_install_zero=%d child_after=%d parent_kind=%d parent_match=%d\n",
           g_vfork_child_before, g_vfork_child_install == 0 ? 1 : 0,
           g_vfork_child_after, pk, match);
    return 0;
}

static volatile sig_atomic_t g_vf_stress_stop = 0;
static volatile unsigned int g_vf_writer_iters = 0;
static volatile unsigned int g_vf_writer_bad = 0;

static void *vfork_parent_writer(void *arg) {
    (void)arg;
    struct sigaction a, b;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    sigaddset(&b.sa_mask, SIGUSR2);
    for (;;) {
        if (__atomic_load_n(&g_vf_stress_stop, __ATOMIC_ACQUIRE)) break;
        unsigned int i = __atomic_fetch_add(&g_vf_writer_iters, 1, __ATOMIC_RELAXED);
        const struct sigaction *sa = (i & 1u) ? &a : &b;
        struct sigaction prev;
        memset(&prev, 0, sizeof(prev));
        if (sigaction(SIGCHLD, sa, &prev) != 0 || chld_action_kind(&prev) < 0) {
            __atomic_fetch_add(&g_vf_writer_bad, 1, __ATOMIC_RELAXED);
        }
        if ((i & 31u) == 0) sched_yield();
    }
    return NULL;
}

static int mode_sigchld_vfork_stress(void) {
    (void)getpid();
    struct sigaction a, b, c;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    sigaddset(&b.sa_mask, SIGUSR2);
    memset(&c, 0, sizeof(c));
    c.sa_handler = chld_simple_handler;
    c.sa_flags = 0;
    sigemptyset(&c.sa_mask);
    if (sigaction(SIGCHLD, &a, NULL) != 0) return 2;
    __atomic_store_n(&g_vf_stress_stop, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_vf_writer_iters, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_vf_writer_bad, 0, __ATOMIC_RELEASE);
    pthread_t writer;
    if (pthread_create(&writer, NULL, vfork_parent_writer, NULL) != 0) return 3;
    volatile int child_bad = 0;
    for (int round = 0; round < 30; round++) {
        g_vfork_stress_query = -1;
        g_vfork_stress_install = -1;
        g_vfork_stress_after = -1;
        pid_t cpid = vfork();
        if (cpid == 0) {
            struct sigaction q;
            memset(&q, 0, sizeof(q));
            if (sigaction(SIGCHLD, NULL, &q) == 0) g_vfork_stress_query = chld_action_kind(&q);
            g_vfork_stress_install = sigaction(SIGCHLD, &c, NULL);
            memset(&q, 0, sizeof(q));
            if (sigaction(SIGCHLD, NULL, &q) == 0) g_vfork_stress_after = chld_action_kind(&q);
            _exit(0);
        }
        int st = 0;
        if (cpid > 0) (void)waitpid(cpid, &st, 0);
        if (g_vfork_stress_query < 0 || g_vfork_stress_query > 1 ||
            g_vfork_stress_install != 0 || g_vfork_stress_after != 2) {
            child_bad++;
        }
    }
    __atomic_store_n(&g_vf_stress_stop, 1, __ATOMIC_RELEASE);
    pthread_join(writer, NULL);
    struct sigaction q;
    memset(&q, 0, sizeof(q));
    int final_match = 0;
    if (sigaction(SIGCHLD, NULL, &q) == 0 && chld_action_kind(&q) >= 0 &&
        chld_action_kind(&q) <= 1 && kernel_matches_user_action(&q)) {
        final_match = 1;
    }
    unsigned int iters = __atomic_load_n(&g_vf_writer_iters, __ATOMIC_RELAXED);
    unsigned int wbad = __atomic_load_n(&g_vf_writer_bad, __ATOMIC_RELAXED);
    printf("sigchldvforkstress rounds=30 child_bad=%d writer_bad_zero=%d writer_done_nonzero=%d final_match=%d\n",
           child_bad, wbad == 0 ? 1 : 0, iters > 0 ? 1 : 0, final_match);
    return 0;
}

static sigjmp_buf g_badptr_jmp;
static volatile sig_atomic_t g_badptr_segv_calls = 0;
static volatile int g_waiter_rc = -2;
static volatile int g_waiter_errno = 0;

static void badptr_segv_handler(int sig) {
    (void)sig;
    __atomic_fetch_add(&g_badptr_segv_calls, 1, __ATOMIC_RELAXED);
    siglongjmp(g_badptr_jmp, 1);
}

static void *badptr_waiter_thread(void *arg) {
    (void)arg;
    errno = 0;
    int rc = sigaction(SIGCHLD, NULL, NULL);
    int e = errno;
    g_waiter_rc = rc;
    g_waiter_errno = e;
    return NULL;
}

static int mode_sigchld_badptr(void) {
    struct sigaction a, b, segv, q;
    memset(&a, 0, sizeof(a));
    a.sa_sigaction = chld_info_handler;
    a.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&a.sa_mask);
    sigaddset(&a.sa_mask, SIGUSR1);
    memset(&b, 0, sizeof(b));
    b.sa_handler = chld_simple_handler;
    b.sa_flags = SA_RESTART;
    sigemptyset(&b.sa_mask);
    sigaddset(&b.sa_mask, SIGUSR2);
    memset(&segv, 0, sizeof(segv));
    segv.sa_handler = badptr_segv_handler;
    segv.sa_flags = SA_RESTART;
    sigemptyset(&segv.sa_mask);
    if (sigaction(SIGSEGV, &segv, NULL) != 0) return 2;
    if (sigaction(SIGCHLD, &a, NULL) != 0) return 3;
    __atomic_store_n(&g_badptr_segv_calls, 0, __ATOMIC_RELEASE);
    errno = 0;
    int jumped = 0;
    int rc = -2;
    int err = 0;
    if (sigsetjmp(g_badptr_jmp, 1) == 0) {
        errno = 0;
        rc = sigaction(SIGCHLD, &b, (struct sigaction *)1);
        err = errno;
    } else {
        jumped = 1;
    }
    g_waiter_rc = -2;
    g_waiter_errno = 0;
    pthread_t waiter;
    if (pthread_create(&waiter, NULL, badptr_waiter_thread, NULL) != 0) return 4;
    int done = 0;
    for (unsigned long i = 0; i < 40000000UL; i++) {
        if (__atomic_load_n(&g_waiter_rc, __ATOMIC_ACQUIRE) != -2) {
            done = 1;
            break;
        }
        if ((i & 0xffffUL) == 0) sched_yield();
    }
    if (!done) {
        printf("sigchldbadptr jumped=%d rc=%d errno=%d eofault=%d waiter_done=0 waiter_hung=1 segv_calls_nonzero=%d\n",
               jumped, rc, err, (rc == -1 && err == EFAULT) ? 1 : 0,
               __atomic_load_n(&g_badptr_segv_calls, __ATOMIC_RELAXED) > 0 ? 1 : 0);
        fflush(stdout);
        _exit(0);
    }
    if (!jumped) pthread_join(waiter, NULL);
    int waiter_ok = (g_waiter_rc == 0 && g_waiter_errno == 0) ? 1 : 0;
    memset(&q, 0, sizeof(q));
    int qrc = jumped ? -1 : sigaction(SIGCHLD, NULL, &q);
    int installed = (!jumped && qrc == 0 && chld_action_kind(&q) == 1 &&
                     kernel_matches_user_action(&q)) ? 1 : 0;
    int bad_act_ok = 0;
    int bad_old_ok = 0;
    int after_bad_ok = 0;
    if (!jumped) {
        struct sigaction prev;
        memset(&prev, 0, sizeof(prev));
        errno = 0;
        int br = sigaction(SIGCHLD, (struct sigaction *)1, &prev);
        int be = errno;
        memset(&q, 0, sizeof(q));
        int q2 = sigaction(SIGCHLD, NULL, &q);
        bad_act_ok = (br == -1 && be == EFAULT && q2 == 0 && chld_action_kind(&q) == 1 &&
                      kernel_matches_user_action(&q)) ? 1 : 0;
        errno = 0;
        int orc = sigaction(SIGCHLD, NULL, (struct sigaction *)1);
        int oe = errno;
        memset(&q, 0, sizeof(q));
        int q3 = sigaction(SIGCHLD, NULL, &q);
        bad_old_ok = (orc == -1 && oe == EFAULT && q3 == 0 && chld_action_kind(&q) == 1 &&
                      kernel_matches_user_action(&q)) ? 1 : 0;
        errno = 0;
        long hr = syscall(SYS_rt_sigaction, SIGCHLD, 0, (struct raw_ksa *)1, 8);
        int he = errno;
        bad_old_ok = bad_old_ok && hr == -1 && he == EFAULT;
        memset(&q, 0, sizeof(q));
        int q4 = sigaction(SIGCHLD, NULL, &q);
        after_bad_ok = (q4 == 0 && chld_action_kind(&q) == 1 &&
                        kernel_matches_user_action(&q)) ? 1 : 0;
    }
    printf("sigchldbadptr jumped=%d rc=%d errno=%d eofault=%d waiter_done=1 waiter_ok=%d installed=%d bad_act_ok=%d bad_old_ok=%d after_bad_ok=%d segv_calls=%d\n",
           jumped, rc, err, (rc == -1 && err == EFAULT) ? 1 : 0, waiter_ok,
           installed, bad_act_ok, bad_old_ok, after_bad_ok,
           (int)__atomic_load_n(&g_badptr_segv_calls, __ATOMIC_RELAXED));
    return 0;
}

static int mode_history_recent_local(void) {
    (void)getpid();
    sigset_t block, oldmask, waitmask;
    sigemptyset(&block);
    sigaddset(&block, SIGCHLD);
    if (sigprocmask(SIG_BLOCK, &block, &oldmask) != 0) return 2;
    waitmask = oldmask;
    sigdelset(&waitmask, SIGCHLD);
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = chld_info_handler;
    sa.sa_flags = SA_SIGINFO | SA_RESTART;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGCHLD, &sa, NULL) != 0) return 3;
    struct child_info dummy = {0, 0};
    pid_t dummy_real = 0;
    if (spawn_clone_report_child(0, &dummy, &dummy_real) < 0) return 4;
    int st = 0;
    if (waitpid(dummy_real, &st, 0) != dummy_real) return 5;
    errno = 0;
    (void)getpgid(dummy.vpid);
    struct child_info target = {0, 0};
    pid_t target_real = 0;
    if (spawn_clone_report_child(0, &target, &target_real) < 0) return 6;
    if (waitpid(target_real, &st, 0) != target_real) return 7;
    errno = 0;
    (void)getpgid(target.vpid);
    const char *shm_path = getenv("TEAR_SHM_PATH");
    if (!shm_path || !shm_path[0]) return 8;
    int sfd = open(shm_path, O_RDWR);
    if (sfd < 0) return 9;
    unsigned char *shm = (unsigned char *)mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, sfd, 0);
    close(sfd);
    if (shm == MAP_FAILED) return 10;
    pid_t helper = fork();
    if (helper == 0) {
        uint32_t *idx = (uint32_t *)(shm + 3024);
        uint64_t *hist = (uint64_t *)(shm + 2000);
        uint64_t packed = ((uint64_t)4243u << 32) | (uint64_t)(uint32_t)target_real;
        __atomic_store_n(&hist[0], packed, __ATOMIC_RELEASE);
        __atomic_store_n(idx, 1, __ATOMIC_SEQ_CST);
        _exit(0);
    }
    int hst = 0;
    if (helper > 0) (void)waitpid(helper, &hst, 0);
    (void)munmap(shm, 4096);
    siginfo_t tmp;
    struct timespec zero = {0, 0};
    while (sigtimedwait(&block, &tmp, &zero) == SIGCHLD) {}
    pid_t self_real = real_host_self_pid();
    if (self_real <= 0 || target_real <= 0) return 11;
    siginfo_t fake;
    memset(&fake, 0, sizeof(fake));
    fake.si_signo = SIGCHLD;
    fake.si_code = CLD_EXITED;
    fake.si_pid = target_real;
    fake.si_uid = getuid();
    fake.si_status = 0;
    if (syscall(SYS_rt_sigqueueinfo, self_real, SIGCHLD, &fake) != 0) return 12;
    g_chld_calls = 0;
    g_chld_pid = 0;
    while (g_chld_calls == 0) {
        errno = 0;
        if (sigsuspend(&waitmask) != -1 || errno != EINTR) break;
    }
    printf("historylocal dummy_vpid=%d child_vpid=%d hpid=%d match_local=%d match_shared=%d\n",
           (int)dummy.vpid, (int)target.vpid, (int)g_chld_pid,
           g_chld_pid == target.vpid ? 1 : 0, g_chld_pid == 4243 ? 1 : 0);
    sigprocmask(SIG_SETMASK, &oldmask, NULL);
    return 0;
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--child") == 0) {
        printf("child_vpid=%d child_vppid=%d\n", (int)getpid(), (int)getppid());
        fflush(stdout);
        return 6;
    }
    const char *m = argc > 1 ? argv[1] : "";
    if (!strcmp(m, "fork")) return mode_fork();
    if (!strcmp(m, "_fork")) return mode_underscore_fork();
    if (!strcmp(m, "vfork")) return mode_vfork(argc, argv);
    if (!strcmp(m, "vfork-noexec")) return mode_vfork_noexec();
    if (!strcmp(m, "clone")) return mode_clone();
    if (!strcmp(m, "rawfork")) return mode_raw_fork();
    if (!strcmp(m, "wait")) return mode_wait();
    if (!strcmp(m, "system")) return mode_system();
    if (!strcmp(m, "real-handle")) return mode_real_handle();
    if (!strcmp(m, "spawn")) return mode_spawn(argc, argv);
    if (!strcmp(m, "capacity")) return mode_capacity();
    if (!strcmp(m, "sigchld")) return mode_sigchld();
    if (!strcmp(m, "pgid")) return mode_pgid();
    if (!strcmp(m, "waitid-pgid0")) return mode_waitid_pgid0();
    if (!strcmp(m, "pgid-joined")) return mode_pgid_joined();
    if (!strcmp(m, "pgid-reaped")) return mode_pgid_reaped();
    if (!strcmp(m, "vfork-fail-exec")) return mode_vfork_fail_exec();
    if (!strcmp(m, "spawn-fail")) return mode_spawn_fail();
    if (!strcmp(m, "sigchld-delayed")) return mode_sigchld_delayed();
    if (!strcmp(m, "sigchld-concurrent")) return mode_sigchld_concurrent();
    if (!strcmp(m, "pgid-root")) return mode_pgid_root();
    if (!strcmp(m, "pgid-member")) return mode_pgid_member();
    if (!strcmp(m, "sigchld-signal-safe")) return mode_sigchld_signal_safe();
    if (!strcmp(m, "sigchld-many")) return mode_sigchld_many();
    if (!strcmp(m, "sigchld-reuse-live")) return mode_sigchld_reuse_live();
    if (!strcmp(m, "fork-fail")) return mode_fork_fail();
    if (!strcmp(m, "setsid-group")) return mode_setsid_group();
    if (!strcmp(m, "reservation-token")) return mode_reservation_token();
    if (!strcmp(m, "sigchld-two-writer")) return mode_sigchld_two_writer();
    if (!strcmp(m, "history-recent-shared")) return mode_sigchld_moved_group();
    if (!strcmp(m, "setsid-moved")) return mode_setsid_moved_group();
    if (!strcmp(m, "spawn-large-env")) return mode_spawn_large_env(argc, argv);
    if (!strcmp(m, "reservation-owner")) return mode_reservation_owner();
    if (!strcmp(m, "sigchld-delivery")) return mode_sigchld_delivery();
    if (!strcmp(m, "sigchld-recursive")) return mode_sigchld_recursive();
    if (!strcmp(m, "sigchld-vfork")) return mode_sigchld_vfork();
    if (!strcmp(m, "sigchld-vfork-stress")) return mode_sigchld_vfork_stress();
    if (!strcmp(m, "sigchld-badptr")) return mode_sigchld_badptr();
    if (!strcmp(m, "history-recent-local")) return mode_history_recent_local();
    printf("unknown mode\n");
    return 2;
}
"#;

fn compile_probe(dir: &Path) -> PathBuf {
    let c_path = dir.join("det_fork_wait_probe.c");
    let bin_path = dir.join("det_fork_wait_probe");
    std::fs::write(&c_path, PROBE_C).expect("write probe source");
    let st = Command::new("cc")
        .arg("-O1")
        .arg("-pthread")
        .arg("-o")
        .arg(&bin_path)
        .arg(&c_path)
        .status()
        .expect("invoke cc");
    assert!(st.success(), "cc failed for det_fork_wait_probe");
    bin_path
}

fn run_det_with_shm(bin: &Path, mode: &str, shm_path: &Path) -> String {
    let mut cfg = DetConfig::for_engine(EngineKind::Rust, 12345);
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, Some(shm_path));
    let mut cmd = det_env.build_command(bin, &[mode.to_owned()]);
    cmd.env(
        "DET_FORK_WAIT_REAL_PARENT_PID",
        std::process::id().to_string(),
    );
    let out = cmd.output().expect("run det probe");
    assert!(
        out.status.success(),
        "det probe {mode} failed: status={:?} stdout={} stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn write_shm_u64(path: &Path, offset: u64, value: u64) {
    use std::io::{Seek, SeekFrom, Write};
    let mut f = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open(path)
        .expect("open shm");
    f.seek(SeekFrom::Start(offset)).expect("seek shm");
    f.write_all(&value.to_le_bytes()).expect("write shm");
    f.flush().expect("flush shm");
}

fn run_det(bin: &Path, mode: &str) -> String {
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    run_det_with_shm(bin, mode, shm.path())
}

fn field<'a>(line: &'a str, key: &str) -> &'a str {
    let prefix = format!("{key}=");
    line.split_whitespace()
        .find_map(|tok| tok.strip_prefix(&prefix))
        .unwrap_or_else(|| panic!("missing {key} in line: {line}"))
}

fn line_with<'a>(out: &'a str, prefix: &str) -> &'a str {
    out.lines()
        .find(|l| l.starts_with(prefix))
        .unwrap_or_else(|| panic!("missing line starting {prefix:?}; full output:\n{out}"))
}

fn assert_fork_like(label: &str, out: &str, code: i32) {
    let line = line_with(out, &format!("{label} "));
    let pv = field(line, "parent_vpid");
    let child_vpid = field(line, "child_vpid");
    assert_eq!(pv, "4242", "{label} parent vpid; line: {line}");
    assert_eq!(
        field(line, "return"),
        child_vpid,
        "{label} return must match child vpid; line: {line}"
    );
    assert_eq!(
        field(line, "match"),
        "1",
        "{label} return mismatch; line: {line}"
    );
    assert_eq!(
        field(line, "ppid_ok"),
        "1",
        "{label} child getppid must be parent vpid; line: {line}"
    );
    let wait = line_with(out, &format!("{label}_wait "));
    assert_eq!(
        field(wait, "ret"),
        child_vpid,
        "{label} waitpid must return child vpid; line: {wait}"
    );
    assert_eq!(
        field(wait, "errno"),
        "0",
        "{label} waitpid errno; line: {wait}"
    );
    assert_eq!(
        field(wait, "match"),
        "1",
        "{label} waitpid match; line: {wait}"
    );
    assert_eq!(
        field(wait, "code"),
        code.to_string(),
        "{label} wait status; line: {wait}"
    );
}

#[cfg(target_arch = "x86_64")]
fn assert_vfork_probes(bin: &Path) {
    let first = run_det(bin, "vfork");
    let second = run_det(bin, "vfork");
    assert_eq!(first, second, "vfork probe output must be deterministic");
    assert_fork_like("vfork", &first, 6);

    let first = run_det(bin, "vfork-noexec");
    let second = run_det(bin, "vfork-noexec");
    assert_eq!(
        first, second,
        "vfork no-exec probe output must be deterministic"
    );
    let line = line_with(&first, "vfork_noexec ");
    assert_eq!(
        field(line, "parent_vpid"),
        "4242",
        "vfork no-exec parent vpid; line: {line}"
    );
    assert_eq!(
        field(line, "return_positive"),
        "1",
        "vfork no-exec return must be the raw positive pid; line: {line}"
    );
    assert_eq!(
        field(line, "return_is_4243"),
        "0",
        "vfork no-exec must not allocate virtual pid 4243; line: {line}"
    );
    assert_eq!(
        field(line, "return_is_parent"),
        "0",
        "vfork no-exec return must not be the parent vpid; line: {line}"
    );
    let wait = line_with(&first, "vfork_noexec_wait ");
    assert_eq!(
        field(wait, "handle_is_4243"),
        "0",
        "vfork no-exec wait handle must be raw, not 4243; line: {wait}"
    );
    assert_eq!(
        field(wait, "ret_matches_handle"),
        "1",
        "vfork no-exec waitpid on raw handle returns that raw handle; line: {wait}"
    );
    assert_eq!(
        field(wait, "errno"),
        "0",
        "vfork no-exec waitpid errno; line: {wait}"
    );
    assert_eq!(
        field(wait, "code"),
        "23",
        "vfork no-exec wait status; line: {wait}"
    );
    let next = line_with(&first, "vfork_noexec_next ");
    assert_eq!(
        field(next, "child_vpid"),
        "4243",
        "vfork no-exec must consume no virtual pid; line: {next}"
    );
    assert_eq!(
        field(next, "match_return"),
        "1",
        "fork after vfork no-exec returns its child vpid; line: {next}"
    );
}

#[cfg(not(target_arch = "x86_64"))]
fn assert_vfork_probes(_bin: &Path) {
    eprintln!(
        "skipping vfork assertions: the libc vfork virtual pid wrapper is x86_64 only, and aarch64 vfork is out of scope"
    );
}

#[test]
fn det_fork_and_fork_like_return_virtual_pid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());

    let first = run_det(&bin, "fork");
    let second = run_det(&bin, "fork");
    assert_eq!(first, second, "fork probe output must be deterministic");
    assert_fork_like("fork", &first, 7);

    let first = run_det(&bin, "_fork");
    if first.contains("_fork unsupported") {
        eprintln!("skipping _Fork assertions: symbol absent on this host");
    } else {
        let second = run_det(&bin, "_fork");
        assert_eq!(first, second, "_Fork probe output must be deterministic");
        assert_fork_like("_fork", &first, 11);
    }

    assert_vfork_probes(&bin);

    let first = run_det(&bin, "clone");
    if first.contains("clone unsupported") {
        eprintln!("skipping fork-like clone assertions: SYS_clone absent on this host");
    } else {
        let second = run_det(&bin, "clone");
        assert_eq!(first, second, "clone probe output must be deterministic");
        assert_fork_like("clone", &first, 12);
    }

    let first = run_det(&bin, "rawfork");
    if first.contains("rawfork unsupported") {
        eprintln!("skipping raw fork assertions: SYS_fork absent on this host");
    } else {
        let second = run_det(&bin, "rawfork");
        assert_eq!(first, second, "raw fork probe output must be deterministic");
        assert_fork_like("rawfork", &first, 17);
    }
}

#[test]
fn det_wait_translates_virtual_pids_and_results() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "wait");
    let second = run_det(&bin, "wait");
    assert_eq!(first, second, "wait probe output must be deterministic");

    for (prefix, code) in [
        ("waitpid_vpid", "7"),
        ("waitpid_any", "9"),
        ("waitpid_zero", "8"),
        ("wait_libc", "20"),
    ] {
        let line = line_with(&first, &format!("{prefix} "));
        let child = field(line, "child_vpid");
        assert_eq!(field(line, "ret"), child, "{prefix} ret; line: {line}");
        assert_eq!(field(line, "errno"), "0", "{prefix} errno; line: {line}");
        assert_eq!(field(line, "match"), "1", "{prefix} match; line: {line}");
        assert_eq!(field(line, "code"), code, "{prefix} status; line: {line}");
    }

    let before = line_with(&first, "wait_nohang_before ");
    assert_eq!(
        field(before, "ret"),
        "0",
        "WNOHANG with a live child must return 0; line: {before}"
    );
    assert_eq!(
        field(before, "errno"),
        "0",
        "WNOHANG with a live child keeps errno; line: {before}"
    );
    let after = line_with(&first, "wait_nohang_after ");
    let child = field(after, "child_vpid");
    assert_eq!(
        field(after, "ret"),
        child,
        "WNOHANG after exit; line: {after}"
    );
    assert_eq!(
        field(after, "errno"),
        "0",
        "WNOHANG after exit errno; line: {after}"
    );
    assert_eq!(
        field(after, "match"),
        "1",
        "WNOHANG after exit match; line: {after}"
    );
    assert_eq!(
        field(after, "code"),
        "3",
        "WNOHANG after exit status; line: {after}"
    );

    for (prefix, code) in [
        ("wait4_vpid", "5"),
        ("wait4_any", "15"),
        ("wait4_libc", "19"),
    ] {
        let line = line_with(&first, &format!("{prefix} "));
        let child = field(line, "child_vpid");
        assert_eq!(field(line, "ret"), child, "{prefix} ret; line: {line}");
        assert_eq!(field(line, "errno"), "0", "{prefix} errno; line: {line}");
        assert_eq!(field(line, "match"), "1", "{prefix} match; line: {line}");
        assert_eq!(field(line, "code"), code, "{prefix} status; line: {line}");
    }

    for (prefix, code) in [("waitid_vpid", "4"), ("waitid_sys", "6")] {
        let line = line_with(&first, &format!("{prefix} "));
        assert_eq!(field(line, "ret"), "0", "{prefix} ret; line: {line}");
        assert_eq!(field(line, "errno"), "0", "{prefix} errno; line: {line}");
        assert_eq!(
            field(line, "matchpid"),
            "1",
            "{prefix} si_pid; line: {line}"
        );
        assert_eq!(field(line, "code"), "1", "{prefix} si_code; line: {line}");
        assert_eq!(
            field(line, "status"),
            code,
            "{prefix} si_status; line: {line}"
        );
    }

    let nowait = line_with(&first, "waitid_nowait ");
    let child = field(nowait, "child_vpid");
    assert_eq!(
        field(nowait, "ret"),
        "0",
        "WNOWAIT waitid ret; line: {nowait}"
    );
    assert_eq!(
        field(nowait, "errno"),
        "0",
        "WNOWAIT waitid errno; line: {nowait}"
    );
    assert_eq!(
        field(nowait, "matchpid"),
        "1",
        "WNOWAIT waitid si_pid; line: {nowait}"
    );
    assert_eq!(
        field(nowait, "wait_ret"),
        child,
        "waitpid after WNOWAIT; line: {nowait}"
    );
    assert_eq!(
        field(nowait, "wait_errno"),
        "0",
        "waitpid after WNOWAIT errno; line: {nowait}"
    );
    assert_eq!(
        field(nowait, "wait_match"),
        "1",
        "waitpid after WNOWAIT match; line: {nowait}"
    );
    assert_eq!(
        field(nowait, "code"),
        "13",
        "waitpid after WNOWAIT status; line: {nowait}"
    );

    let all = line_with(&first, "waitid_all ");
    assert_eq!(field(all, "ret"), "0", "waitid(P_ALL) ret; line: {all}");
    assert_eq!(field(all, "errno"), "0", "waitid(P_ALL) errno; line: {all}");
    assert_eq!(
        field(all, "matchpid"),
        "1",
        "waitid(P_ALL) si_pid; line: {all}"
    );
    assert_eq!(
        field(all, "code"),
        "1",
        "waitid(P_ALL) si_code; line: {all}"
    );
    assert_eq!(
        field(all, "status"),
        "14",
        "waitid(P_ALL) si_status; line: {all}"
    );

    let reaped = line_with(&first, "waitpid_reaped ");
    assert_eq!(
        field(reaped, "ret"),
        "-1",
        "waitpid after reap ret; line: {reaped}"
    );
    assert_eq!(
        field(reaped, "errno"),
        "10",
        "waitpid after reap ECHILD; line: {reaped}"
    );

    let bad = line_with(&first, "waitid_badptr ");
    assert_eq!(
        field(bad, "ret"),
        "-1",
        "waitid bad pointer ret; line: {bad}"
    );
    assert_eq!(
        field(bad, "errno"),
        "14",
        "waitid bad pointer EFAULT; line: {bad}"
    );

    let bad2 = line_with(&first, "waitid_libc_badptr ");
    assert_eq!(
        field(bad2, "ret"),
        "-1",
        "libc waitid bad pointer ret; line: {bad2}"
    );
    assert_eq!(
        field(bad2, "errno"),
        "14",
        "libc waitid bad pointer EFAULT; line: {bad2}"
    );
}

#[test]
fn det_system_waits_on_glibc_real_child_pid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "system");
    let second = run_det(&bin, "system");
    assert_eq!(first, second, "system probe output must be deterministic");
    for (prefix, code, rc) in [("system_zero", "0", "0"), ("system_seven", "7", "1792")] {
        let line = line_with(&first, &format!("{prefix} "));
        assert_eq!(field(line, "rc"), rc, "{prefix} rc; line: {line}");
        assert_eq!(field(line, "exited"), "1", "{prefix} exited; line: {line}");
        assert_eq!(
            field(line, "code"),
            code,
            "{prefix} exit code; line: {line}"
        );
    }
}

#[test]
fn det_wait_real_handles_return_real_pids() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    for _run in 0..2 {
        let out = run_det(&bin, "real-handle");
        for (prefix, code) in [("wait_real_pid", "31"), ("wait_real_sys", "32")] {
            let line = line_with(&out, &format!("{prefix} "));
            let real = field(line, "real_pid");
            let virt = field(line, "virtual_pid");
            assert_ne!(
                real, virt,
                "{prefix} real and virtual must differ; line: {line}"
            );
            assert_eq!(
                field(line, "ret"),
                real,
                "{prefix} wait on real handle must return real pid; line: {line}"
            );
            assert_eq!(
                field(line, "match_real"),
                "1",
                "{prefix} match_real; line: {line}"
            );
            assert_eq!(
                field(line, "is_virtual"),
                "0",
                "{prefix} is_virtual; line: {line}"
            );
            assert_eq!(field(line, "errno"), "0", "{prefix} errno; line: {line}");
            assert_eq!(field(line, "code"), code, "{prefix} status; line: {line}");
        }
        let line = line_with(&out, "wait_real_waitid ");
        let real = field(line, "real_pid");
        let virt = field(line, "virtual_pid");
        assert_ne!(
            real, virt,
            "wait_real_waitid real and virtual must differ; line: {line}"
        );
        assert_eq!(
            field(line, "ret"),
            "0",
            "wait_real_waitid ret; line: {line}"
        );
        assert_eq!(
            field(line, "errno"),
            "0",
            "wait_real_waitid errno; line: {line}"
        );
        assert_eq!(
            field(line, "si_pid"),
            real,
            "waitid(P_PID) on real handle must report real pid; line: {line}"
        );
        assert_eq!(
            field(line, "match_real"),
            "1",
            "wait_real_waitid match_real; line: {line}"
        );
        assert_eq!(
            field(line, "is_virtual"),
            "0",
            "wait_real_waitid is_virtual; line: {line}"
        );
        assert_eq!(
            field(line, "code"),
            "1",
            "wait_real_waitid si_code; line: {line}"
        );
        assert_eq!(
            field(line, "status"),
            "33",
            "wait_real_waitid si_status; line: {line}"
        );
    }
}

#[test]
fn det_posix_spawn_and_spawnp_return_virtual_pid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "spawn");
    let second = run_det(&bin, "spawn");
    assert_eq!(first, second, "spawn probe output must be deterministic");

    let spawnp_available = !first.contains("spawnp unavailable");
    if !spawnp_available {
        eprintln!("skipping spawnp assertions: /proc/self/exe unavailable on this host");
    }
    for (prefix, wait_prefix) in [("spawn ", "spawn_wait "), ("spawnp ", "spawnp_wait ")] {
        if prefix == "spawnp " && !spawnp_available {
            continue;
        }
        let line = line_with(&first, prefix);
        let child = field(line, "child_vpid");
        assert_eq!(field(line, "rc"), "0", "{prefix} rc; line: {line}");
        assert_eq!(
            field(line, "return"),
            child,
            "{prefix} return must match child vpid; line: {line}"
        );
        assert_eq!(
            field(line, "match"),
            "1",
            "{prefix} return mismatch; line: {line}"
        );
        assert_eq!(
            field(line, "ppid_ok"),
            "1",
            "{prefix} child getppid must be parent vpid; line: {line}"
        );
        let wait = line_with(&first, wait_prefix);
        assert_eq!(
            field(wait, "ret"),
            child,
            "{wait_prefix} waitpid; line: {wait}"
        );
        assert_eq!(
            field(wait, "errno"),
            "0",
            "{wait_prefix} errno; line: {wait}"
        );
        assert_eq!(
            field(wait, "match"),
            "1",
            "{wait_prefix} match; line: {wait}"
        );
        assert_eq!(
            field(wait, "code"),
            "6",
            "{wait_prefix} status; line: {wait}"
        );
    }
}

#[test]
fn det_pid_map_full_fails_spawns_with_eagain_without_losing_vpids() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "capacity");
    let second = run_det(&bin, "capacity");
    assert_eq!(first, second, "capacity probe output must be deterministic");
    let line = line_with(&first, "capacity ");
    assert_eq!(
        field(line, "ok"),
        "31",
        "32-slot table holds the root mapping plus 31 live children; line: {line}"
    );
    assert_eq!(
        field(line, "eagain"),
        "17",
        "remaining spawns must get EAGAIN; line: {line}"
    );
    assert_eq!(
        field(line, "other"),
        "0",
        "spawn failures must be EAGAIN only; line: {line}"
    );
    assert_eq!(
        field(line, "alive"),
        "31",
        "every returned vpid resolves alive; line: {line}"
    );
    assert_eq!(
        field(line, "nohang_bad"),
        "0",
        "no returned vpid may leak; line: {line}"
    );
    assert_eq!(
        field(line, "posix_rc"),
        "11",
        "posix_spawn at capacity must return EAGAIN; line: {line}"
    );
    assert_eq!(
        field(line, "posix_pid0"),
        "1",
        "failed posix_spawn must not write a pid; line: {line}"
    );
    assert_eq!(
        field(line, "clone_rc"),
        "-1",
        "over-limit raw clone must fail without creating a child; line: {line}"
    );
    assert_eq!(
        field(line, "clone_errno"),
        "11",
        "over-limit raw clone must return EAGAIN; line: {line}"
    );
    assert_eq!(
        field(line, "spp_rc"),
        "11",
        "over-limit posix_spawnp must return EAGAIN; line: {line}"
    );
    assert_eq!(
        field(line, "spp_pid0"),
        "1",
        "failed posix_spawnp must not write a pid; line: {line}"
    );
    assert_eq!(
        field(line, "reaped"),
        "31",
        "every returned vpid waits and reaps; line: {line}"
    );
    assert_eq!(
        field(line, "reap_bad"),
        "0",
        "no successful child may fail waitpid; line: {line}"
    );
    assert_eq!(
        field(line, "orphan_echild"),
        "1",
        "no unregistered child may remain after capacity failures; line: {line}"
    );
    assert_eq!(
        field(line, "orphan_raw"),
        "0",
        "waitpid(-1) must never return a raw host pid; line: {line}"
    );
    let last = field(line, "last_vpid");
    assert_eq!(
        last,
        (4243 + 31).to_string(),
        "failed spawns must consume no virtual pid; line: {line}"
    );
    assert_eq!(
        field(line, "last_match"),
        "1",
        "last fork returns its vpid; line: {line}"
    );
    assert_eq!(
        field(line, "any_ret"),
        last,
        "waitpid(-1) returns the virtual pid; line: {line}"
    );
    assert_eq!(
        field(line, "any_match"),
        "1",
        "waitpid(-1) matches child vpid; line: {line}"
    );
    assert_eq!(
        field(line, "any_errno"),
        "0",
        "waitpid(-1) errno; line: {line}"
    );
    assert_eq!(
        field(line, "any_code"),
        "42",
        "waitpid(-1) status; line: {line}"
    );
}

#[test]
fn det_sigchld_siginfo_translates_to_virtual_pid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld");
    let second = run_det(&bin, "sigchld");
    assert_eq!(first, second, "sigchld probe output must be deterministic");
    for needle in [
        "sigchld_info install=0 install_errno=0 query=0 query_errno=0 q_handler=1 q_info=1 q_restart=1 q_mask=1 calls=1 si_pid=4243 si_pid_match=1 si_code=1 si_status=23 wait=4243 wait_errno=0 wait_match=1 code=23",
        "sigchld_simple install=0 install_errno=0 query=0 query_errno=0 q_handler=1 calls=1 wait=4244 wait_errno=0 wait_match=1 code=17",
        "sigchld_dispositions ign_install=0 ign_query=0 ign_match=1 dfl_install=0 dfl_query=0 dfl_match=1 restore=0 restore_query=0 restore_match=1",
    ] {
        assert!(
            first.contains(needle),
            "sigchld probe missing {needle:?}; full output:\n{first}"
        );
    }
}

#[test]
fn det_setpgid_and_negative_process_group_waits_use_virtual_ids() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "pgid");
    let second = run_det(&bin, "pgid");
    assert_eq!(first, second, "pgid probe output must be deterministic");
    for needle in [
        "pgid_leader vpid=4243 set=0 set_errno=0 getpgid=4243 getpgid_errno=0 sys_getpgid=4243 sys_errno=0 parent_getpgid0=4242 parent_pgid0_errno=0 kill_neg=0 kill_errno=0 nohang=0 nohang_errno=0 wait_neg=4243 wait_errno=0 wait_match=1 code=33",
        "pgid_self vpid=4244 child_set=0 child_set_errno=0 child_self_pgid=4244 child_kill_neg=0 child_kill_errno=0 parent_getpgid=4244 parent_getpgid_errno=0 waitid_ret=0 waitid_errno=0 waitid_matchpid=1 waitid_code=1 waitid_status=34",
    ] {
        assert!(
            first.contains(needle),
            "pgid probe missing {needle:?}; full output:\n{first}"
        );
    }
}

#[test]
fn det_waitid_pgid_zero_translates_si_pid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "waitid-pgid0");
    let second = run_det(&bin, "waitid-pgid0");
    assert_eq!(first, second, "waitid pgid0 probe must be deterministic");
    let needle = "waitidpgid0 cvpid=4243 ret=0 errno=0 sipid=4243 match=1 code=1 status=37";
    assert!(
        first.contains(needle),
        "waitid pgid0 probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_process_group_identity_survives_join() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let joined = run_det(&bin, "pgid-joined");
    let joined2 = run_det(&bin, "pgid-joined");
    assert_eq!(joined, joined2, "pgid joined probe must be deterministic");
    let needle = "pgid_joined a_vpid=4243 b_vpid=4244 a_set=0 a_errno=0 b_set=0 b_errno=0 pga=4243 pgae=0 pgb=4243 pgbe=0 pgb_real=4243 pgbre=0 pga_real=4243 pgare=0 b_self=0 b_self_errno=0";
    assert!(
        joined.contains(needle),
        "pgid joined probe missing {needle:?}; full output:\n{joined}"
    );
}

#[test]
fn det_process_group_identity_survives_leader_reap() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let reaped = run_det(&bin, "pgid-reaped");
    let reaped2 = run_det(&bin, "pgid-reaped");
    assert_eq!(reaped, reaped2, "pgid reaped probe must be deterministic");
    let needle = "pgid_reaped a_vpid=4243 b_vpid=4244 c_vpid=4245 a_set=0 a_errno=0 b_set=0 b_errno=0 a_wait=4243 a_wait_errno=0 c_set=0 c_set_errno=0 pgid_b=4243 pgid_b_errno=0 pgid_c=4243 pgid_c_errno=0 kill_neg=0 kill_errno=0 nohang=0 nohang_errno=0 waitid_ret=0 waitid_errno=0 waitid_sipid=4244 waitid_match=1 waitid_code=1 waitid_status=34 wait4_ret=4245 wait4_errno=0 wait4_match=1 wait4_status=35 kill_dead=-1 kill_dead_errno=3";
    assert!(
        reaped.contains(needle),
        "pgid reaped probe missing {needle:?}; full output:\n{reaped}"
    );
}

#[test]
fn det_failed_vfork_exec_does_not_consume_vpid_or_leak_mapping() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "vfork-fail-exec");
    let second = run_det(&bin, "vfork-fail-exec");
    assert_eq!(
        first, second,
        "vfork failed exec probe must be deterministic"
    );
    let needle = "vforkfailexec parent_vpid=4242 ret_positive=1 ret_is_4243=0 wait_match=1 wait_errno=0 code=77 next_vpid=4243 match_return=1";
    assert!(
        first.contains(needle),
        "vfork failed exec probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_failed_posix_spawn_does_not_consume_vpid_or_leak_mapping() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "spawn-fail");
    let second = run_det(&bin, "spawn-fail");
    assert_eq!(first, second, "spawn failed probe must be deterministic");
    let needle =
        "spawnfail rc=2 pid0=1 rc2=2 pid20=1 any=-1 any_errno=10 next_vpid=4243 last_match=1";
    assert!(
        first.contains(needle),
        "spawn failed probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_si_pid_translates_after_map_cleared_and_reused() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-delayed");
    let second = run_det(&bin, "sigchld-delayed");
    assert_eq!(first, second, "sigchld delayed probe must be deterministic");
    let needle = "sigchlddelayed c1_vpid=4243 pg1=-1 pg1_errno=3 calls1=1 hpid1=4243 match1=1 c2_vpid=4244 pg2=-1 pg2_errno=3 calls2=1 hpid2=4244 match2=1 c3_vpid=4245 pg3=-1 pg3_errno=3 c4_vpid=4246 pg4=-1 pg4_errno=3 reuse_calls=1 reuse_virtual=1";
    assert!(
        first.contains(needle),
        "sigchld delayed probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_sigaction_concurrent_safe() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-concurrent");
    let second = run_det(&bin, "sigchld-concurrent");
    assert_eq!(
        first, second,
        "sigchld concurrent probe must be deterministic"
    );
    let needle = "sigchldconc bad=0 queries=80000";
    assert!(
        first.contains(needle),
        "sigchld concurrent probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_process_group_member_getpgid_matches_group_leader() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "pgid-member");
    let second = run_det(&bin, "pgid-member");
    assert_eq!(first, second, "pgid member probe must be deterministic");
    let needle = "pgid_member a_vpid=4243 b_vpid=4244 a_set=0 a_errno=0 a_pgid0=4243 b_set=0 b_errno=0 b_pgid0=4243 parent_getpgid_b=4243 parent_getpgid_b_errno=0 parent_getpgid_b_real=4243 parent_getpgid_b_real_errno=0 kill_neg=0 kill_errno=0 nohang=0 nohang_errno=0 wait_neg=4244 wait_neg_errno=0 wait_neg_match=1 wait_neg_code=41";
    assert!(
        first.contains(needle),
        "pgid member probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_setpgid_to_reported_default_root_group_succeeds() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "pgid-root");
    let second = run_det(&bin, "pgid-root");
    assert_eq!(first, second, "pgid root probe must be deterministic");
    for needle in [
        "pgid_root parent_pgid=4242 set_parent=0 set_parent_errno=0 pg_after_parent=4242 pg_after_parent_errno=0 zero=0 zero_errno=0 pg_after_zero=4243 pg_after_zero_errno=0 neg=-1 neg_errno=22",
        "pgid_root_child vpid=4244 selfpg=4242 join_current=0 join_errno=0 zero=0 zero_errno=0 pg_zero=4244 back=0 back_errno=0 pg_back=4242",
    ] {
        assert!(
            first.contains(needle),
            "pgid root probe missing {needle:?}; full output:\n{first}"
        );
    }
}

#[test]
fn det_pid_map_reclaims_dead_reservation() {
    use std::io::{Seek, SeekFrom, Write};
    use std::mem::offset_of;
    use tear_det::shm::TearPidMapEntry;
    use tear_det::TearShmRaw;

    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut victim = Command::new("/bin/true")
        .spawn()
        .expect("spawn dead pid source");
    let dead_pid = victim.id();
    let _ = victim.wait();
    assert!(
        dead_pid < 0x8000_0000,
        "host pid fits reservation owner bits"
    );
    let live_root = std::process::id();
    assert_ne!(live_root, dead_pid);
    let packed = TearPidMapEntry::pack(0x8000_0000 | dead_pid, 0);
    let offset = (offset_of!(TearShmRaw, pid_map) + std::mem::size_of::<TearPidMapEntry>()) as u64;
    {
        let mut f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(shm.path())
            .expect("open shm");
        f.seek(SeekFrom::Start(offset)).expect("seek shm slot");
        f.write_all(&packed.to_le_bytes())
            .expect("write reserved slot");
        f.flush().expect("flush reserved slot");
    }
    let out = run_det_with_shm(&bin, "capacity", shm.path());
    let line = line_with(&out, "capacity ");
    assert_eq!(
        field(line, "ok"),
        "31",
        "dead reserved slot must be reclaimed so all 31 child slots are usable; line: {line}"
    );
    assert_eq!(
        field(line, "eagain"),
        "17",
        "only the remaining spawns fail once the dead reservation is reclaimed; line: {line}"
    );
    assert_eq!(
        field(line, "last_vpid"),
        "4274",
        "reclaimed reservation must not consume a vpid; line: {line}"
    );
    assert_eq!(field(line, "orphan_echild"), "1", "line: {line}");
    assert_eq!(field(line, "orphan_raw"), "0", "line: {line}");
}

#[test]
fn det_sigchld_handler_sigaction_reentrant_and_fork_safe() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-signal-safe");
    let second = run_det(&bin, "sigchld-signal-safe");
    assert_eq!(
        first, second,
        "sigchld signal-safe probe must be deterministic"
    );
    let needle = "sigchldsignalsafe reentrant_nonzero=1 reentrant_bad=0 fork_ok=200 fork_fail=0";
    assert!(
        first.contains(needle),
        "sigchld signal-safe probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_concurrent_installs_match_kernel_and_old_actions() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-two-writer");
    let second = run_det(&bin, "sigchld-two-writer");
    assert_eq!(
        first, second,
        "sigchld two-writer probe must be deterministic"
    );
    let needle = "sigchldtwowriter rounds=500 bad=0 final_match=1";
    assert!(
        first.contains(needle),
        "sigchld two-writer probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_history_prefers_newer_shared_entry() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "history-recent-shared");
    let second = run_det(&bin, "history-recent-shared");
    assert_eq!(
        first, second,
        "history recent shared probe must be deterministic"
    );
    let needle = "historynewer child_vpid=4243 hpid=4244 match_shared=1 match_local=0";
    assert!(
        first.contains(needle),
        "history recent shared probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_setsid_session_survives_member_moving_groups() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "setsid-moved");
    let second = run_det(&bin, "setsid-moved");
    assert_eq!(
        first, second,
        "setsid moved group probe must be deterministic"
    );
    let needle = "setsidmoved a_vpid=4243 b_vpid=4244 setsid_ok=1 setsid_errno=0 vpid_ok=1 a_wait=4243 a_wait_errno=0 leader_getpgid=-1 leader_getpgid_errno=3 b_setpgid=0 b_setpgid_errno=0 b_pgid0=4244 b_sid0=4243 after_parent_sid=4243 after_parent_sid_errno=0 after_parent_pgid=4244 after_parent_pgid_errno=0 child_after_sid=4243 child_after_pgid=4244 kill_leader=-1 kill_leader_errno=3 kill_b=0 kill_b_errno=0 nohang_b=0 nohang_b_errno=0 waitid_ret=0 waitid_errno=0 waitid_sipid=4244 waitid_match=1 waitid_status=46";
    assert!(
        first.contains(needle),
        "setsid moved group probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_posix_spawn_large_env_keeps_single_identity() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "spawn-large-env");
    let second = run_det(&bin, "spawn-large-env");
    assert_eq!(first, second, "spawn large env probe must be deterministic");
    let line = line_with(&first, "spawnlarge ");
    for (key, value) in [
        ("rc", "0"),
        ("return", "4243"),
        ("child_vpid", "4243"),
        ("match", "1"),
        ("wait", "4243"),
        ("wait_errno", "0"),
        ("wait_match", "1"),
        ("code", "6"),
        ("next_vpid", "4244"),
        ("next_match", "1"),
        ("child_ppid_ok", "1"),
    ] {
        assert_eq!(
            field(line, key),
            value,
            "spawn large env {key}; line: {line}"
        );
    }
    let line2 = line_with(&first, "spawnlarge520 ");
    for (key, value) in [
        ("rc", "0"),
        ("return", "4245"),
        ("child_vpid", "4245"),
        ("match", "1"),
        ("wait", "4245"),
        ("wait_errno", "0"),
        ("wait_match", "1"),
        ("code", "6"),
        ("next_vpid", "4246"),
        ("next_match", "1"),
        ("child_ppid_ok", "1"),
    ] {
        assert_eq!(
            field(line2, key),
            value,
            "spawn large env 520 {key}; line: {line2}"
        );
    }
}

#[test]
fn det_failed_spawn_restored_reservation_owner_stays_parent() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "reservation-owner");
    let second = run_det(&bin, "reservation-owner");
    assert_eq!(
        first, second,
        "reservation owner probe must be deterministic"
    );
    let needle = "reservationowner observed_nonzero=1 bad_zero=1 spawns_nonzero=1";
    assert!(
        first.contains(needle),
        "reservation owner probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_history_exceeds_shared_ring() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-many");
    let second = run_det(&bin, "sigchld-many");
    assert_eq!(first, second, "sigchld many probe must be deterministic");
    let needle = "sigchldmany count=140 first_vpid=4243 hpid=4243 match=1 calls=1";
    assert!(
        first.contains(needle),
        "sigchld many probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_reuse_live_pid_prefers_old_exit_mapping() {
    use std::mem::offset_of;
    use tear_det::shm::TearPidMapEntry;
    use tear_det::TearShmRaw;

    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let live_parent = std::process::id();
    let map_slot =
        (offset_of!(TearShmRaw, pid_map) + std::mem::size_of::<TearPidMapEntry>()) as u64;
    write_shm_u64(
        shm.path(),
        map_slot,
        TearPidMapEntry::pack(live_parent, 4244),
    );
    let history_off = offset_of!(TearShmRaw, pid_history) as u64;
    write_shm_u64(
        shm.path(),
        history_off,
        TearPidMapEntry::pack(live_parent, 4243),
    );
    let idx_off = offset_of!(TearShmRaw, pid_history_idx) as u64;
    write_shm_u64(shm.path(), idx_off, 1);
    let first = run_det_with_shm(&bin, "sigchld-reuse-live", shm.path());
    let second = run_det_with_shm(&bin, "sigchld-reuse-live", shm.path());
    assert_eq!(
        first, second,
        "sigchld reuse live probe must be deterministic"
    );
    let needle = "sigchldreuselive parent_real_found=1 hpid_exit=4243 match_old=1 hpid_cont=4244 match_live=1";
    assert!(
        first.contains(needle),
        "sigchld reuse live probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_pid_map_reclaims_zombie_owner_reservation() {
    use std::mem::offset_of;
    use std::time::Duration;
    use tear_det::shm::TearPidMapEntry;
    use tear_det::TearShmRaw;

    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut victim = Command::new("/bin/true").spawn().expect("spawn zombie");
    let zombie_pid = victim.id();
    let mut state = None;
    for _ in 0..400 {
        if let Ok(stat) = std::fs::read_to_string(format!("/proc/{zombie_pid}/stat")) {
            if let Some(close) = stat.rfind(')') {
                if let Some(ch) = stat[close + 1..].trim_start().chars().next() {
                    state = Some(ch);
                    if ch == 'Z' {
                        break;
                    }
                }
            }
        }
        std::thread::sleep(Duration::from_millis(5));
    }
    assert_eq!(state, Some('Z'), "victim process must be a zombie owner");
    let slot = (offset_of!(TearShmRaw, pid_map) + std::mem::size_of::<TearPidMapEntry>()) as u64;
    write_shm_u64(
        shm.path(),
        slot,
        TearPidMapEntry::pack(0x8000_0000 | zombie_pid, 0),
    );
    let out = run_det_with_shm(&bin, "capacity", shm.path());
    let _ = victim.wait();
    let line = line_with(&out, "capacity ");
    assert_eq!(
        field(line, "ok"),
        "31",
        "zombie reservation owner must be reclaimed; line: {line}"
    );
    assert_eq!(
        field(line, "eagain"),
        "17",
        "zombie owner reclaim restores full capacity; line: {line}"
    );
    assert_eq!(
        field(line, "last_vpid"),
        "4274",
        "zombie reservation reclaim consumes no vpid; line: {line}"
    );
    assert_eq!(field(line, "orphan_echild"), "1", "line: {line}");
    assert_eq!(field(line, "orphan_raw"), "0", "line: {line}");
}

#[test]
fn det_setsid_registers_process_group_and_translates_ids() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "setsid-group");
    let second = run_det(&bin, "setsid-group");
    assert_eq!(first, second, "setsid group probe must be deterministic");
    let needle = "setsidgroup a_vpid=4243 b_vpid=4244 setsid_ret=4243 setsid_errno=0 vpid=4243 pgid0=4243 sid0=4243 a_wait=4243 a_wait_errno=0 pgid_b=4243 pgid_b_errno=0 sid_b=4243 sid_b_errno=0 kill_neg=0 kill_errno=0 nohang=0 nohang_errno=0 waitid_ret=0 waitid_errno=0 waitid_sipid=4244 waitid_match=1 waitid_status=45 kill_dead=-1 kill_dead_errno=3";
    assert!(
        first.contains(needle),
        "setsid group probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_failed_fork_and_clone_do_not_consume_vpid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "fork-fail");
    let second = run_det(&bin, "fork-fail");
    assert_eq!(first, second, "fork fail probe must be deterministic");
    let needle = "forkfail fork_ret=-1 fork_errno=11 clone_ret=-1 clone_errno=11 next_vpid=4243 next_match=1";
    assert!(
        first.contains(needle),
        "fork fail probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_reservation_release_keeps_newer_reservation_token() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "reservation-token");
    let second = run_det(&bin, "reservation-token");
    assert_eq!(
        first, second,
        "reservation token probe must be deterministic"
    );
    let needle = "reservationtoken preserved=1 overwrites_nonzero=1 attempts_nonzero=1";
    assert!(
        first.contains(needle),
        "reservation token probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_pid_map_keeps_live_reservation() {
    use std::io::{Seek, SeekFrom, Write};
    use std::mem::offset_of;
    use tear_det::shm::TearPidMapEntry;
    use tear_det::TearShmRaw;

    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let live_owner = std::process::id();
    assert!(
        live_owner < 0x8000_0000,
        "live owner fits reservation owner bits"
    );
    let packed = TearPidMapEntry::pack(0x8000_0000 | live_owner, 0);
    let offset = (offset_of!(TearShmRaw, pid_map) + std::mem::size_of::<TearPidMapEntry>()) as u64;
    {
        let mut f = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(shm.path())
            .expect("open shm");
        f.seek(SeekFrom::Start(offset)).expect("seek shm slot");
        f.write_all(&packed.to_le_bytes())
            .expect("write reserved slot");
        f.flush().expect("flush reserved slot");
    }
    let out = run_det_with_shm(&bin, "capacity", shm.path());
    let line = line_with(&out, "capacity ");
    assert_eq!(
        field(line, "ok"),
        "30",
        "a live reservation must keep its slot and capacity guarantee; line: {line}"
    );
    assert_eq!(
        field(line, "eagain"),
        "18",
        "capacity stays one lower while the live reservation exists; line: {line}"
    );
    assert_eq!(
        field(line, "last_vpid"),
        "4273",
        "live reservation remains unmapped and consumes no vpid; line: {line}"
    );
    assert_eq!(field(line, "orphan_echild"), "1", "line: {line}");
    assert_eq!(field(line, "orphan_raw"), "0", "line: {line}");
}

#[test]
fn det_sigchld_delivery_sees_kernel_mask_for_dispatched_action() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-delivery");
    let second = run_det(&bin, "sigchld-delivery");
    assert_eq!(
        first, second,
        "sigchld delivery probe must be deterministic"
    );
    let needle = "sigchlddelivery checked_nonzero=1 bad_zero=1 install_fail_zero=1 old_bad_zero=1 final_match=1";
    assert!(
        first.contains(needle),
        "sigchld delivery probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_recursive_sigsegv_install_stays_consistent() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-recursive");
    let second = run_det(&bin, "sigchld-recursive");
    assert_eq!(
        first, second,
        "sigchld recursive probe must be deterministic"
    );
    let needle = "sigchldrecursive calls_nonzero=1 install_fail_zero=1 old_bad_zero=1 mismatch_zero=1 final_match=1";
    assert!(
        first.contains(needle),
        "sigchld recursive probe missing {needle:?}; full output:\n{first}"
    );
}

#[cfg(target_arch = "x86_64")]
#[test]
fn det_sigchld_vfork_child_does_not_mutate_parent_state() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-vfork");
    let second = run_det(&bin, "sigchld-vfork");
    assert_eq!(first, second, "sigchld vfork probe must be deterministic");
    let needle = "sigchldvfork child_before=0 child_install_zero=1 child_after=1 parent_kind=0 parent_match=1";
    assert!(
        first.contains(needle),
        "sigchld vfork probe missing {needle:?}; full output:\n{first}"
    );
    let first = run_det(&bin, "sigchld-vfork-stress");
    let second = run_det(&bin, "sigchld-vfork-stress");
    assert_eq!(
        first, second,
        "sigchld vfork stress probe must be deterministic"
    );
    let needle = "sigchldvforkstress rounds=30 child_bad=0 writer_bad_zero=1 writer_done_nonzero=1 final_match=1";
    assert!(
        first.contains(needle),
        "sigchld vfork stress probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_bad_pointer_and_siglongjmp_do_not_leak_writer_lock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "sigchld-badptr");
    let second = run_det(&bin, "sigchld-badptr");
    assert_eq!(
        first, second,
        "sigchld bad pointer probe must be deterministic"
    );
    let needle = "sigchldbadptr jumped=0 rc=-1 errno=14 eofault=1 waiter_done=1 waiter_ok=1 installed=1 bad_act_ok=1 bad_old_ok=1 after_bad_ok=1 segv_calls=0";
    assert!(
        first.contains(needle),
        "sigchld bad pointer probe missing {needle:?}; full output:\n{first}"
    );
}

#[test]
fn det_sigchld_history_prefers_newer_local_entry() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "history-recent-local");
    let second = run_det(&bin, "history-recent-local");
    assert_eq!(
        first, second,
        "history recent local probe must be deterministic"
    );
    let needle =
        "historylocal dummy_vpid=4243 child_vpid=4244 hpid=4244 match_local=1 match_shared=0";
    assert!(
        first.contains(needle),
        "history recent local probe missing {needle:?}; full output:\n{first}"
    );
}

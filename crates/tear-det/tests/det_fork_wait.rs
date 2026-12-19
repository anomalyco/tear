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
#include <spawn.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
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

static volatile sig_atomic_t g_chld_calls = 0;
static volatile sig_atomic_t g_chld_pid = 0;
static volatile sig_atomic_t g_chld_code = 0;
static volatile sig_atomic_t g_chld_status = 0;
static volatile sig_atomic_t g_simple_calls = 0;

static void chld_info_handler(int sig, siginfo_t *si, void *uctx) {
    (void)sig;
    (void)uctx;
    g_chld_calls++;
    if (si) {
        g_chld_pid = (int)si->si_pid;
        g_chld_code = (int)si->si_code;
        g_chld_status = (int)si->si_status;
    }
}

static void chld_simple_handler(int sig) {
    (void)sig;
    g_simple_calls++;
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

static pid_t fork_report_real_child(int exit_code, struct real_child_info *ci) {
    int p[2];
    if (pipe(p) != 0) return -1;
    pid_t c = fork();
    if (c == 0) {
        close(p[0]);
        struct real_child_info mine;
        mine.vpid = getpid();
        mine.real_pid = (pid_t)syscall(SYS_gettid);
        (void)!write_all(p[1], &mine, sizeof(mine));
        close(p[1]);
        _exit(exit_code);
    }
    close(p[1]);
    memset(ci, 0, sizeof(*ci));
    if (read_all(p[0], ci, sizeof(*ci)) != 0) {
        ci->vpid = -1;
        ci->real_pid = -1;
    }
    close(p[0]);
    ci->vpid = c;
    return c;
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
    printf("capacity ok=%d eagain=%d other=%d alive=%d nohang_bad=%d posix_rc=%d posix_pid0=%d reaped=%d reap_bad=%d orphan_echild=%d orphan_raw=%d last_vpid=%d last_match=%d any_ret=%d any_match=%d any_errno=%d any_code=%d\n",
           ok, eagain, other, alive, nohang_bad, sp_rc, sp_pid == 0 ? 1 : 0,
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
        .arg("-o")
        .arg(&bin_path)
        .arg(&c_path)
        .status()
        .expect("invoke cc");
    assert!(st.success(), "cc failed for det_fork_wait_probe");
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

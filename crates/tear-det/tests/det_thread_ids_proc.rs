//! Linux thread id and thread proc file virtualization tests for libtear_det.
//!
//! Probes are compiled C programs run under a fresh TEAR_SHM via DetEnv (the
//! same LD_PRELOAD path `tear det exec` uses). They check libc and raw syscall
//! gettid agreement, per-thread virtual tids, warm trial reset behavior, and
//! the virtual /proc thread-self and task views.

#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Write};
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS};

const TEAR_VTID_BASE: u64 = 0x4000_0000;
const TEAR_VTID_MAX: u64 = 0x7fff_ffff;
const VTID_BASE: i64 = TEAR_VTID_BASE as i64;
const VTID_MAX: i64 = TEAR_VTID_MAX as i64;

const PROBE_C: &str = r#"
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <limits.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

#define PROBE_VTID_BASE 0x40000000LL
#define PROBE_VTID_MAX 0x7fffffffLL

static void read_text(const char *path, char *buf, size_t cap) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) {
        snprintf(buf, cap, "ERR:%d", errno);
        return;
    }
    ssize_t n = read(fd, buf, cap - 1);
    close(fd);
    if (n < 0) n = 0;
    buf[n] = '\0';
}

static void readlink_text(const char *path, char *buf, size_t cap) {
    ssize_t n = readlink(path, buf, cap - 1);
    if (n < 0) {
        snprintf(buf, cap, "ERR:%d", errno);
        return;
    }
    buf[n] = '\0';
}

static long status_field(const char *txt, const char *key) {
    const char *p = strstr(txt, key);
    if (!p) return -9999;
    p += strlen(key);
    while (*p == ' ' || *p == '\t') p++;
    return strtol(p, NULL, 10);
}

typedef struct {
    long pid, ppid, pgrp, session, threads, starttime;
} stat_fields_t;

static stat_fields_t parse_stat(const char *txt) {
    stat_fields_t f = { -1, -1, -1, -1, -1, -1 };
    char *end = NULL;
    f.pid = strtol(txt, &end, 10);
    const char *rp = strrchr(txt, ')');
    if (!rp) return f;
    const char *p = rp + 1;
    while (*p == ' ') p++;
    long field = 3;
    while (*p && field <= 22) {
        while (*p == ' ') p++;
        if (!*p) break;
        char *tok_end = NULL;
        long v = strtol(p, &tok_end, 10);
        if (field == 4) f.ppid = v;
        else if (field == 5) f.pgrp = v;
        else if (field == 6) f.session = v;
        else if (field == 20) f.threads = v;
        else if (field == 22) f.starttime = v;
        if (tok_end == p) {
            while (*p && *p != ' ') p++;
        } else {
            p = tok_end;
        }
        field++;
    }
    return f;
}

static void list_dir_clean(const char *path, char *out, size_t cap) {
    DIR *d = opendir(path);
    if (!d) {
        snprintf(out, cap, "ERR:%d", errno);
        return;
    }
    size_t len = 0;
    out[0] = '\0';
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        int n = snprintf(out + len, cap - len, "%s%s:%d",
                         len ? " " : "", e->d_name, (int)e->d_type);
        if (n > 0 && (size_t)n < cap - len) len += (size_t)n;
        else if (n > 0) len = cap - 1;
    }
    closedir(d);
}

static int read_proc_summary(const char *status_path, const char *stat_path,
                             char *out, size_t cap) {
    char status[2048];
    char stat[2048];
    read_text(status_path, status, sizeof(status));
    read_text(stat_path, stat, sizeof(stat));
    stat_fields_t sf = parse_stat(stat);
    int n = snprintf(out, cap,
        "tgid=%ld pid=%ld ppid=%ld threads=%ld statpid=%ld statppid=%ld pgrp=%ld sess=%ld start=%ld",
        status_field(status, "Tgid:"), status_field(status, "Pid:"),
        status_field(status, "PPid:"), status_field(status, "Threads:"),
        sf.pid, sf.ppid, sf.pgrp, sf.session, sf.starttime);
    return n;
}

typedef struct {
    pid_t libc_a, libc_b, raw_a, raw_b, pid;
} thread_ids_t;

static void *ids_thread(void *arg) {
    thread_ids_t *r = (thread_ids_t *)arg;
    r->pid = getpid();
    r->libc_a = gettid();
    r->libc_b = gettid();
    r->raw_a = (pid_t)syscall(SYS_gettid);
    r->raw_b = (pid_t)syscall(SYS_gettid);
    return NULL;
}

static int mode_ids(void) {
    pid_t pid = getpid();
    pid_t lt = gettid();
    pid_t rt = (pid_t)syscall(SYS_gettid);
    printf("main pid=%d libc=%d raw=%d eq_pid=%d\n",
           (int)pid, (int)lt, (int)rt, (lt == pid && rt == pid) ? 1 : 0);
    for (int i = 0; i < 2; i++) {
        pthread_t th;
        thread_ids_t r = {0};
        if (pthread_create(&th, NULL, ids_thread, &r) != 0) return 10;
        pthread_join(th, NULL);
        printf("worker%d pid=%d libc_a=%d libc_b=%d raw_a=%d raw_b=%d agree=%d\n",
               i, (int)r.pid, (int)r.libc_a, (int)r.libc_b,
               (int)r.raw_a, (int)r.raw_b,
               (r.libc_a == r.libc_b && r.libc_a == r.raw_a && r.raw_a == r.raw_b) ? 1 : 0);
    }
    return 0;
}

typedef struct {
    pid_t tid;
    char summary[512];
    char own_summary[512];
    char task_comm[128];
    char task_statm[128];
    char vpid_task_comm[128];
    char vpid_task_summary[512];
} proc_worker_t;

static void *proc_thread(void *arg) {
    proc_worker_t *r = (proc_worker_t *)arg;
    r->tid = gettid();
    char path[256];
    read_proc_summary("/proc/thread-self/status", "/proc/thread-self/stat",
                      r->summary, sizeof(r->summary));
    snprintf(path, sizeof(path), "/proc/self/task/%d/status", (int)r->tid);
    char status_path[256];
    snprintf(status_path, sizeof(status_path), "%s", path);
    snprintf(path, sizeof(path), "/proc/self/task/%d/stat", (int)r->tid);
    read_proc_summary(status_path, path, r->own_summary, sizeof(r->own_summary));
    snprintf(path, sizeof(path), "/proc/self/task/%d/comm", (int)r->tid);
    read_text(path, r->task_comm, sizeof(r->task_comm));
    snprintf(path, sizeof(path), "/proc/self/task/%d/statm", (int)r->tid);
    read_text(path, r->task_statm, sizeof(r->task_statm));
    pid_t vp = getpid();
    snprintf(path, sizeof(path), "/proc/%d/task/%d/comm", (int)vp, (int)r->tid);
    read_text(path, r->vpid_task_comm, sizeof(r->vpid_task_comm));
    snprintf(path, sizeof(path), "/proc/%d/task/%d/status", (int)vp, (int)r->tid);
    char vp_status[256];
    snprintf(vp_status, sizeof(vp_status), "%s", path);
    snprintf(path, sizeof(path), "/proc/%d/task/%d/stat", (int)vp, (int)r->tid);
    read_proc_summary(vp_status, path, r->vpid_task_summary, sizeof(r->vpid_task_summary));
    return NULL;
}

static int mode_proc(void) {
    pid_t pid = getpid();
    pid_t tid = gettid();
    pid_t rtid = (pid_t)syscall(SYS_gettid);
    printf("main_pid=%d main_tid=%d main_raw=%d\n", (int)pid, (int)tid, (int)rtid);
    char link[512];
    readlink_text("/proc/self", link, sizeof(link));
    printf("self_link=%s\n", link);
    readlink_text("/proc/thread-self", link, sizeof(link));
    printf("thread_self_link=%s\n", link);
    char summary[512];
    read_proc_summary("/proc/thread-self/status", "/proc/thread-self/stat",
                      summary, sizeof(summary));
    printf("thread_self %s\n", summary);
    char path[256];
    snprintf(path, sizeof(path), "/proc/self/task/%d/status", (int)tid);
    char main_status[256];
    snprintf(main_status, sizeof(main_status), "%s", path);
    snprintf(path, sizeof(path), "/proc/self/task/%d/stat", (int)tid);
    read_proc_summary(main_status, path, summary, sizeof(summary));
    printf("task_main %s\n", summary);
    snprintf(path, sizeof(path), "/proc/%d/task/%d/status", (int)pid, (int)tid);
    char vpid_status[256];
    snprintf(vpid_status, sizeof(vpid_status), "%s", path);
    snprintf(path, sizeof(path), "/proc/%d/task/%d/stat", (int)pid, (int)tid);
    read_proc_summary(vpid_status, path, summary, sizeof(summary));
    printf("vpid_task_main %s\n", summary);
    char list[1024];
    list_dir_clean("/proc/self/task", list, sizeof(list));
    printf("initial_task_list=%s\n", list);
    snprintf(path, sizeof(path), "/proc/%d/task", (int)pid);
    list_dir_clean(path, list, sizeof(list));
    printf("initial_vpid_task_list=%s\n", list);

    for (int i = 0; i < 2; i++) {
        pthread_t th;
        proc_worker_t r;
        memset(&r, 0, sizeof(r));
        if (pthread_create(&th, NULL, proc_thread, &r) != 0) return 20;
        pthread_join(th, NULL);
        printf("worker%d_tid=%d\n", i, (int)r.tid);
        printf("worker%d_thread_self %s\n", i, r.summary);
        printf("worker%d_task %s\n", i, r.own_summary);
        printf("worker%d_vpid_task %s\n", i, r.vpid_task_summary);
        r.task_comm[strcspn(r.task_comm, "\n")] = '\0';
        r.vpid_task_comm[strcspn(r.vpid_task_comm, "\n")] = '\0';
        r.task_statm[strcspn(r.task_statm, "\n")] = '\0';
        printf("worker%d_comm=%s vpid_comm=%s statm=%s\n",
               i, r.task_comm, r.vpid_task_comm, r.task_statm);
    }
    list_dir_clean("/proc/self/task", list, sizeof(list));
    printf("final_task_list=%s\n", list);
    snprintf(path, sizeof(path), "/proc/%d/task", (int)pid);
    list_dir_clean(path, list, sizeof(list));
    printf("final_vpid_task_list=%s\n", list);

    snprintf(path, sizeof(path), "/proc/self/task/%d/status", 1);
    char one_status[256];
    snprintf(one_status, sizeof(one_status), "%s", path);
    snprintf(path, sizeof(path), "/proc/self/task/%d/stat", 1);
    read_proc_summary(one_status, path, summary, sizeof(summary));
    printf("task_one %s\n", summary);

    struct stat st;
    const char *kind1 = (stat("/proc/self/task/1", &st) == 0) ? (S_ISDIR(st.st_mode) ? "dir" : "other") : "err";
    char vp_status_path[256];
    snprintf(vp_status_path, sizeof(vp_status_path), "/proc/%d/task/1/status", (int)pid);
    const char *kind2 = (stat(vp_status_path, &st) == 0) ? (S_ISREG(st.st_mode) ? "reg" : "other") : "err";
    snprintf(path, sizeof(path), "/proc/%d", (int)pid);
    const char *kind3 = (stat(path, &st) == 0) ? (S_ISDIR(st.st_mode) ? "dir" : "other") : "err";
    snprintf(path, sizeof(path), "/proc/%d/task", (int)pid);
    const char *kind4 = (stat(path, &st) == 0) ? (S_ISDIR(st.st_mode) ? "dir" : "other") : "err";
    printf("stats task1=%s vpidstatus=%s vpid=%s vpidtask=%s\n", kind1, kind2, kind3, kind4);
    return 0;
}

static int persistent_cmd_r = -1;
static int persistent_res_w = -1;
struct worker_reply { pid_t tid, raw, pid; };

static void *persistent_thread(void *arg) {
    (void)arg;
    char c;
    while (read(persistent_cmd_r, &c, 1) == 1) {
        struct worker_reply r;
        r.tid = gettid();
        r.raw = (pid_t)syscall(SYS_gettid);
        r.pid = getpid();
        (void)!write(persistent_res_w, &r, sizeof(r));
    }
    return NULL;
}

static void *temp_thread(void *arg) {
    thread_ids_t *r = (thread_ids_t *)arg;
    r->pid = getpid();
    r->libc_a = gettid();
    r->libc_b = gettid();
    r->raw_a = (pid_t)syscall(SYS_gettid);
    r->raw_b = (pid_t)syscall(SYS_gettid);
    return NULL;
}

static int mode_warm(void) {
    int cmd[2], res[2];
    if (pipe(cmd) != 0 || pipe(res) != 0) return 30;
    persistent_cmd_r = cmd[0];
    persistent_res_w = res[1];
    pthread_t th;
    if (pthread_create(&th, NULL, persistent_thread, NULL) != 0) return 31;
    for (int trial = 0; trial < 3; trial++) {
        pid_t pid = getpid();
        pid_t main_tid = gettid();
        pid_t main_raw = (pid_t)syscall(SYS_gettid);
        char cmd_c = 'x';
        (void)!write(cmd[1], &cmd_c, 1);
        struct worker_reply wr;
        ssize_t got = read(res[0], &wr, sizeof(wr));
        if (got != (ssize_t)sizeof(wr)) return 32;
        pthread_t tmp;
        thread_ids_t tr = {0};
        if (pthread_create(&tmp, NULL, temp_thread, &tr) != 0) return 33;
        pthread_join(tmp, NULL);
        char list[1024];
        list_dir_clean("/proc/self/task", list, sizeof(list));
        printf("trial=%d pid=%d main=%d main_raw=%d worker=%d worker_raw=%d worker_pid=%d temp=%d temp_raw=%d temp_pid=%d list=%s\n",
               trial, (int)pid, (int)main_tid, (int)main_raw,
               (int)wr.tid, (int)wr.raw, (int)wr.pid,
               (int)tr.libc_a, (int)tr.raw_a, (int)tr.pid, list);
        printf("TRIAL_END\n");
        fflush(stdout);
        if (trial < 2) {
            if (getchar() == EOF) return 34;
        }
    }
    close(cmd[1]);
    pthread_join(th, NULL);
    close(cmd[0]);
    close(res[0]);
    close(res[1]);
    return 0;
}

struct hold_worker {
    volatile int tid;
    volatile int ready;
    volatile int stop;
};

static void *hold_thread(void *arg) {
    struct hold_worker *w = (struct hold_worker *)arg;
    w->tid = gettid();
    __atomic_store_n(&w->ready, 1, __ATOMIC_RELEASE);
    while (!__atomic_load_n(&w->stop, __ATOMIC_ACQUIRE)) sched_yield();
    return NULL;
}

static int file_contains(const char *path, const char *needle) {
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    char buf[8192];
    ssize_t n = read(fd, buf, sizeof(buf));
    close(fd);
    if (n < 0) n = 0;
    size_t nl = strlen(needle);
    for (ssize_t i = 0; i + (ssize_t)nl <= n; i++) {
        if (memcmp(buf + i, needle, nl) == 0) return 1;
    }
    return 0;
}

static int fd_contains(int fd, const char *needle) {
    char buf[8192];
    ssize_t n = read(fd, buf, sizeof(buf));
    if (n < 0) return -1;
    size_t nl = strlen(needle);
    for (ssize_t i = 0; i + (ssize_t)nl <= n; i++) {
        if (memcmp(buf + i, needle, nl) == 0) return 1;
    }
    return 0;
}

static int find_dirent_ino(const char *dir, const char *name, unsigned long long *ino, int *type) {
    DIR *d = opendir(dir);
    if (!d) return -1;
    int found = 0;
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        if (strcmp(e->d_name, name) == 0) {
            *ino = (unsigned long long)e->d_ino;
            *type = (int)e->d_type;
            found = 1;
            break;
        }
    }
    closedir(d);
    return found ? 0 : -1;
}

static void spawn_hold(struct hold_worker *w, pthread_t *th) {
    memset(w, 0, sizeof(*w));
    if (pthread_create(th, NULL, hold_thread, w) != 0) {
        printf("hold_create_failed\n");
        exit(70);
    }
    while (!__atomic_load_n(&w->ready, __ATOMIC_ACQUIRE)) sched_yield();
}

static int mode_traversal(void) {
    struct hold_worker w;
    pthread_t th;
    spawn_hold(&w, &th);
    int pid = (int)getpid();
    char paths[24][256];
    int npaths = 0;
    snprintf(paths[npaths++], 256, "/proc/self/task/%d/../../status", (int)w.tid);
    snprintf(paths[npaths++], 256, "/proc/%d/task/%d/../../status", pid, (int)w.tid);
    snprintf(paths[npaths++], 256, "/proc/self/task/%d/../../environ", (int)w.tid);
    snprintf(paths[npaths++], 256, "/proc/%d/task/%d/../../environ", pid, (int)w.tid);
    snprintf(paths[npaths++], 256, "/proc/self//task/%d/status", (int)w.tid);
    snprintf(paths[npaths++], 256, "/proc/self/./status");
    snprintf(paths[npaths++], 256, "/proc/self/task//%d/status", (int)w.tid);
    snprintf(paths[npaths++], 256, "/proc/thread-self//status");
    snprintf(paths[npaths++], 256, "/proc/%d/./status", pid);
    snprintf(paths[npaths++], 256, "/proc/self/task/%d/../../../proc/self/status", (int)w.tid);
    snprintf(paths[npaths++], 256, "//proc/self/status");
    snprintf(paths[npaths++], 256, "///proc/self/task/%d/status", (int)w.tid);
    snprintf(paths[npaths++], 256, "/proc/thread-self/../../status");
    snprintf(paths[npaths++], 256, "/proc/thread-self/../../environ");
    snprintf(paths[npaths++], 256, "/proc/self/task/%d/../../../etc/passwd", (int)w.tid);
    snprintf(paths[npaths++], 256, "/proc/self/task/%d/stat/../status", (int)w.tid);
    printf("traversal_count=%d\n", npaths);
    for (int i = 0; i < npaths; i++) {
        struct stat st;
        errno = 0;
        int sr = stat(paths[i], &st);
        int se = errno;
        char buf[2048];
        read_text(paths[i], buf, sizeof(buf));
        if (strstr(paths[i], "environ") != NULL) {
            int leak = file_contains(paths[i], "TEAR_SHM_PATH=");
            printf("traversal%d stat=%d errno=%d env=%d\n", i, sr, se, leak);
        } else if (strncmp(buf, "ERR:", 4) == 0) {
            printf("traversal%d stat=%d errno=%d read=%s\n", i, sr, se, buf);
        } else {
            printf("traversal%d stat=%d errno=%d tgid=%ld pid=%ld ppid=%ld\n",
                   i, sr, se, status_field(buf, "Tgid:"), status_field(buf, "Pid:"),
                   status_field(buf, "PPid:"));
        }
    }
    w.stop = 1;
    pthread_join(th, NULL);
    return 0;
}

static int mode_taskdir(void) {
    struct hold_worker w;
    pthread_t th;
    spawn_hold(&w, &th);
    int pid = (int)getpid();
    int tid = (int)w.tid;
    char path[256];
    char task_dir[64];
    snprintf(task_dir, sizeof(task_dir), "/proc/self/task/%d", tid);
    int fd = open(task_dir, O_RDONLY | O_DIRECTORY);
    char fdpath[64];
    char link[256];
    if (fd >= 0) {
        snprintf(fdpath, sizeof(fdpath), "/proc/self/fd/%d", fd);
        readlink_text(fdpath, link, sizeof(link));
    } else {
        snprintf(link, sizeof(link), "OPEN_ERR:%d", errno);
    }
    printf("open_fd=%d fd_link=%s\n", fd >= 0 ? 1 : 0, link);
    struct stat st_path, st_fd, st_vpid;
    int sp = stat(task_dir, &st_path);
    int sf = fd >= 0 ? fstat(fd, &st_fd) : -1;
    snprintf(path, sizeof(path), "/proc/%d/task/%d", pid, tid);
    int sv = stat(path, &st_vpid);
    printf("dir_inos path_fd=%d vpid_path=%d\n",
           (sp == 0 && sf == 0 && st_path.st_ino == st_fd.st_ino) ? 1 : 0,
           (sv == 0 && sp == 0 && st_vpid.st_ino == st_path.st_ino) ? 1 : 0);
    char list[1024];
    list_dir_clean(task_dir, list, sizeof(list));
    printf("task_dir_list=%s\n", list);
    struct stat st_status, st_fstatat;
    snprintf(path, sizeof(path), "%s/status", task_dir);
    int ss = stat(path, &st_status);
    int sfa = fd >= 0 ? fstatat(fd, "status", &st_fstatat, 0) : -1;
    unsigned long long dino = 0;
    int dtype = 0;
    int dr = find_dirent_ino(task_dir, "status", &dino, &dtype);
    printf("status_inos path_fstatat=%d path_readdir=%d type=%d\n",
           (ss == 0 && sfa == 0 && st_status.st_ino == st_fstatat.st_ino) ? 1 : 0,
           (ss == 0 && dr == 0 && (unsigned long long)st_status.st_ino == dino) ? 1 : 0,
           dtype);
    char buf[2048];
    int sfd = fd >= 0 ? openat(fd, "status", O_RDONLY) : -1;
    if (sfd >= 0) {
        ssize_t n = read(sfd, buf, sizeof(buf) - 1);
        if (n < 0) n = 0;
        buf[n] = '\0';
        close(sfd);
        printf("openat_status tgid=%ld pid=%ld ppid=%ld\n",
               status_field(buf, "Tgid:"), status_field(buf, "Pid:"), status_field(buf, "PPid:"));
    } else {
        printf("openat_status err=%d\n", errno);
    }
    int cfd = fd >= 0 ? openat(fd, "comm", O_RDONLY) : -1;
    if (cfd >= 0) {
        ssize_t n = read(cfd, buf, sizeof(buf) - 1);
        if (n < 0) n = 0;
        buf[n] = '\0';
        close(cfd);
        buf[strcspn(buf, "\n")] = '\0';
        printf("openat_comm=%s\n", buf);
    } else {
        printf("openat_comm err=%d\n", errno);
    }
    int efd = fd >= 0 ? openat(fd, "environ", O_RDONLY) : -1;
    int eleak = efd >= 0 ? fd_contains(efd, "TEAR_SHM_PATH=") : -1;
    if (efd >= 0) close(efd);
    printf("openat_environ=%d\n", eleak);
    if (fd >= 0) {
        errno = 0;
        int bad = openat(fd, "../status", O_RDONLY);
        int e = errno;
        printf("openat_dotdot=%d errno=%d\n", bad, e);
        if (bad >= 0) close(bad);
        close(fd);
    } else {
        printf("openat_dotdot=-1 errno=2\n");
    }
    snprintf(path, sizeof(path), "/proc/%d/task/%d", pid, tid);
    int fd2 = open(path, O_RDONLY | O_DIRECTORY);
    if (fd2 >= 0) {
        snprintf(fdpath, sizeof(fdpath), "/proc/self/fd/%d", fd2);
        readlink_text(fdpath, link, sizeof(link));
        int s2 = openat(fd2, "status", O_RDONLY);
        char line[256] = "";
        if (s2 >= 0) {
            ssize_t n = read(s2, buf, sizeof(buf) - 1);
            if (n < 0) n = 0;
            buf[n] = '\0';
            close(s2);
            snprintf(line, sizeof(line), "tgid=%ld pid=%ld",
                     status_field(buf, "Tgid:"), status_field(buf, "Pid:"));
        }
        printf("vpid_task_dir link=%s status=%s\n", link, line);
        close(fd2);
    } else {
        printf("vpid_task_dir link=ERR:%d status=\n", errno);
    }
    w.stop = 1;
    pthread_join(th, NULL);
    return 0;
}

static int g_dirfd_proc_fd = -1;
struct dirfd_worker_res {
    int fd_ok;
    char fd_link[128];
    char status_line[128];
    char readlinkat_link[128];
};
static void *dirfd_worker(void *arg) {
    struct dirfd_worker_res *r = (struct dirfd_worker_res *)arg;
    int fd = openat(g_dirfd_proc_fd, "thread-self", O_RDONLY | O_DIRECTORY);
    r->fd_ok = fd >= 0 ? 1 : 0;
    if (fd >= 0) {
        char fp[64];
        snprintf(fp, sizeof(fp), "/proc/self/fd/%d", fd);
        readlink_text(fp, r->fd_link, sizeof(r->fd_link));
        int sfd = openat(fd, "status", O_RDONLY);
        if (sfd >= 0) {
            char buf[1024];
            ssize_t n = read(sfd, buf, sizeof(buf) - 1);
            if (n < 0) n = 0;
            buf[n] = '\0';
            close(sfd);
            snprintf(r->status_line, sizeof(r->status_line), "tgid=%ld pid=%ld ppid=%ld",
                     status_field(buf, "Tgid:"), status_field(buf, "Pid:"), status_field(buf, "PPid:"));
        } else {
            snprintf(r->status_line, sizeof(r->status_line), "ERR:%d", errno);
        }
        close(fd);
    } else {
        snprintf(r->fd_link, sizeof(r->fd_link), "ERR:%d", errno);
        snprintf(r->status_line, sizeof(r->status_line), "ERR:%d", errno);
    }
    char lk[128];
    ssize_t rn = readlinkat(g_dirfd_proc_fd, "thread-self", lk, sizeof(lk) - 1);
    if (rn >= 0) { lk[rn] = '\0'; snprintf(r->readlinkat_link, sizeof(r->readlinkat_link), "%s", lk); }
    else snprintf(r->readlinkat_link, sizeof(r->readlinkat_link), "ERR:%d", errno);
    return NULL;
}

static int mode_dirfd(void) {
    struct hold_worker w;
    pthread_t th;
    spawn_hold(&w, &th);
    int pid = (int)getpid();
    int tid = (int)w.tid;
    char tid_status[32];
    snprintf(tid_status, sizeof(tid_status), "%d/status", tid);
    char task_status_path[128];
    snprintf(task_status_path, sizeof(task_status_path), "/proc/self/task/%d/status", tid);
    char self_task_status[64];
    snprintf(self_task_status, sizeof(self_task_status), "task/%d/status", tid);
    int pfd = open("/proc", O_RDONLY | O_DIRECTORY);
    g_dirfd_proc_fd = pfd;
    char link[256];
    ssize_t rn = readlinkat(pfd, "thread-self", link, sizeof(link) - 1);
    if (rn >= 0) { link[rn] = '\0'; printf("pfd_thread_self_link=%s\n", link); }
    else printf("pfd_thread_self_link=ERR:%d\n", errno);
    int tsfd = openat(pfd, "thread-self", O_RDONLY | O_DIRECTORY);
    char fdpath[64];
    if (tsfd >= 0) {
        snprintf(fdpath, sizeof(fdpath), "/proc/self/fd/%d", tsfd);
        readlink_text(fdpath, link, sizeof(link));
        int sfd = openat(tsfd, "status", O_RDONLY);
        char buf[2048];
        if (sfd >= 0) {
            ssize_t n = read(sfd, buf, sizeof(buf) - 1);
            if (n < 0) n = 0;
            buf[n] = '\0';
            close(sfd);
            printf("main_tsfd link=%s tgid=%ld pid=%ld ppid=%ld\n", link,
                   status_field(buf, "Tgid:"), status_field(buf, "Pid:"), status_field(buf, "PPid:"));
        } else {
            printf("main_tsfd link=%s err=%d\n", link, errno);
        }
        int efd = openat(tsfd, "environ", O_RDONLY);
        int leak = efd >= 0 ? fd_contains(efd, "TEAR_SHM_PATH=") : -1;
        if (efd >= 0) close(efd);
        printf("main_tsfd_environ=%d\n", leak);
        close(tsfd);
    } else {
        printf("main_tsfd link=ERR:%d err=%d\n", errno, errno);
    }
    int tfd = open("/proc/self/task", O_RDONLY | O_DIRECTORY);
    char buf[2048];
    if (tfd >= 0) {
        int sfd = openat(tfd, tid_status, O_RDONLY);
        if (sfd >= 0) {
            ssize_t n = read(sfd, buf, sizeof(buf) - 1);
            if (n < 0) n = 0;
            buf[n] = '\0';
            close(sfd);
            printf("tfd_1_status tgid=%ld pid=%ld\n",
                   status_field(buf, "Tgid:"), status_field(buf, "Pid:"));
        } else {
            printf("tfd_1_status err=%d\n", errno);
        }
        struct stat st_fst, st_stat;
        int fa = fstatat(tfd, tid_status, &st_fst, 0);
        int sa = stat(task_status_path, &st_stat);
        printf("tfd_1_status_ino_eq=%d\n",
               (fa == 0 && sa == 0 && st_fst.st_ino == st_stat.st_ino) ? 1 : 0);
        errno = 0;
        int bad = openat(tfd, "../status", O_RDONLY);
        int e = errno;
        printf("tfd_dotdot=%d errno=%d\n", bad, e);
        if (bad >= 0) close(bad);
        close(tfd);
    } else {
        printf("tfd_open_err=%d\n", errno);
    }
    int selfd = open("/proc/self", O_RDONLY | O_DIRECTORY);
    if (selfd >= 0) {
        snprintf(fdpath, sizeof(fdpath), "/proc/self/fd/%d", selfd);
        readlink_text(fdpath, link, sizeof(link));
        int sfd = openat(selfd, "status", O_RDONLY);
        char line[128] = "";
        if (sfd >= 0) {
            ssize_t n = read(sfd, buf, sizeof(buf) - 1);
            if (n < 0) n = 0;
            buf[n] = '\0';
            close(sfd);
            snprintf(line, sizeof(line), "tgid=%ld pid=%ld",
                     status_field(buf, "Tgid:"), status_field(buf, "Pid:"));
        }
        printf("selfd link=%s status=%s\n", link, line);
        int sfd2 = openat(selfd, self_task_status, O_RDONLY);
        char line2[128] = "";
        if (sfd2 >= 0) {
            ssize_t n = read(sfd2, buf, sizeof(buf) - 1);
            if (n < 0) n = 0;
            buf[n] = '\0';
            close(sfd2);
            snprintf(line2, sizeof(line2), "tgid=%ld pid=%ld",
                     status_field(buf, "Tgid:"), status_field(buf, "Pid:"));
        }
        printf("selfd_task_status=%s\n", line2);
        close(selfd);
    } else {
        printf("selfd_err=%d\n", errno);
    }
    char vp[64];
    snprintf(vp, sizeof(vp), "/proc/%d", pid);
    int vpfd = open(vp, O_RDONLY | O_DIRECTORY);
    if (vpfd >= 0) {
        snprintf(fdpath, sizeof(fdpath), "/proc/self/fd/%d", vpfd);
        readlink_text(fdpath, link, sizeof(link));
        int sfd = openat(vpfd, self_task_status, O_RDONLY);
        char line[128] = "";
        if (sfd >= 0) {
            ssize_t n = read(sfd, buf, sizeof(buf) - 1);
            if (n < 0) n = 0;
            buf[n] = '\0';
            close(sfd);
            snprintf(line, sizeof(line), "tgid=%ld pid=%ld",
                     status_field(buf, "Tgid:"), status_field(buf, "Pid:"));
        }
        printf("vpfd link=%s task_status=%s\n", link, line);
        close(vpfd);
    } else {
        printf("vpfd_err=%d\n", errno);
    }
    struct dirfd_worker_res wr;
    memset(&wr, 0, sizeof(wr));
    pthread_t wth;
    if (pthread_create(&wth, NULL, dirfd_worker, &wr) != 0) return 40;
    pthread_join(wth, NULL);
    printf("worker_tsfd ok=%d link=%s status=%s readlinkat=%s\n",
           wr.fd_ok, wr.fd_link, wr.status_line, wr.readlinkat_link);
    w.stop = 1;
    pthread_join(th, NULL);
    if (pfd >= 0) close(pfd);
    return 0;
}

static volatile sig_atomic_t g_usr1_count = 0;
static volatile sig_atomic_t g_usr1_value = -1;
static void usr1_info_handler(int sig, siginfo_t *info, void *uctx) {
    (void)sig;
    (void)uctx;
    g_usr1_count++;
    if (info && info->si_code == SI_QUEUE) g_usr1_value = info->si_value.sival_int;
    else g_usr1_value = -1;
}

struct syscalls_res {
    int tid;
    int tgkill_r, tgkill_e;
    int tkill_r, tkill_e;
    int rt_r, rt_e, rt_count, rt_value;
    int raise_r, raise_e, raise_count;
    int pkill_r, pkill_e;
    int getaff_r, getaff_e, getaff_cpu0;
    int setaff_r, setaff_e;
    int getsched_r, getsched_e;
    int getparam_r, getparam_e;
    int getattr_r, getattr_e;
    int getprio_r, getprio_e;
    int setprio_r, setprio_e, getprio_after_r, getprio_after_e;
    long ioprio_r;
    int ioprio_e;
    long pvm_r;
    char pvm_buf[8];
    long pvm_pid_r;
    long pvm_write_r;
    char pvm_write_dst[8];
    int cross_main_r, cross_main_e;
    volatile int ready;
    volatile int go;
    volatile int done;
};

static void *syscalls_worker(void *arg) {
    struct syscalls_res *r = (struct syscalls_res *)arg;
    r->tid = (int)gettid();
    int pid = (int)getpid();
    errno = 0;
    long x = syscall(SYS_tgkill, pid, r->tid, 0);
    r->tgkill_e = errno;
    r->tgkill_r = x == 0 ? 0 : -1;
    errno = 0;
    x = syscall(SYS_tkill, r->tid, 0);
    r->tkill_e = errno;
    r->tkill_r = x == 0 ? 0 : -1;
    g_usr1_count = 0;
    g_usr1_value = -1;
    siginfo_t si;
    memset(&si, 0, sizeof(si));
    si.si_signo = SIGUSR1;
    si.si_code = SI_QUEUE;
    si.si_value.sival_int = 424;
    errno = 0;
    x = syscall(SYS_rt_tgsigqueueinfo, pid, r->tid, SIGUSR1, &si);
    r->rt_e = errno;
    r->rt_r = x == 0 ? 0 : -1;
    r->rt_count = (int)g_usr1_count;
    r->rt_value = (int)g_usr1_value;
    errno = 0;
    x = pthread_kill(pthread_self(), 0);
    r->pkill_e = errno;
    r->pkill_r = x == 0 ? 0 : -1;
    g_usr1_count = 0;
    errno = 0;
    int rr = raise(SIGUSR1);
    r->raise_e = errno;
    r->raise_r = rr;
    r->raise_count = (int)g_usr1_count;
    cpu_set_t set;
    CPU_ZERO(&set);
    errno = 0;
    int gr = sched_getaffinity(r->tid, sizeof(set), &set);
    r->getaff_e = errno;
    r->getaff_r = gr;
    r->getaff_cpu0 = gr == 0 ? (CPU_ISSET(0, &set) ? 1 : 0) : 0;
    CPU_ZERO(&set);
    CPU_SET(0, &set);
    errno = 0;
    int sr = sched_setaffinity(r->tid, sizeof(set), &set);
    r->setaff_e = errno;
    r->setaff_r = sr;
    errno = 0;
    int gs = sched_getscheduler(r->tid);
    r->getsched_e = errno;
    r->getsched_r = gs;
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    errno = 0;
    int gp = sched_getparam(r->tid, &sp);
    r->getparam_e = errno;
    r->getparam_r = gp;
    unsigned char attr[64];
    memset(attr, 0, sizeof(attr));
    errno = 0;
    long ga = syscall(SYS_sched_getattr, r->tid, attr, sizeof(attr), 0);
    r->getattr_e = errno;
    r->getattr_r = ga == 0 ? 0 : -1;
    errno = 0;
    int pr = getpriority(PRIO_PROCESS, r->tid);
    r->getprio_e = errno;
    r->getprio_r = pr;
    errno = 0;
    int ps = setpriority(PRIO_PROCESS, r->tid, 10);
    r->setprio_e = errno;
    r->setprio_r = ps;
    errno = 0;
    int pa = getpriority(PRIO_PROCESS, r->tid);
    r->getprio_after_e = errno;
    r->getprio_after_r = pa;
    errno = 0;
    r->ioprio_r = syscall(SYS_ioprio_get, 1, r->tid);
    r->ioprio_e = errno;
    char src[8] = "abcd";
    char dst[8] = {0};
    struct iovec li = { dst, 4 };
    struct iovec ri = { src, 4 };
    errno = 0;
    r->pvm_r = syscall(SYS_process_vm_readv, r->tid, &li, 1, &ri, 1, 0);
    if (r->pvm_r == 4) memcpy(r->pvm_buf, dst, 4);
    r->pvm_buf[4] = '\0';
    memset(dst, 0, sizeof(dst));
    errno = 0;
    r->pvm_pid_r = syscall(SYS_process_vm_readv, pid, &li, 1, &ri, 1, 0);
    char wsrc[8] = "wxyz";
    char wdst[8] = {0};
    struct iovec wl = { wsrc, 4 };
    struct iovec wr = { wdst, 4 };
    errno = 0;
    r->pvm_write_r = syscall(SYS_process_vm_writev, r->tid, &wl, 1, &wr, 1, 0);
    memcpy(r->pvm_write_dst, wdst, 4);
    r->pvm_write_dst[4] = '\0';
    __atomic_store_n(&r->ready, 1, __ATOMIC_RELEASE);
    while (!__atomic_load_n(&r->go, __ATOMIC_ACQUIRE)) sched_yield();
    errno = 0;
    int cm = pthread_kill(pthread_self(), 0);
    (void)cm;
    struct syscalls_res *self = r;
    (void)self;
    /* Signal main thread using the pthread_t passed via global. */
    extern pthread_t g_syscalls_main_thread;
    errno = 0;
    int xk = pthread_kill(g_syscalls_main_thread, 0);
    r->cross_main_e = errno;
    r->cross_main_r = xk;
    __atomic_store_n(&r->done, 1, __ATOMIC_RELEASE);
    return NULL;
}

pthread_t g_syscalls_main_thread;

static int mode_thread_syscalls(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_sigaction = usr1_info_handler;
    sa.sa_flags = SA_SIGINFO;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGUSR1, &sa, NULL) != 0) return 41;
    struct syscalls_res res;
    memset(&res, 0, sizeof(res));
    g_syscalls_main_thread = pthread_self();
    pthread_t th;
    if (pthread_create(&th, NULL, syscalls_worker, &res) != 0) return 42;
    while (!__atomic_load_n(&res.ready, __ATOMIC_ACQUIRE)) sched_yield();
    errno = 0;
    int mw = pthread_kill(th, 0);
    int mwe = errno;
    __atomic_store_n(&res.go, 1, __ATOMIC_RELEASE);
    while (!__atomic_load_n(&res.done, __ATOMIC_ACQUIRE)) sched_yield();
    pthread_join(th, NULL);
    printf("worker_tid=%d\n", res.tid);
    printf("tgkill=%d/%d tkill=%d/%d rt_tgsig=%d/%d count=%d value=%d\n",
           res.tgkill_r, res.tgkill_e, res.tkill_r, res.tkill_e,
           res.rt_r, res.rt_e, res.rt_count, res.rt_value);
    printf("pthread_kill=%d/%d raise=%d/%d raise_count=%d main_to_worker=%d/%d worker_to_main=%d/%d\n",
           res.pkill_r, res.pkill_e, res.raise_r, res.raise_e, res.raise_count,
           mw == 0 ? 0 : -1, mwe, res.cross_main_r, res.cross_main_e);
    printf("affinity get=%d/%d cpu0=%d set=%d/%d\n",
           res.getaff_r, res.getaff_e, res.getaff_cpu0, res.setaff_r, res.setaff_e);
    printf("sched getsched=%d/%d getparam=%d/%d getattr=%d/%d\n",
           res.getsched_r, res.getsched_e, res.getparam_r, res.getparam_e,
           res.getattr_r, res.getattr_e);
    printf("prio get=%d/%d set=%d/%d after=%d/%d\n",
           res.getprio_r, res.getprio_e, res.setprio_r, res.setprio_e,
           res.getprio_after_r, res.getprio_after_e);
    printf("ioprio=%ld/%d\n", res.ioprio_r, res.ioprio_e);
    printf("pvm_read=%ld/%s pidread=%ld write=%ld/%s\n",
           res.pvm_r, res.pvm_buf, res.pvm_pid_r, res.pvm_write_r, res.pvm_write_dst);
    return 0;
}

struct ephemeral_res { int tid; volatile int ready; };

static void *ephemeral_thread(void *arg) {
    struct ephemeral_res *r = (struct ephemeral_res *)arg;
    r->tid = (int)gettid();
    return NULL;
}

static int mode_exit_threads(void) {
    struct hold_worker a;
    pthread_t th;
    spawn_hold(&a, &th);
    struct ephemeral_res b;
    memset(&b, 0, sizeof(b));
    pthread_t bth;
    if (pthread_create(&bth, NULL, ephemeral_thread, &b) != 0) return 50;
    pthread_join(bth, NULL);
    char list[1024];
    list_dir_clean("/proc/self/task", list, sizeof(list));
    printf("after_b_join list=%s\n", list);
    char path[256];
    char tpath[128];
    struct stat st;
    int btid = (int)b.tid;
    int atid = (int)a.tid;
    errno = 0;
    snprintf(path, sizeof(path), "/proc/self/task/%d", btid);
    int sr = stat(path, &st);
    int se = errno;
    char buf[2048];
    snprintf(path, sizeof(path), "/proc/self/task/%d/status", btid);
    read_text(path, buf, sizeof(buf));
    printf("dead_b stat=%d/%d status=%s\n", sr, se, strncmp(buf, "ERR:", 4) == 0 ? buf : "LEAK");
    int pid = (int)getpid();
    snprintf(path, sizeof(path), "/proc/%d/task/%d/status", pid, btid);
    read_text(path, buf, sizeof(buf));
    printf("dead_b_vpid status=%s\n", strncmp(buf, "ERR:", 4) == 0 ? buf : "LEAK");
    snprintf(tpath, sizeof(tpath), "/proc/self/task/%d/status", atid);
    read_text(tpath, buf, sizeof(buf));
    printf("live_a tgid=%ld pid=%ld ppid=%ld\n",
           status_field(buf, "Tgid:"), status_field(buf, "Pid:"), status_field(buf, "PPid:"));
    a.stop = 1;
    pthread_join(th, NULL);
    list_dir_clean("/proc/self/task", list, sizeof(list));
    printf("after_a_join list=%s\n", list);
    read_text(tpath, buf, sizeof(buf));
    printf("dead_a_status=%s\n", strncmp(buf, "ERR:", 4) == 0 ? buf : "LEAK");
    errno = 0;
    snprintf(path, sizeof(path), "/proc/self/task/%d", atid);
    sr = stat(path, &st);
    se = errno;
    printf("dead_a_stat=%d/%d\n", sr, se);
    for (int i = 0; i < 260; i++) {
        struct ephemeral_res e;
        memset(&e, 0, sizeof(e));
        pthread_t eth;
        if (pthread_create(&eth, NULL, ephemeral_thread, &e) != 0) return 51;
        pthread_join(eth, NULL);
    }
    list_dir_clean("/proc/self/task", list, sizeof(list));
    printf("after_260 list=%s\n", list);
    struct hold_worker d;
    pthread_t dth;
    spawn_hold(&d, &dth);
    list_dir_clean("/proc/self/task", list, sizeof(list));
    printf("after_260_live list=%s live_tid=%d\n", list, (int)d.tid);
    d.stop = 1;
    pthread_join(dth, NULL);
    return 0;
}

static int mode_efault(void) {
    struct stat st;
    struct statx sx;
    errno = 0;
    int r1 = stat((const char *)1, &st);
    printf("stat=%d/%d\n", r1, errno);
    errno = 0;
    int r2 = lstat((const char *)1, &st);
    printf("lstat=%d/%d\n", r2, errno);
    errno = 0;
    int r3 = statx(AT_FDCWD, (const char *)1, 0, STATX_BASIC_STATS, &sx);
    printf("statx=%d/%d\n", r3, errno);
    errno = 0;
    int r4 = fstatat(AT_FDCWD, (const char *)1, &st, 0);
    printf("fstatat=%d/%d\n", r4, errno);
    errno = 0;
    long r5 = syscall(SYS_newfstatat, AT_FDCWD, (const char *)1, &st, 0);
    printf("raw_newfstatat=%ld/%d\n", r5, errno);
    errno = 0;
    long r6 = syscall(SYS_statx, AT_FDCWD, (const char *)1, 0, STATX_BASIC_STATS, &sx);
    printf("raw_statx=%ld/%d\n", r6, errno);
    errno = 0;
    long r7 = syscall(SYS_newfstatat, AT_FDCWD, "/proc/self/status", (void *)1, 0);
    printf("bad_statbuf=%ld/%d\n", r7, errno);
    errno = 0;
    int ro = open((const char *)1, O_RDONLY);
    printf("open=%d/%d\n", ro, errno);
    errno = 0;
    int ra = openat(AT_FDCWD, (const char *)1, O_RDONLY);
    printf("openat=%d/%d\n", ra, errno);
    char lbuf[64];
    errno = 0;
    ssize_t rr = readlink((const char *)1, lbuf, sizeof(lbuf));
    printf("readlink=%zd/%d\n", rr, errno);
    errno = 0;
    ssize_t rra = readlinkat(AT_FDCWD, (const char *)1, lbuf, sizeof(lbuf));
    printf("readlinkat=%zd/%d\n", rra, errno);
    return 0;
}

static int mode_overflow(void) {
    int tids[3] = {0, 0, 0};
    for (int i = 0; i < 3; i++) {
        struct ephemeral_res e;
        memset(&e, 0, sizeof(e));
        pthread_t th;
        if (pthread_create(&th, NULL, ephemeral_thread, &e) != 0) return 60;
        pthread_join(th, NULL);
        tids[i] = e.tid;
    }
    int distinct = (tids[0] != tids[1] && tids[1] != tids[2] && tids[0] != tids[2]) ? 1 : 0;
    int pid = (int)getpid();
    int not_vpid = (tids[0] != pid && tids[1] != pid && tids[2] != pid &&
                    tids[0] > 0 && tids[1] > 0 && tids[2] > 0) ? 1 : 0;
    printf("tids=%d,%d,%d distinct=%d not_vpid=%d\n",
           tids[0], tids[1], tids[2], distinct, not_vpid);
    return 0;
}

static void sigusr1_plain_handler(int sig) {
    (void)sig;
    (void)gettid();
    g_usr1_count++;
}

struct signal_fork_state {
    volatile int stop;
    volatile int done;
};

static int raw_signal_child(void *arg) {
    struct signal_fork_state *st = (struct signal_fork_state *)arg;
    char path[128];
    snprintf(path, sizeof(path), "/proc/self/task/1/status");
    while (!__atomic_load_n(&st->stop, __ATOMIC_ACQUIRE)) {
        long fd = syscall(SYS_openat, AT_FDCWD, path, O_RDONLY | O_CLOEXEC, 0, 0, 0);
        if (fd >= 0) {
            char buf[128];
            syscall(SYS_read, fd, buf, sizeof(buf));
            syscall(SYS_close, fd, 0, 0, 0, 0, 0);
        }
    }
    __atomic_store_n(&st->done, 1, __ATOMIC_RELEASE);
    return 0;
}

static int mode_signal_fork(void) {
    g_usr1_count = 0;
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = sigusr1_plain_handler;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGUSR1, &sa, NULL) != 0) return 70;
    struct signal_fork_state *st = mmap(NULL, 4096, PROT_READ | PROT_WRITE,
                                        MAP_PRIVATE | MAP_ANONYMOUS, -1, 0);
    if (st == MAP_FAILED) return 71;
    st->stop = 0;
    st->done = 0;
    size_t stack_sz = 256 * 1024;
    void *stack = mmap(NULL, stack_sz, PROT_READ | PROT_WRITE,
                       MAP_PRIVATE | MAP_ANONYMOUS | MAP_STACK, -1, 0);
    if (stack == MAP_FAILED) return 72;
    char *stack_top = (char *)stack + stack_sz;
    long flags = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM | SIGCHLD;
    int child = clone(raw_signal_child, stack_top, flags, st);
    if (child < 0) return 73;
    pid_t child_real = (pid_t)child;
    int signals = 0;
    for (int i = 0; i < 30000; i++) {
        if (__atomic_load_n(&st->done, __ATOMIC_ACQUIRE)) break;
        long r = syscall(SYS_tgkill, getpid(), child_real, SIGUSR1);
        if (r == 0) signals++;
    }
    __atomic_store_n(&st->stop, 1, __ATOMIC_RELEASE);
    for (int i = 0; i < 200000 && !__atomic_load_n(&st->done, __ATOMIC_ACQUIRE); i++) {
        sched_yield();
    }
    if (!__atomic_load_n(&st->done, __ATOMIC_ACQUIRE)) {
        printf("signal_gettid=hung\n");
        fflush(stdout);
        syscall(SYS_exit_group, 3, 0, 0, 0, 0, 0);
    }
    printf("signal_gettid=ok\n");
    (void)signals;
    return 0;
}

struct signal_worker_set {
    volatile int stop;
    volatile int ready;
    volatile int done;
};

static __thread volatile int *tls_sig_stop = NULL;

static void sigusr1_worker_handler(int sig) {
    (void)sig;
    volatile int *p = tls_sig_stop;
    if (p) *p = 1;
    (void)gettid();
    g_usr1_count++;
}

static void *signal_worker_loop(void *arg) {
    struct signal_worker_set *s = (struct signal_worker_set *)arg;
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    pthread_sigmask(SIG_UNBLOCK, &set, NULL);
    volatile int stop_me = 0;
    tls_sig_stop = &stop_me;
    char path[128];
    snprintf(path, sizeof(path), "/proc/self/task/1/status");
    __atomic_add_fetch(&s->ready, 1, __ATOMIC_RELEASE);
    while (!stop_me && !__atomic_load_n(&s->stop, __ATOMIC_ACQUIRE)) {
        struct stat st;
        (void)stat(path, &st);
    }
    tls_sig_stop = NULL;
    __atomic_add_fetch(&s->done, 1, __ATOMIC_RELEASE);
    return NULL;
}

static int mode_signal_worker(void) {
    g_usr1_count = 0;
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = sigusr1_worker_handler;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGUSR1, &sa, NULL) != 0) return 78;
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    pthread_sigmask(SIG_BLOCK, &set, NULL); /* main and the hold worker block; test workers unblock */
    struct hold_worker hold;
    pthread_t hth;
    spawn_hold(&hold, &hth); /* allocates virtual tid 1 for the stat probes */
    enum { NW = 64 };
    struct signal_worker_set ws;
    ws.stop = 0;
    ws.ready = 0;
    ws.done = 0;
    pthread_t wth[NW];
    for (int i = 0; i < NW; i++) {
        if (pthread_create(&wth[i], NULL, signal_worker_loop, &ws) != 0) return 79;
    }
    for (int spins = 0; spins < 10000000 && __atomic_load_n(&ws.ready, __ATOMIC_ACQUIRE) < NW; spins++) {
        sched_yield();
    }
    if (__atomic_load_n(&ws.ready, __ATOMIC_ACQUIRE) < NW) return 80;
    for (int i = 0; i < NW * 2; i++) {
        kill(getpid(), SIGUSR1);
        for (int spins = 0; spins < 20000 && __atomic_load_n(&ws.done, __ATOMIC_ACQUIRE) < (i + 1 > NW ? NW : i + 1); spins++) {
            sched_yield();
        }
    }
    __atomic_store_n(&ws.stop, 1, __ATOMIC_RELEASE);
    for (int spins = 0; spins < 4000000 && __atomic_load_n(&ws.done, __ATOMIC_ACQUIRE) < NW; spins++) {
        sched_yield();
    }
    if (__atomic_load_n(&ws.done, __ATOMIC_ACQUIRE) < NW) {
        printf("signal_worker=hung\n");
        fflush(stdout);
        syscall(SYS_exit_group, 3, 0, 0, 0, 0, 0);
    }
    for (int i = 0; i < NW; i++) pthread_join(wth[i], NULL);
    hold.stop = 1;
    pthread_join(hth, NULL);
    printf("signal_worker=ok\n");
    return 0;
}

struct fork_stress_state {
    volatile int stop;
};

static void *fork_stress_worker(void *arg) {
    struct fork_stress_state *s = (struct fork_stress_state *)arg;
    while (!__atomic_load_n(&s->stop, __ATOMIC_ACQUIRE)) {
        DIR *d = opendir("/proc/self/task");
        if (d) {
            while (readdir(d) != NULL) {}
            closedir(d);
        }
    }
    return NULL;
}

static void *child_thread_fn(void *arg) {
    (void)arg;
    (void)gettid();
    return NULL;
}

static int mode_fork_stress(void) {
    struct fork_stress_state s;
    s.stop = 0;
    pthread_t wth;
    if (pthread_create(&wth, NULL, fork_stress_worker, &s) != 0) return 75;
    int failed = 0;
    int hung = 0;
    for (int i = 0; i < 60; i++) {
        pid_t c = fork();
        if (c < 0) { failed = 1; break; }
        if (c == 0) {
            char path[128];
            snprintf(path, sizeof(path), "/proc/self/task/%d/status", (int)gettid());
            struct stat st;
            if (stat(path, &st) != 0) _exit(2);
            pthread_t t2;
            if (pthread_create(&t2, NULL, child_thread_fn, NULL) != 0) _exit(3);
            pthread_join(t2, NULL);
            DIR *d = opendir("/proc/self/task");
            if (!d) _exit(4);
            while (readdir(d) != NULL) {}
            closedir(d);
            _exit(0);
        }
        int status = 0;
        int done = 0;
        for (int j = 0; j < 500000; j++) {
            pid_t w = waitpid(c, &status, WNOHANG);
            if (w == c) { done = 1; break; }
            if (w < 0) { done = 1; failed = 1; break; }
            if ((j & 255) == 0) sched_yield();
        }
        if (!done) {
            hung = 1;
            kill(c, SIGKILL);
            waitpid(c, &status, 0);
            break;
        }
        if (!WIFEXITED(status) || WEXITSTATUS(status) != 0) { failed = 1; break; }
    }
    s.stop = 1;
    pthread_join(wth, NULL);
    if (hung) {
        printf("fork_stress=hung\n");
        fflush(stdout);
        syscall(SYS_exit_group, 3, 0, 0, 0, 0, 0);
    }
    printf("fork_stress=%s\n", failed ? "failed" : "ok");
    return failed ? 76 : 0;
}

static int read_fd_link(int fd, char *out, size_t cap) {
    char path[64];
    snprintf(path, sizeof(path), "/proc/self/fd/%d", fd);
    readlink_text(path, out, cap);
    return 0;
}

static void write_text_path(const char *path, const char *s) {
    int fd = open(path, O_WRONLY);
    if (fd < 0) return;
    (void)!write(fd, s, strlen(s));
    close(fd);
}

static void *race_thread(void *arg) {
    struct ephemeral_res *r = (struct ephemeral_res *)arg;
    r->tid = (int)gettid();
    return NULL;
}

struct race_wait_arg {
    pthread_barrier_t *bar;
    int tid;
};
static void *race_wait_thread(void *arg) {
    struct race_wait_arg *r = (struct race_wait_arg *)arg;
    pthread_barrier_wait(r->bar);
    r->tid = (int)gettid();
    return NULL;
}

static int mode_race(void) {
    enum { N = 8 };
    pthread_barrier_t bar;
    if (pthread_barrier_init(&bar, NULL, N) != 0) return 100;
    struct race_wait_arg args[N];
    pthread_t th[N];
    memset(args, 0, sizeof(args));
    for (int i = 0; i < N; i++) {
        args[i].bar = &bar;
        if (pthread_create(&th[i], NULL, race_wait_thread, &args[i]) != 0) return 101;
    }
    for (int i = 0; i < N; i++) pthread_join(th[i], NULL);
    pthread_barrier_destroy(&bar);
    printf("race=");
    for (int i = 0; i < N; i++) printf("%s%d", i ? "," : "", args[i].tid);
    printf("\n");
    return 0;
}

static int mode_create_fail(void) {
    pthread_attr_t attr;
    pthread_t t;
    if (pthread_attr_init(&attr) != 0) return 102;
    size_t huge = 1ULL << 40;
    if (pthread_attr_setstacksize(&attr, huge) != 0) return 103;
    struct ephemeral_res r = {0};
    int rc = pthread_create(&t, &attr, race_thread, &r);
    pthread_attr_destroy(&attr);
    if (rc == 0) { pthread_join(t, NULL); return 104; }
    struct ephemeral_res r2 = {0};
    pthread_t t2;
    if (pthread_create(&t2, NULL, race_thread, &r2) != 0) return 105;
    pthread_join(t2, NULL);
    printf("create_fail failed=%d tid=%d\n", rc != 0 ? 1 : 0, r2.tid);
    return 0;
}

struct many_arg {
    int tid;
    volatile int ready;
};
static volatile int g_many_stop = 0;
static volatile int g_many_ready = 0;
static void *many_thread(void *arg) {
    struct many_arg *a = (struct many_arg *)arg;
    a->tid = (int)gettid();
    __atomic_store_n(&a->ready, 1, __ATOMIC_RELEASE);
    __atomic_add_fetch(&g_many_ready, 1, __ATOMIC_ACQ_REL);
    while (!__atomic_load_n(&g_many_stop, __ATOMIC_ACQUIRE)) sched_yield();
    return NULL;
}

static int run_many(int N) {
    pthread_attr_t attr;
    if (pthread_attr_init(&attr) != 0) return 80;
    if (pthread_attr_setstacksize(&attr, 128 * 1024) != 0) return 81;
    pthread_t *th = (pthread_t *)calloc((size_t)N, sizeof(*th));
    struct many_arg *args = (struct many_arg *)calloc((size_t)N, sizeof(*args));
    char *list = (char *)malloc(65536);
    if (!th || !args || !list) return 82;
    __atomic_store_n(&g_many_stop, 0, __ATOMIC_RELEASE);
    __atomic_store_n(&g_many_ready, 0, __ATOMIC_RELEASE);
    int created = 0;
    for (int i = 0; i < N; i++) {
        if (pthread_create(&th[i], &attr, many_thread, &args[i]) != 0) break;
        created++;
    }
    pthread_attr_destroy(&attr);
    if (created != N) {
        printf("many created=%d\n", created);
        return 83;
    }
    for (int spins = 0; spins < 20000000; spins++) {
        if (__atomic_load_n(&g_many_ready, __ATOMIC_ACQUIRE) == N) break;
        sched_yield();
    }
    list_dir_clean("/proc/self/task", list, 65536);
    int listed = 0;
    for (const char *p = list; *p; ) {
        while (*p == ' ') p++;
        if (!*p) break;
        if (strncmp(p, ".:", 2) != 0 && strncmp(p, "..:", 3) != 0) listed++;
        while (*p && *p != ' ') p++;
    }
    int missing = 0, bad_stat = 0, bad_status = 0, range_ok = 1;
    int pid = (int)getpid();
    for (int i = 0; i < N; i++) {
        char name[32], path[128], status[512];
        snprintf(name, sizeof(name), "%d", args[i].tid);
        int found = 0;
        const char *p = list;
        while (*p) {
            if (strncmp(p, name, strlen(name)) == 0 && (p[strlen(name)] == ':' || p[strlen(name)] == ' ')) {
                found = 1;
                break;
            }
            p++;
        }
        if (!found) missing++;
        snprintf(path, sizeof(path), "/proc/self/task/%d", args[i].tid);
        struct stat st;
        if (stat(path, &st) != 0) bad_stat++;
        snprintf(path, sizeof(path), "/proc/self/task/%d/status", args[i].tid);
        read_text(path, status, sizeof(status));
        if (status_field(status, "Pid:") != args[i].tid) bad_status++;
        if (args[i].tid < PROBE_VTID_BASE || args[i].tid > PROBE_VTID_MAX ||
            args[i].tid == pid) range_ok = 0;
    }
    printf("many created=%d listed=%d expected=%d missing=%d bad_stat=%d bad_status=%d range_ok=%d\n",
           created, listed, N + 1, missing, bad_stat, bad_status, range_ok);
    __atomic_store_n(&g_many_stop, 1, __ATOMIC_RELEASE);
    for (int i = 0; i < N; i++) pthread_join(th[i], NULL);
    free(list);
    free(args);
    free(th);
    return 0;
}
static int mode_many(void) { return run_many(300); }
static int mode_many_over(void) { return run_many(1100); }

static int range_child_worker(void) {
    struct ephemeral_res r = {0};
    pthread_t t;
    if (pthread_create(&t, NULL, race_thread, &r) != 0) _exit(2);
    pthread_join(t, NULL);
    pid_t vp = getpid();
    printf("range_child vpid=%d tid=%d distinct=%d high=%d\n", (int)vp, r.tid,
           r.tid != (int)vp ? 1 : 0,
           (r.tid >= PROBE_VTID_BASE && r.tid <= PROBE_VTID_MAX) ? 1 : 0);
    fflush(stdout);
    _exit(0);
}

static int mode_range(void) {
    for (int i = 0; i < 2; i++) {
        pid_t c = fork();
        if (c < 0) return 83;
        if (c == 0) return range_child_worker();
        int st = 0;
        if (waitpid(-1, &st, 0) < 0) return 84;
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) return 85;
    }
    return 0;
}

static volatile sig_atomic_t g_real_sig_count = 0;
static volatile sig_atomic_t g_real_sig_done = 0;
static void real_sig_handler(int sig) { (void)sig; g_real_sig_count++; g_real_sig_done = 1; }
struct real_sig_arg { volatile int stop; volatile int ready; };
static int real_sig_child_fn(void *p) {
    struct real_sig_arg *a = (struct real_sig_arg *)p;
    a->ready = 1;
    while (!__atomic_load_n(&a->stop, __ATOMIC_ACQUIRE)) sched_yield();
    return 0;
}
static int mode_real_tid_signal(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = real_sig_handler;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGUSR1, &sa, NULL) != 0) return 86;
    struct real_sig_arg a = {0, 0};
    size_t sz = 256 * 1024;
    void *stack = mmap(NULL, sz, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_STACK, -1, 0);
    if (stack == MAP_FAILED) return 87;
    int flags = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD | CLONE_SYSVSEM | SIGCHLD;
    int real_tid = clone(real_sig_child_fn, (char *)stack + sz, flags, &a);
    if (real_tid < 0) return 88;
    for (int i = 0; i < 1000000 && !a.ready; i++) sched_yield();
    errno = 0;
    long r = syscall(SYS_tgkill, getpid(), real_tid, SIGUSR1);
    int e = r < 0 ? errno : 0;
    for (int i = 0; i < 2000000 && !g_real_sig_done; i++) sched_yield();
    printf("real_tid_signal ret=%ld/%d count=%d\n", r, e, (int)g_real_sig_count);
    __atomic_store_n(&a.stop, 1, __ATOMIC_RELEASE);
    for (int i = 0; i < 2000000 && !a.ready; i++) sched_yield();
    return 0;
}

static __thread int tls_sig_role = 0;
static volatile sig_atomic_t g_sig_main_libc = -1, g_sig_main_raw = -1;
static volatile sig_atomic_t g_sig_worker_libc = -1, g_sig_worker_raw = -1;
static volatile sig_atomic_t g_sig_main_done = 0, g_sig_worker_done = 0;
static void tls_sig_handler(int sig) {
    (void)sig;
    int role = tls_sig_role;
    int libc = (int)gettid();
    int raw = (int)syscall(SYS_gettid);
    if (role == 1) {
        g_sig_main_libc = libc;
        g_sig_main_raw = raw;
        g_sig_main_done = 1;
    } else if (role == 2) {
        g_sig_worker_libc = libc;
        g_sig_worker_raw = raw;
        g_sig_worker_done = 1;
    }
}
struct tls_worker_arg { volatile int ready; volatile int stop; };
static void *tls_worker_fn(void *p) {
    struct tls_worker_arg *a = (struct tls_worker_arg *)p;
    tls_sig_role = 2;
    __atomic_store_n(&a->ready, 1, __ATOMIC_RELEASE);
    while (!__atomic_load_n(&a->stop, __ATOMIC_ACQUIRE)) sched_yield();
    return NULL;
}
static int mode_signal_tls(void) {
    struct sigaction sa;
    memset(&sa, 0, sizeof(sa));
    sa.sa_handler = tls_sig_handler;
    sigemptyset(&sa.sa_mask);
    if (sigaction(SIGUSR1, &sa, NULL) != 0) return 89;
    tls_sig_role = 1;
    if (pthread_kill(pthread_self(), SIGUSR1) != 0) return 90;
    for (int i = 0; i < 2000000 && !g_sig_main_done; i++) sched_yield();
    struct tls_worker_arg a = {0, 0};
    pthread_t th;
    if (pthread_create(&th, NULL, tls_worker_fn, &a) != 0) return 91;
    for (int i = 0; i < 2000000 && !a.ready; i++) sched_yield();
    if (pthread_kill(th, SIGUSR1) != 0) return 92;
    for (int i = 0; i < 2000000 && !g_sig_worker_done; i++) sched_yield();
    __atomic_store_n(&a.stop, 1, __ATOMIC_RELEASE);
    pthread_join(th, NULL);
    int pid = (int)getpid();
    printf("signal_tls main=%d/%d main_eq=%d worker=%d/%d worker_match=%d worker_eq=%d\n",
           (int)g_sig_main_libc, (int)g_sig_main_raw,
           (g_sig_main_libc == pid && g_sig_main_raw == pid) ? 1 : 0,
           (int)g_sig_worker_libc, (int)g_sig_worker_raw,
           (g_sig_worker_libc == g_sig_worker_raw) ? 1 : 0,
           (g_sig_worker_libc == PROBE_VTID_BASE) ? 1 : 0);
    return 0;
}

static void stat_identity_check(const char *scope, const char *label, const char *path,
                                pid_t pid, pid_t ppid, pid_t pg, pid_t sid) {
    char txt[2048];
    read_text(path, txt, sizeof(txt));
    stat_fields_t sf = parse_stat(txt);
    int ok = (sf.pid == pid && sf.ppid == ppid && sf.pgrp == pg && sf.session == sid) ? 1 : 0;
    printf("statid %s %s pid=%ld ppid=%ld pgrp=%ld sess=%ld ok=%d\n",
           scope, label, sf.pid, sf.ppid, sf.pgrp, sf.session, ok);
}
static void stat_identity_scope(const char *scope) {
    pid_t pid = getpid();
    pid_t ppid = getppid();
    pid_t pg = getpgid(0);
    pid_t sid = getsid(0);
    int sys_ok = (getpgid(pid) == pg && getsid(pid) == sid) ? 1 : 0;
    printf("statid %s sys pid=%d ppid=%d pgrp=%d sess=%d ok=%d\n",
           scope, (int)pid, (int)ppid, (int)pg, (int)sid, sys_ok);
    char p[128];
    stat_identity_check(scope, "self_stat", "/proc/self/stat", pid, ppid, pg, sid);
    snprintf(p, sizeof(p), "/proc/%d/stat", (int)pid);
    stat_identity_check(scope, "vpid_stat", p, pid, ppid, pg, sid);
    stat_identity_check(scope, "thread_self_stat", "/proc/thread-self/stat", pid, ppid, pg, sid);
    snprintf(p, sizeof(p), "/proc/self/task/%d/stat", (int)pid);
    stat_identity_check(scope, "task_stat", p, pid, ppid, pg, sid);
    snprintf(p, sizeof(p), "/proc/%d/task/%d/stat", (int)pid, (int)pid);
    stat_identity_check(scope, "vpid_task_stat", p, pid, ppid, pg, sid);
}
static int mode_stat_identity(void) {
    fflush(stdout);
    stat_identity_scope("root");
    fflush(stdout);
    pid_t c = fork();
    if (c < 0) return 93;
    if (c == 0) {
        stat_identity_scope("child");
        fflush(stdout);
        _exit(0);
    }
    int st = 0;
    if (waitpid(-1, &st, 0) < 0) return 94;
    if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) return 95;
    return 0;
}

static void alias_check(const char *label, const char *status_path, const char *stat_path,
                        const char *env_path, const char *task_path) {
    char status[2048], stat[2048], env[2048], list[2048];
    read_text(status_path, status, sizeof(status));
    read_text(stat_path, stat, sizeof(stat));
    read_text(env_path, env, sizeof(env));
    int env_leak = (strstr(env, "TEAR_SHM_PATH=") != NULL) ? 1 : 0;
    list_dir_clean(task_path, list, sizeof(list));
    stat_fields_t sf = parse_stat(stat);
    printf("alias %s tgid=%ld pid=%ld ppid=%ld statpid=%ld statppid=%ld pgrp=%ld sess=%ld env=%d task=%s\n",
           label, status_field(status, "Tgid:"), status_field(status, "Pid:"),
           status_field(status, "PPid:"), sf.pid, sf.ppid, sf.pgrp, sf.session,
           env_leak, list);
}
static int mode_symlink_alias(void) {
    struct hold_worker w;
    pthread_t th;
    spawn_hold(&w, &th);
    char pfx[96], sp[160], stp[160], ep[160], tp[160];
    alias_check("root", "/proc/self/root/proc/self/status",
                "/proc/self/root/proc/self/stat",
                "/proc/self/root/proc/self/environ",
                "/proc/self/root/proc/self/task");
    int rfd = open("/", O_RDONLY | O_DIRECTORY);
    if (rfd >= 0) {
        snprintf(pfx, sizeof(pfx), "/proc/self/fd/%d/proc/self", rfd);
        snprintf(sp, sizeof(sp), "%s/status", pfx);
        snprintf(stp, sizeof(stp), "%s/stat", pfx);
        snprintf(ep, sizeof(ep), "%s/environ", pfx);
        snprintf(tp, sizeof(tp), "%s/task", pfx);
        alias_check("fd", sp, stp, ep, tp);
        close(rfd);
    }
    snprintf(pfx, sizeof(pfx), "/tmp/tear_proc_alias_%d", (int)getpid());
    unlink(pfx);
    if (symlink("/proc", pfx) == 0) {
        snprintf(sp, sizeof(sp), "%s/self/status", pfx);
        snprintf(stp, sizeof(stp), "%s/self/stat", pfx);
        snprintf(ep, sizeof(ep), "%s/self/environ", pfx);
        snprintf(tp, sizeof(tp), "%s/self/task", pfx);
        alias_check("symlink", sp, stp, ep, tp);
        unlink(pfx);
    }
    w.stop = 1;
    pthread_join(th, NULL);
    return 0;
}

static int list_fd_names(int fd, char *out, size_t cap) {
    DIR *d = fdopendir(fd);
    if (!d) return -1;
    size_t len = 0;
    out[0] = '\0';
    struct dirent *e;
    while ((e = readdir(d)) != NULL) {
        int n = snprintf(out + len, cap - len, "%s%s:%d",
                         len ? " " : "", e->d_name, (int)e->d_type);
        if (n > 0 && (size_t)n < cap - len) len += (size_t)n;
    }
    closedir(d);
    return 0;
}
static int mode_fd_ops(void) {
    int pid = (int)getpid();
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur < rl.rlim_max) {
        rl.rlim_cur = rl.rlim_max;
        (void)setrlimit(RLIMIT_NOFILE, &rl);
        (void)getrlimit(RLIMIT_NOFILE, &rl);
    }
    bool high_ok = (rl.rlim_cur > 4203);
    int leaf = open("/proc/self/status", O_RDONLY);
    char link[128], link2[128], link3[128], link4[128], link5[128];
    int d1 = dup(leaf);
    read_fd_link(d1, link, sizeof(link));
    int d2 = dup2(leaf, 100);
    read_fd_link(d2, link2, sizeof(link2));
    int d3 = dup3(leaf, 101, O_CLOEXEC);
    read_fd_link(d3, link3, sizeof(link3));
    int d4 = fcntl(leaf, F_DUPFD, 102);
    read_fd_link(d4, link4, sizeof(link4));
    int d5 = fcntl(leaf, F_DUPFD_CLOEXEC, 103);
    read_fd_link(d5, link5, sizeof(link5));
    int setfd = fcntl(d4, F_SETFD, FD_CLOEXEC);
    char link4b[128];
    read_fd_link(d4, link4b, sizeof(link4b));
    int p[2];
    if (pipe(p) != 0) return 96;
    int saved = dup(leaf);
    int rep = dup2(p[0], saved);
    struct stat pst;
    int pfs = fstat(saved, &pst);
    int p_fifo = (pfs == 0 && S_ISFIFO(pst.st_mode)) ? 1 : 0;
    close(p[0]); close(p[1]);
    if (rep >= 0) close(saved);
    char tdir_path[64];
    snprintf(tdir_path, sizeof(tdir_path), "/proc/self/task/%d", pid);
    int tdir = open(tdir_path, O_RDONLY | O_DIRECTORY);
    int tdir2 = dup(tdir);
    char tdlink[128], tdlink2[128];
    read_fd_link(tdir, tdlink, sizeof(tdlink));
    read_fd_link(tdir2, tdlink2, sizeof(tdlink2));
    int sfd = openat(tdir2, "status", O_RDONLY);
    char sbuf[512] = "";
    if (sfd >= 0) {
        ssize_t n = read(sfd, sbuf, sizeof(sbuf) - 1);
        if (n < 0) n = 0;
        sbuf[n] = '\0';
        close(sfd);
    }
    int high = high_ok ? fcntl(tdir, F_DUPFD, 4203) : -1;
    int high_fd = high;
    char hlink[128] = "";
    if (high >= 0) read_fd_link(high, hlink, sizeof(hlink));
    char hstatus[512] = "";
    int hsfd = high >= 0 ? openat(high, "status", O_RDONLY) : -1;
    if (hsfd >= 0) {
        ssize_t n = read(hsfd, hstatus, sizeof(hstatus) - 1);
        if (n < 0) n = 0;
        hstatus[n] = '\0';
        close(hsfd);
    }
    char hlist[256] = "";
    if (high >= 0) {
        int lr = list_fd_names(high, hlist, sizeof(hlist));
        if (lr != 0) { snprintf(hlist, sizeof(hlist), "ERR:%d", errno); close(high); }
        high = -1;
    }
    int cr110 = fcntl(leaf, F_DUPFD, 110);
    int cr111 = fcntl(leaf, F_DUPFD, 111);
    int crr = close_range(110, 111, 0);
    errno = 0; int bad110 = fcntl(110, F_GETFD); int e110 = errno;
    errno = 0; int bad111 = fcntl(111, F_GETFD); int e111 = errno;
    (void)cr110; (void)cr111;
    errno = 0; int bad_same = dup2(999, 999); int bad_same_e = errno;
    int good_same = dup2(leaf, leaf);
    char same_link[128] = "";
    if (good_same == leaf) read_fd_link(leaf, same_link, sizeof(same_link));
    errno = 0; int same3 = dup3(leaf, leaf, 0); int same3_e = errno;
    int fdir = open("/proc/self/task", O_RDONLY | O_DIRECTORY);
    char dbuf[64];
    long first = fdir >= 0 ? syscall(SYS_getdents64, fdir, dbuf, 32) : -1;
    char next_name[256] = "ERR";
    fflush(stdout);
    pid_t child = fork();
    if (child == 0) {
        char cbuf[128];
        long nr = fdir >= 0 ? syscall(SYS_getdents64, fdir, cbuf, sizeof(cbuf)) : -1;
        if (nr > 0) {
            struct { unsigned long long ino; long off; unsigned short reclen; unsigned char type; char name[]; } *de =
                (void *)cbuf;
            snprintf(next_name, sizeof(next_name), "%s", de->name);
        } else {
            snprintf(next_name, sizeof(next_name), "ERR:%ld", nr);
        }
        printf("fork_dir_next=%s\n", next_name);
        fflush(stdout);
        _exit(0);
    }
    if (child > 0) {
        int st = 0;
        waitpid(-1, &st, 0);
    }
    printf("dup_link=%s dup2_link=%s dup3_link=%s fcntl_link=%s fcntl_cloexec_link=%s setfd=%d still=%s\n",
           link, link2, link3, link4, link5, setfd, link4b);
    printf("dup2_fifo=%d tdir_link=%s tdir2_link=%s tdir_pid=%ld\n",
           p_fifo, tdlink, tdlink2, status_field(sbuf, "Pid:"));
    if (high_ok) {
        printf("high_fd=%d link=%s pid=%ld list=%s\n", high_fd, hlink,
               status_field(hstatus, "Pid:"), hlist);
    } else {
        printf("high_fd=SKIP\n");
    }
    printf("close_range ret=%d fd110=%d/%d fd111=%d/%d\n", crr, bad110, e110, bad111, e111);
    printf("dup_validate bad_same=%d/%d good_same=%d link=%s dup3_same=%d/%d\n",
           bad_same, bad_same_e, good_same == leaf ? 1 : 0, same_link, same3, same3_e);
    (void)first; (void)d1; (void)d2; (void)d3;
    (void)d4; (void)d5; (void)tdir2; (void)fdir;
    close(leaf);
    if (d1 >= 0) close(d1);
    if (d2 >= 0) close(d2);
    if (d3 >= 0) close(d3);
    if (d4 >= 0) close(d4);
    if (d5 >= 0) close(d5);
    if (tdir >= 0) close(tdir);
    if (fdir >= 0) close(fdir);
    return 0;
}

static int mode_stale_getdents(void) {
    struct hold_worker w;
    pthread_t th;
    spawn_hold(&w, &th);
    char path[64];
    snprintf(path, sizeof(path), "/proc/self/task/%d", (int)w.tid);
    int fd = open(path, O_RDONLY | O_DIRECTORY);
    char buf[512];
    long first = fd >= 0 ? syscall(SYS_getdents64, fd, buf, sizeof(buf)) : -1;
    w.stop = 1;
    pthread_join(th, NULL);
    errno = 0;
    long second = fd >= 0 ? syscall(SYS_getdents64, fd, buf, sizeof(buf)) : -1;
    int e = errno;
    printf("stale_getdents first_ok=%d second=%ld/%d\n", first > 0 ? 1 : 0, second, e);
    if (fd >= 0) close(fd);
    return 0;
}

struct reuse_arg {
    volatile int ready;
    volatile int stop;
    volatile int ctid;
    int tid;
};
static int raw_reuse_fn(void *p) {
    struct reuse_arg *a = (struct reuse_arg *)p;
    a->tid = (int)gettid();
    __atomic_store_n(&a->ready, 1, __ATOMIC_RELEASE);
    while (!__atomic_load_n(&a->stop, __ATOMIC_ACQUIRE)) sched_yield();
    syscall(SYS_exit, 0);
    return 0;
}
static int raw_reuse_clone(struct reuse_arg *a, size_t stack_sz) {
    void *stack = mmap(NULL, stack_sz, PROT_READ | PROT_WRITE,
                       MAP_PRIVATE | MAP_ANONYMOUS | MAP_STACK, -1, 0);
    if (stack == MAP_FAILED) return -1;
    int flags = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD |
                CLONE_SYSVSEM | SIGCHLD | CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID;
    return clone(raw_reuse_fn, (char *)stack + stack_sz, flags, a, NULL, NULL, (int *)&a->ctid);
}
static int mode_raw_reuse(void) {
    uid_t u = getuid();
    gid_t g = getgid();
    if (unshare(CLONE_NEWUSER | CLONE_NEWPID | CLONE_NEWNS) != 0) return 97;
    write_text_path("/proc/self/setgroups", "deny");
    char map[64];
    snprintf(map, sizeof(map), "0 %d 1\n", (int)u);
    write_text_path("/proc/self/uid_map", map);
    snprintf(map, sizeof(map), "0 %d 1\n", (int)g);
    write_text_path("/proc/self/gid_map", map);
    pid_t c = fork();
    if (c < 0) return 98;
    if (c > 0) {
        int st = 0;
        if (waitpid(-1, &st, 0) < 0) return 99;
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) return 100;
        return 0;
    }
    if (mount("proc", "/proc", "proc", 0, NULL) != 0) return 101;
    struct reuse_arg a1 = {0, 1, 0, 0};
    int r1 = raw_reuse_clone(&a1, 1 << 20);
    if (r1 < 0) return 102;
    for (int i = 0; i < 4000000 && !__atomic_load_n(&a1.ready, __ATOMIC_ACQUIRE); i++) sched_yield();
    for (int i = 0; i < 4000000 && __atomic_load_n(&a1.ctid, __ATOMIC_ACQUIRE) != 0; i++) sched_yield();
    char lp[32];
    snprintf(lp, sizeof(lp), "%d", r1 - 1);
    write_text_path("/proc/sys/kernel/ns_last_pid", lp);
    struct reuse_arg a2 = {0, 0, 0, 0};
    int r2 = raw_reuse_clone(&a2, 1 << 20);
    if (r2 < 0) return 103;
    for (int i = 0; i < 4000000 && !__atomic_load_n(&a2.ready, __ATOMIC_ACQUIRE); i++) sched_yield();
    char oldpath[96], newpath[96], obuf[512], nbuf[512], list[512];
    snprintf(oldpath, sizeof(oldpath), "/proc/self/task/%d/status", a1.tid);
    snprintf(newpath, sizeof(newpath), "/proc/self/task/%d/status", a2.tid);
    read_text(oldpath, obuf, sizeof(obuf));
    read_text(newpath, nbuf, sizeof(nbuf));
    list_dir_clean("/proc/self/task", list, sizeof(list));
    printf("raw_reuse old=%d new=%d reused_real=%d stale=%s live_tgid=%ld live_pid=%ld list=%s\n",
           a1.tid, a2.tid, r2 == r1 ? 1 : 0,
           strncmp(obuf, "ERR:", 4) == 0 ? obuf : "LEAK",
           status_field(nbuf, "Tgid:"), status_field(nbuf, "Pid:"), list);
    __atomic_store_n(&a2.stop, 1, __ATOMIC_RELEASE);
    for (int i = 0; i < 4000000 && __atomic_load_n(&a2.ctid, __ATOMIC_ACQUIRE) != 0; i++) sched_yield();
    fflush(stdout);
    _exit(0);
}

static int mode_inode_match(void) {
    int pid = (int)getpid();
    char name[32];
    snprintf(name, sizeof(name), "%d", pid);
    unsigned long long dino = 0;
    int dtype = 0;
    int dr = find_dirent_ino("/proc", name, &dino, &dtype);
    struct stat st_path, st_self, st_fd;
    int sp = stat("/proc/self", &st_path);
    char p[64];
    snprintf(p, sizeof(p), "/proc/%d", pid);
    int sv = stat(p, &st_self);
    int fd = open("/proc/self", O_RDONLY | O_DIRECTORY);
    int sf = fd >= 0 ? fstat(fd, &st_fd) : -1;
    printf("inode_match readdir_eq=%d stat_eq=%d fstat_eq=%d type=%d\n",
           (dr == 0 && sp == 0 && dino == (unsigned long long)st_path.st_ino) ? 1 : 0,
           (sp == 0 && sv == 0 && st_path.st_ino == st_self.st_ino) ? 1 : 0,
           (sp == 0 && sf == 0 && st_path.st_ino == st_fd.st_ino) ? 1 : 0,
           dtype);
    if (fd >= 0) close(fd);
    return 0;
}

static int mode_readlink_alias(void) {
    int pfd = open("/proc", O_RDONLY | O_DIRECTORY);
    int leaf = open("/proc/self/status", O_RDONLY);
    char rel[64], obuf[128], lbuf[128], other[128];
    snprintf(rel, sizeof(rel), "self/fd/%d", leaf);
    ssize_t rn = readlinkat(pfd, rel, lbuf, sizeof(lbuf) - 1);
    if (rn >= 0) lbuf[rn] = '\0'; else snprintf(lbuf, sizeof(lbuf), "ERR:%d", errno);
    char opath[64];
    snprintf(opath, sizeof(opath), "/proc/1/fd/%d", leaf);
    errno = 0;
    ssize_t on = readlink(opath, other, sizeof(other) - 1);
    if (on >= 0) other[on] = '\0'; else snprintf(other, sizeof(other), "ERR:%d", errno);
    printf("readlink_alias rel=%s other_virtual=%d other_memfd=%d\n",
           lbuf,
           strcmp(other, "/proc/self/status") == 0 ? 1 : 0,
           strstr(other, "memfd") != NULL ? 1 : 0);
    (void)obuf;
    if (leaf >= 0) close(leaf);
    if (pfd >= 0) close(pfd);
    return 0;
}

static int mode_task_semantics(void) {
    struct hold_worker w;
    pthread_t th;
    spawn_hold(&w, &th);
    int tid = (int)w.tid;
    errno = 0;
    int k = kill(tid, 0);
    int ke = errno;
    struct sched_param sp;
    memset(&sp, 0, sizeof(sp));
    struct timespec ts;
    unsigned char attr[64];
    memset(attr, 0, sizeof(attr));
    struct { const char *name; int r; int e; } sc[6];
    errno = 0; sc[0].r = sched_getscheduler(-1); sc[0].e = errno; sc[0].name = "getsched";
    errno = 0; sc[1].r = sched_getparam(-1, &sp); sc[1].e = errno; sc[1].name = "getparam";
    errno = 0; sc[2].r = sched_setparam(-1, &sp); sc[2].e = errno; sc[2].name = "setparam";
    errno = 0; sc[3].r = sched_setscheduler(-1, SCHED_OTHER, &sp); sc[3].e = errno; sc[3].name = "setsched";
    errno = 0; sc[4].r = sched_rr_get_interval(-1, &ts); sc[4].e = errno; sc[4].name = "rrget";
    errno = 0; { long sr = syscall(SYS_sched_setattr, -1, attr, 0); sc[5].r = sr < 0 ? -1 : 0; sc[5].e = errno; sc[5].name = "setattr"; }
    int pid = (int)getpid();
    errno = 0; int p0 = getpriority(PRIO_PGRP, 0); int p0e = errno;
    errno = 0; int pr = getpriority(PRIO_PGRP, pid); int pre = errno;
    errno = 0; long io0 = syscall(SYS_ioprio_get, 2, 0); int io0e = errno;
    errno = 0; long ior = syscall(SYS_ioprio_get, 2, pid); int iore = errno;
    printf("task_semantics kill=%d/%d sched=%s:%d/%d,%s:%d/%d,%s:%d/%d,%s:%d/%d,%s:%d/%d,%s:%d/%d prio=%d/%d:%d/%d:%d ioprio=%ld/%d:%ld/%d:%d\n",
           k, ke,
           sc[0].name, sc[0].r, sc[0].e, sc[1].name, sc[1].r, sc[1].e,
           sc[2].name, sc[2].r, sc[2].e, sc[3].name, sc[3].r, sc[3].e,
           sc[4].name, sc[4].r, sc[4].e, sc[5].name, sc[5].r, sc[5].e,
           p0, p0e, pr, pre, (p0 == pr && p0e == pre) ? 1 : 0,
           io0, io0e, ior, iore, (io0 == ior && io0e == iore) ? 1 : 0);
    w.stop = 1;
    pthread_join(th, NULL);
    return 0;
}

static int mode_trailing_slash(void) {
    char p[64];
    snprintf(p, sizeof(p), "/proc/%d/stat/", (int)getpid());
    struct stat st;
    errno = 0; int s1 = stat("/proc/self/status/", &st); int e1 = errno;
    errno = 0; int o1 = open("/proc/self/status/", O_RDONLY); int oe1 = errno;
    if (o1 >= 0) close(o1);
    errno = 0; int s2 = stat("/proc/self/stat/", &st); int e2 = errno;
    errno = 0; int s3 = stat("/proc/thread-self/status/", &st); int e3 = errno;
    errno = 0; int s4 = stat(p, &st); int e4 = errno;
    printf("trailing_slash status=%d/%d open=%d/%d stat=%d/%d tself=%d/%d vpid=%d/%d\n",
           s1, e1, o1, oe1, s2, e2, s3, e3, s4, e4);
    return 0;
}

struct stress_shared { volatile int stop; volatile int bad; volatile long reads; int vfds[4]; };
struct stress_arg { struct stress_shared *s; int which; };
static void *vfd_stress_writer2(void *arg) {
    struct stress_arg *a = (struct stress_arg *)arg;
    int i = 0;
    while (!__atomic_load_n(&a->s->stop, __ATOMIC_ACQUIRE)) {
        int vfd = a->s->vfds[a->which % 4];
        (void)dup2(vfd, 50);
        a->which++;
        i++;
    }
    return NULL;
}
static int mode_vfd_stress(void) {
    struct stress_shared s;
    memset(&s, 0, sizeof(s));
    const char *paths[4] = {"/proc/self/status", "/proc/self/stat", "/proc/self/comm", "/proc/self/statm"};
    for (int i = 0; i < 4; i++) s.vfds[i] = open(paths[i], O_RDONLY);
    if (s.vfds[0] < 0 || s.vfds[1] < 0 || s.vfds[2] < 0 || s.vfds[3] < 0) return 106;
    (void)dup2(s.vfds[0], 50);
    pthread_t th[4];
    struct stress_arg args[4];
    for (int i = 0; i < 4; i++) { args[i].s = &s; args[i].which = i; pthread_create(&th[i], NULL, vfd_stress_writer2, &args[i]); }
    for (int i = 0; i < 1500; i++) {
        char link[128];
        ssize_t rn = readlink("/proc/self/fd/50", link, sizeof(link) - 1);
        if (rn < 0) link[0] = '\0';
        else link[rn] = '\0';
        if (rn < 0 || strncmp(link, "/proc/self/", 11) != 0 || strstr(link, "memfd") != NULL) {
            __atomic_add_fetch(&s.bad, 1, __ATOMIC_RELAXED);
        }
        __atomic_add_fetch(&s.reads, 1, __ATOMIC_RELAXED);
    }
    __atomic_store_n(&s.stop, 1, __ATOMIC_RELEASE);
    for (int i = 0; i < 4; i++) pthread_join(th[i], NULL);
    int bad = __atomic_load_n(&s.bad, __ATOMIC_RELAXED);
    printf("vfd_stress bad=%d reads=%ld\n", bad, (long)__atomic_load_n(&s.reads, __ATOMIC_RELAXED));
    close(50);
    for (int i = 0; i < 4; i++) close(s.vfds[i]);
    return 0;
}

struct clone_stable_arg {
    volatile int ready;
    volatile int ctid;
    int t1, t2, r1, r2;
};
static int raw_clone_stable_fn(void *p) {
    struct clone_stable_arg *a = (struct clone_stable_arg *)p;
    a->t1 = (int)gettid();
    a->t2 = (int)gettid();
    a->r1 = (int)syscall(SYS_gettid);
    a->r2 = (int)syscall(SYS_gettid);
    __atomic_store_n(&a->ready, 1, __ATOMIC_RELEASE);
    syscall(SYS_exit, 0);
    return 0;
}
static int mode_raw_clone_stable(void) {
    struct clone_stable_arg a;
    memset(&a, 0, sizeof(a));
    size_t stack_sz = 1 << 20;
    void *stack = mmap(NULL, stack_sz, PROT_READ | PROT_WRITE,
                       MAP_PRIVATE | MAP_ANONYMOUS | MAP_STACK, -1, 0);
    if (stack == MAP_FAILED) return 107;
    int flags = CLONE_VM | CLONE_FS | CLONE_FILES | CLONE_SIGHAND | CLONE_THREAD |
                CLONE_SYSVSEM | SIGCHLD | CLONE_CHILD_SETTID | CLONE_CHILD_CLEARTID;
    int rt = clone(raw_clone_stable_fn, (char *)stack + stack_sz, flags, &a, NULL, NULL, (int *)&a.ctid);
    if (rt < 0) return 108;
    for (int i = 0; i < 4000000 && !__atomic_load_n(&a.ready, __ATOMIC_ACQUIRE); i++) sched_yield();
    for (int i = 0; i < 4000000 && __atomic_load_n(&a.ctid, __ATOMIC_ACQUIRE) != 0; i++) sched_yield();
    printf("raw_clone_stable t1=%d t2=%d r1=%d r2=%d eq=%d high=%d\n",
           a.t1, a.t2, a.r1, a.r2,
           (a.t1 == a.t2 && a.t1 == a.r1 && a.t1 == a.r2) ? 1 : 0,
           (a.t1 >= PROBE_VTID_BASE && a.t1 <= PROBE_VTID_MAX) ? 1 : 0);
    return 0;
}

static int mode_dir_slots_full(void) {
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur < rl.rlim_max) {
        rl.rlim_cur = rl.rlim_max;
        (void)setrlimit(RLIMIT_NOFILE, &rl);
    }
    struct hold_worker w;
    pthread_t th;
    spawn_hold(&w, &th);
    int tid = (int)w.tid;
    enum { SLOT_FILL = 256 };
    static int fds[SLOT_FILL];
    char big[4096];
    int filled = 0;
    for (int i = 0; i < SLOT_FILL; i++) {
        int fd = open("/proc", O_RDONLY | O_DIRECTORY);
        if (fd < 0) break;
        if (syscall(SYS_getdents64, fd, big, sizeof(big)) < 0) {
            close(fd);
            break;
        }
        fds[i] = fd;
        filled++;
    }
    int tfd = open("/proc/self/task", O_RDONLY | O_DIRECTORY);
    int calls = 0, entries = 0, saw_main = 0, saw_worker = 0;
    int err = 0;
    char small[64];
    if (tfd < 0) {
        err = errno;
    } else {
        for (int iter = 0; iter < 32; iter++) {
            errno = 0;
            long n = syscall(SYS_getdents64, tfd, small, sizeof(small));
            if (n < 0) {
                err = errno;
                break;
            }
            if (n == 0) break;
            calls++;
            long off = 0;
            while (off < n) {
                struct {
                    unsigned long long ino;
                    long off;
                    unsigned short reclen;
                    unsigned char type;
                    char name[];
                } *d = (void *)(small + off);
                if (d->reclen == 0) break;
                entries++;
                if (strcmp(d->name, "4242") == 0) saw_main = 1;
                char wname[32];
                snprintf(wname, sizeof(wname), "%d", tid);
                if (strcmp(d->name, wname) == 0) saw_worker = 1;
                off += d->reclen;
            }
        }
    }
    printf("dir_slots_full filled=%d ok=%d calls=%d entries=%d main=%d worker=%d err=%d\n",
           filled, (filled == SLOT_FILL && tfd >= 0 && err == 0 && calls > 0 && entries == 4 &&
                    saw_main && saw_worker) ? 1 : 0,
           calls, entries, saw_main, saw_worker, err);
    if (tfd >= 0) close(tfd);
    for (int i = 0; i < filled; i++) close(fds[i]);
    w.stop = 1;
    pthread_join(th, NULL);
    return 0;
}

struct growth_shared {
    volatile int ready;
    volatile int stop;
    volatile int bad;
    volatile long reads;
    int leaf;
};
static void *growth_reader(void *arg) {
    struct growth_shared *s = (struct growth_shared *)arg;
    __atomic_add_fetch(&s->ready, 1, __ATOMIC_ACQ_REL);
    while (!__atomic_load_n(&s->stop, __ATOMIC_ACQUIRE)) {
        int fd = open("/proc/self/status", O_RDONLY);
        if (fd < 0) {
            __atomic_add_fetch(&s->bad, 1, __ATOMIC_RELAXED);
            continue;
        }
        char p[64], link[128];
        snprintf(p, sizeof(p), "/proc/self/fd/%d", fd);
        ssize_t n = readlink(p, link, sizeof(link) - 1);
        if (n != (ssize_t)strlen("/proc/self/status") ||
            memcmp(link, "/proc/self/status", (size_t)n) != 0) {
            __atomic_add_fetch(&s->bad, 1, __ATOMIC_RELAXED);
        } else {
            __atomic_add_fetch(&s->reads, 1, __ATOMIC_RELAXED);
        }
        close(fd);
    }
    return NULL;
}
static int mode_vfd_growth_stress(void) {
    struct rlimit rl;
    if (getrlimit(RLIMIT_NOFILE, &rl) == 0 && rl.rlim_cur < rl.rlim_max) {
        rl.rlim_cur = rl.rlim_max;
        (void)setrlimit(RLIMIT_NOFILE, &rl);
        (void)getrlimit(RLIMIT_NOFILE, &rl);
    }
    int leaf = open("/proc/self/status", O_RDONLY);
    if (leaf < 0) return 109;
    const unsigned int targets[] = {5000u, 9000u, 17000u, 33000u, 66000u};
    unsigned int max_fd = rl.rlim_cur > 1 ? (unsigned int)(rl.rlim_cur - 1) : 0;
    if (max_fd < 5000u) {
        printf("vfd_growth ok=1 bad=0 reads=0 grew=0 err=0 skipped=1\n");
        close(leaf);
        return 0;
    }
    struct growth_shared s;
    memset(&s, 0, sizeof(s));
    s.leaf = leaf;
    enum { READERS = 6 };
    pthread_t th[READERS];
    for (int i = 0; i < READERS; i++) {
        if (pthread_create(&th[i], NULL, growth_reader, &s) != 0) return 110;
    }
    for (int i = 0; i < 2000000 && __atomic_load_n(&s.ready, __ATOMIC_ACQUIRE) < READERS; i++) sched_yield();
    int grew = 0, grow_err = 0;
    for (int cycle = 0; cycle < 12; cycle++) {
        for (size_t i = 0; i < sizeof(targets) / sizeof(targets[0]); i++) {
            if (targets[i] > max_fd) continue;
            int h = fcntl(leaf, F_DUPFD, (int)targets[i]);
            if (h >= 0) {
                grew++;
                close(h);
            } else {
                grow_err++;
            }
        }
    }
    __atomic_store_n(&s.stop, 1, __ATOMIC_RELEASE);
    for (int i = 0; i < READERS; i++) pthread_join(th[i], NULL);
    int bad = __atomic_load_n(&s.bad, __ATOMIC_RELAXED);
    long reads = __atomic_load_n(&s.reads, __ATOMIC_RELAXED);
    printf("vfd_growth ok=%d bad=%d reads=%ld grew=%d err=%d\n",
           (bad == 0 && reads > 0 && grew > 0 && grow_err == 0) ? 1 : 0,
           bad, reads, grew, grow_err);
    close(leaf);
    return 0;
}

int main(int argc, char **argv) {
    const char *m = argc > 1 ? argv[1] : "";
    if (!strcmp(m, "ids")) return mode_ids();
    if (!strcmp(m, "proc")) return mode_proc();
    if (!strcmp(m, "warm")) return mode_warm();
    if (!strcmp(m, "traversal")) return mode_traversal();
    if (!strcmp(m, "taskdir")) return mode_taskdir();
    if (!strcmp(m, "dirfd")) return mode_dirfd();
    if (!strcmp(m, "thread_syscalls")) return mode_thread_syscalls();
    if (!strcmp(m, "exit_threads")) return mode_exit_threads();
    if (!strcmp(m, "efault")) return mode_efault();
    if (!strcmp(m, "overflow")) return mode_overflow();
    if (!strcmp(m, "signal_fork")) return mode_signal_fork();
    if (!strcmp(m, "signal_worker")) return mode_signal_worker();
    if (!strcmp(m, "fork_stress")) return mode_fork_stress();
    if (!strcmp(m, "race")) return mode_race();
    if (!strcmp(m, "create_fail")) return mode_create_fail();
    if (!strcmp(m, "many")) return mode_many();
    if (!strcmp(m, "many_over")) return mode_many_over();
    if (!strcmp(m, "range")) return mode_range();
    if (!strcmp(m, "raw_clone_stable")) return mode_raw_clone_stable();
    if (!strcmp(m, "dir_slots_full")) return mode_dir_slots_full();
    if (!strcmp(m, "vfd_growth")) return mode_vfd_growth_stress();
    if (!strcmp(m, "real_tid_signal")) return mode_real_tid_signal();
    if (!strcmp(m, "signal_tls")) return mode_signal_tls();
    if (!strcmp(m, "stat_identity")) return mode_stat_identity();
    if (!strcmp(m, "symlink_alias")) return mode_symlink_alias();
    if (!strcmp(m, "fd_ops")) return mode_fd_ops();
    if (!strcmp(m, "stale_getdents")) return mode_stale_getdents();
    if (!strcmp(m, "raw_reuse")) return mode_raw_reuse();
    if (!strcmp(m, "inode_match")) return mode_inode_match();
    if (!strcmp(m, "readlink_alias")) return mode_readlink_alias();
    if (!strcmp(m, "task_semantics")) return mode_task_semantics();
    if (!strcmp(m, "trailing_slash")) return mode_trailing_slash();
    if (!strcmp(m, "vfd_stress")) return mode_vfd_stress();
    printf("unknown mode\n");
    return 2;
}
"#;

fn compile_probe(dir: &Path) -> PathBuf {
    let c_path = dir.join("det_thread_probe.c");
    let bin_path = dir.join("det_thread_probe");
    std::fs::write(&c_path, PROBE_C).expect("write probe source");
    let st = Command::new("cc")
        .arg("-O1")
        .arg("-o")
        .arg(&bin_path)
        .arg(&c_path)
        .arg("-lpthread")
        .status()
        .expect("invoke cc");
    assert!(st.success(), "cc failed for det_thread_probe");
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

fn run_det_env(bin: &Path, mode: &str, envs: &[(&str, &str)]) -> String {
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Rust, 12345);
    cfg.enable_namespaces = false;
    cfg.disable_aslr = false;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let mut cmd = det_env.build_command(bin, &[mode.to_owned()]);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let out = cmd.output().expect("run det probe with env");
    assert!(
        out.status.success(),
        "det probe {mode} env {envs:?} failed: status={:?} stdout={} stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).into_owned()
}

#[test]
fn det_thread_ids_are_virtual_stable_and_reproducible() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "ids");
    let second = run_det(&bin, "ids");
    assert_eq!(
        first, second,
        "thread ids must be identical across two fresh-SHM runs with the same seed/vpid (planted bug: host tids leaked before the fix)"
    );
    for needle in [
        "main pid=4242 libc=4242 raw=4242 eq_pid=1".to_owned(),
        format!("worker0 pid=4242 libc_a={VTID_BASE} libc_b={VTID_BASE} raw_a={VTID_BASE} raw_b={VTID_BASE} agree=1"),
        format!("worker1 pid=4242 libc_a={} libc_b={} raw_a={} raw_b={} agree=1", VTID_BASE + 1, VTID_BASE + 1, VTID_BASE + 1, VTID_BASE + 1),
    ] {
        assert!(
            first.contains(&needle),
            "ids probe missing {needle:?}; full output:\n{first}"
        );
    }
}

#[test]
fn det_thread_proc_files_and_task_listings_are_virtual_and_reproducible() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "proc");
    let second = run_det(&bin, "proc");
    assert_eq!(
        first, second,
        "thread proc views must be identical across two fresh-SHM runs with the same seed/vpid"
    );
    let w0 = VTID_BASE;
    let w1 = VTID_BASE + 1;
    let expected = [
        "main_pid=4242 main_tid=4242 main_raw=4242".to_owned(),
        "self_link=4242".to_owned(),
        "thread_self_link=4242/task/4242".to_owned(),
        "thread_self tgid=4242 pid=4242 ppid=4241 threads=1 statpid=4242 statppid=4241 pgrp=4242 sess=4242 start=100".to_owned(),
        "task_main tgid=4242 pid=4242 ppid=4241 threads=1 statpid=4242 statppid=4241 pgrp=4242 sess=4242 start=100".to_owned(),
        "vpid_task_main tgid=4242 pid=4242 ppid=4241 threads=1 statpid=4242 statppid=4241 pgrp=4242 sess=4242 start=100".to_owned(),
        "initial_task_list=.:4 ..:4 4242:4".to_owned(),
        "initial_vpid_task_list=.:4 ..:4 4242:4".to_owned(),
        format!("worker0_tid={w0}"),
        format!("worker0_thread_self tgid=4242 pid={w0} ppid=4241 threads=1 statpid={w0} statppid=4241 pgrp=4242 sess=4242 start=100"),
        format!("worker0_task tgid=4242 pid={w0} ppid=4241 threads=1 statpid={w0} statppid=4241 pgrp=4242 sess=4242 start=100"),
        format!("worker0_vpid_task tgid=4242 pid={w0} ppid=4241 threads=1 statpid={w0} statppid=4241 pgrp=4242 sess=4242 start=100"),
        "worker0_comm=tear-host vpid_comm=tear-host statm=16384 4096 1024 128 0 2048 0".to_owned(),
        format!("worker1_tid={w1}"),
        format!("worker1_thread_self tgid=4242 pid={w1} ppid=4241 threads=1 statpid={w1} statppid=4241 pgrp=4242 sess=4242 start=100"),
        format!("worker1_task tgid=4242 pid={w1} ppid=4241 threads=1 statpid={w1} statppid=4241 pgrp=4242 sess=4242 start=100"),
        format!("worker1_vpid_task tgid=4242 pid={w1} ppid=4241 threads=1 statpid={w1} statppid=4241 pgrp=4242 sess=4242 start=100"),
        "final_task_list=.:4 ..:4 4242:4".to_owned(),
        "final_vpid_task_list=.:4 ..:4 4242:4".to_owned(),
        "task_one tgid=-9999 pid=-9999 ppid=-9999 threads=-9999 statpid=0 statppid=-1 pgrp=-1 sess=-1 start=-1".to_owned(),
        "stats task1=err vpidstatus=err vpid=dir vpidtask=dir".to_owned(),
    ];
    for needle in expected {
        assert!(
            first.contains(&needle),
            "proc probe missing {needle:?}; full output:\n{first}"
        );
    }
}

#[test]
fn det_thread_ids_reset_and_reallocate_on_warm_trial() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Rust, 7);
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    let mut child = det_env
        .build_command(&bin, &["warm".to_owned()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn warm probe");
    let stdout = child.stdout.take().expect("child stdout");
    let mut reader = BufReader::new(stdout);
    let mut lines = Vec::new();
    for trial in 0..3 {
        let mut line = String::new();
        let n = reader.read_line(&mut line).expect("read trial line");
        assert!(n > 0, "warm probe ended before trial {trial}");
        lines.push(line.trim().to_owned());
        let mut end = String::new();
        let n = reader.read_line(&mut end).expect("read trial end");
        assert!(n > 0, "warm probe ended before trial end {trial}");
        if trial < 2 {
            shm.sync_trial(99, TEAR_DEFAULT_EPOCH_NS);
            let stdin = child.stdin.as_mut().expect("child stdin");
            stdin.write_all(b"x").expect("release warm probe");
            stdin.flush().expect("flush warm probe release");
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    let expected = format!(
        "trial=0 pid=4242 main=4242 main_raw=4242 worker={VTID_BASE} worker_raw={VTID_BASE} worker_pid=4242 temp={} temp_raw={} temp_pid=4242 list=.:4 ..:4 {VTID_BASE}:4 4242:4",
        VTID_BASE + 1,
        VTID_BASE + 1
    );
    for (trial, line) in lines.iter().enumerate() {
        let expected_trial = expected.replacen("trial=0", &format!("trial={trial}"), 1);
        assert_eq!(
            line, &expected_trial,
            "warm trial {trial} must reallocate virtual tids after sync_trial resets vtid_alloc"
        );
    }
}

#[test]
fn python_native_thread_ids_and_thread_proc_match_virtual_ids() {
    let script = r#"
import os, threading
pid = os.getpid()
main_tid = threading.get_native_id()
out = {}
def worker():
    t1 = threading.get_native_id()
    t2 = threading.get_native_id()
    with open("/proc/thread-self/status") as f:
        st = f.read()
    fields = {}
    for line in st.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            if k in ("Tgid", "Pid", "PPid"):
                fields[k] = int(v.strip())
    rp = os.path.realpath("/proc/thread-self/status", strict=True)
    with open(rp) as f:
        rst = f.read()
    rfields = {}
    for line in rst.splitlines():
        if ":" in line:
            k, v = line.split(":", 1)
            if k in ("Tgid", "Pid", "PPid"):
                rfields[k] = int(v.strip())
    out["worker"] = (os.getpid(), t1, t2, fields["Tgid"], fields["Pid"], fields["PPid"],
                     os.readlink("/proc/thread-self"), sorted(os.listdir("/proc/self/task")),
                     rp, rfields["Tgid"], rfields["Pid"], rfields["PPid"])
th = threading.Thread(target=worker)
th.start()
th.join()
w = out["worker"]
print("pid=%d main_tid=%d worker_pid=%d tid1=%d tid2=%d tgid=%d wid=%d ppid=%d link=%s list=%s rp=%s rtgid=%d rwid=%d rppid=%d" % (
    pid, main_tid, w[0], w[1], w[2], w[3], w[4], w[5], w[6], ",".join(w[7]), w[8], w[9], w[10], w[11]))
"#;
    if Command::new("python3").arg("--version").output().is_err() {
        eprintln!("skipping python thread id probe: python3 not available");
        return;
    }
    let run = || -> String {
        let shm =
            TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                .expect("create shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 12345);
        cfg.enable_namespaces = false;
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        let out = det_env
            .build_command("python3", &["-c".into(), script.into()])
            .output()
            .expect("run python probe");
        assert!(
            out.status.success(),
            "python probe failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    };
    let first = run();
    let second = run();
    assert_eq!(
        first, second,
        "python thread ids and proc view must be reproducible"
    );
    let expected = format!(
        "pid=4242 main_tid=4242 worker_pid=4242 tid1={VTID_BASE} tid2={VTID_BASE} tgid=4242 wid={VTID_BASE} ppid=4241 link=4242/task/{VTID_BASE} list={VTID_BASE},4242 rp=/proc/4242/task/{VTID_BASE}/status rtgid=4242 rwid={VTID_BASE} rppid=4241"
    );
    assert_eq!(first, expected, "python thread ids/proc mismatch");
}

fn run_det_shm(bin: &Path, mode: &str, shm: &TearShm) -> std::process::Output {
    let mut cfg = DetConfig::for_engine(EngineKind::Rust, 12345);
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));
    det_env
        .build_command(bin, &[mode.to_owned()])
        .output()
        .expect("run det probe")
}

#[test]
fn det_thread_proc_traversal_and_alias_paths_are_rejected() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "traversal");
    let second = run_det(&bin, "traversal");
    assert_eq!(first, second, "traversal output must be reproducible");
    assert!(
        first.contains("traversal_count=16"),
        "traversal count: {first}"
    );
    let lines: Vec<&str> = first
        .lines()
        .filter(|l| l.starts_with("traversal") && !l.starts_with("traversal_count="))
        .collect();
    assert_eq!(lines.len(), 16, "expected 16 traversal lines:\n{first}");
    for line in lines {
        assert!(
            line.contains("stat=-1 errno=2"),
            "traversal path must be ENOENT, got: {line}\n{first}"
        );
        assert!(
            !line.contains("tgid=4241") && !line.contains("env=1") && !line.contains("LEAK"),
            "traversal path leaked host data: {line}\n{first}"
        );
    }
}

#[test]
fn det_virtual_task_directory_fd_semantics_match_stat_and_children() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "taskdir");
    let second = run_det(&bin, "taskdir");
    assert_eq!(first, second, "taskdir output must be reproducible");
    let expected = [
        format!("open_fd=1 fd_link=/proc/self/task/{VTID_BASE}"),
        "dir_inos path_fd=1 vpid_path=1".to_owned(),
        "task_dir_list=.:4 ..:4 comm:8 environ:8 stat:8 statm:8 status:8".to_owned(),
        "status_inos path_fstatat=1 path_readdir=1 type=8".to_owned(),
        format!("openat_status tgid=4242 pid={VTID_BASE} ppid=4241"),
        "openat_comm=tear-host".to_owned(),
        "openat_environ=0".to_owned(),
        "openat_dotdot=-1 errno=2".to_owned(),
        format!("vpid_task_dir link=/proc/self/task/{VTID_BASE} status=tgid=4242 pid={VTID_BASE}"),
    ];
    for needle in expected {
        assert!(
            first.contains(&needle),
            "taskdir probe missing {needle:?}; full output:\n{first}"
        );
    }
}

#[test]
fn det_dirfd_relative_and_thread_self_directory_are_virtual() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "dirfd");
    let second = run_det(&bin, "dirfd");
    assert_eq!(first, second, "dirfd output must be reproducible");
    let w0 = VTID_BASE;
    let w1 = VTID_BASE + 1;
    let expected = [
        "pfd_thread_self_link=4242/task/4242".to_owned(),
        "main_tsfd link=/proc/self/task/4242 tgid=4242 pid=4242 ppid=4241".to_owned(),
        "main_tsfd_environ=0".to_owned(),
        format!("tfd_1_status tgid=4242 pid={w0}"),
        "tfd_1_status_ino_eq=1".to_owned(),
        "tfd_dotdot=-1 errno=2".to_owned(),
        "selfd link=/proc/self status=tgid=4242 pid=4242".to_owned(),
        format!("selfd_task_status=tgid=4242 pid={w0}"),
        format!("vpfd link=/proc/self task_status=tgid=4242 pid={w0}"),
        format!("worker_tsfd ok=1 link=/proc/self/task/{w1} status=tgid=4242 pid={w1} ppid=4241 readlinkat=4242/task/{w1}"),
    ];
    for needle in expected {
        assert!(
            first.contains(&needle),
            "dirfd probe missing {needle:?}; full output:\n{first}"
        );
    }
}

#[test]
fn det_thread_directed_syscalls_translate_virtual_tids() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "thread_syscalls");
    let second = run_det(&bin, "thread_syscalls");
    assert_eq!(first, second, "thread syscall probe must be reproducible");
    let expected = [
        format!("worker_tid={VTID_BASE}"),
        "tgkill=0/0 tkill=0/0 rt_tgsig=0/0 count=1 value=424".to_owned(),
        "pthread_kill=0/0 raise=0/0 raise_count=1 main_to_worker=0/0 worker_to_main=0/0".to_owned(),
        "affinity get=0/0 cpu0=1 set=0/0".to_owned(),
        "sched getsched=0/0 getparam=0/0 getattr=0/0".to_owned(),
        "prio get=20/0 set=0/0 after=10/0".to_owned(),
        "pvm_read=4/abcd pidread=4 write=4/wxyz".to_owned(),
    ];
    for needle in expected {
        assert!(
            first.contains(&needle),
            "thread syscalls probe missing {needle:?}; full output:\n{first}"
        );
    }
    let ioprio = first
        .lines()
        .find(|l| l.starts_with("ioprio="))
        .expect("ioprio line");
    assert!(
        !ioprio.ends_with("/3") && !ioprio.ends_with("/1"),
        "ioprio_get(gettid()) must translate the virtual tid: {ioprio}\n{first}"
    );
}

#[test]
fn det_exited_threads_are_pruned_and_slots_reused() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "exit_threads");
    let second = run_det(&bin, "exit_threads");
    assert_eq!(first, second, "exit_threads output must be reproducible");
    let a_tid = VTID_BASE;
    let d_tid = VTID_BASE + 262;
    let expected = [
        format!("after_b_join list=.:4 ..:4 {a_tid}:4 4242:4"),
        "dead_b stat=-1/2 status=ERR:2".to_owned(),
        "dead_b_vpid status=ERR:2".to_owned(),
        format!("live_a tgid=4242 pid={a_tid} ppid=4241"),
        "after_a_join list=.:4 ..:4 4242:4".to_owned(),
        "dead_a_status=ERR:2".to_owned(),
        "dead_a_stat=-1/2".to_owned(),
        "after_260 list=.:4 ..:4 4242:4".to_owned(),
        format!("after_260_live list=.:4 ..:4 {d_tid}:4 4242:4 live_tid={d_tid}"),
    ];
    for needle in expected {
        assert!(
            first.contains(&needle),
            "exit_threads probe missing {needle:?}; full output:\n{first}"
        );
    }
}

#[test]
fn det_stat_wrappers_return_efault_for_invalid_path_pointers() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "efault");
    for needle in [
        "stat=-1/14",
        "lstat=-1/14",
        "statx=-1/14",
        "fstatat=-1/14",
        "raw_newfstatat=-1/14",
        "raw_statx=-1/14",
        "bad_statbuf=-1/14",
        "open=-1/14",
        "openat=-1/14",
        "readlink=-1/14",
        "readlinkat=-1/14",
    ] {
        assert!(
            out.contains(needle),
            "efault probe missing {needle:?}; full output:\n{out}"
        );
    }
}

#[test]
fn det_vtid_allocator_wraps_without_duplicates_or_vpid_collision() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    {
        use std::io::{Seek, SeekFrom, Write};
        let mut f = std::fs::OpenOptions::new()
            .write(true)
            .open(shm.path())
            .expect("open shm file");
        f.seek(SeekFrom::Start(104)).expect("seek vtid_alloc");
        f.write_all(&0x7fff_fffe_u64.to_le_bytes())
            .expect("write vtid_alloc");
    }
    let out = run_det_shm(&bin, "overflow", &shm);
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success(),
        "overflow probe failed: stdout={stdout} stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        stdout.contains("tids=2147483646,2147483647,1073741824 distinct=1 not_vpid=1"),
        "overflow probe must wrap inside the high range without duplicates or vpid; output:\n{stdout}"
    );
}

#[test]
fn det_signal_handler_gettid_does_not_deadlock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "signal_fork");
    assert!(
        out.contains("signal_gettid=ok"),
        "signal handler gettid deadlocked: full output:\n{out}"
    );
}

#[test]
fn det_worker_signal_handler_gettid_does_not_deadlock() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "signal_worker");
    assert!(
        out.contains("signal_worker=ok"),
        "worker signal handler gettid deadlocked: full output:\n{out}"
    );
}

#[test]
fn det_fork_from_multithreaded_process_does_not_inherit_locks() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "fork_stress");
    assert!(
        out.contains("fork_stress=ok"),
        "multithreaded fork child deadlocked or failed: full output:\n{out}"
    );
}

fn write_vtid_alloc(shm: &TearShm, value: u64) {
    use std::io::{Seek, SeekFrom, Write};
    let mut f = std::fs::OpenOptions::new()
        .write(true)
        .open(shm.path())
        .expect("open shm file");
    f.seek(SeekFrom::Start(104)).expect("seek vtid_alloc");
    f.write_all(&value.to_le_bytes()).expect("write vtid_alloc");
}

#[test]
fn det_race_thread_ids_assigned_in_creation_order() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let first = run_det(&bin, "race");
    let expected = format!(
        "race={},{},{},{},{},{},{},{}",
        VTID_BASE,
        VTID_BASE + 1,
        VTID_BASE + 2,
        VTID_BASE + 3,
        VTID_BASE + 4,
        VTID_BASE + 5,
        VTID_BASE + 6,
        VTID_BASE + 7
    );
    for run in 0..20 {
        let out = if run == 0 {
            first.clone()
        } else {
            run_det(&bin, "race")
        };
        assert_eq!(
            out.trim(),
            expected,
            "race run {run} must map creation order deterministically"
        );
    }
}

#[test]
fn det_pthread_create_failure_releases_vtid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "create_fail");
    assert!(
        out.contains(&format!("create_fail failed=1 tid={VTID_BASE}")),
        "failed pthread_create must release its vtid: {out}"
    );
}

#[test]
fn det_many_live_threads_are_listed_and_readable() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "many");
    assert!(
        out.contains(
            "many created=300 listed=301 expected=301 missing=0 bad_stat=0 bad_status=0 range_ok=1"
        ),
        "300 live threads must all appear in /proc/self/task with readable stat/status: {out}"
    );
}

#[test]
fn det_many_over_1024_live_threads_are_listed_and_readable() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "many_over");
    assert!(
        out.contains(
            "many created=1100 listed=1101 expected=1101 missing=0 bad_stat=0 bad_status=0 range_ok=1"
        ),
        "1100 live threads must all appear in /proc/self/task with readable stat/status: {out}"
    );
}

#[test]
fn det_raw_clone_thread_without_set_tls_keeps_stable_vtid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "raw_clone_stable");
    assert!(
        out.contains(&format!(
            "raw_clone_stable t1={VTID_BASE} t2={VTID_BASE} r1={VTID_BASE} r2={VTID_BASE} eq=1 high=1"
        )),
        "raw clone thread sharing parent TLS must reuse one vtid for every gettid call: {out}"
    );
}

#[test]
fn det_virtual_task_dir_getdents_works_when_dir_slots_are_full() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "dir_slots_full");
    assert!(
        out.contains("dir_slots_full filled=256 ok=1 calls="),
        "virtual task dir getdents must synthesize a listing when all 256 dir slots are full: {out}"
    );
    assert!(
        out.contains(" entries=4 main=1 worker=1 err=0"),
        "virtual task dir fallback must preserve entries and offsets across repeated reads: {out}"
    );
}

#[test]
fn det_vtid_allocator_high_range_disjoint_from_vpids() {
    assert_eq!(VTID_BASE, 0x4000_0000);
    assert_eq!(VTID_MAX, 0x7fff_ffff);
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let shm = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    write_vtid_alloc(&shm, 4243);
    let out = run_det_shm(&bin, "range", &shm);
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(
        out.status.success(),
        "range probe failed: stdout={stdout} stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        stdout.contains(&format!(
            "range_child vpid=4243 tid={VTID_BASE} distinct=1 high=1"
        )),
        "first child worker must get a high vtid distinct from vpid: {stdout}"
    );
    assert!(
        stdout.contains(&format!(
            "range_child vpid=4244 tid={} distinct=1 high=1",
            VTID_BASE + 1
        )),
        "second child worker must get the next high vtid distinct from vpid: {stdout}"
    );

    let shm2 = TearShm::create_temp(12345, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    write_vtid_alloc(&shm2, 610_922);
    let out2 = run_det_shm(&bin, "ids", &shm2);
    let stdout2 = String::from_utf8_lossy(&out2.stdout);
    assert!(out2.status.success(), "seeded ids probe failed: {stdout2}");
    assert!(
        stdout2.contains(&format!(
            "worker0 pid=4242 libc_a={VTID_BASE} libc_b={VTID_BASE} raw_a={VTID_BASE} raw_b={VTID_BASE} agree=1"
        )) && !stdout2.contains("libc_a=610922"),
        "seeded 610922 must normalize into the high vtid range: {stdout2}"
    );
}

#[test]
fn det_real_tid_handle_signal_is_delivered() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "real_tid_signal");
    assert!(
        out.contains("real_tid_signal ret=0/0 count=1"),
        "raw real tid handle must resolve before virtual lookup: {out}"
    );
}

#[test]
fn det_signal_handler_gettid_is_lock_free_before_prior_gettid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "signal_tls");
    assert!(
        out.contains(&format!(
            "signal_tls main=4242/4242 main_eq=1 worker={VTID_BASE}/{VTID_BASE} worker_match=1 worker_eq=1"
        )),
        "main and worker signal handlers must see their TLS vtid before prior gettid: {out}"
    );
}

#[test]
fn det_child_stat_identity_matches_syscalls() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "stat_identity");
    for needle in [
        "statid root sys pid=4242 ppid=4241 pgrp=4242 sess=4242 ok=1",
        "statid root self_stat pid=4242 ppid=4241 pgrp=4242 sess=4242 ok=1",
        "statid root vpid_stat pid=4242 ppid=4241 pgrp=4242 sess=4242 ok=1",
        "statid root thread_self_stat pid=4242 ppid=4241 pgrp=4242 sess=4242 ok=1",
        "statid root task_stat pid=4242 ppid=4241 pgrp=4242 sess=4242 ok=1",
        "statid root vpid_task_stat pid=4242 ppid=4241 pgrp=4242 sess=4242 ok=1",
        "statid child sys pid=4243 ppid=4242 pgrp=4242 sess=4242 ok=1",
        "statid child self_stat pid=4243 ppid=4242 pgrp=4242 sess=4242 ok=1",
        "statid child vpid_stat pid=4243 ppid=4242 pgrp=4242 sess=4242 ok=1",
        "statid child thread_self_stat pid=4243 ppid=4242 pgrp=4242 sess=4242 ok=1",
        "statid child task_stat pid=4243 ppid=4242 pgrp=4242 sess=4242 ok=1",
        "statid child vpid_task_stat pid=4243 ppid=4242 pgrp=4242 sess=4242 ok=1",
    ] {
        assert!(
            out.contains(needle),
            "stat identity probe missing {needle:?}; full output:\n{out}"
        );
    }
}

#[test]
fn det_raw_clone_real_tid_reuse_replaces_stale_slot() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "raw_reuse");
    let expected = format!(
        "raw_reuse old={VTID_BASE} new={} reused_real=1 stale=ERR:2 live_tgid=4243 live_pid={} list=.:4 ..:4 {}:4 4243:4",
        VTID_BASE + 1,
        VTID_BASE + 1,
        VTID_BASE + 1
    );
    assert!(
        out.contains(&expected),
        "raw clone real tid reuse must replace the old slot and hide the stale vtid; full output:\n{out}"
    );
}

#[test]
fn det_symlink_root_and_fd_aliases_do_not_leak_host_proc() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "symlink_alias");
    let expected = format!(
        "alias %s tgid=4242 pid=4242 ppid=4241 statpid=4242 statppid=4241 pgrp=4242 sess=4242 env=0 task=.:4 ..:4 {VTID_BASE}:4 4242:4"
    );
    for label in ["root", "fd", "symlink"] {
        let needle = expected.replace("%s", label);
        assert!(
            out.contains(&needle),
            "alias {label} leaked or failed; expected {needle:?}, full output:\n{out}"
        );
    }
}

#[test]
fn det_virtual_fd_dup_high_fd_close_range_and_fork_offsets() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "fd_ops");
    for needle in [
        "dup_link=/proc/self/status dup2_link=/proc/self/status dup3_link=/proc/self/status fcntl_link=/proc/self/status fcntl_cloexec_link=/proc/self/status setfd=0 still=/proc/self/status",
        "dup2_fifo=1 tdir_link=/proc/self/task/4242 tdir2_link=/proc/self/task/4242 tdir_pid=4242",
        "close_range ret=0 fd110=-1/9 fd111=-1/9",
        "dup_validate bad_same=-1/9 good_same=1 link=/proc/self/status dup3_same=-1/22",
        "fork_dir_next=..",
    ] {
        assert!(
            out.contains(needle),
            "fd ops probe missing {needle:?}; full output:\n{out}"
        );
    }
    if out.contains("high_fd=SKIP") {
        eprintln!("skipping high-fd assertion: hard RLIMIT_NOFILE is below 4204");
    } else {
        assert!(
            out.contains("high_fd=4203 link=/proc/self/task/4242 pid=4242 list=.:4 ..:4 comm:8 environ:8 stat:8 statm:8 status:8"),
            "fd ops probe missing high-fd assertions; full output:\n{out}"
        );
    }
}

#[test]
fn det_vfd_growth_stress_preserves_concurrent_virtual_fd_writes() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    for run in 0..3 {
        let out = run_det(&bin, "vfd_growth");
        assert!(
            out.contains("vfd_growth ok=1 bad=0"),
            "vfd growth run {run} lost or tore a virtual fd write: {out}"
        );
    }
}

#[test]
fn det_stale_task_directory_getdents_returns_enoent() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "stale_getdents");
    assert!(
        out.contains("stale_getdents first_ok=1 second=-1/2"),
        "stale task directory getdents must return ENOENT even after a cached first read: {out}"
    );
}

#[test]
fn det_proc_readdir_and_stat_inodes_match_for_current_vpid() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "inode_match");
    assert!(
        out.contains("inode_match readdir_eq=1 stat_eq=1 fstat_eq=1 type=4"),
        "readdir entry inode must match stat/fstat of /proc/self and /proc/<vpid>: {out}"
    );
}

#[test]
fn det_readlinkat_proc_dirfd_and_other_pid_fd_alias() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "readlink_alias");
    assert!(
        out.contains("readlink_alias rel=/proc/self/status other_virtual=0 other_memfd=0"),
        "readlinkat from a /proc dirfd must use vfd canonical paths and reject other pid aliases: {out}"
    );
}

#[test]
fn det_task_semantics_kill_sched_priority_and_ioprio() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "task_semantics");
    assert!(
        out.contains("task_semantics kill=0/0 sched=getsched:-1/22,getparam:-1/22,setparam:-1/22,setsched:-1/22,rrget:-1/22,setattr:-1/22"),
        "kill(vtid,0) and negative scheduler pids must match Linux semantics: {out}"
    );
    let line = out
        .lines()
        .find(|l| l.starts_with("task_semantics "))
        .expect("task_semantics line");
    assert!(
        line.contains("prio=") && line.ends_with(":1"),
        "PRIO_PGRP virtual group must match group zero: {line}"
    );
    let ioprio_part = line.split("ioprio=").nth(1).expect("ioprio section");
    assert!(
        ioprio_part.ends_with(":1"),
        "IOPRIO_WHO_PGRP virtual group must match group zero: {line}"
    );
}

#[test]
fn det_proc_leaf_trailing_slash_returns_enotdir() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "trailing_slash");
    assert!(
        out.contains("trailing_slash status=-1/20 open=-1/20 stat=-1/20 tself=-1/20 vpid=-1/20"),
        "virtual proc regular leaves with a trailing slash must return ENOTDIR: {out}"
    );
}

#[test]
fn det_vfd_concurrent_writers_do_not_tear_readlink() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    let out = run_det(&bin, "vfd_stress");
    assert!(
        out.contains("vfd_stress bad=0 reads=1500"),
        "concurrent dup2 writers must not tear virtual fd readlink state: {out}"
    );
}

#[test]
fn det_efault_path_wrappers_without_tsc_or_seccomp() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_probe(dir.path());
    for envs in [
        vec![("TEAR_NO_TSC_TRAP", "1")],
        vec![("TEAR_PASSTHROUGH_CHILD", "1")],
        vec![("TEAR_NO_SECCOMP", "1"), ("TEAR_NO_TSC_TRAP", "1")],
    ] {
        let out = run_det_env(&bin, "efault", &envs);
        for needle in [
            "stat=-1/14",
            "lstat=-1/14",
            "statx=-1/14",
            "fstatat=-1/14",
            "open=-1/14",
            "openat=-1/14",
            "readlink=-1/14",
            "readlinkat=-1/14",
        ] {
            assert!(
                out.contains(needle),
                "efault probe env {envs:?} missing {needle:?}; full output:\n{out}"
            );
        }
    }
}

#[test]
fn det_glibc_244_sched_attr_wrappers_compile() {
    let dir = tempfile::tempdir().expect("tempdir");
    let header = dir.path().join("glibc244_sched_attr.h");
    std::fs::write(
        &header,
        r#"#define _GNU_SOURCE
#include <sys/types.h>
struct sched_attr {
    unsigned int size;
    unsigned int sched_policy;
    unsigned long long sched_flags;
    int sched_nice;
    unsigned int sched_priority;
    unsigned long long sched_runtime;
    unsigned long long sched_deadline;
    unsigned long long sched_period;
    unsigned int sched_util_min;
    unsigned int sched_util_max;
};
extern int sched_getattr(pid_t, struct sched_attr *, unsigned int, unsigned int);
extern int sched_setattr(pid_t, struct sched_attr *, unsigned int);
"#,
    )
    .expect("write fake glibc 2.44 header");
    let manifest = Path::new(env!("CARGO_MANIFEST_DIR"));
    let src = manifest.join("c/linux/libtear_det.c");
    let obj = dir.path().join("libtear_det_glibc244.o");
    let output = Command::new("cc")
        .args(["-O0", "-fPIC", "-include"])
        .arg(&header)
        .arg("-I")
        .arg(manifest.join("c"))
        .arg("-c")
        .arg(&src)
        .arg("-o")
        .arg(&obj)
        .output()
        .expect("invoke cc for glibc 2.44 signature check");
    assert!(
        output.status.success(),
        "libtear_det.c must compile against glibc 2.44 sched_attr declarations:\n{}",
        String::from_utf8_lossy(&output.stderr)
    );
}

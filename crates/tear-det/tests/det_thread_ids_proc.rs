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

const PROBE_C: &str = r#"
#define _GNU_SOURCE
#include <dirent.h>
#include <errno.h>
#include <fcntl.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/uio.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>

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
    const char *kind = "?";
    int fd = open("/proc/self/task/1", O_RDONLY | O_DIRECTORY);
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
    int sp = stat("/proc/self/task/1", &st_path);
    int sf = fd >= 0 ? fstat(fd, &st_fd) : -1;
    snprintf(path, sizeof(path), "/proc/%d/task/1", pid);
    int sv = stat(path, &st_vpid);
    printf("dir_inos path_fd=%d vpid_path=%d\n",
           (sp == 0 && sf == 0 && st_path.st_ino == st_fd.st_ino) ? 1 : 0,
           (sv == 0 && sp == 0 && st_vpid.st_ino == st_path.st_ino) ? 1 : 0);
    char list[1024];
    list_dir_clean("/proc/self/task/1", list, sizeof(list));
    printf("task_dir_list=%s\n", list);
    struct stat st_status, st_fstatat;
    int ss = stat("/proc/self/task/1/status", &st_status);
    int sfa = fd >= 0 ? fstatat(fd, "status", &st_fstatat, 0) : -1;
    unsigned long long dino = 0;
    int dtype = 0;
    int dr = find_dirent_ino("/proc/self/task/1", "status", &dino, &dtype);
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
    snprintf(path, sizeof(path), "/proc/%d/task/1", pid);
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
    (void)tid;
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
        int sfd = openat(tfd, "1/status", O_RDONLY);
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
        int fa = fstatat(tfd, "1/status", &st_fst, 0);
        int sa = stat("/proc/self/task/1/status", &st_stat);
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
        int sfd2 = openat(selfd, "task/1/status", O_RDONLY);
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
        int sfd = openat(vpfd, "task/1/status", O_RDONLY);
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
    struct stat st;
    errno = 0;
    int sr = stat("/proc/self/task/2", &st);
    int se = errno;
    char buf[2048];
    read_text("/proc/self/task/2/status", buf, sizeof(buf));
    printf("dead_b stat=%d/%d status=%s\n", sr, se, strncmp(buf, "ERR:", 4) == 0 ? buf : "LEAK");
    int pid = (int)getpid();
    snprintf(path, sizeof(path), "/proc/%d/task/2/status", pid);
    read_text(path, buf, sizeof(buf));
    printf("dead_b_vpid status=%s\n", strncmp(buf, "ERR:", 4) == 0 ? buf : "LEAK");
    read_text("/proc/self/task/1/status", buf, sizeof(buf));
    printf("live_a tgid=%ld pid=%ld ppid=%ld\n",
           status_field(buf, "Tgid:"), status_field(buf, "Pid:"), status_field(buf, "PPid:"));
    a.stop = 1;
    pthread_join(th, NULL);
    list_dir_clean("/proc/self/task", list, sizeof(list));
    printf("after_a_join list=%s\n", list);
    read_text("/proc/self/task/1/status", buf, sizeof(buf));
    printf("dead_a_status=%s\n", strncmp(buf, "ERR:", 4) == 0 ? buf : "LEAK");
    errno = 0;
    sr = stat("/proc/self/task/1", &st);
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
        "main pid=4242 libc=4242 raw=4242 eq_pid=1",
        "worker0 pid=4242 libc_a=1 libc_b=1 raw_a=1 raw_b=1 agree=1",
        "worker1 pid=4242 libc_a=2 libc_b=2 raw_a=2 raw_b=2 agree=1",
    ] {
        assert!(
            first.contains(needle),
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
    for needle in [
        "main_pid=4242 main_tid=4242 main_raw=4242",
        "self_link=4242",
        "thread_self_link=4242/task/4242",
        "thread_self tgid=4242 pid=4242 ppid=4241 threads=1 statpid=4242 statppid=4241 pgrp=4242 sess=4242 start=100",
        "task_main tgid=4242 pid=4242 ppid=4241 threads=1 statpid=4242 statppid=4241 pgrp=4242 sess=4242 start=100",
        "vpid_task_main tgid=4242 pid=4242 ppid=4241 threads=1 statpid=4242 statppid=4241 pgrp=4242 sess=4242 start=100",
        "initial_task_list=.:4 ..:4 4242:4",
        "initial_vpid_task_list=.:4 ..:4 4242:4",
        "worker0_tid=1",
        "worker0_thread_self tgid=4242 pid=1 ppid=4241 threads=1 statpid=1 statppid=4241 pgrp=4242 sess=4242 start=100",
        "worker0_task tgid=4242 pid=1 ppid=4241 threads=1 statpid=1 statppid=4241 pgrp=4242 sess=4242 start=100",
        "worker0_vpid_task tgid=4242 pid=1 ppid=4241 threads=1 statpid=1 statppid=4241 pgrp=4242 sess=4242 start=100",
        "worker0_comm=tear-host vpid_comm=tear-host statm=16384 4096 1024 128 0 2048 0",
        "worker1_tid=2",
        "worker1_thread_self tgid=4242 pid=2 ppid=4241 threads=1 statpid=2 statppid=4241 pgrp=4242 sess=4242 start=100",
        "worker1_task tgid=4242 pid=2 ppid=4241 threads=1 statpid=2 statppid=4241 pgrp=4242 sess=4242 start=100",
        "worker1_vpid_task tgid=4242 pid=2 ppid=4241 threads=1 statpid=2 statppid=4241 pgrp=4242 sess=4242 start=100",
        "final_task_list=.:4 ..:4 4242:4",
        "final_vpid_task_list=.:4 ..:4 4242:4",
        "task_one tgid=-9999 pid=-9999 ppid=-9999 threads=-9999 statpid=0 statppid=-1 pgrp=-1 sess=-1 start=-1",
        "stats task1=err vpidstatus=err vpid=dir vpidtask=dir",
    ] {
        assert!(
            first.contains(needle),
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
    let expected = "trial=0 pid=4242 main=4242 main_raw=4242 worker=1 worker_raw=1 worker_pid=4242 temp=2 temp_raw=2 temp_pid=4242 list=.:4 ..:4 1:4 4242:4";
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
    assert_eq!(
        first,
        "pid=4242 main_tid=4242 worker_pid=4242 tid1=1 tid2=1 tgid=4242 wid=1 ppid=4241 link=4242/task/1 list=1,4242 rp=/proc/4242/task/1/status rtgid=4242 rwid=1 rppid=4241",
        "python thread ids/proc mismatch"
    );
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
    for needle in [
        "open_fd=1 fd_link=/proc/self/task/1",
        "dir_inos path_fd=1 vpid_path=1",
        "task_dir_list=.:4 ..:4 comm:8 environ:8 stat:8 statm:8 status:8",
        "status_inos path_fstatat=1 path_readdir=1 type=8",
        "openat_status tgid=4242 pid=1 ppid=4241",
        "openat_comm=tear-host",
        "openat_environ=0",
        "openat_dotdot=-1 errno=2",
        "vpid_task_dir link=/proc/self/task/1 status=tgid=4242 pid=1",
    ] {
        assert!(
            first.contains(needle),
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
    for needle in [
        "pfd_thread_self_link=4242/task/4242",
        "main_tsfd link=/proc/self/task/4242 tgid=4242 pid=4242 ppid=4241",
        "main_tsfd_environ=0",
        "tfd_1_status tgid=4242 pid=1",
        "tfd_1_status_ino_eq=1",
        "tfd_dotdot=-1 errno=2",
        "selfd link=/proc/self status=tgid=4242 pid=4242",
        "selfd_task_status=tgid=4242 pid=1",
        "vpfd link=/proc/self task_status=tgid=4242 pid=1",
        "worker_tsfd ok=1 link=/proc/self/task/2 status=tgid=4242 pid=2 ppid=4241 readlinkat=4242/task/2",
    ] {
        assert!(
            first.contains(needle),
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
    for needle in [
        "worker_tid=1",
        "tgkill=0/0 tkill=0/0 rt_tgsig=0/0 count=1 value=424",
        "pthread_kill=0/0 raise=0/0 raise_count=1 main_to_worker=0/0 worker_to_main=0/0",
        "affinity get=0/0 cpu0=1 set=0/0",
        "sched getsched=0/0 getparam=0/0 getattr=0/0",
        "prio get=20/0 set=0/0 after=10/0",
        "pvm_read=4/abcd pidread=4 write=4/wxyz",
    ] {
        assert!(
            first.contains(needle),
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
    for needle in [
        "after_b_join list=.:4 ..:4 1:4 4242:4",
        "dead_b stat=-1/2 status=ERR:2",
        "dead_b_vpid status=ERR:2",
        "live_a tgid=4242 pid=1 ppid=4241",
        "after_a_join list=.:4 ..:4 4242:4",
        "dead_a_status=ERR:2",
        "dead_a_stat=-1/2",
        "after_260 list=.:4 ..:4 4242:4",
        "after_260_live list=.:4 ..:4 263:4 4242:4 live_tid=263",
    ] {
        assert!(
            first.contains(needle),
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
        stdout.contains("distinct=1 not_vpid=1"),
        "overflow probe must return distinct ids and not vpid; output:\n{stdout}"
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

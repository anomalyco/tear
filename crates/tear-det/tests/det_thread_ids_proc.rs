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
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/syscall.h>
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

int main(int argc, char **argv) {
    const char *m = argc > 1 ? argv[1] : "";
    if (!strcmp(m, "ids")) return mode_ids();
    if (!strcmp(m, "proc")) return mode_proc();
    if (!strcmp(m, "warm")) return mode_warm();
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
        "final_task_list=.:4 ..:4 1:4 2:4 4242:4",
        "final_vpid_task_list=.:4 ..:4 1:4 2:4 4242:4",
        "task_one tgid=4242 pid=1 ppid=4241 threads=1 statpid=1 statppid=4241 pgrp=4242 sess=4242 start=100",
        "stats task1=dir vpidstatus=reg vpid=dir vpidtask=dir",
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
    let expected = "trial=0 pid=4242 main=4242 main_raw=4242 worker=1 worker_raw=1 worker_pid=4242 temp=2 temp_raw=2 temp_pid=4242 list=.:4 ..:4 1:4 2:4 4242:4";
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

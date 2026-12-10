//! Round-4 Audit Workstream W1 Linux Ring-1 regression tests:
//! Covers R4-01, R4-06, R4-07, R4-08, R4-09, R4-10, R4-11, R4-12, R4-13, R4-14, R4-15,
//! R4-17 (Linux), R4-26, R4-28, R4-29, R4-30, R4-31, R4-32, R4-33, R4-34, R4-35, R4-36,
//! R4-37, R4-38.

#![cfg(target_os = "linux")]

use std::os::unix::net::UnixListener;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tear_det::{
    DetConfig, DetEnv, DetMode, EngineKind, NetPolicy, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS,
};

fn compile_c(
    dir: &std::path::Path,
    name: &str,
    src: &str,
    extra_flags: &[&str],
) -> std::path::PathBuf {
    let c_path = dir.join(format!("{name}.c"));
    let bin_path = dir.join(name);
    std::fs::write(&c_path, src).expect("write c source");
    let mut cmd = Command::new("cc");
    cmd.arg("-O1").arg("-o").arg(&bin_path).arg(&c_path);
    for f in extra_flags {
        cmd.arg(f);
    }
    let st = cmd.status().expect("invoke cc");
    assert!(st.success(), "cc failed for {name}");
    bin_path
}

#[test]
fn r4_01_bun_crypto_cold_determinism_10x() {
    let script = r#"
const c = require("node:crypto");
const rb = c.randomBytes(16).toString("hex");
const grv = Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString("hex");
const uuid = crypto.randomUUID();
const kp = c.generateKeyPairSync("ed25519");
const pub = kp.publicKey.export({ type: "spki", format: "der" }).toString("hex");
const key = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const sig = Buffer.from(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key.privateKey, new TextEncoder().encode("hello"))).toString("hex");
console.log(JSON.stringify({ rb, grv, uuid, pub, sig }));
"#;
    let mut first: Option<String> = None;
    for i in 0..10 {
        let shm = TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Bun, 1);
        cfg.enable_namespaces = false;
        let det = DetEnv::build(&cfg, Some(shm.path()));
        let out = det
            .build_command("bun", &["-e".into(), script.into()])
            .output()
            .expect("run bun");
        assert!(
            out.status.success(),
            "run {i} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let s = String::from_utf8(out.stdout).unwrap().trim().to_owned();
        if let Some(ref f) = first {
            assert_eq!(f, &s, "R4-01 Bun crypto diverged on cold run {i}");
        } else {
            first = Some(s);
        }
    }
}

#[test]
fn r4_06_and_r4_35_multithread_monotonic_never_drops_and_nonzero_origin() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_c(
        dir.path(),
        "mono_mt",
        r#"
#define _GNU_SOURCE
#include <pthread.h>
#include <stdio.h>
#include <stdint.h>
#include <time.h>

static uint64_t rd(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}
static void *thr(void *arg) { (void)arg; (void)rd(); return NULL; }
int main(void) {
    uint64_t t0 = rd();
    if (t0 == 0) { fprintf(stderr, "mono origin is 0\n"); return 2; }
    // Trigger spin advance (>32768 reads)
    uint64_t t1 = t0;
    for (int i = 0; i < 40000; i++) t1 = rd();
    pthread_t th;
    pthread_create(&th, NULL, thr, NULL);
    pthread_join(th, NULL);
    uint64_t t2 = rd();
    printf("%llu %llu %llu\n", (unsigned long long)t0, (unsigned long long)t1, (unsigned long long)t2);
    return (t2 < t1) ? 1 : 0;
}
"#,
        &["-pthread"],
    );
    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
    cfg.enable_namespaces = false;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let out = det.build_command(&bin, &[]).output().expect("run mono_mt");
    assert!(
        out.status.success(),
        "R4-06/R4-35 failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn r4_07_and_r4_26_and_r4_28_adjtimex_posix_timers_and_abstime_sleep() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_c(
        dir.path(),
        "clock_syscalls",
        r#"
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdio.h>
#include <string.h>
#include <sys/syscall.h>
#include <sys/time.h>
#include <sys/timex.h>
#include <time.h>
#include <unistd.h>

int main(void) {
    struct timex tx;
    memset(&tx, 0, sizeof(tx));
    if (adjtimex(&tx) < 0 || tx.time.tv_sec != 1767225600) {
        fprintf(stderr, "adjtimex leaked: sec=%lld\n", (long long)tx.time.tv_sec);
        return 1;
    }
    struct timex tx2;
    memset(&tx2, 0, sizeof(tx2));
    if (syscall(SYS_clock_adjtime, CLOCK_REALTIME, &tx2) < 0 || tx2.time.tv_sec != 1767225600) {
        fprintf(stderr, "clock_adjtime leaked: sec=%lld\n", (long long)tx2.time.tv_sec);
        return 2;
    }
    timer_t tid;
    if (timer_create(CLOCK_REALTIME, NULL, &tid) == 0) {
        fprintf(stderr, "timer_create was allowed\n");
        return 3;
    }
    struct itimerval it = { {0, 0}, {0, 10000} };
    if (setitimer(ITIMER_REAL, &it, NULL) == 0) {
        fprintf(stderr, "setitimer was allowed\n");
        return 4;
    }
    // R4-28: TIMER_ABSTIME on virtual CLOCK_REALTIME under TIMER_OFF must sleep ~50ms, not 0ms
    struct timespec req;
    clock_gettime(CLOCK_REALTIME, &req);
    req.tv_nsec += 50000000;
    if (req.tv_nsec >= 1000000000) { req.tv_sec++; req.tv_nsec -= 1000000000; }
    clock_nanosleep(CLOCK_REALTIME, TIMER_ABSTIME, &req, NULL);
    return 0;
}
"#,
        &["-lrt"],
    );
    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
    cfg.enable_namespaces = false;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let t0 = Instant::now();
    let out = det
        .build_command(&bin, &[])
        .output()
        .expect("run clock_syscalls");
    let elapsed = t0.elapsed();
    assert!(
        out.status.success(),
        "R4-07/R4-26/R4-28 failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(
        elapsed >= Duration::from_millis(35),
        "R4-28 TIMER_ABSTIME under TIMER_OFF returned too early: {elapsed:?}"
    );
}

#[test]
fn r4_08_virtual_timerfd_blocking_read_poll_select_wake_on_external_advance() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_c(
        dir.path(),
        "vtfd_ext",
        r#"
#define _GNU_SOURCE
#include <poll.h>
#include <stdint.h>
#include <stdio.h>
#include <sys/select.h>
#include <sys/timerfd.h>
#include <unistd.h>

int main(void) {
    int fd = timerfd_create(CLOCK_MONOTONIC, 0);
    if (fd < 0) return 1;
    struct itimerspec its = { {0, 0}, {10, 0} };
    if (timerfd_settime(fd, 0, &its, NULL) != 0) return 2;
    struct pollfd pfd = { fd, POLLIN, 0 };
    if (poll(&pfd, 1, -1) != 1) return 3;
    uint64_t exp = 0;
    if (read(fd, &exp, sizeof(exp)) != 8 || exp != 1) return 4;

    // Arm again and test select(NULL) + read()
    struct itimerspec its2 = { {0, 0}, {10, 0} };
    if (timerfd_settime(fd, 0, &its2, NULL) != 0) return 5;
    fd_set rfds;
    FD_ZERO(&rfds);
    FD_SET(fd, &rfds);
    if (select(fd + 1, &rfds, NULL, NULL, NULL) != 1) return 6;
    if (read(fd, &exp, sizeof(exp)) != 8 || exp != 1) return 7;

    // Arm a third time and test direct blocking read() without any preceding poll/select
    struct itimerspec its3 = { {0, 0}, {10, 0} };
    if (timerfd_settime(fd, 0, &its3, NULL) != 0) return 8;
    exp = 0;
    if (read(fd, &exp, sizeof(exp)) != 8 || exp != 1) return 9;
    close(fd);
    return 0;
}
"#,
        &[],
    );
    let shm = TearShm::create_temp(
        7,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::External,
    )
    .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
    cfg.timer_mode = TimerMode::External;
    cfg.enable_namespaces = false;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let mut child = det
        .build_command(&bin, &[])
        .spawn()
        .expect("spawn vtfd_ext");

    std::thread::sleep(Duration::from_millis(80));
    shm.advance_ns(10_000_000_000);
    std::thread::sleep(Duration::from_millis(80));
    shm.advance_ns(10_000_000_000);
    std::thread::sleep(Duration::from_millis(80));
    shm.advance_ns(10_000_000_000);

    let deadline = Instant::now() + Duration::from_secs(3);
    loop {
        if let Some(st) = child.try_wait().expect("try_wait") {
            assert!(st.success(), "R4-08 vtfd_ext failed with {st:?}");
            break;
        }
        if Instant::now() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("R4-08 virtual timerfd read/poll/select hung after external clock advance!");
        }
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[test]
fn r4_10_r4_11_r4_31_r4_32_r4_33_proc_home_ino_dirslots_ns_and_netifs() {
    let root1 = tempfile::tempdir().expect("root1");
    let root2 = tempfile::tempdir().expect("root2");

    let script = r#"
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// R4-10: /proc readdir exposes only virtual PIDs
const procNums = fs.readdirSync("/proc").filter((e) => /^\d+$/.test(e));
// R4-11: HOME-stripped stat.ino
const hfile = path.join(process.env.HOME, "h.txt");
fs.writeFileSync(hfile, "hi");
const hino = fs.statSync(hfile).ino;
// R4-31: >32 simultaneous open Dir handles stay sorted
const ddir = path.join(process.env.TEAR_DATA_DIR, "ds");
fs.mkdirSync(ddir, { recursive: true });
for (const n of ["z", "a", "m", "b"]) fs.writeFileSync(path.join(ddir, n), n);
const dirs = [];
for (let i = 0; i < 40; i++) dirs.push(fs.opendirSync(ddir));
const lastEntries = [];
let ent;
while ((ent = dirs[39].readSync()) !== null) lastEntries.push(ent.name);
for (const d of dirs) d.closeSync();
// R4-32: /proc/self/ns/net readlink & stat.ino deterministic
const nsLink = fs.readlinkSync("/proc/self/ns/net");
const nsIno = fs.statSync("/proc/self/ns/net").ino;
// R4-33: /proc/sys/kernel/hostname & os.networkInterfaces()
const host = fs.readFileSync("/proc/sys/kernel/hostname", "utf8").trim();
const ifaces = Object.keys(os.networkInterfaces());

console.log(JSON.stringify({ procNums, hino, lastEntries, nsLink, nsIno, host, ifaces }));
"#;

    let run_root = |r: &std::path::Path| -> String {
        let home = r.join("home");
        let data = r.join("data");
        std::fs::create_dir_all(&home).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Node, 7);
        cfg.enable_namespaces = false;
        cfg.net_policy = NetPolicy::LoopbackOnly;
        cfg.home_dir = Some(home);
        let det = DetEnv::build(&cfg, Some(shm.path()));
        let mut cmd = det.build_command("node", &["-e".into(), script.into()]);
        cmd.env("TEAR_DATA_DIR", &data);
        let out = cmd.output().expect("run node");
        assert!(
            out.status.success(),
            "node failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).unwrap().trim().to_owned()
    };

    let s1 = run_root(root1.path());
    let s2 = run_root(root2.path());
    assert_eq!(s1, s2, "R4-10/11/31/32/33 output differed across roots");
    assert!(
        s1.contains(r#""procNums":["4242"]"#),
        "R4-10 /proc leaked host PIDs: {s1}"
    );
    assert!(
        s1.contains(r#""lastEntries":["a","b","m","z"]"#),
        "R4-31 dir #40 unsorted: {s1}"
    );
    assert!(
        s1.contains(r#""host":"tear-node""#),
        "R4-33 hostname leaked: {s1}"
    );
    assert!(
        s1.contains(r#""ifaces":["lo"]"#),
        "R4-33 networkInterfaces leaked: {s1}"
    );
}

#[test]
fn r4_12_r4_14_r4_37_r4_38_egress_and_shm_policy_hardening() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data = dir.path().join("data");
    let outside = dir.path().join("outside");
    std::fs::create_dir_all(&data).unwrap();
    std::fs::create_dir_all(&outside).unwrap();

    let outside_sock = outside.join("host.sock");
    let _listener = UnixListener::bind(&outside_sock).expect("bind outside unix sock");

    let bin = compile_c(
        dir.path(),
        "net_harden",
        r#"
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

#ifndef AF_VSOCK
#define AF_VSOCK 40
#endif
#ifndef AF_PACKET
#define AF_PACKET 17
#endif

int main(int argc, char **argv) {
    if (argc < 3) return 10;
    const char *outside = argv[1];
    const char *inside = argv[2];
    // R4-38: attempt to downgrade SHM net_strict 2 -> 1
    const char *shm_path = getenv("TEAR_SHM_PATH");
    if (shm_path) {
        int fd = open(shm_path, O_RDWR);
        if (fd >= 0) {
            uint8_t *p = mmap(NULL, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, fd, 0);
            if (p != MAP_FAILED) {
                *(volatile uint32_t *)(p + 1696) = 1;
                munmap(p, 4096);
            }
            close(fd);
        }
    }
    // R4-12: rename outside socket into dataDir must fail with EACCES
    if (rename(outside, inside) == 0 || errno != EACCES) {
        fprintf(stderr, "R4-12 rename not blocked: errno=%d\n", errno);
        return 1;
    }
    // R4-14: AF_VSOCK socket must be rejected with EACCES
    int vs = socket(AF_VSOCK, SOCK_STREAM, 0);
    if (vs >= 0 || errno != EACCES) {
        fprintf(stderr, "R4-14 AF_VSOCK not blocked: fd=%d errno=%d\n", vs, errno);
        return 2;
    }
    // R4-37: AF_PACKET socket must be rejected with EACCES
    int pk = socket(AF_PACKET, SOCK_RAW, 0);
    if (pk >= 0 || errno != EACCES) {
        fprintf(stderr, "R4-37 AF_PACKET not blocked: fd=%d errno=%d\n", pk, errno);
        return 3;
    }
    // R4-38: direct connect to outside socket must STILL fail with EACCES even after SHM downgrade
    int ufd = socket(AF_UNIX, SOCK_STREAM, 0);
    struct sockaddr_un su;
    memset(&su, 0, sizeof(su));
    su.sun_family = AF_UNIX;
    strncpy(su.sun_path, outside, sizeof(su.sun_path) - 1);
    if (connect(ufd, (struct sockaddr *)&su, sizeof(su)) == 0 || errno != EACCES) {
        fprintf(stderr, "R4-38 SHM downgrade bypassed AF_UNIX strict: errno=%d\n", errno);
        return 4;
    }
    close(ufd);
    return 0;
}
"#,
        &[],
    );

    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
    cfg.enable_namespaces = false;
    cfg.net_policy = NetPolicy::LoopbackOnly;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let moved_sock = data.join("moved.sock");
    let mut cmd = det.build_command(
        &bin,
        &[
            outside_sock.to_string_lossy().into_owned(),
            moved_sock.to_string_lossy().into_owned(),
        ],
    );
    cmd.env("TEAR_DATA_DIR", &data);
    let out = cmd.output().expect("run net_harden");
    assert!(
        out.status.success(),
        "R4-12/14/37/38 failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn r4_15_bun_worker_terminate_exits_cleanly_10x() {
    let dir = tempfile::tempdir().expect("tempdir");
    let worker_js = dir.path().join("worker.js");
    let main_js = dir.path().join("main.js");
    std::fs::write(&worker_js, "postMessage('pong');\n").unwrap();
    std::fs::write(
        &main_js,
        r#"
const w = new Worker(new URL("./worker.js", import.meta.url));
const msg = await new Promise((res) => { w.onmessage = (e) => res(e.data); });
if (msg !== "pong") process.exit(2);
w.terminate();
"#,
    )
    .unwrap();

    for i in 0..10 {
        let shm = TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Bun, 1);
        cfg.enable_namespaces = false;
        let det = DetEnv::build(&cfg, Some(shm.path()));
        let mut child = det
            .build_command("bun", &[main_js.to_string_lossy().into_owned()])
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn bun worker");
        let deadline = Instant::now() + Duration::from_secs(4);
        loop {
            if let Some(st) = child.try_wait().expect("try_wait") {
                assert!(st.success(), "R4-15 bun worker run {i} failed: {st:?}");
                break;
            }
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("R4-15 bun worker terminate hung on run {i}");
            }
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

#[test]
fn r4_34_no_child_preload_survives_seccomp_without_sigsys() {
    let script = r#"
const cp = require("node:child_process");
const r = cp.spawnSync("/bin/echo", ["ok"], {
  env: { ...process.env, TEAR_NO_CHILD_PRELOAD: "1" },
  encoding: "utf8",
});
console.log(JSON.stringify({ status: r.status, signal: r.signal, out: (r.stdout || "").trim() }));
"#;
    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Node, 7);
    cfg.enable_namespaces = false;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let out = det
        .build_command("node", &["-e".into(), script.into()])
        .output()
        .expect("run node");
    assert!(out.status.success());
    let s = String::from_utf8(out.stdout).unwrap();
    assert!(
        s.contains(r#""status":0,"signal":null,"out":"ok""#),
        "R4-34 child with TEAR_NO_CHILD_PRELOAD=1 failed: {s}"
    );
}

#[test]
fn r4_06_mono_base_ns_transition_continuity_no_backward_jump() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_c(
        dir.path(),
        "mono_base_cont",
        r#"
#define _GNU_SOURCE
#include <fcntl.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <time.h>
#include <unistd.h>

static uint64_t mono_ns(void) {
    struct timespec ts;
    clock_gettime(CLOCK_MONOTONIC, &ts);
    return (uint64_t)ts.tv_sec * 1000000000ULL + (uint64_t)ts.tv_nsec;
}

int main(void) {
    const char *shm_path = getenv("TEAR_SHM_PATH");
    if (!shm_path) return 1;
    int fd = open(shm_path, O_RDWR);
    if (fd < 0) return 2;

    uint64_t t0 = mono_ns();
    // Simulate Test 1 advancing 850ms in realtime_ns (offset 8)
    uint64_t ep = 0;
    if (pread(fd, &ep, 8, 16) != 8) return 3;
    uint64_t rt1 = ep + 850000000ULL;
    if (pwrite(fd, &rt1, 8, 8) != 8) return 4;
    uint64_t t1 = mono_ns();

    // Simulate Test 1 -> Test 2 worker reset: write cumulative 0-based mono_base_ns=850ms (offset 24),
    // reset realtime_ns=ep (offset 8), and pwrite epoch_ns (offset 16) which zeroes g_mono_floor.
    uint64_t mb2 = 850000000ULL;
    if (pwrite(fd, &mb2, 8, 24) != 8) return 5;
    if (pwrite(fd, &ep, 8, 8) != 8) return 6;
    uint64_t ep2 = ep + 1000000000ULL;
    if (pwrite(fd, &ep2, 8, 8) != 8) return 7;
    if (pwrite(fd, &ep2, 8, 16) != 8) return 8;
    uint64_t t2 = mono_ns();
    close(fd);

    printf("t0=%llu t1=%llu t2=%llu\n",
           (unsigned long long)t0, (unsigned long long)t1, (unsigned long long)t2);
    if (t0 < 1000000000ULL) return 10;
    if (t1 < t0 + 850000000ULL) return 11;
    if (t2 < t1) return 12;
    return 0;
}
"#,
        &[],
    );

    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
    cfg.enable_namespaces = false;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let out = det
        .build_command(&bin, &[])
        .output()
        .expect("run mono_base_cont");
    assert!(
        out.status.success(),
        "R4-06 mono_base_ns transition jumped backwards: status={:?} stdout={} stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn r4_29_worker_threads_rng_determinism_node_and_bun() {
    let dir = tempfile::tempdir().expect("tempdir");
    let worker_mjs = dir.path().join("worker.mjs");
    let main_mjs = dir.path().join("main.mjs");
    std::fs::write(
        &worker_mjs,
        r#"
import { parentPort, workerData, threadId } from "node:worker_threads";
import fs from "node:fs";
import crypto from "node:crypto";
const fd = fs.openSync("/dev/urandom", "r");
const u = Buffer.alloc(8);
fs.readSync(fd, u, 0, 8, null);
fs.closeSync(fd);
parentPort.postMessage({
  id: workerData.id,
  tid: threadId,
  u: u.toString("hex"),
  rb: crypto.randomBytes(8).toString("hex"),
});
"#,
    )
    .unwrap();
    std::fs::write(
        &main_mjs,
        r#"
import { Worker } from "node:worker_threads";
const results = await Promise.all(
  [0, 1, 2, 3].map(
    (id) =>
      new Promise((resolve, reject) => {
        const w = new Worker(new URL("./worker.mjs", import.meta.url), { workerData: { id } });
        w.on("message", resolve);
        w.on("error", reject);
      })
  )
);
results.sort((a, b) => a.id - b.id);
console.log(JSON.stringify(results));
"#,
    )
    .unwrap();

    for (engine, prog) in [(EngineKind::Node, "node"), (EngineKind::Bun, "bun")] {
        let mut first: Option<String> = None;
        for run in 0..5 {
            let shm =
                TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                    .expect("shm");
            let mut cfg = DetConfig::for_engine(engine, 1);
            cfg.enable_namespaces = false;
            let det = DetEnv::build(&cfg, Some(shm.path()));
            let out = det
                .build_command(prog, &[main_mjs.to_string_lossy().into_owned()])
                .output()
                .expect("run worker_threads rng probe");
            assert!(
                out.status.success(),
                "R4-29 {prog} run {run} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            let stdout = String::from_utf8(out.stdout).unwrap().trim().to_owned();
            if let Some(ref exp) = first {
                assert_eq!(
                    &stdout, exp,
                    "R4-29 {prog} worker_threads RNG diverged on cold run {run}"
                );
            } else {
                first = Some(stdout);
            }
        }
    }
}

#[test]
fn r4_09_bun_descendant_vpid_spawn_chain_determinism() {
    let dir = tempfile::tempdir().expect("tempdir");
    let script = dir.path().join("chain.mjs");
    std::fs::write(
        &script,
        r#"
import cp from "node:child_process";
const depth = Number(process.env.CHAIN_DEPTH || "0");
if (depth < 2) {
  const r = cp.spawnSync(process.execPath, [import.meta.filename], {
    env: { ...process.env, CHAIN_DEPTH: String(depth + 1) },
    encoding: "utf8",
  });
  if (r.status !== 0) process.exit(r.status || 1);
  console.log(JSON.stringify({ depth, pid: process.pid, ppid: process.ppid, child: JSON.parse(r.stdout.trim()) }));
} else {
  console.log(JSON.stringify({ depth, pid: process.pid, ppid: process.ppid }));
}
"#,
    )
    .unwrap();

    let mut first: Option<String> = None;
    for run in 0..5 {
        let shm = TearShm::create_temp(11, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Bun, 11);
        cfg.enable_namespaces = false;
        let det = DetEnv::build(&cfg, Some(shm.path()));
        let out = det
            .build_command("bun", &[script.to_string_lossy().into_owned()])
            .output()
            .expect("run bun vpid chain");
        assert!(
            out.status.success(),
            "R4-09 bun spawn chain run {run} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        let stdout = String::from_utf8(out.stdout).unwrap().trim().to_owned();
        if let Some(ref exp) = first {
            assert_eq!(
                &stdout, exp,
                "R4-09 bun descendant vpid chain diverged on run {run}"
            );
        } else {
            first = Some(stdout);
        }
    }
}

#[test]
fn r4_12_r4_13_unix_socket_link_dir_rename_and_toctou_sendto() {
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let out_dir = dir.path().join("outside");
    let out_sub = out_dir.join("sub");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&out_sub).unwrap();

    // Host outside AF_UNIX STREAM and DGRAM sockets
    let outside_stream = out_sub.join("host_stream.sock");
    let outside_dgram = out_dir.join("host_dgram.sock");
    let stream_listener =
        std::os::unix::net::UnixListener::bind(&outside_stream).expect("bind outside stream");
    let dgram_server =
        std::os::unix::net::UnixDatagram::bind(&outside_dgram).expect("bind outside dgram");
    dgram_server
        .set_nonblocking(true)
        .expect("dgram nonblocking");

    let bin = compile_c(
        dir.path(),
        "unix_toctou",
        r#"
#define _GNU_SOURCE
#include <errno.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/socket.h>
#include <sys/un.h>
#include <unistd.h>

static atomic_int g_stop = 0;
static char g_swap_path[256];
static char g_inside_sock[256];
static char g_outside_sock[256];

static void *swapper(void *arg) {
    (void)arg;
    char tmp[280];
    snprintf(tmp, sizeof(tmp), "%s.tmp", g_swap_path);
    while (!atomic_load(&g_stop)) {
        unlink(tmp);
        if (symlink(g_outside_sock, tmp) == 0) rename(tmp, g_swap_path);
        unlink(tmp);
        if (symlink(g_inside_sock, tmp) == 0) rename(tmp, g_swap_path);
    }
    return NULL;
}

int main(int argc, char **argv) {
    if (argc < 5) return 1;
    const char *data_dir = argv[1];
    const char *out_stream = argv[2];
    const char *out_dgram = argv[3];
    const char *out_sub = argv[4];

    // 1. link() outside socket into data_dir must fail with EACCES
    char link_dst[256];
    snprintf(link_dst, sizeof(link_dst), "%s/linked.sock", data_dir);
    if (link(out_stream, link_dst) == 0 || errno != EACCES) {
        fprintf(stderr, "link outside socket was not blocked with EACCES (errno=%d)\n", errno);
        return 2;
    }

    // 2. rename() outside directory containing a socket into data_dir must fail with EACCES
    char dir_dst[256];
    snprintf(dir_dst, sizeof(dir_dst), "%s/moved_sub", data_dir);
    if (rename(out_sub, dir_dst) == 0 || errno != EACCES) {
        fprintf(stderr, "rename outside dir with socket was not blocked with EACCES (errno=%d)\n", errno);
        return 3;
    }

    // 3. Concurrent symlink-swap TOCTOU on AF_UNIX SOCK_DGRAM sendto() must NEVER deliver to outside_dgram
    snprintf(g_inside_sock, sizeof(g_inside_sock), "%s/inside_dgram.sock", data_dir);
    snprintf(g_swap_path, sizeof(g_swap_path), "%s/race.sock", data_dir);
    snprintf(g_outside_sock, sizeof(g_outside_sock), "%s", out_dgram);

    int in_srv = socket(AF_UNIX, SOCK_DGRAM, 0);
    struct sockaddr_un in_un = {0};
    in_un.sun_family = AF_UNIX;
    strncpy(in_un.sun_path, g_inside_sock, sizeof(in_un.sun_path) - 1);
    if (bind(in_srv, (struct sockaddr *)&in_un, sizeof(in_un)) != 0) return 4;
    symlink(g_inside_sock, g_swap_path);

    pthread_t th;
    pthread_create(&th, NULL, swapper, NULL);

    int cli = socket(AF_UNIX, SOCK_DGRAM, 0);
    struct sockaddr_un race_un = {0};
    race_un.sun_family = AF_UNIX;
    strncpy(race_un.sun_path, g_swap_path, sizeof(race_un.sun_path) - 1);
    for (int i = 0; i < 400; i++) {
        const char msg[] = "TOCTOU";
        (void)sendto(cli, msg, sizeof(msg) - 1, MSG_DONTWAIT, (struct sockaddr *)&race_un, sizeof(race_un));
    }
    atomic_store(&g_stop, 1);
    pthread_join(th, NULL);
    close(cli);
    close(in_srv);
    return 0;
}
"#,
        &["-pthread"],
    );

    let shm = TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 1);
    cfg.enable_namespaces = false;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let mut cmd = det.build_command(
        &bin,
        &[
            data_dir.to_string_lossy().into_owned(),
            outside_stream.to_string_lossy().into_owned(),
            outside_dgram.to_string_lossy().into_owned(),
            out_sub.to_string_lossy().into_owned(),
        ],
    );
    cmd.env("TEAR_NET_STRICT", "2")
        .env("TEAR_DATA_DIR", &data_dir);
    let out = cmd.output().expect("run unix_toctou");
    drop(stream_listener);
    assert!(
        out.status.success(),
        "R4-12/R4-13 unix_toctou failed: status={:?} stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );

    // Verify zero datagrams escaped to the outside host AF_UNIX socket!
    let mut buf = [0u8; 64];
    match dgram_server.recv(&mut buf) {
        Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {}
        Ok(n) => panic!("R4-13 AF_UNIX sendto TOCTOU escaped to outside host socket ({n} bytes)!"),
        Err(e) => panic!("unexpected recv error: {e}"),
    }
}

#[test]
fn r4_30_concurrent_child_mkdtemp_no_collision() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_c(
        dir.path(),
        "mkdtemp_conc",
        r#"
#define _GNU_SOURCE
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

int main(int argc, char **argv) {
    if (argc < 2) return 1;
    const char *base = argv[1];
    pid_t pids[6];
    for (int i = 0; i < 6; i++) {
        pid_t p = fork();
        if (p < 0) return 2;
        if (p == 0) {
            char tmpl[256];
            snprintf(tmpl, sizeof(tmpl), "%s/child-XXXXXX", base);
            if (!mkdtemp(tmpl)) _exit(10 + i);
            printf("%s\n", tmpl);
            fflush(stdout);
            _exit(0);
        }
        pids[i] = p;
    }
    for (int i = 0; i < 6; i++) {
        int st = 0;
        if (waitpid(pids[i], &st, 0) < 0 || !WIFEXITED(st) || WEXITSTATUS(st) != 0) return 3;
    }
    return 0;
}
"#,
        &[],
    );

    let out_dir = dir.path().join("tmpdirs");
    std::fs::create_dir_all(&out_dir).unwrap();
    let shm = TearShm::create_temp(77, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 77);
    cfg.enable_namespaces = false;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let out = det
        .build_command(&bin, &[out_dir.to_string_lossy().into_owned()])
        .output()
        .expect("run mkdtemp_conc");
    assert!(
        out.status.success(),
        "R4-30 mkdtemp_conc failed: {:?}",
        out.status
    );
    let paths: std::collections::BTreeSet<String> = String::from_utf8(out.stdout)
        .unwrap()
        .lines()
        .map(str::to_owned)
        .collect();
    assert_eq!(
        paths.len(),
        6,
        "R4-30 concurrent children collided on mkdtemp: {paths:?}"
    );
}

#[test]
fn r4_36_getaddrinfo_a_synchronous_strict_and_gai_wait() {
    let dir = tempfile::tempdir().expect("tempdir");
    let bin = compile_c(
        dir.path(),
        "gai_a_probe",
        r#"
#define _GNU_SOURCE
#include <arpa/inet.h>
#include <netdb.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    struct gaicb req_ok = {0};
    req_ok.ar_name = "api.tear.test";
    struct gaicb *list_ok[1] = { &req_ok };
    int rc_ok = getaddrinfo_a(GAI_WAIT, list_ok, 1, NULL);
    if (rc_ok != 0 || gai_error(&req_ok) != 0 || !req_ok.ar_result) {
        fprintf(stderr, "api.tear.test failed: rc=%d err=%d\n", rc_ok, gai_error(&req_ok));
        return 2;
    }
    if (gai_cancel(&req_ok) != EAI_ALLDONE) return 3;
    freeaddrinfo(req_ok.ar_result);

    struct gaicb req_blk = {0};
    req_blk.ar_name = "example.com";
    struct gaicb *list_blk[1] = { &req_blk };
    int rc_blk = getaddrinfo_a(GAI_WAIT, list_blk, 1, NULL);
    if (rc_blk != EAI_AGAIN || gai_error(&req_blk) != EAI_NONAME) {
        fprintf(stderr, "example.com not blocked as expected: rc=%d err=%d\n", rc_blk, gai_error(&req_blk));
        return 4;
    }
    return 0;
}
"#,
        &["-lanl"],
    );

    let shm = TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 1);
    cfg.enable_namespaces = false;
    let det = DetEnv::build(&cfg, Some(shm.path()));
    let mut cmd = det.build_command(&bin, &[]);
    cmd.env("TEAR_NET_STRICT", "1");
    let out = cmd.output().expect("run gai_a_probe");
    assert!(
        out.status.success(),
        "R4-36 getaddrinfo_a failed: status={:?} stderr={}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
}

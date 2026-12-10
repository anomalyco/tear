//! Regression tests for Ring-1 C and SQLite bugs discovered by the DST swarm:
//! - T01-01 / t04-b4: kill -SEGV / raise(SIGSEGV) must terminate with SIGSEGV (not exit 0)
//! - t04-b1 / t04-b2: raise(SIGABRT) / abort() / abort() with SIGSEGV handler must die SIGABRT (no ESRCH / no CPU spin)
//! - T01-04 / t04-b3: external SIGTERM / SIGINT to Node must die SIGTERM / SIGINT (not SIGSYS)
//! - T01-07: Python subprocess.run (posix_spawn / clone3) must succeed under LD_PRELOAD and seccomp
//! - t02-01: AF_UNIX symlink chain (>32 hops) must fail closed under net_strict=2
//! - t02-02: out-of-range net_strict (0xFFFFFFFF) must fail closed (never disable network policy)
//! - t04-b5: explicit utimesSync mtime must survive close() of a dirty fd
//! - t11: SQLite randomblob(8) via sqlite3_tearsqlite_init must not shift after first connection
//! - t03-03 & t03-04: /dev/urandom passthrough real entropy & randfd read(NULL) -> -1/EFAULT

#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader};
use std::os::unix::process::{CommandExt, ExitStatusExt};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tear_det::{
    libtear_det_path, DetConfig, DetEnv, DetMode, EngineKind, NetPolicy, TearShm, TimerMode,
    TEAR_DEFAULT_EPOCH_NS,
};

fn build_seccomp_cmd(
    prog: &str,
    args: &[&str],
    engine: EngineKind,
    seed: u64,
    net_policy: NetPolicy,
    shm_path: Option<&Path>,
) -> Command {
    let mut cfg = DetConfig::for_engine(engine, seed);
    cfg.net_policy = net_policy;
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, shm_path);
    let mut cmd = Command::new(prog);
    cmd.args(&det_env.prepend_args);
    cmd.args(args);
    if shm_path.is_some() {
        cmd.env_remove("TEAR_SEED");
    }
    for (k, v) in &det_env.env {
        cmd.env(k, v);
    }
    let sandbox = det_env.sandbox;
    // SAFETY: apply_in_current_process only calls personality(ADDR_NO_RANDOMIZE) when namespaces are disabled.
    unsafe {
        cmd.pre_exec(move || {
            tear_det::sandbox::apply_in_current_process(&sandbox);
            Ok(())
        });
    }
    cmd
}

fn find_tool(candidates: &[&str]) -> Option<String> {
    for c in candidates {
        if Command::new(c)
            .arg("--version")
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .is_ok()
        {
            return Some((*c).to_owned());
        }
    }
    None
}

#[test]
fn t01_01_kill_sigsegv_terminates_with_sigsegv() {
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("segv.shm");
    let _shm = TearShm::create(
        &shm_path,
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");

    let status = build_seccomp_cmd(
        "/bin/sh",
        &["-c", "kill -SEGV $$"],
        EngineKind::Generic,
        42,
        NetPolicy::Inherit,
        Some(&shm_path),
    )
    .status()
    .expect("spawn sh");

    assert_eq!(
        status.signal(),
        Some(libc::SIGSEGV),
        "kill -SEGV $$ must die with SIGSEGV, got {status:?}"
    );
}

#[test]
fn t04_b1_b2_raise_and_abort_with_sigsegv_handler_die_sigabrt() {
    let Some(cc) = find_tool(&["cc", "gcc", "clang"]) else {
        return;
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let src = dir.path().join("sig_test.c");
    let bin = dir.path().join("sig_test");
    std::fs::write(
        &src,
        r#"
#include <signal.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>
static void segv_h(int s) { (void)s; }
int main(int argc, char **argv) {
    if (argc < 2) return 2;
    if (strcmp(argv[1], "raise") == 0) {
        raise(SIGABRT);
        return 0;
    }
    if (strcmp(argv[1], "abort") == 0) {
        abort();
        return 0;
    }
    if (strcmp(argv[1], "abort_segv") == 0) {
        struct sigaction sa;
        memset(&sa, 0, sizeof(sa));
        sa.sa_handler = segv_h;
        sigaction(SIGSEGV, &sa, NULL);
        abort();
        return 0;
    }
    return 3;
}
"#,
    )
    .expect("write C source");
    let cc_st = Command::new(&cc)
        .args(["-O0", "-o"])
        .arg(&bin)
        .arg(&src)
        .status()
        .expect("compile C helper");
    assert!(cc_st.success(), "failed to compile C helper");

    let shm_path = dir.path().join("abort.shm");
    let _shm = TearShm::create(
        &shm_path,
        42,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");

    for mode in ["raise", "abort", "abort_segv"] {
        let start = Instant::now();
        let status = build_seccomp_cmd(
            bin.to_str().unwrap(),
            &[mode],
            EngineKind::Generic,
            42,
            NetPolicy::Inherit,
            Some(&shm_path),
        )
        .status()
        .expect("run C helper");
        assert_eq!(
            status.signal(),
            Some(libc::SIGABRT),
            "mode={mode} must terminate with SIGABRT, got {status:?}"
        );
        assert!(
            start.elapsed() < Duration::from_secs(3),
            "mode={mode} must terminate quickly (no CPU spin)"
        );
    }
}

#[test]
fn t01_04_node_sigterm_and_sigint_do_not_die_sigsys() {
    let Some(node) = find_tool(&["node", "/usr/bin/node"]) else {
        return;
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let script = dir.path().join("listen.cjs");
    std::fs::write(
        &script,
        r#"require("net").createServer(() => {}).listen(0, () => console.log("READY"));"#,
    )
    .expect("write script");

    for sig in [libc::SIGTERM, libc::SIGINT] {
        let shm_path = dir.path().join(format!("sig_{sig}.shm"));
        let _shm = TearShm::create(
            &shm_path,
            7,
            TEAR_DEFAULT_EPOCH_NS,
            DetMode::Patch,
            TimerMode::External,
        )
        .expect("create shm");

        let mut child = build_seccomp_cmd(
            &node,
            &[script.to_str().unwrap()],
            EngineKind::Node,
            7,
            NetPolicy::Strict,
            Some(&shm_path),
        )
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn node");

        let stdout = child.stdout.take().expect("stdout");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        reader.read_line(&mut line).expect("read READY");
        assert!(line.contains("READY"), "unexpected stdout: {line:?}");

        // SAFETY: child.id() is our live child pid.
        unsafe {
            libc::kill(child.id() as libc::pid_t, sig);
        }
        let status = child.wait().expect("wait node");
        assert_eq!(
            status.signal(),
            Some(sig),
            "expected node to die with signal {sig}, got {status:?}"
        );
    }
}

#[test]
fn t01_07_python_subprocess_succeeds_under_preload_and_seccomp() {
    let Some(py) = find_tool(&["python3", "/usr/bin/python3"]) else {
        return;
    };
    let det_lib = libtear_det_path().expect("libtear_det.so");
    let snippet = r#"import subprocess; p = subprocess.run(["/bin/echo", "SUB"], capture_output=True, text=True); assert p.returncode == 0 and p.stdout.strip() == "SUB", (p.returncode, p.stdout)"#;

    let out_preload = Command::new(&py)
        .args(["-c", snippet])
        .env("LD_PRELOAD", &det_lib)
        .output()
        .expect("run python preload");
    assert!(
        out_preload.status.success(),
        "python subprocess failed under LD_PRELOAD: {:?}\nstderr: {}",
        out_preload.status,
        String::from_utf8_lossy(&out_preload.stderr)
    );

    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("py.shm");
    let _shm = TearShm::create(
        &shm_path,
        11,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");
    let out_sc = build_seccomp_cmd(
        &py,
        &["-c", snippet],
        EngineKind::Generic,
        11,
        NetPolicy::Inherit,
        Some(&shm_path),
    )
    .output()
    .expect("run python seccomp");
    assert!(
        out_sc.status.success(),
        "python subprocess failed under seccomp: {:?}\nstderr: {}",
        out_sc.status,
        String::from_utf8_lossy(&out_sc.stderr)
    );
}

#[test]
fn t02_01_unix_symlink_chain_over_32_hops_blocked_in_strict_mode() {
    let Some(node) = find_tool(&["node", "/usr/bin/node"]) else {
        return;
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let data_dir = dir.path().join("data");
    let outside_dir = dir.path().join("outside");
    std::fs::create_dir_all(&data_dir).unwrap();
    std::fs::create_dir_all(&outside_dir).unwrap();

    let shm_path = dir.path().join("unix_hop.shm");
    let _shm = TearShm::create(
        &shm_path,
        19,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");

    let script = dir.path().join("hop.cjs");
    std::fs::write(
        &script,
        r#"
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");
const dataDir = process.env.TEAR_DATA_DIR;
const outsideSock = process.env.OUTSIDE_SOCK;
const srv = net.createServer((s) => s.end("ok"));
function testChain(prefix, hops, done) {
  for (let i = 1; i <= hops; i++) {
    const link = path.join(dataDir, prefix + i);
    const target = i === hops ? outsideSock : path.join(dataDir, prefix + (i + 1));
    fs.symlinkSync(target, link);
  }
  const c = net.createConnection(path.join(dataDir, prefix + "1"));
  c.on("connect", () => {
    console.log("ESCAPED:" + prefix);
    c.destroy();
    done(false);
  });
  c.on("error", (err) => {
    console.log("BLOCKED:" + prefix + ":" + err.code);
    done(err.code === "EACCES");
  });
}
srv.listen(outsideSock, () => {
  testChain("h35_", 35, (ok35) => {
    testChain("h41_", 41, (ok41) => {
      srv.close();
      process.exit(ok35 && ok41 ? 0 : 1);
    });
  });
});
"#,
    )
    .expect("write hop.cjs");

    let out = build_seccomp_cmd(
        &node,
        &[script.to_str().unwrap()],
        EngineKind::Node,
        19,
        NetPolicy::LoopbackOnly,
        Some(&shm_path),
    )
    .env("TEAR_DATA_DIR", &data_dir)
    .env("OUTSIDE_SOCK", outside_dir.join("evil.sock"))
    .output()
    .expect("run hop.cjs");

    assert!(
        out.status.success(),
        "35-hop AF_UNIX symlink chain was not blocked with EACCES: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn t02_02_out_of_range_net_strict_high_bit_fails_closed() {
    let Some(node) = find_tool(&["node", "/usr/bin/node"]) else {
        return;
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("netstrict.shm");
    let shm = TearShm::create(
        &shm_path,
        23,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");
    shm.set_net_strict(u32::MAX);

    let script = dir.path().join("ext.cjs");
    std::fs::write(
        &script,
        r#"
const net = require("node:net");
const s = net.createConnection({ host: "1.1.1.1", port: 80 });
s.on("connect", () => { console.log("CONNECTED"); s.destroy(); process.exit(1); });
s.on("error", (e) => { console.log("ERR:" + e.code); process.exit(e.code === "ENETUNREACH" ? 0 : 2); });
"#,
    )
    .expect("write ext.cjs");

    let out = build_seccomp_cmd(
        &node,
        &[script.to_str().unwrap()],
        EngineKind::Node,
        23,
        NetPolicy::Inherit,
        Some(&shm_path),
    )
    .output()
    .expect("run ext.cjs");

    assert!(
        out.status.success(),
        "net_strict=0xFFFFFFFF must block external connect with ENETUNREACH: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn t04_b5_utimes_explicit_mtime_survives_dirty_fd_close() {
    let Some(node) = find_tool(&["node", "/usr/bin/node"]) else {
        return;
    };
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("utimes.shm");
    let _shm = TearShm::create(
        &shm_path,
        29,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");

    let target = dir.path().join("f.txt");
    let script = dir.path().join("utimes.cjs");
    std::fs::write(
        &script,
        r#"
const fs = require("node:fs");
const p = process.env.TARGET_FILE;
const fd = fs.openSync(p, "w+");
fs.writeSync(fd, "hello");
const wantAtime = 981173106;
const wantMtime = 2004336550;
fs.utimesSync(p, wantAtime, wantMtime);
const before = fs.statSync(p).mtimeMs;
fs.closeSync(fd);
const after = fs.statSync(p).mtimeMs;
if (before !== wantMtime * 1000 || after !== wantMtime * 1000) {
  console.error({ before, after, want: wantMtime * 1000 });
  process.exit(1);
}
"#,
    )
    .expect("write utimes.cjs");

    let out = build_seccomp_cmd(
        &node,
        &[script.to_str().unwrap()],
        EngineKind::Node,
        29,
        NetPolicy::Inherit,
        Some(&shm_path),
    )
    .env("TARGET_FILE", &target)
    .output()
    .expect("run utimes.cjs");

    assert!(
        out.status.success(),
        "utimesSync mtime was clobbered by close(): stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn t11_sqlite_randomblob_does_not_shift_after_first_connection() {
    let Some(node) = find_tool(&["node", "/usr/bin/node"]) else {
        return;
    };
    let det_lib = libtear_det_path().expect("libtear_det.so");
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("sql_t11.shm");
    let _shm = TearShm::create(
        &shm_path,
        424242,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create shm");

    let script = dir.path().join("sql_order.cjs");
    std::fs::write(
        &script,
        r#"
const fs = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
const shmPath = process.env.TEAR_SHM_PATH;
const detLib = process.env.DET_LIB;
const dir = process.env.WORK_DIR;
function bumpTrial(tgen, seed) {
  const fd = fs.openSync(shmPath, "r+");
  const b = Buffer.alloc(16);
  b.writeBigUInt64LE(0n, 0);
  b.writeBigUInt64LE(seed, 8);
  fs.writeSync(fd, b, 0, 16, 32);
  const g = Buffer.alloc(4);
  g.writeUInt32LE(tgen, 0);
  fs.writeSync(fd, g, 0, 4, 1692);
  fs.closeSync(fd);
}
const vals = [];
for (let i = 0; i < 3; i++) {
  bumpTrial(i + 1, 424242n);
  const db = new DatabaseSync(dir + "/p" + i + ".db", { allowExtension: true });
  db.loadExtension(detLib, "sqlite3_tearsqlite_init");
  vals.push(db.prepare("SELECT hex(randomblob(8)) AS v").get().v);
  db.close();
}
console.log(JSON.stringify(vals));
if (vals[0] !== vals[1] || vals[1] !== vals[2]) process.exit(1);
"#,
    )
    .expect("write sql_order.cjs");

    let out = build_seccomp_cmd(
        &node,
        &[script.to_str().unwrap()],
        EngineKind::Node,
        424242,
        NetPolicy::Inherit,
        Some(&shm_path),
    )
    .env("DET_LIB", &det_lib)
    .env("WORK_DIR", dir.path())
    .output()
    .expect("run sql_order.cjs");

    assert!(
        out.status.success(),
        "SQLite randomblob(8) shifted across connections: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn t03_03_04_urandom_passthrough_and_randfd_efault() {
    let Some(cc) = find_tool(&["cc", "gcc", "clang"]) else {
        return;
    };
    let dir = tempfile::tempdir().expect("tempdir");

    let pt_shm = dir.path().join("pt.shm");
    let _shm1 = TearShm::create(
        &pt_shm,
        1,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Passthrough,
        TimerMode::Off,
    )
    .expect("create passthrough shm");

    let read_urandom = || {
        let out = build_seccomp_cmd(
            "/bin/sh",
            &["-c", "od -An -tx1 -N16 /dev/urandom"],
            EngineKind::Generic,
            1,
            NetPolicy::Inherit,
            Some(&pt_shm),
        )
        .output()
        .expect("read /dev/urandom");
        assert!(out.status.success());
        String::from_utf8_lossy(&out.stdout).trim().to_owned()
    };
    let r1 = read_urandom();
    let r2 = read_urandom();
    assert_ne!(
        r1, r2,
        "Passthrough /dev/urandom must return real entropy, got identical {r1:?}"
    );

    let src = dir.path().join("efault.c");
    let bin = dir.path().join("efault");
    std::fs::write(
        &src,
        r#"
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <unistd.h>
int main(void) {
    int fd = open("/dev/urandom", O_RDONLY);
    if (fd < 0) return 10;
    errno = 0;
    ssize_t r1 = read(fd, NULL, 4);
    int e1 = errno;
    errno = 0;
    ssize_t r2 = pread(fd, NULL, 4, 0);
    int e2 = errno;
    close(fd);
    if (r1 != -1 || e1 != EFAULT) { fprintf(stderr, "read: %zd %d\n", r1, e1); return 1; }
    if (r2 != -1 || e2 != EFAULT) { fprintf(stderr, "pread: %zd %d\n", r2, e2); return 2; }
    return 0;
}
"#,
    )
    .expect("write efault.c");
    let cc_st = Command::new(&cc)
        .args(["-O0", "-o"])
        .arg(&bin)
        .arg(&src)
        .status()
        .expect("compile efault.c");
    assert!(cc_st.success());

    let patch_shm = dir.path().join("patch.shm");
    let _shm2 = TearShm::create(
        &patch_shm,
        9,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::Off,
    )
    .expect("create patch shm");
    let out = build_seccomp_cmd(
        bin.to_str().unwrap(),
        &[],
        EngineKind::Generic,
        9,
        NetPolicy::Inherit,
        Some(&patch_shm),
    )
    .output()
    .expect("run efault");
    assert!(
        out.status.success(),
        "randfd NULL read/pread failed: stderr={}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn t01_05_system_and_popen_succeed_under_ld_preload() {
    let Some(cc) = find_tool(&["cc", "gcc", "clang"]) else {
        return;
    };
    let det_lib = libtear_det_path().expect("libtear_det.so");
    let dir = tempfile::tempdir().expect("tempdir");
    let src = dir.path().join("sys_popen.c");
    let bin = dir.path().join("sys_popen");
    std::fs::write(
        &src,
        r#"
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
int main(void) {
    int rc = system("echo ok >/dev/null");
    if (rc == -1 || !WIFEXITED(rc) || WEXITSTATUS(rc) != 0) {
        fprintf(stderr, "system failed: %d\n", rc);
        return 1;
    }
    FILE *fp = popen("echo ok", "r");
    if (!fp) {
        perror("popen");
        return 2;
    }
    char buf[32] = {0};
    if (!fgets(buf, sizeof(buf), fp)) {
        fprintf(stderr, "fgets failed\n");
        pclose(fp);
        return 3;
    }
    int prc = pclose(fp);
    if (prc == -1 || !WIFEXITED(prc) || WEXITSTATUS(prc) != 0 || strncmp(buf, "ok", 2) != 0) {
        fprintf(stderr, "popen failed: rc=%d buf=%s\n", prc, buf);
        return 4;
    }
    return 0;
}
"#,
    )
    .expect("write sys_popen.c");
    let cc_st = Command::new(&cc)
        .args(["-O0", "-o"])
        .arg(&bin)
        .arg(&src)
        .status()
        .expect("compile sys_popen.c");
    assert!(cc_st.success());

    let out = Command::new(&bin)
        .env("LD_PRELOAD", &det_lib)
        .output()
        .expect("run sys_popen under LD_PRELOAD");
    assert!(
        out.status.success(),
        "system()/popen() failed under LD_PRELOAD: {:?}
stderr: {}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
}

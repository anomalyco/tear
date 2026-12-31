//! Round-5 Cleanup Workstream F1 Ring-1 C regression tests:
//! - R5-01 (S1): Linux concurrent child vpid & mkdtemp determinism across fork/clone/posix_spawn + dead pid_map slot reuse
//! - R5-04 (S2): macOS TEAR_HOOKS_OFF=clock gates clock(), times(), getrusage(), task_info(), and proc_pid_rusage()
//! - R5-05 (S2): Windows build_env_with_shm() and tear_launch.c propagate TZ/LC_ALL/LANG/OPENSSL_*/SWIFT_* and strip TZDIR

const MAC_C: &str = include_str!("../c/macos/libtear_det_mac.c");
const WIN_C: &str = include_str!("../c/windows/tear_det.c");
const WIN_LAUNCH_C: &str = include_str!("../c/windows/tear_launch.c");

fn extract_fn_body<'a>(src: &'a str, signature_prefix: &str) -> &'a str {
    let start = src
        .find(signature_prefix)
        .unwrap_or_else(|| panic!("missing function prefix: {signature_prefix}"));
    let rest = &src[start..];
    let brace_open = rest
        .find('{')
        .unwrap_or_else(|| panic!("missing opening brace for {signature_prefix}"));
    let bytes = rest.as_bytes();
    let mut depth = 0usize;
    for (i, &b) in bytes.iter().enumerate().skip(brace_open) {
        if b == b'{' {
            depth += 1;
        } else if b == b'}' {
            depth -= 1;
            if depth == 0 {
                return &rest[..=i];
            }
        }
    }
    panic!("unbalanced braces for {signature_prefix}");
}

#[test]
fn r5_04_macos_off_clock_gates_clock_times_getrusage_task_info_and_proc_pid_rusage() {
    for fn_sig in [
        "static clock_t t_clock(",
        "static clock_t t_times(",
        "static int t_getrusage(",
        "static kern_return_t t_task_info(",
    ] {
        let body = extract_fn_body(MAC_C, fn_sig);
        assert!(
            body.contains("!READY() || g_off_clock"),
            "macOS {fn_sig} must gate on (!READY() || g_off_clock)"
        );
    }
    let ppr = extract_fn_body(MAC_C, "static int t_proc_pid_rusage(");
    assert!(
        ppr.contains("if (!READY())")
            && ppr.contains("if (g_off_clock) return proc_pid_rusage(pid, flavor, buffer);"),
        "macOS t_proc_pid_rusage must pass through when g_off_clock is set (after translating vpid)"
    );
}

#[test]
fn r5_05_windows_custom_env_and_launcher_propagate_determinism_baseline() {
    let build_env = extract_fn_body(WIN_C, "static LPVOID build_env_with_shm(");
    for needle in [
        r#"L"TZ=UTC""#,
        r#"L"LC_ALL=C""#,
        r#"L"LANG=C""#,
        r#"L"OPENSSL_ia32cap=0:0""#,
        r#"L"OPENSSL_armcap=0""#,
        r#"L"SWIFT_DETERMINISTIC_HASHING=1""#,
        r#""TZ=UTC""#,
        r#""LC_ALL=C""#,
        r#""LANG=C""#,
        r#""OPENSSL_ia32cap=0:0""#,
        r#""OPENSSL_armcap=0""#,
        r#""SWIFT_DETERMINISTIC_HASHING=1""#,
        r#"_wcsnicmp(p, L"TZDIR=", 6)"#,
        r#"_strnicmp(p, "TZDIR=", 6)"#,
    ] {
        assert!(
            build_env.contains(needle),
            "Windows build_env_with_shm missing {needle}"
        );
    }

    for needle in [
        r#"SetEnvironmentVariableW(L"TZ", L"UTC")"#,
        r#"SetEnvironmentVariableW(L"TZDIR", NULL)"#,
        r#"SetEnvironmentVariableW(L"LC_ALL", L"C")"#,
        r#"SetEnvironmentVariableW(L"LANG", L"C")"#,
        r#"SetEnvironmentVariableW(L"OPENSSL_ia32cap", L"0:0")"#,
        r#"SetEnvironmentVariableW(L"OPENSSL_armcap", L"0")"#,
        r#"SetEnvironmentVariableW(L"SWIFT_DETERMINISTIC_HASHING", L"1")"#,
    ] {
        assert!(
            WIN_LAUNCH_C.contains(needle),
            "Windows tear_launch.c missing {needle}"
        );
    }
}

#[test]
fn macos_vtid_cache_is_trial_gen_stamped() {
    // Source-level pin only: the macOS shim cannot execute on the Linux
    // hosts running this suite. The behaviour it pins is the duplicate-id
    // guard for a warm reset, where sync_trial resets vtid_alloc to TEAR_VTID_BASE and
    // bumps trial_gen in the same step.
    assert!(
        MAC_C.contains("struct { pthread_t pt; uint64_t vtid; uint32_t gen; } g_vtids[MAX_VTIDS];"),
        "macOS g_vtids entries must carry the trial_gen they were allocated in"
    );
    let body = extract_fn_body(MAC_C, "static int t_pthread_threadid_np(");
    for needle in [
        "pthread_mutex_lock(&g_vtid_mu)",
        "__atomic_load_n(&g_shm->trial_gen, __ATOMIC_ACQUIRE)",
        "g_vtids[match].gen == cur_gen",
        "__atomic_fetch_add(&g_shm->vtid_alloc, 1, __ATOMIC_RELAXED)",
        "g_vtids[slot].gen = cur_gen",
    ] {
        assert!(
            body.contains(needle),
            "macOS t_pthread_threadid_np must coordinate g_vtids with trial_gen under its mutex: missing {needle}"
        );
    }
    let lock_at = body.find("pthread_mutex_lock(&g_vtid_mu)").expect("lock");
    let gen_at = body.find("trial_gen").expect("trial_gen load");
    assert!(lock_at < gen_at, "trial_gen must be read under g_vtid_mu");
}

#[cfg(target_os = "linux")]
mod linux_r5_01 {
    use std::process::Command;
    use tear_det::{
        DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS,
    };

    fn compile_c(dir: &std::path::Path, name: &str, src: &str) -> std::path::PathBuf {
        let c_path = dir.join(format!("{name}.c"));
        let bin_path = dir.join(name);
        std::fs::write(&c_path, src).expect("write c source");
        let st = Command::new("cc")
            .arg("-O1")
            .arg("-o")
            .arg(&bin_path)
            .arg(&c_path)
            .status()
            .expect("invoke cc");
        assert!(st.success(), "cc failed for {name}");
        bin_path
    }

    #[test]
    fn r5_01_concurrent_node_spawn_vpid_and_mkdtemp_deterministic_15x() {
        let dir = tempfile::tempdir().expect("tempdir");
        let prefix = dir.path().join("t-");
        let script = format!(
            r#"
const {{ spawn }} = require("node:child_process");
const prefix = {prefix:?};
const childCode = "const fs=require('fs'); const d=fs.mkdtempSync(" + JSON.stringify(prefix) + "); fs.rmdirSync(d); console.log(process.pid + ':' + d);";
const ps = Array.from({{ length: 4 }}, (_, i) => new Promise((resolve, reject) => {{
  const c = spawn(process.execPath, ["-e", childCode]);
  let out = "", err = "";
  c.stdout.on("data", (d) => out += d);
  c.stderr.on("data", (d) => err += d);
  c.on("close", (code) => code === 0 ? resolve([i, out.trim()]) : reject(new Error("exit " + code + ": " + err)));
}}));
Promise.all(ps).then((res) => console.log(JSON.stringify(res)));
"#
        );
        let mut first: Option<String> = None;
        for run in 0..15 {
            let shm =
                TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                    .expect("shm");
            let mut cfg = DetConfig::for_engine(EngineKind::Node, 1);
            cfg.enable_namespaces = false;
            let det = DetEnv::build(&cfg, Some(shm.path()));
            let out = det
                .build_command("node", &["-e".into(), script.clone()])
                .output()
                .expect("run node");
            assert!(
                out.status.success(),
                "run {run} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            let s = String::from_utf8(out.stdout).unwrap().trim().to_owned();
            assert!(
                s.contains("4243:")
                    && s.contains("4244:")
                    && s.contains("4245:")
                    && s.contains("4246:"),
                "expected sequential vpids 4243..4246, got: {s}"
            );
            if let Some(ref f) = first {
                assert_eq!(
                    f, &s,
                    "R5-01 Node concurrent spawn diverged on cold run {run}"
                );
            } else {
                first = Some(s);
            }
        }
    }

    #[test]
    fn r5_01_concurrent_bun_spawn_vpid_deterministic_10x() {
        let script = r#"
const ps = Array.from({ length: 4 }, (_, i) => {
  const p = Bun.spawn(["/bin/sh", "-c", "echo $$"], { stdout: "pipe" });
  return new Response(p.stdout).text().then((t) => [i, t.trim()]);
});
console.log(JSON.stringify(await Promise.all(ps)));
"#;
        let mut first: Option<String> = None;
        for run in 0..10 {
            let shm =
                TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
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
                "run {run} failed: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            let s = String::from_utf8(out.stdout).unwrap().trim().to_owned();
            assert_eq!(
                s, r#"[[0,"4243"],[1,"4244"],[2,"4245"],[3,"4246"]]"#,
                "R5-01 Bun concurrent spawn wrong vpid assignment on run {run}"
            );
            if let Some(ref f) = first {
                assert_eq!(f, &s);
            } else {
                first = Some(s);
            }
        }
    }

    #[test]
    fn r5_01_c_fork_posix_spawn_and_dead_slot_reuse() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = compile_c(
            dir.path(),
            "r5_01_fork_spawn",
            r#"
#define _GNU_SOURCE
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

static int read_fd_int(int fd) {
    char buf[64];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    if (n <= 0) return -1;
    buf[n] = '\0';
    return atoi(buf);
}

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--child") == 0) {
        printf("%d\n", (int)getpid());
        return 0;
    }

    // 1. 4 concurrent fork() children: verify pre-exec AND post-exec getpid() match 4243..4246
    int fds[4];
    pid_t pids[4];
    for (int i = 0; i < 4; i++) {
        int p[2];
        if (pipe(p) != 0) return 10;
        pid_t c = fork();
        if (c < 0) return 11;
        if (c == 0) {
            close(p[0]);
            pid_t pre = getpid();
            dprintf(p[1], "%d ", (int)pre);
            dup2(p[1], STDOUT_FILENO);
            close(p[1]);
            char *cargv[] = { argv[0], "--child", NULL };
            execv(argv[0], cargv);
            _exit(127);
        }
        close(p[1]);
        fds[i] = p[0];
        pids[i] = c;
    }
    for (int i = 0; i < 4; i++) {
        int st = 0;
        waitpid(pids[i], &st, 0);
        char buf[64] = {0};
        ssize_t n = read(fds[i], buf, sizeof(buf) - 1);
        close(fds[i]);
        if (n <= 0) return 12;
        int pre = 0, post = 0;
        if (sscanf(buf, "%d %d", &pre, &post) != 2) return 13;
        int expected = 4243 + i;
        if (pre != expected || post != expected) {
            fprintf(stderr, "fork child %d: pre=%d post=%d expected=%d\n", i, pre, post, expected);
            return 14;
        }
    }

    // 2. 4 concurrent posix_spawn() children: verify post-exec getpid() matches 4247..4250
    for (int i = 0; i < 4; i++) {
        int p[2];
        if (pipe(p) != 0) return 20;
        posix_spawn_file_actions_t fa;
        posix_spawn_file_actions_init(&fa);
        posix_spawn_file_actions_addclose(&fa, p[0]);
        posix_spawn_file_actions_adddup2(&fa, p[1], STDOUT_FILENO);
        posix_spawn_file_actions_addclose(&fa, p[1]);
        char *cargv[] = { argv[0], "--child", NULL };
        pid_t c = 0;
        int rc = posix_spawn(&c, argv[0], &fa, NULL, cargv, environ);
        posix_spawn_file_actions_destroy(&fa);
        close(p[1]);
        if (rc != 0) return 21;
        fds[i] = p[0];
        pids[i] = c;
    }
    for (int i = 0; i < 4; i++) {
        int st = 0;
        waitpid(pids[i], &st, 0);
        int got = read_fd_int(fds[i]);
        close(fds[i]);
        int expected = 4247 + i;
        if (got != expected) {
            fprintf(stderr, "posix_spawn child %d: got=%d expected=%d\n", i, got, expected);
            return 22;
        }
    }

    // 3. Spawn 36 more sequential children (> TEAR_SHM_PID_MAP_LEN=32) to verify dead slot reuse
    for (int i = 0; i < 36; i++) {
        int p[2];
        if (pipe(p) != 0) return 30;
        pid_t c = fork();
        if (c < 0) return 31;
        if (c == 0) {
            close(p[0]);
            dup2(p[1], STDOUT_FILENO);
            close(p[1]);
            char *cargv[] = { argv[0], "--child", NULL };
            execv(argv[0], cargv);
            _exit(127);
        }
        close(p[1]);
        int st = 0;
        waitpid(c, &st, 0);
        int got = read_fd_int(p[0]);
        close(p[0]);
        int expected = 4251 + i;
        if (got != expected) {
            fprintf(stderr, "slot-reuse child %d: got=%d expected=%d\n", i, got, expected);
            return 32;
        }
    }

    printf("OK\n");
    return 0;
}
"#,
        );
        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.enable_namespaces = false;
        let det = DetEnv::build(&cfg, Some(shm.path()));
        let out = det
            .build_command(&bin, &[])
            .output()
            .expect("run r5_01_fork_spawn");
        assert!(
            out.status.success(),
            "R5-01 C fork/posix_spawn/slot-reuse failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "OK");
    }

    #[test]
    fn r5_01_warm_trial_posix_spawn_child_keeps_assigned_vpid() {
        use std::io::{BufRead, BufReader, Write};
        use std::process::Stdio;

        let dir = tempfile::tempdir().expect("tempdir");
        let bin = compile_c(
            dir.path(),
            "r5_01_warm_spawn",
            r#"
#define _GNU_SOURCE
#include <spawn.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

int main(int argc, char **argv) {
    if (argc == 2 && strcmp(argv[1], "--child") == 0) {
        printf("%d %d\n", (int)getpid(), (int)getppid());
        fflush(stdout);
        return 0;
    }
    for (int trial = 0; trial < 3; trial++) {
        pid_t c = 0;
        char *cargv[] = { argv[0], "--child", NULL };
        int rc = posix_spawn(&c, argv[0], NULL, NULL, cargv, environ);
        if (rc != 0) return 21;
        int st = 0;
        if (waitpid(c, &st, 0) < 0) return 22;
        if (!WIFEXITED(st) || WEXITSTATUS(st) != 0) return 23;
        printf("TRIAL_END\n");
        fflush(stdout);
        if (trial < 2) {
            if (getchar() == EOF) return 24;
        }
    }
    return 0;
}
"#,
        );
        let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
        cfg.enable_namespaces = false;
        let det = DetEnv::build(&cfg, Some(shm.path()));
        let mut child = det
            .build_command(&bin, &[])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn warm root");
        let stdout = child.stdout.take().expect("child stdout");
        let mut reader = BufReader::new(stdout);
        let mut results: Vec<String> = Vec::new();
        for trial in 0..3 {
            let mut line = String::new();
            let n = reader.read_line(&mut line).expect("read child vpid line");
            if n == 0 {
                break;
            }
            results.push(line.trim().to_owned());
            let mut end = String::new();
            let n = reader.read_line(&mut end).expect("read trial end line");
            if n == 0 {
                break;
            }
            if trial < 2 {
                shm.sync_trial(99, TEAR_DEFAULT_EPOCH_NS);
                let stdin = child.stdin.as_mut().expect("child stdin");
                stdin.write_all(b"x").expect("release warm root");
                stdin.flush().expect("flush warm root release");
            }
        }
        let _ = child.kill();
        let _ = child.wait();
        assert_eq!(
            results,
            vec![
                "4243 4242".to_owned(),
                "4243 4242".to_owned(),
                "4243 4242".to_owned()
            ],
            "warm trial child vpid/ppid must match fresh trial and never claim the root vpid"
        );
    }

    #[test]
    fn r5_01_concurrent_vfork_and_clone_vfork_deterministic_12x() {
        let dir = tempfile::tempdir().expect("tempdir");
        let bin = compile_c(
            dir.path(),
            "r5_01_vfork_clone",
            r#"
#define _GNU_SOURCE
#include <errno.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/wait.h>
#include <unistd.h>

extern char **environ;

struct clone_arg {
    int pipe_r;
    int pipe_w;
    const char *exec_path;
    char *const *exec_argv;
};

static int clone_child_fn(void *p) {
    struct clone_arg *a = (struct clone_arg *)p;
    close(a->pipe_r);
    dup2(a->pipe_w, STDOUT_FILENO);
    close(a->pipe_w);
    execve(a->exec_path, a->exec_argv, environ);
    _exit(127);
}

static int read_fd_int(int fd) {
    char buf[64];
    ssize_t n = read(fd, buf, sizeof(buf) - 1);
    if (n <= 0) return -1;
    buf[n] = '\0';
    return atoi(buf);
}

int main(int argc, char **argv) {
    if (argc < 3) return 2;
    const char *mode = argv[1];
    const char *node_path = argv[2];
    char *node_argv[] = { (char *)node_path, "-e", "console.log(process.pid)", NULL };

    int fds[4];
    pid_t pids[4];
    if (strcmp(mode, "vfork") == 0) {
        for (int i = 0; i < 4; i++) {
            int p[2];
            if (pipe(p) != 0) return 10;
            pid_t c = vfork();
            if (c < 0) return 11;
            if (c == 0) {
                close(p[0]);
                dup2(p[1], STDOUT_FILENO);
                close(p[1]);
                execve(node_path, node_argv, environ);
                _exit(127);
            }
            close(p[1]);
            fds[i] = p[0];
            pids[i] = c;
        }
    } else if (strcmp(mode, "vfork-execvp") == 0) {
        // Prepend a non-existent directory to PATH so execvp retries execve across ENOENT before succeeding
        const char *old_path = getenv("PATH");
        char new_path[4096];
        snprintf(new_path, sizeof(new_path), "/nonexistent_tear_r5_dir_1:/nonexistent_tear_r5_dir_2:%s", old_path ? old_path : "/usr/bin:/bin");
        setenv("PATH", new_path, 1);
        char *vp_argv[] = { "node", "-e", "console.log(process.pid)", NULL };
        for (int i = 0; i < 4; i++) {
            int p[2];
            if (pipe(p) != 0) return 20;
            pid_t c = vfork();
            if (c < 0) return 21;
            if (c == 0) {
                close(p[0]);
                dup2(p[1], STDOUT_FILENO);
                close(p[1]);
                execvp("node", vp_argv);
                _exit(127);
            }
            close(p[1]);
            fds[i] = p[0];
            pids[i] = c;
        }
    } else if (strcmp(mode, "clone-vfork") == 0) {
        static char stacks[4][65536] __attribute__((aligned(16)));
        struct clone_arg args[4];
        for (int i = 0; i < 4; i++) {
            int p[2];
            if (pipe(p) != 0) return 30;
            args[i].pipe_r = p[0];
            args[i].pipe_w = p[1];
            args[i].exec_path = node_path;
            args[i].exec_argv = node_argv;
            pid_t c = clone(clone_child_fn, stacks[i] + sizeof(stacks[i]), CLONE_VM | CLONE_VFORK | SIGCHLD, &args[i]);
            if (c < 0) return 31;
            close(p[1]);
            fds[i] = p[0];
            pids[i] = c;
        }
    } else {
        return 3;
    }

    int got[4];
    for (int i = 0; i < 4; i++) {
        int st = 0;
        waitpid(pids[i], &st, 0);
        got[i] = read_fd_int(fds[i]);
        close(fds[i]);
    }
    printf("%d,%d,%d,%d\n", got[0], got[1], got[2], got[3]);
    return 0;
}
"#,
        );

        let node_which = Command::new("which")
            .arg("node")
            .output()
            .expect("which node");
        assert!(node_which.status.success(), "node must be on PATH");
        let node_path = String::from_utf8(node_which.stdout)
            .unwrap()
            .trim()
            .to_owned();

        for mode in ["vfork", "vfork-execvp", "clone-vfork"] {
            for run in 0..12 {
                let shm =
                    TearShm::create_temp(1, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
                        .expect("shm");
                let mut cfg = DetConfig::for_engine(EngineKind::Generic, 1);
                cfg.enable_namespaces = false;
                let det = DetEnv::build(&cfg, Some(shm.path()));
                let out = det
                    .build_command(&bin, &[mode.into(), node_path.clone()])
                    .output()
                    .expect("run r5_01_vfork_clone");
                assert!(
                    out.status.success(),
                    "mode={mode} run={run} failed: stdout={} stderr={}",
                    String::from_utf8_lossy(&out.stdout),
                    String::from_utf8_lossy(&out.stderr)
                );
                let s = String::from_utf8(out.stdout).unwrap().trim().to_owned();
                assert_eq!(
                    s, "4243,4244,4245,4246",
                    "R5-01 mode={mode} cold run {run} had non-deterministic vpid order"
                );
            }
        }
    }
}

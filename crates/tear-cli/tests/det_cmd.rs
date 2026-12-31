//! Integration tests for `tear det env` and `tear det exec`.

use serde_json::Value;
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::process::Command;
#[cfg(unix)]
use std::process::Stdio;
#[cfg(unix)]
use std::time::{Duration, Instant};

fn tear_bin() -> &'static str {
    env!("CARGO_BIN_EXE_tear")
}

#[cfg(target_os = "linux")]
fn node_bin() -> Option<String> {
    let out = Command::new("which").arg("node").output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

#[test]
fn tear_det_env_json_node_and_net_policies() {
    let out = Command::new(tear_bin())
        .args([
            "det", "env", "--engine", "node", "--seed", "7", "--net", "loopback", "--json",
        ])
        .output()
        .expect("run tear det env");
    assert!(
        out.status.success(),
        "tear det env failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let v: Value = serde_json::from_slice(&out.stdout).expect("parse json");
    assert_eq!(v["platform"], std::env::consts::OS);
    assert!(v["tearBin"].as_str().is_some_and(|s| !s.is_empty()));
    assert!(v["detLib"].as_str().is_some_and(|s| !s.is_empty()));
    #[cfg(target_os = "linux")]
    assert!(v["auditLib"].as_str().is_some_and(|s| !s.is_empty()));

    let env = v["env"].as_object().expect("env object");
    assert_eq!(env.get("TZ").and_then(Value::as_str), Some("UTC"));
    assert_eq!(env.get("LC_ALL").and_then(Value::as_str), Some("C"));
    assert_eq!(env.get("LANG").and_then(Value::as_str), Some("C"));
    assert_eq!(
        env.get("UV_THREADPOOL_SIZE").and_then(Value::as_str),
        Some("1")
    );
    assert_eq!(
        env.get("TEAR_NET_STRICT").and_then(Value::as_str),
        Some("1")
    );
    #[cfg(any(target_os = "linux", target_os = "macos"))]
    assert_eq!(
        env.get("TEAR_OSSL_MODE").and_then(Value::as_str),
        Some("both")
    );

    let prepend: Vec<&str> = v["prependArgs"]
        .as_array()
        .expect("prependArgs")
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(prepend.contains(&"--predictable"));
    assert!(prepend.contains(&"--predictable-gc-schedule"));
    assert!(prepend.contains(&"--random-seed=7"));
    assert!(prepend.contains(&"--hash-seed=7"));

    // --net strict -> TEAR_NET_STRICT=2
    let out_strict = Command::new(tear_bin())
        .args(["det", "env", "--net", "strict", "--json"])
        .output()
        .expect("run tear det env --net strict");
    assert!(out_strict.status.success());
    let vs: Value = serde_json::from_slice(&out_strict.stdout).expect("parse json");
    assert_eq!(vs["env"]["TEAR_NET_STRICT"], "2");

    // --net inherit -> TEAR_NET_STRICT absent
    let out_inherit = Command::new(tear_bin())
        .args(["det", "env", "--net", "inherit", "--json"])
        .output()
        .expect("run tear det env --net inherit");
    assert!(out_inherit.status.success());
    let vi: Value = serde_json::from_slice(&out_inherit.stdout).expect("parse json");
    assert!(vi["env"].get("TEAR_NET_STRICT").is_none());

    // --timer-mode auto -> TEAR_TIMER_MODE=auto
    let out_tm = Command::new(tear_bin())
        .args(["det", "env", "--timer-mode", "auto", "--json"])
        .output()
        .expect("run tear det env --timer-mode auto");
    assert!(out_tm.status.success());
    let vt: Value = serde_json::from_slice(&out_tm.stdout).expect("parse json");
    assert_eq!(vt["env"]["TEAR_TIMER_MODE"], "auto");
}

#[cfg(target_os = "linux")]
#[test]
fn tear_det_exec_preserves_node_fork_ipc_blocks_external_and_survives_child_exec() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("det.shm");
    let data_dir = dir.path().join("data");
    std::fs::create_dir_all(&data_dir).expect("mkdir data");

    let worker_js = dir.path().join("worker.js");
    std::fs::write(
        &worker_js,
        r#"
const cp = require("child_process");
const net = require("net");

process.on("message", (msg) => {
  if (msg && msg.type === "ping") {
    // 1. Spawn a nested child process (must NOT die with SIGSYS!)
    const childNow = cp
      .execFileSync(process.execPath, ["-e", "process.stdout.write(String(Date.now()))"], {
        encoding: "utf8",
      })
      .trim();

    // 2. Attempt external TCP connection to 1.1.1.1:80 (must be blocked!)
    const sock = net.connect({ host: "1.1.1.1", port: 80 });
    let settled = false;
    const finish = (extBlocked, extErr) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      process.send({
        type: "pong",
        echo: msg.payload,
        now: Date.now(),
        pid: process.pid,
        childNow: Number(childNow),
        extBlocked,
        extErr,
      });
      process.exit(0);
    };
    sock.setTimeout(1500, () => finish(true, "TIMEOUT"));
    sock.on("connect", () => finish(false, "CONNECTED"));
    sock.on("error", (err) => finish(true, err.code || err.message));
  }
});
"#,
    )
    .expect("write worker.js");

    let parent_js = dir.path().join("parent.js");
    std::fs::write(
        &parent_js,
        r#"
const cp = require("child_process");
const [tearBin, shmPath, dataDir, workerJs] = process.argv.slice(2);

const child = cp.fork(workerJs, [], {
  execPath: tearBin,
  execArgv: [
    "det",
    "exec",
    "--shm",
    shmPath,
    "--data-dir",
    dataDir,
    "--net",
    "loopback",
    "--engine",
    "node",
    "--seed",
    "7",
    "--vpid",
    "12345",
    "--",
    process.execPath,
  ],
  stdio: ["inherit", "inherit", "inherit", "ipc"],
});

child.on("message", (msg) => {
  console.log(JSON.stringify(msg));
});

child.on("exit", (code, sig) => {
  if (code !== 0 || sig) {
    console.error("worker failed:", { code, sig });
    process.exit(1);
  }
});

child.send({ type: "ping", payload: "hello-ipc" });
"#,
    )
    .expect("write parent.js");

    let out = Command::new(&node)
        .arg(&parent_js)
        .arg(tear_bin())
        .arg(&shm_path)
        .arg(&data_dir)
        .arg(&worker_js)
        .output()
        .expect("run parent.js");

    assert!(
        out.status.success(),
        "parent.js failed (status={:?})
stdout: {}
stderr: {}",
        out.status,
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );

    let reply: Value = serde_json::from_slice(&out.stdout).expect("parse worker reply json");
    assert_eq!(reply["type"], "pong");
    assert_eq!(reply["echo"], "hello-ipc");
    assert_eq!(reply["pid"], 12345);
    assert_eq!(
        reply["now"], 1_767_225_600_000i64,
        "worker Date.now() must match TEAR_DEFAULT_EPOCH_NS"
    );
    assert_eq!(
        reply["childNow"], 1_767_225_600_000i64,
        "nested child execFileSync must inherit virtual clock without SIGSYS"
    );
    assert_eq!(
        reply["extBlocked"], true,
        "external IP 1.1.1.1:80 must be blocked"
    );
    let ext_err = reply["extErr"].as_str().unwrap_or("");
    assert_ne!(
        ext_err, "TIMEOUT",
        "external IP must fail fast at connect(), not time out"
    );
    assert!(
        matches!(ext_err, "ENETUNREACH" | "EACCES" | "EPERM"),
        "expected ENETUNREACH/EACCES/EPERM, got {ext_err:?}"
    );
}

#[test]
fn tear_det_exec_validates_vpid_and_initializes_placeholder_shm_and_tmp() {
    // --vpid without --shm must error
    let out = Command::new(tear_bin())
        .args(["det", "exec", "--vpid", "4242", "--", "true"])
        .output()
        .expect("run tear det exec");
    assert!(!out.status.success());
    assert!(
        String::from_utf8_lossy(&out.stderr).contains("--vpid requires --shm"),
        "stderr: {}",
        String::from_utf8_lossy(&out.stderr)
    );

    // --vpid < 2 must error
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("placeholder.shm");
    let out_low = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            shm_path.to_str().unwrap(),
            "--vpid",
            "1",
            "--",
            "true",
        ])
        .output()
        .expect("run tear det exec --vpid 1");
    assert!(!out_low.status.success());

    // Zeroed 4 KiB placeholder SHM file must be initialized (not rejected) and --tmp sets TMPDIR/TEMP/TMP
    std::fs::write(&shm_path, vec![0u8; 4096]).expect("write zeroed placeholder shm");
    let tmp_dir = dir.path().join("custom-tmp");
    std::fs::create_dir_all(&tmp_dir).expect("mkdir custom-tmp");
    #[cfg(unix)]
    {
        let out_ok = Command::new(tear_bin())
            .args([
                "det",
                "exec",
                "--shm",
                shm_path.to_str().unwrap(),
                "--tmp",
                tmp_dir.to_str().unwrap(),
                "--vpid",
                "5555",
                "--no-namespaces",
                "--",
                "/bin/sh",
                "-c",
                r#"printf '%s|%s|%s' "$TMPDIR" "$TEMP" "$TMP""#,
            ])
            .output()
            .expect("run tear det exec with placeholder shm");
        assert!(
            out_ok.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&out_ok.stderr)
        );
        let expected = format!("{0}|{0}|{0}", tmp_dir.to_str().unwrap());
        assert_eq!(String::from_utf8_lossy(&out_ok.stdout), expected);
    }
}

#[test]
fn tear_det_exec_scrubs_inherited_seed_and_syncs_explicit_seed_with_shm() {
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("seed_hygiene.shm");
    #[cfg(windows)]
    let ok_cmd: &[&str] = &["cmd", "/C", "exit", "0"];
    #[cfg(not(windows))]
    let ok_cmd: &[&str] = &["true"];

    // 1. Create SHM with seed 42
    let st1 = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            shm_path.to_str().unwrap(),
            "--seed",
            "42",
            "--no-namespaces",
            "--",
        ])
        .args(ok_cmd)
        .status()
        .expect("create shm");
    assert!(st1.success());
    assert_eq!(tear_det::TearShm::open(&shm_path).unwrap().seed(), 42);

    // 2. T01-02: Inherited TEAR_SEED=777 must NOT overwrite pre-initialized SHM seed 42
    let st2 = Command::new(tear_bin())
        .env("TEAR_SEED", "777")
        .args([
            "det",
            "exec",
            "--shm",
            shm_path.to_str().unwrap(),
            "--no-namespaces",
            "--",
        ])
        .args(ok_cmd)
        .status()
        .expect("run with inherited TEAR_SEED");
    assert!(st2.success());
    assert_eq!(
        tear_det::TearShm::open(&shm_path).unwrap().seed(),
        42,
        "inherited TEAR_SEED must not overwrite existing SHM seed"
    );

    // 3. T01-03: Explicit --seed 999 alongside existing --shm updates SHM seed to 999
    let st3 = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            shm_path.to_str().unwrap(),
            "--seed",
            "999",
            "--no-namespaces",
            "--",
        ])
        .args(ok_cmd)
        .status()
        .expect("run with explicit --seed 999");
    assert!(st3.success());
    assert_eq!(
        tear_det::TearShm::open(&shm_path).unwrap().seed(),
        999,
        "explicit --seed must update existing SHM seed"
    );
}

#[cfg(unix)]
fn spawn_held_det_exec(shm_arg: &str, seed: &str, ready_arg: &str) -> std::process::Child {
    Command::new(tear_bin())
        .stdin(Stdio::piped())
        .args([
            "det",
            "exec",
            "--shm",
            shm_arg,
            "--seed",
            seed,
            "--no-namespaces",
            "--",
            "/bin/sh",
            "-c",
            r#"printf ready > "$1"; read _ || true"#,
            "sh",
            ready_arg,
        ])
        .spawn()
        .expect("spawn held det exec")
}

#[cfg(unix)]
fn wait_for_child_ready(child: &mut std::process::Child, ready_path: &std::path::Path) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !ready_path.exists() {
        if let Some(status) = child.try_wait().expect("try_wait det exec") {
            panic!("det exec exited early with {status}");
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for child to start"
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

#[cfg(unix)]
fn release_held_det_exec(mut child: std::process::Child) {
    drop(child.stdin.take());
    let status = child.wait().expect("wait det exec");
    assert!(status.success(), "det exec failed: {status}");
}

#[cfg(unix)]
#[test]
fn det_exec_rejects_concurrent_shm_use_and_releases_lock_after_child_exits() {
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("exclusive.shm");
    let ready_path = dir.path().join("ready");
    let shm_arg = shm_path.to_str().expect("utf8 shm path");
    let ready_arg = ready_path.to_str().expect("utf8 ready path");

    let mut first = spawn_held_det_exec(shm_arg, "111", ready_arg);
    wait_for_child_ready(&mut first, &ready_path);

    assert_eq!(
        tear_det::TearShm::open(&shm_path).expect("open shm").seed(),
        111
    );

    let second = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            shm_arg,
            "--seed",
            "222",
            "--no-namespaces",
            "--",
            "/bin/echo",
            "BEE",
        ])
        .output()
        .expect("run second det exec while first is alive");
    let seed_after_second = tear_det::TearShm::open(&shm_path).expect("open shm").seed();
    assert_eq!(
        second.status.code(),
        Some(3),
        "second det exec must fail fast with exit 3 while the first child is alive; stdout={:?} stderr={:?} seed_after_second={seed_after_second}",
        String::from_utf8_lossy(&second.stdout),
        String::from_utf8_lossy(&second.stderr)
    );
    let second_err = String::from_utf8_lossy(&second.stderr);
    assert!(second_err.contains("in use"), "stderr: {second_err}");
    assert!(second_err.contains("lock"), "stderr: {second_err}");
    assert!(
        second_err.contains(shm_arg),
        "stderr must name the shm path: {second_err}"
    );
    assert_eq!(
        seed_after_second, 111,
        "blocked second launcher must not rewrite the live SHM seed"
    );

    let missing_while_locked = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            shm_arg,
            "--no-namespaces",
            "--",
            "/nope/prog-xyz",
        ])
        .output()
        .expect("run missing program while shm lock is held");
    assert_eq!(
        missing_while_locked.status.code(),
        Some(3),
        "stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&missing_while_locked.stdout),
        String::from_utf8_lossy(&missing_while_locked.stderr)
    );
    let missing_err = String::from_utf8_lossy(&missing_while_locked.stderr);
    assert!(
        missing_err.contains("failed to exec"),
        "program validation must run before the lock check; stderr: {missing_err}"
    );
    assert!(
        !missing_err.contains("already in use"),
        "missing program must report the exec error, not the held lock; stderr: {missing_err}"
    );

    release_held_det_exec(first);

    let after = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            shm_arg,
            "--seed",
            "222",
            "--no-namespaces",
            "--",
            "/bin/echo",
            "AFTER",
        ])
        .output()
        .expect("run det exec after first child exits");
    assert!(
        after.status.success(),
        "sequential det exec after first exit failed: stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&after.stdout),
        String::from_utf8_lossy(&after.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&after.stdout), "AFTER\n");
    assert_eq!(
        tear_det::TearShm::open(&shm_path).expect("open shm").seed(),
        222
    );
}

#[cfg(unix)]
#[test]
fn det_exec_shm_symlink_alias_shares_lock_with_target() {
    use std::os::unix::fs::symlink;

    let dir = tempfile::tempdir().expect("tempdir");
    let real_path = dir.path().join("real.shm");
    let alias_path = dir.path().join("alias.shm");
    let ready_path = dir.path().join("alias-ready");
    let real_arg = real_path.to_str().expect("utf8 real shm path");
    let alias_arg = alias_path.to_str().expect("utf8 alias shm path");
    let ready_arg = ready_path.to_str().expect("utf8 ready path");

    let mut first = spawn_held_det_exec(real_arg, "111", ready_arg);
    wait_for_child_ready(&mut first, &ready_path);
    symlink(&real_path, &alias_path).expect("symlink alias to real shm");

    let second = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            alias_arg,
            "--seed",
            "222",
            "--no-namespaces",
            "--",
            "/bin/echo",
            "BEE",
        ])
        .output()
        .expect("run det exec through shm symlink alias while real path is locked");
    assert_eq!(
        second.status.code(),
        Some(3),
        "alias det exec must fail fast with exit 3 while real path is locked; stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&second.stdout),
        String::from_utf8_lossy(&second.stderr)
    );
    let second_err = String::from_utf8_lossy(&second.stderr);
    assert!(second_err.contains("in use"), "stderr: {second_err}");
    assert!(second_err.contains("lock"), "stderr: {second_err}");
    assert!(
        second_err.contains(alias_arg),
        "stderr must name the alias shm path: {second_err}"
    );
    assert_eq!(
        tear_det::TearShm::open(&real_path)
            .expect("open real shm")
            .seed(),
        111,
        "blocked alias launcher must not rewrite the live SHM seed"
    );
    assert!(
        !dir.path().join("alias.shm.lock").exists(),
        "alias must use the canonical target lock sidecar, not its own"
    );

    release_held_det_exec(first);

    let after = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            alias_arg,
            "--seed",
            "222",
            "--no-namespaces",
            "--",
            "/bin/echo",
            "ALIAS_AFTER",
        ])
        .output()
        .expect("run det exec through alias after first exits");
    assert!(
        after.status.success(),
        "sequential alias det exec after first exit failed: stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&after.stdout),
        String::from_utf8_lossy(&after.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&after.stdout), "ALIAS_AFTER\n");
    assert_eq!(
        tear_det::TearShm::open(&real_path)
            .expect("open real shm")
            .seed(),
        222
    );
}

#[cfg(unix)]
#[test]
fn det_exec_validates_program_before_touching_shm() {
    use std::os::unix::fs::PermissionsExt;

    fn sha256_hex(bytes: &[u8]) -> String {
        Sha256::digest(bytes)
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect()
    }

    let dir = tempfile::tempdir().expect("tempdir");
    let missing_prog = "/nope/prog-xyz";

    let garbage_path = dir.path().join("garbage.shm");
    let garbage = b"GARBAGE";
    std::fs::write(&garbage_path, garbage).expect("write garbage shm");
    let mut entries_before: Vec<_> = std::fs::read_dir(dir.path())
        .expect("read_dir before")
        .map(|entry| entry.expect("entry before").file_name())
        .collect();
    entries_before.sort();
    let hash_before = sha256_hex(&std::fs::read(&garbage_path).expect("read garbage shm"));

    let out = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            garbage_path.to_str().expect("utf8 shm path"),
            "--",
            missing_prog,
        ])
        .output()
        .expect("run det exec with missing program");
    assert_eq!(
        out.status.code(),
        Some(3),
        "missing program must exit 3; stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("failed to exec"), "stderr: {stderr}");
    assert!(
        stderr.contains("No such file or directory"),
        "stderr: {stderr}"
    );

    let bytes_after = std::fs::read(&garbage_path).expect("read garbage shm after");
    assert!(
        bytes_after == garbage,
        "missing program must not replace the existing --shm file: expected {} bytes, got {} bytes",
        garbage.len(),
        bytes_after.len()
    );
    assert_eq!(
        sha256_hex(&bytes_after),
        hash_before,
        "existing --shm hash must be unchanged"
    );
    let mut entries_after: Vec<_> = std::fs::read_dir(dir.path())
        .expect("read_dir after")
        .map(|entry| entry.expect("entry after").file_name())
        .collect();
    entries_after.sort();
    assert_eq!(
        entries_after, entries_before,
        "missing program must not create a lock sidecar or other file"
    );

    let missing_parent = dir.path().join("missing-parent");
    let nested_shm = missing_parent.join("deeper").join("det.shm");
    let nested = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            nested_shm.to_str().expect("utf8 nested shm path"),
            "--",
            missing_prog,
        ])
        .output()
        .expect("run det exec with missing program and missing shm parents");
    assert_eq!(
        nested.status.code(),
        Some(3),
        "missing program must exit 3; stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&nested.stdout),
        String::from_utf8_lossy(&nested.stderr)
    );
    let nested_err = String::from_utf8_lossy(&nested.stderr);
    assert!(
        nested_err.contains("failed to exec"),
        "stderr: {nested_err}"
    );
    assert!(
        nested_err.contains("No such file or directory"),
        "stderr: {nested_err}"
    );
    assert!(
        !nested_shm.exists(),
        "missing program must not create the --shm file"
    );
    assert!(
        !missing_parent.exists(),
        "missing program must not create --shm parent directories"
    );

    {
        let non_exec = dir.path().join("not-executable.sh");
        std::fs::write(&non_exec, "#!/bin/sh\nexit 0\n").expect("write non-executable program");
        std::fs::set_permissions(&non_exec, std::fs::Permissions::from_mode(0o644))
            .expect("set non-executable mode");
        let non_exec_shm = dir.path().join("non-exec.shm");
        let out = Command::new(tear_bin())
            .args([
                "det",
                "exec",
                "--no-namespaces",
                "--shm",
                non_exec_shm.to_str().expect("utf8 non-exec shm path"),
                "--",
                non_exec.to_str().expect("utf8 non-exec program path"),
            ])
            .output()
            .expect("run det exec with non-executable program");
        assert_eq!(
            out.status.code(),
            Some(3),
            "non-executable program must exit 3; stdout={:?} stderr={:?}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        let err = String::from_utf8_lossy(&out.stderr);
        assert!(err.contains("failed to exec"), "stderr: {err}");
        assert!(err.contains("Permission denied"), "stderr: {err}");
        assert!(
            !non_exec_shm.exists(),
            "non-executable program must not create the --shm file"
        );
    }

    // A script whose shebang interpreter is missing must fail validation too,
    // leaving the existing SHM bytes and directory untouched.
    let missing_interp = dir.path().join("missing-interp.sh");
    std::fs::write(&missing_interp, "#!/nope/interp --flag\nexit 0\n")
        .expect("write script with missing interpreter");
    std::fs::set_permissions(&missing_interp, std::fs::Permissions::from_mode(0o755))
        .expect("set script executable");
    let script_shm = dir.path().join("script.shm");
    std::fs::write(&script_shm, garbage).expect("write garbage shm for script");
    let mut entries_before_script: Vec<_> = std::fs::read_dir(dir.path())
        .expect("read_dir before script")
        .map(|entry| entry.expect("entry before script").file_name())
        .collect();
    entries_before_script.sort();
    let script_out = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            script_shm.to_str().expect("utf8 script shm path"),
            "--",
            missing_interp.to_str().expect("utf8 script path"),
        ])
        .output()
        .expect("run det exec with missing shebang interpreter");
    assert_eq!(
        script_out.status.code(),
        Some(3),
        "missing shebang interpreter must exit 3; stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&script_out.stdout),
        String::from_utf8_lossy(&script_out.stderr)
    );
    let script_err = String::from_utf8_lossy(&script_out.stderr);
    assert!(
        script_err.contains("failed to exec"),
        "stderr: {script_err}"
    );
    assert!(
        script_err.contains("No such file or directory"),
        "stderr: {script_err}"
    );
    let script_bytes = std::fs::read(&script_shm).expect("read script shm");
    assert!(
        script_bytes == garbage,
        "missing shebang interpreter must not replace the existing --shm file: expected {} bytes, got {} bytes",
        garbage.len(),
        script_bytes.len()
    );
    let mut entries_after_script: Vec<_> = std::fs::read_dir(dir.path())
        .expect("read_dir after script")
        .map(|entry| entry.expect("entry after script").file_name())
        .collect();
    entries_after_script.sort();
    assert_eq!(
        entries_after_script, entries_before_script,
        "missing shebang interpreter must not create a lock sidecar or other file"
    );

    // A script whose shebang interpreter exists but is not executable must fail too.
    let non_exec_interp = dir.path().join("interp-not-exec");
    std::fs::write(&non_exec_interp, "#!/bin/sh\nexit 0\n")
        .expect("write non-executable interpreter");
    std::fs::set_permissions(&non_exec_interp, std::fs::Permissions::from_mode(0o644))
        .expect("set interpreter non-executable");
    let bad_interp_script = dir.path().join("bad-interp.sh");
    let bad_interp_content = format!(
        "#!{}\nexit 0\n",
        non_exec_interp.to_str().expect("utf8 interpreter path")
    );
    std::fs::write(&bad_interp_script, bad_interp_content)
        .expect("write script with non-executable interpreter");
    std::fs::set_permissions(&bad_interp_script, std::fs::Permissions::from_mode(0o755))
        .expect("set bad-interp script executable");
    let bad_interp_shm = dir.path().join("bad-interp.shm");
    std::fs::write(&bad_interp_shm, garbage).expect("write garbage shm for bad interpreter");
    let bad_interp_out = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            bad_interp_shm.to_str().expect("utf8 bad interp shm path"),
            "--",
            bad_interp_script
                .to_str()
                .expect("utf8 bad interp script path"),
        ])
        .output()
        .expect("run det exec with non-executable shebang interpreter");
    assert_eq!(
        bad_interp_out.status.code(),
        Some(3),
        "non-executable shebang interpreter must exit 3; stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&bad_interp_out.stdout),
        String::from_utf8_lossy(&bad_interp_out.stderr)
    );
    let bad_interp_err = String::from_utf8_lossy(&bad_interp_out.stderr);
    assert!(
        bad_interp_err.contains("failed to exec"),
        "stderr: {bad_interp_err}"
    );
    assert!(
        bad_interp_err.contains("Permission denied"),
        "stderr: {bad_interp_err}"
    );
    assert_eq!(
        std::fs::read(&bad_interp_shm).expect("read bad interp shm"),
        garbage,
        "non-executable shebang interpreter must not replace the existing --shm file"
    );
    assert!(
        !dir.path().join("bad-interp.shm.lock").exists(),
        "non-executable shebang interpreter must not create a lock sidecar"
    );
}

#[cfg(windows)]
#[test]
fn det_exec_validates_windows_program_before_touching_shm_and_runs_batch_files() {
    let dir = tempfile::tempdir().expect("tempdir");
    let garbage = b"GARBAGE".to_vec();
    let shm_path = dir.path().join("win.shm");
    std::fs::write(&shm_path, &garbage).expect("write garbage shm");

    let missing = dir.path().join("missing.exe");
    let out = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            shm_path.to_str().expect("utf8 shm path"),
            "--",
        ])
        .arg(&missing)
        .output()
        .expect("run det exec with missing program");
    assert_eq!(
        out.status.code(),
        Some(3),
        "missing program must exit 3; stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("failed to exec"), "stderr: {stderr}");
    assert_eq!(std::fs::read(&shm_path).expect("read shm"), garbage);
    assert!(
        !dir.path().join("win.shm.lock").exists(),
        "missing program must not create a lock sidecar"
    );

    let bad_exe = dir.path().join("bad.exe");
    std::fs::write(&bad_exe, b"not a pe executable").expect("write non-PE program");
    let out = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            shm_path.to_str().expect("utf8 shm path"),
            "--",
        ])
        .arg(&bad_exe)
        .output()
        .expect("run det exec with non-PE program");
    assert_eq!(
        out.status.code(),
        Some(3),
        "non-PE program must exit 3; stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("failed to exec"), "stderr: {stderr}");
    assert_eq!(std::fs::read(&shm_path).expect("read shm"), garbage);
    assert!(
        !dir.path().join("win.shm.lock").exists(),
        "non-PE program must not create a lock sidecar"
    );

    let script_dir = dir.path().join("my dir");
    std::fs::create_dir_all(&script_dir).expect("mkdir script dir");
    let script = script_dir.join("echo-arg.cmd");
    std::fs::write(&script, "@echo off\r\necho %~1\r\n").expect("write cmd script");
    let out = Command::new(tear_bin())
        .args(["det", "exec", "--no-namespaces", "--"])
        .arg(&script)
        .arg("hello world")
        .output()
        .expect("run det exec batch script");
    assert!(
        out.status.success(),
        "batch script failed: stdout={:?} stderr={:?}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "hello world");

    let out_rejected_arg = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            shm_path.to_str().expect("utf8 shm path"),
            "--",
        ])
        .arg(&script)
        .arg("bad\"arg")
        .output()
        .expect("run det exec batch script with quote arg");
    assert_eq!(out_rejected_arg.status.code(), Some(3));
    let stderr = String::from_utf8_lossy(&out_rejected_arg.stderr);
    assert!(stderr.contains("failed to exec"), "stderr: {stderr}");
    assert_eq!(std::fs::read(&shm_path).expect("read shm"), garbage);
    assert!(
        !dir.path().join("win.shm.lock").exists(),
        "rejected batch argument must not create a lock sidecar"
    );

    let out_rejected_percent = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            shm_path.to_str().expect("utf8 shm path"),
            "--",
        ])
        .arg(&script)
        .arg("%TEMP%")
        .output()
        .expect("run det exec batch script with percent arg");
    assert_eq!(out_rejected_percent.status.code(), Some(3));
    let stderr = String::from_utf8_lossy(&out_rejected_percent.stderr);
    assert!(stderr.contains("failed to exec"), "stderr: {stderr}");
    assert!(stderr.contains('%'), "stderr: {stderr}");
    assert_eq!(std::fs::read(&shm_path).expect("read shm"), garbage);
    assert!(
        !dir.path().join("win.shm.lock").exists(),
        "rejected percent batch argument must not create a lock sidecar"
    );

    let percent_dir = dir.path().join("percent %TEMP%");
    std::fs::create_dir_all(&percent_dir).expect("mkdir percent script dir");
    let percent_script = percent_dir.join("echo-arg.cmd");
    std::fs::write(&percent_script, "@echo off\r\necho %~1\r\n").expect("write percent cmd script");
    let out_rejected_percent_path = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--no-namespaces",
            "--shm",
            shm_path.to_str().expect("utf8 shm path"),
            "--",
        ])
        .arg(&percent_script)
        .arg("plain")
        .output()
        .expect("run det exec percent batch script path");
    assert_eq!(out_rejected_percent_path.status.code(), Some(3));
    let stderr = String::from_utf8_lossy(&out_rejected_percent_path.stderr);
    assert!(stderr.contains("failed to exec"), "stderr: {stderr}");
    assert!(stderr.contains('%'), "stderr: {stderr}");
    assert_eq!(std::fs::read(&shm_path).expect("read shm"), garbage);
    assert!(
        !dir.path().join("win.shm.lock").exists(),
        "rejected percent batch path must not create a lock sidecar"
    );
}

#[test]
fn tear_det_env_rejects_dot_segment_out_before_running() {
    let dir = tempfile::tempdir().unwrap();
    let blocker = dir.path().join("blocker");
    std::fs::write(&blocker, b"keep").unwrap();
    let report = blocker.join(".");

    let out = Command::new(tear_bin())
        .args(["det", "env", "--out", report.to_str().unwrap()])
        .output()
        .expect("run tear det env");

    assert_eq!(out.status.code(), Some(3));
    assert!(out.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(stderr.contains("path names a directory"), "{stderr}");
    assert!(!stderr.contains("failed inspecting"), "{stderr}");
    assert_eq!(std::fs::read(&blocker).unwrap(), b"keep");
}

#[test]
fn tear_det_help_lists_rust_and_swift_engines() {
    for args in [&["det", "--help"][..], &["det", "env", "--help"][..]] {
        let out = Command::new(tear_bin())
            .args(args)
            .output()
            .expect("run help");
        assert!(out.status.success());
        let stdout = String::from_utf8_lossy(&out.stdout);
        assert!(
            stdout.contains("node|bun|native|rust|swift"),
            "help for {args:?} should list rust|swift in USAGE:
{stdout}"
        );
    }
}

#[cfg(unix)]
#[test]
fn tear_det_exec_handles_non_utf8_argv_and_preloaded_det_lib() {
    use std::ffi::OsString;
    use std::os::unix::ffi::OsStringExt;

    // T01-06a: Non-UTF-8 arg after `--` passes through cleanly without panicking
    let bad_arg = OsString::from_vec(b"bad\xffbyte".to_vec());
    let out = Command::new(tear_bin())
        .args(["det", "exec", "--no-namespaces", "--", "/bin/echo"])
        .arg(&bad_arg)
        .output()
        .expect("run det exec with non-utf8 arg");
    assert!(
        out.status.success(),
        "expected exit 0, got {:?}, stderr: {}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
    assert_eq!(out.stdout, b"bad\xffbyte\n");

    // T01-06b: Non-UTF-8 flag name before `--` exits 3 cleanly (no Rust panic 101)
    let bad_flag = OsString::from_vec(b"--bad\xffflag".to_vec());
    let out_flag = Command::new(tear_bin())
        .args(["det", "exec"])
        .arg(&bad_flag)
        .args(["--", "/bin/echo", "ok"])
        .output()
        .expect("run det exec with non-utf8 flag");
    assert_eq!(
        out_flag.status.code(),
        Some(3),
        "expected exit 3, got {:?}",
        out_flag.status
    );

    // T01-05: Preloading libtear_det.so into tear det exec must not SIGSEGV
    #[cfg(target_os = "linux")]
    if let Some(det_lib) = tear_det::libtear_det_path() {
        let out_pre = Command::new(tear_bin())
            .env("LD_PRELOAD", det_lib)
            .args(["det", "exec", "--no-namespaces", "--", "/bin/echo", "hi"])
            .output()
            .expect("run preloaded tear det exec");
        assert!(
            out_pre.status.success(),
            "LD_PRELOAD=libtear_det.so tear det exec failed: {:?}",
            out_pre.status
        );
        assert_eq!(String::from_utf8_lossy(&out_pre.stdout).trim(), "hi");
    }
}

#[test]
fn det_exec_supports_timer_mode_flag_and_standalone_timers() {
    // --help documents --timer-mode
    let help = Command::new(tear_bin())
        .args(["det", "exec", "--help"])
        .output()
        .expect("run tear det exec --help");
    assert_eq!(help.status.code(), Some(0));
    let help_text = String::from_utf8_lossy(&help.stdout);
    assert!(help_text.contains("--timer-mode"), "{help_text}");

    // Invalid --timer-mode exits 3
    let bad = Command::new(tear_bin())
        .args(["det", "exec", "--timer-mode", "bogus", "--", "/bin/true"])
        .output()
        .expect("run det exec invalid --timer-mode");
    assert_eq!(bad.status.code(), Some(3));
    assert!(String::from_utf8_lossy(&bad.stderr).contains("invalid --timer-mode"));

    // Explicit --timer-mode values propagate TEAR_TIMER_MODE
    #[cfg(unix)]
    for mode in ["auto", "off", "external"] {
        let out = Command::new(tear_bin())
            .args([
                "det",
                "exec",
                "--no-namespaces",
                "--timer-mode",
                mode,
                "--",
                "/bin/sh",
                "-c",
                r#"printf %s "$TEAR_TIMER_MODE""#,
            ])
            .output()
            .expect("run det exec --timer-mode");
        assert!(
            out.status.success(),
            "mode={mode} stderr={}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&out.stdout), mode);
    }

    // Standalone det exec without --shm defaults to TimerMode::Auto so Bun setTimeout finishes
    #[cfg(target_os = "linux")]
    {
        let bun = std::env::var("TEAR_BUN")
            .ok()
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "bun".to_owned());
        let out = Command::new(tear_bin())
            .args([
                "det",
                "exec",
                "--no-namespaces",
                "--engine",
                "bun",
                "--",
                &bun,
                "-e",
                "setTimeout(() => console.log('TIMER_FIRED'), 10)",
            ])
            .output()
            .expect("run standalone det exec bun setTimeout");
        assert!(
            out.status.success(),
            "standalone det exec bun setTimeout failed: stdout={} stderr={}",
            String::from_utf8_lossy(&out.stdout),
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "TIMER_FIRED");
    }
}

#[test]
fn det_exec_existing_shm_timer_mode_is_page_backed() {
    let dir = tempfile::tempdir().expect("tempdir");
    let shm_path = dir.path().join("timer_mode_page.shm");
    let shm_arg = shm_path.to_str().expect("utf8 shm path");
    #[cfg(not(windows))]
    let ok_cmd: &[&str] = &["true"];
    #[cfg(windows)]
    let ok_cmd: &[&str] = &["cmd", "/C", "exit", "0"];

    let create = Command::new(tear_bin())
        .args([
            "det",
            "exec",
            "--shm",
            shm_arg,
            "--timer-mode",
            "external",
            "--no-namespaces",
            "--",
        ])
        .args(ok_cmd)
        .status()
        .expect("create shm with external timer mode");
    assert!(create.success());
    assert_eq!(
        tear_det::TearShm::open(&shm_path)
            .expect("open created shm")
            .timer_mode(),
        tear_det::TimerMode::External,
        "fresh SHM must store the requested timer mode"
    );

    #[cfg(unix)]
    let probe = |extra: &[&str]| -> String {
        let mut cmd = Command::new(tear_bin());
        cmd.args(["det", "exec", "--shm", shm_arg]);
        cmd.args(extra);
        cmd.args([
            "--no-namespaces",
            "--",
            "/bin/sh",
            "-c",
            r#"printf %s "${TEAR_TIMER_MODE-UNSET}""#,
        ]);
        let out = cmd.output().expect("run timer mode probe");
        assert!(
            out.status.success(),
            "timer mode probe {extra:?} failed: {}",
            String::from_utf8_lossy(&out.stderr)
        );
        String::from_utf8(out.stdout).expect("utf8 probe stdout")
    };

    #[cfg(unix)]
    assert_eq!(
        probe(&["--timer-mode", "off"]),
        "off",
        "explicit --timer-mode off must reach the child environment"
    );
    #[cfg(not(unix))]
    {
        let status = Command::new(tear_bin())
            .args([
                "det",
                "exec",
                "--shm",
                shm_arg,
                "--timer-mode",
                "off",
                "--no-namespaces",
                "--",
            ])
            .args(ok_cmd)
            .status()
            .expect("run det exec with explicit off timer mode");
        assert!(status.success());
    }
    assert_eq!(
        tear_det::TearShm::open(&shm_path)
            .expect("open shm after off")
            .timer_mode(),
        tear_det::TimerMode::Off,
        "explicit --timer-mode off must update an existing external SHM page"
    );

    #[cfg(unix)]
    assert_eq!(
        probe(&["--timer-mode", "external"]),
        "external",
        "explicit --timer-mode external must reach the child environment"
    );
    #[cfg(not(unix))]
    {
        let status = Command::new(tear_bin())
            .args([
                "det",
                "exec",
                "--shm",
                shm_arg,
                "--timer-mode",
                "external",
                "--no-namespaces",
                "--",
            ])
            .args(ok_cmd)
            .status()
            .expect("run det exec with explicit external timer mode");
        assert!(status.success());
    }
    assert_eq!(
        tear_det::TearShm::open(&shm_path)
            .expect("open shm after external")
            .timer_mode(),
        tear_det::TimerMode::External,
        "explicit --timer-mode external must update an existing off SHM page"
    );

    #[cfg(unix)]
    assert_eq!(
        probe(&[]),
        "external",
        "without --timer-mode an existing SHM must use its stored timer mode"
    );
}

#[cfg(target_os = "linux")]
fn bun_bin() -> Option<String> {
    if let Ok(explicit) = std::env::var("TEAR_BUN") {
        if !explicit.is_empty() {
            return Some(explicit);
        }
    }
    let out = Command::new("which").arg("bun").output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

#[cfg(target_os = "linux")]
fn run_standalone_det_exec(program: &str, script: &str) -> String {
    run_standalone_det_exec_env(program, script, &[])
}

#[cfg(target_os = "linux")]
fn run_standalone_det_exec_env(program: &str, script: &str, envs: &[(&str, &str)]) -> String {
    let mut cmd = Command::new(tear_bin());
    cmd.args([
        "det",
        "exec",
        "--no-namespaces",
        "--",
        program,
        "-e",
        script,
    ]);
    for (k, v) in envs {
        cmd.env(k, v);
    }
    let out = cmd.output().expect("run standalone tear det exec");
    assert!(
        out.status.success(),
        "standalone tear det exec ({program}) failed (status={:?}): stdout={} stderr={}",
        out.status.code(),
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout)
        .expect("utf8 stdout")
        .trim()
        .to_owned()
}

#[cfg(target_os = "linux")]
#[test]
fn det_exec_auto_timers_wait_for_node_libuv_pool_and_bun_pool() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    let pbkdf2_script = r#"let n=0;const iv=setInterval(()=>n++,1000);require("crypto").pbkdf2("a","b",300000,16,"sha256",()=>{clearInterval(iv);console.log(n)})"#;
    for run in 0..5 {
        let count = run_standalone_det_exec(&node, pbkdf2_script);
        assert_eq!(
            count, "0",
            "Node pbkdf2 must not advance virtual timers while libuv-worker is busy (run {run})"
        );
    }

    // Verify a libuv-worker wake after an earlier timer tick (when g_io_dirty has been cleared)
    // still drains the worker pool before advancing virtual time.
    let after_timer_script = r#"const crypto=require("crypto");crypto.pbkdf2("a","b",1000,16,"sha256",()=>{setTimeout(()=>{let n=0;const iv=setInterval(()=>n++,1000);crypto.pbkdf2("a","b",300000,16,"sha256",()=>{clearInterval(iv);console.log(n)});},100);});"#;
    for run in 0..3 {
        let count = run_standalone_det_exec(&node, after_timer_script);
        assert_eq!(
            count, "0",
            "Node pbkdf2 after a timer tick must not advance virtual timers (run {run})"
        );
    }

    if let Some(bun) = bun_bin() {
        for run in 0..3 {
            let count = run_standalone_det_exec(&bun, pbkdf2_script);
            assert_eq!(
                count, "0",
                "Bun pbkdf2 behavior must remain unchanged (run {run})"
            );
        }
    }
}

#[cfg(target_os = "linux")]
#[test]
fn det_exec_auto_timers_wait_for_node_worker_threads() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    let cpu_worker_script = r#"const {Worker}=require("worker_threads");let n=0;const iv=setInterval(()=>n++,1000);const w=new Worker('const {parentPort}=require("worker_threads");let s=0;for(let i=0;i<5e7;i++)s+=i;parentPort.postMessage(s)',{eval:true});w.on("message",()=>{clearInterval(iv);console.log(n);w.terminate()})"#;
    for run in 0..5 {
        let count = run_standalone_det_exec(&node, cpu_worker_script);
        assert_eq!(
            count, "0",
            "Node CPU-bound WorkerThread must not advance virtual timers while busy (run {run})"
        );
    }

    let msg_worker_script = r#"const {Worker}=require("worker_threads");const w=new Worker('const {parentPort}=require("worker_threads");parentPort.on("message",()=>{let s=0;for(let i=0;i<5e7;i++)s+=i;parentPort.postMessage(s)});',{eval:true});w.on("online",()=>{let n=0;const iv=setInterval(()=>n++,1000);w.postMessage("go");w.on("message",()=>{clearInterval(iv);console.log(n);w.terminate()})});"#;
    for run in 0..3 {
        let count = run_standalone_det_exec(&node, msg_worker_script);
        assert_eq!(
            count, "0",
            "Node message-triggered WorkerThread must not advance virtual timers while busy (run {run})"
        );
    }

    let named_worker_script = r#"const {Worker}=require("worker_threads");const t0=Date.now();setTimeout(()=>{},1000);const w=new Worker('let s=0;for(let i=0;i<5e7;i++)s+=i;require("worker_threads").parentPort.postMessage(Date.now())',{eval:true,name:"job"});w.on("message",now=>{console.log(now-t0);w.terminate()})"#;
    for run in 0..3 {
        let dt = run_standalone_det_exec(&node, named_worker_script);
        assert_eq!(
            dt, "0",
            "Named Worker must not advance virtual timers while busy (run {run})"
        );
    }

    let worker_pbkdf2_script = r#"new(require("worker_threads").Worker)(`let n=0;const iv=setInterval(()=>n++,1000);require("crypto").pbkdf2("a","b",300000,16,"sha256",()=>{clearInterval(iv);console.log(n)})`,{eval:true})"#;
    for run in 0..3 {
        let count = run_standalone_det_exec(&node, worker_pbkdf2_script);
        assert_eq!(
            count, "0",
            "Worker-local timer must not advance during libuv pbkdf2 (run {run})"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn det_exec_auto_timers_advance_with_idle_node_worker_thread() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    // Idle WorkerThread waiting for messages in epoll_pwait must count as idle so timers still advance.
    let immediate_timer_script = r#"const {Worker}=require("worker_threads");const t0=Date.now();const w=new Worker('const {parentPort}=require("worker_threads");parentPort.on("message",()=>{});',{eval:true});setTimeout(()=>{console.log(Date.now()-t0);w.terminate()},1000);"#;
    assert_eq!(
        run_standalone_det_exec(&node, immediate_timer_script),
        "1000"
    );

    let after_ready_script = r#"const {Worker}=require("worker_threads");const w=new Worker('const {parentPort}=require("worker_threads");parentPort.postMessage("ready");parentPort.on("message",()=>{});',{eval:true});w.on("message",()=>{const t0=Date.now();setTimeout(()=>{console.log(Date.now()-t0);w.terminate()},1000)});"#;
    assert_eq!(run_standalone_det_exec(&node, after_ready_script), "1000");

    // Worker blocked in Atomics.wait() must not deadlock parent timers that wake or terminate it.
    let atomics_wait_script = r#"const {Worker}=require("worker_threads");const sab=new SharedArrayBuffer(4);const a=new Int32Array(sab);const w=new Worker('const {workerData,parentPort}=require("worker_threads");const a=new Int32Array(workerData);parentPort.postMessage("waiting");Atomics.wait(a,0,0);parentPort.postMessage("woke")',{eval:true,workerData:sab});w.on("message",m=>{if(m==="woke"){console.log("woke");w.terminate()}});setTimeout(()=>{Atomics.store(a,0,1);Atomics.notify(a,0)},100);"#;
    assert_eq!(run_standalone_det_exec(&node, atomics_wait_script), "woke");

    // libuv-worker blocked in a non-futex syscall (FIFO open/read) must not deadlock parent timers.
    let fifo_dir = tempfile::tempdir().expect("tempdir for fifo");
    let fifo_path = fifo_dir.path().join("pipe");
    let mkfifo = Command::new("mkfifo")
        .arg(&fifo_path)
        .status()
        .expect("mkfifo");
    assert!(mkfifo.success());
    let fifo_script = format!(
        r#"const fs=require("fs"),p={:?};fs.readFile(p,"utf8",(e,d)=>console.log(e?e.code:d));setTimeout(()=>fs.writeFileSync(p,"hi"),100);"#,
        fifo_path.to_string_lossy()
    );
    assert_eq!(run_standalone_det_exec(&node, &fifo_script), "hi");
}

#[cfg(target_os = "linux")]
#[test]
fn det_exec_auto_timers_http_pbkdf2_does_not_timeout() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    let http_script = r#"const http=require("http"),crypto=require("crypto");const srv=http.createServer((req,res)=>{crypto.pbkdf2("a","b",50000,16,"sha256",(err,dk)=>{res.end(dk.toString("hex"))})});srv.listen(0,"127.0.0.1",()=>{const req=http.get({host:"127.0.0.1",port:srv.address().port,timeout:5000},res=>{let d="";res.on("data",c=>d+=c);res.on("end",()=>{console.log("ok:"+d.length);srv.close()})});req.on("timeout",()=>{console.log("TIMEOUT");req.destroy();srv.close()});req.on("error",e=>{console.log("ERR:"+e.code);srv.close()})});"#;
    for run in 0..3 {
        let out = run_standalone_det_exec(&node, http_script);
        assert_eq!(
            out, "ok:32",
            "HTTP request awaiting pbkdf2 must complete without spurious timeout (run {run})"
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn det_exec_auto_timers_bounded_drain_terminates_spinning_worker() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    let terminate_script = r#"const {Worker}=require("worker_threads");const w=new Worker("for(;;){}",{eval:true});setTimeout(()=>{console.log("timer");w.terminate()},1000);"#;
    let t0 = std::time::Instant::now();
    assert_eq!(run_standalone_det_exec(&node, terminate_script), "timer");
    assert!(
        t0.elapsed() < std::time::Duration::from_secs(5),
        "spinning worker terminate took too long: {:?}",
        t0.elapsed()
    );

    let exit_script = r#"const {Worker}=require("worker_threads");new Worker("for(;;){}",{eval:true});setTimeout(()=>{console.log("exited");process.exit(0)},1000);"#;
    let t1 = std::time::Instant::now();
    assert_eq!(run_standalone_det_exec(&node, exit_script), "exited");
    assert!(
        t1.elapsed() < std::time::Duration::from_secs(5),
        "spinning worker exit took too long: {:?}",
        t1.elapsed()
    );

    // The drain cap must apply once per runaway sibling, not reset on every sequential timer.
    let seq_timers_script = r#"const {Worker}=require("worker_threads");const w=new Worker("for(;;){}",{eval:true});setTimeout(()=>setTimeout(()=>setTimeout(()=>{console.log("seq3");w.terminate()},1000),1000),1000);"#;
    let t2 = std::time::Instant::now();
    assert_eq!(run_standalone_det_exec(&node, seq_timers_script), "seq3");
    assert!(
        t2.elapsed() < std::time::Duration::from_secs(5),
        "3 sequential timers with spinning worker must hit the cap only once, took {:?}",
        t2.elapsed()
    );

    // Once a capped worker stops/blocks and later restarts, subsequent finite work is drained again
    // (including when an interval is already armed on main during the spin).
    let restart_script = r#"const {Worker}=require("worker_threads");const sab=new SharedArrayBuffer(8);const flag=new Int32Array(sab);const w=new Worker("const {workerData,parentPort}=require('worker_threads');const f=new Int32Array(workerData);while(Atomics.load(f,0)===0){}parentPort.postMessage('idle');Atomics.wait(f,1,0);let s=0;for(let i=0;i<5e7;i++)s+=i;parentPort.postMessage('done');",{eval:true,workerData:sab});let phase=0,n=0;const iv=setInterval(()=>{if(phase===1)n++},1000);setTimeout(()=>{Atomics.store(flag,0,1)},1000);w.on("message",m=>{if(m==="idle"){setTimeout(()=>{phase=1;Atomics.store(flag,1,1);Atomics.notify(flag,1,1)},100)}else if(m==="done"){clearInterval(iv);console.log(n);w.terminate()}});"#;
    for run in 0..3 {
        assert_eq!(
            run_standalone_det_exec(&node, restart_script),
            "0",
            "worker that hit the cap, blocked, and restarted must be drained again (run {run})"
        );
    }

    // A worker with its own recurring timer must not advance shared virtual time while main drains.
    let worker_interval_script = r#"const {Worker}=require("worker_threads");const w=new Worker("setInterval(()=>{},1000)",{eval:true});const t0=Date.now();setTimeout(()=>{console.log(Date.now()-t0);w.terminate()},1000);"#;
    for run in 0..3 {
        let t = std::time::Instant::now();
        assert_eq!(
            run_standalone_det_exec(&node, worker_interval_script),
            "1000",
            "worker recurring timer must not jump main virtual clock (run {run})"
        );
        assert!(
            t.elapsed() < std::time::Duration::from_secs(5),
            "worker recurring timer took too long: {:?}",
            t.elapsed()
        );
    }
}

#[cfg(target_os = "linux")]
#[test]
fn det_exec_auto_timers_zero_idle_grace_still_drains_pbkdf2() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    let pbkdf2_script = r#"const crypto=require("crypto");let n=0;const iv=setInterval(()=>n++,1);crypto.pbkdf2("a","b",300000,16,"sha256",()=>{clearInterval(iv);console.log(n)})"#;
    for run in 0..3 {
        let count =
            run_standalone_det_exec_env(&node, pbkdf2_script, &[("TEAR_IDLE_GRACE_US", "0")]);
        assert_eq!(
            count, "0",
            "TEAR_IDLE_GRACE_US=0 must still wait for active libuv pbkdf2 (run {run})"
        );
    }
}

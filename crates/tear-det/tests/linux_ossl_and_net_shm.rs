//! Linux-specific Ring-1 tests for:
//! 1. OpenSSL RAND_bytes* + RAND_set_rand_method deterministic hooks under Node (TEAR_OSSL_MODE=both)
//! 2. Dynamic tear_shm_t.net_strict + allow_loopback_ports runtime toggling
//! 3. tsc_sigsegv_handler non-spinning exit on real SIGSEGV

#![cfg(target_os = "linux")]

use std::io::{BufRead, BufReader, Write};
use std::os::unix::process::ExitStatusExt;
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};
use tear_det::{
    DetConfig, DetEnv, DetMode, EngineKind, NetPolicy, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS,
    TEAR_NET_STRICT_ALL, TEAR_NET_STRICT_EXTERNAL,
};

fn node_bin() -> Option<String> {
    let out = Command::new("which").arg("node").output().ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).trim().to_owned())
}

#[test]
fn linux_node_openssl_ed25519_and_random_bytes_deterministic_and_resettable() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    let script = r#"
const crypto = require("crypto");
const readline = require("readline");
function gen() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync("ed25519");
  return {
    pub: publicKey.export({ type: "spki", format: "der" }).toString("hex"),
    priv: privateKey.export({ type: "pkcs8", format: "der" }).toString("hex"),
    rand: crypto.randomBytes(32).toString("hex"),
  };
}
const first = gen();
console.log(JSON.stringify(first));
const rl = readline.createInterface({ input: process.stdin });
let step = 0;
rl.on("line", () => {
  step++;
  console.log(JSON.stringify(gen()));
  if (step >= 2) {
    rl.close();
    process.exit(0);
  }
});
"#;

    let run_once = |seed: u64| -> (String, String, String) {
        let shm = TearShm::create_temp(seed, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
            .expect("create shm");
        let mut cfg = DetConfig::for_engine(EngineKind::Node, seed);
        cfg.net_policy = NetPolicy::Inherit;
        cfg.enable_namespaces = false;
        let det_env = DetEnv::build(&cfg, Some(shm.path()));
        assert!(
            det_env
                .env
                .iter()
                .any(|(k, v)| k == "TEAR_OSSL_MODE" && v == "both"),
            "Linux Node DetEnv must set TEAR_OSSL_MODE=both"
        );

        let mut cmd = det_env.build_command(&node, &["-e".into(), script.into()]);
        cmd.stdin(Stdio::piped()).stdout(Stdio::piped());
        let mut child = cmd.spawn().expect("spawn node");
        let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
        let mut stdin = child.stdin.take().expect("stdin");

        let mut line1 = String::new();
        stdout.read_line(&mut line1).expect("read line1");

        // Reset both public and private RNG counters mid-process!
        shm.set_rng_counter(0);
        shm.set_priv_rng_counter(0);

        writeln!(stdin, "go").expect("write go");
        stdin.flush().expect("flush");

        let mut line2 = String::new();
        stdout.read_line(&mut line2).expect("read line2");

        // Reset again mid-process and verify exact replay of both ed25519 + randomBytes!
        shm.set_rng_counter(0);
        shm.set_priv_rng_counter(0);

        writeln!(stdin, "go2").expect("write go2");
        stdin.flush().expect("flush");

        let mut line3 = String::new();
        stdout.read_line(&mut line3).expect("read line3");
        drop(stdin);

        let status = child.wait().expect("wait node");
        assert!(status.success(), "node exited with {status:?}");
        (
            line1.trim().to_owned(),
            line2.trim().to_owned(),
            line3.trim().to_owned(),
        )
    };

    let (run1_a, run1_b, run1_c) = run_once(42);
    let (run2_a, run2_b, run2_c) = run_once(42);
    let (diff_seed_a, _, _) = run_once(99);

    assert_eq!(
        run1_a, run2_a,
        "two separate Node runs with seed 42 must produce byte-identical ed25519 keys & randomBytes"
    );
    assert_eq!(
        run1_b, run1_c,
        "resetting TEAR_SHM rng_counter/priv_rng_counter mid-process must replay identical keys & randomBytes"
    );
    assert_eq!(run1_b, run2_b);
    assert_eq!(run1_c, run2_c);
    assert_ne!(
        run1_a, diff_seed_a,
        "different seed must produce different keys & randomBytes"
    );
}

#[test]
fn dynamic_shm_net_strict_and_allow_loopback_ports() {
    let Some(node) = node_bin() else {
        eprintln!("skipping: node not found in PATH");
        return;
    };

    let script = r#"
const net = require("net");
const readline = require("readline");

const srv = net.createServer((sock) => { sock.on("error", () => {}); sock.end("ok"); });
srv.listen(0, "127.0.0.1", () => {
  const port = srv.address().port;
  console.log("PORT " + port);
  const rl = readline.createInterface({ input: process.stdin });
  rl.on("line", (cmd) => {
    if (cmd.trim() === "quit") {
      rl.close();
      srv.close();
      return;
    }
    const c = net.connect({ host: "127.0.0.1", port }, () => {
      console.log("OK");
      c.destroy();
    });
    c.on("error", (err) => {
      console.log("ERR " + (err.code || err.message));
    });
  });
});
"#;

    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    // Start with dynamic net_strict = 2 (strict: all unallowlisted loopback ports blocked)
    shm.set_net_strict(TEAR_NET_STRICT_ALL);

    let mut cfg = DetConfig::for_engine(EngineKind::Node, 7);
    cfg.net_policy = NetPolicy::Inherit; // env unset -> shm.net_strict controls dynamically
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));

    let mut cmd = det_env.build_command(&node, &["-e".into(), script.into()]);
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped());
    let mut child = cmd.spawn().expect("spawn node");
    let mut stdout = BufReader::new(child.stdout.take().expect("stdout"));
    let mut stdin = child.stdin.take().expect("stdin");

    let mut port_line = String::new();
    stdout.read_line(&mut port_line).expect("read port");
    let port: u16 = port_line
        .trim()
        .strip_prefix("PORT ")
        .expect("PORT prefix")
        .parse()
        .expect("u16 port");

    let mut probe = || -> String {
        writeln!(stdin, "probe").expect("write probe");
        stdin.flush().expect("flush");
        let mut line = String::new();
        stdout.read_line(&mut line).expect("read result");
        line.trim().to_owned()
    };

    // 1. net_strict = 2, allowlist empty -> blocked
    let r1 = probe();
    assert!(
        r1.starts_with("ERR "),
        "expected blocked under net_strict=2 with empty allowlist, got: {r1}"
    );

    // 2. Dynamically allow port in SHM -> succeeds
    shm.set_allow_loopback_ports(&[port]);
    let r2 = probe();
    assert_eq!(
        r2, "OK",
        "expected allowed after adding port {port} to shm.allow_loopback_ports"
    );

    // 3. Clear allowlist in SHM -> blocked again
    shm.set_allow_loopback_ports(&[]);
    let r3 = probe();
    assert!(
        r3.starts_with("ERR "),
        "expected blocked again after clearing shm.allow_loopback_ports, got: {r3}"
    );

    // 4. Relax net_strict to 1 (external blocked, loopback allowed) -> succeeds
    shm.set_net_strict(TEAR_NET_STRICT_EXTERNAL);
    let r4 = probe();
    assert_eq!(
        r4, "OK",
        "expected allowed after lowering shm.net_strict to 1"
    );

    writeln!(stdin, "quit").expect("write quit");
    drop(stdin);
    let status = child.wait().expect("wait node");
    assert!(status.success(), "node exited with {status:?}");
}

#[test]
fn real_sigsegv_does_not_spin_under_tsc_trap() {
    let dir = tempfile::tempdir().expect("tempdir");
    let src = dir.path().join("crash.c");
    let bin = dir.path().join("crash");
    std::fs::write(
        &src,
        "int main(void) { volatile int *p = (volatile int *)0; *p = 1; return 0; }
",
    )
    .expect("write crash.c");

    let cc = Command::new("cc")
        .args(["-O0", "-o"])
        .arg(&bin)
        .arg(&src)
        .status()
        .expect("invoke cc");
    assert!(cc.success(), "cc failed");

    let shm = TearShm::create_temp(7, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let mut cfg = DetConfig::for_engine(EngineKind::Generic, 7);
    cfg.net_policy = NetPolicy::Inherit;
    cfg.enable_namespaces = false;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));

    let t0 = Instant::now();
    let mut child = det_env
        .build_command(&bin, &[])
        .spawn()
        .expect("spawn crash");
    let deadline = Duration::from_secs(2);
    let status = loop {
        if let Some(st) = child.try_wait().expect("try_wait") {
            break st;
        }
        if t0.elapsed() > deadline {
            let _ = child.kill();
            let _ = child.wait();
            panic!("preloaded child hung on real SIGSEGV instead of terminating!");
        }
        std::thread::sleep(Duration::from_millis(10));
    };

    assert_eq!(
        status.signal(),
        Some(libc::SIGSEGV),
        "expected SIGSEGV termination, got {status:?}"
    );
    assert!(
        t0.elapsed() < Duration::from_secs(1),
        "SIGSEGV exit took too long: {:?}",
        t0.elapsed()
    );
}

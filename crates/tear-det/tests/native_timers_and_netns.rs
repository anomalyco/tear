//! Test 5:
//! (A) TEAR_SHM->next_timer_ns on native Rust timer in TEAR_TIMER_MODE=external
//! (B) lo IFF_UP in CLONE_NEWNET with Ring-1 socket switch routing Bun.fetch("http://api.tear.test/hello")
#![cfg(target_os = "linux")]

use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};
use tear_det::{
    DetConfig, DetEnv, DetMode, EngineKind, NetPolicy, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS,
};

#[test]
fn native_rust_timer_external_publishes_next_timer_ns() {
    let tmp = tempfile::tempdir().unwrap();
    let src = tmp.path().join("timer_child.rs");
    let bin = tmp.path().join("timer_child");
    std::fs::write(
        &src,
        r#"
use std::thread;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

fn now_ms() -> u128 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis()
}

fn main() {
    let t0 = now_ms();
    thread::sleep(Duration::from_millis(250));
    let t1 = now_ms();
    thread::sleep(Duration::from_millis(500));
    let t2 = now_ms();
    println!("{t0},{},{},{}", t1 - t0, t2 - t0, t2 - t1);
}
"#,
    )
    .unwrap();

    let st = Command::new("rustc")
        .args(["-O", "-o"])
        .arg(&bin)
        .arg(&src)
        .status()
        .expect("rustc timer_child");
    assert!(st.success());

    let shm = TearShm::create_temp(
        1,
        TEAR_DEFAULT_EPOCH_NS,
        DetMode::Patch,
        TimerMode::External,
    )
    .unwrap();
    let cfg = DetConfig::for_engine(EngineKind::Rust, 1);
    assert_eq!(cfg.timer_mode, TimerMode::External);
    let det_env = DetEnv::build(&cfg, Some(shm.path()));

    let start = Instant::now();
    let mut cmd = det_env.build_command(&bin, &[]);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().expect("spawn timer_child");

    let mut seen_offsets_ms = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if let Some(due_ns) = shm.next_timer_ns() {
            let cur_ns = shm.realtime_ns();
            if due_ns > cur_ns {
                seen_offsets_ms.push((due_ns - TEAR_DEFAULT_EPOCH_NS) / 1_000_000);
                shm.set_realtime_ns(due_ns);
            }
        }
        if child.try_wait().unwrap().is_some() {
            break;
        }
        thread::sleep(Duration::from_millis(1));
    }

    let out = child.wait_with_output().unwrap();
    let wall = start.elapsed();
    assert!(
        out.status.success(),
        "timer_child failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert_eq!(stdout.trim(), "1767225600000,250,750,500");
    assert_eq!(seen_offsets_ms, vec![250, 750]);
    assert!(
        wall < Duration::from_millis(500),
        "virtual 750ms sleep should complete in <500ms real wall time, took {wall:?}"
    );
}

#[test]
fn ring0_netns_lo_up_and_ring1_socket_switch_routes_bun_fetch() {
    let shm =
        TearShm::create_temp(99, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off).unwrap();
    let mut cfg = DetConfig::for_engine(EngineKind::Bun, 99);
    cfg.net_policy = NetPolicy::Switch {
        port: 18923,
        strict: true,
        udp_port: None,
    };
    cfg.enable_namespaces = true;
    let det_env = DetEnv::build(&cfg, Some(shm.path()));

    let script = r#"
const net = require("node:net");

(async () => {
  const srv = net.createServer((sock) => {
    let req = "";
    sock.on("data", (chunk) => {
      req += chunk.toString("utf8");
      if (req.includes("\r\n\r\n")) {
        const host = req.match(/^Host:\s*([^\r\n]+)/im)?.[1] ?? "unknown";
        const path = req.match(/^[A-Z]+\s+(\S+)/)?.[1] ?? "/";
        const body = "SWITCH_OK:" + host + path;
        sock.end("HTTP/1.1 200 OK\r\nContent-Length: " + body.length + "\r\nConnection: close\r\n\r\n" + body);
      }
    });
  });

  await new Promise((res) => srv.listen(18923, "127.0.0.1", res));

  const r1 = await (await Bun.fetch("http://api.tear.test/hello")).text();
  const { fetch: destructuredFetch } = Bun;
  const r2 = await (await destructuredFetch("http://api.tear.test/world")).text();

  let extBlocked = false;
  try {
    await Bun.fetch("http://1.1.1.1/");
  } catch {
    extBlocked = true;
  }

  srv.close();
  console.log(JSON.stringify({ r1, r2, extBlocked }));
})();
"#;

    let args = vec!["-e".to_owned(), script.to_owned()];
    let mut cmd = det_env.build_command("bun", &args);
    let out = cmd.output().expect("spawn bun netns switch test");
    assert!(
        out.status.success(),
        "bun netns switch test failed: stdout={} stderr={}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let stdout = String::from_utf8(out.stdout).unwrap();
    assert!(
        stdout.contains("SWITCH_OK:api.tear.test/hello"),
        "unexpected stdout: {stdout}"
    );
    assert!(
        stdout.contains("SWITCH_OK:api.tear.test/world"),
        "unexpected stdout: {stdout}"
    );
    assert!(
        stdout.contains(r#""extBlocked":true"#),
        "external egress was not blocked: {stdout}"
    );
}

//! Test 2 (DETERMINISM.md Test #5 — Cross-Ring Deadlock & Starvation Test):
//! Open TEAR_CHANNEL_FDS (Linux/macOS) / TEAR_CHANNEL_ADDR (Windows) using the fixed event-loop
//! openChannel() strategy, wait >1.2s idle (proving 0 JSCWarmUp 100%-CPU spin under
//! TEAR_TIMER_MODE=off), then run fs.promises + zlib inside an act frame (proving 0 threadpool
//! starvation deadlock under UV_THREADPOOL_SIZE=1 / "Bun Pool" gate).
#![cfg(any(target_os = "linux", target_os = "macos", target_os = "windows"))]

use std::io::{BufRead, BufReader, Write};
use std::process::Stdio;
use std::thread;
use std::time::{Duration, Instant};
use tear_det::{DetConfig, DetEnv, DetMode, EngineKind, TearShm, TimerMode, TEAR_DEFAULT_EPOCH_NS};

fn run_cross_ring_deadlock_test(engine: EngineKind) {
    let work = tempfile::tempdir().unwrap();
    let shm = TearShm::create_temp(42, TEAR_DEFAULT_EPOCH_NS, DetMode::Patch, TimerMode::Off)
        .expect("create shm");
    let cfg = DetConfig::for_engine(engine, 42);
    let det_env = DetEnv::build(&cfg, Some(shm.path()));

    let program = match engine {
        EngineKind::Bun => "bun",
        EngineKind::Node => "node",
        _ => unreachable!(),
    };

    let script = format!(
        r#"
const fsp = require("node:fs/promises");
const fs = require("node:fs");
const net = require("node:net");
const zlib = require("node:zlib");
const readline = require("node:readline");
const {{ Readable }} = require("node:stream");
const path = require("node:path");

let inputStream;
let send;
if (process.env.TEAR_CHANNEL_FDS) {{
  const [inFd, outFd] = process.env.TEAR_CHANNEL_FDS.split(",").map(Number);
  inputStream = typeof Bun !== "undefined"
    ? Readable.fromWeb(Bun.file(inFd).stream())
    : new net.Socket({{ fd: inFd, readable: true, writable: false }});
  send = (obj) => fs.writeSync(outFd, JSON.stringify(obj) + "\n");
}} else {{
  const [host, port] = process.env.TEAR_CHANNEL_ADDR.split(":");
  const sock = net.createConnection({{ host, port: Number(port) }});
  sock.setNoDelay(true);
  inputStream = sock;
  send = (obj) => sock.write(JSON.stringify(obj) + "\n");
}}

const rl = readline.createInterface({{ input: inputStream, crlfDelay: Infinity }});

rl.on("line", async (line) => {{
  const req = JSON.parse(line);
  if (req.op === "open") {{
    send({{ op: "open", ok: true, now: Date.now() }});
  }} else if (req.op === "act") {{
    const p = path.join({work:?}, "io.txt");
    await fsp.writeFile(p, "hello-cross-ring");
    const txt = await fsp.readFile(p, "utf8");
    const gz = await new Promise((res, rej) => zlib.gzip(txt, (e, b) => e ? rej(e) : res(b.length)));
    send({{ op: "act", ok: true, txt, gz, now: Date.now() }});
  }} else if (req.op === "close") {{
    send({{ op: "close", ok: true }});
    rl.close();
    process.exit(0);
  }}
}});
"#,
        work = work.path().to_string_lossy(),
    );

    let args = vec!["-e".to_owned(), script];
    let mut cmd = det_env.build_command(program, &args);
    #[cfg(target_os = "windows")]
    if engine == EngineKind::Bun {
        cmd.env("TEAR_SINGLE_WORKER", "1");
    }
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    #[cfg(unix)]
    let (mut child, mut parent_w, mut reader) = {
        use std::os::fd::AsRawFd;
        use std::os::unix::process::CommandExt;

        let (child_r, parent_w) = std::io::pipe().unwrap();
        let (parent_r, child_w) = std::io::pipe().unwrap();
        cmd.env("TEAR_CHANNEL_FDS", "3,4");
        let r_fd = child_r.as_raw_fd();
        let w_fd = child_w.as_raw_fd();
        // SAFETY: only async-signal-safe fcntl/dup2/close in pre_exec.
        unsafe {
            cmd.pre_exec(move || {
                let hr = libc::fcntl(r_fd, libc::F_DUPFD, 10);
                let hw = libc::fcntl(w_fd, libc::F_DUPFD, 10);
                if hr < 0 || hw < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                if libc::dup2(hr, 3) < 0 || libc::dup2(hw, 4) < 0 {
                    return Err(std::io::Error::last_os_error());
                }
                libc::close(hr);
                libc::close(hw);
                Ok(())
            });
        }
        let child = cmd.spawn().expect("spawn child");
        drop(child_r);
        drop(child_w);
        (child, parent_w, BufReader::new(parent_r))
    };

    #[cfg(target_os = "windows")]
    let (mut child, mut parent_w, mut reader) = {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        listener.set_nonblocking(true).unwrap();
        let addr = listener.local_addr().unwrap();
        cmd.env("TEAR_CHANNEL_ADDR", addr.to_string())
            .env("TEAR_LINK_PORT", addr.port().to_string());
        let mut child = cmd.spawn().expect("spawn child");
        let deadline = Instant::now() + Duration::from_secs(10);
        let stream = loop {
            match listener.accept() {
                Ok((s, _)) => break s,
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    if let Ok(Some(st)) = child.try_wait() {
                        let out = child.wait_with_output().unwrap();
                        panic!(
                            "{program} exited ({st}) before connecting to {addr}! stdout={} stderr={}",
                            String::from_utf8_lossy(&out.stdout),
                            String::from_utf8_lossy(&out.stderr)
                        );
                    }
                    if Instant::now() >= deadline {
                        let _ = child.kill();
                        let out = child.wait_with_output().unwrap();
                        panic!(
                            "{program} timed out connecting to {addr}! stdout={} stderr={}",
                            String::from_utf8_lossy(&out.stdout),
                            String::from_utf8_lossy(&out.stderr)
                        );
                    }
                    thread::sleep(Duration::from_millis(10));
                }
                Err(e) => panic!("accept child channel failed: {e}"),
            }
        };
        let _ = stream.set_nonblocking(false);
        let _ = stream.set_nodelay(true);
        let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
        let reader = BufReader::new(stream.try_clone().unwrap());
        (child, stream, reader)
    };

    let mut line = String::new();

    // 1. Open
    writeln!(parent_w, r#"{{"op":"open"}}"#).unwrap();
    parent_w.flush().unwrap();
    reader.read_line(&mut line).unwrap();
    assert!(line.contains(r#""ok":true"#), "open failed: {line}");
    line.clear();

    // 2. Idle wait >1.2s — verify 0 JSCWarmUp / futex spin!
    let t0 = shm.telemetry();
    let clk_before = t0.libc_clock + t0.vdso_clock + t0.seccomp_clock;
    thread::sleep(Duration::from_millis(1250));
    let t1 = shm.telemetry();
    let clk_after = t1.libc_clock + t1.vdso_clock + t1.seccomp_clock;
    let idle_delta = clk_after.saturating_sub(clk_before);
    assert!(
        idle_delta < 500,
        "{program} spun during 1.25s idle wait! idle clock delta = {idle_delta}"
    );

    // 3. Act with fs.promises + zlib — must complete quickly with 0 threadpool starvation!
    let act_start = Instant::now();
    writeln!(parent_w, r#"{{"op":"act"}}"#).unwrap();
    parent_w.flush().unwrap();
    reader.read_line(&mut line).unwrap();
    assert!(
        act_start.elapsed() < Duration::from_secs(5),
        "{program} act took too long"
    );
    assert!(
        line.contains("hello-cross-ring"),
        "{program} act reply unexpected: {line}"
    );
    line.clear();

    // 4. Close
    writeln!(parent_w, r#"{{"op":"close"}}"#).unwrap();
    parent_w.flush().unwrap();
    reader.read_line(&mut line).unwrap();
    assert!(line.contains(r#""ok":true"#), "close failed: {line}");

    let status = child.wait().unwrap();
    assert!(status.success(), "{program} exited with {status}");
}

#[test]
fn cross_ring_deadlock_and_idle_spin_bun() {
    run_cross_ring_deadlock_test(EngineKind::Bun);
}

#[test]
fn cross_ring_deadlock_and_idle_spin_node() {
    run_cross_ring_deadlock_test(EngineKind::Node);
}

#[cfg(unix)]
#[test]
fn open_channel_node_regular_file_fallback_and_done_exits_cleanly() {
    use std::os::fd::AsRawFd;
    use std::os::unix::process::CommandExt;

    let tmp = tempfile::tempdir().unwrap();
    let in_file = tmp.path().join("in.jsonl");
    let out_file = tmp.path().join("out.jsonl");
    std::fs::write(&in_file, "{\"op\":\"ping\"}\n").unwrap();
    let f_in = std::fs::File::open(&in_file).unwrap();
    let f_out = std::fs::File::create(&out_file).unwrap();

    let repo_root = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
        .to_path_buf();
    let host_index = repo_root.join("hosts/typescript/src/index.ts");

    let script = format!(
        r#"
import {{ openChannel }} from {host_index:?};
const ch = await openChannel();
for await (const line of ch.lines) {{
  ch.write("GOT:" + line + "\n");
  break;
}}
ch.done();
// Do NOT call process.exit(): if done() leaked a ref'd Socket/stream handle, Node would hang!
"#,
        host_index = host_index.to_string_lossy(),
    );
    let script_path = tmp.path().join("test_open_channel.mts");
    std::fs::write(&script_path, script).unwrap();

    let mut cmd = std::process::Command::new("node");
    cmd.arg(&script_path)
        .env("TEAR_CHANNEL_FDS", "3,4")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let r_fd = f_in.as_raw_fd();
    let w_fd = f_out.as_raw_fd();
    // SAFETY: only async-signal-safe fcntl/dup2/close in pre_exec.
    unsafe {
        cmd.pre_exec(move || {
            let hr = libc::fcntl(r_fd, libc::F_DUPFD, 10);
            let hw = libc::fcntl(w_fd, libc::F_DUPFD, 10);
            if hr < 0 || hw < 0 {
                return Err(std::io::Error::last_os_error());
            }
            if libc::dup2(hr, 3) < 0 || libc::dup2(hw, 4) < 0 {
                return Err(std::io::Error::last_os_error());
            }
            libc::close(hr);
            libc::close(hw);
            Ok(())
        });
    }

    let out = cmd
        .output()
        .expect("spawn node regular-file openChannel test");
    assert!(
        out.status.success(),
        "node openChannel regular-file fallback failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    let written = std::fs::read_to_string(&out_file).unwrap();
    assert_eq!(written.trim(), r#"GOT:{"op":"ping"}"#);
}

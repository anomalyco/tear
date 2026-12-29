//! Timeout graceful-close integration tests across ProcessLink, LinkHost, SystemHosts,
//! DriverProcess, SocketLink, and an end-to-end TypeScript host.
//!
//! Runs cross-platform (Unix `TEAR_CHANNEL_FDS` and Windows `TEAR_CHANNEL_ADDR`).

use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::fs;
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Arc};
use std::thread;
use std::time::{Duration, Instant};
use tear_mbt_core::run::{HostAdapter, Need, Reply as AdapterReply};
use tear_mbt_core::system::{SystemNeed, EPOCH_NS};
use tear_protocol::{
    decode_driver_request, decode_request, encode_driver_reply, encode_hello, encode_reply,
    DriverReply, DriverRequest, Hello, Limits, Reply, Request, StepSchedules, World,
};
use tear_run::system::{DriverProcess, SystemHostSpec, SystemHosts};
use tear_run::{HostCommand, HostLink, LinkHost, ProcessLink, SocketLink};

fn open_child_channel() -> (Box<dyn Read + Send>, Box<dyn Write + Send>) {
    #[cfg(unix)]
    {
        use std::os::fd::FromRawFd;
        let raw = std::env::var(tear_protocol::CHANNEL_ENV).expect("TEAR_CHANNEL_FDS set");
        let (r, w) = tear_protocol::parse_channel(&raw).expect("valid TEAR_CHANNEL_FDS");
        // SAFETY: tear passed open pipe descriptors `r` and `w` to this child process.
        let reader = unsafe { fs::File::from_raw_fd(r) };
        let writer = unsafe { fs::File::from_raw_fd(w) };
        (Box::new(reader), Box::new(writer))
    }
    #[cfg(not(unix))]
    {
        let addr = std::env::var("TEAR_CHANNEL_ADDR").expect("TEAR_CHANNEL_ADDR set");
        let stream = TcpStream::connect(&addr).expect("connect TEAR_CHANNEL_ADDR");
        let _ = stream.set_nodelay(true);
        let writer = stream.try_clone().expect("clone channel stream");
        (Box::new(stream), Box::new(writer))
    }
}

/// Child helper spawned via `current_exe() --exact child_helper --ignored --nocapture`.
/// Driven by `TEST_MODE` and `TEST_MARKER`.
#[test]
#[ignore]
fn child_helper() {
    let mode = std::env::var("TEST_MODE").expect("TEST_MODE");
    let marker = std::env::var("TEST_MARKER").ok().map(PathBuf::from);
    let (read_end, mut write_end) = open_child_channel();
    let mut reader = BufReader::new(read_end);
    let mut line = String::new();
    let mut hung_act_id: Option<u64> = None;

    match mode.as_str() {
        "graceful_host" | "late_frame_host" | "stuck_host" => loop {
            line.clear();
            let n = reader.read_line(&mut line).unwrap_or(0);
            if n == 0 {
                break;
            }
            let (id, req) = decode_request(line.as_bytes(), Limits::default()).expect("request");
            match req {
                Request::Open { .. } => {
                    let bytes = encode_reply(&Reply::quiet(id)).unwrap();
                    write_end.write_all(&bytes).unwrap();
                    write_end.flush().unwrap();
                }
                Request::Act { .. } => {
                    hung_act_id = Some(id);
                    if mode == "stuck_host" {
                        // Stop reading completely to simulate a deadlocked/busy-spinning host.
                        thread::sleep(Duration::from_secs(60));
                        break;
                    }
                    // Stay alive reading the channel so a timeout-triggered `close` arrives.
                }
                Request::Close => {
                    if mode == "late_frame_host" {
                        if let Some(act_id) = hung_act_id.take() {
                            // Send a stale reply for the timed-out act AND a malformed same-id
                            // frame; tear must ignore both and wait well past stop(50ms) for the
                            // real close reply.
                            let stale = encode_reply(&Reply::quiet(act_id)).unwrap();
                            write_end.write_all(&stale).unwrap();
                            let malformed_same_id = format!("{{\"id\":{id}}}\n");
                            write_end.write_all(malformed_same_id.as_bytes()).unwrap();
                            let bad_version = format!("{{\"v\":99,\"id\":{id},\"ok\":true}}\n");
                            write_end.write_all(bad_version.as_bytes()).unwrap();
                            write_end.flush().unwrap();
                            thread::sleep(Duration::from_millis(180));
                        }
                    }
                    if let Some(path) = &marker {
                        let content = if mode == "late_frame_host" {
                            "closed-after-late"
                        } else {
                            "closed"
                        };
                        fs::write(path, content).unwrap();
                    }
                    let bytes = encode_reply(&Reply::quiet(id)).unwrap();
                    write_end.write_all(&bytes).unwrap();
                    write_end.flush().unwrap();
                    break;
                }
                _ => {
                    let bytes = encode_reply(&Reply::quiet(id)).unwrap();
                    write_end.write_all(&bytes).unwrap();
                    write_end.flush().unwrap();
                }
            }
        },
        "graceful_driver" | "stuck_driver" => loop {
            line.clear();
            let n = reader.read_line(&mut line).unwrap_or(0);
            if n == 0 {
                break;
            }
            let (id, req) =
                decode_driver_request(line.as_bytes(), Limits::default()).expect("driver request");
            match req {
                DriverRequest::Open { .. } => {
                    let bytes = encode_driver_reply(&DriverReply::quiet(id)).unwrap();
                    write_end.write_all(&bytes).unwrap();
                    write_end.flush().unwrap();
                }
                DriverRequest::Choices { .. } | DriverRequest::Act { .. } => {
                    if mode == "stuck_driver" {
                        thread::sleep(Duration::from_secs(60));
                        break;
                    }
                }
                DriverRequest::Close => {
                    if let Some(path) = &marker {
                        fs::write(path, "driver-closed").unwrap();
                    }
                    let bytes = encode_driver_reply(&DriverReply::quiet(id)).unwrap();
                    write_end.write_all(&bytes).unwrap();
                    write_end.flush().unwrap();
                    break;
                }
                _ => {
                    let bytes = encode_driver_reply(&DriverReply::quiet(id)).unwrap();
                    write_end.write_all(&bytes).unwrap();
                    write_end.flush().unwrap();
                }
            }
        },
        other => panic!("unknown TEST_MODE: {other}"),
    }
}

fn helper_cmd(mode: &str, marker: &Path) -> HostCommand {
    HostCommand::new(std::env::current_exe().expect("current_exe"))
        .arg("--exact")
        .arg("child_helper")
        .arg("--ignored")
        .arg("--nocapture")
        .env("TEST_MODE", mode)
        .env("TEST_MARKER", marker.to_string_lossy())
        .ring2_only()
}

fn empty_world() -> World {
    World {
        step: 0,
        snapshots: BTreeMap::new(),
        calls: Vec::new(),
        events: Vec::new(),
        deliveries: Vec::new(),
        now_ns: EPOCH_NS,
    }
}

fn repo_root() -> &'static Path {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .unwrap()
        .parent()
        .unwrap()
}

fn bun_program() -> String {
    std::env::var("TEAR_BUN")
        .ok()
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| "bun".to_owned())
}

// A1: ProcessLink + LinkHost sends `close` on timeout, waits for its reply (exiting early
// without sleeping the full 1s grace period), and kills/retires the host.
#[test]
fn process_link_sends_close_and_waits_for_reply_before_killing() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("marker.txt");
    let mut host =
        LinkHost::<ProcessLink>::new(ProcessLink::new(helper_cmd("graceful_host", &marker)))
            .with_call_timeout(Duration::from_millis(150))
            .with_first_open_timeout(Duration::from_secs(5));

    match host.answer(Need::Open {
        test: "t".into(),
        seed: 1,
        bug: None,
        services: vec![],
    }) {
        AdapterReply::Opened(Ok(_)) => {}
        _ => panic!("expected Opened(Ok)"),
    }

    let started = Instant::now();
    let err = match host.answer(Need::Act {
        action: json!({"op": "hang"}),
        schedules: StepSchedules::default(),
    }) {
        AdapterReply::Acted(Err(e)) => e,
        _ => panic!("expected Acted(Err)"),
    };
    let elapsed = started.elapsed();

    assert!(
        err.message().contains("host timed out after"),
        "unexpected error: {}",
        err.message()
    );
    assert_eq!(
        fs::read_to_string(&marker).expect("close hook must write marker"),
        "closed"
    );
    assert!(
        !host.link().running(),
        "timed-out host must be terminated and not reused"
    );
    assert!(
        elapsed < Duration::from_millis(950),
        "should return promptly once close replies, took {elapsed:?}"
    );
}

// A2: Late reply for the timed-out act is ignored while waiting for close's reply id.
#[test]
fn process_link_ignores_late_frame_and_waits_for_close_reply() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("marker.txt");
    let mut host =
        LinkHost::<ProcessLink>::new(ProcessLink::new(helper_cmd("late_frame_host", &marker)))
            .with_call_timeout(Duration::from_millis(150))
            .with_first_open_timeout(Duration::from_secs(5));

    match host.answer(Need::Open {
        test: "t".into(),
        seed: 1,
        bug: None,
        services: vec![],
    }) {
        AdapterReply::Opened(Ok(_)) => {}
        _ => panic!("expected Opened(Ok)"),
    }

    let started = Instant::now();
    let err = match host.answer(Need::Act {
        action: json!({"op": "hang"}),
        schedules: StepSchedules::default(),
    }) {
        AdapterReply::Acted(Err(e)) => e,
        _ => panic!("expected Acted(Err)"),
    };
    let elapsed = started.elapsed();

    assert!(
        err.message().contains("host timed out after"),
        "unexpected error: {}",
        err.message()
    );
    assert_eq!(
        fs::read_to_string(&marker).expect("close must complete even after late frame"),
        "closed-after-late"
    );
    assert!(!host.link().running());
    assert!(
        elapsed >= Duration::from_millis(300) && elapsed < Duration::from_millis(950),
        "must wait past stale/malformed frames (150ms + 180ms) and exit once real close replies, took {elapsed:?}"
    );
}

// B1: An unresponsive host that ignores `close` is force-killed after the ~1s grace period.
#[test]
fn process_link_kills_unresponsive_host_after_grace_period() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("marker.txt");
    let mut host =
        LinkHost::<ProcessLink>::new(ProcessLink::new(helper_cmd("stuck_host", &marker)))
            .with_call_timeout(Duration::from_millis(150))
            .with_first_open_timeout(Duration::from_secs(5));

    match host.answer(Need::Open {
        test: "t".into(),
        seed: 1,
        bug: None,
        services: vec![],
    }) {
        AdapterReply::Opened(Ok(_)) => {}
        _ => panic!("expected Opened(Ok)"),
    }

    let started = Instant::now();
    let err = match host.answer(Need::Act {
        action: json!({"op": "hang"}),
        schedules: StepSchedules::default(),
    }) {
        AdapterReply::Acted(Err(e)) => e,
        _ => panic!("expected Acted(Err)"),
    };
    let elapsed = started.elapsed();

    assert!(
        err.message().contains("host timed out after"),
        "unexpected error: {}",
        err.message()
    );
    assert!(!marker.exists());
    assert!(!host.link().running());
    assert!(
        elapsed >= Duration::from_millis(950) && elapsed < Duration::from_secs(5),
        "expected ~150ms timeout + ~1s grace before force-kill, took {elapsed:?}"
    );
}

// A3: SystemHosts sends `close` with a grace period on host timeout.
#[test]
fn system_hosts_sends_close_on_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("sys_marker.txt");
    let spec = SystemHostSpec {
        name: "app".into(),
        nodes: vec!["app".into()],
        command: helper_cmd("graceful_host", &marker),
        max_trials: None,
    };
    let mut hosts = SystemHosts::new(vec![spec], ["app"], dir.path())
        .with_timeouts(Duration::from_millis(150), Duration::from_secs(5));

    hosts
        .answer(SystemNeed::Open {
            host: "app".into(),
            seed: 1,
            now_ns: EPOCH_NS,
            nodes: vec!["app".into()],
            bug: None,
        })
        .expect("system host open");

    let started = Instant::now();
    let err = hosts
        .answer(SystemNeed::Act {
            id: 1,
            node: "app".into(),
            action: Value::String("hang".into()),
            now_ns: EPOCH_NS,
            schedules: BTreeMap::new(),
        })
        .expect_err("system host act must time out");
    let elapsed = started.elapsed();

    assert!(
        err.contains("host timed out after"),
        "unexpected err: {err}"
    );
    assert_eq!(
        fs::read_to_string(&marker).expect("system host must run close on timeout"),
        "closed"
    );
    assert!(
        elapsed < Duration::from_millis(950),
        "system host should exit promptly on close reply, took {elapsed:?}"
    );
}

// B2: SystemHosts kills an unresponsive host after the ~1s grace period.
#[test]
fn system_hosts_kills_unresponsive_host_after_grace() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("sys_stuck.txt");
    let spec = SystemHostSpec {
        name: "app".into(),
        nodes: vec!["app".into()],
        command: helper_cmd("stuck_host", &marker),
        max_trials: None,
    };
    let mut hosts = SystemHosts::new(vec![spec], ["app"], dir.path())
        .with_timeouts(Duration::from_millis(150), Duration::from_secs(5));

    hosts
        .answer(SystemNeed::Open {
            host: "app".into(),
            seed: 1,
            now_ns: EPOCH_NS,
            nodes: vec!["app".into()],
            bug: None,
        })
        .expect("system host open");

    let started = Instant::now();
    let err = hosts
        .answer(SystemNeed::Act {
            id: 1,
            node: "app".into(),
            action: Value::String("hang".into()),
            now_ns: EPOCH_NS,
            schedules: BTreeMap::new(),
        })
        .expect_err("stuck system host act must time out");
    let elapsed = started.elapsed();

    assert!(
        err.contains("host timed out after"),
        "unexpected err: {err}"
    );
    assert!(!marker.exists());
    assert!(
        elapsed >= Duration::from_millis(950) && elapsed < Duration::from_secs(5),
        "expected ~1s grace before killing stuck system host, took {elapsed:?}"
    );
}

// A4: DriverProcess sends `close` with a grace period on timeout.
#[test]
fn driver_process_sends_close_on_timeout() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("driver_marker.txt");
    let mut driver = DriverProcess::new(helper_cmd("graceful_driver", &marker))
        .with_call_timeout(Duration::from_secs(5));

    driver
        .answer(SystemNeed::DriverOpen { seed: 1, bug: None })
        .expect("driver open");
    driver.set_call_timeout(Duration::from_millis(150));

    let started = Instant::now();
    let err = driver
        .answer(SystemNeed::DriverChoices {
            world: empty_world(),
        })
        .expect_err("driver choices must time out");
    let elapsed = started.elapsed();

    assert!(
        err.contains("host timed out after"),
        "unexpected err: {err}"
    );
    assert_eq!(
        fs::read_to_string(&marker).expect("driver must receive close on timeout"),
        "driver-closed"
    );
    assert!(
        elapsed < Duration::from_millis(950),
        "driver should exit promptly on close reply, took {elapsed:?}"
    );
}

// B3: DriverProcess kills an unresponsive driver after the ~1s grace period.
#[test]
fn driver_process_kills_unresponsive_driver_after_grace() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("driver_stuck.txt");
    let mut driver = DriverProcess::new(helper_cmd("stuck_driver", &marker))
        .with_call_timeout(Duration::from_secs(5));

    driver
        .answer(SystemNeed::DriverOpen { seed: 1, bug: None })
        .expect("driver open");
    driver.set_call_timeout(Duration::from_millis(150));

    let started = Instant::now();
    let err = driver
        .answer(SystemNeed::DriverChoices {
            world: empty_world(),
        })
        .expect_err("stuck driver must time out");
    let elapsed = started.elapsed();

    assert!(
        err.contains("host timed out after"),
        "unexpected err: {err}"
    );
    assert!(!marker.exists());
    assert!(
        elapsed >= Duration::from_millis(950) && elapsed < Duration::from_secs(5),
        "expected ~1s grace before killing stuck driver, took {elapsed:?}"
    );
}

// C1: SocketLink (loopback TCP) sends `close`, ignores stale and malformed same-id frames,
// waits for a valid close reply, then hangs up.
#[test]
fn socket_link_sends_close_and_ignores_late_frame_on_timeout() {
    let link = SocketLink::listen_addr("127.0.0.1:0".parse().unwrap())
        .unwrap()
        .accept_timeout(Duration::from_secs(5));
    let addr = link.local_addr().unwrap();
    let hello = encode_hello(&Hello::host("main").with_token(link.token()));
    let (sent_tx, sent_rx) = mpsc::channel::<Instant>();

    let peer = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).expect("dial tear");
        let _ = stream.set_nodelay(true);
        stream.write_all(&hello).unwrap();
        stream.flush().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        let mut line = String::new();

        // 1. Open
        line.clear();
        reader.read_line(&mut line).unwrap();
        let (open_id, req) = decode_request(line.as_bytes(), Limits::default()).unwrap();
        assert!(matches!(req, Request::Open { .. }));
        stream
            .write_all(&encode_reply(&Reply::quiet(open_id)).unwrap())
            .unwrap();
        stream.flush().unwrap();

        // 2. Act (hang without replying yet)
        line.clear();
        reader.read_line(&mut line).unwrap();
        let (act_id, req) = decode_request(line.as_bytes(), Limits::default()).unwrap();
        assert!(matches!(req, Request::Act { .. }));

        // 3. Expect close with id = act_id + 1
        line.clear();
        let n = reader.read_line(&mut line).unwrap();
        assert!(n > 0, "expected close frame on timeout");
        let (close_id, req) = decode_request(line.as_bytes(), Limits::default()).unwrap();
        assert!(matches!(req, Request::Close));
        assert_eq!(close_id, act_id + 1);

        // Send a late reply for act_id and a malformed same-id frame first; tear must ignore
        // both and wait well past any immediate hang-up for the real close_id reply.
        stream
            .write_all(&encode_reply(&Reply::quiet(act_id)).unwrap())
            .unwrap();
        stream
            .write_all(format!("{{\"id\":{close_id}}}\n").as_bytes())
            .unwrap();
        stream.flush().unwrap();
        thread::sleep(Duration::from_millis(180));
        let close_sent_at = Instant::now();
        let _ = sent_tx.send(close_sent_at);
        stream
            .write_all(&encode_reply(&Reply::quiet(close_id)).unwrap())
            .unwrap();
        stream.flush().unwrap();
        // Keep the socket open until tear hangs up so EOF cannot masquerade as the close ACK.
        let mut drain = [0u8; 16];
        let _ = reader.read(&mut drain);
    });

    let mut host = LinkHost::<SocketLink>::new(link)
        .with_call_timeout(Duration::from_millis(150))
        .with_first_open_timeout(Duration::from_secs(5));
    match host.answer(Need::Open {
        test: "t".into(),
        seed: 1,
        bug: None,
        services: vec![],
    }) {
        AdapterReply::Opened(Ok(_)) => {}
        _ => panic!("expected Opened(Ok)"),
    }

    let started = Instant::now();
    let err = match host.answer(Need::Act {
        action: json!({"op": "hang"}),
        schedules: StepSchedules::default(),
    }) {
        AdapterReply::Acted(Err(e)) => e,
        _ => panic!("expected Acted(Err)"),
    };
    let returned_at = Instant::now();
    let elapsed = started.elapsed();

    let close_sent_at = sent_rx
        .recv_timeout(Duration::from_secs(1))
        .expect("peer must have sent close reply before Act returned");
    peer.join().unwrap();
    assert!(err.message().contains("host timed out after"));
    assert!(
        returned_at >= close_sent_at,
        "SocketLink must not return before the real close reply was sent"
    );
    assert!(!host.link().running(), "SocketLink must hang up on timeout");
    assert!(
        elapsed >= Duration::from_millis(300) && elapsed < Duration::from_millis(950),
        "SocketLink must wait past stale/malformed frames (150ms + 180ms) and exit promptly on close ACK, took {elapsed:?}"
    );
}

// C2: Request::Describe and Request::Close timeouts must NOT send a redundant extra `close`.
#[test]
fn describe_and_close_timeouts_do_not_send_extra_close() {
    // Describe timeout
    {
        let link = SocketLink::listen_addr("127.0.0.1:0".parse().unwrap())
            .unwrap()
            .accept_timeout(Duration::from_secs(5));
        let addr = link.local_addr().unwrap();
        let hello = encode_hello(&Hello::host("main").with_token(link.token()));
        let extra_frame = Arc::new(AtomicBool::new(false));
        let extra_peer = Arc::clone(&extra_frame);

        let peer = thread::spawn(move || {
            let mut stream = TcpStream::connect(addr).unwrap();
            stream.write_all(&hello).unwrap();
            stream.flush().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            reader.read_line(&mut line).unwrap();
            let (_, req) = decode_request(line.as_bytes(), Limits::default()).unwrap();
            assert!(matches!(req, Request::Describe));
            // Wait for EOF; tear should hang up directly without sending a `close` frame.
            line.clear();
            let n = reader.read_line(&mut line).unwrap_or(0);
            if n > 0 {
                extra_peer.store(true, Ordering::Release);
            }
        });

        let mut host =
            LinkHost::<SocketLink>::new(link).with_call_timeout(Duration::from_millis(120));
        let started = Instant::now();
        let err = match host.answer(Need::Describe) {
            AdapterReply::Described(Err(e)) => e,
            _ => panic!("expected Described(Err)"),
        };
        let elapsed = started.elapsed();
        peer.join().unwrap();
        assert!(err.message().contains("host timed out after"));
        assert!(
            !extra_frame.load(Ordering::Acquire),
            "describe timeout must not send close"
        );
        assert!(
            elapsed < Duration::from_millis(800),
            "describe timeout should not wait for close grace, took {elapsed:?}"
        );
    }

    // Close timeout
    {
        let link = SocketLink::listen_addr("127.0.0.1:0".parse().unwrap())
            .unwrap()
            .accept_timeout(Duration::from_secs(5));
        let addr = link.local_addr().unwrap();
        let hello = encode_hello(&Hello::host("main").with_token(link.token()));
        let extra_frame = Arc::new(AtomicBool::new(false));
        let extra_peer = Arc::clone(&extra_frame);

        let peer = thread::spawn(move || {
            let mut stream = TcpStream::connect(addr).unwrap();
            stream.write_all(&hello).unwrap();
            stream.flush().unwrap();
            let mut reader = BufReader::new(stream.try_clone().unwrap());
            let mut line = String::new();
            // Open
            reader.read_line(&mut line).unwrap();
            let (open_id, _) = decode_request(line.as_bytes(), Limits::default()).unwrap();
            stream
                .write_all(&encode_reply(&Reply::quiet(open_id)).unwrap())
                .unwrap();
            stream.flush().unwrap();
            // Close (hang)
            line.clear();
            reader.read_line(&mut line).unwrap();
            let (_, req) = decode_request(line.as_bytes(), Limits::default()).unwrap();
            assert!(matches!(req, Request::Close));
            // Tear must hang up without sending a second close frame.
            line.clear();
            let n = reader.read_line(&mut line).unwrap_or(0);
            if n > 0 {
                extra_peer.store(true, Ordering::Release);
            }
        });

        let mut host = LinkHost::<SocketLink>::new(link)
            .with_call_timeout(Duration::from_millis(120))
            .with_first_open_timeout(Duration::from_secs(5));
        match host.answer(Need::Open {
            test: "t".into(),
            seed: 1,
            bug: None,
            services: vec![],
        }) {
            AdapterReply::Opened(Ok(_)) => {}
            _ => panic!("expected Opened(Ok)"),
        }
        let started = Instant::now();
        let err = match host.answer(Need::Close) {
            AdapterReply::Done(Err(e)) => e,
            _ => panic!("expected Done(Err)"),
        };
        let elapsed = started.elapsed();
        peer.join().unwrap();
        assert!(err.contains("host timed out after"));
        assert!(
            !extra_frame.load(Ordering::Acquire),
            "close timeout must not send a second close"
        );
        assert!(
            elapsed < Duration::from_millis(800),
            "close timeout should not wait for another close grace, took {elapsed:?}"
        );
    }
}

// D: End-to-end real TypeScript/Bun host whose `act()` awaits a long timer/subprocess;
// when tear times out, the JS host preempts on `close`, runs `close()` to write the marker,
// and exits cleanly.
#[test]
fn js_host_runs_close_hook_on_timeout_end_to_end() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("js-close-marker.txt");
    let test_file = dir.path().join("hang.tear.ts");
    let mbt_index = repo_root()
        .join("mbt/typescript/src/index.ts")
        .to_string_lossy()
        .replace('\\', "/");
    let mbt_spec = serde_json::to_string(&mbt_index).unwrap();
    let source = format!(
        r#"import {{ writeFileSync }} from "node:fs";
import {{ choice, host, test }} from {mbt_spec};

const hangingHost = host<{{ timer?: ReturnType<typeof setTimeout> }}, string, string>({{
  open() {{
    return {{}};
  }},
  async act(app) {{
    await new Promise<void>((resolve) => {{
      app.timer = setTimeout(resolve, 30_000);
    }});
    return "done";
  }},
  async close(app) {{
    if (app.timer !== undefined) clearTimeout(app.timer);
    await new Promise<void>((resolve) => setTimeout(resolve, 120));
    const marker = process.env["TEAR_TEST_MARKER"];
    if (marker) writeFileSync(marker, "js-closed", "utf8");
  }},
}});

export default test<{{ app: string }}, undefined, {{ app: typeof hangingHost }}>({{
  id: "js-timeout-close",
  hosts: {{ app: hangingHost }},
  choices: () => [choice({{ app: "hang" }})],
}});
"#
    );
    fs::write(&test_file, source).unwrap();

    let cli = repo_root().join("mbt/typescript/src/cli.ts");
    let cmd = HostCommand::new(bun_program())
        .arg(cli.to_string_lossy())
        .arg("host")
        .arg(test_file.to_string_lossy())
        .env("TEAR_TEST_MARKER", marker.to_string_lossy())
        .ring2_only();

    let mut host = LinkHost::<ProcessLink>::new(ProcessLink::new(cmd))
        .with_call_timeout(Duration::from_millis(250))
        .with_first_open_timeout(Duration::from_secs(15));

    match host.answer(Need::Open {
        test: "js-timeout-close".into(),
        seed: 1,
        bug: None,
        services: vec![],
    }) {
        AdapterReply::Opened(Ok(_)) => {}
        _ => panic!("expected Opened(Ok)"),
    }

    let started = Instant::now();
    let err = match host.answer(Need::Act {
        action: json!({ "app": "hang" }),
        schedules: StepSchedules::default(),
    }) {
        AdapterReply::Acted(Err(e)) => e,
        _ => panic!("expected Acted(Err)"),
    };
    let elapsed = started.elapsed();

    assert!(
        err.message().contains("host timed out after"),
        "unexpected error: {}",
        err.message()
    );
    assert_eq!(
        fs::read_to_string(&marker).expect("JS host close() must run on timeout"),
        "js-closed"
    );
    assert!(!host.link().running());
    assert!(
        elapsed >= Duration::from_millis(340) && elapsed < Duration::from_millis(1200),
        "expected 250ms timeout + ~120ms async JS close() ACK without full 1s wait, took {elapsed:?}"
    );
}

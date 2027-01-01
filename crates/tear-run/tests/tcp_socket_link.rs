//! [`SocketLink`] over loopback TCP: the same host protocol, hello and framing as over a Unix
//! socket, so a mobile host, an emulator reached through `adb reverse` or a tunnelled process can
//! dial in. `--listen` values are parsed here too.

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Write};
use std::net::{SocketAddr, TcpListener, TcpStream};
use std::thread;
use std::time::Duration;
use tear_protocol::{
    decode_reassembled_request, encode_chunked_frame, encode_hello, encode_reply, ErrorKind,
    FailureWire, FrameReassembler, Hello, Limits, Reply, ReplyOutcome, Request, TestInfo,
};
use tear_run::test::{BatchConfig, SingleTest};
use tear_run::{parse_listen_target, HostLink, ListenTarget, SocketLink};

fn loopback() -> SocketAddr {
    "127.0.0.1:0".parse().unwrap()
}

fn tcp(raw: &str) -> SocketAddr {
    match parse_listen_target(raw).expect(raw) {
        ListenTarget::Tcp(addr) => addr,
        #[cfg(unix)]
        ListenTarget::Unix(path) => panic!("{raw} parsed as the path {}", path.display()),
    }
}

/// The hello a host dials `link` with: its name and the run's token, which the listener checks.
fn hello(link: &SocketLink, name: &str) -> Vec<u8> {
    encode_hello(&Hello::host(name).with_token(link.token()))
}

#[test]
fn parse_listen_target_accepts_loopback_addresses() {
    assert_eq!(tcp("127.0.0.1:0"), "127.0.0.1:0".parse().unwrap());
    assert_eq!(
        tcp("tcp://127.0.0.1:8080"),
        "127.0.0.1:8080".parse().unwrap()
    );
    assert_eq!(
        tcp("tcp://127.0.0.1:8080/"),
        "127.0.0.1:8080".parse().unwrap()
    );
    assert_eq!(tcp(" 127.0.0.1:7 "), "127.0.0.1:7".parse().unwrap());
    assert_eq!(tcp("[::1]:0"), "[::1]:0".parse().unwrap());
    assert_eq!(tcp("tcp://[::1]:54321"), "[::1]:54321".parse().unwrap());
    // localhost binds v4: a host that dials the printed literal always finds it.
    assert_eq!(tcp("localhost:0"), "127.0.0.1:0".parse().unwrap());
    assert_eq!(tcp("localhost:9000"), "127.0.0.1:9000".parse().unwrap());
}

#[test]
fn parse_listen_target_refuses_non_loopback_addresses() {
    for raw in [
        "0.0.0.0:9000",
        "192.168.1.1:9000",
        "example.com:80",
        "tcp://0.0.0.0:1",
        "tcp://D:1234",
        "[::]:1",
    ] {
        let err = parse_listen_target(raw).expect_err(raw);
        assert!(
            err.contains("--listen TCP only binds loopback addresses"),
            "{raw}: {err}"
        );
        assert!(err.contains("adb reverse"), "{raw}: {err}");
    }
    for raw in ["127.0.0.1:99999", "localhost:70000"] {
        let err = parse_listen_target(raw).expect_err(raw);
        assert!(err.contains("not a TCP port"), "{raw}: {err}");
    }
    for raw in ["", "tcp://", "127.0.0.1", "localhost", "[::1]"] {
        assert!(
            parse_listen_target(raw).is_err(),
            "{raw:?} is not a listen target"
        );
    }
}

#[test]
fn parse_listen_target_treats_windows_paths_and_drive_prefixes_as_paths() {
    for path in [
        r"D:\tmp\tear:1",
        r"C:\Users\me\a:1234",
        r"dir\tear:1",
        "D:tear:1",
        "D:1234",
        "D:99999",
        "d:1234",
        "a:1234",
        ".tear:1",
    ] {
        #[cfg(unix)]
        assert_eq!(
            parse_listen_target(path).unwrap(),
            ListenTarget::Unix(path.into()),
            "{path}"
        );
        #[cfg(not(unix))]
        {
            let err = parse_listen_target(path).expect_err(path);
            assert!(
                err.contains("on this platform needs a loopback TCP address"),
                "{path}: {err}"
            );
            assert!(
                !err.contains("only binds loopback addresses") && !err.contains("not a TCP port"),
                "{path}: {err}"
            );
        }
    }
}

#[cfg(unix)]
#[test]
fn parse_listen_target_takes_a_path_where_unix_sockets_exist() {
    assert_eq!(
        parse_listen_target("/tmp/tear.sock").unwrap(),
        ListenTarget::Unix("/tmp/tear.sock".into())
    );
    assert_eq!(
        parse_listen_target("./relative.sock").unwrap(),
        ListenTarget::Unix("./relative.sock".into())
    );
    // A colon in a path's file name is not a host:port.
    assert_eq!(
        parse_listen_target("/tmp/a:b.sock").unwrap(),
        ListenTarget::Unix("/tmp/a:b.sock".into())
    );
    // Nor is a path whose file name ends in :digits: it has a path separator, so it is a path.
    for path in ["/tmp/a:1234", "./a:1", "../a:1", "~/tear:1"] {
        assert_eq!(
            parse_listen_target(path).unwrap(),
            ListenTarget::Unix(path.into()),
            "{path}"
        );
    }
}

#[cfg(unix)]
#[test]
fn a_unix_socket_path_ending_in_digits_binds() {
    let dir = tempfile::tempdir().unwrap();
    for name in ["tear:1", "a:1234"] {
        let path = dir.path().join(name);
        let mut link = SocketLink::listen_on(&path.display().to_string())
            .unwrap_or_else(|e| panic!("{}: {e}", path.display()));
        assert_eq!(link.path(), Some(path.as_path()));
        // A host that dials the same string is taken, so the path really is the listener.
        let hello = hello(&link, "main");
        let dial = path.clone();
        let host = thread::spawn(move || {
            let mut stream = std::os::unix::net::UnixStream::connect(&dial).unwrap();
            stream.write_all(&hello).unwrap();
            stream
        });
        link.start(0, None).expect("the host is taken");
        drop(host.join().unwrap());
    }
}

#[test]
fn listen_on_dispatches_and_reports_the_bound_address() {
    let link = SocketLink::listen_on("tcp://127.0.0.1:0").expect("listens on TCP");
    let addr = link.local_addr().expect("a TCP listener has an address");
    assert_ne!(addr.port(), 0, "port 0 resolved to the kernel's");
    assert_eq!(link.display_addr(), addr.to_string());
    let err = SocketLink::listen_on("0.0.0.0:9000")
        .err()
        .expect("a non-loopback address is refused");
    assert!(err.contains("loopback"), "{err}");
}

#[test]
fn a_tcp_connection_has_nodelay_before_the_hello_is_read() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_secs(5));
    let addr = link.local_addr().unwrap();
    let hello = hello(&link, "main");
    let host = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).expect("the host dials tear");
        stream.set_nodelay(true).unwrap();
        stream.write_all(&hello).unwrap();
        stream.flush().unwrap();
        stream
    });
    link.start(0, None).expect("the host is taken");
    assert_eq!(link.nodelay(), Some(true), "TCP_NODELAY is set on accept");
    assert_eq!(link.accepted(), 1);
    drop(host.join().unwrap());
}

/// The wrong-named peer is the only one connected when the listener starts, and it is still
/// refused: without `expect_host` it would be taken and every frame would go to it. It must be
/// given no request, and the request sent on the connection named `main` is the one tear reads.
#[test]
fn a_host_with_the_wrong_name_is_refused_and_the_named_one_taken() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .expect_host("main")
        .accept_timeout(Duration::from_secs(5));
    let addr = link.local_addr().unwrap();
    let (wrong_dialed, wrong_is_dialed) = std::sync::mpsc::channel();
    let wrong_hello = hello(&link, "other");
    let wrong = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.write_all(&wrong_hello).unwrap();
        stream.flush().unwrap();
        wrong_dialed.send(()).unwrap();
        // Anything tear sends this peer was meant for someone else.
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut line = Vec::new();
        let _ = BufReader::new(stream).read_until(b'\n', &mut line);
        String::from_utf8_lossy(&line).into_owned()
    });
    wrong_is_dialed
        .recv_timeout(Duration::from_secs(5))
        .expect("the wrong-named host dials first");
    // Let the listener see and refuse this connection before the right host dials.
    thread::sleep(Duration::from_millis(200));
    let good_hello = hello(&link, "main");
    let good = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.write_all(&good_hello).unwrap();
        stream.flush().unwrap();
        stream
    });
    link.start(0, None).expect("the named host is taken");
    assert_eq!(link.accepted(), 1, "only the named host counts");
    let refusal = link.last_refusal().unwrap_or_default();
    assert!(refusal.contains("expected \"main\""), "{refusal}");
    // The frames go to the host that was named, not the one that dialed first.
    let mut good = good.join().unwrap();
    good.write_all(b"{\"op\":\"describe\"}\n").unwrap();
    good.flush().unwrap();
    let got = link
        .recv(Duration::from_secs(2))
        .expect("the named host's frame");
    assert_eq!(got, b"{\"op\":\"describe\"}\n");
    let from_wrong = wrong.join().unwrap();
    assert!(
        from_wrong.is_empty(),
        "the refused host was sent {from_wrong:?}"
    );
}

/// A process on this machine can dial first; a hello without the run's token must be refused,
/// and nothing may be read from that connection.
#[test]
fn a_hello_without_the_run_token_is_refused() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_millis(600));
    let addr = link.local_addr().unwrap();
    let host = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .write_all(&encode_hello(&Hello::host("main")))
            .unwrap();
        stream.flush().unwrap();
        stream
    });
    let err = link
        .start(0, None)
        .expect_err("a hello without the token is refused");
    assert!(err.contains("no host dialed"), "{err}");
    let refusal = link.last_refusal().unwrap_or_default();
    assert!(
        refusal.contains("without the run's token"),
        "the token is what refused it: {refusal}"
    );
    assert_eq!(link.accepted(), 0);
    drop(host.join().unwrap());
}

/// The forged client dials first and the wrong-token client second, as a local scanner would;
/// neither is taken, neither is sent anything, and the host that has the token is.
#[test]
fn a_wrong_token_is_refused_and_the_right_one_taken() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_secs(5));
    let addr = link.local_addr().unwrap();
    let (forged_dialed, forged_is_dialed) = std::sync::mpsc::channel();
    let forged = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream
            .write_all(&encode_hello(&Hello::host("main")))
            .unwrap();
        stream.flush().unwrap();
        forged_dialed.send(()).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut line = Vec::new();
        let _ = BufReader::new(stream).read_until(b'\n', &mut line);
        String::from_utf8_lossy(&line).into_owned()
    });
    forged_is_dialed
        .recv_timeout(Duration::from_secs(5))
        .expect("the forged client dials first");
    thread::sleep(Duration::from_millis(200));

    let mut wrong: String = "0".repeat(32);
    if wrong == link.token() {
        wrong = "1".repeat(32);
    }
    let wrong_hello = encode_hello(&Hello::host("main").with_token(wrong));
    let (wrong_dialed, wrong_is_dialed) = std::sync::mpsc::channel();
    let wrong = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.write_all(&wrong_hello).unwrap();
        stream.flush().unwrap();
        wrong_dialed.send(()).unwrap();
        stream
            .set_read_timeout(Some(Duration::from_secs(3)))
            .unwrap();
        let mut line = Vec::new();
        let _ = BufReader::new(stream).read_until(b'\n', &mut line);
        String::from_utf8_lossy(&line).into_owned()
    });
    wrong_is_dialed
        .recv_timeout(Duration::from_secs(5))
        .expect("the wrong-token client dials second");
    thread::sleep(Duration::from_millis(200));

    let good_hello = hello(&link, "main");
    let good = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.write_all(&good_hello).unwrap();
        stream.flush().unwrap();
        stream
    });
    link.start(0, None)
        .expect("the host with the token is taken");
    assert_eq!(link.accepted(), 1, "only the host with the token counts");
    let refusal = link.last_refusal().unwrap_or_default();
    assert!(refusal.contains("wrong token"), "{refusal}");

    let mut good = good.join().unwrap();
    good.write_all(b"{\"op\":\"describe\"}\n").unwrap();
    good.flush().unwrap();
    let got = link
        .recv(Duration::from_secs(2))
        .expect("the authenticated host's frame");
    assert_eq!(got, b"{\"op\":\"describe\"}\n");
    let from_forged = forged.join().unwrap();
    let from_wrong = wrong.join().unwrap();
    assert!(
        from_forged.is_empty() && from_wrong.is_empty(),
        "a refused host was sent {from_forged:?} / {from_wrong:?}"
    );
}

#[test]
fn a_connection_that_never_says_hello_times_out() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_millis(400));
    let addr = link.local_addr().unwrap();
    let host = thread::spawn(move || {
        let stream = TcpStream::connect(addr).unwrap();
        thread::sleep(Duration::from_millis(700));
        drop(stream);
    });
    let err = link.start(0, None).expect_err("no hello is refused");
    assert!(err.contains("no host dialed"), "{err}");
    assert_eq!(link.accepted(), 0);
    host.join().unwrap();
}

#[test]
fn a_hello_for_another_protocol_version_is_refused() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_millis(400));
    let addr = link.local_addr().unwrap();
    let token = link.token().to_owned();
    let host = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        let hello = Hello {
            v: 3,
            hello: "host".to_owned(),
            name: "main".to_owned(),
            token: Some(token),
        };
        stream.write_all(&encode_hello(&hello)).unwrap();
        stream.flush().unwrap();
        thread::sleep(Duration::from_millis(700));
        drop(stream);
    });
    let err = link.start(0, None).expect_err("a v3 hello is refused");
    assert!(err.contains("no host dialed"), "{err}");
    assert_eq!(link.accepted(), 0);
    host.join().unwrap();
}

#[test]
fn frames_sent_before_the_hello_is_answered_are_refused() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_millis(400));
    let addr = link.local_addr().unwrap();
    let mut bytes = hello(&link, "main");
    bytes.extend_from_slice(b"{\"op\":\"describe\"}\n");
    let host = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.set_nodelay(true).unwrap();
        stream.write_all(&bytes).unwrap();
        stream.flush().unwrap();
        thread::sleep(Duration::from_millis(700));
        drop(stream);
    });
    let err = link.start(0, None).expect_err("early frames are refused");
    assert!(err.contains("no host dialed"), "{err}");
    assert_eq!(link.accepted(), 0);
    host.join().unwrap();
}

/// A 70 KiB first line is refused for being too long, not merely for failing to parse: the
/// reason is asserted, because without the limit the same "no host dialed" follows a decode
/// error when the peer closes.
#[test]
fn a_hello_line_over_64_kib_is_refused() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_millis(600));
    let addr = link.local_addr().unwrap();
    let host = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.set_nodelay(true).unwrap();
        stream.write_all(&vec![b'x'; 70_000]).unwrap();
        stream.flush().unwrap();
        thread::sleep(Duration::from_millis(900));
        drop(stream);
    });
    let err = link
        .start(0, None)
        .expect_err("an oversized hello is refused");
    assert!(err.contains("no host dialed"), "{err}");
    let refusal = link.last_refusal().unwrap_or_default();
    assert!(
        refusal.contains("exceeds 64 KiB"),
        "the line limit is what refused it: {refusal}"
    );
    assert_eq!(link.accepted(), 0);
    host.join().unwrap();
}

#[test]
fn a_frame_over_the_chunk_limit_reassembles_over_tcp() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_secs(5));
    let addr = link.local_addr().unwrap();
    let limits = Limits::default();
    let frame = format!("{{\"v\":4,\"blob\":\"{}\"}}", "z".repeat(1_400_000)).into_bytes();
    assert!(frame.len() > limits.max_frame_bytes);
    let expected = frame.clone();
    let hello = hello(&link, "main");
    let host = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.set_nodelay(true).unwrap();
        stream.write_all(&hello).unwrap();
        stream.flush().unwrap();
        let chunks = encode_chunked_frame(&frame, 7, limits).expect("chunks");
        assert!(chunks.len() > 1, "the frame is split into chunks");
        for chunk in chunks {
            assert!(chunk.len() <= limits.max_frame_bytes);
            stream.write_all(&chunk).unwrap();
        }
        stream.flush().unwrap();
        stream
    });
    link.start(0, None).expect("the host is taken");
    let got = link.recv(Duration::from_secs(10)).expect("the frame");
    assert_eq!(got, expected, "the reassembled frame is byte-identical");
    drop(host.join().unwrap());
}

#[test]
fn a_host_that_hangs_up_is_reported_and_the_next_one_dials_in() {
    let mut link = SocketLink::listen_addr(loopback())
        .expect("listens")
        .accept_timeout(Duration::from_secs(5));
    let addr = link.local_addr().unwrap();
    let first_hello = hello(&link, "main");
    let first = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.write_all(&first_hello).unwrap();
        stream.flush().unwrap();
        stream
    });
    link.start(0, None).expect("the first host is taken");
    drop(first.join().unwrap());
    let err = link
        .recv(Duration::from_secs(5))
        .expect_err("a closed host is reported");
    assert!(err.contains("hung up before replying"), "{err}");
    assert!(!link.running(), "the link notices the hang-up");

    let second_hello = hello(&link, "main");
    let second = thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).unwrap();
        stream.write_all(&second_hello).unwrap();
        stream.flush().unwrap();
        stream
    });
    link.start(1, None).expect("the next host dials in");
    assert_eq!(link.accepted(), 2, "both dial-ins are counted");
    drop(second.join().unwrap());
}

#[test]
fn dropping_a_tcp_link_frees_its_port() {
    let link = SocketLink::listen_addr(loopback()).expect("listens");
    let addr = link.local_addr().unwrap();
    drop(link);
    TcpListener::bind(addr).expect("the port is free again");
}

fn raw(value: Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(&value).unwrap()
}

fn counter_info() -> Value {
    serde_json::to_value(TestInfo {
        id: "counter".to_owned(),
        description: Some("a counter whose planted bug skips a count".to_owned()),
        max_steps: Some(16),
        bug: Some("skip".to_owned()),
        services: None,
        hosts: vec!["app".to_owned()],
        concurrency: None,
        allow_pending: None,
        processes: None,
        cover: None,
    })
    .unwrap()
}

fn failed_count(promised: u64, n: u64) -> Reply {
    let message = format!("{promised} != {n}");
    let failure = FailureWire {
        name: Some("count-agrees".to_owned()),
        message: message.clone(),
        expected: Some(raw(json!(promised))),
        observed: Some(raw(json!(n))),
        pattern: None,
        known_bug: false,
        issue: None,
    };
    let mut reply = Reply::quiet(0);
    reply.outcome = ReplyOutcome::Failed(tear_protocol::ReplyError {
        kind: ErrorKind::Assert,
        message,
        stack: None,
        phase: None,
        failure: Some(failure),
    });
    reply
}

/// A minimal counter host that dials a TCP listener and serves it until the link hangs up: the
/// same protocol v4 frames the fixture host speaks, with the "skip" planted bug on request.
fn serve_counter(addr: SocketAddr, token: &str) -> thread::JoinHandle<()> {
    let hello = Hello::host("main").with_token(token);
    thread::spawn(move || {
        let mut stream = TcpStream::connect(addr).expect("the host dials tear");
        stream.set_nodelay(true).unwrap();
        stream.write_all(&encode_hello(&hello)).unwrap();
        stream.flush().unwrap();
        let read = stream.try_clone().unwrap();
        let mut input = BufReader::new(read);
        let limits = Limits::default();
        let mut reassembler = FrameReassembler::with_default_cap(limits);
        let mut bug: Option<String> = None;
        let mut promised = 0u64;
        let mut n = 0u64;
        let mut line = String::new();
        loop {
            line.clear();
            match input.read_line(&mut line) {
                Ok(0) | Err(_) => break,
                Ok(_) => {}
            }
            if line.trim().is_empty() {
                continue;
            }
            let Some(frame) = reassembler.push_line(line.as_bytes()).expect("a frame") else {
                continue;
            };
            let (id, request) = decode_reassembled_request(&frame, limits).expect("a request");
            let mut reply = match request {
                Request::Describe => {
                    let mut reply = Reply::quiet(id);
                    reply.outcome = ReplyOutcome::Result(raw(json!({ "tests": [counter_info()] })));
                    reply
                }
                Request::Open { bug: want, .. } => {
                    bug = want;
                    promised = 0;
                    n = 0;
                    Reply::quiet(id)
                }
                Request::Choices { .. } => {
                    let choices: Vec<Value> = if promised >= 4 {
                        Vec::new()
                    } else {
                        vec![
                            json!({ "action": { "kind": "inc" } }),
                            json!({ "weight": 6, "action": { "kind": "noop" } }),
                        ]
                    };
                    let mut reply = Reply::quiet(id);
                    reply.outcome = ReplyOutcome::Result(raw(json!({ "choices": choices })));
                    reply
                }
                Request::Act { action, .. } => {
                    let action: Value = serde_json::from_str(action.get()).unwrap();
                    if action["kind"] == "inc" {
                        promised += 1;
                        if bug.as_deref() == Some("skip") && n == 2 {
                            n += 2;
                        } else {
                            n += 1;
                        }
                    }
                    let mut reply = Reply::quiet(id);
                    reply.outcome = ReplyOutcome::Result(raw(json!(n)));
                    reply
                }
                Request::Check { .. } => {
                    if n == promised {
                        Reply::quiet(id)
                    } else {
                        failed_count(promised, n)
                    }
                }
                Request::Settle { .. } => {
                    let mut reply = Reply::quiet(id);
                    reply.outcome = ReplyOutcome::Result(raw(json!(n)));
                    reply
                }
                Request::Reply { .. } | Request::Turn { .. } | Request::Evict { .. } => {
                    Reply::quiet(id)
                }
                Request::Close => Reply::quiet(id),
            };
            reply.id = id;
            let encoded = encode_reply(&reply).expect("a reply");
            for chunk in encode_chunked_frame(&encoded, id, limits).expect("chunked reply") {
                stream.write_all(&chunk).unwrap();
            }
            stream.flush().unwrap();
        }
    })
}

fn counter_batch(bug: Option<&str>) -> BatchConfig<'static> {
    BatchConfig {
        test: Some("counter".to_owned()),
        seed: 7,
        runs: 40,
        max_steps: 12,
        bug: bug.map(str::to_owned),
        ..BatchConfig::default()
    }
}

/// The same planted-bug run, replay and fixed run as over a Unix socket: one warm connection for
/// every trial, so the bug is still found, shrunk and replayed, and the fix passes.
#[test]
fn a_tcp_host_runs_batches_replays_and_shrinks_on_one_warm_connection() {
    let mut test = SingleTest::listen_addr(loopback()).expect("listens");
    let addr = test
        .host()
        .link()
        .local_addr()
        .expect("a TCP listener has an address");
    assert_ne!(addr.port(), 0);
    let token = test.host().link().token().to_owned();
    let host = serve_counter(addr, &token);

    let report = test.run(&counter_batch(Some("skip")));
    let failure = report.failure.clone().expect("the planted bug is found");
    assert_eq_operator(&failure.origin.operator);
    assert!(
        failure.steps.len() < failure.unshrunk_steps,
        "shrunk {} of {} steps",
        failure.steps.len(),
        failure.unshrunk_steps
    );
    assert!(!failure.replay_token.is_empty());

    let replay = test
        .replay(&counter_batch(Some("skip")), &failure.replay_token, true)
        .expect("the token replays");
    assert_eq!(
        replay.report.failure.map(|f| f.origin),
        Some(failure.origin),
        "the replay fails at the same assertion"
    );
    assert_eq!(replay.identical, Some(true), "both replays answered alike");

    let fixed = test.run(&counter_batch(None));
    assert!(fixed.is_ok(), "{:?}", fixed.failure);
    assert_eq!(
        test.host().link().accepted(),
        1,
        "every trial ran on the one connection the host dialed"
    );
    drop(test);
    host.join().expect("the host thread ends at the hang-up");
}

fn assert_eq_operator(operator: &str) {
    assert_eq!(operator, "assert:count-agrees");
}

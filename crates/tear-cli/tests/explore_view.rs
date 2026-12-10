#![cfg(unix)]
//! `tear view --explore` over HTTP and SSE: a single-host test's live tree (boot, expand,
//! rewind, a failure node) and a two-host system's.

mod support;

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::TcpStream;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};
use support::{fixtures, tear_bin, Project};

struct Server {
    child: Child,
    port: u16,
}

impl Server {
    fn spawn(project: &Path, args: &[&str]) -> Self {
        let mut child = Command::new(tear_bin())
            .args(args)
            .current_dir(project)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::inherit())
            .spawn()
            .expect("spawn tear view --explore");
        let stdout = child.stdout.take().expect("stdout piped");
        let mut reader = BufReader::new(stdout);
        let mut line = String::new();
        let deadline = Instant::now() + Duration::from_secs(60);
        let port = loop {
            line.clear();
            let n = reader.read_line(&mut line).expect("read server stdout");
            assert!(n > 0, "tear view --explore exited before printing a URL");
            if let Some(pos) = line.find("http://127.0.0.1:") {
                let rest = &line[pos + "http://127.0.0.1:".len()..];
                let digits: String = rest.chars().take_while(char::is_ascii_digit).collect();
                if let Ok(p) = digits.parse::<u16>() {
                    break p;
                }
            }
            assert!(
                Instant::now() < deadline,
                "timed out waiting for the URL, last line: {line:?}"
            );
        };
        std::thread::spawn(move || {
            let mut buf = String::new();
            while reader.read_line(&mut buf).unwrap_or(0) > 0 {
                buf.clear();
            }
        });
        Self { child, port }
    }

    fn stop(&mut self) {
        unsafe {
            libc::kill(self.child.id() as libc::pid_t, libc::SIGTERM);
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if self.child.try_wait().unwrap().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Server {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_none() {
            self.stop();
        }
    }
}

fn http_request(port: u16, method: &str, path: &str, body: Option<&Value>) -> (u16, String) {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect");
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    let body_bytes = body
        .map(|v| serde_json::to_vec(v).unwrap())
        .unwrap_or_default();
    let head = if body.is_some() {
        format!(
            "{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
            body_bytes.len()
        )
    } else {
        format!("{method} {path} HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")
    };
    stream.write_all(head.as_bytes()).unwrap();
    if !body_bytes.is_empty() {
        stream.write_all(&body_bytes).unwrap();
    }
    stream.flush().unwrap();
    let mut raw = Vec::new();
    stream.read_to_end(&mut raw).unwrap();
    let text = String::from_utf8_lossy(&raw).into_owned();
    let (head, rest) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
    let status: u16 = head
        .lines()
        .next()
        .and_then(|l| l.split_whitespace().nth(1))
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    (status, rest.to_owned())
}

fn get_json(port: u16, path: &str) -> (u16, Value) {
    let (status, body) = http_request(port, "GET", path, None);
    (status, serde_json::from_str(&body).unwrap_or(Value::Null))
}

fn post_json(port: u16, path: &str, body: &Value) -> (u16, Value) {
    let (status, body) = http_request(port, "POST", path, Some(body));
    let value = if body.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&body).unwrap_or(Value::Null)
    };
    (status, value)
}

fn wait_for<F>(port: u16, path: &str, timeout: Duration, pred: F) -> Value
where
    F: Fn(&Value) -> bool,
{
    let deadline = Instant::now() + timeout;
    loop {
        let (status, value) = get_json(port, path);
        assert_eq!(status, 200, "GET {path}: {value}");
        if pred(&value) {
            return value;
        }
        assert!(
            Instant::now() < deadline,
            "timed out on GET {path}; last: {value}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn wait_node<F>(port: u16, id: &str, timeout: Duration, pred: F) -> Value
where
    F: Fn(&Value) -> bool,
{
    let deadline = Instant::now() + timeout;
    loop {
        let (status, value) = get_json(port, &format!("/api/nodes/{id}"));
        if status == 200 && pred(&value) {
            return value;
        }
        assert!(
            Instant::now() < deadline,
            "timed out on node {id}; last: {value}"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

fn labels(node: &Value) -> Vec<String> {
    node["availableChoices"]
        .as_array()
        .map(|cs| {
            cs.iter()
                .map(|c| c["label"].as_str().unwrap_or("").to_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn choice_index(node: &Value, label_contains: &str) -> usize {
    node["availableChoices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["label"].as_str().unwrap_or("").contains(label_contains))
        .unwrap_or_else(|| panic!("no choice {label_contains} in {node}"))["index"]
        .as_u64()
        .unwrap() as usize
}

fn ready_future(view: &Value, want: usize) -> bool {
    view["jobs"].as_array().is_some_and(Vec::is_empty)
        && view["future"].as_array().is_some_and(|f| f.len() >= want)
}

/// Reads the SSE stream from `/api/events?after=<after>` until an event named `event` arrives.
fn sse_wait(port: u16, after: u64, event: &str) -> Value {
    let mut stream = TcpStream::connect(("127.0.0.1", port)).expect("connect SSE");
    stream
        .set_read_timeout(Some(Duration::from_secs(30)))
        .unwrap();
    write!(
        stream,
        "GET /api/events?after={after} HTTP/1.1\r\nHost: 127.0.0.1\r\nAccept: text/event-stream\r\n\r\n"
    )
    .unwrap();
    stream.flush().unwrap();
    let mut reader = BufReader::new(stream);
    let mut line = String::new();
    let mut kind = String::new();
    loop {
        line.clear();
        let n = reader.read_line(&mut line).expect("read SSE");
        assert!(n > 0, "SSE closed while waiting for {event}");
        let line = line.trim_end();
        if let Some(name) = line.strip_prefix("event: ") {
            kind = name.to_owned();
        } else if let Some(data) = line.strip_prefix("data: ") {
            if kind == event {
                return serde_json::from_str(data).unwrap_or(Value::Null);
            }
        }
    }
}

#[test]
fn a_single_host_test_boots_expands_rewinds_and_shows_a_failure() {
    let project = Project::new();
    project.install("explore.tear.ts", fixtures::EXPLORE);
    let server = Server::spawn(
        project.path(),
        &[
            "view",
            "--explore",
            "explore.tear.ts",
            "--depth",
            "2",
            "--branches",
            "2",
            "--seed",
            "1",
            "--no-open",
            "--port",
            "0",
        ],
    );
    let port = server.port;

    let (status, html) = http_request(port, "GET", "/", None);
    assert_eq!(status, 200);
    assert!(
        html.contains("window.__TEAR_EXPLORE__=true"),
        "the viewer is served in explore mode"
    );

    let view = wait_for(port, "/api/future", Duration::from_secs(60), |v| {
        ready_future(v, 2)
    });
    assert_eq!(view["tree"]["testId"], "explore-ts", "{view}");
    assert_eq!(view["tree"]["hosts"], json!(["host"]), "{view}");
    assert_eq!(view["tree"]["seed"], 1, "{view}");
    let root = view["present"]["nodeId"].as_str().unwrap().to_owned();
    assert_eq!(view["present"]["label"], "boot", "{view}");
    assert_eq!(view["present"]["state"], json!({ "count": 0 }), "{view}");
    assert_eq!(
        view["present"]["snapshot"],
        json!({ "host": { "count": 0 } }),
        "{view}"
    );
    assert_eq!(labels(&view["present"]), ["Inc", "Boom"], "{view}");
    assert_eq!(view["past"], json!([]), "{view}");

    // Expanding an exact choice returns its child immediately, and the child's path is the past.
    let (status, accepted) = post_json(
        port,
        "/api/expand",
        &json!({ "nodeId": root, "choiceIndex": 0 }),
    );
    assert_eq!(status, 200, "{accepted}");
    assert_eq!(accepted["status"], "ready", "{accepted}");
    let inc = accepted["childId"].as_str().unwrap().to_owned();
    let child = wait_for(
        port,
        &format!("/api/future?nodeId={inc}"),
        Duration::from_secs(30),
        |v| v["present"]["label"] == "Inc",
    );
    assert_eq!(child["past"].as_array().unwrap().len(), 1, "{child}");
    assert_eq!(child["present"]["depth"], 1, "{child}");
    assert_eq!(child["present"]["state"], json!({ "count": 1 }), "{child}");
    assert_eq!(
        child["present"]["snapshot"],
        json!({ "host": { "count": 1 } }),
        "{child}"
    );
    assert_eq!(
        child["present"]["stateDiff"][0]["path"], "host.count",
        "{child}"
    );

    // Rewinding to the root leaves nothing behind it and no state change.
    let (status, _) = post_json(port, "/api/present", &json!({ "nodeId": root }));
    assert_eq!(status, 204, "present is a hint");
    let rewound = wait_for(
        port,
        &format!("/api/future?nodeId={root}"),
        Duration::from_secs(10),
        |v| v["present"]["label"] == "boot",
    );
    assert_eq!(rewound["past"], json!([]), "{rewound}");
    assert_eq!(rewound["present"]["stateDiff"], json!([]), "{rewound}");

    // Boom ends the trial: a failed node with no choices.
    let (status, accepted) = post_json(
        port,
        "/api/expand",
        &json!({ "nodeId": root, "choiceIndex": 1 }),
    );
    assert_eq!(status, 200, "{accepted}");
    let boom = accepted["childId"].as_str().unwrap();
    let (status, failed) = get_json(port, &format!("/api/nodes/{boom}"));
    assert_eq!(status, 200);
    assert_eq!(failed["status"], "failed", "{failed}");
    assert_eq!(failed["failure"]["kind"], "error", "{failed}");
    assert_eq!(failed["failure"]["phase"], "act", "{failed}");
    assert_eq!(failed["availableChoices"], json!([]), "{failed}");
    assert!(
        failed["replayToken"]
            .as_str()
            .unwrap()
            .starts_with("tpbt1_"),
        "{failed}"
    );

    // SSE replays the tree's events: a failure carries its node and the failure itself, and node
    // events carry each explored state.
    let failure = sse_wait(port, 0, "failure");
    assert!(failure["nodeId"].is_string(), "{failure}");
    assert_eq!(failure["failure"]["kind"], "error", "{failure}");
    let (status, node) = get_json(
        port,
        &format!("/api/nodes/{}", failure["nodeId"].as_str().unwrap()),
    );
    assert_eq!(status, 200, "{node}");
    assert_eq!(node["status"], "failed", "{node}");

    let node = sse_wait(port, 0, "node");
    assert!(node["nodeId"].is_string(), "{node}");
    assert!(node["depth"].as_u64().is_some(), "{node}");

    // Unknown nodes and disabled actions are refused.
    let (status, _) = get_json(port, "/api/nodes/nope");
    assert_eq!(status, 404);
    let (status, error) = post_json(
        port,
        "/api/expand",
        &json!({ "nodeId": root, "action": { "op": "Nope" } }),
    );
    assert_eq!(status, 400, "{error}");
    assert_eq!(
        error["error"],
        "action is not an enabled choice at this state"
    );
}

#[test]
fn a_failed_expansion_announces_the_node_it_creates() {
    let project = Project::new();
    project.install("explore.tear.ts", fixtures::EXPLORE);
    let server = Server::spawn(
        project.path(),
        &[
            "view",
            "--explore",
            "explore.tear.ts",
            "--depth",
            "0",
            "--seed",
            "1",
            "--no-open",
            "--port",
            "0",
        ],
    );
    let port = server.port;
    let view = wait_for(port, "/api/future", Duration::from_secs(60), |v| {
        v["present"]["label"] == "boot"
    });
    let root = view["present"]["nodeId"].as_str().unwrap().to_owned();
    assert_eq!(labels(&view["present"]), ["Inc", "Boom"], "{view}");
    let boom = choice_index(&view["present"], "Boom");
    let (status, accepted) = post_json(
        port,
        "/api/expand",
        &json!({ "nodeId": root, "choiceIndex": boom }),
    );
    assert_eq!(status, 202, "{accepted}");
    let child = accepted["childId"]
        .as_str()
        .unwrap_or_else(|| panic!("no childId in {accepted}"))
        .to_owned();
    let failed = wait_node(port, &child, Duration::from_secs(30), |v| {
        v["status"] == "failed"
    });
    assert_eq!(failed["nodeId"], child, "{failed}");
    assert_eq!(failed["failure"]["kind"], "error", "{failed}");
    assert_eq!(failed["failure"]["phase"], "act", "{failed}");
    assert_eq!(failed["parentId"], root, "{failed}");
}

#[test]
fn a_failed_system_expansion_announces_the_node_it_creates() {
    let project = Project::new();
    project.install("explore.system.ts", fixtures::SYSTEM);
    let server = Server::spawn(
        project.path(),
        &[
            "view",
            "--explore",
            "explore.system.ts",
            "--depth",
            "0",
            "--seed",
            "1",
            "--no-open",
            "--port",
            "0",
        ],
    );
    let port = server.port;
    let view = wait_for(port, "/api/future", Duration::from_secs(90), |v| {
        v["present"]["label"] == "boot"
    });
    let mut at = view["present"]["nodeId"].as_str().unwrap().to_owned();
    // Walk single steps until the test offers Boom, then expand it: a failed step's 202 must name
    // the node it creates.
    for _ in 0..3 {
        let (status, node) = get_json(port, &format!("/api/nodes/{at}"));
        assert_eq!(status, 200, "{node}");
        if labels(&node).iter().any(|l| l.contains("Boom")) {
            break;
        }
        let (status, accepted) = post_json(
            port,
            "/api/expand",
            &json!({ "nodeId": at, "choiceIndex": 0 }),
        );
        assert_eq!(status, 202, "{accepted}");
        let child = accepted["childId"]
            .as_str()
            .unwrap_or_else(|| panic!("no childId in {accepted}"))
            .to_owned();
        wait_node(port, &child, Duration::from_secs(60), |_| true);
        at = child;
    }
    let (_, node) = get_json(port, &format!("/api/nodes/{at}"));
    let boom = choice_index(&node, "Boom");
    let (status, accepted) = post_json(
        port,
        "/api/expand",
        &json!({ "nodeId": at, "choiceIndex": boom }),
    );
    assert_eq!(status, 202, "{accepted}");
    let child = accepted["childId"]
        .as_str()
        .unwrap_or_else(|| panic!("no childId in {accepted}"))
        .to_owned();
    let failed = wait_node(port, &child, Duration::from_secs(30), |v| {
        v["status"] == "failed"
    });
    assert_eq!(failed["nodeId"], child, "{failed}");
    assert_eq!(failed["failure"]["kind"], "nodeFailed", "{failed}");
    assert_eq!(failed["parentId"], at, "{failed}");
}

#[test]
fn a_system_boots_both_hosts_expands_a_node_and_shows_a_failure() {
    let project = Project::new();
    project.install("explore.system.ts", fixtures::SYSTEM);
    let server = Server::spawn(
        project.path(),
        &[
            "view",
            "--explore",
            "explore.system.ts",
            "--depth",
            "4",
            "--branches",
            "3",
            "--seed",
            "1",
            "--no-open",
            "--port",
            "0",
        ],
    );
    let port = server.port;

    let view = wait_for(port, "/api/future", Duration::from_secs(90), |v| {
        ready_future(v, 4)
    });
    assert_eq!(view["tree"]["testId"], "explore-system", "{view}");
    assert_eq!(view["tree"]["hosts"], json!(["left", "right"]), "{view}");
    let root = view["present"]["nodeId"].as_str().unwrap().to_owned();
    assert_eq!(
        view["present"]["state"],
        json!({ "left": 0, "right": 0 }),
        "{view}"
    );
    assert_eq!(
        view["present"]["snapshot"],
        json!({ "left": { "count": 0 }, "right": { "count": 0 } }),
        "{view}"
    );
    assert_eq!(labels(&view["present"]).len(), 2, "{view}");

    let known = view["present"]["availableChoices"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["childId"].is_string())
        .unwrap_or_else(|| panic!("no explored choice at the root: {view}"));
    let index = known["index"].as_u64().unwrap();
    let label = known["label"].as_str().unwrap().to_owned();
    let (status, accepted) = post_json(
        port,
        "/api/expand",
        &json!({ "nodeId": root, "choiceIndex": index }),
    );
    assert_eq!(status, 200, "{accepted}");
    let child = accepted["childId"].as_str().unwrap().to_owned();
    assert_eq!(child, known["childId"].as_str().unwrap(), "{accepted}");
    wait_node(port, &child, Duration::from_secs(60), |v| v["depth"] == 1);
    let side = if label.starts_with("left") {
        "left"
    } else {
        "right"
    };
    let child_view = wait_for(
        port,
        &format!("/api/future?nodeId={child}"),
        Duration::from_secs(30),
        |v| v["present"]["depth"] == 1,
    );
    let counts = |one: u64| {
        if side == "left" {
            json!({ "left": one, "right": 0 })
        } else {
            json!({ "left": 0, "right": one })
        }
    };
    assert_eq!(child_view["present"]["state"], counts(1), "{child_view}");
    assert_eq!(
        child_view["present"]["snapshot"],
        json!({ "left": { "count": counts(1)["left"] }, "right": { "count": counts(1)["right"] } }),
        "{child_view}"
    );
    assert_eq!(
        child_view["present"]["stateDiff"][0]["path"],
        format!("{side}.count"),
        "{child_view}"
    );

    // Find the deepest ready node that offers the raising action, and expand it.
    let view = wait_for(port, "/api/future", Duration::from_secs(90), |v| {
        ready_future(v, 4)
    });
    let boom_source = view["future"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["status"] == "ready" && labels(n).iter().any(|l| l.contains("Boom")))
        .unwrap_or_else(|| panic!("no node offers Boom: {view}"))
        .clone();
    let source = boom_source["nodeId"].as_str().unwrap().to_owned();
    let boom = choice_index(&boom_source, "Boom");
    let (status, accepted) = post_json(
        port,
        "/api/expand",
        &json!({ "nodeId": source, "choiceIndex": boom }),
    );
    assert!(status == 200 || status == 202, "{accepted}");
    let after = wait_for(
        port,
        &format!("/api/future?nodeId={source}"),
        Duration::from_secs(60),
        |v| {
            v["future"]
                .as_array()
                .is_some_and(|f| f.iter().any(|n| n["status"] == "failed"))
        },
    );
    let failed_node = after["future"]
        .as_array()
        .unwrap()
        .iter()
        .find(|n| n["status"] == "failed")
        .unwrap()
        .clone();
    assert_eq!(
        failed_node["failure"]["kind"], "nodeFailed",
        "{failed_node}"
    );

    let rewound = wait_for(port, "/api/future", Duration::from_secs(10), |v| {
        v["present"]["label"] == "boot"
    });
    assert_eq!(rewound["past"], json!([]), "{rewound}");
}

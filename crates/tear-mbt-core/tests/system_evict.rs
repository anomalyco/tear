//! `env.evict`: the host's reply names the connections that outlive the node's memory. Those carry
//! on, with what was in flight on them both ways, and the node's others are reset.

use serde_json::{json, Value};
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{
    drive_system, explore_system, HostReply, Links, Message, MessageKind, SystemAdapter,
    SystemAnswer, SystemConfig, SystemNeed, SystemReply, SystemRunConfig, TurnItem,
};
use tear_protocol::{DriverReply, DriverReplyOutcome};

fn driver(value: &Value) -> SystemReply {
    Ok(SystemAnswer::Driver(DriverReply {
        outcome: DriverReplyOutcome::Result(serde_json::value::to_raw_value(value).unwrap()),
        ..DriverReply::quiet(0)
    }))
}

fn message(conn: &str, kind: &str) -> Message {
    serde_json::from_value(match kind {
        "ws-open" => json!({ "conn": conn, "to": "s", "kind": kind, "url": "http://s.tear.test/" }),
        "ws-message" => json!({ "conn": conn, "kind": kind, "body": { "text": "hi" } }),
        _ => json!({ "conn": conn, "kind": kind }),
    })
    .expect("a message")
}

/// Two WebSockets, `c/0` and `c/1`, from node `c` to node `s`.
struct Sockets {
    /// The result of `s`'s `evict` reply.
    evicted: Option<Value>,
    steps: Vec<Value>,
    /// What was delivered after the sockets opened: (to, conn, kind).
    delivered: Vec<(String, String, String)>,
}

impl SystemAdapter for Sockets {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        let mut r = HostReply::quiet();
        match need {
            SystemNeed::Act { action, .. } => {
                let kind = action.as_str().unwrap();
                r.out = vec![message("c/0", kind), message("c/1", kind)];
                r.result = Some(Value::Null);
            }
            SystemNeed::Turn {
                item: TurnItem::Deliver(m),
                ..
            } => match m.kind {
                MessageKind::WsOpen { .. } => r.out.push(message(&m.conn, "ws-accept")),
                _ => self
                    .delivered
                    .push((m.to, m.conn, m.kind.name().to_owned())),
            },
            SystemNeed::Evict { .. } => r.result = self.evicted.clone(),
            SystemNeed::Settle { .. } => r.result = Some(Value::Null),
            SystemNeed::DriverChoices { world } => {
                let step = self.steps.get(world.step as usize - 1);
                let choices: Vec<Value> = step.iter().map(|s| json!({ "action": s })).collect();
                return driver(&json!({ "choices": choices }));
            }
            SystemNeed::DriverAct { actions, .. } => {
                let (route, inner) = actions[0].as_object().unwrap().iter().next().unwrap();
                let command = if route == "env" {
                    json!({ "env": inner })
                } else {
                    json!({ "send": { "host": route, "action": inner, "id": "x#1" } })
                };
                return driver(&json!({ "commands": [command] }));
            }
            SystemNeed::DriverOpen { .. }
            | SystemNeed::DriverReply { .. }
            | SystemNeed::DriverCheck { .. }
            | SystemNeed::DriverClose => {
                return Ok(SystemAnswer::Driver(DriverReply::quiet(0)));
            }
            _ => {}
        }
        Ok(SystemAnswer::Host(r))
    }
}

/// Opens the sockets, holds both links while `before` runs, evicts `s`, releases the links, and has
/// `s` send on both sockets again. Returns what was delivered, or why the trial failed.
fn try_evict(
    evicted: Option<Value>,
    before: &[Value],
) -> Result<Vec<(String, String, String)>, String> {
    let link = |kind: &str, link: &str| json!({ "env": { "kind": kind, "link": link } });
    let mut steps = vec![
        json!({ "c": "ws-open" }),
        link("hold", "c>s"),
        link("hold", "s>c"),
    ];
    steps.extend_from_slice(before);
    steps.extend([
        json!({ "env": { "kind": "evict", "node": "s" } }),
        link("release", "c>s"),
        link("release", "s>c"),
        json!({ "s": "ws-message" }),
    ]);
    let config = SystemRunConfig {
        runs: 1,
        seed: 1,
        max_steps: steps.len(),
        schedule: ScheduleSpec::default(),
        ..SystemRunConfig::default()
    };
    let system = SystemConfig::new([("c", vec!["c"]), ("s", vec!["s"])], Vec::<&str>::new())
        .links(Links::default().allow("c", ["s"]));
    let mut sockets = Sockets {
        evicted,
        steps,
        delivered: Vec::new(),
    };
    let report = drive_system(explore_system(&system, &config), &mut sockets);
    if let Some(failure) = report.failure {
        return Err(format!("{failure:?}"));
    }
    sockets.delivered.retain(|(_, _, kind)| kind != "ws-accept");
    Ok(sockets.delivered)
}

fn evict(evicted: Option<Value>, before: &[Value]) -> Vec<(String, String, String)> {
    try_evict(evicted, before).expect("the trial passes")
}

fn d(to: &str, conn: &str, kind: &str) -> (String, String, String) {
    (to.to_owned(), conn.to_owned(), kind.to_owned())
}

#[test]
fn an_evicted_node_keeps_the_connections_its_host_names() {
    let both_ways = [json!({ "c": "ws-message" }), json!({ "s": "ws-message" })];
    assert_eq!(
        evict(Some(json!({ "kept": ["c/0", "never opened"] })), &both_ways),
        [
            d("s", "c/0", "ws-message"),
            d("c", "c/0", "ws-message"),
            d("c", "c/1", "reset"),
            d("c", "c/0", "ws-message"),
        ]
    );
    // A host that names none has them all reset.
    assert_eq!(
        evict(None, &both_ways),
        [d("c", "c/0", "reset"), d("c", "c/1", "reset")]
    );
}

#[test]
fn a_reset_in_flight_to_an_evicted_node_still_ends_a_connection_it_keeps() {
    let cut = [json!({ "env": { "kind": "cut", "between": ["c", "s"] } })];
    let delivered = evict(Some(json!({ "kept": ["c/0"] })), &cut);
    assert_eq!(delivered[0], d("s", "c/0", "reset"));
}

#[test]
fn an_evict_result_that_names_no_list_of_connections_is_a_protocol_error() {
    for result in [
        Value::Null,
        json!({}),
        json!([["c/0"]]),
        json!({ "kept": "c/0" }),
        json!({ "kept": ["c/0", 1] }),
        json!({ "kept": [], "more": 1 }),
    ] {
        let failure = try_evict(Some(result.clone()), &[]).expect_err("a protocol error");
        let message = "protocol: the result of `evict` must be { kept: string[] }, got ";
        assert!(failure.contains(message), "{result}: {failure}");
    }
}

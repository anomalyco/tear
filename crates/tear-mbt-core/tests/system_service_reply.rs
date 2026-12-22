//! A fake-service reply must name the service its call was opened on: answering a call on one
//! service through another service's handle fails the step instead of delivering the reply.

use serde_json::{json, Value};
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{
    drive_system, explore_system, HostReply, Links, MessageKind, SystemAdapter, SystemAnswer,
    SystemConfig, SystemFailureKind, SystemNeed, SystemReply, SystemRunConfig, TurnItem,
};
use tear_protocol::{DriverReply, DriverReplyOutcome};

fn raw(value: &Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(value).expect("a JSON value")
}

fn plain() -> SystemReply {
    Ok(SystemAnswer::Driver(DriverReply::quiet(0)))
}

fn result(value: &Value) -> SystemReply {
    Ok(SystemAnswer::Driver(DriverReply {
        id: 0,
        outcome: DriverReplyOutcome::Result(raw(value)),
        state: None,
        labels: Vec::new(),
    }))
}

fn message(conn: &str, to: &str, kind: Value) -> tear_mbt_core::system::Message {
    let mut v = kind;
    v["conn"] = json!(conn);
    if !to.is_empty() {
        v["to"] = json!(to);
    }
    serde_json::from_value(v).expect("a message")
}

fn send(host: &str, action: Value, id: &str) -> Value {
    json!({ "send": { "host": host, "action": action, "id": id } })
}

/// One host that fetches from the llm service and stays pending until that call ends. The
/// driver answers the llm call through the llm handle, or through the other handle when
/// `wrong` is set.
#[derive(Default)]
struct WrongService {
    wrong: bool,
    act_id: Option<u64>,
}

impl SystemAdapter for WrongService {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open { .. } => {
                self.act_id = None;
                Ok(SystemAnswer::Host(HostReply::quiet()))
            }
            SystemNeed::Act { id, action, .. } => {
                assert_eq!(action["kind"], json!("fetch"), "unexpected action {action}");
                self.act_id = Some(id);
                let mut r = HostReply::quiet();
                r.pending = true;
                r.out.push(message(
                    "app/1",
                    "llm",
                    json!({
                        "kind": "request", "method": "POST",
                        "url": "http://llm.tear.test/v1/chat",
                        "body": { "text": "hi" },
                    }),
                ));
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Turn { node, item, .. } => {
                let mut r = HostReply::quiet();
                if node == "app" {
                    if let TurnItem::Deliver(m) = item {
                        if matches!(m.kind, MessageKind::End) {
                            if let Some(id) = self.act_id.take() {
                                r.done.push(
                                    serde_json::from_value(json!({
                                        "id": id,
                                        "result": { "value": 1 },
                                    }))
                                    .expect("a done entry"),
                                );
                            }
                        }
                    }
                }
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Settle { .. } => Ok(SystemAnswer::Host(HostReply {
                result: Some(json!({})),
                ..HostReply::quiet()
            })),
            SystemNeed::Close { .. } => Ok(SystemAnswer::Host(HostReply::quiet())),
            SystemNeed::DriverOpen { .. }
            | SystemNeed::DriverReply { .. }
            | SystemNeed::DriverCheck { .. }
            | SystemNeed::DriverClose => plain(),
            SystemNeed::DriverChoices { world } => {
                let choices = match world.step {
                    1 => vec![json!({ "action": { "app": { "kind": "fetch" } } })],
                    2 => {
                        let call = world
                            .calls
                            .iter()
                            .find(|c| c.service == "llm")
                            .expect("the llm call is open in step 2")
                            .id
                            .clone();
                        let route = if self.wrong { "other" } else { "llm" };
                        let mut action = serde_json::Map::new();
                        action.insert(
                            route.to_owned(),
                            json!({ "call": call, "part": { "kind": "end" } }),
                        );
                        vec![json!({ "action": Value::Object(action) })]
                    }
                    _ => Vec::new(),
                };
                result(&json!({ "choices": choices }))
            }
            SystemNeed::DriverAct { actions, .. } => {
                let action = &actions[0];
                let (route, inner) = action
                    .as_object()
                    .and_then(|o| (o.len() == 1).then(|| o.iter().next()).flatten())
                    .expect("a routed action");
                let commands = match route.as_str() {
                    "app" => vec![send("app", json!({ "kind": "fetch" }), "app#1")],
                    "llm" | "other" => vec![json!({
                        "serviceReply": {
                            "service": route,
                            "call": inner["call"],
                            "part": inner["part"],
                        }
                    })],
                    other => panic!("unexpected route {other}"),
                };
                result(&json!({ "commands": commands }))
            }
            other => panic!("unexpected need {other:?}"),
        }
    }
}

fn system() -> SystemConfig {
    SystemConfig::new([("app", vec!["app"])], ["llm", "other"])
        .links(Links::default().allow("app", ["llm", "other"]))
}

fn config() -> SystemRunConfig<'static> {
    SystemRunConfig {
        runs: 1,
        seed: 1,
        max_steps: 2,
        schedule: ScheduleSpec::default(),
        test_id: "wrong-service".to_owned(),
        ..SystemRunConfig::default()
    }
}

#[test]
fn a_reply_through_the_wrong_service_fails_the_step() {
    let mut adapter = WrongService {
        wrong: true,
        ..WrongService::default()
    };
    let report = drive_system(explore_system(&system(), &config()), &mut adapter);
    let failure = report
        .failure
        .expect("answering the llm call through other must fail");
    let SystemFailureKind::Error {
        step,
        phase,
        message,
        ..
    } = &failure.kind
    else {
        panic!("unexpected failure kind {:?}", failure.kind);
    };
    assert_eq!(phase, "act", "{failure:?}");
    assert_eq!(*step, Some(1), "the second step, zero based: {failure:?}");
    assert!(message.contains("llm#1"), "names the call: {message}");
    assert!(message.contains("llm"), "names the call service: {message}");
    assert!(
        message.contains("other"),
        "names the reply service: {message}"
    );
    assert_eq!(failure.origin.operator, "error:act", "{:?}", failure.origin);
}

#[test]
fn a_reply_through_the_services_own_handle_still_succeeds() {
    let mut adapter = WrongService {
        wrong: false,
        ..WrongService::default()
    };
    let report = drive_system(explore_system(&system(), &config()), &mut adapter);
    assert!(report.failure.is_none(), "{:?}", report.failure);
    assert_eq!(report.runs_executed, 1);
}

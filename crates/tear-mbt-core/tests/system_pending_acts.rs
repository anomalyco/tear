//! Pending sends: a send that completes while its step settles is that step's reply, one that
//! completes later is delivered to the test's reply hook in the step it arrives, and a send
//! still pending at trial end fails unless the test allows it.

use serde_json::{json, Value};
use tear_mbt_core::schedule::ScheduleSpec;
use tear_mbt_core::system::{
    drive_system, explore_system, replay_system, HostReply, Links, StepCommand, StepNext,
    SystemAdapter, SystemAnswer, SystemConfig, SystemFailureKind, SystemNeed, SystemReply,
    SystemRunConfig, SystemStepper, TurnItem,
};
use tear_protocol::{DriverReply, DriverReplyOutcome, Sent};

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

/// One send the driver's act asked for.
fn send(host: &str, action: Value, id: &str) -> Value {
    json!({ "send": { "host": host, "action": action, "id": id } })
}

/// What the driver was told about one step's act and replies.
#[derive(Clone, Debug)]
struct Acted {
    step: u64,
    actions: Vec<Value>,
}

#[derive(Clone, Debug)]
struct Replied {
    step: u64,
    sent: Sent,
    reply: Value,
}

#[derive(Default)]
struct Pending {
    /// The engine's id of the act that starts and finishes in the same step.
    start: Option<u64>,
    /// The engine's id of the act that finishes in the next one.
    slow: Option<u64>,
    acted: Vec<Acted>,
    replied: Vec<Replied>,
    /// The id of a send whose reply hook fails.
    fail_reply: Option<String>,
    closed: bool,
}

impl Pending {
    fn start_step(&mut self) {
        self.start = None;
        self.slow = None;
    }
}

impl SystemAdapter for Pending {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open { .. } => {
                self.start_step();
                self.acted.clear();
                self.replied.clear();
                self.closed = false;
                Ok(SystemAnswer::Host(HostReply::quiet()))
            }
            SystemNeed::Act {
                id, action, now_ns, ..
            } => {
                let mut r = HostReply::quiet();
                match action["kind"].as_str() {
                    Some("start") => {
                        self.start = Some(id);
                        r.pending = true;
                        r.out.push(message(
                            "app/1",
                            "app",
                            json!({ "kind": "request", "method": "POST", "url": "http://app.tear.test/finish" }),
                        ));
                    }
                    Some("slow") => {
                        self.slow = Some(id);
                        r.pending = true;
                        r.next_timer_ns = Some(now_ns + 1_000_000_000);
                    }
                    other => panic!("unknown action {other:?}"),
                }
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Turn { node, item, .. } => {
                let mut r = HostReply::quiet();
                match item {
                    TurnItem::Deliver(m)
                        if node == "app"
                            && m.from == "app"
                            && matches!(
                                m.kind,
                                tear_mbt_core::system::MessageKind::Request { .. }
                            ) =>
                    {
                        if let Some(id) = self.start.take() {
                            r.done.push(
                                serde_json::from_value(json!({
                                    "id": id,
                                    "result": { "value": 1 },
                                }))
                                .expect("a done entry"),
                            );
                        }
                    }
                    TurnItem::Timers => {
                        if let Some(id) = self.slow.take() {
                            r.done.push(
                                serde_json::from_value(json!({
                                    "id": id,
                                    "result": { "value": 2 },
                                }))
                                .expect("a done entry"),
                            );
                        }
                    }
                    _ => {}
                }
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Settle { .. } => Ok(SystemAnswer::Host(HostReply {
                result: Some(json!({})),
                ..HostReply::quiet()
            })),
            SystemNeed::Close { .. } => {
                self.closed = true;
                Ok(SystemAnswer::Host(HostReply::quiet()))
            }
            SystemNeed::DriverOpen { .. } => plain(),
            SystemNeed::DriverChoices { world } => {
                let action = match world.step {
                    1 => json!({ "app": { "kind": "start" } }),
                    2 => json!({ "app": { "kind": "slow" } }),
                    3 => json!({ "env": { "kind": "advance", "by": { "ns": 1_000_000_000u64 } } }),
                    _ => Value::Null,
                };
                let choices = if action.is_null() {
                    Vec::new()
                } else {
                    vec![json!({ "action": action })]
                };
                result(&json!({ "choices": choices }))
            }
            SystemNeed::DriverAct { world, actions } => {
                self.acted.push(Acted {
                    step: world.step,
                    actions: actions.clone(),
                });
                let action = &actions[0];
                let commands = match action["app"]["kind"].as_str() {
                    Some("start") => vec![send("app", json!({ "kind": "start" }), "app#1")],
                    Some("slow") => vec![send("app", json!({ "kind": "slow" }), "app#2")],
                    _ => vec![json!({
                        "env": { "kind": "advance", "by": { "ns": 1_000_000_000u64 } }
                    })],
                };
                result(&json!({ "commands": commands }))
            }
            SystemNeed::DriverReply {
                world, sent, reply, ..
            } => {
                let fails = self.fail_reply.as_deref() == Some(sent.id.as_str());
                self.replied.push(Replied {
                    step: world.step,
                    sent,
                    reply,
                });
                if fails {
                    return Ok(SystemAnswer::Driver(DriverReply {
                        id: 0,
                        outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                            kind: tear_protocol::ErrorKind::Assert,
                            message: "the reply disagrees".to_owned(),
                            stack: None,
                            failure: Some(tear_protocol::FailureWire {
                                name: None,
                                message: "the reply disagrees".to_owned(),
                                expected: None,
                                observed: None,
                                pattern: None,
                                known_bug: false,
                                issue: None,
                            }),
                            phase: None,
                        }),
                        state: None,
                        labels: Vec::new(),
                    }));
                }
                plain()
            }
            SystemNeed::DriverCheck { .. } => plain(),
            SystemNeed::DriverClose => plain(),
            other => panic!("unexpected need {other:?}"),
        }
    }
}

fn system() -> SystemConfig {
    SystemConfig::new([("app", vec!["app"])], Vec::<String>::new())
        .links(Links::default().allow("app", ["app"]))
}

fn config() -> SystemRunConfig<'static> {
    SystemRunConfig {
        runs: 1,
        seed: 1,
        max_steps: 4,
        schedule: ScheduleSpec::default(),
        test_id: "pending".to_owned(),
        ..SystemRunConfig::default()
    }
}

#[test]
fn a_send_that_finishes_while_its_step_settles_is_the_steps_reply() {
    let mut adapter = Pending::default();
    let report = drive_system(explore_system(&system(), &config()), &mut adapter);
    assert!(report.failure.is_none(), "{:?}", report.failure);
    assert!(adapter.closed);

    assert_eq!(adapter.acted[0].step, 1, "the first step is step 1");
    assert_eq!(
        adapter.acted[0].actions,
        vec![json!({ "app": { "kind": "start" } })]
    );
    let start = &adapter.replied[0];
    assert_eq!(start.step, 1, "the reply arrives at the step it settles in");
    assert_eq!(start.sent.id, "app#1");
    assert_eq!(start.sent.step, 1);
    assert_eq!(start.reply, json!({ "value": 1 }));

    let trial = drive_system(
        replay_system(&system(), &config(), &report.last_token).expect("a token"),
        &mut Pending::default(),
    );
    assert!(trial.failure.is_none(), "{:?}", trial.failure);
    assert_eq!(trial.steps[0].tag, "app/start");
    assert_eq!(
        trial.steps[0].reply,
        Some(json!({ "value": 1 })),
        "the step records the reply it settled into"
    );

    assert_eq!(adapter.acted[1].step, 2);
    assert_eq!(trial.steps[1].reply, None, "the slow send is still pending");
    let slow = &adapter.replied[1];
    assert_eq!(slow.step, 3, "the slow send replies in the step it arrives");
    assert_eq!(slow.sent.id, "app#2");
    assert_eq!(slow.sent.step, 2, "the reply names the send's step");
    assert_eq!(slow.reply, json!({ "value": 2 }));
    assert_eq!(trial.steps[2].reply, None, "not the later step's own reply");
}

#[test]
fn a_send_still_pending_at_the_end_fails_unless_allowed() {
    let rc = SystemRunConfig {
        max_steps: 2,
        ..config()
    };
    let report = drive_system(explore_system(&system(), &rc), &mut Pending::default());
    let failure = report.failure.expect("the slow send never replies");
    assert_eq!(
        failure.origin.operator, "pending-act:app:slow",
        "{:?}",
        failure.origin
    );

    let rc = SystemRunConfig {
        allow_pending: true,
        ..rc
    };
    let report = drive_system(explore_system(&system(), &rc), &mut Pending::default());
    assert!(report.failure.is_none(), "{:?}", report.failure);
}

/// Sends one action that stays pending while a held message waits, so only allow_pending can
/// excuse it at the end.
#[derive(Default)]
struct Held {
    closed: bool,
}

impl SystemAdapter for Held {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open { .. } => {
                self.closed = false;
                Ok(SystemAnswer::Host(HostReply::quiet()))
            }
            SystemNeed::Act { action, .. } => {
                let mut r = HostReply::quiet();
                if action["kind"] == json!("held") {
                    r.pending = true;
                    r.out.push(message(
                        "app/1",
                        "app",
                        json!({ "kind": "request", "method": "POST", "url": "http://app.tear.test/x" }),
                    ));
                }
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Turn { .. } | SystemNeed::Settle { .. } => {
                Ok(SystemAnswer::Host(HostReply {
                    result: Some(json!({})),
                    ..HostReply::quiet()
                }))
            }
            SystemNeed::Close { .. } => {
                self.closed = true;
                Ok(SystemAnswer::Host(HostReply::quiet()))
            }
            SystemNeed::DriverOpen { .. }
            | SystemNeed::DriverReply { .. }
            | SystemNeed::DriverCheck { .. }
            | SystemNeed::DriverClose => plain(),
            SystemNeed::DriverChoices { world } => {
                let choices = if world.step == 1 {
                    vec![json!({ "action": { "app": { "kind": "held" } } })]
                } else {
                    Vec::new()
                };
                result(&json!({ "choices": choices }))
            }
            SystemNeed::DriverAct { .. } => result(&json!({
                "commands": [
                    { "env": { "kind": "hold", "link": "app>app" } },
                    send("app", json!({ "kind": "held" }), "app#1"),
                ]
            })),
            other => panic!("unexpected need {other:?}"),
        }
    }
}

#[test]
fn a_held_message_does_not_excuse_a_send_pending_at_the_end() {
    let rc = SystemRunConfig {
        max_steps: 1,
        ..config()
    };
    let report = drive_system(explore_system(&system(), &rc), &mut Held::default());
    let failure = report
        .failure
        .expect("the send never replies, even with a held message");
    assert_eq!(
        failure.origin.operator, "pending-act:app:held",
        "{:?}",
        failure.origin
    );
    let message = failure.kind.message();
    assert_eq!(
        failure.steps[0].failures,
        vec![message.clone()],
        "the end-of-trial pending act is reported on the last step"
    );
    let replay = drive_system(
        replay_system(&system(), &rc, &failure.replay_token).expect("a token"),
        &mut Held::default(),
    );
    let replay_failure = replay.failure.expect("the replay fails");
    assert_eq!(replay_failure.0.operator, "pending-act:app:held");
    assert_eq!(
        replay.steps[0].failures,
        vec![message.clone()],
        "the replayed end-of-trial pending act keeps its step failure"
    );

    {
        let sys = system();
        let mut stepper = SystemStepper::new(&sys, &rc, 1);
        let mut hosts = Held::default();
        let booted = loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(hosts.answer(need)),
                StepNext::Booted(booted) => break booted,
                other => panic!("unexpected {other:?}"),
            }
        };
        assert!(booted.failure.is_none(), "{:?}", booted.failure);
        stepper.send(StepCommand::Step {
            choice: 0,
            frame: None,
        });
        let stepped = loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(hosts.answer(need)),
                StepNext::Stepped(stepped) => break stepped,
                other => panic!("unexpected {other:?}"),
            }
        };
        let stepped_failure = stepped
            .failure
            .expect("the stepper sees the end-of-trial pending act");
        assert_eq!(
            stepped_failure.origin("pending").operator,
            "pending-act:app:held"
        );
        assert_eq!(
            stepped.step.failures,
            vec![message],
            "the stepper reports the end-of-trial pending act on the last step"
        );
        stepper.send(StepCommand::Close);
        loop {
            match stepper.next() {
                StepNext::Need(need) => stepper.report(hosts.answer(need)),
                StepNext::Closed => break,
                other => panic!("unexpected {other:?}"),
            }
        }
    }

    let rc = SystemRunConfig {
        allow_pending: true,
        ..rc
    };
    let report = drive_system(explore_system(&system(), &rc), &mut Held::default());
    assert!(report.failure.is_none(), "{:?}", report.failure);
}

#[test]
fn a_failing_reply_names_the_step_it_was_sent_in() {
    let mut adapter = Pending {
        fail_reply: Some("app#2".to_owned()),
        ..Pending::default()
    };
    let report = drive_system(explore_system(&system(), &config()), &mut adapter);
    let failure = report.failure.expect("the reply hook fails");
    let SystemFailureKind::Assert {
        step,
        phase,
        name,
        message,
        ..
    } = &failure.kind
    else {
        panic!("unexpected {:?}", failure.kind);
    };
    assert_eq!(phase, "reply");
    assert_eq!(*step, Some(2), "the step the reply arrived at");
    assert_eq!(name, "app/slow", "the unnamed failure names the send");
    assert!(
        message.contains("reply to app/slow (sent in step 2)"),
        "{message}"
    );
    assert_eq!(failure.origin.operator, "assert:app/slow");
}

#[test]
fn an_aborted_call_cannot_explain_a_stuck_send() {
    struct Waiting {
        abort: bool,
    }

    impl SystemAdapter for Waiting {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::DriverAct { .. } => result(&json!({
                    "commands": [send("app", json!({ "kind": "fetch" }), "app#1")]
                })),
                SystemNeed::Act { .. } => {
                    let mut r = HostReply::quiet();
                    r.pending = true;
                    r.out.push(message(
                        "app/1", "api",
                        json!({ "kind": "request", "method": "GET", "url": "http://api.tear.test/item" }),
                    ));
                    if self.abort {
                        r.out.push(message(
                            "app/1",
                            "api",
                            json!({ "kind": "reset", "reason": "aborted" }),
                        ));
                    }
                    Ok(SystemAnswer::Host(r))
                }
                SystemNeed::DriverCheck { world } if world.step == 1 => {
                    assert_eq!(world.calls.is_empty(), self.abort);
                    plain()
                }
                SystemNeed::DriverChoices { .. } => result(&json!({
                    "choices": [{ "action": { "app": { "kind": "fetch" } } }]
                })),
                SystemNeed::DriverOpen { .. }
                | SystemNeed::DriverCheck { .. }
                | SystemNeed::DriverClose => plain(),
                SystemNeed::Open { .. } | SystemNeed::Close { .. } | SystemNeed::Settle { .. } => {
                    Ok(SystemAnswer::Host(HostReply::quiet()))
                }
                other => panic!("unexpected need {other:?}"),
            }
        }
    }

    let sys = SystemConfig::new([("app", vec!["app"])], ["api"])
        .links(Links::default().allow("app", ["api"]));
    // Allow outstanding work at the trial boundary. An unexplained hang during a step
    // must still fail, even when a service call was open earlier in that step.
    let rc = SystemRunConfig {
        max_steps: 1,
        allow_pending: true,
        ..config()
    };
    let run = |abort| drive_system(explore_system(&sys, &rc), &mut Waiting { abort });
    assert!(run(false).failure.is_none());
    let failure = run(true)
        .failure
        .expect("the reset left nothing to wait for");
    assert_eq!(failure.origin.operator, "pending-act:app:fetch");
    let message = failure.kind.message();
    assert_eq!(
        failure.steps[0].failures,
        vec![message.clone()],
        "the explored failure reports the pending act on its step"
    );

    let replay = drive_system(
        replay_system(&sys, &rc, &failure.replay_token).expect("a token"),
        &mut Waiting { abort: true },
    );
    let replay_failure = replay.failure.expect("the replay fails");
    assert_eq!(replay_failure.0.operator, "pending-act:app:fetch");
    assert_eq!(
        replay.steps[0].failures,
        vec![failure.kind.message()],
        "the replayed failure reports the pending act on its step"
    );

    let mut stepper = SystemStepper::new(&sys, &rc, 1);
    let mut hosts = Waiting { abort: true };
    let booted = loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(hosts.answer(need)),
            StepNext::Booted(boot) => break boot,
            other => panic!("unexpected {other:?}"),
        }
    };
    assert!(booted.failure.is_none(), "{:?}", booted.failure);
    stepper.send(StepCommand::Step {
        choice: 0,
        frame: None,
    });
    let stepped = loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(hosts.answer(need)),
            StepNext::Stepped(step) => break step,
            other => panic!("unexpected {other:?}"),
        }
    };
    let stepped_failure = stepped.failure.expect("the stepper sees the pending act");
    assert_eq!(stepped_failure.message(), message);
    assert_eq!(
        replay.steps[0].failures, stepped.step.failures,
        "replay and stepper report the same pending-act failure on the step"
    );
    stepper.send(StepCommand::Close);
    loop {
        match stepper.next() {
            StepNext::Need(need) => stepper.report(hosts.answer(need)),
            StepNext::Closed => break,
            other => panic!("unexpected {other:?}"),
        }
    }
}

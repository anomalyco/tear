use serde_json::{json, Value};
use tear_mbt_core::labels::{CoverageStatus, CoverageVerdict};
use tear_mbt_core::system::{
    drive_system, explore_system, replay_system, HostReply, Links, SystemAdapter, SystemAnswer,
    SystemBatch, SystemConfig, SystemNeed, SystemReply, SystemRunConfig, TurnItem,
};
use tear_protocol::{CoverRequirement, DriverReply, DriverReplyOutcome, Label};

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

fn labeled(labels: Vec<Label>) -> SystemReply {
    Ok(SystemAnswer::Driver(DriverReply {
        id: 0,
        outcome: DriverReplyOutcome::Plain,
        state: None,
        labels,
    }))
}

struct Slow {
    slow: Option<u64>,
    boot_label: bool,
}

impl Slow {
    fn new(boot_label: bool) -> Self {
        Self {
            slow: None,
            boot_label,
        }
    }
}

impl SystemAdapter for Slow {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open { .. } => {
                self.slow = None;
                Ok(SystemAnswer::Host(HostReply::quiet()))
            }
            SystemNeed::Act {
                id, action, now_ns, ..
            } => {
                let mut r = HostReply::quiet();
                match action["kind"].as_str() {
                    Some("slow") => {
                        self.slow = Some(id);
                        r.pending = true;
                        r.next_timer_ns = Some(now_ns + 1_000_000_000);
                    }
                    other => panic!("unknown action {other:?}"),
                }
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Turn { item, .. } => {
                let mut r = HostReply::quiet();
                if matches!(item, TurnItem::Timers) {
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
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Settle { .. } => Ok(SystemAnswer::Host(HostReply {
                result: Some(json!({})),
                ..HostReply::quiet()
            })),
            SystemNeed::Close { .. } => Ok(SystemAnswer::Host(HostReply::quiet())),
            SystemNeed::DriverOpen { .. } => plain(),
            SystemNeed::DriverChoices { world } => {
                let action = match world.step {
                    1 => json!({ "app": { "kind": "slow" } }),
                    2 => json!({ "env": { "kind": "advance", "by": { "ns": 1_000_000_000u64 } } }),
                    _ => Value::Null,
                };
                let choices = if action.is_null() {
                    Vec::new()
                } else {
                    vec![json!({ "action": action })]
                };
                result(&json!({ "choices": choices }))
            }
            SystemNeed::DriverAct { actions, .. } => {
                let action = &actions[0];
                let commands = match action["app"]["kind"].as_str() {
                    Some("slow") => vec![json!({
                        "send": { "host": "app", "action": { "kind": "slow" }, "id": "app#1" }
                    })],
                    _ => vec![json!({
                        "env": { "kind": "advance", "by": { "ns": 1_000_000_000u64 } }
                    })],
                };
                result(&json!({ "commands": commands }))
            }
            SystemNeed::DriverReply { .. } => plain(),
            SystemNeed::DriverCheck { world } => {
                if world.step == 0 {
                    if self.boot_label {
                        labeled(vec![Label::event("boot")])
                    } else {
                        plain()
                    }
                } else {
                    labeled(vec![Label::event("slow-sent")])
                }
            }
            SystemNeed::DriverClose => plain(),
            other => panic!("unexpected need {other:?}"),
        }
    }
}

fn system() -> SystemConfig {
    SystemConfig::new([("app", vec!["app"])], Vec::<String>::new())
        .links(Links::default().allow("app", ["app"]))
}

fn rc<'a>() -> SystemRunConfig<'a> {
    SystemRunConfig {
        runs: 1,
        seed: 7,
        max_steps: 4,
        test_id: "slow".to_owned(),
        ..SystemRunConfig::default()
    }
}

#[test]
fn system_witness_skips_unclean_pending_point_and_replays() {
    let sys = system();
    let rc = rc();
    let run = explore_system(&sys, &rc);
    let mut host = Slow::new(true);
    let report = drive_system(run, &mut host);
    assert!(report.failure.is_none(), "{:?}", report.failure);
    assert_eq!(report.runs_executed, 1);

    let boot = report.labels.iter().find(|l| l.tag == "boot").unwrap();
    assert_eq!((boot.trials, boot.steps), (1, 1));
    assert_eq!(boot.witness.as_ref().unwrap().step, None);

    let slow = report.labels.iter().find(|l| l.tag == "slow-sent").unwrap();
    assert_eq!((slow.trials, slow.steps), (1, 2));
    let witness = slow.witness.as_ref().unwrap();
    assert_eq!(
        witness.step,
        Some(1),
        "step 0 is unclean with a pending send"
    );

    // Replaying the witness lands on its last step with the label.
    let replay_rc = SystemRunConfig {
        runs: 1,
        seed: 7,
        max_steps: 4,
        test_id: "slow".to_owned(),
        ..SystemRunConfig::default()
    };
    let run = replay_system(&sys, &replay_rc, &witness.replay_token).unwrap();
    let mut host = Slow::new(true);
    let replay = drive_system(run, &mut host);
    assert!(replay.failure.is_none(), "{:?}", replay.failure);
    assert_eq!(replay.steps.len(), 2);
    assert!(replay.steps[1].labels.iter().any(|l| l.tag == "slow-sent"));
    assert!(replay.boot_labels.iter().any(|l| l.tag == "boot"));

    // The boot witness is a zero-step token.
    let run = replay_system(
        &sys,
        &replay_rc,
        &boot.witness.as_ref().unwrap().replay_token,
    )
    .unwrap();
    let mut host = Slow::new(true);
    let replay = drive_system(run, &mut host);
    assert!(replay.failure.is_none());
    assert!(replay.steps.is_empty());
    assert!(replay.boot_labels.iter().any(|l| l.tag == "boot"));
}

#[test]
fn system_cover_never_hit_fails_without_extension() {
    let sys = system();
    let mut rc = rc();
    rc.runs = 1;
    rc.cover = vec![CoverRequirement {
        label: "missing".to_owned(),
        min_percent: 0.0,
    }];
    // No actions: each trial runs boot only.
    struct Empty;
    impl SystemAdapter for Empty {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::Open { .. } | SystemNeed::Close { .. } => {
                    Ok(SystemAnswer::Host(HostReply::quiet()))
                }
                SystemNeed::Settle { .. } => Ok(SystemAnswer::Host(HostReply {
                    result: Some(json!({})),
                    ..HostReply::quiet()
                })),
                SystemNeed::DriverOpen { .. }
                | SystemNeed::DriverReply { .. }
                | SystemNeed::DriverClose => plain(),
                SystemNeed::DriverChoices { .. } => result(&json!({ "choices": [] })),
                SystemNeed::DriverCheck { .. } => plain(),
                other => panic!("unexpected need {other:?}"),
            }
        }
    }
    let run = explore_system(&sys, &rc);
    let mut host = Empty;
    let report = drive_system(run, &mut host);
    assert_eq!(report.runs_executed, 1);
    assert_eq!(report.coverage_verdict, Some(CoverageVerdict::Fail));
    assert_eq!(report.coverage[0].status, CoverageStatus::Insufficient);
    assert_eq!(report.coverage[0].trials, 0);
    assert!(report
        .labels
        .iter()
        .any(|l| l.tag == "missing" && l.trials == 0));
    assert!(report
        .coverage_message
        .as_deref()
        .is_some_and(|m| m.contains("(never hit)")));
}

#[test]
fn system_commit_is_deterministic_across_repeated_runs() {
    let sys = system();
    let rc = rc();
    let first = drive_system(explore_system(&sys, &rc), &mut Slow::new(true));
    let second = drive_system(explore_system(&sys, &rc), &mut Slow::new(true));
    assert_eq!(first.labels, second.labels);
    let token = first
        .labels
        .iter()
        .find(|l| l.tag == "slow-sent")
        .unwrap()
        .witness
        .as_ref()
        .unwrap()
        .replay_token
        .clone();
    let token2 = second
        .labels
        .iter()
        .find(|l| l.tag == "slow-sent")
        .unwrap()
        .witness
        .as_ref()
        .unwrap()
        .replay_token
        .clone();
    assert_eq!(token, token2);
}

#[test]
fn system_batch_does_not_extend_cover_runs() {
    let sys = system();
    let mut rc = rc();
    rc.runs = 1;
    rc.cover = vec![CoverRequirement {
        label: "missing".to_owned(),
        min_percent: 0.0,
    }];
    let mut batch = SystemBatch::new(&rc);
    assert_eq!(batch.runs(), 1);
    struct Empty;
    impl SystemAdapter for Empty {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::Open { .. } | SystemNeed::Close { .. } => {
                    Ok(SystemAnswer::Host(HostReply::quiet()))
                }
                SystemNeed::Settle { .. } => Ok(SystemAnswer::Host(HostReply {
                    result: Some(json!({})),
                    ..HostReply::quiet()
                })),
                SystemNeed::DriverOpen { .. }
                | SystemNeed::DriverReply { .. }
                | SystemNeed::DriverClose => plain(),
                SystemNeed::DriverChoices { .. } => result(&json!({ "choices": [] })),
                SystemNeed::DriverCheck { .. } => plain(),
                other => panic!("unexpected need {other:?}"),
            }
        }
    }
    let trial = drive_system(
        tear_mbt_core::system::explore_system_trial(&sys, &rc, 0, batch.points()),
        &mut Empty,
    );
    batch.commit(trial);
    assert_eq!(batch.runs(), 1);
    assert_eq!(batch.next_run(), None);
}

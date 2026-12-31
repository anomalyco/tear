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

#[test]
fn system_all_failing_trials_skip_coverage_without_coverage_failure() {
    let sys = system();
    let mut run_cfg = rc();
    run_cfg.runs = 2;
    run_cfg.keep_going = true;
    run_cfg.cover = vec![
        CoverRequirement {
            label: "never".to_owned(),
            min_percent: 0.0,
        },
        CoverRequirement {
            label: "rare".to_owned(),
            min_percent: 50.0,
        },
    ];
    struct AlwaysFail;
    impl SystemAdapter for AlwaysFail {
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
                SystemNeed::DriverCheck { .. } => Ok(SystemAnswer::Driver(DriverReply {
                    id: 0,
                    outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                        kind: tear_protocol::ErrorKind::Assert,
                        message: "always fails".to_owned(),
                        stack: None,
                        phase: None,
                        failure: Some(tear_protocol::FailureWire {
                            name: Some("always".to_owned()),
                            message: "always fails".to_owned(),
                            expected: None,
                            observed: None,
                            pattern: None,
                            known_bug: false,
                            issue: None,
                        }),
                    }),
                    state: None,
                    labels: vec![Label::event("seen")],
                })),
                other => panic!("unexpected need {other:?}"),
            }
        }
    }
    let report = drive_system(explore_system(&sys, &run_cfg), &mut AlwaysFail);
    assert_eq!(report.runs_executed, 2);
    assert_eq!(report.failed_runs, 2);
    assert!(report.failure.is_some());
    assert_eq!(report.coverage.len(), 2);
    assert!(report
        .coverage
        .iter()
        .all(|c| c.status == CoverageStatus::Skipped && c.trials == 0));
    assert_eq!(report.coverage_verdict, None);
    assert!(report.coverage_message.is_none());
    assert!(report.coverage_replay_token.is_none());

    // Control: a failing system run with no cover rules keeps coverage empty and retains failure.
    let mut no_cover_rc = rc();
    no_cover_rc.runs = 2;
    no_cover_rc.keep_going = true;
    let plain_report = drive_system(explore_system(&sys, &no_cover_rc), &mut AlwaysFail);
    assert_eq!(plain_report.runs_executed, 2);
    assert_eq!(plain_report.failed_runs, 2);
    assert!(plain_report.failure.is_some());
    assert!(plain_report.coverage.is_empty());
    assert_eq!(plain_report.coverage_verdict, None);
}

#[test]
fn system_mixed_pass_and_fail_evaluates_cover_on_passing_trials_only() {
    let sys = system();
    let mut rc = rc();
    rc.runs = 2;
    rc.keep_going = true;
    rc.cover = vec![
        CoverRequirement {
            label: "hit-in-passed".to_owned(),
            min_percent: 100.0,
        },
        CoverRequirement {
            label: "only-in-failed".to_owned(),
            min_percent: 0.0,
        },
    ];
    struct FailFirstThenPass {
        trial: usize,
    }
    impl SystemAdapter for FailFirstThenPass {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::Open { .. } | SystemNeed::Close { .. } => {
                    Ok(SystemAnswer::Host(HostReply::quiet()))
                }
                SystemNeed::Settle { .. } => Ok(SystemAnswer::Host(HostReply {
                    result: Some(json!({})),
                    ..HostReply::quiet()
                })),
                SystemNeed::DriverOpen { .. } => {
                    self.trial += 1;
                    plain()
                }
                SystemNeed::DriverReply { .. } | SystemNeed::DriverClose => plain(),
                SystemNeed::DriverChoices { .. } => result(&json!({ "choices": [] })),
                SystemNeed::DriverCheck { .. } => {
                    if self.trial == 1 {
                        Ok(SystemAnswer::Driver(DriverReply {
                            id: 0,
                            outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                                kind: tear_protocol::ErrorKind::Assert,
                                message: "first trial fails".to_owned(),
                                stack: None,
                                phase: None,
                                failure: Some(tear_protocol::FailureWire {
                                    name: Some("first".to_owned()),
                                    message: "first trial fails".to_owned(),
                                    expected: None,
                                    observed: None,
                                    pattern: None,
                                    known_bug: false,
                                    issue: None,
                                }),
                            }),
                            state: None,
                            labels: vec![Label::event("only-in-failed")],
                        }))
                    } else {
                        labeled(vec![Label::event("hit-in-passed")])
                    }
                }
                other => panic!("unexpected need {other:?}"),
            }
        }
    }
    let report = drive_system(
        explore_system(&sys, &rc),
        &mut FailFirstThenPass { trial: 0 },
    );
    assert_eq!(report.runs_executed, 2);
    assert_eq!(report.failed_runs, 1);
    assert!(report.failure.is_some());
    assert_eq!(report.coverage.len(), 2);
    assert_eq!(report.coverage[0].label, "hit-in-passed");
    assert_eq!(report.coverage[0].trials, 1);
    assert_eq!(report.coverage[0].percent, 100.0);
    assert_eq!(report.coverage[0].status, CoverageStatus::Met);
    assert_eq!(report.coverage[1].label, "only-in-failed");
    assert_eq!(report.coverage[1].trials, 0);
    assert_eq!(report.coverage[1].percent, 0.0);
    assert_eq!(report.coverage[1].status, CoverageStatus::Insufficient);
    assert_eq!(report.coverage_verdict, Some(CoverageVerdict::Fail));
    assert!(report
        .coverage_message
        .as_deref()
        .is_some_and(|m| m.starts_with("coverage not met after 1 passing trials:")));
}

#[test]
fn system_early_stop_failure_skips_coverage_unless_keep_going_or_all_trials_ran() {
    let sys = system();
    let cover = vec![
        CoverRequirement {
            label: "hit".to_owned(),
            min_percent: 50.0,
        },
        CoverRequirement {
            label: "rare".to_owned(),
            min_percent: 50.0,
        },
        CoverRequirement {
            label: "never".to_owned(),
            min_percent: 0.0,
        },
    ];
    struct FailOnThird {
        trial: usize,
    }
    impl SystemAdapter for FailOnThird {
        fn answer(&mut self, need: SystemNeed) -> SystemReply {
            match need {
                SystemNeed::Open { .. } | SystemNeed::Close { .. } => {
                    Ok(SystemAnswer::Host(HostReply::quiet()))
                }
                SystemNeed::Settle { .. } => Ok(SystemAnswer::Host(HostReply {
                    result: Some(json!({})),
                    ..HostReply::quiet()
                })),
                SystemNeed::DriverOpen { .. } => {
                    self.trial += 1;
                    plain()
                }
                SystemNeed::DriverReply { .. } | SystemNeed::DriverClose => plain(),
                SystemNeed::DriverChoices { .. } => result(&json!({ "choices": [] })),
                SystemNeed::DriverCheck { .. } => {
                    if self.trial == 3 {
                        Ok(SystemAnswer::Driver(DriverReply {
                            id: 0,
                            outcome: DriverReplyOutcome::Failed(tear_protocol::ReplyError {
                                kind: tear_protocol::ErrorKind::Assert,
                                message: "third trial fails".to_owned(),
                                stack: None,
                                phase: None,
                                failure: Some(tear_protocol::FailureWire {
                                    name: Some("third".to_owned()),
                                    message: "third trial fails".to_owned(),
                                    expected: None,
                                    observed: None,
                                    pattern: None,
                                    known_bug: false,
                                    issue: None,
                                }),
                            }),
                            state: None,
                            labels: Vec::new(),
                        }))
                    } else {
                        labeled(vec![Label::event("hit")])
                    }
                }
                other => panic!("unexpected need {other:?}"),
            }
        }
    }

    // Without --keep-going, stopping at trial 3 of 10 leaves coverage unchecked.
    let mut early_cfg = rc();
    early_cfg.runs = 10;
    early_cfg.keep_going = false;
    early_cfg.cover = cover.clone();
    let early = drive_system(
        explore_system(&sys, &early_cfg),
        &mut FailOnThird { trial: 0 },
    );
    assert_eq!(early.runs_executed, 3);
    assert_eq!(early.failed_runs, 1);
    assert!(early.failure.is_some());
    assert!(
        early
            .coverage
            .iter()
            .all(|c| c.status == CoverageStatus::Skipped),
        "{:?}",
        early.coverage
    );
    assert_eq!(early.coverage_verdict, None);
    assert!(early.coverage_message.is_none());
    assert!(early.coverage_replay_token.is_none());

    // With --keep-going, all 10 trials run and coverage is evaluated over the 9 passing trials.
    let mut keep_cfg = rc();
    keep_cfg.runs = 10;
    keep_cfg.keep_going = true;
    keep_cfg.cover = cover.clone();
    let kept = drive_system(
        explore_system(&sys, &keep_cfg),
        &mut FailOnThird { trial: 0 },
    );
    assert_eq!(kept.runs_executed, 10);
    assert_eq!(kept.failed_runs, 1);
    assert_eq!(kept.coverage[0].status, CoverageStatus::Met);
    assert_eq!(kept.coverage[1].status, CoverageStatus::Insufficient);
    assert_eq!(kept.coverage[2].status, CoverageStatus::Insufficient);
    assert_eq!(kept.coverage_verdict, Some(CoverageVerdict::Fail));

    // Without --keep-going, when the failure happens on the last planned trial (3 of 3),
    // every trial ran so coverage is still evaluated.
    let mut full_cfg = rc();
    full_cfg.runs = 3;
    full_cfg.keep_going = false;
    full_cfg.cover = cover;
    let full = drive_system(
        explore_system(&sys, &full_cfg),
        &mut FailOnThird { trial: 0 },
    );
    assert_eq!(full.runs_executed, 3);
    assert_eq!(full.failed_runs, 1);
    assert_eq!(full.coverage[0].status, CoverageStatus::Met);
    assert_eq!(full.coverage[1].status, CoverageStatus::Insufficient);
    assert_eq!(full.coverage_verdict, Some(CoverageVerdict::Fail));
}

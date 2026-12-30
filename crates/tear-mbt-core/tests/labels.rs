#[path = "support/single.rs"]
mod single;

use serde_json::{json, Value};
use single::{choice, info, Adapter, Did, FakeApp};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use tear_mbt_core::guided::{replay_guided, run_guided, GuidedConfig};
use tear_mbt_core::labels::{
    coverage_status, evaluate_coverage, CheckPoint, CoverageStatus, CoverageTracker,
    CoverageVerdict, LabelAggregate, MAX_DROPPED_KEYS,
};
use tear_mbt_core::run::HostError;
use tear_mbt_core::tape::{decode_token, StatefulHeader, StepFrame, Tape};
use tear_mbt_core::test::CoverRequirement;
use tear_mbt_core::test::{ChoiceWire, TestInfo};
use tear_protocol::{Label, OpenCall};

fn raw(value: &Value) -> Box<serde_json::value::RawValue> {
    serde_json::value::to_raw_value(value).expect("a JSON value")
}

fn frame(index: u64) -> StepFrame {
    StepFrame {
        phase: tear_mbt_core::tape::StepPhase::Fuzz,
        action_choice: tear_pbt_core::ChoiceAtom::new(index % 2, 2, 0),
        args_tape: tear_pbt_core::PlainTape::default(),
        sched_tape: Vec::new(),
        streams: Vec::new(),
    }
}

fn frames(n: usize) -> Vec<StepFrame> {
    (0..n as u64).map(frame).collect()
}

fn point(step: Option<usize>, prefix_len: usize, clean: bool, labels: Vec<Label>) -> CheckPoint {
    CheckPoint {
        step,
        prefix_len,
        labels,
        clean,
    }
}

fn commit(agg: &mut LabelAggregate, seed: u64, run: usize, nframes: usize, checks: &[CheckPoint]) {
    let frames = frames(nframes);
    agg.commit_trial(seed, run, 0, StatefulHeader::default(), &frames, checks);
}

#[test]
fn trial_dedup_counts_one_trial_and_all_check_points() {
    let mut agg = LabelAggregate::new();
    commit(
        &mut agg,
        1,
        0,
        2,
        &[
            point(None, 0, true, vec![Label::event("a")]),
            point(Some(0), 1, true, vec![Label::event("a")]),
            point(
                Some(1),
                2,
                true,
                vec![Label::event("a"), Label::in_category("phase", "b")],
            ),
        ],
    );
    commit(
        &mut agg,
        2,
        0,
        1,
        &[point(Some(0), 1, true, vec![Label::event("a")])],
    );
    commit(&mut agg, 3, 0, 0, &[]);
    let labels = agg.summaries();
    let a = labels.iter().find(|l| l.tag == "a").unwrap();
    assert_eq!((a.trials, a.steps), (2, 4));
    assert!((a.percent - 200.0 / 3.0).abs() < 1e-9);
    let b = labels.iter().find(|l| l.tag == "b").unwrap();
    assert_eq!(b.category.as_deref(), Some("phase"));
    assert_eq!((b.trials, b.steps), (1, 1));
    assert!((b.percent - 100.0 / 3.0).abs() < 1e-9);
}

#[test]
fn witness_is_shortest_clean_prefix_with_seed_then_run_tie_break() {
    let mut agg = LabelAggregate::new();
    commit(
        &mut agg,
        100,
        0,
        3,
        &[
            point(Some(0), 1, true, vec![Label::event("x")]),
            point(Some(1), 2, true, vec![Label::event("x")]),
        ],
    );
    let w = agg.summaries().into_iter().next().unwrap().witness.unwrap();
    assert_eq!(w.step, Some(0));
    assert_eq!(w.run_index, 0);
    let decoded = decode_token(&w.replay_token).unwrap();
    let Tape::Stateful(tape) = decoded.tape else {
        panic!("stateful token");
    };
    assert_eq!(tape.steps.len(), 1);
    assert_eq!(decoded.seed, 100);

    // Equal prefix length: the earliest run wins.
    commit(
        &mut agg,
        101,
        1,
        1,
        &[point(Some(0), 1, true, vec![Label::event("x")])],
    );
    let w = agg.summaries().into_iter().next().unwrap().witness.unwrap();
    assert_eq!((w.step, w.seed, w.run_index), (Some(0), 100, 0));

    // A shorter prefix from a later run wins.
    commit(
        &mut agg,
        102,
        2,
        2,
        &[point(None, 0, true, vec![Label::event("x")])],
    );
    let w = agg.summaries().into_iter().next().unwrap().witness.unwrap();
    assert_eq!((w.step, w.seed, w.run_index), (None, 102, 2));
    let decoded = decode_token(&w.replay_token).unwrap();
    let Tape::Stateful(tape) = decoded.tape else {
        panic!("stateful token");
    };
    assert!(tape.steps.is_empty());
}

#[test]
fn unclean_first_point_uses_earliest_clean_point_or_no_witness() {
    let mut agg = LabelAggregate::new();
    commit(
        &mut agg,
        1,
        0,
        2,
        &[
            point(Some(0), 1, false, vec![Label::event("x")]),
            point(Some(1), 2, true, vec![Label::event("x")]),
        ],
    );
    let w = agg.summaries().into_iter().next().unwrap().witness.unwrap();
    assert_eq!(w.step, Some(1));

    let mut dirty = LabelAggregate::new();
    commit(
        &mut dirty,
        1,
        0,
        1,
        &[point(Some(0), 1, false, vec![Label::event("x")])],
    );
    let summary = dirty.summaries().into_iter().next().unwrap();
    assert_eq!(summary.trials, 1);
    assert!(summary.witness.is_none());
}

#[test]
fn aggregate_cap_drops_new_keys_and_keeps_preregistered_cover_labels() {
    let mut agg = LabelAggregate::new();
    agg.pre_register(&[CoverRequirement {
        label: "cover".to_owned(),
        min_percent: 1.0,
    }]);
    let mut labels = Vec::new();
    for i in 0..300 {
        labels.push(Label::event(format!("l{i}")));
    }
    commit(&mut agg, 1, 0, 0, &[point(None, 0, true, labels)]);
    let summaries = agg.summaries();
    assert_eq!(summaries.len(), 256);
    assert_eq!(agg.labels_dropped(), 300 - 255);
    assert!(summaries.iter().any(|l| l.tag == "cover" && l.trials == 0));
    assert!(!summaries.iter().any(|l| l.tag == "l299"));
}

#[test]
fn dropped_count_is_a_lower_bound_past_the_hashed_set() {
    let mut agg = LabelAggregate::new();
    let mut labels = Vec::new();
    for i in 0..(MAX_DROPPED_KEYS + 400) {
        labels.push(Label::event(format!("d{i}")));
    }
    commit(&mut agg, 1, 0, 0, &[point(None, 0, true, labels)]);
    assert_eq!(agg.labels_dropped(), MAX_DROPPED_KEYS);
    assert!(agg.labels_dropped_at_least());
}

#[test]
fn merge_keeps_earlier_seed_on_equal_witness_prefix() {
    let mut first = LabelAggregate::new();
    commit(
        &mut first,
        1,
        0,
        1,
        &[point(Some(0), 1, true, vec![Label::event("x")])],
    );
    let mut second = LabelAggregate::new();
    commit(
        &mut second,
        2,
        0,
        1,
        &[point(Some(0), 1, true, vec![Label::event("x")])],
    );
    first.merge(second);
    let out = first.summaries();
    assert_eq!(out.len(), 1);
    assert_eq!(out[0].trials, 2);
    assert_eq!(out[0].witness.as_ref().unwrap().seed, 1);
}

#[test]
fn coverage_met_insufficient_and_message_witness() {
    let mut agg = LabelAggregate::new();
    let hit = vec![CoverRequirement {
        label: "hit".to_owned(),
        min_percent: 0.0,
    }];
    agg.pre_register(&hit);
    commit(
        &mut agg,
        1,
        0,
        1,
        &[point(Some(0), 1, true, vec![Label::event("hit")])],
    );
    let tracker = CoverageTracker::new(hit);
    let report = tracker.finalize(&agg);
    assert_eq!(report.verdict, Some(CoverageVerdict::Pass));
    assert!(report.message.is_none());

    let mut miss = LabelAggregate::new();
    let req = vec![CoverRequirement {
        label: "hit".to_owned(),
        min_percent: 50.0,
    }];
    miss.pre_register(&req);
    for run in 0..100 {
        let checks = if run == 0 {
            vec![point(Some(0), 1, true, vec![Label::event("hit")])]
        } else {
            Vec::new()
        };
        commit(&mut miss, 1, run, 1, &checks);
    }
    let tracker = CoverageTracker::new(req);
    let report = tracker.finalize(&miss);
    assert_eq!(report.verdict, Some(CoverageVerdict::Fail));
    let message = report.message.unwrap();
    assert_eq!(
        message,
        "coverage not met after 100 passing trials: hit in 1.0% of trials, needs 50%"
    );
    assert!(report.replay_token.is_some());
    assert_eq!(report.results[0].status, coverage_status(100, 1, 50.0));
}

#[test]
fn coverage_is_a_plain_observed_threshold() {
    // 2 of 4 passing trials hit the label: 50% meets 50% exactly and fails just above.
    let mut agg = LabelAggregate::new();
    let req = vec![
        CoverRequirement {
            label: "half".to_owned(),
            min_percent: 50.0,
        },
        CoverRequirement {
            label: "never".to_owned(),
            min_percent: 100.0,
        },
    ];
    agg.pre_register(&req);
    for run in 0..4 {
        let checks = if run < 2 {
            vec![point(Some(0), 1, true, vec![Label::event("half")])]
        } else {
            Vec::new()
        };
        commit(&mut agg, 1, run, 1, &checks);
    }
    let results = evaluate_coverage(&req, &agg);
    assert_eq!(results[0].trials, 2);
    assert_eq!(results[0].percent, 50.0);
    assert_eq!(results[0].status, CoverageStatus::Met);
    assert_eq!(results[1].trials, 0);
    assert_eq!(results[1].status, CoverageStatus::Insufficient);

    let report = CoverageTracker::new(req).finalize(&agg);
    assert_eq!(report.verdict, Some(CoverageVerdict::Fail));
    assert_eq!(
        report.message.as_deref(),
        Some("coverage not met after 4 passing trials: never in 0.0% of trials, needs 100% (never hit)")
    );

    // A threshold just above the observed share fails.
    let just_below = vec![CoverRequirement {
        label: "half".to_owned(),
        min_percent: 50.1,
    }];
    let results = evaluate_coverage(&just_below, &agg);
    assert_eq!(results[0].status, CoverageStatus::Insufficient);
    let report = CoverageTracker::new(just_below).finalize(&agg);
    assert_eq!(report.verdict, Some(CoverageVerdict::Fail));
    assert_eq!(
        report.message.as_deref(),
        Some("coverage not met after 4 passing trials: half in 50.0% of trials, needs 50.1%")
    );

    // Zero passing trials mark coverage skipped without a failing verdict.
    let mut empty = LabelAggregate::new();
    let req = vec![CoverRequirement {
        label: "never".to_owned(),
        min_percent: 0.0,
    }];
    empty.pre_register(&req);
    let results = evaluate_coverage(&req, &empty);
    assert_eq!(results[0].trials, 0);
    assert_eq!(results[0].percent, 0.0);
    assert_eq!(results[0].status, CoverageStatus::Skipped);
    let report = CoverageTracker::new(req).finalize(&empty);
    assert_eq!(report.verdict, None);
    assert!(report.message.is_none());
    assert_eq!(report.results[0].status, CoverageStatus::Skipped);
}

#[test]
fn coverage_status_skips_when_zero_passing_trials() {
    assert_eq!(coverage_status(0, 0, 0.0), CoverageStatus::Skipped);
    assert_eq!(coverage_status(0, 0, 50.0), CoverageStatus::Skipped);
    assert_eq!(coverage_status(0, 0, 0.0).as_str(), "skipped");
    assert_eq!(coverage_status(0, 0, 50.0).as_str(), "skipped");
    assert_eq!(coverage_status(1, 0, 0.0), CoverageStatus::Insufficient);
    assert_eq!(coverage_status(1, 0, 50.0), CoverageStatus::Insufficient);
}

struct Labeled {
    max_steps: u32,
    steps: usize,
    trial: usize,
    collect: bool,
    boot: bool,
    two_step: bool,
    fail_at: Option<usize>,
    fail_on_trial: Option<usize>,
    cover: Option<Vec<CoverRequirement>>,
    labels: Vec<Label>,
}

impl Default for Labeled {
    fn default() -> Self {
        Self {
            max_steps: 4,
            steps: 0,
            trial: 0,
            collect: false,
            boot: false,
            two_step: false,
            fail_at: None,
            fail_on_trial: None,
            cover: None,
            labels: Vec::new(),
        }
    }
}

impl Labeled {
    fn info(&self) -> TestInfo {
        let mut info = info("labeled", self.max_steps);
        info.cover = self.cover.clone();
        info
    }
}

impl FakeApp for Labeled {
    fn test(&self) -> TestInfo {
        self.info()
    }

    fn open(
        &mut self,
        _test: &str,
        _seed: u64,
        _bug: Option<&str>,
    ) -> Result<tear_mbt_core::run::Opened, HostError> {
        self.steps = 0;
        self.trial += 1;
        self.labels.clear();
        Ok(tear_mbt_core::run::Opened {
            state: Some(json!({ "steps": 0 })),
            ..Default::default()
        })
    }

    fn choices(&mut self, _now_ns: u64, _calls: &[OpenCall]) -> Result<Vec<ChoiceWire>, HostError> {
        Ok(vec![choice(json!({ "kind": "inc" }))])
    }

    fn act(
        &mut self,
        _action: &Value,
        _schedule: Option<&tear_mbt_core::schedule::Schedule>,
    ) -> Result<Did, HostError> {
        self.steps += 1;
        Ok(Did::ok(json!(self.steps)))
    }

    fn check(&mut self) -> Vec<tear_mbt_core::test::FailureWire> {
        self.labels.clear();
        if !self.collect {
            return Vec::new();
        }
        if self.steps == 0 && self.boot {
            self.labels.push(Label::event("boot"));
        }
        if self.two_step && self.steps >= 2 {
            self.labels.push(Label::event("two-step"));
        }
        if self.fail_on_trial.is_some_and(|t| self.trial == t) && self.steps >= 1 {
            return vec![single::named("third", "third trial failed")];
        }
        if self.fail_at.is_some_and(|at| self.steps >= at) {
            self.labels.push(Label::event("failing"));
            return vec![single::named("late", "failed")];
        }
        Vec::new()
    }

    fn labels(&self) -> Vec<Label> {
        self.labels.clone()
    }
}

fn run_labeled(app: Labeled, runs: usize, max_steps: usize) -> tear_mbt_core::guided::GuidedReport {
    let cfg = GuidedConfig::new()
        .with_test("labeled")
        .with_seed(5)
        .with_runs(runs)
        .with_max_steps(max_steps)
        .without_shrinking();
    let mut host = Adapter::new(app);
    run_guided(&mut host, &cfg)
}

#[test]
fn guided_witness_replays_and_shows_label_at_last_step() {
    let app = Labeled {
        collect: true,
        two_step: true,
        ..Default::default()
    };
    let report = run_labeled(app, 3, 3);
    assert!(report.failure.is_none());
    let summary = report
        .labels
        .iter()
        .find(|l| l.tag == "two-step")
        .expect("label reported");
    let witness = summary.witness.as_ref().expect("witness");
    assert_eq!(witness.step, Some(1));
    let token = witness.replay_token.clone();
    let cfg = GuidedConfig::new().with_test("labeled");
    let mut host = Adapter::new(Labeled {
        collect: true,
        two_step: true,
        ..Default::default()
    });
    let replay = replay_guided(&mut host, &token, &cfg).expect("token decodes");
    assert!(replay.failure.is_none(), "{:?}", replay.failure);
    assert_eq!(replay.steps.len(), 2);
    assert!(replay.steps[1].labels.iter().any(|l| l.tag == "two-step"));
    assert!(replay.labels.is_empty(), "replay carries no aggregate");
}

#[test]
fn guided_boot_witness_replays_zero_steps() {
    let app = Labeled {
        collect: true,
        boot: true,
        ..Default::default()
    };
    let report = run_labeled(app, 2, 2);
    let summary = report
        .labels
        .iter()
        .find(|l| l.tag == "boot")
        .expect("boot label");
    let witness = summary.witness.as_ref().unwrap();
    assert_eq!(witness.step, None);
    let cfg = GuidedConfig::new().with_test("labeled");
    let mut host = Adapter::new(Labeled {
        collect: true,
        boot: true,
        ..Default::default()
    });
    let replay = replay_guided(&mut host, &witness.replay_token, &cfg).unwrap();
    assert!(replay.failure.is_none());
    assert!(replay.steps.is_empty());
    assert!(replay.boot_labels.iter().any(|l| l.tag == "boot"));
}

#[test]
fn guided_failing_trials_and_shrink_do_not_commit_labels() {
    let app = Labeled {
        collect: true,
        fail_at: Some(2),
        ..Default::default()
    };
    let cfg = GuidedConfig::new()
        .with_test("labeled")
        .with_seed(5)
        .with_runs(1)
        .with_max_steps(4);
    let mut host = Adapter::new(app);
    let report = run_guided(&mut host, &cfg);
    assert!(report.failure.is_some());
    assert!(report.labels.is_empty(), "{:?}", report.labels);

    // A shrink re-runs failing candidates, none of which commit labels.
    let token = report.last_replay_token.expect("failing token");
    let mut host = Adapter::new(Labeled {
        collect: true,
        fail_at: Some(2),
        ..Default::default()
    });
    let shrunk = tear_mbt_core::guided::shrink_token(&mut host, &token, &cfg).unwrap();
    assert!(shrunk.is_some());
}

#[test]
fn collect_does_not_change_tokens_or_steps() {
    let with = run_labeled(
        Labeled {
            collect: true,
            two_step: true,
            ..Default::default()
        },
        4,
        3,
    );
    let without = run_labeled(
        Labeled {
            collect: false,
            two_step: true,
            ..Default::default()
        },
        4,
        3,
    );
    assert_eq!(with.last_replay_token, without.last_replay_token);
    let actions = |r: &tear_mbt_core::guided::GuidedReport| {
        r.steps
            .iter()
            .map(|s| json!({ "index": s.index, "step": s.step, "reply": s.reply }))
            .collect::<Vec<_>>()
    };
    assert_eq!(actions(&with), actions(&without));
}

#[test]
fn guided_cover_met_fails_and_stopped_run_evaluates_threshold() {
    let met = run_labeled(
        Labeled {
            max_steps: 1,
            collect: true,
            boot: true,
            cover: Some(vec![CoverRequirement {
                label: "boot".to_owned(),
                min_percent: 0.0,
            }]),
            ..Default::default()
        },
        3,
        1,
    );
    assert_eq!(
        met.runs_executed, 3,
        "cover never extends the declared runs"
    );
    assert_eq!(met.coverage_verdict, Some(CoverageVerdict::Pass));
    assert!(met.coverage.iter().all(|c| c.status == CoverageStatus::Met));

    let fail = run_labeled(
        Labeled {
            max_steps: 1,
            cover: Some(vec![CoverRequirement {
                label: "never".to_owned(),
                min_percent: 100.0,
            }]),
            ..Default::default()
        },
        1,
        1,
    );
    assert_eq!(fail.runs_executed, 1);
    assert_eq!(fail.coverage_verdict, Some(CoverageVerdict::Fail));
    let message = fail.coverage_message.unwrap();
    assert_eq!(
        message,
        "coverage not met after 1 passing trials: never in 0.0% of trials, needs 100% (never hit)"
    );

    let never = run_labeled(
        Labeled {
            max_steps: 1,
            cover: Some(vec![CoverRequirement {
                label: "never".to_owned(),
                min_percent: 0.0,
            }]),
            ..Default::default()
        },
        1,
        1,
    );
    assert_eq!(never.runs_executed, 1, "no automatic extension");
    assert_eq!(never.coverage_verdict, Some(CoverageVerdict::Fail));
    assert_eq!(never.coverage[0].status, CoverageStatus::Insufficient);

    // Stop callback after one trial of five: cover evaluates the one trial it ran.
    let calls = Arc::new(AtomicUsize::new(0usize));
    let stop_calls = Arc::clone(&calls);
    let cfg = GuidedConfig::new()
        .with_test("labeled")
        .with_seed(5)
        .with_runs(5)
        .with_max_steps(1)
        .without_shrinking()
        .with_should_stop(tear_mbt_core::guided::StopCallback::new(move || {
            stop_calls.fetch_add(1, Ordering::SeqCst) + 1 > 1
        }));
    let mut host = Adapter::new(Labeled {
        max_steps: 1,
        cover: Some(vec![CoverRequirement {
            label: "never".to_owned(),
            min_percent: 0.0,
        }]),
        ..Default::default()
    });
    let stopped = run_guided(&mut host, &cfg);
    assert!(stopped.stopped_early);
    assert_eq!(stopped.runs_executed, 1);
    assert_eq!(stopped.coverage_verdict, Some(CoverageVerdict::Fail));
    assert_eq!(stopped.coverage[0].status, CoverageStatus::Insufficient);
}

#[test]
fn guided_zero_passing_trials_reports_cover_without_verdict() {
    let app = Labeled {
        max_steps: 1,
        collect: true,
        fail_at: Some(1),
        cover: Some(vec![CoverRequirement {
            label: "never".to_owned(),
            min_percent: 0.0,
        }]),
        ..Default::default()
    };
    let report = run_labeled(app, 1, 1);
    assert!(report.failure.is_some());
    assert_eq!(report.runs_executed, 1);
    assert_eq!(report.coverage.len(), 1);
    assert_eq!(report.coverage[0].trials, 0);
    assert_eq!(report.coverage[0].status, CoverageStatus::Skipped);
    assert_eq!(report.coverage_verdict, None);
    assert!(report.coverage_message.is_none());
    assert!(report.coverage_replay_token.is_none());
}

#[test]
fn guided_early_stop_failure_skips_coverage_unless_keep_going_or_all_trials_ran() {
    let make_app = || Labeled {
        max_steps: 1,
        collect: true,
        boot: true,
        fail_on_trial: Some(3),
        cover: Some(vec![
            CoverRequirement {
                label: "boot".to_owned(),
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
        ]),
        ..Default::default()
    };

    // Without --keep-going, stopping at trial 3 of 10 skips coverage evaluation.
    let early = run_labeled(make_app(), 10, 1);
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
    let keep_cfg = GuidedConfig::new()
        .with_test("labeled")
        .with_seed(5)
        .with_runs(10)
        .with_max_steps(1)
        .with_keep_going()
        .without_shrinking();
    let mut keep_host = Adapter::new(make_app());
    let kept = run_guided(&mut keep_host, &keep_cfg);
    assert_eq!(kept.runs_executed, 10);
    assert_eq!(kept.failed_runs, 1);
    assert_eq!(kept.coverage[0].status, CoverageStatus::Met);
    assert_eq!(kept.coverage[1].status, CoverageStatus::Insufficient);
    assert_eq!(kept.coverage[2].status, CoverageStatus::Insufficient);
    assert_eq!(kept.coverage_verdict, Some(CoverageVerdict::Fail));

    // Without --keep-going, when the failure happens on the last planned trial (3 of 3),
    // every trial ran so coverage is still evaluated.
    let full = run_labeled(make_app(), 3, 1);
    assert_eq!(full.runs_executed, 3);
    assert_eq!(full.failed_runs, 1);
    assert_eq!(full.coverage[0].status, CoverageStatus::Met);
    assert_eq!(full.coverage[1].status, CoverageStatus::Insufficient);
    assert_eq!(full.coverage_verdict, Some(CoverageVerdict::Fail));
}

#[test]
fn guided_replay_does_not_evaluate_cover() {
    let app = Labeled {
        collect: true,
        boot: true,
        cover: Some(vec![CoverRequirement {
            label: "boot".to_owned(),
            min_percent: 0.0,
        }]),
        ..Default::default()
    };
    let report = run_labeled(app, 1, 1);
    let token = report.last_replay_token.unwrap();
    let cfg = GuidedConfig::new().with_test("labeled");
    let mut host = Adapter::new(Labeled {
        collect: true,
        boot: true,
        cover: Some(vec![CoverRequirement {
            label: "boot".to_owned(),
            min_percent: 0.0,
        }]),
        ..Default::default()
    });
    let replay = replay_guided(&mut host, &token, &cfg).unwrap();
    assert!(replay.coverage.is_empty());
    assert_eq!(replay.coverage_verdict, None);
    assert!(replay.labels.is_empty());
}

#[test]
fn merge_label_summaries_respects_seed_order_and_passing_counts() {
    use tear_mbt_core::labels::merge_label_summaries;
    let w = |seed: u64, run: usize, k: usize| tear_mbt_core::labels::LabelWitness {
        replay_token: format!("t{seed}"),
        step: if k == 0 { None } else { Some(k - 1) },
        seed,
        run_index: run,
        prefix_len: k,
        seed_rank: 0,
    };
    let a = vec![tear_mbt_core::labels::LabelSummary {
        tag: "x".to_owned(),
        category: None,
        trials: 1,
        steps: 2,
        percent: 50.0,
        witness: Some(w(1, 2, 2)),
    }];
    let b = vec![tear_mbt_core::labels::LabelSummary {
        tag: "x".to_owned(),
        category: None,
        trials: 1,
        steps: 1,
        percent: 50.0,
        witness: Some(w(2, 0, 2)),
    }];
    let merged = merge_label_summaries(&[(2, a), (2, b)]);
    assert_eq!(merged.len(), 1);
    assert_eq!((merged[0].trials, merged[0].steps), (2, 3));
    assert_eq!(merged[0].percent, 50.0);
    assert_eq!(merged[0].witness.as_ref().unwrap().seed, 1);
}

// Keep the unused-raw helper from tripping warnings in this test target.
#[test]
fn raw_helper_round_trips() {
    assert_eq!(raw(&json!(1)).get(), "1");
}

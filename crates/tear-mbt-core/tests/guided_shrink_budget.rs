//! Guided shrinking's max_trials budget covers every phase: schedule shrinking before and
//! after the stateful pass, and the stateful pass itself.

use serde_json::json;
use tear_mbt_core::run::{
    Acted, Checked, ChoicesReply, HostAdapter, HostCaps, Idle, Need, Opened, Reply, RoundReply,
    StreamLogs,
};
use tear_mbt_core::schedule::ScheduleLog;
use tear_mbt_core::tape::{encode_token, StatefulTape, StepFrame, StepPhase, Tape, DB_STREAM};
use tear_mbt_core::test::TestInfo;
use tear_mbt_core::{shrink_token, ChoiceWire, FailureWire, GuidedConfig, ReplayDecision};
use tear_pbt_core::shrink::ShrinkConfig;
use tear_pbt_core::{ChoiceAtom, PlainTape};
use tear_protocol::{Schedule, StepScheduler, StepSchedulerOptions, Task};

const MIN_STEPS: usize = 8;

/// A host that fails only after at least MIN_STEPS actions and only when a database choice
/// point ran the second statement. The tape has MIN_STEPS mandatory steps and a database
/// deviation, so schedule shrinking runs before and after stateful shrinking, and stateful
/// shrinking cannot delete any step.
#[derive(Default)]
struct BudgetHost {
    steps: usize,
    deviated: bool,
    opens: usize,
}

impl BudgetHost {
    fn tasks() -> [Task; 2] {
        [
            Task::new("1").labeled("c1: UPDATE accounts"),
            Task::new("2").labeled("c2: UPDATE accounts"),
        ]
    }

    fn pick(schedule: Option<&Schedule>, tasks: &[Task]) -> (usize, ScheduleLog) {
        let mut sched = StepScheduler::new(StepSchedulerOptions::default());
        sched.begin(schedule.cloned());
        let pick = sched.pick(tasks);
        (pick, sched.log())
    }
}

impl HostAdapter for BudgetHost {
    fn answer(&mut self, need: Need) -> Reply {
        match need {
            Need::Describe => Reply::Described(Ok(vec![TestInfo {
                id: "budget".to_owned(),
                description: None,
                max_steps: Some(32),
                bug: None,
                services: None,
                hosts: vec!["app".to_owned()],
                concurrency: None,
                allow_pending: None,
                processes: None,
                cover: None,
            }])),
            Need::Open { .. } => {
                self.steps = 0;
                self.deviated = false;
                self.opens += 1;
                Reply::Opened(Ok(Opened {
                    caps: HostCaps { schedules: true },
                    ..Opened::default()
                }))
            }
            Need::Choices { .. } => Reply::Choices(Ok(ChoicesReply {
                choices: vec![ChoiceWire::Exact {
                    weight: None,
                    action: serde_json::value::to_raw_value(&json!({ "kind": "tick" })).unwrap(),
                }],
                ..ChoicesReply::default()
            })),
            Need::Act { schedules, .. } => {
                let (db_pick, db_log) = Self::pick(schedules.db.as_ref(), &Self::tasks());
                if db_pick == 1 {
                    self.deviated = true;
                }
                self.steps += 1;
                Reply::Acted(Ok(Acted {
                    result: json!(null),
                    commands: Vec::new(),
                    state: None,
                    events: Vec::new(),
                    log: Some(StreamLogs {
                        runtime: None,
                        db: Some(db_log),
                    }),
                }))
            }
            Need::Round { .. } => Reply::Rounded(Ok(RoundReply {
                results: Vec::new(),
                commands: Vec::new(),
                state: None,
                events: Vec::new(),
                log: None,
            })),
            Need::ServiceReply { .. } => Reply::ServiceReplied(Ok(())),
            Need::Advance { .. } => Reply::Advanced(Ok(Idle::default())),
            Need::Turn { .. } => Reply::Turned(Ok(Idle::default())),
            Need::Settle => Reply::Settled(Ok(Idle {
                snapshot: Some(json!({})),
                ..Idle::default()
            })),
            Need::Reply { .. } => Reply::Replied(Ok(Idle::default())),
            Need::Check { .. } => {
                let failures = if self.steps >= MIN_STEPS && self.deviated {
                    vec![FailureWire {
                        name: Some("order".to_owned()),
                        message: "the second statement reached the database first".to_owned(),
                        expected: None,
                        observed: None,
                        pattern: None,
                        known_bug: false,
                        issue: None,
                    }]
                } else {
                    Vec::new()
                };
                Reply::Checked(Ok(Checked {
                    failures,
                    ..Checked::default()
                }))
            }
            Need::Close => Reply::Done(Ok(())),
        }
    }
}

fn dev(at: u32, pick: u32) -> ReplayDecision {
    ReplayDecision {
        at,
        pick,
        among: None,
        nth: None,
    }
}

fn frame() -> StepFrame {
    let mut frame = StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(0, 1, 0),
        PlainTape::default(),
        Vec::new(),
    );
    frame.set_stream(DB_STREAM, vec![dev(0, 1)]);
    frame
}

fn token() -> String {
    encode_token(
        3,
        &Tape::Stateful(StatefulTape {
            header: Default::default(),
            steps: (0..MIN_STEPS).map(|_| frame()).collect(),
        }),
    )
}

#[test]
fn guided_shrinking_counts_every_trial_against_max_trials() {
    let max_trials = 8;
    let cfg = GuidedConfig::new()
        .with_test("budget")
        .with_shrink_config(ShrinkConfig {
            max_trials,
            max_stalls: 200,
        });
    let mut host = BudgetHost::default();
    let failure = shrink_token(&mut host, &token(), &cfg)
        .expect("a stateful token")
        .expect("the planted failure reproduces");

    // Every candidate trial opens the host once; the initial replay is not a shrink trial.
    assert_eq!(
        host.opens - 1,
        failure.shrink_trials,
        "reported shrink_trials matches the trials actually run"
    );
    assert!(
        failure.shrink_trials <= max_trials,
        "spent {} shrink trials for a max_trials budget of {max_trials}",
        failure.shrink_trials
    );
    assert_eq!(
        failure.shrink_trials, max_trials,
        "the shrink workload can spend the whole budget"
    );
}

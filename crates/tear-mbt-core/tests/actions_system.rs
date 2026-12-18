//! System action coverage: route-qualified offered/chosen tags over explored trials.

use serde_json::{json, Value};
use tear_mbt_core::system::{
    drive_system, explore_system, HostReply, Links, SystemAdapter, SystemAnswer, SystemConfig,
    SystemNeed, SystemReply, SystemRunConfig,
};
use tear_mbt_core::{
    merge_action_summaries, ActionMergePart, ActionSummary, ActionWeight, MergedActions,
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

struct Actions;

impl SystemAdapter for Actions {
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
            SystemNeed::DriverChoices { .. } => result(&json!({
                "choices": [
                    { "action": { "app": { "kind": "inc" } } },
                    { "action": { "app": { "kind": "rare" } } }
                ]
            })),
            SystemNeed::DriverAct { .. } => result(&json!({ "commands": [] })),
            SystemNeed::DriverCheck { .. } => plain(),
            other => panic!("unexpected need {other:?}"),
        }
    }
}

fn system() -> SystemConfig {
    SystemConfig::new([("app", vec!["app"])], Vec::<String>::new())
        .links(Links::default().allow("app", ["app"]))
}

#[test]
fn system_explore_reports_route_qualified_offered_and_chosen_actions() {
    let weights = [ActionWeight::new("app/rare", 0)];
    let rc = SystemRunConfig {
        runs: 2,
        seed: 3,
        max_steps: 3,
        action_weights: &weights,
        test_id: "actions".to_owned(),
        ..SystemRunConfig::default()
    };
    let report = drive_system(explore_system(&system(), &rc), &mut Actions);
    assert!(report.failure.is_none(), "{:?}", report.failure);
    assert_eq!(report.actions_dropped, 0);
    assert_eq!(
        report.actions,
        vec![
            ActionSummary {
                tag: "app/inc".to_owned(),
                offered: 6,
                chosen: 6,
                trials: 2,
            },
            ActionSummary {
                tag: "app/rare".to_owned(),
                offered: 6,
                chosen: 0,
                trials: 0,
            },
        ]
    );
}

struct ManyActions {
    start: usize,
}

impl SystemAdapter for ManyActions {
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
            | SystemNeed::DriverClose
            | SystemNeed::DriverCheck { .. } => plain(),
            SystemNeed::DriverChoices { .. } => {
                let choices: Vec<Value> = (self.start..self.start + 300)
                    .map(|i| json!({ "action": { "app": { "kind": format!("a{i:03}") } } }))
                    .collect();
                result(&json!({ "choices": choices }))
            }
            SystemNeed::DriverAct { .. } => result(&json!({ "commands": [] })),
            other => panic!("unexpected need {other:?}"),
        }
    }
}

fn run_many(start: usize, seed: u64) -> tear_mbt_core::SystemReport {
    let rc = SystemRunConfig {
        runs: 1,
        seed,
        max_steps: 1,
        test_id: "many-actions".to_owned(),
        ..SystemRunConfig::default()
    };
    let report = drive_system(explore_system(&system(), &rc), &mut ManyActions { start });
    assert!(report.failure.is_none(), "{:?}", report.failure);
    assert_eq!(report.actions.len(), 256);
    assert_eq!(report.actions_dropped, 44);
    assert_eq!(report.actions_dropped_tags.len(), 44);
    assert!(!report.actions_dropped_at_least);
    report
}

fn merge_reports(
    first: &tear_mbt_core::SystemReport,
    second: &tear_mbt_core::SystemReport,
) -> MergedActions {
    merge_action_summaries(&[
        ActionMergePart {
            actions: first.actions.clone(),
            dropped_tags: first.actions_dropped_tags.clone(),
            dropped_at_least: first.actions_dropped_at_least,
        },
        ActionMergePart {
            actions: second.actions.clone(),
            dropped_tags: second.actions_dropped_tags.clone(),
            dropped_at_least: second.actions_dropped_at_least,
        },
    ])
}

#[test]
fn merging_system_seeds_counts_dropped_tags_once() {
    let same = merge_reports(&run_many(0, 1), &run_many(0, 2));
    assert_eq!(same.actions.len(), 256);
    assert_eq!(same.dropped(), 44);
    assert!(!same.actions.is_empty());

    let shifted = merge_reports(&run_many(0, 1), &run_many(44, 2));
    assert_eq!(shifted.actions.len(), 256);
    assert_eq!(shifted.dropped(), 88);
}

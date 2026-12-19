use serde_json::{json, Value};
use tear_mbt_core::system::{
    drive_system, explore_system, HostReply, Links, SystemAdapter, SystemAnswer, SystemConfig,
    SystemNeed, SystemReply, SystemRunConfig, TurnItem,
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

struct Timers {
    opened: u64,
    settled: Option<u64>,
    fired: Vec<u64>,
}

impl SystemAdapter for Timers {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        match need {
            SystemNeed::Open { now_ns, .. } => {
                self.opened = now_ns;
                Ok(SystemAnswer::Host(HostReply {
                    next_timer_ns: Some(now_ns + 100_000_000),
                    ..HostReply::quiet()
                }))
            }
            SystemNeed::Turn { item, now_ns, .. } => {
                let mut r = HostReply::quiet();
                if matches!(item, TurnItem::Timers) {
                    // A timer every 100 ms: the boot settle fires two, and the
                    // advance loop then meets ones past its target.
                    self.fired.push(now_ns);
                    r.next_timer_ns = Some(now_ns + 100_000_000);
                }
                Ok(SystemAnswer::Host(r))
            }
            SystemNeed::Settle { now_ns, .. } => {
                self.settled = Some(now_ns);
                Ok(SystemAnswer::Host(HostReply {
                    result: Some(json!({})),
                    ..HostReply::quiet()
                }))
            }
            SystemNeed::Close { .. } => Ok(SystemAnswer::Host(HostReply::quiet())),
            SystemNeed::DriverOpen { .. }
            | SystemNeed::DriverReply { .. }
            | SystemNeed::DriverClose => plain(),
            SystemNeed::DriverChoices { world } => {
                let choices = if world.step == 1 {
                    vec![json!({ "action": { "env": { "kind": "advance", "by": { "ms": 150 } } } })]
                } else {
                    Vec::new()
                };
                result(&json!({ "choices": choices }))
            }
            SystemNeed::DriverAct { actions, .. } => {
                let commands: Vec<_> = actions
                    .iter()
                    .filter(|action| action["env"].is_object())
                    .map(|_| json!({ "env": { "kind": "advance", "by": { "ms": 150 } } }))
                    .collect();
                result(&json!({ "commands": commands }))
            }
            SystemNeed::DriverCheck { .. } => plain(),
            other => panic!("unexpected need {other:?}"),
        }
    }
}

#[test]
fn env_advance_stops_at_its_target_and_does_not_fire_later_timers() {
    let sys =
        SystemConfig::new([("app", vec!["app"])], Vec::<String>::new()).links(Links::default());
    let rc = SystemRunConfig {
        runs: 1,
        seed: 7,
        max_steps: 1,
        test_id: "advance-target".to_owned(),
        ..SystemRunConfig::default()
    };
    let mut host = Timers {
        opened: 0,
        settled: None,
        fired: Vec::new(),
    };
    let report = drive_system(explore_system(&sys, &rc), &mut host);
    assert!(report.failure.is_none(), "{:?}", report.failure);
    // The boot settle fires the timers at 100 and 200 ms; the advance from
    // 200 ms by 150 ms then fires 300 ms inside the loop and ends at 350 ms
    // without firing 400 ms, which an unclamped loop settle would reach.
    assert_eq!(
        host.fired,
        vec![
            host.opened + 100_000_000,
            host.opened + 200_000_000,
            host.opened + 300_000_000
        ]
    );
    assert_eq!(host.settled, Some(host.opened + 350_000_000));
}

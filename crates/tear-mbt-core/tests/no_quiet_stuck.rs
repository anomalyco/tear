//! A step that never goes quiet names the node that keeps setting a timer for a time already past.

use serde_json::{json, Value};
use tear_mbt_core::system::{
    drive_system, explore_system, HostReply, StuckTimer, SystemAdapter, SystemAnswer, SystemConfig,
    SystemFailureKind, SystemNeed, SystemReply, SystemRunConfig,
};
use tear_protocol::DriverReply;

/// A host whose timer, each time it fires, is set again for `next(clock, last due time)`.
struct Again {
    due: u64,
    next: fn(u64, u64) -> u64,
}

impl SystemAdapter for Again {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        let mut reply = HostReply::quiet();
        match need {
            SystemNeed::Open { .. } => reply.next_timer_ns = Some(self.due),
            SystemNeed::Turn { now_ns, .. } => {
                self.due = (self.next)(now_ns, self.due);
                reply.next_timer_ns = Some(self.due);
            }
            SystemNeed::Settle { .. } => {
                reply.next_timer_ns = Some(self.due);
                reply.result = Some(json!({}));
            }
            SystemNeed::Close { .. } => {}
            _ => return Ok(SystemAnswer::Driver(DriverReply::quiet(0))),
        }
        Ok(SystemAnswer::Host(reply))
    }
}

/// The failure of a trial whose timer starts due at `due`, as its JSON kind.
fn fail(due: u64, next: fn(u64, u64) -> u64) -> (Vec<StuckTimer>, Value) {
    let sys = SystemConfig::new([("app", vec!["app"])], Vec::<String>::new()).turn_limit(50);
    let rc = SystemRunConfig {
        runs: 1,
        max_steps: 1,
        test_id: "again".to_owned(),
        ..SystemRunConfig::default()
    };
    let report = drive_system(explore_system(&sys, &rc), &mut Again { due, next });
    let failure = report.failure.expect("it never goes quiet").kind;
    let SystemFailureKind::NoQuiet { stuck, .. } = &failure else {
        panic!("{failure:?}");
    };
    (stuck.clone(), serde_json::to_value(&failure).expect("JSON"))
}

#[test]
fn a_timer_set_again_for_one_past_time_is_named_with_that_time() {
    let (stuck, json) = fail(1_000_000, |_, due| due);
    let app = StuckTimer {
        node: "app".to_owned(),
        due_ns: 1_000_000,
    };
    assert_eq!(stuck, [app]);
    assert_eq!(
        json["stuck"],
        json!([{ "node": "app", "due_ns": 1_000_000 }])
    );
}

#[test]
fn a_timer_that_moves_forward_is_not_stuck() {
    // With the clock, and behind it: both run out of turns, and neither is blamed.
    for next in [|now, _| now + 1, |_, due| due + 1] as [fn(u64, u64) -> u64; 2] {
        let (stuck, json) = fail(1_000_000, next);
        assert_eq!(stuck, []);
        assert_eq!(json.get("stuck"), None);
    }
}

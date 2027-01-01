//! Allocation checks for message bodies and node snapshots in system trials.

use serde_json::{json, value::to_raw_value, Value};
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use tear_mbt_core::system::{
    drive_system, explore_system, Body, HostReply, Links, Message, MessageKind, NodeInfo,
    StepCommand, StepNext, SystemAdapter, SystemAnswer, SystemConfig, SystemNeed, SystemNext,
    SystemReply, SystemRunConfig, SystemStepper,
};
use tear_protocol::{Delivery, DriverReply, DriverReplyOutcome};

thread_local! {
    static ALLOCATIONS: Cell<usize> = const { Cell::new(0) };
}

struct CountingAllocator;

// SAFETY: Each operation forwards the original pointer, layout and size to System.
// The counter uses a const-initialized Cell and never allocates or panics on overflow.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        let _ = ALLOCATIONS.try_with(|count| count.set(count.get().wrapping_add(1)));
        unsafe { System.alloc(layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, new_size: usize) -> *mut u8 {
        let _ = ALLOCATIONS.try_with(|count| count.set(count.get().wrapping_add(1)));
        unsafe { System.realloc(ptr, layout, new_size) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

struct OneDelivery {
    outgoing: Option<Message>,
    deliveries: Vec<Delivery>,
}

impl SystemAdapter for OneDelivery {
    fn answer(&mut self, need: SystemNeed) -> SystemReply {
        let mut reply = HostReply::quiet();
        match need {
            SystemNeed::Open { host, .. } if host == "sender" => {
                reply.out.extend(self.outgoing.take());
            }
            SystemNeed::Open { .. }
            | SystemNeed::Turn { .. }
            | SystemNeed::Settle { .. }
            | SystemNeed::Close { .. } => {}
            SystemNeed::DriverCheck { world } => {
                self.deliveries = world.deliveries;
                return Ok(SystemAnswer::Driver(DriverReply::quiet(0)));
            }
            SystemNeed::DriverOpen { .. } | SystemNeed::DriverClose => {
                return Ok(SystemAnswer::Driver(DriverReply::quiet(0)));
            }
            other => panic!("unexpected need {other:?}"),
        }
        Ok(SystemAnswer::Host(reply))
    }
}

fn delivery_allocations(text: String) -> usize {
    let sys = SystemConfig::new(
        [("sender", vec!["sender"]), ("receiver", vec!["receiver"])],
        std::iter::empty::<&str>(),
    )
    .links(Links::default().allow("sender", ["receiver"]));
    let rc = SystemRunConfig {
        runs: 1,
        max_steps: 0,
        ..SystemRunConfig::default()
    };
    let kind = MessageKind::Request {
        method: "POST".to_owned(),
        url: "http://receiver.tear.test/upload".to_owned(),
        headers: Default::default(),
        body: Some(Body::text(text)),
        cf: false,
    };
    let expected = serde_json::to_string(&kind).unwrap();
    let mut adapter = OneDelivery {
        outgoing: Some(Message {
            seq: 0,
            conn: "sender/1".to_owned(),
            from: "sender".to_owned(),
            to: "receiver".to_owned(),
            kind,
        }),
        deliveries: Vec::new(),
    };

    let before = ALLOCATIONS.with(Cell::get);
    let report = drive_system(explore_system(&sys, &rc), &mut adapter);
    let allocations = ALLOCATIONS.with(Cell::get) - before;

    assert!(report.failure.is_none(), "{:?}", report.failure);
    let [delivery] = adapter.deliveries.as_slice() else {
        panic!("expected one delivery, got {}", adapter.deliveries.len());
    };
    assert!(
        delivery.from == "sender"
            && delivery.to == "receiver"
            && delivery.kind == "request"
            && delivery.payload.get() == expected,
        "the driver must receive the original request and body"
    );
    allocations
}

// Reset the first call and reuse its connection name in the same host reply.
// Count boot separately from the next world, which sees just the second call.
fn service_allocations(aborted: &str, zeros: usize) -> (usize, usize) {
    let sys = SystemConfig::new([("sender", vec!["sender"])], ["api"])
        .links(Links::default().allow("sender", ["api"]));
    let rc = SystemRunConfig {
        runs: 1,
        ..SystemRunConfig::default()
    };
    let items = "0,".repeat(zeros);
    let expected = format!("[{items}1]");
    let message = |kind| Message {
        seq: 0,
        conn: "sender/1".to_owned(),
        from: "sender".to_owned(),
        to: "api".to_owned(),
        kind,
    };
    let post = |text| {
        message(MessageKind::Request {
            method: "POST".to_owned(),
            url: "http://api.tear.test/upload".to_owned(),
            headers: [("content-type".to_owned(), "application/json".into())].into(),
            body: Some(Body::text(text)),
            cf: false,
        })
    };
    let mut open = HostReply::quiet();
    open.out = vec![
        post(aborted.to_owned()),
        message(MessageKind::Reset {
            reason: "aborted".to_owned(),
            refused: false,
        }),
        post(format!("[ {items}1 ]")),
    ];
    let mut open = Some(open);
    let mut run = explore_system(&sys, &rc);
    let start = ALLOCATIONS.with(Cell::get);
    loop {
        let before = ALLOCATIONS.with(Cell::get);
        let SystemNext::Need(need) = run.next() else {
            panic!("expected choices after boot");
        };
        let allocations = ALLOCATIONS.with(Cell::get) - before;
        let answer = match need {
            SystemNeed::Open { .. } => SystemAnswer::Host(open.take().unwrap()),
            SystemNeed::Settle { .. } => SystemAnswer::Host(HostReply::quiet()),
            SystemNeed::DriverOpen { .. } => SystemAnswer::Driver(DriverReply::quiet(0)),
            SystemNeed::DriverCheck { world } => {
                assert_eq!(world.events.len(), 2);
                assert_eq!(world.calls.len(), 1);
                assert_eq!(world.calls[0].id, "api#2");
                SystemAnswer::Driver(DriverReply::quiet(0))
            }
            SystemNeed::DriverChoices { world } => {
                assert_eq!(world.calls.len(), 1);
                assert_eq!(world.calls[0].body.get(), expected);
                return (before - start, allocations);
            }
            other => panic!("unexpected need {other:?}"),
        };
        run.report(Ok(answer));
    }
}

#[test]
fn subsequent_worlds_do_not_reserialize_open_call_bodies() {
    let (_, small) = service_allocations("null", 0);
    let (_, large) = service_allocations("null", 16_384);
    assert!(
        large <= small + 3,
        "choices took {large} allocations for a large open body versus {small} for a small one"
    );
}

#[test]
fn calls_already_reset_at_boot_do_not_parse_their_bodies() {
    // Same size and escaping. Building a JSON tree for the first body would
    // allocate an array per item even though the call never reaches a world.
    let many = format!("[{}null]", "[0],".repeat(1_000));
    let flat = format!("[{}null]", "    ".repeat(1_000));
    let (nested, _) = service_allocations(&many, 0);
    let (empty, _) = service_allocations(&flat, 0);
    assert!(
        nested.abs_diff(empty) < 100,
        "boot allocations: {nested} vs {empty}"
    );
}

// Count the polls on either side of the boot check: open needs no world,
// and the first choices can reuse the observation the check saw.
fn snapshot_allocations(items: usize) -> (usize, usize) {
    let sys = SystemConfig::new([("app", vec!["app"])], std::iter::empty::<&str>());
    let rc = SystemRunConfig {
        runs: 1,
        ..SystemRunConfig::default()
    };
    let snapshot = json!({ "items": vec![0; items] });
    let expected = snapshot.to_string();
    let mut observation = Some(snapshot);
    let mut open = None;
    let mut run = explore_system(&sys, &rc);
    loop {
        let before = ALLOCATIONS.with(Cell::get);
        let SystemNext::Need(need) = run.next() else {
            panic!("expected choices after boot");
        };
        let allocations = ALLOCATIONS.with(Cell::get) - before;
        let answer = match need {
            SystemNeed::Open { .. } => SystemAnswer::Host(HostReply::quiet()),
            SystemNeed::Settle { .. } => SystemAnswer::Host(HostReply {
                result: observation.take(),
                ..HostReply::quiet()
            }),
            SystemNeed::DriverOpen { .. } => {
                open = Some(allocations);
                SystemAnswer::Driver(DriverReply::quiet(0))
            }
            SystemNeed::DriverCheck { world } => {
                assert_eq!(world.snapshots["app"].get(), expected);
                SystemAnswer::Driver(DriverReply::quiet(0))
            }
            SystemNeed::DriverChoices { world } => {
                assert_eq!(world.snapshots["app"].get(), expected);
                return (open.expect("driver opened before choices"), allocations);
            }
            other => panic!("unexpected need {other:?}"),
        };
        run.report(Ok(answer));
    }
}

#[test]
fn only_the_first_world_serializes_the_boot_snapshot() {
    let (open, choices) = snapshot_allocations(1);
    let (large_open, large_choices) = snapshot_allocations(16_384);
    assert!(
        large_open <= open + 3,
        "open took {large_open} allocations for a large snapshot versus {open} for a small one"
    );
    assert!(
        large_choices <= choices + 3,
        "choices took {large_choices} allocations for a large snapshot versus {choices} for a small one"
    );
}

#[test]
fn driver_and_step_snapshots_follow_the_same_observations() {
    let sys = SystemConfig::new([("app", vec!["app"])], std::iter::empty::<&str>())
        .dynamic("app", "job-*");
    let rc = SystemRunConfig::default();
    let mut run = SystemStepper::new(&sys, &rc, 0);
    // Each settle returns its sequence number for that node. Only the app
    // runs in step 1, the clock moves in step 2, then restart drops the job.
    let mut seen = std::collections::BTreeMap::<String, usize>::new();
    let expected = [
        json!({ "app": 1, "job-1": 1 }),
        json!({ "app": 2, "job-1": 1 }),
        json!({ "app": 3, "job-1": 2 }),
        json!({ "app": 4 }),
    ];
    let commands = [
        json!({ "send": { "host": "app", "id": "app#1", "action": { "kind": "tick" } } }),
        json!({ "env": { "kind": "advance", "by": { "ms": 1 } } }),
        json!({ "env": { "kind": "restart", "host": "app" } }),
    ];
    let result = |value: Value| {
        let mut reply = DriverReply::quiet(0);
        reply.outcome = DriverReplyOutcome::Result(to_raw_value(&value).unwrap());
        SystemAnswer::Driver(reply)
    };
    for (index, snapshot) in expected.iter().enumerate() {
        if index > 0 {
            run.send(StepCommand::Step {
                choice: 0,
                frame: None,
            });
        }
        let reported = loop {
            let need = match run.next() {
                StepNext::Need(need) => need,
                StepNext::Booted(boot) => break boot.snapshot,
                StepNext::Stepped(step) => {
                    assert!(step.failure.is_none(), "{:?}", step.failure);
                    break step.step.snapshot;
                }
                StepNext::Closed => panic!("expected observation {index}"),
            };
            let answer = match need {
                SystemNeed::Open { .. } => SystemAnswer::Host(HostReply {
                    nodes: vec![NodeInfo {
                        name: "job-1".into(),
                    }],
                    ..HostReply::quiet()
                }),
                SystemNeed::Act { .. } | SystemNeed::Restart { .. } => {
                    SystemAnswer::Host(HostReply::quiet())
                }
                SystemNeed::Settle { node, .. } => {
                    let n = seen.entry(node).or_default();
                    *n += 1;
                    SystemAnswer::Host(HostReply {
                        result: Some(json!(*n)),
                        ..HostReply::quiet()
                    })
                }
                SystemNeed::DriverOpen { .. } => SystemAnswer::Driver(DriverReply::quiet(0)),
                SystemNeed::DriverChoices { world } => {
                    assert_eq!(&serde_json::to_value(world.snapshots).unwrap(), snapshot);
                    result(json!({ "choices": [{ "action": { "app": { "kind": "tick" } } }] }))
                }
                SystemNeed::DriverAct { world, .. } => {
                    assert_eq!(
                        serde_json::to_value(world.snapshots).unwrap(),
                        expected[index - 1]
                    );
                    result(json!({ "commands": [commands[index - 1]] }))
                }
                SystemNeed::DriverReply { world, .. } | SystemNeed::DriverCheck { world } => {
                    assert_eq!(&serde_json::to_value(world.snapshots).unwrap(), snapshot);
                    SystemAnswer::Driver(DriverReply::quiet(0))
                }
                other => panic!("unexpected need {other:?}"),
            };
            run.report(Ok(answer));
        };
        assert_eq!(reported.as_ref(), Some(snapshot));
    }
}

#[test]
fn untraced_deliveries_do_not_parse_sse_payloads() {
    // Same byte length and JSON escaping. Only the first body has SSE data fields, which
    // would cause thousands of extra allocations if the switch parsed the payloads.
    let sse = delivery_allocations("data: {\"i\":0}\n\n".repeat(2_000));
    let opaque = delivery_allocations("xxxx: {\"i\":0}\n\n".repeat(2_000));
    assert!(
        sse.abs_diff(opaque) < 100,
        "untraced SSE delivery used {sse} allocations versus {opaque} for opaque text"
    );
}

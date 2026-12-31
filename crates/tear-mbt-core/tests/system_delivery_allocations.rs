//! Allocation checks for message bodies delivered to hosts and fake services.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use tear_mbt_core::system::{
    drive_system, explore_system, Body, HostReply, Links, Message, MessageKind, SystemAdapter,
    SystemAnswer, SystemConfig, SystemNeed, SystemNext, SystemReply, SystemRunConfig,
};
use tear_protocol::{Delivery, DriverReply};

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

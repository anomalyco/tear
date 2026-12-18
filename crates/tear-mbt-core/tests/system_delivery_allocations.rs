//! The untraced switch delivers message bodies without interpreting them for a trace.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use tear_mbt_core::system::{
    drive_system, explore_system, Body, HostReply, Links, Message, MessageKind, SystemAdapter,
    SystemAnswer, SystemConfig, SystemNeed, SystemReply, SystemRunConfig,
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

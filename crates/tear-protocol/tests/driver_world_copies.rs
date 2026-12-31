//! A driver request carries the whole world: encoding writes it straight from the caller's
//! value, and decoding keeps the world it parsed instead of copying it.

use serde_json::value::RawValue;
use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use tear_protocol::{
    decode_driver_request, encode_driver_request, Delivery, DriverRequest, Event, Limits, OpenCall,
    Sent, World,
};

/// Counts this thread's allocations, so tests running side by side don't see each other's.
struct Counting;

thread_local! {
    static ALLOCS: Cell<usize> = const { Cell::new(0) };
}

fn count() {
    let _ = ALLOCS.try_with(|n| n.set(n.get() + 1));
}

unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count();
        System.alloc(layout)
    }
    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        System.dealloc(ptr, layout);
    }
    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        count();
        System.realloc(ptr, layout, size)
    }
}

#[global_allocator]
static COUNTING: Counting = Counting;

fn allocations<T>(f: impl FnOnce() -> T) -> (T, usize) {
    let before = ALLOCS.with(Cell::get);
    let out = f();
    (out, ALLOCS.with(Cell::get) - before)
}

fn raw(s: &str) -> Box<RawValue> {
    RawValue::from_string(s.to_owned()).unwrap()
}

const N: usize = 256;

fn world() -> World {
    World {
        step: 3,
        snapshots: (0..N)
            .map(|i| (format!("n{i}"), raw(&format!(r#"{{"n":{i}}}"#))))
            .collect(),
        calls: Vec::new(),
        events: Vec::new(),
        deliveries: Vec::new(),
        now_ns: 4,
    }
}

fn requests() -> [DriverRequest; 4] {
    [
        DriverRequest::Choices { world: world() },
        DriverRequest::Act {
            world: world(),
            actions: vec![raw(r#"{"n0":{"kind":"ping"}}"#)],
        },
        DriverRequest::Reply {
            world: world(),
            sent: Sent {
                id: "n0#1".into(),
                step: 3,
                host: "n0".into(),
                action: raw(r#"{"n0":{"kind":"ping"}}"#),
            },
            reply: raw(r#"{"ok":true}"#),
        },
        DriverRequest::Check { world: world() },
    ]
}

#[test]
fn a_driver_request_is_encoded_without_copying_its_world() {
    for request in requests() {
        let (line, n) = allocations(|| encode_driver_request(1, &request).unwrap());
        let head = format!(
            r#"{{"v":4,"id":1,"op":"{}","world":{{"step":3,"#,
            request.op()
        );
        assert!(line.starts_with(head.as_bytes()), "{}", request.op());
        assert!(
            n < N / 4,
            "{}: {n} allocations for {N} snapshots",
            request.op()
        );
    }
}

#[test]
fn a_world_is_encoded_without_allocating_for_each_call_event_or_delivery() {
    let mut calls = world();
    calls.calls = (0..N)
        .map(|i| OpenCall {
            id: format!("llm#{i}"),
            service: "llm".into(),
            method: "POST".into(),
            path: "/v1/chat".into(),
            headers: [].into(),
            body: raw("null"),
            started: true,
        })
        .collect();
    let mut events = world();
    events.events = (0..N)
        .map(|i| Event {
            node: "n0".into(),
            name: "tick".into(),
            t_ns: i as u64,
            data: None,
        })
        .collect();
    let mut deliveries = world();
    deliveries.deliveries = (0..N)
        .map(|i| Delivery {
            from: "n0".into(),
            to: "n1".into(),
            label: "n0>n1:end".into(),
            conn: format!("n0/{i}"),
            kind: "end".into(),
            t_ns: i as u64,
            payload: raw(r#"{"kind":"end"}"#),
        })
        .collect();
    for (what, world) in [
        ("calls", calls),
        ("events", events),
        ("deliveries", deliveries),
    ] {
        let check = DriverRequest::Check { world };
        let (_, n) = allocations(|| encode_driver_request(1, &check).unwrap());
        assert!(n < N / 4, "{what}: {n} allocations");
    }
}

#[test]
fn a_decoded_driver_request_keeps_the_world_it_parsed() {
    let limits = Limits {
        max_frame_bytes: usize::MAX,
        max_depth: 64,
    };
    for request in requests() {
        let line = encode_driver_request(1, &request).unwrap();
        let (decoded, n) = allocations(|| decode_driver_request(&line, limits).unwrap());
        // Parsing a snapshot allocates its node name and its value; a copy of the world doubles
        // that.
        assert!(
            n < 3 * N,
            "{}: {n} allocations for {N} snapshots",
            request.op()
        );
        assert_eq!(encode_driver_request(1, &decoded.1).unwrap(), line);
    }
}

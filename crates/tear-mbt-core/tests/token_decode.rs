//! The engine decodes a token's frame once, whichever kind of tape it holds.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use tear_mbt_core::tape::{decode_token, encode_token, StatefulTape, StepFrame, StepPhase, Tape};
use tear_pbt_core::{ChoiceAtom, PlainTape, PropertyIdentity};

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

#[test]
fn a_property_token_is_decoded_once() {
    let tape = PlainTape::new(vec![ChoiceAtom::new(7, 100, 0); 1000], Vec::new());
    let identity = PropertyIdentity::new("adds", Some("test/adds.test.ts"));
    let token = tear_pbt_core::encode_token_with_identity(1, &tape, &identity);

    let (expected, core) = allocations(|| tear_pbt_core::decode_token(&token));
    let (decoded, engine) = allocations(|| decode_token(&token));
    let (expected, decoded) = (expected.unwrap(), decoded.unwrap());
    assert_eq!(decoded.tape, Tape::Plain(tape));
    assert_eq!(decoded.version, expected.version);
    assert_eq!(decoded.seed, expected.seed);
    assert_eq!(decoded.identity, expected.identity);
    assert_eq!(engine, core, "the engine adds no decoding of its own");
}

#[test]
fn a_stateful_token_is_decoded_in_one_buffer() {
    let step = StepFrame::new(
        StepPhase::Fuzz,
        ChoiceAtom::new(1, 4, 0),
        PlainTape::default(),
        Vec::new(),
    );
    let tape = Tape::Stateful(StatefulTape {
        steps: vec![step; 100],
        ..StatefulTape::default()
    });
    let token = encode_token(1, &tape);
    let (decoded, allocs) = allocations(|| decode_token(&token));
    assert_eq!(decoded.unwrap().tape, tape);
    assert_eq!(allocs, 2, "the frame's body and the tape's steps");
}

#[test]
fn a_bad_property_token_is_told_the_same_by_the_engine_and_the_property_library() {
    // Bodies in a tpbt1_ frame: no body, a missing span list, a byte too many, an atom outside
    // its width, an unknown span kind, and a span past the atoms.
    let bodies: [&[u8]; 6] = [
        &[],
        &[0],
        &[0, 0, 0],
        &[1, 5, 5, 0, 0],
        &[0, 1, 9, 0, 0],
        &[0, 1, 0, 0, 1],
    ];
    let mut errors = std::collections::BTreeSet::new();
    for body in bodies {
        let token = tear_pbt_core::token::encode_frame(0, 1, body);
        let error = tear_pbt_core::decode_token(&token).unwrap_err();
        assert_eq!(decode_token(&token).unwrap_err(), error, "{body:?}");
        errors.insert(error.0);
    }
    assert_eq!(errors.len(), 5, "{errors:?}");
}

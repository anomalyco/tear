//! A generated action whose draw crosses the tape span cap after its last atom must not be
//! accepted: encoding its StepFrame would panic, and the cap is a draw-time DataTooLarge abort.

use serde_json::{json, Value};
use tear_mbt_core::{draw_choice_at, Choice};
use tear_pbt_core::gen;

/// A zero-atom action generator: a `len`-element vector of values wrapped in `nested` tuple
/// spans each. Every element adds one Elem span plus `nested` tuple spans, and no atoms.
fn action_gen(nested: usize, len: usize) -> gen::Gen<Value> {
    let mut elem = gen::constant(0u32);
    for _ in 0..nested {
        elem = gen::tuple((elem, gen::constant(0u8))).map(|(value, _)| value);
    }
    gen::vec(elem, len).map(|values| json!({ "kind": "big", "len": values.len() }))
}

#[test]
fn a_generated_action_past_the_span_cap_is_not_drawn() {
    // 4,096 elements * (1 Elem + 15 tuple) + Arg + Collection = 65,538 spans, over the 65,536
    // cap, and all of them are zero-atom spans after the last atom.
    let choices = vec![Choice::generated("big", action_gen(15, 4_096))];
    assert!(
        draw_choice_at(&choices, 0, 1).is_none(),
        "a draw past the span cap must be refused, not returned for encoding"
    );
}

#[test]
fn a_generated_action_at_the_span_cap_still_draws() {
    // 4,095 elements: 65,522 spans, just under the cap.
    let choices = vec![Choice::generated("big", action_gen(15, 4_095))];
    let (action, frame) = draw_choice_at(&choices, 0, 1).expect("a draw under the cap succeeds");
    assert_eq!(action["kind"], "big");
    frame
        .args_tape
        .validate()
        .expect("the drawn frame's args tape is valid");
}

//! Span handles stay valid when a pre-order span is inserted before an open child span.

use tear_pbt_core::tape::SpanKind;
use tear_pbt_core::{ChoiceSource, SplitMix64};

#[test]
fn inserting_a_span_does_not_invalidate_open_handles() {
    let mut src = ChoiceSource::exploring(SplitMix64::new(0), true);
    let parent = src.begin_span(SpanKind::Arg);
    src.draw_atom(10, 0).unwrap();
    // A pre-order span reserved before the child, as the collection replay path does.
    let reserved = src.current_span_index();
    let child = src.begin_span(SpanKind::Elem);
    src.draw_atom(10, 0).unwrap();

    let inserted = src.insert_open_span_at(reserved, SpanKind::Custom, 1);
    src.end_span(inserted);
    src.end_span(child);
    src.end_span(parent);

    let tape = src.finish();
    assert_eq!(tape.spans.len(), 3);
    assert_eq!(
        (tape.spans[0].kind, tape.spans[0].start, tape.spans[0].end),
        (SpanKind::Arg, 0, 2)
    );
    assert_eq!(
        (tape.spans[1].kind, tape.spans[1].start, tape.spans[1].end),
        (SpanKind::Custom, 1, 2)
    );
    assert_eq!(
        (tape.spans[2].kind, tape.spans[2].start, tape.spans[2].end),
        (SpanKind::Elem, 1, 2)
    );
}

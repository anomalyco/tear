use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use std::hint::black_box;

use tear_pbt_core::gen::numeric::{draw_int_i128, draw_int_i128_range, draw_int_u128_range};
use tear_pbt_core::{
    gen, ChoiceAtom, ChoiceSource, DrawAbort, PlainTape, Span, SpanKind, SplitMix64,
};

struct CountingAllocator;

thread_local! {
    // Other tests in this binary can allocate on their own threads.
    static ALLOCATIONS: Cell<Option<usize>> = const { Cell::new(None) };
}

fn count_allocation() {
    let _ = ALLOCATIONS.try_with(|count| {
        if let Some(n) = count.get() {
            count.set(Some(n + 1));
        }
    });
}

// SAFETY: All allocation operations pass the original arguments to System unchanged.
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count_allocation();
        unsafe { System.alloc(layout) }
    }

    unsafe fn realloc(&self, ptr: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        count_allocation();
        unsafe { System.realloc(ptr, layout, size) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { System.dealloc(ptr, layout) }
    }
}

#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

fn check_allocations<T>(
    name: &str,
    rng: SplitMix64,
    bias: bool,
    draw: impl Fn(&mut ChoiceSource) -> Result<T, DrawAbort>,
) {
    let measure = |mut src: ChoiceSource| {
        // Reserve atom and span capacity without advancing the PRNG.
        let span = src.begin_span(SpanKind::Custom);
        src.draw_atom(1, 0).unwrap();
        src.end_span(span);

        ALLOCATIONS.set(Some(0));
        let result = black_box(draw(&mut src));
        let count = ALLOCATIONS.replace(None).unwrap();
        result.unwrap();
        (count, src.finish())
    };
    let (explore, tape) = measure(ChoiceSource::exploring(rng, bias));
    let (replay, _) = measure(ChoiceSource::replaying(tape));
    assert_eq!((explore, replay), (0, 0), "{name}: exploration and replay");
}

#[test]
fn integer_draws_with_tape_capacity_do_not_allocate_edge_buffers() {
    let edge_hit = SplitMix64::new(29);
    let edge_miss = SplitMix64::new(0);
    assert_eq!(SplitMix64::new(29).below(8), 0);
    assert_ne!(SplitMix64::new(0).below(8), 0);
    let custom: [i128; 21] = std::array::from_fn(|i| i as i128 + 1);
    let long_custom: [i128; 64] = std::array::from_fn(|i| i as i128 + 1);
    for (name, rng, bias, max, edges) in [
        ("bias disabled", edge_hit, false, 100, None),
        ("singleton", edge_hit, true, 0, None),
        ("edge miss", edge_miss, true, 100, None),
        ("edge hit", edge_hit, true, 100, None),
        // 23 distinct candidates: the bounds and 21 custom values (including the neighbor).
        ("full inline buffer", edge_hit, true, 100, Some(&custom[..])),
        (
            "large slice miss",
            edge_miss,
            true,
            100,
            Some(&long_custom[..]),
        ),
    ] {
        check_allocations(name, rng, bias, |src| {
            draw_int_i128(src, 0, max, None, edges)
        });
    }
    check_allocations("wide signed", edge_hit, true, |src| {
        draw_int_i128_range(src, i128::MIN, i128::MAX, None)
    });
    check_allocations("narrow unsigned", edge_hit, true, |src| {
        draw_int_u128_range(src, 0, 100, None)
    });
    check_allocations("wide unsigned", edge_hit, true, |src| {
        draw_int_u128_range(src, 0, u128::MAX, None)
    });
}

#[test]
fn seeded_narrow_edges_keep_first_seen_order_and_rng_position() {
    let long: Vec<_> = [-99, 500]
        .into_iter()
        .chain(1..=65)
        .chain([10, 1001])
        .collect();
    let mut expected_long = vec![0, 1000, 1, 500];
    expected_long.extend(2..=65);
    let just_over: Vec<_> = (1..=22).collect();
    let expected_just_over: Vec<_> = [0, 1000].into_iter().chain(1..=22).collect();
    for (max, origin, custom, expected) in [
        (100, 50, None, &[50, 0, 100, 51, 49, 1][..]),
        (100, 50, Some(&[][..]), &[50, 0, 100, 51, 49]),
        (1000, 0, Some(&just_over), &expected_just_over),
        (1000, 0, Some(long.as_slice()), expected_long.as_slice()),
    ] {
        let mut seen = vec![false; expected.len()];
        for seed in 0..4096 {
            let mut rng = SplitMix64::new(seed);
            let width = max as u64 + 1;
            let wanted = if rng.below(8) == 0 {
                let index = rng.below(expected.len() as u64) as usize;
                seen[index] = true;
                expected[index]
            } else {
                i128::from(rng.below(width))
            };

            let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
            let value = draw_int_i128(&mut src, 0, max, Some(origin), custom).unwrap();
            assert_eq!(value, wanted, "seed {seed}, range 0..={max}");
            assert_eq!(
                src.output().atoms,
                [ChoiceAtom::new(wanted as u64, width, origin as u64)]
            );
            assert!(src.output().spans.is_empty());
            assert_eq!(src.rng_mut().unwrap().next_u64(), rng.next_u64());
        }
        assert!(seen.into_iter().all(|seen| seen));
    }
}

#[test]
fn singleton_and_disabled_bias_keep_rng_position() {
    let rng = SplitMix64::new(29); // Would take the edge branch if asked.
    let mut singleton = ChoiceSource::exploring(rng, true);
    assert_eq!(
        draw_int_u128_range(&mut singleton, u128::MAX, u128::MAX, None),
        Ok(u128::MAX)
    );
    assert_eq!(singleton.output().atoms, [ChoiceAtom::new(0, 1, 0)]);
    assert_eq!(singleton.rng_mut().copied(), Some(rng));

    let mut expected = rng;
    let mut disabled = ChoiceSource::exploring(rng, false);
    assert_eq!(
        draw_int_i128(&mut disabled, -50, 50, Some(-5), None),
        Ok(i128::from(expected.below(101)) - 50)
    );
    assert_eq!(disabled.rng_mut().copied(), Some(expected));
}

#[test]
fn wide_signed_and_narrow_unsigned_use_their_own_constants() {
    let mut signed = ChoiceSource::exploring(SplitMix64::new(33), true);
    assert_eq!(
        draw_int_i128_range(&mut signed, i128::MIN, i128::MAX, None),
        Ok(i64::MIN as i128)
    );
    assert_eq!(
        signed.output().atoms,
        [
            ChoiceAtom::new((1 << 63) - 1, 0, 1 << 63),
            ChoiceAtom::new(1 << 63, 0, u64::MAX),
        ]
    );

    // This offset exceeds i128::MAX even though the selected value fits i128.
    let mut signed = ChoiceSource::exploring(SplitMix64::new(208), true);
    assert_eq!(
        draw_int_i128_range(&mut signed, i128::MIN, i128::MAX, None),
        Ok(1 << 96)
    );

    // A narrow range high enough to include an unsigned-only constant.
    let center = 1u128 << 127;
    let (min, max) = (center - 10, center + 10);
    let edges = [min, max, min + 1, center];
    for seed in 0..256 {
        let mut rng = SplitMix64::new(seed);
        if rng.below(8) == 0 {
            let expected = edges[rng.below(4) as usize];
            let mut src = ChoiceSource::exploring(SplitMix64::new(seed), true);
            assert_eq!(draw_int_u128_range(&mut src, min, max, None), Ok(expected));
            assert_eq!(
                src.output().atoms,
                [ChoiceAtom::new((expected - min) as u64, 21, 0)]
            );
            assert_eq!(src.rng_mut().copied(), Some(rng));
        }
    }
}

#[test]
fn wide_replay_clamps_atoms_and_closes_a_partial_span() {
    let max = 1u128 << 64;
    let narrow = PlainTape {
        atoms: vec![ChoiceAtom::new(u64::MAX, 0, 0)],
        spans: vec![],
    };
    let mut src = ChoiceSource::replaying(narrow.clone());
    assert_eq!(draw_int_u128_range(&mut src, 0, max - 1, None), Ok(max - 1));
    assert_eq!(src.finish(), narrow);

    // The first rank clamps to high word 1. Its top bucket allows only low word 0.
    let mut src = ChoiceSource::replaying_with_fallback(narrow.clone(), SplitMix64::new(29));
    assert_eq!(draw_int_u128_range(&mut src, 0, max, None), Ok(max));
    let tape = src.finish();
    assert_eq!(
        tape.atoms,
        [ChoiceAtom::new(1, 2, 0), ChoiceAtom::new(0, 1, 0)]
    );
    assert_eq!(
        tape.spans,
        [Span {
            kind: SpanKind::Custom,
            start: 0,
            end: 2
        }]
    );

    // With no recorded words, fallback makes the ordinary draws without an edge coin.
    let seed = SplitMix64::new(29);
    let mut rng = seed;
    assert_eq!(rng.below(2), 0);
    let low = rng.next_u64();
    let mut src = ChoiceSource::replaying_with_fallback(PlainTape::default(), seed);
    assert_eq!(
        draw_int_u128_range(&mut src, 0, max, None),
        Ok(u128::from(low))
    );
    assert_eq!(src.draw_atom(0, 0), Ok(rng.next_u64()));

    let mut src = ChoiceSource::replaying(narrow).with_max_atoms(1);
    assert_eq!(
        draw_int_u128_range(&mut src, 0, max, None),
        Err(DrawAbort::DataTooLarge)
    );
    assert_eq!(
        src.finish().spans,
        [Span {
            kind: SpanKind::Custom,
            start: 0,
            end: 1
        }]
    );
}

#[test]
fn bytes_and_wtf16_keep_their_custom_edges() {
    let rng = SplitMix64::new(103);
    let mut bytes = ChoiceSource::exploring(rng, true);
    assert_eq!(gen::bytes_len(1..=1).draw(&mut bytes).unwrap(), [128]);
    assert_eq!(bytes.output().atoms[1], ChoiceAtom::new(128, 256, 0));

    let mut units = ChoiceSource::exploring(rng, true);
    let generator = gen::wtf16_units(1..=1);
    assert_eq!(generator.draw(&mut units).unwrap(), [0xdfff]);
    assert_eq!(
        units.output().atoms[1],
        ChoiceAtom::new(0xdfff, 65_536, 0x61)
    );
    let expected = units.finish();
    let mut replay = ChoiceSource::replaying(expected.clone());
    assert_eq!(generator.draw(&mut replay).unwrap(), [0xdfff]);
    assert_eq!(replay.finish(), expected);
}

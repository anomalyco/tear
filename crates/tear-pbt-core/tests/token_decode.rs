//! Decoding a replay token: what it allocates, the checksum, and what each bad token is told.

use std::alloc::{GlobalAlloc, Layout, System};
use std::cell::Cell;
use tear_pbt_core::token::{crc32c, decode_frame, encode_frame};
use tear_pbt_core::{decode_token, encode_token, ChoiceAtom, PlainTape};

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
fn a_token_is_decoded_in_one_buffer() {
    let tape = PlainTape::new(vec![ChoiceAtom::new(7, 100, 0); 1000], Vec::new());
    let token = encode_token(1, &tape);

    let (frame, allocs) = allocations(|| decode_frame(&token));
    assert!(frame.is_ok());
    assert_eq!(allocs, 1, "the frame's body");

    let (decoded, allocs) = allocations(|| decode_token(&token));
    assert_eq!(decoded.unwrap().tape, tape);
    assert_eq!(allocs, 2, "the frame's body and the tape's atoms");
}

/// The checksum as the spec writes it (§7.3), one bit at a time.
fn crc32c_by_bit(data: &[u8]) -> u32 {
    let mut crc = 0xFFFF_FFFF_u32;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0x82F6_3B78 * (crc & 1));
        }
    }
    !crc
}

#[test]
fn the_checksum_matches_the_spec_at_every_length() {
    // RFC 3720 §B.4.
    assert_eq!(crc32c(&[0x00; 32]), 0x8A91_36AA);
    assert_eq!(crc32c(&[0xFF; 32]), 0x62A8_AB43);
    let ascending: Vec<u8> = (0..32).collect();
    assert_eq!(crc32c(&ascending), 0x46DD_794E);

    // Every byte value in every position of a word.
    let data: Vec<u8> = (0..=255u8)
        .flat_map(|b| [b, b ^ 0xA5, b.rotate_left(3), !b, b])
        .collect();
    for start in 0..4 {
        for end in start..=data.len() {
            let part = &data[start..end];
            assert_eq!(crc32c(part), crc32c_by_bit(part), "{start}..{end}");
        }
    }
}

#[test]
fn each_bad_token_is_told_what_is_wrong() {
    const CHARACTER: &str = "invalid base64url character";
    const TRAILING: &str =
        "non-zero trailing base64url bits: the token is probably truncated or corrupted";
    let frame = encode_frame(0, 0, &[]);
    let truncated = |bytes: usize, chars: usize| {
        format!("payload is {bytes} bytes, shorter than the 18-byte minimum: the token is probably truncated ({chars} characters after the prefix)")
    };
    let cases: Vec<(String, String)> = [
        ("nope_AAAA", "missing tpbt2_ or tpbt1_ prefix"),
        ("tpbt1_", "empty base64url payload"),
        ("tpbt1_AAAAA", "invalid base64url length mod 4 == 1 (5 characters): the token is probably truncated"),
        ("tpbt1_A+AA", CHARACTER),
        ("tpbt1_AAAAA=", CHARACTER),
        ("tpbt1_AAAAAA=", CHARACTER),
        // One character of two bytes.
        ("tpbt1_AAA\u{e9}AAA", CHARACTER),
        // One and two bytes at the end, whose last character has bits to spare.
        ("tpbt1_AAAAAB", TRAILING),
        ("tpbt1_AAAAAAB", TRAILING),
        // A bad character is named first, wherever it is.
        ("tpbt1_=AAAAB", CHARACTER),
        ("tpbt1_AAAA=B", CHARACTER),
    ]
    .into_iter()
    .map(|(token, error)| (token.to_owned(), error.to_owned()))
    .chain([
        ("tpbt1_AAAA".to_owned(), truncated(3, 4)),
        ("tpbt1_AAAAAA".to_owned(), truncated(4, 6)),
        ("tpbt1_AAAAAAA".to_owned(), truncated(5, 7)),
        (
            format!("{frame}AAAA"),
            "CRC-32C checksum mismatch: the token is probably truncated or corrupted (28 characters after the prefix; tokens store no length, so compare it with the whole token in the failure report)".to_owned(),
        ),
        (
            frame.replacen("tpbt1_", "tpbt2_", 1),
            "unsupported version 1 (the prefix expects 2)".to_owned(),
        ),
        (encode_frame(0x10, 0, &[]), "non-zero reserved flags".to_owned()),
    ])
    .collect();
    assert!(decode_frame(&frame).is_ok());
    for (token, error) in cases {
        assert_eq!(decode_frame(&token).unwrap_err().0, error, "{token}");
    }
}

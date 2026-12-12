//! Unit tests for SplitMix64, ChoiceAtom bijection, char_table, and tokens.

use serde_json::Value;
use tear_pbt::gen::Charset;
use tear_pbt::token::crc32c;
use tear_pbt::{
    atom_rank, decode_token, derive_subseed, encode_token, rank_to_value, ChoiceAtom, ChoiceSource,
    PlainTape, Span, SpanKind, SplitMix64, TAG_RUN_INDEX,
};

#[test]
fn splitmix64_check_vectors_and_below_rules() {
    let mut rng = SplitMix64::new(0);
    assert_eq!(rng.next_u64(), 0xE220_A839_7B1D_CDAF);
    assert_eq!(rng.state(), 0x9E37_79B9_7F4A_7C15);
    assert_eq!(rng.next_u64(), 0x6E78_9E6A_A1B9_65F4);
    assert_eq!(rng.next_u64(), 0x06C4_5D18_8009_454F);

    let snap = rng.state();
    assert_eq!(rng.below(1), 0);
    assert_eq!(rng.state(), snap, "below(1) must not advance PRNG state");
    assert!(!rng.chance(0.0));
    assert!(rng.chance(1.0));
    assert_eq!(
        rng.state(),
        snap,
        "chance(0.0/1.0) must not advance PRNG state"
    );

    let mut rng_full = SplitMix64::new(0);
    assert_eq!(rng_full.below(0), 0xE220_A839_7B1D_CDAF);

    let s0 = derive_subseed(42, 0, TAG_RUN_INDEX);
    let s1 = derive_subseed(42, 1, TAG_RUN_INDEX);
    assert_ne!(s0, s1);
}

#[test]
fn atom_rank_bijection_worked_vector_and_u64_edges() {
    let expected = [(4, 0), (5, 1), (3, 2), (2, 3), (1, 4), (0, 5)];
    for (v, r) in expected {
        assert_eq!(atom_rank(v, 6, 4), r);
        assert_eq!(rank_to_value(r, 6, 4), v);
    }

    for z in [
        0u64,
        1,
        (1u64 << 63) - 1,
        1u64 << 63,
        u64::MAX - 1,
        u64::MAX,
    ] {
        for v in [
            0u64,
            1,
            (1u64 << 63) - 1,
            1u64 << 63,
            u64::MAX - 1,
            u64::MAX,
        ] {
            let r = atom_rank(v, 0, z);
            assert_eq!(rank_to_value(r, 0, z), v);
        }
    }
}

#[test]
fn choice_source_clamping_underrun_and_overrun() {
    let recorded = PlainTape::new(
        vec![
            ChoiceAtom::new(5, 10, 0),
            ChoiceAtom::new(9, 10, 0),
            ChoiceAtom::new(3, 4, 0),
        ],
        Vec::new(),
    );
    let mut src = ChoiceSource::replaying(recorded);
    // Clamping width 10 -> width 4: rank(9) = 9 -> clamped to 3 -> value 3
    assert_eq!(src.draw_atom(10, 0).unwrap(), 5);
    assert_eq!(src.draw_atom(4, 0).unwrap(), 3);
    // Under-run: stop after 2 draws (3rd atom discarded)
    let out = src.finish();
    assert_eq!(out.atoms.len(), 2);

    // Over-run in replay returns shrink_toward
    let mut over = ChoiceSource::replaying(PlainTape::default());
    assert_eq!(over.draw_atom(100, 42).unwrap(), 42);
}

#[test]
fn char_table_matches_normative_json() {
    let raw = std::fs::read_to_string(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../pbt/spec/data/char_table.json"
    ))
    .expect("read pbt/spec/data/char_table.json");
    let parsed: Value = serde_json::from_str(&raw).unwrap();
    for (name, cs) in [
        ("alphanumeric", Charset::Alphanumeric),
        ("ascii_printable", Charset::AsciiPrintable),
        ("ascii", Charset::Ascii),
        ("unicode", Charset::Unicode),
    ] {
        let cdef = &parsed["charsets"][name];
        assert_eq!(cs.size(), cdef["total"].as_u64().unwrap());
        assert_eq!(cs.rank_to_char(0), 'a');
        for seg in cdef["segments"].as_array().unwrap() {
            let start = seg["start"].as_u64().unwrap() as u32;
            let end = seg["end"].as_u64().unwrap() as u32;
            let off = seg["rank_offset"].as_u64().unwrap();
            let c_lo = char::from_u32(start).unwrap();
            let c_hi = char::from_u32(end).unwrap();
            assert_eq!(cs.rank_to_char(off), c_lo);
            assert_eq!(cs.char_to_rank(c_lo), Some(off));
            let hi_rank = off + u64::from(end - start);
            assert_eq!(cs.rank_to_char(hi_rank), c_hi);
            assert_eq!(cs.char_to_rank(c_hi), Some(hi_rank));
        }
    }
}

#[test]
fn crc32c_and_token_roundtrip_and_rejections() {
    assert_eq!(crc32c(b"123456789"), 0xE306_9283);

    let pt = PlainTape::new(
        vec![ChoiceAtom::new(7, 10, 0)],
        vec![Span {
            kind: SpanKind::Arg,
            start: 0,
            end: 1,
        }],
    );
    let tok = encode_token(123456789, &pt);
    assert!(tok.starts_with("tpbt2_"));
    let dec = decode_token(&tok).expect("valid plain token");
    assert_eq!(dec.version, 2);
    assert_eq!(dec.seed, 123456789);
    assert_eq!(dec.tape, pt);
    assert!(dec.identity.is_none());
    assert_eq!(tear_pbt::reencode_token(&dec), tok);

    // A property identity round-trips, and its hash is stable cross-language (§7.1.1).
    let identity = tear_pbt::PropertyIdentity::new(
        "first int property",
        Some("pbt/typescript/test/props.test.ts"),
    );
    let bound = tear_pbt::encode_token_with_identity(7, &pt, &identity);
    let dec = decode_token(&bound).expect("valid identity token");
    let got = dec.identity.expect("identity block");
    assert_eq!(got.name, "first int property");
    assert_eq!(
        got.file.as_deref(),
        Some("pbt/typescript/test/props.test.ts")
    );
    assert_eq!(got.id, identity.id());
    assert_eq!(
        tear_pbt::token::identity_id(
            "first int property",
            Some("pbt/typescript/test/props.test.ts")
        ),
        [
            0x6a, 0xc5, 0xa2, 0xfc, 0x07, 0x02, 0xf0, 0x69, 0x5f, 0x6c, 0x32, 0x78, 0x16, 0x99,
            0x4c, 0xb7
        ]
    );

    // A token whose flags mark a model-based testing tape is not a property token.
    let model_tok = tear_pbt::token::encode_frame(0x01, 5, &[0]);
    let err = decode_token(&model_tok).expect_err("model token").0;
    assert!(err.contains("model-based testing"), "{err}");

    assert!(decode_token("wrong_prefix").is_err());
    assert!(decode_token("tpbt1_").is_err());
    assert!(decode_token("tpbt1_AAAA=").is_err());
    let mut corrupted = tok.clone();
    corrupted.pop();
    corrupted.push(if tok.ends_with('A') { 'B' } else { 'A' });
    assert!(decode_token(&corrupted).is_err());

    // A cut-off token says it is probably truncated, with its length.
    let atoms: Vec<ChoiceAtom> = (0..20).map(|i| ChoiceAtom::new(i, 100, 0)).collect();
    let long = encode_token(7, &PlainTape::new(atoms, vec![]));
    let cut = &long[..long.len() - 8];
    let err = decode_token(cut).expect_err("truncated token").0;
    assert!(
        err.starts_with(&format!(
            "CRC-32C checksum mismatch: the token is probably truncated or corrupted ({} characters after the prefix",
            cut.len() - 6
        )),
        "{err}"
    );
    assert!(decode_token(&long[..6 + 13])
        .expect_err("mod 4 == 1")
        .0
        .contains("probably truncated"));
    assert!(decode_token(&long[..6 + 8])
        .expect_err("too short")
        .0
        .contains("probably truncated"));
}

#[test]
fn tpbt1_tokens_still_decode_and_reencode_byte_for_byte() {
    let pt = PlainTape::new(vec![ChoiceAtom::new(1, 3, 0)], vec![]);
    let mut body = Vec::new();
    tear_pbt::token::write_plain_tape(&mut body, &pt);
    let tok = tear_pbt::token::encode_frame(0, 42, &body);
    assert!(tok.starts_with("tpbt1_"));
    let dec = decode_token(&tok).expect("a v1 token still decodes");
    assert_eq!(dec.version, 1);
    assert_eq!(dec.seed, 42);
    assert_eq!(dec.tape, pt);
    assert!(dec.identity.is_none());
    assert_eq!(tear_pbt::reencode_token(&dec), tok);
}

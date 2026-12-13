"""Deterministic tpbt1_ replay token fixture generator (valid round-trips + malformed rejections)."""

from __future__ import annotations
import base64
import json
from pathlib import Path
import struct
from typing import Dict, List
from .prng import MASK64, SplitMix64, TAG_RUN_INDEX, TAG_TARGET, derive_subseed
from .sample import run_sample_token_case
from .targeting import run_campaign_token_case
from .tape import ChoiceAtom, PlainTape, Span, SpanKind
from .token import (
    MAGIC,
    PREFIX,
    PREFIX_V1,
    TokenDecodeError,
    crc32c,
    decode_token,
    encode_token,
    encode_token_v1,
    identity_id,
    reencode_token,
    write_uleb128,
)


def _pack_raw_with_crc(body: bytes) -> str:
    full = body + struct.pack(">I", crc32c(body))
    return PREFIX + base64.urlsafe_b64encode(full).decode("ascii").rstrip("=")


def _pack_raw_v1(body: bytes) -> str:
    full = body + struct.pack(">I", crc32c(body))
    return PREFIX_V1 + base64.urlsafe_b64encode(full).decode("ascii").rstrip("=")


def build_token_fixtures() -> Dict[str, object]:
    assert crc32c(b"123456789") == 0xE3069283
    cases: List[Dict[str, object]] = []

    # 1. Valid PlainTape round-trip vectors (25 cases, including empty, 64-bit full width, nested spans)
    plain_samples = [
        (0, PlainTape([], [])),
        (
            42,
            PlainTape(
                [ChoiceAtom(0, 1, 0), ChoiceAtom(1, 2, 0), ChoiceAtom(MASK64, 0, 1 << 63)],
                [Span(SpanKind.ARG, 0, 3), Span(SpanKind.CUSTOM, 1, 3)],
            ),
        ),
        (
            MASK64,
            PlainTape(
                [
                    ChoiceAtom(1, 2, 0),
                    ChoiceAtom(17, 62, 0),
                    ChoiceAtom(1, 2, 0),
                    ChoiceAtom(0, 62, 0),
                    ChoiceAtom(0, 2, 0),
                ],
                [
                    Span(SpanKind.ARG, 0, 5),
                    Span(SpanKind.COLLECTION, 0, 5),
                    Span(SpanKind.ELEM, 0, 2),
                    Span(SpanKind.ELEM, 2, 4),
                ],
            ),
        ),
    ]
    rng = SplitMix64(0xBEEF1234)
    for i in range(22):
        s = rng.next_u64()
        n = i % 10
        atoms = []
        for _ in range(n):
            w = rng.below(1000)
            v = rng.next_u64() if w == 0 else rng.below(w)
            z = 0 if w == 1 else (rng.next_u64() if w == 0 else rng.below(w))
            atoms.append(ChoiceAtom(v, w, z))
        spans = [Span(SpanKind.ARG, 0, n)] if n > 0 else []
        plain_samples.append((s, PlainTape(atoms, spans)))

    for idx, (seed, ptape) in enumerate(plain_samples):
        tok = encode_token(seed, ptape)
        dec = decode_token(tok)
        assert reencode_token(dec) == tok
        cases.append({
            "id": f"token_plain_valid_{idx:03d}",
            "valid": True,
            "token": tok,
            "decoded": dec.to_json(),
        })

    # 1b. Identity block: the same token carrying a property name/file and its hash (§7.1.1).
    # Decoders in every language re-encode it byte for byte, and the "identity" mode makes every
    # language encode the token from scratch (hashing the name and file itself).
    identity_cases = [
        (
            "token_identity_with_file",
            "first int property",
            "pbt/typescript/test/props.test.ts",
            PlainTape(
                [ChoiceAtom(3, 101, 0), ChoiceAtom(1, 2, 0)],
                [Span(SpanKind.ARG, 0, 2)],
            ),
            42,
        ),
        (
            "token_identity_without_file",
            "second int property",
            None,
            PlainTape([ChoiceAtom(5, 11, 0)], [Span(SpanKind.ARG, 0, 1)]),
            MASK64,
        ),
        (
            "token_identity_unicode_name",
            "propriété \u00e9trange \U0001F600",
            "tests/unicode/na\u00efve.test.ts",
            PlainTape([], []),
            7,
        ),
    ]
    for cid, iname, ifile, ptape, iseed in identity_cases:
        tok = encode_token(iseed, ptape, {"name": iname, "file": ifile})
        dec = decode_token(tok)
        assert reencode_token(dec) == tok
        assert dec.identity is not None
        assert dec.identity["id"] == identity_id(iname, ifile).hex()
        cases.append({
            "id": cid + "_codec",
            "valid": True,
            "token": tok,
            "decoded": dec.to_json(),
        })
        cases.append({
            "id": cid + "_encode",
            "mode": "identity",
            "valid": True,
            "seed": str(iseed),
            "identity": {"name": iname, "file": ifile},
            "tape": ptape.to_json(),
            "token": tok,
        })

    # 1c. A tpbt1_ token still decodes (and re-encodes byte for byte), even though encoders emit
    # tpbt2_ (§7.1). Replay compatibility is pinned by each library's tests.
    for idx, (seed, ptape) in enumerate(plain_samples[:3]):
        old = encode_token_v1(seed, ptape)
        dec = decode_token(old)
        assert dec.version == 1 and dec.identity is None
        assert reencode_token(dec) == old
        cases.append({
            "id": f"token_v1_compat_{idx:03d}",
            "valid": True,
            "token": old,
            "decoded": dec.to_json(),
        })

    # 2. Model-based testing tokens (any of flag bits 0x01-0x0F set) are not property tokens (§7.2)
    model_tokens = [
        ("stateful_empty", 0x01, b"\x00", "stateful tape flag"),
        ("stateful_drained", 0x03, b"\x00", "stateful tape with the drained flag"),
        ("stateful_fault_budget", 0x05, b"\x02\x00", "stateful tape with a fault budget"),
        ("stateful_custom_swarm", 0x09, b"\x0f" * 8 + b"\x00", "stateful tape with a custom swarm mask"),
    ]
    for m_id, flags, body, reason in model_tokens:
        tok = _pack_raw_v1(MAGIC + bytes([1, flags]) + struct.pack(">Q", 0x0123456789ABCDEF) + body)
        try:
            decode_token(tok)
            raise AssertionError(f"model token {m_id} unexpectedly decoded!")
        except TokenDecodeError:
            pass
        cases.append({
            "id": f"token_model_rejected_{m_id}",
            "valid": False,
            "token": tok,
            "reason": reason + ": replay it with model-based testing",
        })

    # 3. Malformed tokens that MUST be rejected (19 cases covering every §7.4 rule)
    valid_tok = encode_token(7, PlainTape([ChoiceAtom(1, 3, 0)], [Span(SpanKind.ARG, 0, 1)]))
    # A valid tpbt2_ payload with an identity block, and its v1 twin, to mutate below.
    valid_body = b"\x01\x00" + b"\x00" * 8 + b"\x01\x00"
    malformed: List[tuple[str, str, str]] = [
        ("missing_prefix", valid_tok[6:], "neither tpbt2_ nor tpbt1_ prefix"),
        ("empty_body", "tpbt2_", "empty base64url payload"),
        ("padded_equals", valid_tok + "=", "padding character '=' forbidden"),
        ("std_base64_chars", "tpbt2_TPBT+Q/A1234567890123456", "non-base64url '+' and '/'"),
        ("mod4_eq_1", "tpbt2_AAAAA", "base64url length mod 4 == 1"),
        ("noncanonical_tail_bits", "tpbt2_" + "A" * 25 + "B", "non-zero trailing unused base64 bits"),
        ("too_short_payload", PREFIX + base64.urlsafe_b64encode(b"TPBT\x01\x00short").decode("ascii").rstrip("="), "shorter than 18 bytes"),
        ("bad_crc32c", valid_tok[:-1] + ("A" if valid_tok[-1] != "A" else "B"), "CRC-32C mismatch"),
        ("bad_magic", _pack_raw_with_crc(b"NOPE\x01\x00" + b"\x00" * 8 + b"\x00\x00"), "magic != TPBT"),
        (
            "prefix_version_mismatch",
            PREFIX + base64.urlsafe_b64encode(
                MAGIC + b"\x01\x00" + b"\x00" * 8 + b"\x00\x00" + struct.pack(">I", crc32c(MAGIC + b"\x01\x00" + b"\x00" * 8 + b"\x00\x00"))
            ).decode("ascii").rstrip("="),
            "tpbt2_ prefix with a version 1 payload",
        ),
        (
            "unsupported_version_3",
            _pack_raw_with_crc(MAGIC + b"\x03\x00" + b"\x00" * 8 + b"\x01\x00\x00\x00"),
            "version 3 is unsupported",
        ),
        ("reserved_flag_bit", _pack_raw_with_crc(MAGIC + b"\x02\x10" + b"\x00" * 8 + b"\x01\x00\x00\x00"), "reserved flag bit set"),
        ("model_flag_without_stateful", _pack_raw_v1(MAGIC + b"\x01\x02" + b"\x00" * 8 + b"\x00\x00"), "model-based testing flag bit 0x02 set"),
        ("overlong_uleb128", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x00\x80\x00\x00"), "non-minimal uleb128 0x80 0x00"),
        ("u64_overflow_uleb128", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x00\x01" + (b"\xff" * 9 + b"\x02") + b"\x02\x00\x00"), "uleb128 > u64::MAX"),
        ("normalize_value_ge_width", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x00\x01\x05\x05\x00\x00"), "ChoiceAtom value 5 >= width 5"),
        ("invalid_span_kind", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x00\x01\x00\x02\x00\x01\x09\x00\x01"), "SpanKind 9 > 4"),
        ("span_out_of_bounds", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x00\x01\x00\x02\x00\x01\x00\x00\x02"), "Span end 2 > atom_count 1"),
        (
            "overlapping_spans",
            _pack_raw_with_crc(
                MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x00\x03\x00\x02\x00\x00\x02\x00\x00\x02\x00\x02\x00\x00\x02\x00\x01\x02"
            ),
            "spans [0..2] and [1..3] overlap without nesting",
        ),
        ("trailing_bytes", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x00\x00\x00\x99"), "unconsumed trailing byte 0x99"),
        ("atom_count_over_cap", encode_token(7, PlainTape([ChoiceAtom(0, 1, 0)] * 65_537, [])), "atom count 65537 exceeds cap 65536"),
        ("span_count_over_cap", encode_token(7, PlainTape([], [Span(SpanKind.ARG, 0, 0)] * 65_537)), "span count 65537 exceeds cap 65536"),
        # Identity block (§7.1.1) malformations, on an otherwise valid empty tape.
        ("identity_bad_version", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x02\x00\x00\x00"), "identity block version 2"),
        ("identity_no_id", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x01\x01\x03name\x00\x00"), "identity block with no id field"),
        ("identity_id_short", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x01\x03\x08" + b"\x00" * 8 + b"\x00\x00"), "identity id is 8 bytes, not 16"),
        ("identity_fields_out_of_order", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x02\x03\x10" + b"\x11" * 16 + b"\x01\x00\x00\x00"), "identity field ids 3 then 1"),
        ("identity_truncated_field", _pack_raw_with_crc(MAGIC + b"\x02\x00" + b"\x00" * 8 + b"\x01\x01\x01\x10" + b"ab\x00\x00"), "identity name claims 16 bytes, has 2"),
    ]

    for m_id, bad_tok, reason in malformed:
        try:
            decode_token(bad_tok)
            raise AssertionError(f"malformed token {m_id} unexpectedly decoded!")
        except TokenDecodeError:
            pass
        cases.append({
            "id": f"token_malformed_{m_id}",
            "valid": False,
            "token": bad_tok,
            "reason": reason,
        })

    # 4. Campaign-originated tokens verifying trial_seed storage (D4: Phase 3 attempt 0, Phase 3 attempt > 0, Phase 4 mut_seed)
    campaign_specs = [
        (
            "token_campaign_phase3_attempt0",
            {
                "seed": "42",
                "maxRuns": 10,
                "generator": {"kind": "int", "min": 0, "max": 50},
                "failurePredicate": {"op": "intGe", "threshold": 0},
            },
            derive_subseed(42, 0, TAG_RUN_INDEX),
        ),
        (
            "token_campaign_phase3_later_attempt",
            {
                "seed": "77",
                "maxRuns": 50,
                "generator": {"kind": "int", "min": 0, "max": 100},
                "failurePredicate": {"op": "intGe", "threshold": 90},
            },
            None,
        ),
        (
            "token_campaign_phase4_target_mut_seed",
            {
                "seed": "12",
                "maxRuns": 20,
                "targetSteps": 40,
                "generator": {"kind": "int", "min": 0, "max": 1000},
                "targets": [{"label": "near-333", "fn": {"op": "negAbsDiff", "target": 333}}],
                "failurePredicate": {"op": "intEq", "value": 333},
            },
            derive_subseed(12, 11, TAG_TARGET),
        ),
    ]
    for cid, cspec, expected_seed in campaign_specs:
        cres = run_campaign_token_case(cspec)
        dec_json = cres["decoded"]
        actual_seed = int(dec_json["seed"])  # type: ignore[index]
        assert actual_seed != int(cspec["seed"]), f"{cid} stored master_seed instead of trial_seed!"
        if expected_seed is not None:
            assert actual_seed == expected_seed, f"{cid}: expected trial_seed {expected_seed}, got {actual_seed}"
        cases.append({
            "id": cid,
            "mode": "campaign",
            "campaign": cspec,
            "valid": True,
            "expectedToken": cres["reencoded"],
            "decoded": dec_json,
        })

    # 5. Tokens of sample(generator, seed, count)[index] (§5.5): trial seed of the attempt and the Arg-wrapped tape
    sample_specs = [
        ("token_sample_int_first", {"seed": "42", "count": 4, "index": 0, "generator": {"kind": "int", "min": -50, "max": 50}}),
        ("token_sample_int_last", {"seed": "42", "count": 4, "index": 3, "generator": {"kind": "int", "min": -50, "max": 50}}),
        ("token_sample_record", {"seed": "7", "count": 3, "index": 2, "generator": {"kind": "record", "fields": [{"name": "tool", "gen": {"kind": "constantFrom", "values": ["read", "grep", "shell"]}}, {"name": "path", "gen": {"kind": "string", "minLen": 0, "maxLen": 8, "charset": "alphanumeric"}}]}}),
        ("token_sample_filter_skips_rejected", {"seed": "3", "count": 3, "index": 2, "generator": {"kind": "filter", "gen": {"kind": "int", "min": 0, "max": 20}, "pred": {"op": "modEq", "mod": 5, "rem": 0}, "maxTries": 1}}),
        ("token_sample_edges_off", {"seed": "99", "count": 6, "index": 5, "generator": {"kind": "edges", "enabled": False, "gen": {"kind": "array", "elem": {"kind": "int", "min": 0, "max": 1000}, "minLen": 0, "maxLen": 6}}}),
        ("token_sample_label", {"seed": "1337", "count": 5, "index": 1, "generator": {"kind": "oneOf", "options": [{"kind": "label", "name": "small", "gen": {"kind": "int", "min": 0, "max": 9}}, {"kind": "label", "name": "big", "gen": {"kind": "int", "min": 1000, "max": 2000}}]}}),
    ]
    for cid, sspec in sample_specs:
        sres = run_sample_token_case(sspec)
        cases.append({
            "id": cid,
            "mode": "sample",
            "sample": sspec,
            "valid": True,
            "token": sres["reencoded"],
            "decoded": sres["decoded"],
        })

    return {"family": "tokens", "version": 1, "cases": cases}


def write_token_fixtures(out_dir: Path) -> int:
    out_dir.mkdir(parents=True, exist_ok=True)
    payload = build_token_fixtures()
    (out_dir / "vectors.json").write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")
    return len(payload["cases"])  # type: ignore[arg-type]


if __name__ == "__main__":
    target = Path(__file__).resolve().parents[1] / "fixtures" / "tokens"
    n = write_token_fixtures(target)
    print(f"Generated {n} token cases in {target}/vectors.json")

//! Replay token format tpbt1_ encoder and strict canonical decoder (§7).

pub mod wire;

use serde_json::{json, Value};
use std::fmt;

use crate::tape::{ChoiceAtom, PlainTape, Span, SpanKind, MAX_TAPE_ATOMS, MAX_TAPE_SPANS};
use wire::{base64url_decode_strict, base64url_encode_nopad};
pub use wire::{crc32c, read_uleb128, write_uleb128};

pub const TOKEN_PREFIX: &str = "tpbt1_";
const MAGIC: &[u8; 4] = b"TPBT";
const VERSION: u8 = 1;

/// Flag bits 0x01–0x0F belong to model-based testing tapes (tear-mbt-core); a property token has none set (§7.2).
pub const FLAG_MODEL_MASK: u8 = 0x0F;
const FLAG_RESERVED_MASK: u8 = 0xF0;

/// Error returned when a tpbt1_ token violates any §7.4 validation rule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenDecodeError(pub String);

impl fmt::Display for TokenDecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TokenDecodeError {}

/// Decoded tpbt1_ replay token (§7.1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecodedToken {
    pub version: u8,
    pub seed: u64,
    pub tape: PlainTape,
}

impl DecodedToken {
    pub fn to_json(&self) -> Value {
        json!({
            "version": self.version,
            "seed": self.seed.to_string(),
            "tape": self.tape.to_json(true),
        })
    }
}

/// A checked token frame: magic, version, CRC and reserved bits verified, body not yet parsed.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenFrame {
    pub version: u8,
    pub flags: u8,
    pub seed: u64,
    /// Bytes after the 8-byte seed and before the CRC.
    pub body: Vec<u8>,
}

/// Writes one atom as three ULEB128 fields (§7.2).
pub fn write_atom(buf: &mut Vec<u8>, a: &ChoiceAtom) {
    write_uleb128(buf, a.value);
    write_uleb128(buf, a.width);
    write_uleb128(buf, a.shrink_toward);
}

/// Reads one atom written by [`write_atom`].
pub fn read_atom(data: &[u8], pos: usize) -> Result<(ChoiceAtom, usize), TokenDecodeError> {
    let (value, pos) = read_uleb128(data, pos)?;
    let (width, pos) = read_uleb128(data, pos)?;
    let (z, pos) = read_uleb128(data, pos)?;
    let atom = ChoiceAtom::try_new(value, width, z).map_err(|e| TokenDecodeError(e.to_owned()))?;
    Ok((atom, pos))
}

/// Writes a PlainTape body (atoms, then spans) (§7.2).
pub fn write_plain_tape(buf: &mut Vec<u8>, tape: &PlainTape) {
    tape.validate().expect("cannot encode invalid PlainTape");
    write_uleb128(buf, tape.atoms.len() as u64);
    for a in &tape.atoms {
        write_atom(buf, a);
    }
    write_uleb128(buf, tape.spans.len() as u64);
    for s in &tape.spans {
        buf.push(s.kind as u8);
        write_uleb128(buf, u64::from(s.start));
        write_uleb128(buf, u64::from(s.end - s.start));
    }
}

/// Reads a PlainTape body written by [`write_plain_tape`] and validates it.
pub fn read_plain_tape(data: &[u8], pos: usize) -> Result<(PlainTape, usize), TokenDecodeError> {
    let (atom_count, mut pos) = read_uleb128(data, pos)?;
    if atom_count > MAX_TAPE_ATOMS as u64 {
        return Err(TokenDecodeError("atom_count exceeds cap".to_owned()));
    }
    let mut atoms = Vec::with_capacity(atom_count as usize);
    for _ in 0..atom_count {
        let (a, next_pos) = read_atom(data, pos)?;
        atoms.push(a);
        pos = next_pos;
    }
    let (span_count, mut pos) = read_uleb128(data, pos)?;
    if span_count > MAX_TAPE_SPANS as u64 {
        return Err(TokenDecodeError("span_count exceeds cap".to_owned()));
    }
    let mut spans = Vec::with_capacity(span_count as usize);
    for _ in 0..span_count {
        if pos >= data.len() {
            return Err(TokenDecodeError("truncated span kind".to_owned()));
        }
        let kind = SpanKind::from_u8(data[pos]).map_err(|e| TokenDecodeError(e.to_owned()))?;
        pos += 1;
        let (start_u64, next_pos) = read_uleb128(data, pos)?;
        let (delta_u64, next_pos) = read_uleb128(data, next_pos)?;
        pos = next_pos;
        let end_u64 = start_u64
            .checked_add(delta_u64)
            .ok_or_else(|| TokenDecodeError("span end overflow".to_owned()))?;
        if end_u64 > atom_count {
            return Err(TokenDecodeError("span end exceeds atom_count".to_owned()));
        }
        spans.push(Span {
            kind,
            start: start_u64 as u32,
            end: end_u64 as u32,
        });
    }
    let tape = PlainTape { atoms, spans };
    tape.validate()
        .map_err(|e| TokenDecodeError(e.to_owned()))?;
    Ok((tape, pos))
}

/// Frames a token body: magic, version, flags, big-endian seed, body, CRC-32C, base64url (§7.1–§7.3).
pub fn encode_frame(flags: u8, seed: u64, body: &[u8]) -> String {
    let mut buf = Vec::with_capacity(18 + body.len());
    buf.extend_from_slice(MAGIC);
    buf.push(VERSION);
    buf.push(flags);
    buf.extend_from_slice(&seed.to_be_bytes());
    buf.extend_from_slice(body);
    let crc = crc32c(&buf);
    buf.extend_from_slice(&crc.to_be_bytes());
    format!("{TOKEN_PREFIX}{}", base64url_encode_nopad(&buf))
}

/// Checks a token's prefix, base64url, CRC, magic, version and reserved flags (§7.4).
pub fn decode_frame(token: &str) -> Result<TokenFrame, TokenDecodeError> {
    let b64 = token
        .strip_prefix(TOKEN_PREFIX)
        .ok_or_else(|| TokenDecodeError("missing tpbt1_ prefix".to_owned()))?;
    let encoded_chars = b64.chars().count();
    let raw = base64url_decode_strict(b64)?;
    if raw.len() < 18 {
        return Err(TokenDecodeError(format!(
            "payload is {} bytes, shorter than the 18-byte minimum: the token is probably truncated ({encoded_chars} characters after tpbt1_)",
            raw.len()
        )));
    }
    let (body, crc_bytes) = raw.split_at(raw.len() - 4);
    let expected_crc = u32::from_be_bytes(crc_bytes.try_into().unwrap());
    if crc32c(body) != expected_crc {
        return Err(TokenDecodeError(format!(
            "CRC-32C checksum mismatch: the token is probably truncated or corrupted ({encoded_chars} characters after tpbt1_; tokens store no length, so compare it with the whole token in the failure report)"
        )));
    }
    if &body[0..4] != MAGIC {
        return Err(TokenDecodeError("invalid magic bytes".to_owned()));
    }
    let version = body[4];
    if version != VERSION {
        return Err(TokenDecodeError(format!("unsupported version {version}")));
    }
    let flags = body[5];
    if (flags & FLAG_RESERVED_MASK) != 0 {
        return Err(TokenDecodeError("non-zero reserved flags".to_owned()));
    }
    let seed = u64::from_be_bytes(body[6..14].try_into().unwrap());
    Ok(TokenFrame {
        version,
        flags,
        seed,
        body: body[14..].to_vec(),
    })
}

/// Encodes a seed and PlainTape into a canonical tpbt1_ token (§7.1–§7.3).
pub fn encode_token(seed: u64, tape: &PlainTape) -> String {
    let mut body = Vec::with_capacity(64);
    write_plain_tape(&mut body, tape);
    encode_frame(0, seed, &body)
}

/// Strictly validates and decodes a tpbt1_ property replay token (§7.4).
pub fn decode_token(token: &str) -> Result<DecodedToken, TokenDecodeError> {
    let frame = decode_frame(token)?;
    if (frame.flags & FLAG_MODEL_MASK) != 0 {
        return Err(TokenDecodeError(
            "model-based testing token: replay it with tear mbt, not a property test".to_owned(),
        ));
    }
    let (tape, end_pos) = read_plain_tape(&frame.body, 0)?;
    if end_pos != frame.body.len() {
        return Err(TokenDecodeError("trailing bytes in plain token".to_owned()));
    }
    Ok(DecodedToken {
        version: frame.version,
        seed: frame.seed,
        tape,
    })
}

//! Replay token format tpbt2_ encoder and strict canonical decoder (§7).
//!
//! A tpbt2_ token is the tpbt1_ frame plus a versioned identity block naming the property that
//! produced it (§7.1.1). tpbt1_ tokens still decode and replay; encoders emit tpbt2_. Reach for
//! `encode_token_with_identity` from a property run and `encode_token` only for a tape that has
//! no property (sample/regenerate, conformance vectors).

pub mod wire;

use serde_json::{json, Value};
use std::fmt;

use crate::tape::{ChoiceAtom, PlainTape, Span, SpanKind, MAX_TAPE_ATOMS, MAX_TAPE_SPANS};
use wire::{base64url_decode_strict, base64url_encode_nopad};
pub use wire::{crc32c, read_uleb128, write_uleb128};

/// The prefix encoders emit (§7.1).
pub const TOKEN_PREFIX: &str = "tpbt2_";
/// The pre-identity prefix, still accepted by decoders (§7.1).
pub const TOKEN_PREFIX_V1: &str = "tpbt1_";
const MAGIC: &[u8; 4] = b"TPBT";
/// The version a tpbt2_ payload carries.
pub const VERSION: u8 = 2;
/// The version a tpbt1_ payload carries.
pub const VERSION_V1: u8 = 1;
/// The identity block layout version (§7.1.1).
pub const IDENTITY_VERSION: u8 = 1;
const IDENTITY_HASH_LEN: usize = 16;
const ID_MAX_FIELDS: u64 = 64;
const ID_MAX_TEXT_BYTES: usize = 65_536;
const FNV128_OFFSET: u128 = 0x6c62_272e_07bb_0142_62b8_2175_6295_c58d;
const FNV128_PRIME: u128 = 0x0000_0000_0100_0000_0000_0000_0000_013B;

/// Flag bits 0x01–0x0F belong to model-based testing tapes (tear-mbt-core); a property token has none set (§7.2).
pub const FLAG_MODEL_MASK: u8 = 0x0F;
const FLAG_RESERVED_MASK: u8 = 0xF0;

/// Error returned when a replay token violates any §7.4 validation rule.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenDecodeError(pub String);

impl fmt::Display for TokenDecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.0)
    }
}

impl std::error::Error for TokenDecodeError {}

/// The property a run belongs to: its name and, when the host knows it, its test file.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PropertyIdentity {
    pub name: String,
    pub file: Option<String>,
}

impl PropertyIdentity {
    pub fn new(name: impl Into<String>, file: Option<impl Into<String>>) -> Self {
        Self {
            name: name.into(),
            file: file.map(|f| normalize_identity_file(&f.into())),
        }
    }

    /// The 16-byte identity hash (§7.1.1).
    pub fn id(&self) -> [u8; IDENTITY_HASH_LEN] {
        identity_id(&self.name, self.file.as_deref())
    }

    /// The property as a mismatch message names it: `'<name>' in <file>`.
    pub fn owner(&self) -> String {
        owner_string(&self.name, self.file.as_deref())
    }
}

fn owner_string(name: &str, file: Option<&str>) -> String {
    match file {
        Some(file) if !file.is_empty() => format!("'{name}' in {file}"),
        _ => format!("'{name}'"),
    }
}

/// The identity a token carries: the hash to compare, plus the name and file to name its owner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TokenIdentity {
    pub id: [u8; IDENTITY_HASH_LEN],
    pub name: String,
    pub file: Option<String>,
}

impl TokenIdentity {
    pub fn to_json(&self) -> Value {
        json!({
            "id": hex_lower(&self.id),
            "name": self.name,
            "file": self.file,
        })
    }

    /// The owner as a replay mismatch message names it: `'<name>' in <file>`.
    pub fn owner(&self) -> String {
        owner_string(&self.name, self.file.as_deref())
    }
}

/// Decoded replay token (§7.1).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct DecodedToken {
    pub version: u8,
    pub seed: u64,
    pub tape: PlainTape,
    pub identity: Option<TokenIdentity>,
}

impl DecodedToken {
    pub fn to_json(&self) -> Value {
        json!({
            "version": self.version,
            "seed": self.seed.to_string(),
            "identity": self.identity.as_ref().map(TokenIdentity::to_json),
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

fn hex_lower(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len() * 2);
    for b in bytes {
        out.push_str(&format!("{b:02x}"));
    }
    out
}

/// A test file's identity spelling: forward slashes, no leading `./` (§7.1.1).
pub fn normalize_identity_file(file: &str) -> String {
    let file = file.replace('\\', "/");
    let mut rest = file.as_str();
    while let Some(stripped) = rest.strip_prefix("./") {
        rest = stripped;
    }
    rest.to_owned()
}

fn fnv_bytes(hash: &mut u128, bytes: &[u8]) {
    for &b in bytes {
        *hash ^= u128::from(b);
        *hash = hash.wrapping_mul(FNV128_PRIME);
    }
}

fn fnv_uleb(hash: &mut u128, mut x: u64) {
    loop {
        let byte = (x & 0x7F) as u8;
        x >>= 7;
        let encoded = if x != 0 { byte | 0x80 } else { byte };
        fnv_bytes(hash, &[encoded]);
        if x == 0 {
            return;
        }
    }
}

/// The property identity hash: FNV-1a 128 over the canonical identity string (§7.1.1).
pub fn identity_id(name: &str, file: Option<&str>) -> [u8; IDENTITY_HASH_LEN] {
    let mut hash = FNV128_OFFSET;
    fnv_bytes(&mut hash, b"tear-pbt-identity-v1\n");
    fnv_uleb(&mut hash, name.len() as u64);
    fnv_bytes(&mut hash, name.as_bytes());
    let file = file.unwrap_or("");
    fnv_uleb(&mut hash, file.len() as u64);
    fnv_bytes(&mut hash, file.as_bytes());
    hash.to_be_bytes()
}

/// Writes one atom as three ULEB128 fields (§7.2).
pub fn write_atom(buf: &mut Vec<u8>, a: &ChoiceAtom) {
    write_uleb128(buf, a.value);
    write_uleb128(buf, a.width);
    write_uleb128(buf, a.shrink_toward);
}

/// Reads one atom written by `write_atom`.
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

/// Reads a PlainTape body written by `write_plain_tape` and validates it.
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

/// Writes an identity block (§7.1.1). `None` writes the empty block.
pub fn write_identity(buf: &mut Vec<u8>, identity: Option<&TokenIdentity>) {
    buf.push(IDENTITY_VERSION);
    let Some(identity) = identity else {
        write_uleb128(buf, 0);
        return;
    };
    let field_count: u8 = if identity.file.is_some() { 3 } else { 2 };
    write_uleb128(buf, u64::from(field_count));
    write_uleb128(buf, 1);
    write_uleb128(buf, identity.name.len() as u64);
    buf.extend_from_slice(identity.name.as_bytes());
    if let Some(file) = &identity.file {
        write_uleb128(buf, 2);
        write_uleb128(buf, file.len() as u64);
        buf.extend_from_slice(file.as_bytes());
    }
    write_uleb128(buf, 3);
    write_uleb128(buf, IDENTITY_HASH_LEN as u64);
    buf.extend_from_slice(&identity.id);
}

/// Reads an identity block (§7.1.1); `None` when the token has none.
pub fn read_identity(
    data: &[u8],
    pos: usize,
) -> Result<(Option<TokenIdentity>, usize), TokenDecodeError> {
    if pos >= data.len() {
        return Err(TokenDecodeError("truncated identity block".to_owned()));
    }
    let version = data[pos];
    if version != IDENTITY_VERSION {
        return Err(TokenDecodeError(format!(
            "unsupported identity block version {version}"
        )));
    }
    let (count, mut pos) = read_uleb128(data, pos + 1)?;
    if count > ID_MAX_FIELDS {
        return Err(TokenDecodeError(
            "identity block has too many fields".to_owned(),
        ));
    }
    if count == 0 {
        return Ok((None, pos));
    }
    let mut previous = 0u64;
    let mut name = String::new();
    let mut file: Option<String> = None;
    let mut id: Option<[u8; IDENTITY_HASH_LEN]> = None;
    for _ in 0..count {
        let (field, next) = read_uleb128(data, pos)?;
        pos = next;
        if field == 0 || field <= previous {
            return Err(TokenDecodeError(
                "identity fields are not strictly ascending".to_owned(),
            ));
        }
        previous = field;
        let (len, next) = read_uleb128(data, pos)?;
        pos = next;
        let len = usize::try_from(len).unwrap_or(usize::MAX);
        if len > ID_MAX_TEXT_BYTES || len > data.len().saturating_sub(pos) {
            return Err(TokenDecodeError("truncated identity field".to_owned()));
        }
        let bytes = &data[pos..pos + len];
        pos += len;
        match field {
            1 => {
                name = std::str::from_utf8(bytes)
                    .map_err(|_| TokenDecodeError("identity name is not UTF-8".to_owned()))?
                    .to_owned();
            }
            2 => {
                file = Some(
                    std::str::from_utf8(bytes)
                        .map_err(|_| TokenDecodeError("identity file is not UTF-8".to_owned()))?
                        .to_owned(),
                );
            }
            3 => {
                let bytes: [u8; IDENTITY_HASH_LEN] = bytes
                    .try_into()
                    .map_err(|_| TokenDecodeError("identity id is not 16 bytes".to_owned()))?;
                id = Some(bytes);
            }
            _ => {}
        }
    }
    let id = id.ok_or_else(|| TokenDecodeError("identity block has no id field".to_owned()))?;
    Ok((Some(TokenIdentity { id, name, file }), pos))
}

fn encode_frame_version(version: u8, flags: u8, seed: u64, body: &[u8]) -> String {
    let prefix = if version == VERSION_V1 {
        TOKEN_PREFIX_V1
    } else {
        TOKEN_PREFIX
    };
    let mut buf = Vec::with_capacity(18 + body.len());
    buf.extend_from_slice(MAGIC);
    buf.push(version);
    buf.push(flags);
    buf.extend_from_slice(&seed.to_be_bytes());
    buf.extend_from_slice(body);
    let crc = crc32c(&buf);
    buf.extend_from_slice(&crc.to_be_bytes());
    format!("{prefix}{}", base64url_encode_nopad(&buf))
}

/// Frames a tpbt1_ model-based testing token body: magic, version 1, flags, seed, body, CRC-32C,
/// base64url (§7.1–§7.3). Property tokens use `encode_token_with_identity`.
pub fn encode_frame(flags: u8, seed: u64, body: &[u8]) -> String {
    encode_frame_version(VERSION_V1, flags, seed, body)
}

/// Checks a token's prefix, base64url, CRC, magic, version and reserved flags (§7.4).
pub fn decode_frame(token: &str) -> Result<TokenFrame, TokenDecodeError> {
    let (b64, expected_version) = if let Some(b64) = token.strip_prefix(TOKEN_PREFIX) {
        (b64, VERSION)
    } else if let Some(b64) = token.strip_prefix(TOKEN_PREFIX_V1) {
        (b64, VERSION_V1)
    } else {
        return Err(TokenDecodeError(
            "missing tpbt2_ or tpbt1_ prefix".to_owned(),
        ));
    };
    let mut raw = base64url_decode_strict(b64)?;
    // It decoded, so it is all ASCII: one byte per character.
    let encoded_chars = b64.len();
    if raw.len() < 18 {
        return Err(TokenDecodeError(format!(
            "payload is {} bytes, shorter than the 18-byte minimum: the token is probably truncated ({encoded_chars} characters after the prefix)",
            raw.len()
        )));
    }
    let (body, crc_bytes) = raw.split_at(raw.len() - 4);
    let expected_crc = u32::from_be_bytes(crc_bytes.try_into().unwrap());
    if crc32c(body) != expected_crc {
        return Err(TokenDecodeError(format!(
            "CRC-32C checksum mismatch: the token is probably truncated or corrupted ({encoded_chars} characters after the prefix; tokens store no length, so compare it with the whole token in the failure report)"
        )));
    }
    if &body[0..4] != MAGIC {
        return Err(TokenDecodeError("invalid magic bytes".to_owned()));
    }
    let version = body[4];
    if version != expected_version {
        return Err(TokenDecodeError(format!(
            "unsupported version {version} (the prefix expects {expected_version})"
        )));
    }
    let flags = body[5];
    if (flags & FLAG_RESERVED_MASK) != 0 {
        return Err(TokenDecodeError("non-zero reserved flags".to_owned()));
    }
    let seed = u64::from_be_bytes(body[6..14].try_into().unwrap());
    raw.truncate(raw.len() - 4);
    raw.drain(..14);
    Ok(TokenFrame {
        version,
        flags,
        seed,
        body: raw,
    })
}

/// Encodes a seed and PlainTape into an identity-less canonical tpbt2_ token (§7.1–§7.3).
pub fn encode_token(seed: u64, tape: &PlainTape) -> String {
    encode_token_with(seed, tape, None)
}

/// Encodes a seed, PlainTape and property identity into a canonical tpbt2_ token.
pub fn encode_token_with_identity(
    seed: u64,
    tape: &PlainTape,
    identity: &PropertyIdentity,
) -> String {
    let id = TokenIdentity {
        id: identity.id(),
        name: identity.name.clone(),
        file: identity.file.clone(),
    };
    encode_token_with(seed, tape, Some(&id))
}

fn encode_token_with(seed: u64, tape: &PlainTape, identity: Option<&TokenIdentity>) -> String {
    let mut body = Vec::with_capacity(96);
    write_identity(&mut body, identity);
    write_plain_tape(&mut body, tape);
    encode_frame_version(VERSION, 0, seed, &body)
}

/// Re-encodes a decoded token, keeping its frame version and identity (used by conformance, where
/// a tpbt1_ vector must stay byte-identical).
pub fn reencode_token(dec: &DecodedToken) -> String {
    let mut body = Vec::with_capacity(96);
    if dec.version == VERSION_V1 {
        write_plain_tape(&mut body, &dec.tape);
        return encode_frame_version(VERSION_V1, 0, dec.seed, &body);
    }
    write_identity(&mut body, dec.identity.as_ref());
    write_plain_tape(&mut body, &dec.tape);
    encode_frame_version(VERSION, 0, dec.seed, &body)
}

/// Strictly validates and decodes a property replay token, tpbt2_ or tpbt1_ (§7.4).
pub fn decode_token(token: &str) -> Result<DecodedToken, TokenDecodeError> {
    decode_plain_frame(&decode_frame(token)?)
}

/// The property token in a frame [`decode_frame`] has checked: the rest of [`decode_token`].
pub fn decode_plain_frame(frame: &TokenFrame) -> Result<DecodedToken, TokenDecodeError> {
    if (frame.flags & FLAG_MODEL_MASK) != 0 {
        return Err(TokenDecodeError(
            "model-based testing token: replay it with tear mbt, not a property test".to_owned(),
        ));
    }
    let (identity, pos) = if frame.version >= VERSION {
        read_identity(&frame.body, 0)?
    } else {
        (None, 0)
    };
    let (tape, end_pos) = read_plain_tape(&frame.body, pos)?;
    if end_pos != frame.body.len() {
        return Err(TokenDecodeError("trailing bytes in plain token".to_owned()));
    }
    Ok(DecodedToken {
        version: frame.version,
        seed: frame.seed,
        tape,
        identity,
    })
}

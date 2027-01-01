//! Low-level wire primitives for replay tokens (tpbt2_/tpbt1_): CRC-32C, minimal ULEB128, and strict base64url (§7.2–§7.4).

use crate::token::TokenDecodeError;

const B64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// `CRC32C_TABLES[n][b]` is the checksum register after byte `b` and then `n` zero bytes, so four
/// lookups advance it by four bytes.
static CRC32C_TABLES: [[u32; 256]; 4] = crc32c_tables();

const fn crc32c_tables() -> [[u32; 256]; 4] {
    let mut tables = [[0u32; 256]; 4];
    let mut byte = 0;
    while byte < 256 {
        let mut crc = byte as u32;
        let mut n = 0;
        while n < 4 {
            let mut bit = 0;
            while bit < 8 {
                crc = if (crc & 1) != 0 {
                    (crc >> 1) ^ 0x82F6_3B78
                } else {
                    crc >> 1
                };
                bit += 1;
            }
            tables[n][byte] = crc;
            n += 1;
        }
        byte += 1;
    }
    tables
}

/// Standard Castagnoli CRC-32C checksum (§7.3).
pub fn crc32c(data: &[u8]) -> u32 {
    let [t0, t1, t2, t3] = &CRC32C_TABLES;
    let mut crc: u32 = 0xFFFF_FFFF;
    let (words, rest) = data.as_chunks::<4>();
    for &word in words {
        let [a, b, c, d] = (crc ^ u32::from_le_bytes(word)).to_le_bytes();
        crc = t3[usize::from(a)] ^ t2[usize::from(b)] ^ t1[usize::from(c)] ^ t0[usize::from(d)];
    }
    for &byte in rest {
        crc = (crc >> 8) ^ t0[usize::from(crc as u8 ^ byte)];
    }
    !crc
}

/// Minimal unsigned LEB128 writer over u64 (§7.2).
pub fn write_uleb128(buf: &mut Vec<u8>, mut x: u64) {
    loop {
        let byte = (x & 0x7F) as u8;
        x >>= 7;
        if x != 0 {
            buf.push(byte | 0x80);
        } else {
            buf.push(byte);
            break;
        }
    }
}

/// Strict minimal unsigned LEB128 reader over u64 (§7.2, §7.4).
pub fn read_uleb128(data: &[u8], mut pos: usize) -> Result<(u64, usize), TokenDecodeError> {
    let mut result: u64 = 0;
    let mut shift: u32 = 0;
    for i in 0..10 {
        if pos >= data.len() {
            return Err(TokenDecodeError("truncated uleb128".to_owned()));
        }
        let b = data[pos];
        pos += 1;
        if i == 9 && b > 0x01 {
            return Err(TokenDecodeError("uleb128 overflows u64".to_owned()));
        }
        if i > 0 && b == 0x00 {
            return Err(TokenDecodeError("non-minimal overlong uleb128".to_owned()));
        }
        result |= u64::from(b & 0x7F) << shift;
        if (b & 0x80) == 0 {
            return Ok((result, pos));
        }
        shift += 7;
    }
    Err(TokenDecodeError("uleb128 exceeds 10 bytes".to_owned()))
}

pub fn base64url_encode_nopad(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() * 4).div_ceil(3));
    let mut i = 0;
    while i + 3 <= data.len() {
        let n = (u32::from(data[i]) << 16) | (u32::from(data[i + 1]) << 8) | u32::from(data[i + 2]);
        out.push(B64URL_ALPHABET[((n >> 18) & 0x3F) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 12) & 0x3F) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 6) & 0x3F) as usize] as char);
        out.push(B64URL_ALPHABET[(n & 0x3F) as usize] as char);
        i += 3;
    }
    let rem = data.len() - i;
    if rem == 1 {
        let n = u32::from(data[i]) << 16;
        out.push(B64URL_ALPHABET[((n >> 18) & 0x3F) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 12) & 0x3F) as usize] as char);
    } else if rem == 2 {
        let n = (u32::from(data[i]) << 16) | (u32::from(data[i + 1]) << 8);
        out.push(B64URL_ALPHABET[((n >> 18) & 0x3F) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 12) & 0x3F) as usize] as char);
        out.push(B64URL_ALPHABET[((n >> 6) & 0x3F) as usize] as char);
    }
    out
}

fn b64url_sextet(b: u8) -> Option<u8> {
    match b {
        b'A'..=b'Z' => Some(b - b'A'),
        b'a'..=b'z' => Some(b - b'a' + 26),
        b'0'..=b'9' => Some(b - b'0' + 52),
        b'-' => Some(62),
        b'_' => Some(63),
        _ => None,
    }
}

/// The bits of up to 4 base64url characters, 6 each, the first highest.
fn b64url_bits(chars: &[u8]) -> Result<u32, TokenDecodeError> {
    let mut bits = 0;
    for &c in chars {
        let sextet = b64url_sextet(c)
            .ok_or_else(|| TokenDecodeError("invalid base64url character".to_owned()))?;
        bits = (bits << 6) | u32::from(sextet);
    }
    Ok(bits)
}

pub fn base64url_decode_strict(s: &str) -> Result<Vec<u8>, TokenDecodeError> {
    if s.is_empty() {
        return Err(TokenDecodeError("empty base64url payload".to_owned()));
    }
    let bytes = s.as_bytes();
    let rem = bytes.len() % 4;
    if rem == 1 {
        return Err(TokenDecodeError(format!(
            "invalid base64url length mod 4 == 1 ({} characters): the token is probably truncated",
            bytes.len()
        )));
    }
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let (groups, rest) = bytes.as_chunks::<4>();
    for group in groups {
        let [_, a, b, c] = b64url_bits(group)?.to_be_bytes();
        out.extend_from_slice(&[a, b, c]);
    }
    let last = b64url_bits(rest)?;
    if (rem == 2 && (last & 0x0F) != 0) || (rem == 3 && (last & 0x03) != 0) {
        return Err(TokenDecodeError(
            "non-zero trailing base64url bits: the token is probably truncated or corrupted"
                .to_owned(),
        ));
    }
    if rem == 2 {
        out.push((last >> 4) as u8);
    } else if rem == 3 {
        out.extend_from_slice(&((last >> 2) as u16).to_be_bytes());
    }
    Ok(out)
}

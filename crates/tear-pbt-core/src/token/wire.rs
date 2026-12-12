//! Low-level wire primitives for replay tokens (tpbt2_/tpbt1_): CRC-32C, minimal ULEB128, and strict base64url (§7.2–§7.4).

use crate::token::TokenDecodeError;

const B64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Standard Castagnoli CRC-32C checksum (§7.3).
pub fn crc32c(data: &[u8]) -> u32 {
    let mut crc: u32 = 0xFFFF_FFFF;
    for &byte in data {
        crc ^= u32::from(byte);
        for _ in 0..8 {
            if (crc & 1) != 0 {
                crc = (crc >> 1) ^ 0x82F6_3B78;
            } else {
                crc >>= 1;
            }
        }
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
    let mut vals = Vec::with_capacity(bytes.len());
    for &b in bytes {
        let v = b64url_sextet(b)
            .ok_or_else(|| TokenDecodeError("invalid base64url character".to_owned()))?;
        vals.push(v);
    }
    let last = *vals.last().unwrap();
    if (rem == 2 && (last & 0x0F) != 0) || (rem == 3 && (last & 0x03) != 0) {
        return Err(TokenDecodeError(
            "non-zero trailing base64url bits: the token is probably truncated or corrupted"
                .to_owned(),
        ));
    }
    let mut out = Vec::with_capacity(vals.len() * 3 / 4);
    let mut i = 0;
    while i + 4 <= vals.len() {
        let n = (u32::from(vals[i]) << 18)
            | (u32::from(vals[i + 1]) << 12)
            | (u32::from(vals[i + 2]) << 6)
            | u32::from(vals[i + 3]);
        out.push(((n >> 16) & 0xFF) as u8);
        out.push(((n >> 8) & 0xFF) as u8);
        out.push((n & 0xFF) as u8);
        i += 4;
    }
    if rem == 2 {
        let n = (u32::from(vals[i]) << 18) | (u32::from(vals[i + 1]) << 12);
        out.push(((n >> 16) & 0xFF) as u8);
    } else if rem == 3 {
        let n = (u32::from(vals[i]) << 18)
            | (u32::from(vals[i + 1]) << 12)
            | (u32::from(vals[i + 2]) << 6);
        out.push(((n >> 16) & 0xFF) as u8);
        out.push(((n >> 8) & 0xFF) as u8);
    }
    Ok(out)
}

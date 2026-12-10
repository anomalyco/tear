"""Replay token tpbt1_ encoder, strict canonical decoder, and CRC-32C (§7)."""

from __future__ import annotations
import base64
from dataclasses import dataclass
import re
import struct
from typing import Dict, List, Tuple
from .prng import MASK64
from .tape import ChoiceAtom, PlainTape, Span, SpanKind

PREFIX = "tpbt1_"
MAGIC = b"TPBT"
VERSION = 1

# Flag bits 0x01-0x0F belong to model-based testing tapes; a property token has none set (§7.2).
FLAG_MODEL_MASK = 0x0F
FLAG_RESERVED_MASK = 0xF0

MAX_DECODE_ATOMS = 65_536
MAX_DECODE_SPANS = 65_536

_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


class TokenDecodeError(ValueError):
    """Raised when a tpbt1_ token violates any §7.4 validation rule."""


def crc32c(data: bytes) -> int:
    crc = 0xFFFFFFFF
    for b in data:
        crc ^= b
        for _ in range(8):
            if crc & 1:
                crc = (crc >> 1) ^ 0x82F63B78
            else:
                crc >>= 1
    return (crc ^ 0xFFFFFFFF) & 0xFFFFFFFF


def write_uleb128(buf: bytearray, x: int) -> None:
    if x < 0 or x > MASK64:
        raise ValueError(f"u64 out of range: {x}")
    while True:
        byte = x & 0x7F
        x >>= 7
        if x != 0:
            buf.append(byte | 0x80)
        else:
            buf.append(byte)
            break


def read_uleb128(data: bytes, pos: int) -> Tuple[int, int]:
    result = 0
    shift = 0
    for i in range(10):
        if pos >= len(data):
            raise TokenDecodeError("truncated uleb128")
        b = data[pos]
        pos += 1
        if i == 9 and b > 0x01:
            raise TokenDecodeError("uleb128 overflows u64")
        if i > 0 and b == 0x00:
            raise TokenDecodeError("non-minimal overlong uleb128")
        result |= (b & 0x7F) << shift
        if (b & 0x80) == 0:
            return result, pos
        shift += 7
    raise TokenDecodeError("uleb128 exceeds 10 bytes")


def _write_atom(buf: bytearray, a: ChoiceAtom) -> None:
    write_uleb128(buf, a.value)
    write_uleb128(buf, a.width)
    write_uleb128(buf, a.shrink_toward)


def _read_atom(data: bytes, pos: int) -> Tuple[ChoiceAtom, int]:
    val, pos = read_uleb128(data, pos)
    width, pos = read_uleb128(data, pos)
    z, pos = read_uleb128(data, pos)
    try:
        atom = ChoiceAtom(val, width, z)
    except ValueError as exc:
        raise TokenDecodeError(str(exc)) from exc
    return atom, pos


def _validate_preorder_spans(spans: List[Span], atom_count: int) -> None:
    stack: List[Span] = []
    prev_top_end = 0
    for s in spans:
        if s.start < 0 or s.end < s.start or s.end > atom_count:
            raise TokenDecodeError("span out of atom bounds")
        while stack and s.start >= stack[-1].end:
            stack.pop()
        if stack:
            parent = stack[-1]
            if s.start < parent.start or s.end > parent.end:
                raise TokenDecodeError("overlapping non-nested span")
        else:
            if s.start < prev_top_end:
                raise TokenDecodeError("spans not in pre-order")
            prev_top_end = s.end
        stack.append(s)


def _write_plain_tape(buf: bytearray, t: PlainTape) -> None:
    _validate_preorder_spans(t.spans, len(t.atoms))
    write_uleb128(buf, len(t.atoms))
    for a in t.atoms:
        _write_atom(buf, a)
    write_uleb128(buf, len(t.spans))
    for s in t.spans:
        buf.append(int(s.kind))
        write_uleb128(buf, s.start)
        write_uleb128(buf, s.end - s.start)


def _read_plain_tape(data: bytes, pos: int) -> Tuple[PlainTape, int]:
    atom_count, pos = read_uleb128(data, pos)
    if atom_count > MAX_DECODE_ATOMS:
        raise TokenDecodeError("atom_count exceeds cap")
    atoms: List[ChoiceAtom] = []
    for _ in range(atom_count):
        a, pos = _read_atom(data, pos)
        atoms.append(a)
    span_count, pos = read_uleb128(data, pos)
    if span_count > MAX_DECODE_SPANS:
        raise TokenDecodeError("span_count exceeds cap")
    spans: List[Span] = []
    for _ in range(span_count):
        if pos >= len(data):
            raise TokenDecodeError("truncated span kind")
        k_raw = data[pos]
        pos += 1
        if k_raw > 4:
            raise TokenDecodeError(f"invalid SpanKind {k_raw}")
        start, pos = read_uleb128(data, pos)
        delta, pos = read_uleb128(data, pos)
        end = start + delta
        spans.append(Span(SpanKind(k_raw), start, end))
    _validate_preorder_spans(spans, atom_count)
    return PlainTape(atoms, spans), pos


@dataclass(frozen=True)
class DecodedToken:
    seed: int
    tape: PlainTape
    version: int = 1

    def to_json(self) -> Dict[str, object]:
        return {
            "version": self.version,
            "seed": str(self.seed),
            "tape": self.tape.to_json(),
        }


def encode_token(seed: int, tape: PlainTape) -> str:
    buf = bytearray()
    buf.extend(MAGIC)
    buf.append(VERSION)
    buf.append(0)
    buf.extend(struct.pack(">Q", seed & MASK64))
    _write_plain_tape(buf, tape)
    checksum = crc32c(bytes(buf))
    buf.extend(struct.pack(">I", checksum))
    b64 = base64.urlsafe_b64encode(bytes(buf)).decode("ascii").rstrip("=")
    return PREFIX + b64


def decode_token(token: str) -> DecodedToken:
    if not token.startswith(PREFIX):
        raise TokenDecodeError("missing tpbt1_ prefix")
    b64 = token[len(PREFIX):]
    if not b64 or not _B64URL_RE.match(b64):
        raise TokenDecodeError("invalid base64url characters or padding")
    rem = len(b64) % 4
    if rem == 1:
        raise TokenDecodeError("invalid base64url length mod 4 == 1")
    last_val = _B64URL_ALPHABET.index(b64[-1])
    if rem == 2 and (last_val & 0x0F) != 0:
        raise TokenDecodeError("non-canonical trailing base64url bits (rem=2)")
    if rem == 3 and (last_val & 0x03) != 0:
        raise TokenDecodeError("non-canonical trailing base64url bits (rem=3)")
    padded = b64 + ("=" * ((4 - rem) % 4))
    raw = base64.urlsafe_b64decode(padded)
    if len(raw) < 18:
        raise TokenDecodeError("payload shorter than 18-byte minimum")
    body_bytes, crc_bytes = raw[:-4], raw[-4:]
    expected_crc = struct.unpack(">I", crc_bytes)[0]
    if crc32c(body_bytes) != expected_crc:
        raise TokenDecodeError("CRC-32C checksum mismatch")
    if body_bytes[:4] != MAGIC:
        raise TokenDecodeError("invalid magic bytes")
    ver = body_bytes[4]
    if ver != VERSION:
        raise TokenDecodeError(f"unsupported version {ver}")
    flags = body_bytes[5]
    if (flags & FLAG_RESERVED_MASK) != 0:
        raise TokenDecodeError("non-zero reserved flags")
    seed = struct.unpack(">Q", body_bytes[6:14])[0]
    if (flags & FLAG_MODEL_MASK) != 0:
        raise TokenDecodeError("model-based testing token: replay it with tear mbt, not a property test")
    ptape, pos = _read_plain_tape(body_bytes, 14)
    if pos != len(body_bytes):
        raise TokenDecodeError("trailing bytes in plain token")
    return DecodedToken(seed=seed, tape=ptape, version=ver)

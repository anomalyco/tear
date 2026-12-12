"""Replay token tpbt2_ encoder, strict canonical decoder, identity hash, and CRC-32C (§7)."""

from __future__ import annotations
import base64
from dataclasses import dataclass
import re
import struct
from typing import Dict, List, Optional, Tuple
from .prng import MASK64
from .tape import ChoiceAtom, PlainTape, Span, SpanKind

PREFIX = "tpbt2_"
PREFIX_V1 = "tpbt1_"
MAGIC = b"TPBT"
VERSION = 2
VERSION_V1 = 1

IDENTITY_VERSION = 1
IDENTITY_HASH_LEN = 16
ID_MAX_FIELDS = 64
ID_MAX_TEXT_BYTES = 65_536
FNV128_OFFSET = 0x6C62272E07BB014262B821756295C58D
FNV128_PRIME = 0x0000000001000000000000000000013B

# Flag bits 0x01-0x0F belong to model-based testing tapes; a property token has none set (§7.2).
FLAG_MODEL_MASK = 0x0F
FLAG_RESERVED_MASK = 0xF0

MAX_DECODE_ATOMS = 65_536
MAX_DECODE_SPANS = 65_536

_B64URL_RE = re.compile(r"^[A-Za-z0-9_-]+$")
_B64URL_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_"


class TokenDecodeError(ValueError):
    """Raised when a replay token violates any §7.4 validation rule."""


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


def _fnv_bytes(h: int, data: bytes) -> int:
    for b in data:
        h = ((h ^ b) * FNV128_PRIME) & ((1 << 128) - 1)
    return h


def _fnv_uleb(h: int, x: int) -> int:
    while True:
        byte = x & 0x7F
        x >>= 7
        h = _fnv_bytes(h, bytes([byte | 0x80]) if x != 0 else bytes([byte]))
        if x == 0:
            return h


def identity_id(name: str, file: Optional[str]) -> bytes:
    """The property identity hash: FNV-1a 128 over the canonical identity string (§7.1.1)."""
    name_bytes = name.encode("utf-8")
    file_bytes = (file or "").encode("utf-8")
    h = _fnv_bytes(FNV128_OFFSET, b"tear-pbt-identity-v1\n")
    h = _fnv_uleb(h, len(name_bytes))
    h = _fnv_bytes(h, name_bytes)
    h = _fnv_uleb(h, len(file_bytes))
    h = _fnv_bytes(h, file_bytes)
    return h.to_bytes(IDENTITY_HASH_LEN, "big")


def normalize_identity_file(file: str) -> str:
    out = file.replace("\\", "/")
    while out.startswith("./"):
        out = out[2:]
    return out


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


def write_identity(buf: bytearray, identity: Optional[Dict[str, Optional[str]]]) -> None:
    buf.append(IDENTITY_VERSION)
    if identity is None:
        write_uleb128(buf, 0)
        return
    name = str(identity.get("name") or "")
    file_raw = identity.get("file")
    file = str(file_raw) if file_raw is not None else None
    write_uleb128(buf, 3 if file is not None else 2)
    write_uleb128(buf, 1)
    write_uleb128(buf, len(name.encode("utf-8")))
    buf.extend(name.encode("utf-8"))
    if file is not None:
        write_uleb128(buf, 2)
        write_uleb128(buf, len(file.encode("utf-8")))
        buf.extend(file.encode("utf-8"))
    write_uleb128(buf, 3)
    write_uleb128(buf, IDENTITY_HASH_LEN)
    buf.extend(identity_id(name, file))


def read_identity(data: bytes, pos: int) -> Tuple[Optional[Dict[str, Optional[str]]], int]:
    if pos >= len(data):
        raise TokenDecodeError("truncated identity block")
    version = data[pos]
    if version != IDENTITY_VERSION:
        raise TokenDecodeError(f"unsupported identity block version {version}")
    count, pos = read_uleb128(data, pos + 1)
    if count > ID_MAX_FIELDS:
        raise TokenDecodeError("identity block has too many fields")
    if count == 0:
        return None, pos
    previous = 0
    name = ""
    file: Optional[str] = None
    ident: Optional[str] = None
    for _ in range(count):
        field, pos = read_uleb128(data, pos)
        if field == 0 or field <= previous:
            raise TokenDecodeError("identity fields are not strictly ascending")
        previous = field
        length, pos = read_uleb128(data, pos)
        if length > ID_MAX_TEXT_BYTES or length > len(data) - pos:
            raise TokenDecodeError("truncated identity field")
        raw = data[pos:pos + length]
        pos += length
        if field == 1:
            name = raw.decode("utf-8")
        elif field == 2:
            file = raw.decode("utf-8")
        elif field == 3:
            if len(raw) != IDENTITY_HASH_LEN:
                raise TokenDecodeError("identity id is not 16 bytes")
            ident = raw.hex()
    if ident is None:
        raise TokenDecodeError("identity block has no id field")
    return {"id": ident, "name": name, "file": file}, pos


@dataclass(frozen=True)
class DecodedToken:
    seed: int
    tape: PlainTape
    version: int = VERSION
    identity: Optional[Dict[str, Optional[str]]] = None
    reencoded: str = ""

    def to_json(self) -> Dict[str, object]:
        return {
            "version": self.version,
            "seed": str(self.seed),
            "identity": self.identity,
            "tape": self.tape.to_json(),
        }


def _frame(version: int, seed: int, identity: Optional[Dict[str, Optional[str]]], tape: PlainTape) -> str:
    buf = bytearray()
    buf.extend(MAGIC)
    buf.append(version)
    buf.append(0)
    buf.extend(struct.pack(">Q", seed & MASK64))
    if version >= VERSION:
        write_identity(buf, identity)
    _write_plain_tape(buf, tape)
    checksum = crc32c(bytes(buf))
    buf.extend(struct.pack(">I", checksum))
    b64 = base64.urlsafe_b64encode(bytes(buf)).decode("ascii").rstrip("=")
    return (PREFIX if version >= VERSION else PREFIX_V1) + b64


def encode_token(seed: int, tape: PlainTape, identity: Optional[Dict[str, Optional[str]]] = None) -> str:
    """Encodes a tpbt2_ token; `identity` is {"name": str, "file": str|None} (or None)."""
    return _frame(VERSION, seed, identity, tape)


def encode_token_v1(seed: int, tape: PlainTape) -> str:
    """The pre-identity frame, for compatibility vectors (§7.1)."""
    return _frame(VERSION_V1, seed, None, tape)


def reencode_token(dec: DecodedToken) -> str:
    """Re-encodes a decoded token, keeping its frame version and identity (§13.3)."""
    return _frame(dec.version, dec.seed, dec.identity, dec.tape)


def decode_token(token: str) -> DecodedToken:
    if token.startswith(PREFIX):
        b64 = token[len(PREFIX):]
        expected_version = VERSION
    elif token.startswith(PREFIX_V1):
        b64 = token[len(PREFIX_V1):]
        expected_version = VERSION_V1
    else:
        raise TokenDecodeError("missing tpbt2_ or tpbt1_ prefix")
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
    if ver != expected_version:
        raise TokenDecodeError(f"unsupported version {ver} (the prefix expects {expected_version})")
    flags = body_bytes[5]
    if (flags & FLAG_RESERVED_MASK) != 0:
        raise TokenDecodeError("non-zero reserved flags")
    seed = struct.unpack(">Q", body_bytes[6:14])[0]
    if (flags & FLAG_MODEL_MASK) != 0:
        raise TokenDecodeError("model-based testing token: replay it with tear mbt, not a property test")
    pos = 14
    identity = None
    if ver >= VERSION:
        identity, pos = read_identity(body_bytes, pos)
    ptape, pos = _read_plain_tape(body_bytes, pos)
    if pos != len(body_bytes):
        raise TokenDecodeError("trailing bytes in plain token")
    dec = DecodedToken(seed=seed, tape=ptape, version=ver, identity=identity)
    return DecodedToken(seed=seed, tape=ptape, version=ver, identity=identity, reencoded=reencode_token(dec))
# §7. Replay Token Format (`tpbt1_`)

## §7.1 Prefix, Binary Header, Flags, and Versioning

Every replay token is an ASCII string of the form:

```text
"tpbt1_" || base64url_nopad(payload || crc32c_be32(payload))
```

Where `payload` has the exact binary layout:

| Offset | Field | Size | Description |
|---|---|---|---|
| `0..4` | `magic` | 4 bytes | ASCII `"TPBT"` (`0x54 0x50 0x42 0x54`) |
| `4` | `version` | 1 byte | Format version `0x01` |
| `5` | `flags` | 1 byte | Bitfield (see below) |
| `6..14` | `seed` | 8 bytes | Unsigned 64-bit `trial_seed` in **big-endian** byte order (see below) |
| `14..N` | `body` | variable | Canonical ULEB128-encoded `PlainTape` |
| `N..N+4` | `crc32c` | 4 bytes | Unsigned 32-bit CRC-32C of `bytes[0..N]` in **big-endian** byte order |

### Which `seed` Is Stored in `tpbt1_`

Bytes `6..14` MUST record the failing trial's **per-trial `trial_seed`** (never the campaign `master_seed` directly when derived for a Phase 3 or Phase 4 trial):
- **Phase 3 failure at `attempt`:** `derive_subseed(master_seed, u64(attempt), TAG_RUN_INDEX)` (§2.3, §5.1).
- **Phase 4 failure at `step`:** `derive_subseed(master_seed, u64(step), TAG_TARGET)` (§2.3, §5.4).
- **Phase 2 (Failure DB) replay / re-shrink:** preserves the `seed` decoded from the replayed `tpbt1_` token.
- *(Note: Secondary bugs harvested while shrinking a primary failure inherit that failing trial's `trial_seed`. The human-readable failure report header in §12.2 MAY display the campaign `master_seed`.)*

### `flags` Byte Layout

| Bit | Mask | Name | Normative Rule |
|---|---|---|---|
| `0..3` | `0x0F` | model-based testing | MUST be `0` in a property token. Model-based testing (`crates/tear-mbt-core`) sets these bits for its stateful tapes (bit `0x01` marks a stateful tape) and owns their meaning; a property decoder MUST reject a token with any of them set and SHOULD say it is a model-based testing token *(changed in [D29](../DECISIONS.md#d29))* |
| `4..7` | `0xF0` | `reserved` | MUST be `0`; decoders MUST reject if `(flags & 0xF0) != 0` |

---

## §7.2 Canonical Unsigned LEB128 & Body Encoding

All variable-width integers use **minimal unsigned LEB128 (`uleb128`)** over `u64`:

```text
function write_uleb128(buf, x: u64):
    loop:
        byte = x & 0x7F
        x = x >> 7
        if x != 0:
            buf.push(byte | 0x80)
        else:
            buf.push(byte)
            break

function read_uleb128(buf, pos) -> (u64, next_pos):
    result = 0
    shift = 0
    for i in 0 .. 9:   // at most 10 bytes for u64
        if pos >= buf.len():
            reject("truncated uleb128")
        b = buf[pos]
        pos += 1
        if i == 9 and b > 0x01:
            reject("uleb128 overflows u64")
        if i > 0 and b == 0x00:
            reject("non-minimal overlong uleb128")
        result = result | ((b & 0x7F) << shift)
        if (b & 0x80) == 0:
            return (result, pos)
        shift += 7
    reject("uleb128 exceeds 10 bytes")
```

### Atom & `PlainTape` Body Encoding

```text
function write_atom(buf, a: ChoiceAtom):
    write_uleb128(buf, a.value)
    write_uleb128(buf, a.width)
    write_uleb128(buf, a.shrink_toward)

function write_plain_tape(buf, t: PlainTape):
    write_uleb128(buf, t.atoms.len())
    for a in t.atoms:
        write_atom(buf, a)
    write_uleb128(buf, t.spans.len())
    for s in t.spans:
        buf.push(u8(s.kind))                      // 0..=4
        write_uleb128(buf, u64(s.start))
        write_uleb128(buf, u64(s.end - s.start))  // non-negative length delta
```

---

## §7.3 CRC-32C (Castagnoli) Checksum and `base64url` Encoding

1. **CRC-32C:** Standard Castagnoli CRC-32C (reflected polynomial `0x82F63B78`, initial register `0xFFFFFFFF`, final XOR `0xFFFFFFFF`), serialized as 4 big-endian bytes.
   - Check value: `crc32c(b"123456789") == 0xE3069283`.

```text
function crc32c(data: [u8]) -> u32:
    crc = 0xFFFFFFFF
    for byte in data:
        crc = crc ^ u32(byte)
        for _ in 0 .. 8:
            if (crc & 1) != 0:
                crc = (crc >> 1) ^ 0x82F63B78
            else:
                crc = crc >> 1
    return (crc ^ 0xFFFFFFFF) & 0xFFFFFFFF
```

2. **`base64url` without padding (RFC 4648 §5):**
   - Alphabet: `A-Z`, `a-z`, `0-9`, `-` (62), `_` (63).
   - No `=` padding characters may be emitted or accepted.
   - Canonical final quantum check: if `len % 4 == 1`, reject; if `len % 4 == 2`, the low 4 bits of the last sextet MUST be `0`; if `len % 4 == 3`, the low 2 bits of the last sextet MUST be `0`.

---

## §7.4 Validation and Rejection of Malformed Tokens

A conforming decoder MUST reject (returning a typed decode error, never panicking) any token that violates ANY of the following:
1. Missing `"tpbt1_"` prefix, invalid `base64url` character (`+`, `/`, `=`, whitespace), or non-zero unused trailing base64 bits.
2. Decoded byte length `< 18` (`4 magic + 1 ver + 1 flags + 8 seed + 4 crc`).
3. `magic != b"TPBT"` or `version != 0x01`.
4. CRC-32C mismatch.
5. Non-zero reserved flags `(flags & 0xF0) != 0`, or any model-based testing flag `(flags & 0x0F) != 0`.
6. Truncated or non-minimal `uleb128`, or trailing unconsumed bytes before `crc32c`.
7. Invalid `ChoiceAtom` (`width >= 1 && (value >= width || shrink_toward >= width)`), invalid `SpanKind` (`> 4`), out-of-range span (`end > atoms.len()`), or spans violating pre-order nesting (§2.5).
8. Safety allocation caps: `atoms.len() > 65_536` or `spans.len() > 65_536`.

Decode error *wording* is per-language (fixtures check only `valid: false`), but the errors for rules 1 (`length mod 4 == 1` and non-zero trailing bits), 2 and 4 MUST say that the token is probably truncated or corrupted and SHOULD give the number of characters after `tpbt1_`, because a token cut off by a log filter or terminal fails exactly these checks. Tokens carry no length field, so the expected length cannot be reported *(added in [D21](../DECISIONS.md#d21))*.

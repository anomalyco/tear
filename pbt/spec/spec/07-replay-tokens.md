# §7. Replay Token Format (`tpbt2_`, `tpbt1_` accepted)

## §7.1 Prefix, Binary Header, Flags, and Versioning

Every replay token is an ASCII string of the form:

```text
"tpbt2_" || base64url_nopad(payload || crc32c_be32(payload))
```

Where `payload` has the exact binary layout:

| Offset | Field | Size | Description |
|---|---|---|---|
| `0..4` | `magic` | 4 bytes | ASCII `"TPBT"` (`0x54 0x50 0x42 0x54`) |
| `4` | `version` | 1 byte | Format version `0x02` |
| `5` | `flags` | 1 byte | Bitfield (see below) |
| `6..14` | `seed` | 8 bytes | Unsigned 64-bit `trial_seed` in **big-endian** byte order (see below) |
| `14..I` | `identity` | variable | Versioned identity block (see §7.1.1) |
| `I..N` | `body` | variable | Canonical ULEB128-encoded `PlainTape` |
| `N..N+4` | `crc32c` | 4 bytes | Unsigned 32-bit CRC-32C of `bytes[0..N]` in **big-endian** byte order |

Encoders MUST emit `tpbt2_` with `version = 0x02`. Decoders MUST still accept `tpbt1_` tokens
(`version = 0x01`, which have no identity block) and replay them (§7.5). The prefix and the
payload version MUST agree: `tpbt1_` with `0x01`, `tpbt2_` with `0x02`; anything else is
rejected (§7.4). *(Changed in [D33](../DECISIONS.md#d33): a token now names the property it
belongs to.)*

### §7.1.1 Identity Block

The identity block is versioned and extensible:

```text
u8 identity_version = 0x01
uleb128 field_count
for each field: uleb128 field_id, uleb128 byte_length, bytes
```

Field ids MUST appear in strictly ascending order. Field `3` (`id`) is REQUIRED when
`field_count > 0`; a decoder MUST skip field ids it does not know and MUST reject duplicate or
out-of-order ids. All lengths are byte lengths of the UTF-8 or binary contents. The fields are:

| id | Name | Contents |
|---|---|---|
| `1` | `name` | The property/test name as UTF-8. Used only in the mismatch message. |
| `2` | `file` | The test file's normalized relative path as UTF-8, when the host knows it. Optional; used only in the message. |
| `3` | `id` | Exactly 16 bytes: the property identity hash, big-endian (below). **Compared on replay.** |

`field_count = 0` means the token has no identity: a `tpbt1_` token, or a `tpbt2_` token
encoded by a low-level API that has no property (for example `sample`/`regenerate` and the
conformance vectors). Such a token replays with a warning (§7.5).

The identity hash is FNV-1a 128 over this exact byte string:

```text
"tear-pbt-identity-v1\n" ||
uleb128(byte length of name) || name ||
uleb128(byte length of file) || file
```

where `file` is empty when the host does not know it, and the 128-bit result is written as 16
big-endian bytes. FNV-1a 128 uses the standard offset basis `0x6c62272e07bb014262b821756295c58d`
and prime `0x0000000001000000000000000000013B`, with 128-bit wrapping arithmetic
(`h = (h XOR byte) * prime`). The file is relative to the run's working directory with `/`
separators (a host that only knows a module-qualified file id, as Swift does with `#fileID`, uses
that). The hash is independent of the machine, the absolute path and the host language. Later
fields may be added under the same `identity_version`; a different hash algorithm MUST bump
`identity_version`.

### Which `seed` Is Stored in `tpbt2_`

Bytes `6..14` MUST record the failing trial's **per-trial `trial_seed`** (never the campaign `master_seed` directly when derived for a Phase 3 or Phase 4 trial):
- **Phase 3 failure at `attempt`:** `derive_subseed(master_seed, u64(attempt), TAG_RUN_INDEX)` (§2.3, §5.1).
- **Phase 4 failure at `step`:** `derive_subseed(master_seed, u64(step), TAG_TARGET)` (§2.3, §5.4).
- **Phase 2 (Failure DB) replay / re-shrink:** preserves the `seed` decoded from the replayed token.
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
1. Missing `"tpbt1_"` or `"tpbt2_"` prefix, a prefix that disagrees with the payload `version` (`tpbt1_` requires `0x01`, `tpbt2_` requires `0x02`; `0x03` and later are unsupported), invalid `base64url` character (`+`, `/`, `=`, whitespace), or non-zero unused trailing base64 bits.
2. Decoded byte length `< 18` (`4 magic + 1 ver + 1 flags + 8 seed + 4 crc`).
3. `magic != b"TPBT"` or an unsupported `version`.
4. CRC-32C mismatch.
5. Non-zero reserved flags `(flags & 0xF0) != 0`, or any model-based testing flag `(flags & 0x0F) != 0`.
6. Truncated, non-minimal or overlong `uleb128`, or trailing unconsumed bytes before `crc32c`.
7. Identity block (`tpbt2_` only): unsupported `identity_version`, field ids not strictly ascending, a truncated field, more than 64 fields, a string over 65,536 bytes, a missing `id` field when `field_count > 0`, or an `id` that is not exactly 16 bytes.
8. Invalid `ChoiceAtom` (`width >= 1 && (value >= width || shrink_toward >= width)`), invalid `SpanKind` (`> 4`), out-of-range span (`end > atoms.len()`), or spans violating pre-order nesting (§2.5).
9. Safety allocation caps: `atoms.len() > 65_536` or `spans.len() > 65_536`.

Decode error *wording* is per-language (fixtures check only `valid: false`), but the errors for rules 1 (`length mod 4 == 1` and non-zero trailing bits), 2 and 4 MUST say that the token is probably truncated or corrupted and SHOULD give the number of characters after the prefix, because a token cut off by a log filter or terminal fails exactly these checks. Tokens carry no length field, so the expected length cannot be reported *(added in [D21](../DECISIONS.md#d21))*.

---

## §7.5 Replay Identity and Shape Checks

A token supplied by the user through `PBT_REPLAY` (not a saved `.tear-failures/` entry and not
the shrinker's internal replay) MUST be checked against the property before its result is
reported:

1. **Identity.** When the token carries an identity (`field_count > 0`) and the run has a
   property identity, their 16-byte `id` values MUST be equal. On a mismatch the run fails
   with a `ReplayMismatch` usage error whose message names the owner, in the form
   `this token belongs to <name> in <file>, not <running name> in <running file>` (the `in
   <file>` part is omitted when the token or the property has no file).
2. **Shape.** Every atom the run recorded during the draw MUST have the same `width` and
   `shrink_toward` as the token's atom at the same position. The run MUST NOT use more atoms
   than the token holds, and MUST NOT leave atoms unread. A violation is a `ReplayMismatch`
   usage error that says `this token doesn't match this property` and names the first differing
   choice; it MUST NOT silently clamp a foreign atom and report a pass or fail.
3. **One property at a time.** If `PBT_REPLAY` is set and more than one property starts in the
   same process, the second and later properties MUST fail with a `ReplayMismatch` usage error
   saying `replay one property at a time; use -t/--filter`, instead of replaying the tape
   against a property it may not belong to.

A `tpbt1_` token, or a `tpbt2_` token with no identity, MUST still replay: the run prints one
warning line that the token carries no property identity and cannot be checked, then applies the
shape checks only. Saved-failure replay and shrinking are exempt from all three checks: a short or
clamped tape there is an expected shrinking candidate, not a user-supplied foreign token.

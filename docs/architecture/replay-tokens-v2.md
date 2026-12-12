# Replay tokens v2: a token carries the property it belongs to

Status: implemented (issue #11). Normative format: [pbt/spec/spec/07-replay-tokens.md](../../pbt/spec/spec/07-replay-tokens.md).
Decision: [D33](../../pbt/spec/DECISIONS.md#d33).

## The bug

`tpbt1_` stores a seed and a choice tape, and nothing about the property that produced it.
`PBT_REPLAY` is a process environment variable, so every property registered in that process
replays the same tape. When two properties are in the process, a token from one runs against the
other:

- a generator that happens to draw compatible widths silently accepts the foreign tape and the
  property can **pass** on a counterexample it never produced;
- a filtered generator reports the generic `ReplayRejected` ("replay tape aborted during
  generation: FilterRejected"), which names neither the token nor its owner.

Coverage cannot catch this: §8.3 deliberately does not evaluate coverage under `PBT_REPLAY`.

## The format

`tpbt2_` is the `tpbt1_` frame with one block added between the seed and the tape:

```text
"tpbt2_" || base64url_nopad(payload || crc32c_be32(payload))
payload = "TPBT" | 0x02 | flags | seed(8, BE) | identity block | plain tape | crc32c(4, BE)
```

The identity block is versioned and extensible:

```text
u8 identity_version = 0x01
uleb128 field_count
field* = uleb128 field_id | uleb128 byte_length | bytes
```

Fields, in ascending id order:

| id | field | contents |
|---|---|---|
| 1 | `name` | the property/test name (UTF-8, for the mismatch message) |
| 2 | `file` | the test file's relative path (UTF-8, optional, for the message) |
| 3 | `id` | 16 bytes: the identity hash (compared on replay) |

`field_count = 0` means "no identity": a `tpbt1_` token, or a `tpbt2_` token encoded by a
low-level API that has no property (`sample`/`regenerate`, conformance vectors). A decoder
skips field ids it does not know, so later fields need no version change; a new hash algorithm
would bump `identity_version`.

### The identity hash

`id` is FNV-1a 128 over:

```text
"tear-pbt-identity-v1\n" || uleb128(len(name)) || name || uleb128(len(file)) || file
```

with `file` empty when the host does not know it, and the 128-bit value written big-endian. It is
a fixed-size, stable key: it does not depend on the machine, the working directory (each host
normalizes the file to a relative path) or the language. The name and file travel beside it only
so a refused replay can name the owner.

Hosts pass what they know:

| host | name | file |
|---|---|---|
| TypeScript adapters | the `propTest` name (or `testId`) | the runner's test file, relative to the run's cwd |
| TypeScript `property(...).check()` | `name`/`testId` (default `"property"`) | none |
| Rust `#[tear_pbt::test]` | the derived test id | `file!()` |
| Swift | the resolved test id | `#fileID` |

## Replay

A token supplied by the user (`PBT_REPLAY`) is checked before it runs:

1. **Identity.** If the token has an identity and its `id` differs from the running property's,
   the run fails with a `ReplayMismatch` usage error: *"this token belongs to 'first int
   property' in pbt/typescript/test/props.test.ts, not 'second int property' in ..."*.
2. **Shape.** After the draw, every atom the run recorded is compared with the token's atom at the
   same position: `width` and `shrink_toward` must match. Running past the token's tape, or
   leaving atoms unread, is also a mismatch. A mismatch fails with *"this token doesn't match this
   property: choice 0 is 1001 wide ..."* instead of silently clamping and passing.
3. **One property at a time.** If more than one property starts with `PBT_REPLAY` in one process,
   the second fails with *"replay one property at a time; use -t/--filter"*. Identity alone cannot
   cover two unnamed `property(...)` values in one file.

A `tpbt1_` token, or a `tpbt2_` token with no identity, still replays; it prints one warning that
it cannot be checked. These checks apply only to `PBT_REPLAY`: saved-failure replay from
`.tear-failures/` and the shrinker replay internally, where a clamped atom or a short tape is
expected while shrinking, not a user error.

## Compatibility

- `tpbt1_` tokens decode and replay everywhere (one warning, no identity check).
- `tpbt2_` tokens decode/replay in every host that has landed this change: Rust, TypeScript,
  Swift, the Python reference and the CLI.
- Encoders emit `tpbt2_`. A low-level encode without a property emits an identity-less
  `tpbt2_`; a version-preserving re-encode (conformance) keeps a `tpbt1_` token byte-identical.
- Stateful (model-based) tokens are unchanged: `tpbt1_`, flag bits `0x01`–`0x0F`, identity
  not carried. `tear test --replay` always takes the target and `--test <id>`, so the CLI
  scopes them already; giving them an identity is a follow-up, not part of this property-token
  change.

## Follow-ups

- Kotlin's host (PR #1, not landed) must implement `tpbt2_` decode/encode and the identity check.
- Stateful tokens could carry the same identity block if model replay ever loses its `--test`
  scoping.

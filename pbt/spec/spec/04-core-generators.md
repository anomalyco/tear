# §4. Core Generators

## §4.1 Exploration vs. Replay Rule & Invisible Edge-Case Bias

Every core generator operates over a `ChoiceSource` in one of two modes:

1. **Seeded Exploration Mode (`replay_tape == None`):**
   The generator draws from `rng: SplitMix64`. When `bias_enabled == true` (the default in random exploration), primitive and collection generators consult `rng` to inject boundary values with fixed probability, then append **ordinary `ChoiceAtom`s** to `output_tape` via `record_explored_atom(value, width, shrink_toward)`.
2. **Replay / Shrinking Mode (`replay_tape != None`):**
   `bias_enabled` is `false`, and `rng` is never consulted for bias coins. The generator calls `draw_atom(width, shrink_toward)` sequentially against `replay_tape`.

**Crucial invariant:** Edge-case bias consumes entropy from `rng` during initial exploration (so seeded exploration is 100% deterministic across all three languages), while writing **zero bias metadata** onto the choice tape. To the shrinker and to `tpbt1_` tokens, an edge-biased draw is indistinguishable from a normal draw.

Top-level property arguments MUST each be wrapped in `SpanKind::Arg`.

**Per-generator control** *(added in [D24](../DECISIONS.md#d24))*: edge bias is on by default for every generator in exploration mode. The `edges(g, enabled)` combinator (§4.7 item 9) switches it off (or back on) for the draws inside `g` only; it never makes replay mode consult `rng`.

---

## §4.2 `bool(p = 0.5)`

Given probability `p: f64` (`0.0 <= p <= 1.0`, default `0.5`):

- If `p <= 0.0`: call `draw_atom(width = 1, shrink_toward = 0)` and return `false`.
- If `p >= 1.0`: call `draw_atom(width = 1, shrink_toward = 0)` and return `true`.
- If `p == 0.5`: return `draw_atom(width = 2, shrink_toward = 0) == 1`.
- If `0.0 < p < 1.0` and `p != 0.5`:
  - **Exploration mode:** Let `b = 1` if `chance(rng, p)` else `0`. Call `record_explored_atom(b, width = 2, shrink_toward = 0)` and return `b == 1`.
  - **Replay / Shrinking mode:** Return `draw_atom(width = 2, shrink_toward = 0) == 1`.

Thus `false` always has rank `0` and `true` always has rank `1` with `width = 2`, shrinking in a single step regardless of `p`.

---

## §4.3 Signed & Unsigned 64-Bit Integers (`int`, `uint`)

All integer generators (`i8..i64`, `u8..u64`, JS safe integer `-2^53+1..2^53-1`, custom `[min, max]`) share one exact algorithm over mathematical integers `min <= max` with `max - min <= 2^64 - 1`:

1. **Origin:** Default `origin = clamp(0, min, max)`. Any explicit `origin` MUST satisfy `min <= origin <= max`.
2. **Width & Anchor:**
   - Let `span = max - min` (`0 <= span <= 2^64 - 1`).
   - Let `width = 0` if `span == 0xFFFFFFFFFFFFFFFF` else `span + 1`.
   - Let `shrink_toward = origin - min` (`0 <= shrink_toward <= span`).
3. **Singleton fast path (`width == 1`):** Call `draw_atom(1, 0)` and return `min`.
4. **Edge-case bias (Exploration mode with `bias_enabled == true`):**
   With probability `1/8` (`below(rng, 8) == 0`):
   - Construct the ordered candidate list by filtering the following constants to `[min, max]` and deduplicating while preserving first-seen order:
     `[origin, min, max, origin + 1, origin - 1, 1, -1, 127, -128, 255, 32767, -32768, 65535, 2147483647, -2147483648, 4294967295]`.
   - Pick `chosen = edges[below(rng, edges.len())]`.
   - Let `offset = chosen - min`. Call `record_explored_atom(offset, width, shrink_toward)` and return `chosen`.
5. **Standard draw:** Let `offset = draw_atom(width, shrink_toward)` and return `min + offset`.

---

### §4.3.1 128-Bit Integer Ranges (`int128`, `uint128`)

*(Added in D32.)* A 128-bit range has mathematical bounds `min <= max` in the signed or unsigned 128-bit domain, and optionally an explicit `origin` (`min <= origin <= max`; the default is `clamp(0, min, max)`). Its algorithm is §4.3's, generalized so `span = max - min` may exceed `2^64 - 1`:

1. **Narrow path (`span <= 2^64 - 1`):** use §4.3's width, anchor and draw unchanged, with these edge constants:
   - **Signed:** §4.3's ordered candidate list (`INT_EDGE_CONSTANTS`: `1, -1, 127, -128, 255, 32767, -32768, 65535, 2147483647, -2147483648, 4294967295`).
   - **Unsigned:** `[origin, min, max, origin + 1, origin - 1, 1, 127, 255, 32767, 65535, 18446744073709551615, 170141183460469231731687303715884105728, 340282366920938463463374607431768211455]`, filtered to `[min, max]` and deduplicated first-seen (the two values above `2^64 - 1` rarely survive clipping).
2. **Wide path (`span > 2^64 - 1`):** every wide range draw is wrapped in one `SpanKind::Custom` span. Let `lo_mask = 2^64 - 1`, `hi_max = span >> 64`, `lo_max = span & lo_mask`, `z = origin - min`, `hi_z = z >> 64` and `lo_z = z & lo_mask`.
   - **Widths.** `hi_width = 0` when `hi_max == 2^64 - 1`, else `hi_max + 1` (width `0` denotes the full `u64` range, §2.2). For a drawn high atom `hi`: `lo_width(hi) = 0` when `hi < hi_max`, else `(lo_max + 1) mod 2^64`.
   - **Low-atom shrink target.** `lo_target(hi) = 2^64 - 1` when `hi < hi_z`, `lo_z` when `hi == hi_z`, and `0` when `hi > hi_z`. The target is always below the atom's width: a bucket below the origin's has a full-width low half; the origin's bucket holds `lo_z` because `z <= span`; a bucket above shrinks down to `0`.
   - **Edge candidates.** Build, filter to `[min, max]` and deduplicate first-seen: `[origin, min, max, origin + 1, origin - 1]` (skipping `origin + 1`/`origin - 1` when they overflow the type), then for signed `[9223372036854775807, -9223372036854775808, 18446744073709551615, 79228162514264337593543950336, -79228162514264337593543950336, 170141183460469231731687303715884105727, -170141183460469231731687303715884105728]`, and for unsigned `[1, 127, 255, 32767, 65535, 18446744073709551615, 170141183460469231731687303715884105728, 340282366920938463463374607431768211455]`.
   - **Edge bias (exploration with `bias_enabled`).** With probability `1/8` (`below(rng, 8) == 0`) pick an edge offset uniformly, record `ChoiceAtom(hi, hi_width, hi_z)` and `ChoiceAtom(lo, lo_width(hi), lo_target(hi))` for it, and return it.
   - **Exploration.** Rejection-sample rather than drawing `hi` and `lo` independently, so the partial top bucket keeps its true weight: draw `hi = below(rng, hi_width)` and `lo = next_u64()` until `hi < hi_max || lo <= lo_max`, then record the two atoms as above and return `hi * 2^64 + lo`. Without this, a span of exactly `2^64` would draw its single top value `2^64` on half of all trials instead of `1 / (2^64 + 1)`.
   - **Replay / shrinking.** Draw `hi = draw_atom(hi_width, hi_z)`, then `lo = draw_atom(lo_width(hi), lo_target(hi))`.
3. **Value.** `value = min + offset`, wrapped into the type's 128-bit range (two's complement for signed). One wide draw records exactly two atoms inside its `Custom` span.

### §4.3.2 NonZero Integers (`NonZeroU8..U128`, `NonZeroI8..I128`)

*(Added in D32.)* The default generator for `std::num::NonZeroU8..NonZeroU128` and `NonZeroI8..NonZeroI128` is the following; `isize`/`usize` follow the same rule but are not part of the cross-language fixture DSL.

1. **Unsigned width `n` (8, 16, 32, 64, 128):** the choices of the range `1..=2^n - 1` — §4.3's narrow path for `n <= 64`, §4.3.1's for `n = 128`. No extra atoms or spans.
2. **Signed width `n`:** exactly `one_of([range(1..=2^(n-1) - 1), range(-2^(n-1)..=-1)])`: wrapped in one `SpanKind::Alt` span, draw `idx = draw_atom(2, 0)` (branch `0` is the positive range and shrinks toward `1`; branch `1` is the negative range and shrinks toward `-1`), then draw the chosen range by §4.3 / §4.3.1. Both signs, including `-1` and `MIN`, MUST be reachable.

## §4.4 IEEE-754 `float64` Decomposition

Parameters: finite bounds `min <= max` (defaults `-DBL_MAX = -1.7976931348623157e308`, `+DBL_MAX = +1.7976931348623157e308`), `allow_nan: bool = false`, `allow_infinity: bool = false`, `allow_neg_zero: bool = true`.

Every `float64` draw is wrapped in `begin_span(SpanKind::Custom) ... end_span()`.

### 1. Class Table (`classes`)
Build `classes` in exact order:
1. `"finite"` (always index `0`)
2. `"neg_zero"` (iff `allow_neg_zero && min <= 0.0 && 0.0 <= max`)
3. `"+inf"` (iff `allow_infinity`)
4. `"-inf"` (iff `allow_infinity`)
5. `"nan"` (iff `allow_nan`; canonical quiet NaN bits `0x7FF8000000000000`)

### 2. Finite Exponent Buckets (`build_exp_buckets(mag_lo, mag_hi)`)
For a non-negative finite magnitude interval `0.0 <= mag_lo <= mag_hi <= DBL_MAX`:
- Normalize any `-0.0` endpoint (`mag_lo == 0.0` or `mag_hi == 0.0`) to `+0.0` (`0x0000000000000000`) before bit extraction, then let `bits_lo = f64_to_u64(norm_lo)` and `bits_hi = f64_to_u64(norm_hi)` (`0 <= bits_lo <= bits_hi <= 0x7FEFFFFFFFFFFFFF`).
- Build `buckets` in simplicity order:
  1. If `bits_lo == 0`, append bucket `ZERO` (representing `+0.0`, `e = 0, mant_lo = 0, mant_hi = 0`).
  2. If `bits_hi > 0`, let `pos_lo = max(bits_lo, 1)`, `e_min = pos_lo >> 52`, `e_max = bits_hi >> 52`.
     Collect all biased exponents `e` in `max(1, e_min) ..= e_max`, sorted by `(|e - 1023|, 0 if e >= 1023 else 1)` (so `1023 [1..2)` < `1024 [2..4)` < `1022 [0.5..1)` < `1025 [4..8)` ...). If `e_min == 0` (subnormals overlap `[pos_lo, bits_hi]`), append `e = 0` (`mant` in `1..=2^52-1`) at the very end.
     For each `e`, clip `[default_lo, (1<<52)-1]` (where `default_lo = 1` if `e == 0` else `0`) against `bits_lo` (when `e == (pos_lo >> 52)`) and `bits_hi` (when `e == (bits_hi >> 52)`) to obtain `[mant_lo, mant_hi]`.

### 3. Monotonic Mantissa Offset
Within any exponent bucket `b`, `mant = b.mant_lo + mant_choice` (`0 <= mant_choice <= b.mant_hi - b.mant_lo`, `shrink_toward = 0`). Because `mant` increases monotonically with `mant_choice`, `mant_choice = 0` yields exact powers of two (`1.0, 2.0, 0.5, 4.0, ...`), and Pass 4 (`MinimizeAtoms` binary search) converges in at most 52 steps to the exact IEEE-754 boundary of any monotonic predicate.

### 4. Exploration Edge Bias & Atom Recording
- **Edge bias (Exploration with `bias_enabled`):** With probability `1/8` (`below(rng, 8) == 0`), build valid deduplicated edge candidates from:
  - Finite values in `[min, max]` from `[0.0, 1.0, -1.0, 0.5, -0.5, min, max, 5e-324, -5e-324, 2.2250738585072014e-308, -2.2250738585072014e-308, 1.7976931348623157e308, -1.7976931348623157e308]`, normalizing any zero (`fv == 0.0`, e.g. when `min` or `max` is `-0.0`) to `+0.0` (`0x0000000000000000`) and deduplicating by 64-bit IEEE-754 bit pattern while preserving first-seen order (`-0.0` is never emitted through the `"finite"` class),
  - Plus `-0.0`, `+inf`, `-inf`, `nan` if present in `classes`.
  Pick one uniformly via `below(rng, candidates.len())`, decompose it into its exact `(class_idx, [sign, bucket_idx, mant_choice])` atoms, record them via `record_explored_atom`, and return it.
- **Unbiased Exploration class coin:** When exploring without hitting edge bias, if `classes.len() > 1`, pick a special class `1 + below(rng, classes.len() - 1)` with probability `1/16` (`below(rng, 16) == 0`), else `class_idx = 0`, and record `ChoiceAtom(class_idx, classes.len(), 0)`.
- **Replay / Shrinking:** Draw `class_idx = draw_atom(classes.len(), 0)`.
- If `classes[class_idx] != "finite"`: return that special IEEE-754 value immediately (1 atom inside the `Custom` span).
- Otherwise (`"finite"`):
  1. **Sign atom:** If `min < 0.0 && max >= 0.0`, `sign = draw_atom(2, 0)` (`0 -> +`, `1 -> -`). Else if `min >= 0.0`, `draw_atom(1, 0)` and `sign = 0`. Else (`max < 0.0`), `draw_atom(1, 0)` and `sign = 1`.
  2. **Magnitude interval:** If `sign == 0`, `[mag_lo, mag_hi] = [max(0.0, min), max]`. If `sign == 1`, `[mag_lo, mag_hi] = [max(5e-324, -max), -min]`.
  3. **Bucket atom:** Build `buckets = build_exp_buckets(mag_lo, mag_hi)`; draw `b_idx = draw_atom(buckets.len(), 0)`.
  4. **Mantissa atom:** Let `b = buckets[b_idx]`. If `b == ZERO`, `draw_atom(1, 0)` and return `+0.0`. Else let `m_span = b.mant_hi - b.mant_lo`, `m_width = m_span + 1`, `mc = draw_atom(m_width, 0)`, `mant = b.mant_lo + mc`, assemble `bits = (u64(sign) << 63) | (b.e << 52) | mant`, and return `u64_to_f64(bits)`.

---

### §4.4.1 IEEE-754 `float32` (binary32)

*(Added in D32.)* `float32(min, max, allow_nan, allow_infinity, allow_neg_zero)` runs §4.4's exact algorithm with binary32 constants: 23 mantissa bits (`MANT_MASK = 0x7FFFFF`), 8 exponent bits (bias `127`), sign shift `31`, canonical quiet NaN `0x7FC00000`, `MIN_SUBNORMAL` bits `0x00000001`, `MIN_NORMAL` bits `0x00800000`, `MAX` bits `0x7F7FFFFF`. Every bit extraction, bucket bound, class table and edge candidate is computed in binary32; edge candidates use `MIN_SUBNORMAL`, `MIN_NORMAL` and `MAX` as binary32 values. Bounds MUST be finite and are first rounded to the nearest binary32; `min <= max` after rounding. A drawn value is the exact binary32 result and MUST NOT be obtained by drawing a binary64 value and narrowing it: narrowing underflows negative values below `2^-150` to `-0.0`, which would violate `allow_neg_zero == false`. In fixtures the value is encoded as its exact widening to binary64 (§13.1, `$floatBits`).

## §4.5 `bytes` and `string` (Unicode Scalar Values)

Both `bytes` and `string` use the **Collection Continuation Protocol (§4.6)**:

1. **`bytes({ min_len = 0, max_len = 64 })`:**
   Collection of elements where each element draws one byte `b = draw_atom(width = 256, shrink_toward = 0)` (with integer edge bias `[0, 255, 1, 127, 128]` when exploring). Shrinks toward `b""` and `0x00` bytes.
2. **`string({ min_len = 0, max_len = 64, charset = "unicode" })`:**
   - `min_len` and `max_len` count **Unicode scalar values**, NEVER UTF-16 code units or grapheme clusters.
   - `charset` is one of `"alphanumeric"` (62), `"ascii_printable"` (95), `"ascii"` (128), or `"unicode"` (1,112,064), defined normatively in `pbt/spec/data/char_table.json`.
   - Each element draws a simplicity rank `r` in `0 .. charset_size - 1` with `width = charset_size` and `shrink_toward = 0` (`'a'`, `U+0061`).
   - During exploration with `bias_enabled`, **if `edge_ranks(charset)` is non-empty**, with probability `1/8` (`below(rng, 8) == 0`), `r` is picked uniformly from `edge_ranks(charset)` (the subset of `char_table.json#edge_codepoints` valid in `charset`) and recorded via `record_explored_atom(r, charset_size, 0)`. When `edge_ranks(charset)` is empty (as for `"alphanumeric"`), character edge-case bias MUST be skipped completely without drawing the `1/8` bias coin (consuming zero PRNG steps).
   - Rank `r` maps to Unicode scalar `cp = rank_to_cp(charset, r)` via binary search over `char_table.json`'s `segments`.

---

## §4.6 Collections: `array`, `set`, and `map` with Continuation Spans

All variable-length collections (`array`, `bytes`, `string`, `set`, `map`) MUST use the **Collection Continuation Protocol**:

```text
function draw_collection_elements(source, min_len: usize, max_len: usize, draw_elem):
    assert min_len <= max_len
    col_span = source.begin_span(SpanKind::Collection)
    // Determine exploration continuation policy (consumes rng ONLY when source.is_exploring):
    p_cont = 0.0
    force_extra_one = false
    cap_len = max_len
    if source.is_exploring and min_len < max_len:
        if source.bias_enabled:
            mode = below(source.rng, 16)
            if mode == 0:
                p_cont = 0.0                                    // exact min_len (empty if min_len == 0)
            else if mode == 1:
                force_extra_one = true                          // exact min_len + 1
            else if mode == 2:
                p_cont = 0.95
                cap_len = min(max_len, min_len + 64)
            else:
                avg = min(8, max_len - min_len)
                p_cont = f64(avg) / f64(avg + 1)
        else:
            avg = min(8, max_len - min_len)
            p_cont = f64(avg) / f64(avg + 1)

    items = []
    while items.len() < max_len:
        if items.len() < min_len:
            elem_span = source.begin_span(SpanKind::Elem)
            source.draw_atom(width = 1, shrink_toward = 0)      // mandatory slot marker
            val = draw_elem(source)
            source.end_span(elem_span)
            items.push(val)
        else:
            if source.is_exploring:
                if force_extra_one:
                    cont = 1 if items.len() == min_len else 0
                else if items.len() >= cap_len:
                    cont = 0
                else:
                    cont = 1 if chance(source.rng, p_cont) else 0
                if cont == 0:
                    source.record_explored_atom(0, width = 2, shrink_toward = 0)
                    break
                elem_span = source.begin_span(SpanKind::Elem)
                source.record_explored_atom(1, width = 2, shrink_toward = 0)
                val = draw_elem(source)
                source.end_span(elem_span)
                items.push(val)
            else:
                // Replay / Shrinking: peek/draw coin; wrap in Elem iff cont == 1
                // Note: if coin == 1, Elem span starts BEFORE the coin atom!
                elem_start_atom = source.output.atoms.len()
                elem_span_idx = source.output.spans.len()
                // Reserve span slot if coin turns out to be 1:
                cont = source.draw_atom(width = 2, shrink_toward = 0)
                if cont == 0:
                    break
                // Insert pre-order Elem span starting at elem_start_atom
                source.insert_open_span_at(elem_span_idx, SpanKind::Elem, elem_start_atom)
                val = draw_elem(source)
                source.end_span(elem_span_idx)
                items.push(val)

    source.end_span(col_span)
    return items
```

### Uniqueness in `set(elem, min_len, max_len)` and `map(key, val, min_len, max_len)`
- `set` draws elements via the loop above, tracking seen elements under structural equality (for floats: canonical `NaN == NaN`, `-0.0 == +0.0` matching language `Set` semantics; in fixtures, elements are ints/strings).
- If `val` is already in `seen`, `items` is NOT incremented; instead `dup_streak += 1` (resetting `dup_streak = 0` on every novel element).
- A rejected duplicate also truncates the source's `labels` (§4.7 item 10) back to their length before its `Elem` was drawn, so labels recorded while drawing it never count, as with a rejected `filter` attempt. Its atoms and spans stay on the tape.
- If `dup_streak == 16`:
  - If `items.len() < min_len`, abort the trial with `FilterRejected`.
  - Otherwise close `col_span` and return `items`.
- `map(key_gen, val_gen, min_len, max_len)` works identically, drawing `key` then `val` inside each `Elem` span and deduplicating by `key` (first-seen key wins; duplicate keys discard `val` and increment `dup_streak`).

---

## §4.7 Combinators

1. **`constant(v)`:** Consumes **zero** atoms and emits no spans; returns `v`.
2. **`tuple(g0, g1, ...)` / `record({ k0: g0, k1: g1, ... })`:**
   Wrapped in `SpanKind::Custom`. `tuple` draws `g0, g1, ...` in index order. `record` draws fields in **declaration order** (for cross-language schemas/DSL, the explicit field list order, or UTF-8 lexicographic key order when derived from an unordered map).
3. **`oneOf([g0, ..., g_{n-1}])`** (`n >= 1`):
   Wrapped in `SpanKind::Alt`. Draws `idx = draw_atom(width = n, shrink_toward = 0)`, then draws `g_{idx}`. Branch `0` MUST be the simplest branch.
   **`constantFrom([v0, ..., v_{n-1}])`** (`n >= 1`) *(added in [D22](../DECISIONS.md#d22))*: exactly `oneOf([constant(v0), ..., constant(v_{n-1})])`: wrapped in `SpanKind::Alt`, draws `idx = draw_atom(width = n, shrink_toward = 0)` and returns `v_{idx}`, so it shrinks toward `v0` (list the simplest value first). No edge bias. Fixture DSL: `{ "kind": "constantFrom", "values": [<JSON literal>, ...] }`.
4. **`frequency([(w0, g0), ..., (w_{n-1}, g_{n-1})])`** (`w_i >= 1`):
   Wrapped in `SpanKind::Alt`.
   - **Exploration mode:** Pick `idx = weighted_index(rng, [w0, ..., w_{n-1}])`, record `ChoiceAtom(idx, width = n, shrink_toward = 0)`, and draw `g_{idx}`.
   - **Replay / Shrinking mode:** Draw `idx = draw_atom(width = n, shrink_toward = 0)` and draw `g_{idx}`.
   *(Recording `idx` in `0..n-1` rather than the cumulative weight ticket means shrinking switches branches cleanly in $O(log n)$ steps!)*
5. **`map(gen, fn)`:** Draws `x = gen(source)` and returns `fn(x)`; adds no atoms or spans.
6. **`filter(gen, pred, max_tries = 16)`:**
   Up to `max_tries` attempts: each attempt wraps `gen(source)` in `SpanKind::Alt`; if `pred(x)` holds, return `x`. If all `max_tries` fail, raise `FilterRejected` (marking the trial `Invalid` and incrementing rejection accounting, §5.3).
7. **`flatMap(gen, fn)` (`bind`):**
   Wrapped in `SpanKind::Alt`. Draws `a = gen(source)`, constructs `gen_b = fn(a)`, and draws `gen_b(source)`.
8. **`recursive(base_gen, extend_fn, { max_depth = 5 })`:**
   At depth `d` (starting at `0`):
   - If `d >= max_depth`: draw `base_gen(source)` directly.
   - If `d < max_depth`: equivalent to `frequency([(3, base_gen), (1, extend_fn(self_at_depth(d + 1)))])` (wrapped in `SpanKind::Alt`, branch `0` = `base_gen`, branch `1` = recursive step; shrinking `branch 1 -> 0` collapses subtrees to leaves!).
9. **`edges(g, enabled)`** *(added in [D24](../DECISIONS.md#d24))*: draws `g` with `source.bias_enabled = enabled && source.is_exploring`, then restores the previous `bias_enabled` (also when `g` raises). Adds no atoms and no spans. The innermost `edges` wins, so `edges(g, true)` inside `edges(..., false)` turns bias back on for `g`. With `enabled == false`, every draw inside `g` takes its `bias_enabled == false` path: no integer, float, byte or character `below(rng, 8)` edge coin, and §4.6's unbiased continuation policy for collections (no `below(rng, 16)` length-mode coin). The float class coin (§4.4.4) is not edge bias and still runs. In replay mode `edges` changes nothing. Default: edges on (`enabled = true`) for every generator. Fixture DSL: `{ "kind": "edges", "enabled": bool, "gen": <generator> }`.
10. **`label(name, g)`** *(added in [D25](../DECISIONS.md#d25))*: draws `g`, then appends `name` to the source's `labels` list. Adds no atoms and no spans and draws nothing from `rng`. A `label` whose `g` raises records nothing. `filter` (item 6) truncates `labels` back to its length at the start of each rejected attempt, so labels of discarded values never count; `set` and `map` do the same for a rejected duplicate (§4.6). The engine turns a trial's labels into `collect(name)` calls in category `"events"` (§8.3) before running the property body. Fixture DSL: `{ "kind": "label", "name": str, "gen": <generator> }`, plus the test-only `{ "kind": "withLabels", "gen": <generator> }`, which returns `{ "value": <inner value>, "labels": [<labels recorded while drawing the inner generator>, ...] }` so fixtures can check labels.

---

## §4.8 Language-Specific Generators Outside Cross-Language Replay

TypeScript strings are UTF-16 code-unit sequences that can contain unpaired surrogates (`0xD800..=0xDFFF`), whereas Rust `String` and Swift `String` enforce valid Unicode scalar values.
- `@anomaly/tear/pbt` MAY provide `gen.utf16CodeUnits()` / `gen.wtf16String()` for testing JS boundary decoders, and `tear-pbt` (Rust) MAY provide `gen::wtf16_units() -> Vec<u16>`.
- These generators are **explicitly outside the cross-language string conformance guarantee**; core `gen.string()` MUST strictly emit Unicode scalar values (§4.5).

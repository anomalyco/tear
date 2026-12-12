# §2. PRNG and Choice Tape

## §2.1 `SplitMix64` State and Transition

Every implementation MUST use `SplitMix64` (Steele, Lea & Flood, OOPSLA 2014) in 64-bit unsigned arithmetic (`MASK64 = 0xFFFFFFFFFFFFFFFF`).

- **State:** A single unsigned 64-bit integer `state: u64`, initialized directly to `seed: u64` (every 64-bit seed `0..=0xFFFFFFFFFFFFFFFF` is valid, including `0`).
- **Step (`next_u64() -> u64`):**

```text
MASK64 = 0xFFFFFFFFFFFFFFFF

function next_u64(rng) -> u64:
    rng.state = (rng.state + 0x9E3779B97F4A7C15) & MASK64
    z = rng.state
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK64
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK64
    return (z ^ (z >> 31)) & MASK64
```

All shifts `>>` are **unsigned logical right shifts**.

**Worked check vector (`seed = 0`):**
1. Call 1: `state = 0x9E3779B97F4A7C15`, output = `0xE220A8397B1DCDAF` (`16294208416658607535`).
2. Call 2: `state = 0x3C6EF372FE94F82A`, output = `0x6E789E6AA1B965F4` (`7960286522194355700`).
3. Call 3: `state = 0xDAA66D2C7DDF743F`, output = `0x06C45D188009454F` (`487617019471545679`).

---

## §2.2 Unbiased Bounded Draw `below(width)` and Full-Width Sentinel

To represent all unsigned 64-bit ranges—including cardinality $2^{64}$ (`0..=u64::MAX`)—within a `u64` `width` field:

- `width == 0` denotes cardinality **$2^{64}$** (full 64-bit draw in `0..=0xFFFFFFFFFFFFFFFF`).
- `width >= 1` denotes exact cardinality `width` (draw in `0..width - 1`).

Implementations MUST draw uniformly without modulo bias using rejection threshold arithmetic matching `tear-rng`:

```text
function below(rng, width: u64) -> u64:
    if width == 0:
        return next_u64(rng)
    if width == 1:
        // Deterministic single outcome: consumes ZERO PRNG steps!
        return 0
    // wrapping_neg(width) % width == (2^64 - width) % width == 2^64 % width
    neg_width = ((~width) + 1) & MASK64
    threshold = neg_width % width
    loop:
        x = next_u64(rng)
        if x >= threshold:
            return x % width
```

**Normative rule for `width == 1`:** `below(rng, 1)` MUST return `0` **without advancing `rng.state`**. When `draw_atom(width, shrink_toward)` is called with `width == 1`, it still appends `ChoiceAtom { value: 0, width: 1, shrink_toward: 0 }` to the active tape so structural spans remain aligned, without advancing `rng.state`.

### Helper PRNG Draws (Exploration Mode Only)

1. **`chance(rng, p: f64) -> bool`** (for internal bias/header coins in `[0.0, 1.0]`):
   - `SCALE = 1 << 53` (`9007199254740992`).
   - If `p <= 0.0`, return `false` without advancing `rng`.
   - If `p >= 1.0`, return `true` without advancing `rng`.
   - Otherwise return `f64(below(rng, SCALE)) < p * f64(SCALE)`.
2. **`weighted_index(rng, weights: [u32]) -> usize`**:
   - Let `total: u64 = sum(u64(w) for w in weights)` (MUST satisfy `total >= 1`).
   - Draw `ticket = below(rng, total)` (if `total == 1`, `ticket = 0` with no PRNG step).
   - Iterate `i = 0 .. weights.len() - 1`: if `ticket < u64(weights[i])`, return `i`; else `ticket -= u64(weights[i])`.

---

## §2.3 Sub-Seed Derivation (`derive_subseed`)

When a test run needs an isolated deterministic `SplitMix64` stream—specifically:
1. generating trial `i` from master campaign `seed` (`TAG_RUN_INDEX = 0x52554E5F53454544`, ASCII `"RUN_SEED"`), or
2. mutating step `step` during Phase 4 guided hill-climbing (`TAG_TARGET = 0x0000544152474554`, ASCII `"TARGET"`; changed in M1.5: added `TAG_TARGET` and unified argument order with §5.4)—

implementations MUST derive the sub-seed via two-round `SplitMix64` finalizer mixing:

```text
function mix64(x: u64) -> u64:
    z = (x + 0x9E3779B97F4A7C15) & MASK64
    z = ((z ^ (z >> 30)) * 0xBF58476D1CE4E5B9) & MASK64
    z = ((z ^ (z >> 27)) * 0x94D049BB133111EB) & MASK64
    return (z ^ (z >> 31)) & MASK64

function derive_subseed(base_seed: u64, index: u64, stream_tag: u64) -> u64:
    h1 = mix64((base_seed ^ stream_tag) & MASK64)
    return mix64((h1 ^ index) & MASK64)
```

For random trial `i` (`0 <= i < runs`) under master `seed`, the trial's PRNG seed MUST be `derive_subseed(seed, u64(i), TAG_RUN_INDEX)`.

---

## §2.4 `ChoiceAtom` Representation and Simplicity Rank

Every primitive decision recorded on a tape is a **`ChoiceAtom`**:

```text
struct ChoiceAtom {
    value: u64,          // Must satisfy value < width (when width >= 1)
    width: u64,          // 0 means 2^64; otherwise 1..=u64::MAX
    shrink_toward: u64,  // Must satisfy shrink_toward < width (when width >= 1)
}
```

Booleans, integers, float components, character table ranks, byte values, and continuation coins all lower to `ChoiceAtom` (§4).

### Bijective Simplicity Rank (`atom_rank` and `rank_to_value`)

Given `width` ($W = 2^{64}$ if `width == 0`, else `width`) and anchor `z = shrink_toward` ($0 le z < W$), every `value` $v in [0, W - 1]$ maps bijectively to a **simplicity rank** $r in [0, W - 1]$:

- `value == z` has rank `0`.
- At equal distance $d ge 1$ from $z$, $z + d$ (when in bounds) precedes $z - d$ (when in bounds).
- Once one side hits `0` or `W - 1`, ranks increment by `1` per step on the remaining side so the image is the dense range `0 .. W - 1`.

```text
function atom_rank(value: u64, width: u64, shrink_toward: u64) -> u64:
    z = shrink_toward
    if value == z:
        return 0
    high_cap = (0xFFFFFFFFFFFFFFFF - z) if width == 0 else ((width - 1) - z)
    low_cap  = z
    if value > z:
        d = value - z
        if d <= low_cap:
            return 2 * d - 1
        else:
            return d + low_cap
    else:
        d = z - value
        if d <= high_cap:
            return 2 * d
        else:
            return d + high_cap

function rank_to_value(rank: u64, width: u64, shrink_toward: u64) -> u64:
    z = shrink_toward
    if rank == 0:
        return z
    high_cap = (0xFFFFFFFFFFFFFFFF - z) if width == 0 else ((width - 1) - z)
    low_cap  = z
    min_cap  = high_cap if high_cap < low_cap else low_cap
    interleaved_max = 2 * min_cap   // Safe: min_cap <= 2^63 - 1, so 2 * min_cap <= 2^64 - 2
    if rank <= interleaved_max:
        if (rank & 1) == 1:
            return z + ((rank + 1) >> 1)
        else:
            return z - (rank >> 1)
    else:
        if high_cap > low_cap:
            return z + (rank - low_cap)
        else:
            return z - (rank - high_cap)
```

**Worked example:** `width = 6` (`0..=5`), `shrink_toward = 4`:
`v = 4 -> 0`, `v = 5 -> 1`, `v = 3 -> 2`, `v = 2 -> 3`, `v = 1 -> 4`, `v = 0 -> 5`.

---

## §2.5 Spans (`SpanKind`) and the Plain Choice Tape (`PlainTape`)

```text
enum SpanKind {
    Arg        = 0,  // Top-level property argument root
    Collection = 1,  // Array, Set, Map, Bytes, or String container
    Elem       = 2,  // Single element (including its continuation coin) inside a Collection
    Alt        = 3,  // Branch selector + body of oneOf / frequency / flatMap / recursive
    Custom     = 4,  // Composite tuple / record / user grouping
}

struct Span {
    kind: SpanKind,
    start: u32,  // Inclusive index in atoms (0 <= start <= end <= atoms.len())
    end: u32,    // Exclusive index in atoms
}

struct PlainTape {
    atoms: Vec<ChoiceAtom>,
    spans: Vec<Span>,
}
```

Spans MUST be appended in **pre-order** of `begin_span(kind)` calls. For any $i < j$, either `spans[j]` is nested within `spans[i]` or `spans[i].end <= spans[j].start`.

---

## §2.6 Replay and Shrinking Draw Rules (Clamping, Under-Run, Over-Run)

When drawing `(requested_width, requested_shrink_toward)` against a recorded `PlainTape` at cursor `pos`:

1. **In-bounds (`pos < source.atoms.len()`):**
   Read `rec = source.atoms[pos]`, increment `pos += 1`.
   - If `rec.width == requested_width && rec.shrink_toward == requested_shrink_toward`, let `v = rec.value`.
   - Otherwise (domain shift after upstream edit): let `r = atom_rank(rec.value, rec.width, rec.shrink_toward)`, clamp `r' = r` if `requested_width == 0` else `min(r, requested_width - 1)`, and set `v = rank_to_value(r', requested_width, requested_shrink_toward)`.
   Record `ChoiceAtom { value: v, width: requested_width, shrink_toward: requested_shrink_toward }` onto `output_tape` and return `v`.
2. **Under-run (`pos < source.atoms.len()` when test returns):**
   Remaining unconsumed atoms on `source` are discarded; `output_tape` is the canonical tape of the executed trial.
3. **Over-run (`pos >= source.atoms.len()`):**
   - If `output_tape.atoms.len() >= MAX_TAPE_ATOMS` (`65_536`), abort the trial with `OverrunAbort::DataTooLarge` (treated as `Invalid` during shrinking).
   - **Replay / Shrinking mode:** Let `v = requested_shrink_toward` (rank `0`). Record and return `v`.
   - **Exploration / Targeting mode:** Draw `v = below(fallback_rng, requested_width)`. Record and return `v`.

In any mode, beginning a span (including an inserted span) when `output_tape.spans.len() >= MAX_TAPE_SPANS` (`65_536`) aborts the trial as `DataTooLarge`.

//! ChoiceAtom simplicity ranks, Spans, and PlainTape (§2.4–§2.5, §6.1).

use serde_json::{json, Value};
use std::cmp::Ordering;

/// Maximum ChoiceAtoms allowed on a single PlainTape (§2.6, §7.4).
pub const MAX_TAPE_ATOMS: usize = 65_536;
/// Maximum Spans allowed on a single PlainTape (§7.4).
pub const MAX_TAPE_SPANS: usize = 65_536;

/// Trial-level draw abort signals (§2.6, §4.6, §5.3).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DrawAbort {
    /// Rejected by assume(false), filter exhaustion, or set uniqueness exhaustion.
    FilterRejected,
    /// Exceeded MAX_TAPE_ATOMS or the source's atom cap.
    DataTooLarge,
}

/// Bijective simplicity rank for value in [0, W - 1] anchored at shrink_toward (§2.4).
#[inline]
pub const fn atom_rank(value: u64, width: u64, shrink_toward: u64) -> u64 {
    let z = shrink_toward;
    if value == z {
        return 0;
    }
    let high_cap = if width == 0 {
        u64::MAX - z
    } else {
        (width - 1) - z
    };
    let low_cap = z;
    if value > z {
        let d = value - z;
        if d <= low_cap {
            2 * d - 1
        } else {
            d + low_cap
        }
    } else {
        let d = z - value;
        if d <= high_cap {
            2 * d
        } else {
            d + high_cap
        }
    }
}

/// Inverse bijection mapping simplicity rank back to value in [0, W - 1] (§2.4).
#[inline]
pub const fn rank_to_value(rank: u64, width: u64, shrink_toward: u64) -> u64 {
    let z = shrink_toward;
    if rank == 0 {
        return z;
    }
    let high_cap = if width == 0 {
        u64::MAX - z
    } else {
        (width - 1) - z
    };
    let low_cap = z;
    let min_cap = if high_cap < low_cap {
        high_cap
    } else {
        low_cap
    };
    let interleaved_max = 2 * min_cap;
    if rank <= interleaved_max {
        if (rank & 1) == 1 {
            z + ((rank >> 1) + 1)
        } else {
            z - (rank >> 1)
        }
    } else if high_cap > low_cap {
        z + (rank - low_cap)
    } else {
        z - (rank - high_cap)
    }
}

/// Primitive choice decision recorded on a tape (§2.4).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct ChoiceAtom {
    pub value: u64,
    /// 0 denotes 2^64; otherwise 1..=u64::MAX.
    pub width: u64,
    pub shrink_toward: u64,
}

impl ChoiceAtom {
    #[inline]
    pub fn new(value: u64, width: u64, shrink_toward: u64) -> Self {
        Self::try_new(value, width, shrink_toward).expect("invalid ChoiceAtom bounds")
    }

    #[inline]
    pub const fn try_new(value: u64, width: u64, shrink_toward: u64) -> Result<Self, &'static str> {
        if width != 0 && (value >= width || shrink_toward >= width) {
            return Err("ChoiceAtom value or shrink_toward >= width");
        }
        Ok(Self {
            value,
            width,
            shrink_toward,
        })
    }

    #[inline]
    pub const fn rank(&self) -> u64 {
        atom_rank(self.value, self.width, self.shrink_toward)
    }

    #[inline]
    pub const fn with_rank(&self, new_rank: u64) -> Self {
        Self {
            value: rank_to_value(new_rank, self.width, self.shrink_toward),
            width: self.width,
            shrink_toward: self.shrink_toward,
        }
    }

    pub fn to_json(&self) -> Value {
        json!({
            "value": self.value.to_string(),
            "width": self.width.to_string(),
            "shrinkToward": self.shrink_toward.to_string(),
        })
    }

    pub fn from_json(v: &Value) -> Result<Self, String> {
        let parse_u64 = |key: &str| -> Result<u64, String> {
            v.get(key)
                .and_then(Value::as_str)
                .ok_or_else(|| format!("missing string field {key}"))?
                .parse::<u64>()
                .map_err(|e| format!("invalid u64 in {key}: {e}"))
        };
        Self::try_new(
            parse_u64("value")?,
            parse_u64("width")?,
            parse_u64("shrinkToward")?,
        )
        .map_err(str::to_owned)
    }
}

/// Structural span tag on a PlainTape (§2.5).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum SpanKind {
    Arg = 0,
    Collection = 1,
    Elem = 2,
    Alt = 3,
    Custom = 4,
}

impl SpanKind {
    pub const fn from_u8(v: u8) -> Result<Self, &'static str> {
        match v {
            0 => Ok(Self::Arg),
            1 => Ok(Self::Collection),
            2 => Ok(Self::Elem),
            3 => Ok(Self::Alt),
            4 => Ok(Self::Custom),
            _ => Err("invalid SpanKind tag"),
        }
    }

    pub const fn as_str(&self) -> &'static str {
        match self {
            Self::Arg => "arg",
            Self::Collection => "collection",
            Self::Elem => "elem",
            Self::Alt => "alt",
            Self::Custom => "custom",
        }
    }

    pub fn parse(s: &str) -> Result<Self, String> {
        match s {
            "arg" => Ok(Self::Arg),
            "collection" => Ok(Self::Collection),
            "elem" => Ok(Self::Elem),
            "alt" => Ok(Self::Alt),
            "custom" => Ok(Self::Custom),
            _ => Err(format!("unknown SpanKind: {s}")),
        }
    }
}

/// Half-open atom interval [start, end) recorded in pre-order (§2.5).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct Span {
    pub kind: SpanKind,
    pub start: u32,
    pub end: u32,
}

impl Span {
    pub fn to_json(&self) -> Value {
        json!({
            "kind": self.kind.as_str(),
            "start": self.start,
            "end": self.end,
        })
    }

    pub fn from_json(v: &Value) -> Result<Self, String> {
        let kind_s = v
            .get("kind")
            .and_then(Value::as_str)
            .ok_or("missing span kind")?;
        let start = v
            .get("start")
            .and_then(Value::as_u64)
            .ok_or("missing span start")?;
        let end = v
            .get("end")
            .and_then(Value::as_u64)
            .ok_or("missing span end")?;
        Ok(Self {
            kind: SpanKind::parse(kind_s)?,
            start: u32::try_from(start).map_err(|_| "span start overflow")?,
            end: u32::try_from(end).map_err(|_| "span end overflow")?,
        })
    }
}

/// Flat choice tape with pre-order structural spans (§2.5).
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct PlainTape {
    pub atoms: Vec<ChoiceAtom>,
    pub spans: Vec<Span>,
}

impl PlainTape {
    pub fn new(atoms: Vec<ChoiceAtom>, spans: Vec<Span>) -> Self {
        Self { atoms, spans }
    }

    /// Canonical shortlex comparison over rank projections (§6.1).
    pub fn cmp_shortlex(&self, other: &Self) -> Ordering {
        self.atoms.len().cmp(&other.atoms.len()).then_with(|| {
            for (a, b) in self.atoms.iter().zip(other.atoms.iter()) {
                let ord = a.rank().cmp(&b.rank());
                if ord != Ordering::Equal {
                    return ord;
                }
            }
            Ordering::Equal
        })
    }

    /// Validates atom bounds and pre-order span nesting (§2.5, §7.4).
    pub fn validate(&self) -> Result<(), &'static str> {
        if self.atoms.len() > MAX_TAPE_ATOMS {
            return Err("atom count exceeds MAX_TAPE_ATOMS");
        }
        if self.spans.len() > MAX_TAPE_SPANS {
            return Err("span count exceeds MAX_TAPE_SPANS");
        }
        for a in &self.atoms {
            ChoiceAtom::try_new(a.value, a.width, a.shrink_toward)?;
        }
        let atom_len = self.atoms.len() as u32;
        let mut stack: Vec<Span> = Vec::new();
        let mut prev_top_end: u32 = 0;
        for &s in &self.spans {
            if s.end < s.start || s.end > atom_len {
                return Err("span out of atom bounds");
            }
            while let Some(top) = stack.last() {
                if s.start >= top.end {
                    stack.pop();
                } else {
                    break;
                }
            }
            if let Some(parent) = stack.last() {
                if s.start < parent.start || s.end > parent.end {
                    return Err("overlapping non-nested span");
                }
            } else {
                if s.start < prev_top_end {
                    return Err("spans not in pre-order");
                }
                prev_top_end = s.end;
            }
            stack.push(s);
        }
        Ok(())
    }

    pub fn to_json(&self, include_kind: bool) -> Value {
        let atoms: Vec<Value> = self.atoms.iter().map(ChoiceAtom::to_json).collect();
        let spans: Vec<Value> = self.spans.iter().map(Span::to_json).collect();
        if include_kind {
            json!({ "kind": "plain", "atoms": atoms, "spans": spans })
        } else {
            json!({ "atoms": atoms, "spans": spans })
        }
    }

    pub fn from_json(v: &Value) -> Result<Self, String> {
        let atoms_arr = v
            .get("atoms")
            .and_then(Value::as_array)
            .ok_or("missing atoms")?;
        let spans_arr = v
            .get("spans")
            .and_then(Value::as_array)
            .ok_or("missing spans")?;
        let atoms = atoms_arr
            .iter()
            .map(ChoiceAtom::from_json)
            .collect::<Result<Vec<_>, _>>()?;
        let spans = spans_arr
            .iter()
            .map(Span::from_json)
            .collect::<Result<Vec<_>, _>>()?;
        let tape = Self { atoms, spans };
        tape.validate().map_err(str::to_owned)?;
        Ok(tape)
    }
}
